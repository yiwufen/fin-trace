import type {
  EventThread,
  EvidenceRecord,
  ExplorationSummary,
  Finding,
  ThreadEvent,
  ThreadRelation,
} from "../types";

export interface ResearchPathNode {
  id: string;
  index: number;
  event: ThreadEvent;
}

export interface ResearchPathEdge {
  id: string;
  index: number;
  from_idx: number;
  to_idx: number;
  type: ThreadRelation["type"];
  reasoning: string;
}

export interface ResearchPath {
  id: string;
  title: string;
  summary: string;
  narrative: string;
  confidence: EventThread["confidence"];
  time_span: EventThread["time_span"];
  source_finding_ids: string[];
  nodes: ResearchPathNode[];
  edges: ResearchPathEdge[];
}

export interface ResearchSelection {
  pathIndex: number;
  edgeIndex: number;
}

/** 路径默认选中：优先第一条有效边（用原始 index，过滤无效边后不再连续），否则首个事件节点 */
export type ResearchPathSelection =
  | { type: "node"; pathIndex: number; nodeIndex: number }
  | { type: "edge"; pathIndex: number; edgeIndex: number };

export function defaultPathSelection(
  pathIndex: number,
  path: ResearchPath | undefined,
): ResearchPathSelection | null {
  const firstEdge = path?.edges[0];
  if (firstEdge) return { type: "edge", pathIndex, edgeIndex: firstEdge.index };
  const firstNode = path?.nodes[0];
  if (firstNode) return { type: "node", pathIndex, nodeIndex: firstNode.index };
  return null;
}

/**
 * 推荐追问需要保留当前选中发现/关系的完整上下文（含 KU ID）：
 * 上下文为空时原样返回问题；问题已包含上下文（如点击「基于这条发现继续追问」）时不重复拼入
 */
export function composeSuggestedFollowUp(contextPrompt: string, suggestion: string): string {
  const context = contextPrompt.trim();
  const question = suggestion.trim();
  if (!context) return question;
  if (!question) return context;
  if (question.includes(context)) return question;
  return `${context}\n\n${question}`;
}

/** 按原始 index 查找路径中的关系边。过滤无效边后 index 不连续，不能按数组位置取。 */
export function findPathEdge(
  path: ResearchPath | undefined,
  edgeIndex: number,
): ResearchPathEdge | undefined {
  return path?.edges.find((item) => item.index === edgeIndex);
}

/** 按原始 index 查找路径中的事件节点，与 findPathEdge 同一规则。 */
export function findPathNode(
  path: ResearchPath | undefined,
  nodeIndex: number,
): ResearchPathNode | undefined {
  return path?.nodes.find((item) => item.index === nodeIndex);
}

export type InvestigationTone = "complete" | "limited" | "unavailable" | "cancelled";

export interface InvestigationStatus {
  tone: InvestigationTone;
  title: string;
  description: string;
  limitations: string[];
}

export const RELATION_LABELS: Record<ThreadRelation["type"], string> = {
  causal: "因果推断",
  temporal: "时序关系",
  entity_shared: "实体关联",
  contradiction: "矛盾信号",
};

export const CONFIDENCE_LABELS: Record<Finding["confidence"], string> = {
  high: "较高",
  medium: "中等",
  low: "较低",
};

export const CATEGORY_LABELS: Record<Finding["category"], string> = {
  pattern_violation: "模式异常",
  concentration: "集中度",
  chain: "传导链",
  absence: "缺失信号",
};

const COMPLETION_LABELS: Record<string, string> = {
  sufficient: "调查已收敛",
  depth_exhausted: "达到设定深度",
  token_budget: "达到 Token 预算",
  frontier_empty: "可达关系已检索",
  diminishing_returns: "新增信息趋于减少",
  cancelled: "调查已取消",
  mcp_unavailable: "知识图谱不可用",
};

// ─── 时间解析（与后端 threads.ts 保持一致）───
// 季度 / 月份 / 年份混排时，字符串排序与真实时间顺序不一致，必须按解析值排序。

function parseEventTimestamp(value: string): number {
  const iso = Date.parse(value);
  if (!Number.isNaN(iso)) return iso;
  const quarter = value.match(/^(\d{4})-Q(\d)$/);
  if (quarter) {
    const month = Number.parseInt(quarter[2], 10) * 3 - 2;
    return Date.parse(`${quarter[1]}-${String(month).padStart(2, "0")}-01`);
  }
  const month = value.match(/^(\d{4})-(\d{2})$/);
  if (month) return Date.parse(`${value}-01`);
  const year = value.match(/^(\d{4})$/);
  if (year) return Date.parse(`${value}-01-01`);
  return 0;
}

function spanFromEvents(events: ThreadEvent[]): EventThread["time_span"] {
  const timestamps = events
    .map((event) => event?.timestamp)
    .filter((ts): ts is string => typeof ts === "string" && ts !== "");
  if (timestamps.length === 0) return { earliest: "", latest: "" };
  const dated = timestamps
    .map((ts) => ({ ts, value: parseEventTimestamp(ts) }))
    .filter((item) => item.value > 0)
    .sort((a, b) => a.value - b.value);
  const ordered = dated.length > 0 ? dated.map((item) => item.ts) : [...timestamps].sort();
  return { earliest: ordered[0], latest: ordered[ordered.length - 1] };
}

/** 路径只表达 EventThread 中已校验索引的事件关系，不推导新的业务边。 */
export function buildResearchPaths(summary: ExplorationSummary): ResearchPath[] {
  const threads = Array.isArray(summary?.event_threads) ? summary.event_threads : [];
  return threads.map((thread) => {
    const rawEvents = Array.isArray(thread?.thread_events) ? thread.thread_events : [];
    const relations = Array.isArray(thread?.relationships) ? thread.relationships : [];

    // 旧摘要可能含 null 事件：先剔除并建立旧下标 → 新下标映射，避免节点与边错位
    const kept = rawEvents
      .map((event, index) => ({ event, index }))
      .filter((item) => item.event?.ku_id);
    const indexMap = new Map(kept.map((item, newIndex) => [item.index, newIndex]));
    const events = kept.map((item) => item.event);

    const nodes: ResearchPathNode[] = kept.map((item, newIndex) => ({
      id: `${thread?.id ?? "thread"}:event:${item.index}:${item.event.ku_id}`,
      index: newIndex,
      event: item.event,
    }));

    const edges: ResearchPathEdge[] = relations.flatMap((relation, index) => {
      if (!relation) return [];
      const fromIdx = indexMap.get(relation.from_idx);
      const toIdx = indexMap.get(relation.to_idx);
      if (fromIdx === undefined || toIdx === undefined) return [];
      return [{
        id: `${thread?.id ?? "thread"}:relation:${index}`,
        index,
        from_idx: fromIdx,
        to_idx: toIdx,
        type: relation.type,
        reasoning: relation.reasoning,
      }];
    });

    const fallbackSpan = spanFromEvents(events);
    const timeSpan = thread?.time_span?.earliest && thread?.time_span?.latest
      ? thread.time_span
      : fallbackSpan;

    return {
      id: thread?.id ?? `thread-${nodes[0]?.event?.ku_id ?? "unknown"}`,
      title: thread?.title ?? "未命名事件脉络",
      summary: thread?.summary ?? "",
      narrative: thread?.narrative ?? "",
      confidence: thread?.confidence ?? "low",
      time_span: timeSpan,
      source_finding_ids: Array.isArray(thread?.source_finding_ids) ? thread.source_finding_ids : [],
      nodes,
      edges,
    };
  });
}

/** 新记录优先；旧记录只能从事件脉络恢复有限字段。 */
export function buildEvidenceIndex(summary: ExplorationSummary): Map<string, EvidenceRecord> {
  const index = new Map<string, EvidenceRecord>();
  const threads = Array.isArray(summary?.event_threads) ? summary.event_threads : [];
  for (const thread of threads) {
    const events = Array.isArray(thread?.thread_events) ? thread.thread_events : [];
    for (const event of events) {
      if (!event?.ku_id || index.has(event.ku_id)) continue;
      index.set(event.ku_id, {
        ku_id: event.ku_id,
        entity: event.entity,
        event_type: event.event_type,
        timestamp: event.timestamp,
        description: event.description,
      });
    }
  }
  const records = Array.isArray(summary?.evidence_records) ? summary.evidence_records : [];
  for (const record of records) {
    if (record?.ku_id) index.set(record.ku_id, record);
  }
  return index;
}

export function getInvestigationStatus(summary: ExplorationSummary): InvestigationStatus {
  const reason = summary?.stats?.completion_reason ?? "unknown";
  const findings = Array.isArray(summary?.findings) ? summary.findings : [];
  const note = typeof summary?.reliability_note === "string" ? summary.reliability_note.trim() : "";
  const limitations: string[] = [];
  let tone: InvestigationTone = reason === "cancelled"
    ? "cancelled"
    : reason === "mcp_unavailable" ? "unavailable" : "complete";

  if (note) {
    limitations.push(note);
    if (/失败|强制终止|降级|不可用|取消|未完成|error|unavailable/i.test(note)) {
      // 取消与图谱不可用是更强的状态，不能被备注里的关键词降级成“存在局限”
      tone = tone === "cancelled" || tone === "unavailable" ? tone : "limited";
    }
  }
  if ((summary?.stats?.findings_count ?? 0) > findings.length) {
    const omitted = (summary?.stats?.findings_count ?? 0) - findings.length;
    limitations.push(`为控制对话上下文，本报告展示 ${findings.length} 条发现，另有 ${omitted} 条未纳入摘要。`);
  }
  if (summary?.reliability_note === undefined) {
    limitations.push("这条旧会话未保存调查可靠性备注，无法还原当时的降级与终止原因。");
  }
  if (summary?.evidence_records === undefined) {
    limitations.push("当前为旧版摘要，只能展示事件脉络中的证据，Finding 独有证据可能缺少正文。");
  }
  if (findings.length === 0) {
    limitations.push("本次摘要没有可用 Finding。未发现信号不等于关系在现实中不存在。");
  }

  const title = tone === "limited"
    ? "结果可用，但调查存在局限"
    : tone === "unavailable"
      ? "调查未获得可用结果"
      : tone === "cancelled"
        ? "调查已取消"
        : COMPLETION_LABELS[reason] ?? "调查已结束";
  // 标题已经说明结束方式，说明不再复述同一句话；受限、不可用与取消时也不复述"调查已收敛"。
  const description = tone === "complete"
    ? "调查按设定条件正常结束，以下为本次检索到的发现与脉络。"
    : tone === "limited"
      ? "调查在受限条件下结束，结论只覆盖已获取的证据。"
      : tone === "unavailable"
        ? "知识图谱不可用，本次没有可用的调查结果。"
        : "调查在完成前被取消，以下仅为已获取的部分结果。";
  return { tone, title, description, limitations };
}

export function formatEventDate(timestamp: string): string {
  if (!timestamp) return "日期未提供";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit",
    timeZone: "UTC",
  }).format(date);
}

export function createRelationFollowUpPrompt(
  summary: ExplorationSummary,
  path: ResearchPath,
  edge: ResearchPathEdge,
): string {
  const from = path.nodes.find((node) => node.index === edge.from_idx)?.event;
  const to = path.nodes.find((node) => node.index === edge.to_idx)?.event;
  if (!from || !to) return `请继续核验调查「${summary.goal}」中的关系证据。`;
  return [
    `请基于以下已选关系继续调查「${summary.goal}」。`,
    `事件脉络：${path.title}`,
    `关系：${from.entity}（${from.ku_id}）→ ${to.entity}（${to.ku_id}），模型标记为“${RELATION_LABELS[edge.type]}”。`,
    `模型给出的关系理由：${edge.reasoning}`,
    `起点事件：${from.description}`,
    `终点事件：${to.description}`,
    "请优先核验这些证据是否真正支持该关系，区分已发生事实、时序相邻、因果推断与预测，不要把选中关系视为已确认事实。补充相反证据，并说明当前知识库覆盖之外的局限。",
  ].join("\n");
}

export function createFindingFollowUpPrompt(summary: ExplorationSummary, finding: Finding): string {
  return [
    `请基于以下发现继续调查「${summary.goal}」：「${finding.statement}」`,
    `相关实体：${(finding.entities_involved ?? []).join("、")}`,
    `证据 KU：${(finding.evidence ?? []).join("、")}`,
    "请核验证据与结论的语义支持关系，补充反例或相反证据，并区分事实、推断与预测。",
  ].join("\n");
}

export function suggestFindingQuestions(): string[] {
  return [
    "这些证据中，哪些直接支持结论，哪些只是实体或时间上的关联？",
    "有哪些相反证据会削弱这条发现？",
    "结论中哪些是已发生事实，哪些是预测或推断？",
  ];
}

export function suggestOverviewQuestions(): string[] {
  return [
    "本次调查最重要的证据缺口是什么？",
    "哪些结论只是时序相邻，不能视为因果？",
    "哪些实体或时间范围仍未覆盖？",
  ];
}

export function suggestRelationQuestions(path: ResearchPath, edge: ResearchPathEdge): string[] {
  const from = path.nodes.find((node) => node.index === edge.from_idx)?.event;
  const to = path.nodes.find((node) => node.index === edge.to_idx)?.event;
  return [
    `“${RELATION_LABELS[edge.type]}”有直接证据支持，还是仅由时间顺序推断？`,
    from && to ? `围绕 ${from.entity} 与 ${to.entity}，有哪些相反或削弱这条关系的证据？` : "有哪些相反或削弱这条关系的证据？",
    `这条路径中哪些事件是预测或计划，哪些已经实际发生？`,
    `“${path.title}”还缺哪些关键实体或时间阶段？`,
  ];
}
