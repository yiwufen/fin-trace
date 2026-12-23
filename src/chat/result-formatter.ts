// 探索结果格式化 — ExplorationOutput → ExplorationSummary
//
// 职责：
//   1. findings > 30 按 confidence 排序截断到 top 15
//   2. 排除 exploration_log（太大会撑爆外层上下文）
//   3. 保留 reliability_note；只为摘要实际引用的 KU 生成 evidence_records
//      （截断后 findings.evidence ∪ event_threads.thread_events，去重；优先取 raw_event_archive 的完整记录，
//        无 archive 时退回 thread_events 构造缺省记录，不补造 source_step / event_data_type；绝不导出完整 archive）
//   4. reliability_note / evidence_records 只服务工作台（SSE + 持久化 tool_result）。
//      外层 LLM 当前 turn 与历史 turn 的 tool_result 都必须经 sanitizeToolResultForLlm 剔除这两个字段，
//      保证 LLM 看到的形状与引入它们之前完全一致（见 loop.ts）

import type {
  ExplorationOutput,
  Finding,
  EventThread,
  RawEvent,
  ThreadEvent,
} from "../agent/state.js";
import type { EvidenceRecord, ExplorationSummary } from "./types.js";

const MAX_FINDINGS = 30;
const TOP_FINDINGS = 15;

const CONFIDENCE_ORDER: Record<Finding["confidence"], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export function formatExplorationResult(
  output: ExplorationOutput,
  goal: string,
  seedEntities: string[],
  rawEventArchive: RawEvent[] = [],
): ExplorationSummary {
  let findings = output.findings;

  // 截断：超过 30 条时按 confidence 排序，取 top 15
  if (findings.length > MAX_FINDINGS) {
    findings = [...findings]
      .sort((a, b) => CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence])
      .slice(0, TOP_FINDINGS);
  }

  return {
    goal,
    seed_entities: seedEntities,
    findings,
    event_threads: output.event_threads,
    stats: {
      steps: output.exploration_meta.stats.steps,
      entities_visited: output.exploration_meta.stats.entities_visited,
      findings_count: output.exploration_meta.stats.findings_count,
      events_buffered: output.exploration_meta.stats.events_buffered,
      completion_reason: output.exploration_meta.completion_reason,
    },
    reliability_note: output.exploration_meta.reliability_note,
    evidence_records: collectEvidenceRecords(findings, output.event_threads, rawEventArchive),
  };
}

// ─── 证据记录收集 ───
//
// 只收集摘要实际引用的 KU：截断后 findings 的 evidence 与所有 event_threads 的 thread_events。
// 同一 KU 只输出一次，先按 findings 引用顺序，再按 thread_events 顺序。
// 优先使用 raw archive 的完整记录（显式挑选字段，不透传 archive 对象上的其他属性）；
// 找不到时用 thread_events 构造缺省记录，不补造 source_step / event_data_type；
// 两处都没有的 KU 无法构造，直接跳过。

function collectEvidenceRecords(
  findings: Finding[],
  eventThreads: EventThread[],
  rawEventArchive: RawEvent[],
): EvidenceRecord[] {
  const archiveByKuId = new Map<string, RawEvent>();
  for (const event of rawEventArchive) {
    if (!archiveByKuId.has(event.ku_id)) archiveByKuId.set(event.ku_id, event);
  }

  const threadEventByKuId = new Map<string, ThreadEvent>();
  for (const thread of eventThreads) {
    for (const threadEvent of thread.thread_events ?? []) {
      if (!threadEventByKuId.has(threadEvent.ku_id)) threadEventByKuId.set(threadEvent.ku_id, threadEvent);
    }
  }

  const seen = new Set<string>();
  const records: EvidenceRecord[] = [];

  const add = (kuId: string): void => {
    if (seen.has(kuId)) return;
    seen.add(kuId);

    const raw = archiveByKuId.get(kuId);
    if (raw) {
      records.push({
        ku_id: raw.ku_id,
        entity: raw.entity,
        event_type: raw.event_type,
        timestamp: raw.timestamp,
        description: raw.description,
        ...(raw.cluster_id !== undefined ? { cluster_id: raw.cluster_id } : {}),
        ...(raw.source_step !== undefined ? { source_step: raw.source_step } : {}),
        ...(raw.event_data_type !== undefined ? { event_data_type: raw.event_data_type } : {}),
      });
      return;
    }

    const threadEvent = threadEventByKuId.get(kuId);
    if (threadEvent) {
      records.push({
        ku_id: threadEvent.ku_id,
        entity: threadEvent.entity,
        event_type: threadEvent.event_type,
        timestamp: threadEvent.timestamp,
        description: threadEvent.description,
      });
    }
  };

  for (const finding of findings) {
    for (const kuId of finding.evidence ?? []) add(kuId);
  }
  for (const thread of eventThreads) {
    for (const threadEvent of thread.thread_events ?? []) add(threadEvent.ku_id);
  }

  return records;
}

// ─── 外层 LLM 净化 ───
//
// reliability_note / evidence_records 只服务工作台，绝不进入外层 LLM 上下文（当前 turn 与历史 turn 均适用）。
// 剔除后的形状与引入这两个字段之前的 ExplorationSummary 完全一致。

/**
 * 从序列化的 tool_result 文本中剔除工作台字段，返回送外层 LLM 的内容。
 * - 解析失败或顶层不是对象（错误文本、非 JSON）→ 原样返回
 * - 本身不含这两个字段 → 原样返回，不做无意义的重新序列化
 * - 含任一字段 → 删除后重新序列化，其余字段保持不变
 * 不修改任何持久化消息，只返回新的字符串。
 */
export function sanitizeToolResultForLlm(content: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return content;
  }

  const record = parsed as Record<string, unknown>;
  if (!("reliability_note" in record) && !("evidence_records" in record)) {
    return content;
  }

  delete record.reliability_note;
  delete record.evidence_records;
  return JSON.stringify(record);
}
