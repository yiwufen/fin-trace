// Event Thread 构建与验证 — v3: 使用 raw_event_archive（替代 event_buffer）

import type { RawEvent, EventThread, ThreadEvent, ThreadRelation } from "./state.js";

const VALID_RELATION_TYPES = new Set(["causal", "temporal", "entity_shared", "contradiction"]);

// 最少事件数：2 个事件只是"关系"，不是故事线
const MIN_THREAD_EVENTS = 3;

export interface ThreadValidationResult {
  threads: EventThread[];
  warnings: string[];
}

// ─── 时间解析 ───

function parseTimestamp(ts: string): number {
  const iso = Date.parse(ts);
  if (!isNaN(iso)) return iso;

  const quarterMatch = ts.match(/^(\d{4})-Q(\d)$/);
  if (quarterMatch) {
    const month = parseInt(quarterMatch[2]) * 3 - 2;
    return Date.parse(`${quarterMatch[1]}-${String(month).padStart(2, "0")}-01`);
  }

  const monthMatch = ts.match(/^(\d{4})-(\d{2})$/);
  if (monthMatch) return Date.parse(`${ts}-01`);

  const yearMatch = ts.match(/^(\d{4})$/);
  if (yearMatch) return Date.parse(`${ts}-01-01`);

  return 0;
}

// ─── 输入容错辅助（LLM 输出 / 旧会话可能缺字段）───

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function threadLabel(thread: EventThread): string {
  if (typeof thread.title === "string" && thread.title) return thread.title;
  return typeof thread.id === "string" && thread.id ? thread.id : "untitled";
}

// ─── 归档回填 ───
// ThreadEvent 的五个字段一律取 raw_event_archive 中同 KU 记录：FINALIZE LLM 复述的
// entity / event_type / timestamp / description 可能与原文不一致，回填后工作台展示的证据
// 与路径节点使用同一份原文。

function backfillEvent(archiveEvent: RawEvent): ThreadEvent {
  return {
    ku_id: archiveEvent.ku_id,
    entity: archiveEvent.entity,
    event_type: archiveEvent.event_type,
    timestamp: archiveEvent.timestamp,
    description: archiveEvent.description,
  };
}

// ─── 时间跨度（time_span 缺失时由保留事件补齐）───
// 可解析的时间按先后比较（ISO / 季度 / 月份 / 年份），无法解析的退回字符串比较。

function computeTimeSpan(events: ThreadEvent[]): { earliest: string; latest: string } {
  const timestamps = events
    .map((event) => event.timestamp)
    .filter((ts): ts is string => typeof ts === "string" && ts !== "");
  if (timestamps.length === 0) return { earliest: "", latest: "" };

  // 可解析与不可解析的值分组处理：混用单一比较器会破坏传递性，导致首尾取到非日期字符串
  const parseable = timestamps
    .map((ts) => ({ ts, value: parseTimestamp(ts) }))
    .filter((item) => item.value > 0)
    .sort((a, b) => a.value - b.value);
  if (parseable.length > 0) {
    return { earliest: parseable[0].ts, latest: parseable[parseable.length - 1].ts };
  }
  const sorted = [...timestamps].sort();
  return { earliest: sorted[0], latest: sorted[sorted.length - 1] };
}

// ─── Thread 验证 ───

export function validateThreads(
  threads: EventThread[],
  rawEventArchive: RawEvent[],
): ThreadValidationResult {
  // 同一 ku_id 在归档中重复时取首条，与原先 find 的行为一致
  const archiveByKuId = new Map<string, RawEvent>();
  for (const archiveEvent of asArray(rawEventArchive) as RawEvent[]) {
    if (!isRecord(archiveEvent) || typeof archiveEvent.ku_id !== "string") continue;
    if (!archiveByKuId.has(archiveEvent.ku_id)) {
      archiveByKuId.set(archiveEvent.ku_id, archiveEvent);
    }
  }

  const validThreads: EventThread[] = [];
  const warnings: string[] = [];

  for (const rawThread of asArray(threads)) {
    if (!isRecord(rawThread)) {
      warnings.push("忽略非对象的 thread 输入");
      continue;
    }
    const thread = rawThread as unknown as EventThread;
    const problems: string[] = [];

    // 校验 1 + 1b: ku_id 存在性 + 流式快照过滤，保留事件按归档回填。
    // indexMap 记录旧下标 → 新下标；被剔除的事件没有映射，供下方关系边重排使用。
    const indexMap = new Map<number, number>();
    const keptEvents: ThreadEvent[] = [];
    const snapshotRemoved: string[] = [];

    for (const [oldIdx, rawEvent] of asArray(thread.thread_events).entries()) {
      const kuId = isRecord(rawEvent) && typeof rawEvent.ku_id === "string" ? rawEvent.ku_id : "";
      const archiveEvent = kuId ? archiveByKuId.get(kuId) : undefined;

      if (!archiveEvent) {
        problems.push(`事件 ${kuId || `#${oldIdx}`} 不在 raw_event_archive 中 — hallucination`);
        continue;
      }
      if (archiveEvent.event_data_type === "streaming_snapshot") {
        snapshotRemoved.push(kuId);
        continue;
      }

      indexMap.set(oldIdx, keptEvents.length);
      keptEvents.push(backfillEvent(archiveEvent));
    }
    if (snapshotRemoved.length > 0) {
      problems.push(`移除 ${snapshotRemoved.length} 个流式快照事件: ${snapshotRemoved.join(", ")}`);
    }

    if (keptEvents.length < MIN_THREAD_EVENTS) {
      warnings.push(
        `Thread "${threadLabel(thread)}" 移除无效事件后只剩 ${keptEvents.length} 个事件，丢弃`,
      );
      continue;
    }

    // 关系边重排: 两端都在 indexMap 中才保留，并改写为新下标。
    // 引用已剔除事件、非整数或越界的下标没有映射 → 整条边删除；不改指向其他事件，也不补边。
    const validRelationships: ThreadRelation[] = [];
    let droppedRelationships = 0;
    for (const rawRelationship of asArray(thread.relationships)) {
      const fromIdx = isRecord(rawRelationship) ? rawRelationship.from_idx : undefined;
      const toIdx = isRecord(rawRelationship) ? rawRelationship.to_idx : undefined;
      const fromNew = typeof fromIdx === "number" ? indexMap.get(fromIdx) : undefined;
      const toNew = typeof toIdx === "number" ? indexMap.get(toIdx) : undefined;
      if (fromNew === undefined || toNew === undefined) {
        droppedRelationships++;
        continue;
      }
      const relationship = rawRelationship as ThreadRelation;
      relationship.from_idx = fromNew;
      relationship.to_idx = toNew;
      validRelationships.push(relationship);
    }
    if (droppedRelationships > 0) {
      problems.push(`移除 ${droppedRelationships} 条关系边（引用已剔除事件或下标无效）`);
    }

    thread.thread_events = keptEvents;
    thread.relationships = validRelationships;

    // 校验 2: 时间线一致性（时间取归档回填后的值）
    for (const rel of validRelationships) {
      const fromEvent = keptEvents[rel.from_idx];
      const toEvent = keptEvents[rel.to_idx];
      if (fromEvent.timestamp && toEvent.timestamp) {
        const fromTs = parseTimestamp(fromEvent.timestamp);
        const toTs = parseTimestamp(toEvent.timestamp);
        if (fromTs > 0 && toTs > 0 && rel.type === "causal" && fromTs > toTs) {
          problems.push(
            `因果顺序错误: 事件 ${rel.from_idx} 在 ${rel.to_idx} 之后`,
          );
        }
      }
    }

    // 校验 3: 关系类型合法性
    for (const rel of validRelationships) {
      if (!VALID_RELATION_TYPES.has(rel.type)) {
        rel.type = "entity_shared";
        problems.push("非法关系类型，已钳制为 entity_shared");
      }
    }

    // 校验 4: Thread 过长
    if (keptEvents.length > 10) {
      warnings.push(
        `Thread "${threadLabel(thread)}" 有 ${keptEvents.length} 个事件，可能是过度串连`,
      );
    }

    // 输出归一化: 只补缺失字段，不改写 summary / narrative / confidence
    if (!thread.time_span || !thread.time_span.earliest || !thread.time_span.latest) {
      thread.time_span = computeTimeSpan(keptEvents);
    }
    if (!Array.isArray(thread.source_finding_ids)) {
      thread.source_finding_ids = [];
    }

    if (problems.length > 0) {
      warnings.push(
        `Thread "${threadLabel(thread)}" 有 ${problems.length} 个问题: ${problems.join("; ")}`,
      );
    }

    validThreads.push(thread);
  }

  return { threads: validThreads, warnings };
}

/** 在已有可靠性备注后追加一条说明，用“；”连接；无已有备注时直接返回新说明。 */
export function appendReliabilityNote(
  existingNote: string | null | undefined,
  note: string,
): string {
  const existing = existingNote ?? "";
  return existing ? `${existing}；${note}` : note;
}

/**
 * 把 validateThreads 产生的告警并入可靠性备注。
 * 去重后最多保留 4 条，超出部分以“等 N 条”提示。
 * 关系边被删、事件不在归档、因果顺序错误等告警必须进入备注，
 * 否则路径被删掉部分关系后仍以“完整脉络”呈现。
 */
export function mergeThreadWarnings(
  existingNote: string | null | undefined,
  warnings: readonly string[],
): string {
  if (warnings.length === 0) return existingNote ?? "";
  const uniqueWarnings = Array.from(new Set(warnings));
  const overflow = uniqueWarnings.length > 4 ? ` 等 ${uniqueWarnings.length} 条` : "";
  return appendReliabilityNote(existingNote, uniqueWarnings.slice(0, 4).join("；") + overflow);
}
