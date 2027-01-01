// 研报定位、校验与快照投影 — fin-trace #74 阶段 1
//
// 研报来源：会话消息中 graph_explore 调用的 tool_result（ExplorationSummary JSON）。
// 一份研报由 (sessionId, toolUseId) 唯一确定，tool_use_id 就是 reportId。
//
// 支持两种持久化形状：
//   1. 旧混合消息：一条助手消息里混合 text + tool_use + tool_result
//   2. 新拆分消息：tool_use 在助手消息，tool_result 在紧随的 user 消息
//
// 本模块只做纯函数：按消息查找、结构校验、内容版本（哈希）与分享快照投影。
// 快照逐层白名单构造并限制规模；原始 prompt、Cookie、凭据、账号/会话/运行 ID 等永不进入快照。

import { createHash } from "node:crypto";
import type { ChatMessage, ExplorationSummary, EvidenceRecord } from "./chat/types.js";
import type { Finding, EventThread, ThreadEvent, ThreadRelation, EventDataType } from "./agent/state.js";

export const REPORT_SNAPSHOT_VERSION = 1 as const;

/** 研报引用：仅供账号页使用，不进入快照 */
export interface ReportRef {
  sessionId: string;
  toolUseId: string;
}

export interface BlockPosition {
  messageIndex: number;
  blockIndex: number;
}

export interface SessionReport {
  toolUseId: string;
  /** tool_result 所在轮次；旧记录可缺省 */
  turnId: string | null;
  toolUse: BlockPosition;
  toolResult: BlockPosition;
  summary: ExplorationSummary;
  /** tool_result 为错误（探索失败或取消中间记录） */
  isError: boolean;
}

export type ShareableCheck = { ok: true } | { ok: false; reason: string };

// ─── 规模上限 ───

export const SNAPSHOT_LIMITS = {
  text: 2000,
  narrative: 4000,
  goal: 500,
  findings: 30,
  threads: 20,
  eventsPerThread: 12,
  relationsPerThread: 40,
  evidence: 150,
  entitiesPerFinding: 12,
  kuPerFinding: 12,
  seeds: 12,
  bytes: 512 * 1024,
} as const;

const FINDING_CATEGORIES = new Set(["pattern_violation", "concentration", "chain", "absence"]);
const CONFIDENCE = new Set(["high", "medium", "low"]);
const RELATION_TYPES = new Set(["causal", "temporal", "entity_shared", "contradiction"]);
const DATA_TYPES = new Set(["structural_fact", "streaming_snapshot", "aggregate_metric", "unknown"]);

// ─── 解析与结构校验 ───

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 校验一条 Finding 的结构；缺 statement / 证据引用（至少一条字符串 KU 编号）时视为坏数据 */
export function isValidFinding(value: unknown): value is Finding {
  if (!isRecord(value)) return false;
  if (typeof value.statement !== "string" || !value.statement.trim()) return false;
  if (stringList(value.evidence).length === 0) return false;
  if (!FINDING_CATEGORIES.has(text(value.category))) return false;
  if (!CONFIDENCE.has(text(value.confidence))) return false;
  return true;
}

/** 校验一条 EventThread 的结构：标题为字符串且至少含一条有效事件 */
export function isValidThread(value: unknown): value is EventThread {
  if (!isRecord(value)) return false;
  if (typeof value.title !== "string") return false;
  if (!Array.isArray(value.thread_events)) return false;
  return value.thread_events.some((event) => isRecord(event) && typeof event.ku_id === "string" && !!event.ku_id);
}

/**
 * 从 tool_result 文本解析 ExplorationSummary；行情结果、错误文本、非 JSON 一律返回 null。
 * 只校验顶层形状，字段级问题在投影时逐条剔除。
 */
export function parseExplorationSummary(content: string): ExplorationSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.kind === "market") return null;
  if (typeof parsed.goal !== "string") return null;
  if (!Array.isArray(parsed.findings) || !Array.isArray(parsed.event_threads)) return null;
  if (!isRecord(parsed.stats) || typeof text(parsed.stats.completion_reason) !== "string" || !parsed.stats.completion_reason) return null;
  return parsed as unknown as ExplorationSummary;
}

interface IndexedBlock {
  id: string;
  position: BlockPosition;
  turnId: string | null;
  /** 同一 ID 出现多次时无法确定配对 */
  ambiguous: boolean;
}

function indexBlocks(messages: ChatMessage[], kind: "tool_use" | "tool_result"): Map<string, IndexedBlock> {
  const index = new Map<string, IndexedBlock>();
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((block, blockIndex) => {
      let id: string | undefined;
      if (kind === "tool_use") {
        if (block.type !== "tool_use" || block.name !== "graph_explore") return;
        id = block.id;
      } else {
        if (block.type !== "tool_result") return;
        id = block.tool_use_id;
      }
      if (!id) return;
      const existing = index.get(id);
      if (existing) {
        existing.ambiguous = true;
        return;
      }
      index.set(id, { id, position: { messageIndex, blockIndex }, turnId: message.turn_id ?? null, ambiguous: false });
    });
  });
  return index;
}

/** 列出会话内全部可定位的研报（按 tool_use 出现顺序） */
export function listSessionReports(messages: ChatMessage[]): SessionReport[] {
  const uses = indexBlocks(messages, "tool_use");
  const results = indexBlocks(messages, "tool_result");
  const reports: SessionReport[] = [];
  for (const use of uses.values()) {
    if (use.ambiguous) continue;
    const result = results.get(use.id);
    if (!result || result.ambiguous) continue;
    const block = messages[result.position.messageIndex].content;
    if (!Array.isArray(block)) continue;
    const toolResult = block[result.position.blockIndex];
    if (toolResult.type !== "tool_result") continue;
    const summary = parseExplorationSummary(toolResult.content);
    if (!summary) continue;
    reports.push({
      toolUseId: use.id,
      turnId: result.turnId ?? use.turnId,
      toolUse: use.position,
      toolResult: result.position,
      summary,
      isError: toolResult.is_error === true,
    });
  }
  return reports;
}

export function findSessionReport(messages: ChatMessage[], toolUseId: string): SessionReport | null {
  if (!toolUseId) return null;
  return listSessionReports(messages).find((report) => report.toolUseId === toolUseId) ?? null;
}

/** 报告内容版本：规范化 JSON 的 SHA-256 前 16 位；内容不变则版本不变 */
export function reportVersion(summary: ExplorationSummary): string {
  return createHash("sha256").update(JSON.stringify(summary)).digest("hex").slice(0, 16);
}

// ─── 快照投影 ───

export interface ResearchReportSnapshot {
  version: typeof REPORT_SNAPSHOT_VERSION;
  /** 快照生成时间 */
  generated_at: string;
  goal: string;
  seed_entities: string[];
  stats: ExplorationSummary["stats"];
  reliability_note: string | null;
  findings: Finding[];
  event_threads: EventThread[];
  evidence_records: EvidenceRecord[];
  /** 投影时的截断/剔除说明，公开页并入局限 */
  notes: string[];
}

function clip(value: string, limit: number): string {
  const text = value.trim();
  return text.length > limit ? text.slice(0, limit) : text;
}

function pickEnum<T extends string>(value: unknown, allowed: Set<string>, fallback: T): T {
  const text = typeof value === "string" ? value : "";
  return (allowed.has(text) ? text : fallback) as T;
}

function projectFinding(raw: Finding, notes: Set<string>): Finding | null {
  if (!isValidFinding(raw)) {
    notes.add("部分发现缺少结论或证据引用，未纳入分享。");
    return null;
  }
  const entities = stringList(raw.entities_involved).map((item) => clip(item, 200)).slice(0, SNAPSHOT_LIMITS.entitiesPerFinding);
  if (stringList(raw.entities_involved).length > SNAPSHOT_LIMITS.entitiesPerFinding) notes.add("部分发现涉及的实体过多，分享时只保留前若干个。");
  // 只保留非空字符串 KU；数值 / null 等异常引用在投影时剔除
  const evidence = stringList(raw.evidence).map((item) => clip(item, 200)).filter(Boolean).slice(0, SNAPSHOT_LIMITS.kuPerFinding);
  if (stringList(raw.evidence).length > SNAPSHOT_LIMITS.kuPerFinding) notes.add("部分发现引用的证据过多，分享时只保留前若干条。");
  const finding: Finding = {
    id: clip(text(raw.id), 120) || "finding",
    category: pickEnum(raw.category, FINDING_CATEGORIES, "absence"),
    statement: clip(raw.statement, SNAPSHOT_LIMITS.text),
    confidence: pickEnum(raw.confidence, CONFIDENCE, "low"),
    evidence,
    entities_involved: entities,
    relation_to_goal: clip(text(raw.relation_to_goal), SNAPSHOT_LIMITS.text),
    discovered_at_step: typeof raw.discovered_at_step === "number" ? raw.discovered_at_step : 0,
  };
  if (typeof raw.conflict_with === "string" && raw.conflict_with.trim()) finding.conflict_with = clip(raw.conflict_with, 200);
  return finding;
}

function projectThread(raw: EventThread, notes: Set<string>): EventThread | null {
  if (!isRecord(raw) || typeof raw.title !== "string" || !Array.isArray(raw.thread_events)) {
    notes.add("部分事件脉络缺少事件记录，未纳入分享。");
    return null;
  }
  // 旧摘要可能含 null 事件：先剔除并建立旧下标 → 新下标映射，关系边按映射重排
  const kept = raw.thread_events
    .map((event, index) => ({ event, index }))
    .filter((item) => isRecord(item.event) && typeof item.event.ku_id === "string" && !!item.event.ku_id)
    .slice(0, SNAPSHOT_LIMITS.eventsPerThread);
  if (kept.length === 0) {
    notes.add("部分事件脉络没有有效事件，未纳入分享。");
    return null;
  }
  const rawValidCount = raw.thread_events.filter((event) => isRecord(event) && typeof event.ku_id === "string" && !!event.ku_id).length;
  if (rawValidCount > SNAPSHOT_LIMITS.eventsPerThread) notes.add("部分事件脉络的事件过多，分享时只保留前若干个。");
  const indexMap = new Map(kept.map((item, newIndex) => [item.index, newIndex]));
  const events: ThreadEvent[] = kept.map(({ event }) => ({
    ku_id: clip(text(event.ku_id), 200),
    entity: clip(text(event.entity), 200),
    event_type: clip(text(event.event_type), 120),
    timestamp: clip(text(event.timestamp), 60),
    description: clip(text(event.description), SNAPSHOT_LIMITS.text),
  }));
  const relations: ThreadRelation[] = [];
  for (const relation of Array.isArray(raw.relationships) ? raw.relationships : []) {
    if (!isRecord(relation)) continue;
    const fromIdx = typeof relation.from_idx === "number" ? indexMap.get(relation.from_idx) : undefined;
    const toIdx = typeof relation.to_idx === "number" ? indexMap.get(relation.to_idx) : undefined;
    // 引用已剔除或截断事件的关系不再成立
    if (fromIdx === undefined || toIdx === undefined) continue;
    if (relations.length >= SNAPSHOT_LIMITS.relationsPerThread) {
      notes.add("部分事件脉络的关系过多，分享时只保留前若干条。");
      break;
    }
    relations.push({
      from_idx: fromIdx,
      to_idx: toIdx,
      type: pickEnum(relation.type, RELATION_TYPES, "temporal"),
      reasoning: clip(text(relation.reasoning), SNAPSHOT_LIMITS.text),
    });
  }
  const timeSpan = isRecord(raw.time_span)
    ? { earliest: clip(text(raw.time_span.earliest), 60), latest: clip(text(raw.time_span.latest), 60) }
    : { earliest: "", latest: "" };
  return {
    id: clip(text(raw.id), 120) || "thread",
    title: clip(text(raw.title), 300),
    summary: clip(text(raw.summary), SNAPSHOT_LIMITS.text),
    narrative: clip(text(raw.narrative), SNAPSHOT_LIMITS.narrative),
    thread_events: events,
    relationships: relations,
    time_span: timeSpan,
    confidence: pickEnum(raw.confidence, CONFIDENCE, "low"),
    source_finding_ids: stringList(raw.source_finding_ids).map((item) => clip(item, 120)).slice(0, SNAPSHOT_LIMITS.findings),
  };
}

function projectEvidence(raw: EvidenceRecord, notes: Set<string>): EvidenceRecord | null {
  if (!isRecord(raw) || typeof raw.ku_id !== "string" || !raw.ku_id) {
    notes.add("部分证据记录缺少 KU 编号，未纳入分享。");
    return null;
  }
  const record: EvidenceRecord = {
    ku_id: clip(raw.ku_id, 200),
    entity: clip(text(raw.entity), 200),
    event_type: clip(text(raw.event_type), 120),
    timestamp: clip(text(raw.timestamp), 60),
    description: clip(text(raw.description), SNAPSHOT_LIMITS.text),
  };
  if (typeof raw.cluster_id === "string" && raw.cluster_id) record.cluster_id = clip(raw.cluster_id, 120);
  if (typeof raw.source_step === "number") record.source_step = raw.source_step;
  if (typeof raw.event_data_type === "string") record.event_data_type = pickEnum<EventDataType>(raw.event_data_type, DATA_TYPES, "unknown");
  return record;
}

/**
 * 从报告摘要构造可对外展示的快照：逐字段白名单、限制文本与记录规模。
 * 省略未入报告的对话、诊断与内部引用；被剔除或截断时在 notes 中说明。
 */
export function projectReportSnapshot(summary: ExplorationSummary, generatedAt = new Date().toISOString()): ResearchReportSnapshot {
  const notes = new Set<string>();
  const rawFindings = Array.isArray(summary.findings) ? summary.findings : [];
  const validFindings = rawFindings.map((item) => projectFinding(item, notes)).filter((item): item is Finding => item !== null);
  if (validFindings.length > SNAPSHOT_LIMITS.findings) notes.add("发现数量过多，分享时只保留前若干条。");
  const findings = validFindings.slice(0, SNAPSHOT_LIMITS.findings);

  const rawThreads = Array.isArray(summary.event_threads) ? summary.event_threads : [];
  const validThreads = rawThreads.map((item) => projectThread(item, notes)).filter((item): item is EventThread => item !== null);
  if (validThreads.length > SNAPSHOT_LIMITS.threads) notes.add("事件脉络过多，分享时只保留前若干条。");
  const threads = validThreads.slice(0, SNAPSHOT_LIMITS.threads);

  // 只收录剪裁后的发现与脉络实际引用的证据：摘要里未被引用的证据记录不随快照分享
  const referenced = new Set<string>();
  for (const finding of findings) for (const kuId of finding.evidence) referenced.add(kuId);
  for (const thread of threads) for (const event of thread.thread_events) referenced.add(event.ku_id);

  const rawEvidence = Array.isArray(summary.evidence_records) ? summary.evidence_records : [];
  const seen = new Set<string>();
  const evidence: EvidenceRecord[] = [];
  for (const item of rawEvidence) {
    if (!isRecord(item) || typeof item.ku_id !== "string" || !referenced.has(item.ku_id)) continue;
    const record = projectEvidence(item, notes);
    if (!record || seen.has(record.ku_id)) continue;
    seen.add(record.ku_id);
    evidence.push(record);
    if (evidence.length >= SNAPSHOT_LIMITS.evidence) {
      notes.add("证据记录过多，分享时只保留前若干条。");
      break;
    }
  }

  const stats = isRecord(summary.stats) ? summary.stats : ({} as ExplorationSummary["stats"]);
  const snapshot: ResearchReportSnapshot = {
    version: REPORT_SNAPSHOT_VERSION,
    generated_at: generatedAt,
    goal: clip(text(summary.goal), SNAPSHOT_LIMITS.goal),
    seed_entities: stringList(summary.seed_entities).map((item) => clip(item, 200)).slice(0, SNAPSHOT_LIMITS.seeds),
    stats: {
      steps: Number(stats.steps) || 0,
      entities_visited: Number(stats.entities_visited) || 0,
      findings_count: Number(stats.findings_count) || 0,
      events_buffered: Number(stats.events_buffered) || 0,
      completion_reason: clip(text(stats.completion_reason), 60),
    },
    reliability_note: typeof summary.reliability_note === "string" && summary.reliability_note.trim()
      ? clip(summary.reliability_note, SNAPSHOT_LIMITS.text)
      : null,
    findings,
    event_threads: threads,
    evidence_records: evidence,
    notes: [...notes],
  };
  return snapshot;
}

export function snapshotBytes(snapshot: ResearchReportSnapshot): number {
  return Buffer.byteLength(JSON.stringify(snapshot), "utf-8");
}

// ─── 快照读取校验 ───

const SNAPSHOT_ROOT_KEYS = new Set([
  "version", "generated_at", "goal", "seed_entities", "stats", "reliability_note",
  "findings", "event_threads", "evidence_records", "notes",
]);
const FINDING_KEYS = new Set(["id", "category", "statement", "confidence", "evidence", "entities_involved", "relation_to_goal", "discovered_at_step", "conflict_with"]);
const THREAD_KEYS = new Set(["id", "title", "summary", "narrative", "thread_events", "relationships", "time_span", "confidence", "source_finding_ids"]);
const EVENT_KEYS = new Set(["ku_id", "entity", "event_type", "timestamp", "description"]);
const RELATION_KEYS = new Set(["from_idx", "to_idx", "type", "reasoning"]);
const EVIDENCE_KEYS = new Set(["ku_id", "entity", "event_type", "timestamp", "description", "cluster_id", "source_step", "event_data_type"]);

function exactKeys(value: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/**
 * 公开读取前校验快照：版本必须是当前版本、根与嵌套字段不得含未声明键、规模在上限内。
 * 任一不满足返回 null（公开端按 404 处理），避免异常数据进入公开页。
 */
export function validateReportSnapshot(value: unknown): ResearchReportSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.version !== REPORT_SNAPSHOT_VERSION) return null;
  if (!exactKeys(value, SNAPSHOT_ROOT_KEYS)) return null;
  if (typeof value.generated_at !== "string" || typeof value.goal !== "string") return null;
  if (!Array.isArray(value.seed_entities) || !value.seed_entities.every((item) => typeof item === "string")) return null;
  if (!isRecord(value.stats) || !exactKeys(value.stats, new Set(["steps", "entities_visited", "findings_count", "events_buffered", "completion_reason"]))) return null;
  if (value.reliability_note !== null && typeof value.reliability_note !== "string") return null;
  if (!Array.isArray(value.notes) || !value.notes.every((item) => typeof item === "string")) return null;
  if (!Array.isArray(value.findings) || value.findings.length > SNAPSHOT_LIMITS.findings) return null;
  for (const finding of value.findings) {
    if (!isRecord(finding) || !exactKeys(finding, FINDING_KEYS) || !isValidFinding(finding)) return null;
  }
  if (!Array.isArray(value.event_threads) || value.event_threads.length > SNAPSHOT_LIMITS.threads) return null;
  for (const thread of value.event_threads) {
    if (!isRecord(thread) || !exactKeys(thread, THREAD_KEYS) || !isValidThread(thread)) return null;
    if (thread.thread_events.length > SNAPSHOT_LIMITS.eventsPerThread) return null;
    for (const event of thread.thread_events) {
      if (!isRecord(event) || !exactKeys(event, EVENT_KEYS)) return null;
    }
    if (!Array.isArray(thread.relationships) || thread.relationships.length > SNAPSHOT_LIMITS.relationsPerThread) return null;
    for (const relation of thread.relationships) {
      if (!isRecord(relation) || !exactKeys(relation, RELATION_KEYS)) return null;
    }
  }
  if (!Array.isArray(value.evidence_records) || value.evidence_records.length > SNAPSHOT_LIMITS.evidence) return null;
  for (const record of value.evidence_records) {
    if (!isRecord(record) || !exactKeys(record, EVIDENCE_KEYS)) return null;
  }
  if (Buffer.byteLength(JSON.stringify(value), "utf-8") > SNAPSHOT_LIMITS.bytes) return null;
  return value as unknown as ResearchReportSnapshot;
}

/** 判断报告能否生成只读链接；不能时给出所有者可读的原因 */
export function checkShareable(report: SessionReport | null): ShareableCheck {
  if (!report) return { ok: false, reason: "报告尚未保存，无法分享。" };
  if (report.isError) return { ok: false, reason: "该调查未正常完成，无法分享。" };
  const reason = report.summary.stats?.completion_reason;
  if (reason === "cancelled") return { ok: false, reason: "已取消的调查没有完整结果，无法分享。" };
  if (reason === "mcp_unavailable") return { ok: false, reason: "知识图谱不可用，本次没有可分享的结果。" };
  const hasFindings = Array.isArray(report.summary.findings) && report.summary.findings.some(isValidFinding);
  const hasEvidence = Array.isArray(report.summary.event_threads) && report.summary.event_threads.some(isValidThread);
  if (!hasFindings && !hasEvidence) return { ok: false, reason: "报告没有可用的发现或事件证据，无法分享。" };
  // 与写入 / 读取端使用同一份投影与校验：预览说能分享，生成的链接就必须能读
  const snapshot = projectReportSnapshot(report.summary);
  if (!validateReportSnapshot(snapshot)) return { ok: false, reason: "报告内容无法生成可读取的快照，无法分享。" };
  if (snapshotBytes(snapshot) > SNAPSHOT_LIMITS.bytes) return { ok: false, reason: "报告内容过大，无法生成分享快照。" };
  return { ok: true };
}
