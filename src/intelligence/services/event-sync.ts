// 事件同步 — 按公司复用查询、按 KU 幂等写入、重复窗口不重复提醒
// 普通同步不调用 LLM 或完整 Agent；只有用户主动调查才进入原计次流程

import type { IntelligenceDatabase } from "../db/database.js";
import {
  getSyncState, listEventsForEntity, listNewEventIdsForEntity,
  lowerWatchBaselinesToSyncStart, upsertEvent, upsertEventParticipant, upsertIntelligenceItem, upsertSyncState,
  listWatchPreferences, nowIso, type ItemUpsert,
} from "../db/repositories.js";
import { recomputeSignalLevelsForEvent } from "./signal.js";
import type { KgGatewayLike } from "../kg/gateway.js";
import { normalizeKgPayload, type NormalizedUnit } from "../kg/normalize.js";
import { participantMatchesEntity, resolveParticipant } from "../kg/entity-resolver.js";
import type { EntityRecord, SyncStatusKind } from "../types.js";
import type { IntelligenceConfig } from "../config.js";
import { needsDirectSync } from "./watchlist.js";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MAX_SPLIT_DEPTH = 12;
/** 首次同步按公司档案补齐情报时最多处理的事件数 */
const BACKFILL_LIMIT = 1000;
/**
 * 连续多少个窗口查询失败后停止本批。按天窗口后单次同步有 31 次调用，一天瞬时失败不该丢掉整个区间；
 * 连续失败视为 KG 不可用，停止以免每次失败都等满 request_timeout_ms
 */
const MAX_CONSECUTIVE_WINDOW_FAILURES = 3;
/** 本批次查询额度用完时的说明；会显示在情报流与关注页，不写内部术语 */
const BUDGET_LIMITATION = "还有部分日期的事件没查完，稍后自动继续补查";

export interface SyncDeps {
  db: IntelligenceDatabase;
  gateway: KgGatewayLike;
  config: IntelligenceConfig;
  now?: () => number;
}

export interface SyncOutcome {
  status: SyncStatusKind;
  newEvents: number;
  newItems: number;
  createdItemIds: string[];
  isInitial: boolean;
  calls: number;
  truncated: boolean;
  limitations: string[];
  error?: string;
  /** 建议的下一次运行时间：失败或有未查完的区间时是退避重试，否则是常规周期 */
  nextRunAt: number;
  /** 所有关注者都关闭了需要的提醒，本次同步未写入或调用 KG */
  skippedByPreference?: boolean;
}

interface Window {
  startMs: number;
  endMs: number;
  start: string;
  end: string;
}

function dateStr(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function detectTruncation(data: unknown, count: number): boolean {
  if (!isRecord(data)) return false;
  if (data.truncated === true || data.has_more === true) return true;
  if (typeof data.total_count === "number" && data.total_count > count) return true;
  return false;
}

/**
 * 按日历日（UTC）对齐切窗，双端日期都包含，窗口之间连续且不重叠。
 * 线上实测 timeline 对多日区间的召回随区间变长明显下降（贵州茅台 30 天整段 3 条，按天合计 22 条），
 * 默认每天一个窗口；window_days 可配，仅用于 KG 行为变化时调整。
 */
function buildWindows(startMs: number, endMs: number, windowDays: number): Window[] {
  const days = Math.max(1, Math.floor(windowDays));
  const windows: Window[] = [];
  const endDate = dateStr(endMs);
  const start = new Date(startMs);
  let cursor = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  while (cursor <= endMs) {
    const winEnd = Math.min(endMs, cursor + (days - 1) * DAY_MS);
    const end = dateStr(winEnd);
    windows.push({ startMs: cursor, endMs: winEnd, start: dateStr(cursor), end });
    if (end >= endDate) break;
    cursor = winEnd + DAY_MS;
  }
  return windows;
}

class SyncAbort extends Error {}

interface FetchState {
  calls: number;
  truncated: boolean;
  /** 本批次查询额度用完时，第一段没查到的区间的起始时间；覆盖边界停在它前一天，下一次同步从这里接着查 */
  pendingFromMs: number | null;
  limitations: Set<string>;
  gateway: KgGatewayLike;
  timeoutMs: number;
  maxCalls: number;
  topK: number;
}

async function fetchWindow(
  entity: EntityRecord, win: Window, state: FetchState, depth = 0,
): Promise<NormalizedUnit[]> {
  if (state.calls >= state.maxCalls) {
    state.truncated = true;
    if (state.pendingFromMs === null || win.startMs < state.pendingFromMs) state.pendingFromMs = win.startMs;
    state.limitations.add(BUDGET_LIMITATION);
    return [];
  }
  state.calls += 1;
  const outcome = await state.gateway.call(
    "timeline",
    {
      entity: entity.canonical_name,
      time_range: `${win.start}:${win.end}`,
      top_k: state.topK,
    },
    state.timeoutMs,
  );
  if (!outcome.result.success) {
    throw new SyncAbort(outcome.result.error ?? "KG 查询失败");
  }
  const parsed = normalizeKgPayload(outcome.result);
  if (!parsed.ok) throw new SyncAbort(parsed.error ?? "KG 响应无法解析");

  if (parsed.invalid > 0) {
    state.truncated = true;
    state.limitations.add(`${parsed.invalid} 条记录缺少编号，未收录`);
  }

  const units = parsed.units;
  const atCap = units.length >= state.topK || detectTruncation(outcome.result.data, units.length);
  if (!atCap) return units;

  if (win.start !== win.end && depth < MAX_SPLIT_DEPTH) {
    const midMs = win.startMs + Math.floor((win.endMs - win.startMs) / 2);
    const left: Window = { startMs: win.startMs, endMs: midMs, start: win.start, end: dateStr(midMs) };
    const right: Window = { startMs: midMs + DAY_MS, endMs: win.endMs, start: dateStr(midMs + DAY_MS), end: win.end };
    const leftUnits = await fetchWindow(entity, left, state, depth + 1);
    let rightUnits: NormalizedUnit[] = [];
    try {
      rightUnits = await fetchWindow(entity, right, state, depth + 1);
    } catch (err) {
      if (!(err instanceof SyncAbort)) throw err;
      state.limitations.add(`${right.start} 至 ${right.end} 的事件查询失败，稍后补查`);
      state.truncated = true;
    }
    return [...leftUnits, ...rightUnits];
  }

  state.truncated = true;
  state.limitations.add(`单日 ${win.end} 结果达到上限，可能存在未覆盖记录`);
  return units;
}

function persistUnits(db: IntelligenceDatabase, units: NormalizedUnit[], now: number): number {
  let newEvents = 0;
  const resolveCache = new Map<string, EntityRecord | null>();
  for (const unit of units) {
    const existed = !!db.get<{ ku_id: string }>("SELECT ku_id FROM events WHERE ku_id = ?", unit.ku_id);
    upsertEvent(db, {
      ku_id: unit.ku_id,
      event_type: unit.event_type,
      summary: unit.summary,
      description: unit.description,
      event_time: unit.event_time,
      published_at: unit.published_at,
      cluster_id: unit.cluster_id,
      source_name: unit.source_name,
      source_url: unit.source_url,
      source_doc_id: unit.source_doc_id,
      evidence_texts: unit.evidence_texts,
      time_resolution: unit.time_resolution,
      time_grain: unit.time_grain,
      confidence: unit.confidence,
      payload: JSON.stringify(unit.raw),
    }, now);
    for (const participant of unit.participants) {
      const key = `${participant.entity_id ?? ""}|${participant.mention}`;
      if (!resolveCache.has(key)) {
        resolveCache.set(key, resolveParticipant(db, participant));
      }
      const resolved = resolveCache.get(key) ?? null;
      upsertEventParticipant(db, unit.ku_id, {
        mention: participant.mention,
        entity_id: resolved?.id ?? null,
        kg_entity_id: participant.entity_id ?? null,
        entity_type: participant.entity_type ?? null,
        role: participant.role ?? "unknown",
        resolved: !!resolved,
      });
    }
    if (existed) {
      recomputeSignalLevelsForEvent(db, unit.ku_id);
    } else {
      newEvents += 1;
    }
  }
  return newEvents;
}

function directItem(
  entity: EntityRecord, eventId: string, summary: string, description: string,
): ItemUpsert {
  return {
    target_entity_id: entity.id,
    event_id: eventId,
    kind: "direct",
    title: (summary || description || "新事件记录").slice(0, 90),
    summary: summary || description || "该记录缺少描述，请查看证据原文。",
    relevance_reason: `事件参与方包含「${entity.canonical_name}」`,
    impact_status: "unknown",
  };
}

/**
 * 按配置的事件类型允许列表过滤情报流；null 表示不过滤。事件本身仍已写入公司档案。
 * backfill 为 true 时再按公司档案里已归属的事件补齐情报：实体可能晚于事件入库
 * （别的公司同步先带来了提到本公司的事件），这些已缓存事件不一定出现在本次查询结果里。
 */
function createDirectItems(
  db: IntelligenceDatabase, entity: EntityRecord, units: NormalizedUnit[], now: number,
  feedEventTypes: string[] | null, options: { backfill?: boolean } = {},
): string[] {
  const allowed = feedEventTypes ? new Set(feedEventTypes) : null;
  const createdIds: string[] = [];
  for (const unit of units) {
    if (allowed && !allowed.has(unit.event_type)) continue;
    const matched = unit.participants.some((p) => participantMatchesEntity(db, p, entity));
    if (!matched) continue;
    const res = upsertIntelligenceItem(db, directItem(entity, unit.ku_id, unit.summary, unit.description), now);
    if (res.created) createdIds.push(res.id);
  }
  if (!options.backfill) return createdIds;
  for (const event of listEventsForEntity(db, entity.id, BACKFILL_LIMIT)) {
    if (allowed && !allowed.has(event.event_type)) continue;
    const res = upsertIntelligenceItem(db, directItem(entity, event.ku_id, event.summary, event.description), now);
    if (res.created) createdIds.push(res.id);
  }
  return createdIds;
}

function previousCoverageFrom(state: { coverage_from: string | null } | null, start: string): string {
  if (!state?.coverage_from) return start;
  return state.coverage_from < start ? state.coverage_from : start;
}

/** 直接事件同步。返回结果不抛异常；失败时保留旧数据并记录限制 */
export async function syncDirectEntity(
  deps: SyncDeps,
  entity: EntityRecord,
  options: { initial?: boolean; createDirectItems?: boolean; respectWatchPreferences?: boolean } = {},
): Promise<SyncOutcome> {
  const now = deps.now?.() ?? Date.now();
  const config = deps.config;
  // 内部同步关联公司事件（createDirectItems=false）不是投递给关注者，必须绕过个人提醒偏好。
  if (options.respectWatchPreferences !== false) {
    const preferences = listWatchPreferences(deps.db, entity.id).map((pref) => pref.settings);
    if (preferences.length > 0 && !needsDirectSync(preferences, config)) {
      return {
        status: "empty",
        newEvents: 0,
        newItems: 0,
        createdItemIds: [],
        isInitial: false,
        calls: 0,
        truncated: false,
        limitations: ["直接与间接提醒均已关闭，本次同步已跳过"],
        nextRunAt: now + config.sync.direct_interval_hours * 3_600_000,
        skippedByPreference: true,
      };
    }
  }
  const previous = getSyncState(deps.db, entity.id);
  const isInitial = options.initial ?? (!previous || !previous.last_success_at);
  // 跨过自然周后的第一次例行同步扩大回查范围，补上迟到的旧事件（上游常在事件发生数日后才收录）
  const weeklyDue = !isInitial && !!previous?.last_success_at
    && Math.floor(now / WEEK_MS) > Math.floor(previous.last_success_at / WEEK_MS);
  const lookbackDays = isInitial
    ? config.sync.initial_lookback_days
    : weeklyDue ? config.sync.weekly_lookback_days : config.sync.lookback_days;
  const endMs = now;
  let startMs = endMs - lookbackDays * DAY_MS;

  const limitations = new Set<string>();
  // 上次覆盖到的日期早于常规回看范围（停机、额度用完留下缺口）时从那里接着查；补查是正常过程，不作为限制提示
  if (!isInitial && previous?.coverage_to) {
    const coverageMs = Date.parse(previous.coverage_to);
    if (!Number.isNaN(coverageMs) && coverageMs < startMs) startMs = coverageMs;
  }
  const maxCatchupMs = config.sync.initial_lookback_days * DAY_MS;
  if (endMs - startMs > maxCatchupMs) {
    startMs = endMs - maxCatchupMs;
    limitations.add(`停机时间较长，只补回了近 ${config.sync.initial_lookback_days} 天的事件`);
  }

  const windows = buildWindows(startMs, endMs, config.sync.window_days);
  const state: FetchState = {
    calls: 0,
    truncated: false,
    pendingFromMs: null,
    limitations,
    gateway: deps.gateway,
    timeoutMs: config.sync.request_timeout_ms,
    maxCalls: config.sync.max_calls_per_job,
    topK: config.sync.top_k,
  };

  const collected: NormalizedUnit[] = [];
  let failed = false;
  let errorMessage: string | undefined;
  let consecutiveFailures = 0;
  for (const [index, win] of windows.entries()) {
    try {
      const units = await fetchWindow(entity, win, state);
      collected.push(...units);
      consecutiveFailures = 0;
      // 本批次额度已用完：后面的窗口都不会再发请求，提前结束
      if (state.pendingFromMs !== null) break;
    } catch (err) {
      failed = true;
      errorMessage = err instanceof Error ? err.message : String(err);
      // 限制原因会直接显示给用户，只写日期与处理方式；原始错误放在结果的 error 里，由调度写入任务记录
      const dayLabel = win.start === win.end ? win.start : `${win.start} 至 ${win.end}`;
      limitations.add(`${dayLabel} 的事件查询失败，稍后补查`);
      consecutiveFailures += 1;
      // 继续查其余日期；连续失败则视为 KG 不可用，停止本批
      if (consecutiveFailures >= MAX_CONSECUTIVE_WINDOW_FAILURES) {
        limitations.add(`图谱连续 ${consecutiveFailures} 次查询失败，本批已暂停，${windows.length - index - 1} 段日期稍后补查`);
        break;
      }
    }
  }

  // 同一 KU 可能在重叠窗口重复出现；按 ID 去重
  const unique = new Map<string, NormalizedUnit>();
  for (const unit of collected) unique.set(unit.ku_id, unit);
  const units = [...unique.values()];

  const newEvents = persistUnits(deps.db, units, now);
  const createdItemIds = options.createDirectItems === false
    ? []
    : createDirectItems(deps.db, entity, units, now, config.sync.feed_event_types, { backfill: isInitial });
  const newItems = createdItemIds.length;

  const status: SyncStatusKind = failed
    ? units.length > 0 ? "partial" : "failed"
    : state.truncated
      ? "partial"
      : units.length === 0 ? "empty" : "ready";

  // 有未查完的区间时覆盖边界停在它前一天：下一次例行同步发现边界早于回查起点，会从边界接着查，缺口不会被跳过
  const coverageTo = failed
    ? previous?.coverage_to ?? null
    : state.pendingFromMs !== null ? dateStr(state.pendingFromMs - DAY_MS) : dateStr(endMs);
  const coverageFrom = failed
    ? previous?.coverage_from ?? null
    : previousCoverageFrom(previous, dateStr(startMs));

  // 有未查完的区间时按退避重试（默认 5 分钟），不等下一个常规周期
  const nextRunAt = failed || state.pendingFromMs !== null
    ? now + config.scheduler.backoff_base_ms
    : now + config.sync.direct_interval_hours * 3_600_000;

  upsertSyncState(deps.db, {
    entity_id: entity.id,
    status,
    last_attempt_at: now,
    last_success_at: failed ? previous?.last_success_at ?? null : now,
    coverage_from: coverageFrom,
    coverage_to: coverageTo,
    limits: [...limitations],
    next_run_at: nextRunAt,
    message: failed
      ? units.length > 0 ? "部分日期查询失败，其余已更新，稍后补查" : "更新失败，保留上次数据"
      : state.pendingFromMs !== null
        ? "还有部分日期的事件没查完，稍后自动继续补查"
      : state.truncated
        ? "部分区间可能未覆盖"
        : units.length === 0
          ? "当前查询范围暂无新增记录"
          : "已更新到最新覆盖区间",
  }, now);

  // 本次同步已入库的情报对等待结果的人是新情报：个人基线不晚于本次同步的开始时间。
  // 失败的尝试也执行：它已写入的部分在下一次重试成功后不应变成"已读"
  lowerWatchBaselinesToSyncStart(deps.db, entity.id, now);

  return {
    status,
    newEvents,
    newItems,
    createdItemIds,
    isInitial,
    calls: state.calls,
    truncated: state.truncated,
    limitations: [...limitations],
    error: errorMessage,
    nextRunAt,
  };
}

/** 供调度器判断是否需要初始化 */
export function needsInitialSync(db: IntelligenceDatabase, entityId: string): boolean {
  const state = getSyncState(db, entityId);
  return !state || !state.last_success_at;
}

/** 读取某实体自某时刻以来新增的事件 ID（间接链路复用） */
export function newEventIdsSince(db: IntelligenceDatabase, entityId: string, sinceMs: number): string[] {
  return listNewEventIdsForEntity(db, entityId, sinceMs);
}
