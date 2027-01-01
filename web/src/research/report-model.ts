// 研报展示模型 — 定位、快照转换与阅读辅助（纯函数，工作台 / 公共页 / Markdown / 打印共用）
import type { ChatMessage, ExplorationSummary, ResearchReportSnapshot, EvidenceRecord, Finding, EventThread } from "../types";
import { buildEvidenceIndex, getInvestigationStatus, type InvestigationStatus } from "./model";

/** 与服务端 parseExplorationSummary 同一规则：行情、错误文本、非 JSON 一律不是研报 */
export function parseSummaryContent(content: string): ExplorationSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.kind === "market") return null;
  if (typeof record.goal !== "string") return null;
  if (!Array.isArray(record.findings) || !Array.isArray(record.event_threads)) return null;
  if (!record.stats || typeof record.stats !== "object") return null;
  return record as unknown as ExplorationSummary;
}

export interface LocatedReport {
  toolUseId: string;
  summary: ExplorationSummary;
  isError: boolean;
  /** 结果所在轮次；旧记录可缺省 */
  turnId: string | null;
  /** 对应的 tool_use 块是否存在（旧数据可能只剩 tool_result） */
  hasToolUse: boolean;
}

/**
 * 从已持久化消息中按 tool_use_id 定位研报。
 * 同一 ID 重复出现（无法确定配对）、结果缺失或不是研报时返回 null。
 */
export function findMessageReport(messages: ChatMessage[], toolUseId: string): LocatedReport | null {
  if (!toolUseId) return null;
  let useCount = 0;
  let resultCount = 0;
  let found: LocatedReport | null = null;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        if (block.name === "graph_explore" && block.id === toolUseId) useCount++;
      } else if (block.type === "tool_result" && block.tool_use_id === toolUseId) {
        const summary = parseSummaryContent(block.content);
        resultCount++;
        found = summary
          ? { toolUseId, summary, isError: block.is_error === true, turnId: message.turn_id ?? null, hasToolUse: useCount === 1 }
          : null;
      }
    }
  }
  if (resultCount !== 1 || !found || useCount > 1) return null;
  // tool_use 可能出现在 tool_result 之后（旧数据），统一按最终计数回填
  return { ...found, hasToolUse: useCount === 1 };
}

/** 公开快照 → 工作台摘要；投影说明单独返回并并入局限 */
export function snapshotToSummary(snapshot: ResearchReportSnapshot): { summary: ExplorationSummary; notes: string[] } {
  const notes = Array.isArray(snapshot.notes) ? snapshot.notes.filter((item) => typeof item === "string" && item.trim() !== "") : [];
  return {
    summary: {
      goal: snapshot.goal,
      seed_entities: Array.isArray(snapshot.seed_entities) ? snapshot.seed_entities : [],
      findings: Array.isArray(snapshot.findings) ? snapshot.findings : [],
      event_threads: Array.isArray(snapshot.event_threads) ? snapshot.event_threads : [],
      stats: snapshot.stats,
      reliability_note: snapshot.reliability_note,
      evidence_records: Array.isArray(snapshot.evidence_records) ? snapshot.evidence_records : undefined,
    },
    notes,
  };
}

/** 带投影说明的状态：快照 notes 与模型局限合并去重 */
export function reportStatus(summary: ExplorationSummary, notes: string[] = []): InvestigationStatus {
  const status = getInvestigationStatus(summary);
  if (notes.length === 0) return status;
  const merged = [...status.limitations];
  for (const note of notes) if (note && !merged.includes(note)) merged.push(note);
  return { ...status, limitations: merged };
}

/** 报告实际引用的证据索引（thread 事件优先、evidence_records 兜底，与工作台同一规则） */
export function referencedEvidence(summary: ExplorationSummary): Map<string, EvidenceRecord> {
  return buildEvidenceIndex(summary);
}

/** 文本软截断：超长时优先在最近的换行或空白处截断并加省略标记 */
export function clipText(value: string, limit: number): string {
  const text = (value ?? "").replace(/\r\n?/g, "\n").trim();
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  const breakAt = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  return (breakAt > limit * 0.6 ? slice.slice(0, breakAt) : slice).trimEnd() + "…";
}

export function findingCountLabel(findings: Finding[]): string {
  return `${findings.length} 条`;
}

export function threadEventCount(threads: EventThread[]): number {
  return threads.reduce((total, thread) => total + (thread.thread_events?.length ?? 0), 0);
}
