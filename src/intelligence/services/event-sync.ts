// 事件同步 — 按公司复用查询、按 KU 幂等写入、重复窗口不重复提醒
// 普通同步不调用 LLM 或完整 Agent；只有用户主动调查才进入原计次流程

import type { IntelligenceDatabase } from "../db/database.js";
import {
  getEntityAliases, getSyncState, listNewEventIdsForEntity, setBaselineForPendingWatches,
  upsertEvent, upsertEventParticipant, upsertIntelligenceItem, upsertSyncState,
  nowIso,
} from "../db/repositories.js";
import type { KgGatewayLike } from "../kg/gateway.js";
import { normalizeKgPayload, type NormalizedUnit } from "../kg/normalize.js";
import { participantMatchesEntity, resolveParticipant } from "../kg/entity-resolver.js";
import type { EntityRecord, SyncStatusKind } from "../types.js";
import type { IntelligenceConfig } from "../config.js";

const DAY_MS = 86_400_000;
const MAX_SPLIT_DEPTH = 12;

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
  calls: number;
  truncated: boolean;
  limitations: string[];
  error?: string;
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

function buildWindows(startMs: number, endMs: number, maxDays: number): Window[] {
  const windows: Window[] = [];
  let cursor = startMs;
  while (cursor <= endMs) {
    const winEnd = Math.min(endMs, cursor + Math.max(1, maxDays) * DAY_MS);
    windows.push({ startMs: cursor, endMs: winEnd, start: dateStr(cursor), end: dateStr(winEnd) });
    if (winEnd >= endMs) break;
    cursor = winEnd + DAY_MS;
  }
  return windows;
}

class SyncAbort extends Error {}

interface FetchState {
  calls: number;
  truncated: boolean;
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
    state.limitations.add("本批次调用预算耗尽，剩余区间未查询");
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
    state.limitations.add(`${parsed.invalid} 条记录缺少 KU ID，已隔离`);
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
      state.limitations.add(`区间 ${right.start} 至 ${right.end} 查询失败：${err.message}`);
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
    if (!existed) newEvents += 1;
  }
  return newEvents;
}

/** 按配置的事件类型允许列表过滤情报流；null 表示不过滤。事件本身仍已写入公司档案 */
function createDirectItems(
  db: IntelligenceDatabase, entity: EntityRecord, units: NormalizedUnit[], now: number,
  feedEventTypes: string[] | null,
): number {
  const aliases = getEntityAliases(db, entity.id);
  const allowed = feedEventTypes ? new Set(feedEventTypes) : null;
  let created = 0;
  for (const unit of units) {
    if (allowed && !allowed.has(unit.event_type)) continue;
    const matched = unit.participants.some((p) => participantMatchesEntity(db, p, entity, aliases));
    if (!matched) continue;
    const result = upsertIntelligenceItem(db, {
      target_entity_id: entity.id,
      event_id: unit.ku_id,
      kind: "direct",
      title: (unit.summary || unit.description || "新事件记录").slice(0, 90),
      summary: unit.summary || unit.description || "该记录缺少描述，请查看证据原文。",
      relevance_reason: `事件参与方包含「${entity.canonical_name}」`,
      impact_status: "unknown",
    }, now);
    if (result.created) created += 1;
  }
  return created;
}

function previousCoverageFrom(state: { coverage_from: string | null } | null, start: string): string {
  if (!state?.coverage_from) return start;
  return state.coverage_from < start ? state.coverage_from : start;
}

/** 直接事件同步。返回结果不抛异常；失败时保留旧数据并记录限制 */
export async function syncDirectEntity(
  deps: SyncDeps, entity: EntityRecord, options: { initial?: boolean; createDirectItems?: boolean } = {},
): Promise<SyncOutcome> {
  const now = deps.now?.() ?? Date.now();
  const config = deps.config;
  const previous = getSyncState(deps.db, entity.id);
  const isInitial = options.initial ?? (!previous || !previous.last_success_at);
  const lookbackDays = isInitial ? config.sync.initial_lookback_days : config.sync.lookback_days;
  const endMs = now;
  let startMs = endMs - lookbackDays * DAY_MS;

  const limitations = new Set<string>();
  if (!isInitial && previous?.coverage_to) {
    const coverageMs = Date.parse(previous.coverage_to);
    if (!Number.isNaN(coverageMs) && coverageMs < startMs) {
      startMs = coverageMs;
      limitations.add(`从上次覆盖日期 ${previous.coverage_to} 开始补查`);
    }
  }
  const maxCatchupMs = config.sync.initial_lookback_days * DAY_MS;
  if (endMs - startMs > maxCatchupMs) {
    startMs = endMs - maxCatchupMs;
    limitations.add("停机缺口超过回查上限，更早区间未补齐");
  }

  const windows = buildWindows(startMs, endMs, isInitial ? 7 : config.sync.lookback_days);
  const state: FetchState = {
    calls: 0,
    truncated: false,
    limitations,
    gateway: deps.gateway,
    timeoutMs: config.sync.request_timeout_ms,
    maxCalls: config.sync.max_calls_per_job,
    topK: config.sync.top_k,
  };

  const collected: NormalizedUnit[] = [];
  let failed = false;
  let errorMessage: string | undefined;
  for (const win of windows) {
    try {
      const units = await fetchWindow(entity, win, state);
      collected.push(...units);
    } catch (err) {
      failed = true;
      errorMessage = err instanceof Error ? err.message : String(err);
      limitations.add(`区间 ${win.start} 至 ${win.end} 查询失败`);
      break;
    }
  }

  // 同一 KU 可能在重叠窗口重复出现；按 ID 去重
  const unique = new Map<string, NormalizedUnit>();
  for (const unit of collected) unique.set(unit.ku_id, unit);
  const units = [...unique.values()];

  const newEvents = persistUnits(deps.db, units, now);
  const newItems = options.createDirectItems === false
    ? 0
    : createDirectItems(deps.db, entity, units, now, config.sync.feed_event_types);

  const status: SyncStatusKind = failed
    ? units.length > 0 ? "partial" : "failed"
    : state.truncated
      ? "partial"
      : units.length === 0 ? "empty" : "ready";

  const coverageTo = failed ? previous?.coverage_to ?? null : dateStr(endMs);
  const coverageFrom = failed
    ? previous?.coverage_from ?? null
    : previousCoverageFrom(previous, dateStr(startMs));

  const nextRunAt = failed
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
      ? "更新失败，保留上次数据"
      : state.truncated
        ? "部分区间可能未覆盖"
        : units.length === 0
          ? "当前查询范围暂无新增记录"
          : "已更新到最新覆盖区间",
  }, now);

  if (isInitial && !failed) {
    setBaselineForPendingWatches(deps.db, entity.id, nowIso(now), nowIso(now));
  }

  return {
    status,
    newEvents,
    newItems,
    calls: state.calls,
    truncated: state.truncated,
    limitations: [...limitations],
    error: errorMessage,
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