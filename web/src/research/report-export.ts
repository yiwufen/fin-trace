// 研报 Markdown 导出与剪贴板 — 纯序列化，只消费当前报告数据（#74）
//
// 工作台、公开页与打印共用同一份摘要；导出不携带私人会话链接、运行信息或分享凭据。
import type { EvidenceRecord, ExplorationSummary, Finding, ThreadEvent } from "../types";
import { RELATION_LABELS, CONFIDENCE_LABELS, CATEGORY_LABELS, formatEventDate, buildResearchPaths, type ResearchPath } from "./model";
import { reportStatus, clipText, threadEventCount } from "./report-model";
import { safeSourceUrl } from "../intelligence/format";

const MAX_FIELD = 4000;

/** 行内文本转义：Markdown 保留字符按需加反斜杠；换行合并为空格，控制字符剔除 */
export function escapeMarkdownText(value: string): string {
  const text = (value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
  return clipText(text, MAX_FIELD)
    .replace(/\\/g, "\\\\")
    .replace(/([`*_[\]<>"~|])/g, "\\$1")
    .replace(/\n+/g, "  \n");
}

/** 标题行转义：额外处理行首的块级标记字符（# / - / + / = / >）与 !；换行合并为单个空格 */
export function escapeMarkdownHeading(value: string): string {
  return escapeMarkdownText(value)
    .replace(/ *\n */g, " ")
    .replace(/^([#\-+=>])/, "\\$1")
    .replace(/!/g, "\\!");
}

/** KU 等代码片段：反引号按 Markdown 规则用更长的反引号包裹 */
export function codeSpan(value: string): string {
  const text = (value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!text) return "";
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function list(items: string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

function relationLine(path: ResearchPath, edgeIndex: number): string {
  const edge = path.edges.find((item) => item.index === edgeIndex);
  if (!edge) return "";
  const from = path.nodes.find((node) => node.index === edge.from_idx)?.event;
  const to = path.nodes.find((node) => node.index === edge.to_idx)?.event;
  const label = RELATION_LABELS[edge.type];
  if (!from || !to) return `- ${label}：模型给出关系理由但对应事件缺失`;
  return `- 事件 ${edge.from_idx + 1} → 事件 ${edge.to_idx + 1} ${label}：${escapeMarkdownText(edge.reasoning || "未提供关系理由")}`;
}

function findingSection(finding: Finding, index: number, evidence: Map<string, EvidenceRecord>): string[] {
  const lines = [
    `### ${index + 1}. ${escapeMarkdownHeading(finding.statement)}`,
    "",
    `- 类别：${CATEGORY_LABELS[finding.category] ?? finding.category} · 置信度：${CONFIDENCE_LABELS[finding.confidence] ?? finding.confidence} · 发现于第 ${finding.discovered_at_step ?? "?"} 步`,
  ];
  if (finding.relation_to_goal) lines.push(`- 与问题的关系：${escapeMarkdownText(finding.relation_to_goal)}`);
  if (finding.entities_involved?.length) lines.push(`- 涉及实体：${finding.entities_involved.map(escapeMarkdownText).join("、")}`);
  if (finding.evidence?.length) lines.push(`- 证据 KU：${finding.evidence.map(codeSpan).join("、")}`);
  if (finding.conflict_with) lines.push(`- 与其他发现存在矛盾：${escapeMarkdownText(finding.conflict_with)}`);
  for (const kuId of finding.evidence ?? []) {
    const record = evidence.get(kuId);
    if (!record?.description) continue;
    lines.push(`  - ${codeSpan(kuId)} ${escapeMarkdownText(record.entity || "实体未提供")}：${escapeMarkdownText(record.description)}`);
  }
  lines.push("");
  return lines;
}

function eventLine(event: ThreadEvent, index: number): string {
  const date = event.timestamp ? formatEventDate(event.timestamp) : "日期未提供";
  const type = event.event_type ? ` · ${escapeMarkdownText(event.event_type)}` : "";
  return `${index + 1}. ${date} ${escapeMarkdownText(event.entity || "实体未提供")}${type} — ${escapeMarkdownText(event.description || "上游未提供事件描述")}（KU ${codeSpan(event.ku_id)}）`;
}

export interface ReportMarkdownOptions {
  /** 快照投影说明，并入局限 */
  notes?: string[];
  /** 公开快照生成时间（可选） */
  generatedAt?: string;
  /** 公开页脚注 */
  footer?: string;
}

/** 从报告摘要生成 Markdown：标题、状态、统计、发现及置信度、事件顺序及关系、引用 KU、证据和局限 */
export function reportToMarkdown(summary: ExplorationSummary, options: ReportMarkdownOptions = {}): string {
  const status = reportStatus(summary, options.notes ?? []);
  const findings = Array.isArray(summary.findings) ? summary.findings : [];
  const threads = Array.isArray(summary.event_threads) ? summary.event_threads : [];
  const seeds = Array.isArray(summary.seed_entities) ? summary.seed_entities : [];
  const paths = buildResearchPaths(summary);
  const evidence = new Map<string, EvidenceRecord>();
  for (const path of paths) for (const node of path.nodes) if (node.event?.ku_id && !evidence.has(node.event.ku_id)) evidence.set(node.event.ku_id, { ku_id: node.event.ku_id, entity: node.event.entity, event_type: node.event.event_type, timestamp: node.event.timestamp, description: node.event.description });
  for (const record of Array.isArray(summary.evidence_records) ? summary.evidence_records : []) if (record?.ku_id) evidence.set(record.ku_id, record);
  const stats = summary.stats;

  const out: string[] = [];
  out.push(`# ${escapeMarkdownHeading(summary.goal || "未命名调查")}`, "");
  out.push(`> **${escapeMarkdownText(status.title)}** — ${escapeMarkdownText(status.description)}`, "");
  if (options.generatedAt) out.push(`> 快照生成时间：${escapeMarkdownText(options.generatedAt)}`, "");
  out.push("## 调查概览", "");
  out.push(list([
    `状态：${escapeMarkdownText(status.title)}`,
    `调查步骤：${stats?.steps ?? 0}`,
    `访问实体：${stats?.entities_visited ?? 0}`,
    `缓冲事件：${stats?.events_buffered ?? 0}`,
    `初始实体：${seeds.length}`,
    `可用发现：${findings.length}`,
    `事件脉络：${threads.length}（${threadEventCount(threads)} 个事件）`,
  ]), "");
  if (seeds.length) out.push(`调查范围：${seeds.map(escapeMarkdownText).join("、")}`, "");

  out.push(`## 关键发现（${findings.length}）`, "");
  if (findings.length === 0) out.push("本次摘要没有可用发现。未发现信号不等于关系在现实中不存在。", "");
  findings.forEach((finding, index) => out.push(...findingSection(finding, index, evidence)));

  out.push(`## 事件脉络（${threads.length}）`, "");
  if (threads.length === 0) out.push("没有可展示的事件脉络。", "");
  paths.forEach((path, index) => {
    out.push(`### 脉络 ${index + 1}：${escapeMarkdownHeading(path.title)}`, "");
    if (path.summary) out.push(`摘要：${escapeMarkdownText(path.summary)}`, "");
    const span = path.time_span?.earliest
      ? `${formatEventDate(path.time_span.earliest)} — ${formatEventDate(path.time_span.latest)}`
      : "时间未提供";
    out.push(`- 时间跨度：${span} · 置信度：${CONFIDENCE_LABELS[path.confidence] ?? path.confidence} · ${path.nodes.length} 个事件 · ${path.edges.length} 条关系`);
    if (path.narrative) out.push("", "模型叙事（不作为独立证据）：", "", escapeMarkdownText(path.narrative), "");
    out.push("事件顺序：", "");
    path.nodes.forEach((node, eventIndex) => out.push(eventLine(node.event, eventIndex)));
    out.push("");
    if (path.edges.length) {
      out.push("事件关系（由调查模型标记）：", "");
      path.edges.forEach((_edge, edgeIndex) => out.push(relationLine(path, edgeIndex)));
      out.push("");
    }
  });

  const referenced = new Set<string>();
  for (const finding of findings) for (const kuId of finding.evidence ?? []) referenced.add(kuId);
  for (const path of paths) for (const node of path.nodes) referenced.add(node.event.ku_id);
  const records = [...referenced].map((kuId) => evidence.get(kuId)).filter((record): record is EvidenceRecord => !!record);
  out.push(`## 引用证据（${records.length}）`, "");
  if (records.length === 0) out.push("摘要未保存证据正文。", "");
  for (const record of records) {
    out.push(`### ${codeSpan(record.ku_id)}`, "");
    out.push(list([
      `实体：${escapeMarkdownText(record.entity || "实体未提供")}`,
      `事件类型：${escapeMarkdownText(record.event_type || "未提供")}`,
      `时间：${escapeMarkdownText(record.timestamp ? formatEventDate(record.timestamp) : "日期未提供")}`,
      `数据分类：${escapeMarkdownText(record.event_data_type ?? "未分类")}`,
    ]));
    if (record.description) out.push("", escapeMarkdownText(record.description));
    const source = safeSourceUrl(record.source_url);
    if (source) out.push("", `来源：${source}`);
    out.push("");
  }

  out.push("## 局限与说明", "");
  out.push(list([
    "模型置信度不是事实正确概率。未发现信号不等于关系在现实中不存在。",
    "事件关系由调查模型标记；时序相邻和实体共现本身不等于因果或已确认的业务关系。",
    ...status.limitations.map(escapeMarkdownText),
  ]), "");
  if (options.footer) out.push(options.footer, "");
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ─── 剪贴板 ───

export type CopyResult = "copied" | "unavailable" | "failed";

/**
 * 复制到剪贴板。只在安全上下文且 Clipboard API 可用时尝试；被禁用或失败时返回非 copied，
 * 由调用方展示可选中全文供手动复制。
 */
export async function copyToClipboard(text: string): Promise<CopyResult> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText || !window.isSecureContext) return "unavailable";
  try {
    await navigator.clipboard.writeText(text);
    return "copied";
  } catch {
    return "failed";
  }
}
