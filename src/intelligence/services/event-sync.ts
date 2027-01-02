// 事件同步 — 优先走确定性 Sync API (/api/sync/v1/*) 页级游标断点续传，不可用时安全降级回旧 MCP 链路
// 普通同步不调用 LLM 或完整 Agent；只有用户主动调查才进入原计次流程

import type { IntelligenceDatabase } from "../db/database.js";
import {
  countEventsForEntity, deleteSyncCursor, getEntity, getSyncCursor, getSyncState,
  listEventEntities, listEventsForEntity, listNewEventIdsForEntity, lowerWatchBaselinesToSyncStart, setParticipantSnapshotAt,
  upsertEvent, writeEventParticipants, upsertIntelligenceItem, upsertSyncCursor, upsertSyncState, listWatchPreferences,
  type ItemUpsert,
} from "../db/repositories.js";
import { recomputeSignalLevelsForEvent } from "./signal.js";
import type { KgGatewayLike } from "../kg/gateway.js";
import { normalizeKgPayload, normalizeSyncEventItem, type NormalizedUnit } from "../kg/normalize.js";
import { participantMatchesEntity, resolveParticipant } from "../kg/entity-resolver.js";
import { SyncClientError, type SyncApiClientLike } from "../kg/sync-client.js";
import type { EntityRecord, SyncStatusKind } from "../types.js";
import type { IntelligenceConfig } from "../config.js";
import { needsDirectSync } from "./watchlist.js";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MAX_SPLIT_DEPTH = 12;
/** 首次同步按公司档案补齐情报时最多处理的事件数 */
const BACKFILL_LIMIT = 1000;
const MAX_CONSECUTIVE_WINDOW_FAILURES = 3;
const BUDGET_LIMITATION = "还有部分日期的事件没查完，稍后自动继续补查";
const FEED_BATCH_LIMIT = 100;

export interface SyncDeps {
  db: IntelligenceDatabase;
  gateway: KgGatewayLike;
  config: IntelligenceConfig;
  syncClient?: SyncApiClientLike | null;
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

/** persistUnits 的参与方写入行（与 upsertEventParticipant 入参同形） */
interface ParticipantWrite {
  mention: string;
  entity_id: string | null;
  kg_entity_id: string | null;
  entity_type: string | null;
  role: string;
  resolved: boolean;
}

/**
 * 准备权威快照的参与方行：同一 PK（mention + role）的确切重复折叠；若同 PK 却指向两个不同 KG id，
 * 视为不适合快照替换，返回 null（调用方维持老 V13 兼容行为）。
 * 解析映射优先用当前身份解析；同一上游 ID 未变且本次没有新解析结果时沿用上一快照已解析的本地 ID，明确不同的 KG ID 不沿用
 */
function prepareSnapshotParticipants(
  db: IntelligenceDatabase, previous: ReturnType<typeof listEventEntities>, participants: NormalizedUnit["participants"],
  resolveCache: Map<string, EntityRecord | null>,
): ParticipantWrite[] | null {
  const byPk = new Map<string, { participant: NormalizedUnit["participants"][number]; kgId: string | null }>();
  for (const participant of participants) {
    const kgId = participant.entity_id ?? null;
    const key = `${participant.mention}\u0000${participant.role ?? "unknown"}`;
    const previous = byPk.get(key);
    if (previous) {
      if (previous.kgId !== kgId) return null;
      continue;
    }
    byPk.set(key, { participant, kgId });
  }

  // 上一快照的已解析本地 ID（按 mention 取首行），在删除旧行之前读取
  const previousResolved = new Map<string, { kgId: string | null; entityId: string | null }>();
  for (const row of previous) {
    if (!previousResolved.has(row.mention)) previousResolved.set(row.mention, { kgId: row.kg_entity_id, entityId: row.entity_id });
  }

  const result: ParticipantWrite[] = [];
  for (const { participant, kgId } of byPk.values()) {
    const cacheKey = `${kgId ?? ""}|${participant.mention}`;
    if (!resolveCache.has(cacheKey)) resolveCache.set(cacheKey, resolveParticipant(db, participant));
    let resolved = resolveCache.get(cacheKey) ?? null;
    if (!resolved) {
      const carried = previousResolved.get(participant.mention);
      if (carried?.entityId && carried.kgId === kgId) {
        resolved = getEntity(db, carried.entityId) ?? null;
      }
    }
    result.push({
      mention: participant.mention,
      entity_id: resolved?.id ?? null,
      kg_entity_id: kgId,
      entity_type: participant.entity_type ?? null,
      role: participant.role ?? "unknown",
      resolved: !!resolved,
    });
  }
  return result;
}

export interface PersistUnitsResult {
  /** 新增事件数（已存在的 KU 更新不计） */
  newEvents: number;
  /** 被版本拒绝的 KU（严格较旧的权威快照，整条跳过）：调用方不得再用这些原始单元派生情报、更新主体覆盖状态或触发投递 */
  staleKuIds: Set<string>;
}

/** 兼容只需新增事件数的调用（MCP 增量 / 关系链路） */
export function persistUnits(db: IntelligenceDatabase, units: NormalizedUnit[], now: number): number {
  return persistUnitsDetailed(db, units, now).newEvents;
}

/**
 * 落库一批归一化单元。单条 KU 的版本检查、事件 upsert、参与方写入与 signal 重算在同一短事务内完成；
 * 严格较旧的权威快照整条跳过并记入 staleKuIds，供 Sync 分发路径剔除对应原始单元
 * （库中保留的是已更正的事件与参与方，旧单元的 event_type / 参与方 / entity_ids 不得再用于选择跟踪主体和创建条目）
 */
export function persistUnitsDetailed(db: IntelligenceDatabase, units: NormalizedUnit[], now: number): PersistUnitsResult {
  let newEvents = 0;
  const staleKuIds = new Set<string>();
  const resolveCache = new Map<string, EntityRecord | null>();
  for (const unit of units) {
    // 单条 KU 的版本检查、事件 upsert、参与方写入与 signal 重算放在同一短事务（外层有事务时为 savepoint），
    // 避免检查版本与写入之间被并发写入的新版本覆盖；返回 "new" / "existing" / "stale"
    const outcome = db.transaction((): "new" | "existing" | "stale" => {
      const existingRow = db.get<{ ku_id: string; participant_snapshot_at: number | null }>(
        "SELECT ku_id, participant_snapshot_at FROM events WHERE ku_id = ?", unit.ku_id,
      );
      const existed = !!existingRow;
      const incomingSnapshot = typeof unit.participant_snapshot_at === "number" && Number.isFinite(unit.participant_snapshot_at)
        ? unit.participant_snapshot_at
        : null;
      const currentSnapshot = existingRow?.participant_snapshot_at ?? null;

      // 严格较旧的 Sync 快照：整条跳过（事件字段、参与方、signal 都不动）。
      // 必须先比较版本再写事件：旧数据一旦 upsert，会把上游已更正的 event_type / 摘要回滚成旧值，
      // 再经 signal 重算把旧分类传播到情报流与 hidden_low_count。无快照版本的 MCP 增量不受此限制
      if (incomingSnapshot !== null && currentSnapshot !== null && incomingSnapshot < currentSnapshot) {
        return "stale";
      }

      // 事件其他字段沿用原 upsert 语义；参与方列由下方按快照 / 增量分别处理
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

      // 快照新于当前值才允许替换；显式空数组（有有效时间）走同一分支清空全部参与方
      if (incomingSnapshot !== null && (currentSnapshot === null || incomingSnapshot > currentSnapshot)) {
        const previous = existed ? listEventEntities(db, unit.ku_id) : [];
        const prepared = prepareSnapshotParticipants(db, previous, unit.participants, resolveCache);
        if (prepared !== null) {
          // 顺序和版本号变化不能把相同参与方集合当作新信号。
          const identity = (p: ParticipantWrite | typeof previous[number]) =>
            JSON.stringify([p.mention, p.role, p.entity_id, p.kg_entity_id, p.entity_type, !!p.resolved]);
          const keys = new Set(previous.map(identity));
          if (prepared.length !== previous.length || prepared.some((p) => !keys.has(identity(p)))) {
            writeEventParticipants(db, unit.ku_id, prepared, previous.length > 0);
          }
          setParticipantSnapshotAt(db, unit.ku_id, incomingSnapshot);
          recomputeSignalLevelsForEvent(db, unit.ku_id);
          return existed ? "existing" : "new";
        }
      }

      if (incomingSnapshot !== null && currentSnapshot !== null) {
        // 已有权威版本的 KU 收到同版有效快照：事件字段已按同版本内容刷新，参与方整份跳过（不产生重复行），
        // 仍按当前 event_type 重算 signal。更旧的快照已在上方整条返回
        recomputeSignalLevelsForEvent(db, unit.ku_id);
        return "existing";
      }

      let participants: NormalizedUnit["participants"] = unit.participants;
      if (currentSnapshot !== null) {
        // 已写权威快照的 KU：到达这里的只剩无快照版本的 MCP 增量（或同 PK 冲突而不适合替换的快照），
        // 不得覆盖快照内已有 mention 的角色，只允许补充快照中没有的新 mention
        const knownMentions = new Set(listEventEntities(db, unit.ku_id).map((row) => row.mention));
        participants = participants.filter((participant) => !knownMentions.has(participant.mention));
      }
      const rows = participants.map((participant) => {
        const key = `${participant.entity_id ?? ""}|${participant.mention}`;
        if (!resolveCache.has(key)) {
          resolveCache.set(key, resolveParticipant(db, participant));
        }
        const resolved = resolveCache.get(key) ?? null;
        return {
          mention: participant.mention,
          entity_id: resolved?.id ?? null,
          kg_entity_id: participant.entity_id ?? null,
          entity_type: participant.entity_type ?? null,
          role: participant.role ?? "unknown",
          resolved: !!resolved,
        };
      });
      writeEventParticipants(db, unit.ku_id, rows, false);
      if (existed) {
        recomputeSignalLevelsForEvent(db, unit.ku_id);
        return "existing";
      }
      return "new";
    });
    if (outcome === "new") newEvents += 1;
    else if (outcome === "stale") staleKuIds.add(unit.ku_id);
  }
  return { newEvents, staleKuIds };
}

/** 剔除被版本拒绝的旧快照单元后可供情报分发的单元；没有拒绝时原样返回 */
function dispatchableUnits(units: NormalizedUnit[], staleKuIds: ReadonlySet<string>): NormalizedUnit[] {
  return staleKuIds.size === 0 ? units : units.filter((unit) => !staleKuIds.has(unit.ku_id));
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

function createDirectItems(
  db: IntelligenceDatabase, entity: EntityRecord, units: NormalizedUnit[], now: number,
  feedEventTypes: string[] | null, options: { backfill?: boolean } = {},
): string[] {
  const allowed = feedEventTypes ? new Set(feedEventTypes) : null;
  const createdIds: string[] = [];
  for (const unit of units) {
    if (allowed && !allowed.has(unit.event_type)) continue;
    const matched = unit.participants.some((p) => participantMatchesEntity(db, p, entity))
      || (!!entity.kg_entity_id && Array.isArray(unit.entity_ids) && unit.entity_ids.includes(entity.kg_entity_id));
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

/**
 * 确定性 Sync API 单实体同步（页级事务 + 游标断点续传）。
 * 返回 null 表示应安全降级回旧 MCP timeline 链路（路由缺失 404/405/501 或单实体 ENTITY_NOT_FOUND）。
 */
async function syncDirectViaSyncApi(
  deps: SyncDeps,
  entity: EntityRecord,
  options: {
    now: number;
    isInitial: boolean;
    createDirectItems: boolean;
    previous: ReturnType<typeof getSyncState>;
  },
): Promise<SyncOutcome | null> {
  const syncClient = deps.syncClient;
  if (!syncClient || !entity.kg_entity_id || !syncClient.isAvailable(options.now)) return null;

  const { now, isInitial, previous } = options;
  const config = deps.config;
  const scopeKey = `entity:${entity.id}`;
  const endpoint = `/entities/${entity.kg_entity_id}/events`;
  const lookbackDays = isInitial ? config.sync.initial_lookback_days : config.sync.lookback_days;
  const sinceIso = new Date(now - lookbackDays * DAY_MS).toISOString();
  const pageLimit = config.sync.sync_api_page_limit;
  const maxPages = config.sync.sync_api_max_pages;

  let cursor = getSyncCursor(deps.db, scopeKey)?.cursor ?? null;
  let cursorResetRetried = false;
  let calls = 0;
  let totalNewEvents = 0;
  /** 已读取的单元数：用于游标推进与成功扫描覆盖的判断（被版本拒绝的单元也算已读页） */
  let totalUnits = 0;
  /** 通过版本校验、可参与业务状态判断的单元数：被拒绝的旧快照对当前主体没有有效事件 */
  let totalLiveUnits = 0;
  const createdItemIds: string[] = [];
  const limitations = new Set<string>();
  let hasMoreRemaining = false;
  let failed = false;
  let errorMessage: string | undefined;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    try {
      calls += 1;
      const page = await syncClient.getEntityEvents(entity.kg_entity_id, {
        ...(cursor ? { cursor } : { since: sinceIso }),
        limit: pageLimit,
        include_superseded: false,
      });

      const units: NormalizedUnit[] = [];
      for (const rawItem of page.items) {
        const unit = normalizeSyncEventItem(rawItem);
        if (!unit) continue;
        if (unit.status === "superseded") continue;
        units.push(unit);
      }

      const lastIngestedAt = units.length > 0 ? units[units.length - 1].ingested_at ?? null : null;
      const cursorStuck = page.has_more && !!page.next_cursor && page.next_cursor === cursor;
      const hasNextPage = page.has_more && !!page.next_cursor && !cursorStuck;
      // 中间页必须持久化 next_cursor（避免中断时提前推进到尾部 sync_cursor 而跳过剩余页）；仅最后一页持久化 sync_cursor
      const persistedCursor = hasNextPage
        ? page.next_cursor
        : (page.sync_cursor ?? page.next_cursor ?? cursor);

      // 页级单事务：数据、情报与游标原子提交，中断后可直接断点续传。
      // 事务返回本页结果，提交成功后才累计：游标写入等页内失败回滚后，不得把未提交的事件 / 情报计为已保存的进展
      const pageResult = deps.db.transaction((): { newEvents: number; liveUnits: number; itemIds: string[] } => {
        // 被版本拒绝的旧快照不派生情报（库中保留已更正的事件与参与方）；游标照常推进
        const persisted = persistUnitsDetailed(deps.db, units, now);
        const liveUnits = dispatchableUnits(units, persisted.staleKuIds);
        const itemIds = options.createDirectItems
          ? createDirectItems(
            deps.db,
            entity,
            liveUnits,
            now,
            config.sync.feed_event_types,
            { backfill: isInitial && pageIndex === 0 },
          )
          : [];
        upsertSyncCursor(deps.db, {
          scope_key: scopeKey,
          endpoint,
          cursor: persistedCursor,
          corpus_version: page.corpus_version ?? null,
          last_ingested_at: lastIngestedAt,
        }, now);
        return { newEvents: persisted.newEvents, liveUnits: liveUnits.length, itemIds };
      });
      totalNewEvents += pageResult.newEvents;
      totalLiveUnits += pageResult.liveUnits;
      createdItemIds.push(...pageResult.itemIds);

      totalUnits += units.length;

      if (cursorStuck) {
        hasMoreRemaining = true;
        limitations.add("同步分页游标未推进，本批已提前停止，稍后重试");
        break;
      }
      if (hasNextPage) {
        cursor = page.next_cursor;
        if (pageIndex === maxPages - 1) {
          hasMoreRemaining = true;
          limitations.add(BUDGET_LIMITATION);
        }
      } else {
        hasMoreRemaining = false;
        break;
      }
    } catch (err) {
      if (err instanceof SyncClientError) {
        // 游标过期/损坏：清除游标并以 since 无游标重试 1 次自愈
        if (err.code === "INVALID_CURSOR" && !cursorResetRetried) {
          cursorResetRetried = true;
          deleteSyncCursor(deps.db, scopeKey);
          cursor = null;
          pageIndex -= 1;
          continue;
        }
        // 路由缺失（全局冷却）或单实体上游不存在 → 仅当尚未落库任何页时降级回旧 MCP 链路
        if ((err.isRouteMissing || err.code === "ENTITY_NOT_FOUND") && totalUnits === 0 && pageIndex === 0) {
          return null;
        }
        // 鉴权错误或瞬态过载（429/503/超时）：绝不切 31 次旧 MCP 压垮上游，保留已落库页游标走任务退避
        failed = true;
        errorMessage = err.message;
        if (err.code === "UNAUTHORIZED" || err.code === "FORBIDDEN") {
          limitations.add("同步鉴权失败，请检查知识图谱密钥配置");
        } else {
          limitations.add("同步服务暂时繁忙，已完成页已保存，稍后自动断点续传");
        }
        break;
      }
      failed = true;
      errorMessage = err instanceof Error ? err.message : String(err);
      limitations.add("同步服务暂时异常，稍后自动重试");
      break;
    }
  }

  // 首次同步且本轮没有有效事件时（空页或只含被版本拒绝的旧快照），仍按公司档案中已有缓存事件补齐情报
  if (options.createDirectItems && isInitial && totalLiveUnits === 0 && !failed) {
    const ids = createDirectItems(deps.db, entity, [], now, config.sync.feed_event_types, { backfill: true });
    createdItemIds.push(...ids);
  }

  // 业务状态只看有效单元：仅含被拒绝旧快照的页对当前主体等价于空响应（游标与覆盖区间仍按已读页推进）
  const existingEventCount = countEventsForEntity(deps.db, entity.id);
  const status: SyncStatusKind = failed
    ? totalLiveUnits > 0 ? "partial" : "failed"
    : hasMoreRemaining
      ? "partial"
      : (totalLiveUnits === 0 && existingEventCount === 0) ? "empty" : "ready";

  const coverageTo = failed
    ? previous?.coverage_to ?? null
    : dateStr(now);
  const coverageFrom = failed
    ? previous?.coverage_from ?? null
    : previousCoverageFrom(previous, dateStr(now - lookbackDays * DAY_MS));

  const nextRunAt = failed || hasMoreRemaining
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
      ? totalLiveUnits > 0 ? "同步中断，已保存部分进展，稍后自动续传" : "更新失败，保留上次数据"
      : hasMoreRemaining
        ? "还有部分事件待拉取，稍后自动断点续传"
        : status === "empty"
          ? "当前查询范围暂无新增记录"
          : "已更新到最新覆盖区间",
  }, now);

  lowerWatchBaselinesToSyncStart(deps.db, entity.id, now);

  return {
    status,
    newEvents: totalNewEvents,
    newItems: createdItemIds.length,
    createdItemIds,
    isInitial,
    calls,
    truncated: hasMoreRemaining,
    limitations: [...limitations],
    error: errorMessage,
    nextRunAt,
  };
}

/** 直接事件同步。优先使用 Sync API，不可用时安全降级回旧 MCP 链路；不抛异常 */
export async function syncDirectEntity(
  deps: SyncDeps,
  entity: EntityRecord,
  options: { initial?: boolean; createDirectItems?: boolean; respectWatchPreferences?: boolean } = {},
): Promise<SyncOutcome> {
  const now = deps.now?.() ?? Date.now();
  const config = deps.config;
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

  // 优先走确定性 Sync API 通道
  const syncApiOutcome = await syncDirectViaSyncApi(deps, entity, {
    now,
    isInitial,
    createDirectItems: options.createDirectItems !== false,
    previous,
  });
  if (syncApiOutcome !== null) {
    return syncApiOutcome;
  }

  // ─── 降级路径：旧 MCP timeline 按日切窗同步 ───
  const weeklyDue = !isInitial && !!previous?.last_success_at
    && Math.floor(now / WEEK_MS) > Math.floor(previous.last_success_at / WEEK_MS);
  const lookbackDays = isInitial
    ? config.sync.initial_lookback_days
    : weeklyDue ? config.sync.weekly_lookback_days : config.sync.lookback_days;
  const endMs = now;
  let startMs = endMs - lookbackDays * DAY_MS;

  const limitations = new Set<string>();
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
      if (state.pendingFromMs !== null) break;
    } catch (err) {
      failed = true;
      errorMessage = err instanceof Error ? err.message : String(err);
      const dayLabel = win.start === win.end ? win.start : `${win.start} 至 ${win.end}`;
      limitations.add(`${dayLabel} 的事件查询失败，稍后补查`);
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_WINDOW_FAILURES) {
        limitations.add(`图谱连续 ${consecutiveFailures} 次查询失败，本批已暂停，${windows.length - index - 1} 段日期稍后补查`);
        break;
      }
    }
  }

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

  const coverageTo = failed
    ? previous?.coverage_to ?? null
    : state.pendingFromMs !== null ? dateStr(state.pendingFromMs - DAY_MS) : dateStr(endMs);
  const coverageFrom = failed
    ? previous?.coverage_from ?? null
    : previousCoverageFrom(previous, dateStr(startMs));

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

export interface BatchFeedSyncResult {
  calls: number;
  newEvents: number;
  createdItemIds: string[];
  unknownEntityIds: string[];
}

/**
 * 批量增量通道（/api/sync/v1/events/feed）：
 * 针对已完成初始化且有 kg_entity_id 的关注公司集合，每批最多 100 家一次拉取增量事件并精确分发。
 */
export async function syncWatchedBatchViaFeed(
  deps: Pick<SyncDeps, "db" | "config" | "syncClient" | "now">,
  entities: EntityRecord[],
  now = deps.now?.() ?? Date.now(),
): Promise<BatchFeedSyncResult> {
  const syncClient = deps.syncClient;
  if (!syncClient || !syncClient.isAvailable(now)) {
    return { calls: 0, newEvents: 0, createdItemIds: [], unknownEntityIds: [] };
  }
  const eligible = entities.filter((e): e is EntityRecord & { kg_entity_id: string } => !!e.kg_entity_id);
  if (eligible.length === 0) {
    return { calls: 0, newEvents: 0, createdItemIds: [], unknownEntityIds: [] };
  }

  const byKgId = new Map(eligible.map((e) => [e.kg_entity_id, e] as const));
  const createdItemIds: string[] = [];
  const unknownSet = new Set<string>();
  let totalCalls = 0;
  let totalNewEvents = 0;
  const sinceIso = new Date(now - deps.config.sync.lookback_days * DAY_MS).toISOString();

  for (let offset = 0; offset < eligible.length; offset += FEED_BATCH_LIMIT) {
    const chunk = eligible.slice(offset, offset + FEED_BATCH_LIMIT);
    const scopeKey = offset === 0 ? "feed:watched" : `feed:watched:${Math.floor(offset / FEED_BATCH_LIMIT)}`;
    let cursor = getSyncCursor(deps.db, scopeKey)?.cursor ?? null;
    let cursorResetRetried = false;

    for (let pageIndex = 0; pageIndex < deps.config.sync.sync_api_max_pages; pageIndex += 1) {
      try {
        totalCalls += 1;
        const page = await syncClient.getEventsFeed({
          entity_ids: chunk.map((e) => e.kg_entity_id),
          ...(cursor ? { cursor } : { since: sinceIso }),
          limit: Math.min(200, Math.max(deps.config.sync.sync_api_page_limit, 100)),
          include_superseded: false,
        });

        for (const uid of page.unknown_entity_ids ?? []) {
          unknownSet.add(uid);
        }

        const units: NormalizedUnit[] = [];
        for (const rawItem of page.items) {
          const unit = normalizeSyncEventItem(rawItem);
          if (!unit || unit.status === "superseded") continue;
          units.push(unit);
        }

        const lastIngestedAt = units.length > 0 ? units[units.length - 1].ingested_at ?? null : null;
        const cursorStuck = page.has_more && !!page.next_cursor && page.next_cursor === cursor;
        const hasNextPage = page.has_more && !!page.next_cursor && !cursorStuck;
        const persistedCursor = hasNextPage
          ? page.next_cursor
          : (page.sync_cursor ?? page.next_cursor ?? cursor);

        // 页级事务返回本页结果，提交成功后才累计：回滚页的事件与情报不计入返回值
        const pageResult = deps.db.transaction((): { newEvents: number; itemIds: string[] } => {
          // 被版本拒绝的旧快照不参与分发：旧参与关系不得新增情报、更新错误主体的覆盖状态或触发投递；游标照常推进
          const persisted = persistUnitsDetailed(deps.db, units, now);
          const liveUnits = dispatchableUnits(units, persisted.staleKuIds);
          const pageItemIds: string[] = [];

          const hitEntities = new Set<EntityRecord>();
          for (const unit of liveUnits) {
            const matchedTargets = new Set<EntityRecord>();
            for (const kgId of unit.entity_ids ?? []) {
              const target = byKgId.get(kgId);
              if (target) matchedTargets.add(target);
            }
            for (const p of unit.participants) {
              if (p.entity_id) {
                const target = byKgId.get(p.entity_id);
                if (target) matchedTargets.add(target);
              }
            }
            for (const target of matchedTargets) {
              hitEntities.add(target);
              const ids = createDirectItems(deps.db, target, [unit], now, deps.config.sync.feed_event_types);
              pageItemIds.push(...ids);
            }
          }

          for (const target of hitEntities) {
            const prev = getSyncState(deps.db, target.id);
            upsertSyncState(deps.db, {
              entity_id: target.id,
              status: "ready",
              last_attempt_at: now,
              last_success_at: now,
              coverage_from: prev?.coverage_from ?? dateStr(now - deps.config.sync.lookback_days * DAY_MS),
              coverage_to: dateStr(now),
              limits: [],
              next_run_at: now + deps.config.sync.direct_interval_hours * 3_600_000,
              message: "已更新到最新覆盖区间",
            }, now);
          }

          upsertSyncCursor(deps.db, {
            scope_key: scopeKey,
            endpoint: "/events/feed",
            cursor: persistedCursor,
            corpus_version: page.corpus_version ?? null,
            last_ingested_at: lastIngestedAt,
          }, now);
          return { newEvents: persisted.newEvents, itemIds: pageItemIds };
        });
        totalNewEvents += pageResult.newEvents;
        createdItemIds.push(...pageResult.itemIds);

        if (cursorStuck) break;
        if (hasNextPage) {
          cursor = page.next_cursor;
        } else {
          break;
        }
      } catch (err) {
        if (err instanceof SyncClientError && err.code === "INVALID_CURSOR" && !cursorResetRetried) {
          cursorResetRetried = true;
          deleteSyncCursor(deps.db, scopeKey);
          cursor = null;
          pageIndex -= 1;
          continue;
        }
        break;
      }
    }
  }

  return {
    calls: totalCalls,
    newEvents: totalNewEvents,
    createdItemIds,
    unknownEntityIds: [...unknownSet],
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
