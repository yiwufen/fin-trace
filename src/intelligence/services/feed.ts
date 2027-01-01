// 情报流服务 — 统一授权检查、稳定分页、证据组装
// 列表、详情、证据、计数和写操作都走同一个可见性判断，前端隐藏按钮不能替代服务端校验

import type { IntelligenceDatabase } from "../db/database.js";
import {
  countHiddenLowFeed, countUnread, countUnreadBreakdown, dismissItem, getEntity, getEventsByKuIds,
  getItemVisibleToUser, getRelation, isDirectSyncActive, listEventEntitiesByKuIds, listPaths, listSiblingRows, listWatches,
  markAllItemsRead, markItemRead, markItemUnread, queryEntityEvents, queryFeed, querySaved, setItemSaved,
  undismissItem, type EntityEventsCursor, type FeedCursor, type FeedItemRow, type UnreadCountBreakdown,
} from "../db/repositories.js";
import type {
  DismissReason, EntityEventItem, EntityEventsResponse, EventRecord, EvidenceResponse, FeedItem,
  FeedRelatedItem, FeedResponse, FeedTopic, FeedbackPublicState, IndirectAlertMeta, IntelligenceKind, IntelligenceItemRecord, RelationRecord,
  SignalLevel, SyncStatus,
} from "../types.js";
import type { IntelligenceConfig } from "../config.js";
import { feedbackForKus } from "./feedback.js";
import {
  classifySignal, countDistinctParticipants, eventTypesForTopics, highestSignalLevel,
} from "./signal.js";

/** 游标记录本页最后一条记录的三个排序键：事件时间、入库时间、id */
function encodeCursor(row: FeedItemRow): string {
  return Buffer.from(`${row.sort_at}:${row.created_at}:${row.id}`).toString("base64url");
}

function decodeCursor(cursor: string | null): FeedCursor | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf-8");
    const [sortAt, createdAt, id] = decoded.split(":");
    const parsedSortAt = Number(sortAt);
    const parsedCreatedAt = Number(createdAt);
    if (!Number.isFinite(parsedSortAt) || !Number.isFinite(parsedCreatedAt) || !id || !/^item_/.test(id)) return null;
    return { sortAt: parsedSortAt, createdAt: parsedCreatedAt, id };
  } catch {
    return null;
  }
}

function decodeSavedCursor(cursor: string | null): { saved_at: number; id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf-8");
    const [savedAt, id] = decoded.split(":");
    const parsed = Number(savedAt);
    if (!Number.isFinite(parsed) || !id || !/^item_/.test(id)) return null;
    return { saved_at: parsed, id };
  } catch {
    return null;
  }
}

/** 关联依据入库时写的是档案名；用户关注时命中的名称不同则在展示时替换，其余实体的名称不动 */
export function reasonForUser(reason: string, canonicalName: string, shownName: string): string {
  return shownName === canonicalName ? reason : reason.split(`「${canonicalName}」`).join(`「${shownName}」`);
}

/** 解析三段式间接预警元数据并按用户关注显示名替换目标公司名 */
export function parseAlertMeta(
  raw: string | null | undefined,
  canonicalName: string,
  shownName: string,
): IndirectAlertMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<IndirectAlertMeta> | null;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return null;
    return {
      version: 1,
      actor_entity_id: String(parsed.actor_entity_id ?? ""),
      actor_entity_name: String(parsed.actor_entity_name ?? ""),
      relation_id: String(parsed.relation_id ?? ""),
      relation_category: (parsed.relation_category ?? "LEGACY") as IndirectAlertMeta["relation_category"],
      relation_subtype: String(parsed.relation_subtype ?? ""),
      relation_direction: parsed.relation_direction === "outgoing" ? "outgoing" : "incoming",
      evidence_ku_ids: Array.isArray(parsed.evidence_ku_ids)
        ? parsed.evidence_ku_ids.filter((id): id is string => typeof id === "string")
        : [],
      evidence_count: typeof parsed.evidence_count === "number" ? parsed.evidence_count : 0,
      who_happened: String(parsed.who_happened ?? ""),
      relation_basis: reasonForUser(String(parsed.relation_basis ?? ""), canonicalName, shownName),
      impact_limitation: reasonForUser(String(parsed.impact_limitation ?? ""), canonicalName, shownName),
    };
  } catch {
    return null;
  }
}

/** 优先使用完整事件记录（含原文证据句与时间精度）；缺失时回落到联表字段 */
function toFeedItem(
  row: FeedItemRow, paths: FeedItem["paths"], eventRecord: EventRecord | null, feedback: FeedbackPublicState[] = [],
): FeedItem {
  const event: FeedItem["event"] = eventRecord ?? {
    ku_id: row.ku_id,
    event_type: row.event_type,
    summary: row.event_summary,
    description: row.event_description,
    event_time: row.event_time,
    published_at: row.published_at,
    first_seen_at: row.first_seen_at,
    cluster_id: row.cluster_id,
    source_name: row.source_name,
    source_url: row.source_url,
    source_doc_id: null,
    evidence_texts: [],
    time_resolution: null,
    time_grain: null,
    confidence: null,
    participants: [],
  };
  const alertMeta = row.kind === "indirect"
    ? parseAlertMeta(row.alert_meta, row.target_canonical_name, row.target_entity_name)
    : null;
  return {
    id: row.id,
    target_entity_id: row.target_entity_id,
    target_entity_name: row.target_entity_name,
    event_id: row.event_id,
    kind: row.kind as IntelligenceKind,
    signal_level: (row.signal_level as SignalLevel) || "normal",
    title: row.title,
    summary: row.summary,
    relevance_reason: reasonForUser(row.relevance_reason, row.target_canonical_name, row.target_entity_name),
    impact_status: row.impact_status as FeedItem["impact_status"],
    created_at: row.created_at,
    read_at: row.read_at,
    saved_at: row.saved_at,
    dismissed_at: row.dismissed_at ?? null,
    dismiss_reason: (row.dismiss_reason as DismissReason | null) ?? null,
    is_unwatched: row.is_unwatched === 1,
    ...(alertMeta ? { alert_meta: alertMeta } : {}),
    // 当前用户对该 KU 的反馈回显；传入 userId 时按已授权返回的 KU 批量读取
    ...(feedback ? { feedback } : {}),
    paths,
    event,
  };
}

/** 补齐参与方、完整事件记录与当前用户的反馈状态；列表、详情、证据、收藏共用同一组装逻辑 */
function attachParticipants(
  db: IntelligenceDatabase, rows: FeedItemRow[], userId?: string | null, now = Date.now(),
): FeedItem[] {
  const events = getEventsByKuIds(db, rows.map((r) => r.ku_id));
  const eventMap = new Map(events.map((e) => [e.ku_id, e]));
  const pathMap = listPaths(db, rows.map((r) => r.id));
  const feedbackMap = userId ? feedbackForKus(db, userId, rows.map((r) => r.ku_id), now) : null;
  return rows.map((row) => toFeedItem(
    row, pathMap.get(row.id) ?? [], eventMap.get(row.ku_id) ?? null, feedbackMap?.get(row.ku_id) ?? [],
  ));
}

export interface FeedQueryInput {
  entityId?: string | null;
  kind: IntelligenceKind | null;
  signalLevels?: SignalLevel[] | null;
  hideLow?: boolean;
  topics?: FeedTopic[] | null;
  unreadOnly: boolean;
  q?: string | null;
  cursor: string | null;
  limit: number;
}

export function getFeed(
  db: IntelligenceDatabase, userId: string, config: IntelligenceConfig, input: FeedQueryInput,
): { response: FeedResponse } | { error: string } {
  const cursor = decodeCursor(input.cursor);
  if (input.cursor && !cursor) return { error: "分页游标无效" };
  const rawLimit = Number.isFinite(input.limit) ? input.limit : 20;
  const limit = Math.min(Math.max(rawLimit, 1), 50);
  // 同一事件的多条记录合并成一张卡片：多取一段记录，保证按卡片计满一页，且游标落在整组记录之后
  const windowSize = limit * 6 + 1;
  const hideLow = input.hideLow ?? true;
  const signalLevels = input.signalLevels && input.signalLevels.length > 0 ? input.signalLevels : null;
  const topics = input.topics && input.topics.length > 0 ? input.topics : null;
  const entityId = input.entityId?.trim() || null;
  const q = input.q?.trim() || null;

  const rows = queryFeed(db, {
    userId,
    entityId,
    kind: input.kind,
    signalLevels,
    hideLow,
    topics,
    unreadOnly: input.unreadOnly,
    q,
    limit: windowSize,
    cursor,
  });
  const { groups, cut } = groupFeedRows(rows, limit);
  const hasMore = cut < rows.length - 1 || rows.length === windowSize;
  const page = rows.slice(0, cut + 1);
  const hiddenLowCount = !signalLevels && hideLow
    ? countHiddenLowFeed(db, {
      userId,
      entityId,
      kind: input.kind,
      topics,
      unreadOnly: input.unreadOnly,
      q,
    })
    : 0;
  const watches = listWatches(db, userId);
  const lastSuccess = watches.reduce<number | null>((max, w) => {
    const value = w.sync_status?.last_success_at ?? null;
    if (value == null) return max;
    return max == null ? value : Math.max(max, value);
  }, null);
  const limits = new Set<string>();
  for (const watch of watches) {
    for (const limitReason of watch.sync_status?.limits ?? []) limits.add(limitReason);
  }
  if (!config.indirect_enabled) limits.add("间接关联提醒已关闭");

  return {
    response: {
      items: buildFeedItems(db, groups, userId),
      next_cursor: hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : null,
      hidden_low_count: hiddenLowCount,
      coverage: {
        watchlist_count: watches.length,
        ready_count: watches.filter((w) => ["ready", "empty", "partial"].includes(w.sync_status?.status ?? "")).length,
        initializing_count: watches.filter((w) => !w.sync_status || w.sync_status.status === "initializing").length,
        last_success_at: lastSuccess,
        limits: [...limits],
      },
    },
  };
}

function feedGroupKey(row: FeedItemRow): string {
  return row.cluster_id ? `cluster:${row.cluster_id}` : `ku:${row.ku_id}`;
}

/**
 * 把同一事件的记录归成一组：上游 cluster_id 相同，或（没有聚类时）每条记录自成一组。组内保持列表顺序。
 * 最多取 limit 组；返回本页覆盖到的最后一条记录下标 cut，游标落在它之后，下一页从后续记录继续。
 * 某组的记录若排在 cut 之后，这部分留到下一页，不会丢记录
 */
function groupFeedRows(rows: FeedItemRow[], limit: number): { groups: FeedItemRow[][]; cut: number } {
  const groups: FeedItemRow[][] = [];
  const byKey = new Map<string, FeedItemRow[]>();
  let cut = rows.length - 1;
  for (const [index, row] of rows.entries()) {
    const key = feedGroupKey(row);
    const existing = byKey.get(key);
    if (existing) {
      existing.push(row);
      continue;
    }
    if (byKey.size >= limit) {
      cut = index - 1;
      break;
    }
    const group = [row];
    byKey.set(key, group);
    groups.push(group);
  }
  return { groups, cut };
}

function toRelatedItem(row: FeedItemRow): FeedRelatedItem {
  return {
    id: row.id,
    ku_id: row.ku_id,
    target_entity_id: row.target_entity_id,
    target_entity_name: row.target_entity_name,
    kind: row.kind as IntelligenceKind,
    signal_level: (row.signal_level as SignalLevel) || "normal",
    title: row.title,
    source_name: row.source_name,
    event_time: row.event_time,
  };
}

/** 在卡片上补齐同一事件的其余记录与涉及的全部关注公司（含本条的公司；只有一家时不写 target_entity_names） */
function attachRelated(item: FeedItem, rows: FeedItemRow[]): FeedItem {
  const related = rows.filter((row) => row.id !== item.id).map(toRelatedItem);
  if (related.length === 0) return item;
  const names = [...new Set([item.target_entity_name, ...related.map((r) => r.target_entity_name)])];
  if (names.length > 1) item.target_entity_names = names;
  item.related = related;
  return item;
}

/**
 * 每组生成一张卡片：代表条目取摘要最长的一条（上游重复收录时它通常信息最全），其余记录放入 related。
 * 摘要等长时依次按事件时间最新、首次发现最新、KU ID 决胜：item ID 是随机 UUID，用它决胜会让同一事件每次加载显示不同标题
 */
function buildFeedItems(db: IntelligenceDatabase, groups: FeedItemRow[][], userId?: string | null): FeedItem[] {
  const representatives = groups.map((rows) => {
    // 同一 cluster 同时存在 direct 与 indirect 时，由 direct 覆盖呈现，压制重复间接预警
    const directRows = rows.filter((r) => r.kind === "direct");
    const pool = directRows.length > 0 ? directRows : rows;
    return [...pool].sort(
      (a, b) => b.summary.length - a.summary.length
        || b.sort_at - a.sort_at
        || b.first_seen_at - a.first_seen_at
        || (a.ku_id < b.ku_id ? -1 : 1),
    )[0];
  });
  return attachParticipants(db, representatives, userId).map((item, index) => {
    const rows = groups[index];
    const readTimes = rows.flatMap((row) => (row.read_at === null ? [] : [row.read_at]));
    // 组内只要有一条没读过，卡片就按未读显示
    item.read_at = readTimes.length === rows.length ? Math.min(...readTimes) : null;
    // 归并卡片取组内最高信号等级
    item.signal_level = highestSignalLevel(rows.map((row) => (row.signal_level as SignalLevel) || "normal"));
    return attachRelated(item, rows);
  });
}

function timeGrainLabel(grain: string): string {
  const labels: Record<string, string> = { day: "天", hour: "小时", minute: "分钟", month: "月", year: "年" };
  return labels[grain] ?? grain;
}

export function getUnreadCount(db: IntelligenceDatabase, userId: string, includeLow = false): number {
  return countUnread(db, userId, includeLow);
}

export function getUnreadBreakdown(
  db: IntelligenceDatabase, userId: string, includeLow = false,
): UnreadCountBreakdown {
  return countUnreadBreakdown(db, userId, includeLow);
}

export function getItemDetail(
  db: IntelligenceDatabase, userId: string, itemId: string,
): { item: FeedItem } | { error: string; status: number } {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return { error: "情报不存在或无权查看", status: 404 };
  return { item: attachParticipants(db, [row], userId)[0] };
}

export function getEvidence(
  db: IntelligenceDatabase, userId: string, itemId: string, config: IntelligenceConfig,
): { evidence: EvidenceResponse } | { error: string; status: number } {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return { error: "情报不存在或无权查看", status: 404 };
  // 详情页与情报流卡片的归并结果一致：同一事件的其余记录一并列出，从任一条进入都能看到全貌
  const item = attachRelated(attachParticipants(db, [row], userId)[0], listSiblingRows(db, userId, itemId));
  const paths = item.paths;
  const relation = paths[0]?.relation_id ? getRelation(db, paths[0].relation_id) : null;
  const target = getEntity(db, row.target_entity_id);
  const limitations: string[] = [];
  if (!row.source_url) {
    limitations.push(item.event.source_name
      ? `上游未提供原文链接，来源为「${item.event.source_name}」，当前只能核对知识图谱记录`
      : "上游未提供原文链接，当前仅能核对知识图谱记录");
  }
  if (!row.event_time) {
    limitations.push("事件时间缺失，列表按首次观测时间排序");
  } else if (item.event.time_resolution && item.event.time_resolution !== "exact") {
    limitations.push(`事件时间由上游根据上下文推断${item.event.time_grain ? `，精度到${timeGrainLabel(item.event.time_grain)}` : ""}`);
  }
  if (row.kind === "indirect") limitations.push("这是关联线索，不是已证实的直接影响");
  if (item.event.participants.length === 0) limitations.push("事件参与方信息缺失");
  if (!config.indirect_enabled && row.kind === "indirect") limitations.push("间接提醒已关闭，仅保留历史记录");
  if (row.is_unwatched === 1) limitations.push("已取消关注该公司，这条情报来自收藏，不会继续更新");

  return {
    evidence: {
      item,
      event: item.event,
      target_name: row.target_entity_name,
      target: target ?? {
        id: row.target_entity_id,
        kg_entity_id: null,
        canonical_name: row.target_entity_name,
        entity_type: null,
        resolution_status: "verified",
        created_at: new Date(row.created_at).toISOString(),
        updated_at: new Date(row.created_at).toISOString(),
      },
      relation,
      limitations,
    },
  };
}

/** 把当前关注范围内的全部未读情报标为已读，返回处理的条数 */
export function markAllRead(
  db: IntelligenceDatabase, userId: string, now = Date.now(), entityId?: string | null,
): number {
  return markAllItemsRead(db, userId, now, entityId);
}

export function markRead(db: IntelligenceDatabase, userId: string, itemId: string, now = Date.now()): boolean {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return false;
  markItemRead(db, userId, itemId, now);
  return true;
}

export function markReadDetailed(
  db: IntelligenceDatabase, userId: string, itemId: string, now = Date.now(),
): { ok: true; read_at: number; unread_count: number } | null {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return null;
  const readAt = markItemRead(db, userId, itemId, now);
  return { ok: true, read_at: readAt, unread_count: countUnread(db, userId) };
}

export function markUnread(
  db: IntelligenceDatabase, userId: string, itemId: string,
): { ok: true; read_at: null; unread_count: number } | null {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return null;
  markItemUnread(db, userId, itemId);
  return { ok: true, read_at: null, unread_count: countUnread(db, userId) };
}

export function dismiss(
  db: IntelligenceDatabase,
  userId: string,
  itemId: string,
  reason: DismissReason | null | undefined,
  now = Date.now(),
): { ok: true; dismissed_at: number; dismiss_reason: DismissReason | null; unread_count: number } | null {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return null;
  const state = dismissItem(db, userId, itemId, reason, now);
  return {
    ok: true,
    dismissed_at: state.dismissed_at,
    dismiss_reason: state.dismiss_reason,
    unread_count: countUnread(db, userId),
  };
}

export function undismiss(
  db: IntelligenceDatabase, userId: string, itemId: string,
): { ok: true; dismissed_at: null; dismiss_reason: null; unread_count: number } | null {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return null;
  undismissItem(db, userId, itemId);
  return {
    ok: true,
    dismissed_at: null,
    dismiss_reason: null,
    unread_count: countUnread(db, userId),
  };
}

function encodeEntityEventsCursor(sortAt: number, kuId: string): string {
  return Buffer.from(`${sortAt}:${kuId}`).toString("base64url");
}

function decodeEntityEventsCursor(cursor: string | null): EntityEventsCursor | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf-8");
    const colonIndex = decoded.indexOf(":");
    if (colonIndex <= 0) return null;
    const sortAtStr = decoded.slice(0, colonIndex);
    const kuId = decoded.slice(colonIndex + 1);
    const sortAt = Number(sortAtStr);
    if (!Number.isFinite(sortAt) || !kuId) return null;
    return { sortAt, kuId };
  } catch {
    return null;
  }
}

export interface EntityEventsInput {
  limit: number;
  cursor: string | null;
  eventTypes?: string[] | null;
  topics?: FeedTopic[] | null;
}

export function getEntityEvents(
  db: IntelligenceDatabase, entityId: string, input: EntityEventsInput,
): { response: EntityEventsResponse } | { error: string } {
  const cursor = decodeEntityEventsCursor(input.cursor);
  if (input.cursor && !cursor) return { error: "分页游标无效" };
  const rawLimit = Number.isFinite(input.limit) ? input.limit : 20;
  const limit = Math.min(Math.max(rawLimit, 1), 50);

  let effectiveEventTypes: string[] | null = null;
  const topicTypes = input.topics && input.topics.length > 0 ? eventTypesForTopics(input.topics) : null;
  const explicitTypes = input.eventTypes && input.eventTypes.length > 0 ? input.eventTypes : null;
  if (explicitTypes && topicTypes) {
    const topicSet = new Set(topicTypes);
    effectiveEventTypes = explicitTypes.filter((t) => topicSet.has(t));
  } else if (explicitTypes) {
    effectiveEventTypes = explicitTypes;
  } else if (topicTypes) {
    effectiveEventTypes = topicTypes;
  }

  const queried = queryEntityEvents(db, entityId, {
    limit,
    cursor,
    eventTypes: effectiveEventTypes,
  });

  // 信号判定用 event_entities 的全量原始行（含同身份多角色），与入库时的 computeSignalLevelForItem 口径一致；
  // 返回给前端的 event.participants 仍是按身份收敛后的展示列表
  const signalRows = listEventEntitiesByKuIds(db, queried.events.map((event) => event.ku_id));
  const items: EntityEventItem[] = queried.events.map((event) => {
    const rawRows = signalRows.get(event.ku_id) ?? [];
    const participantCount = countDistinctParticipants(rawRows.map((p) => ({ entity_id: p.entity_id, mention: p.mention })));
    const targetRoles = rawRows
      .filter((p) => p.entity_id === entityId)
      .map((p) => p.role);
    const signalLevel = classifySignal({
      eventType: event.event_type,
      participantCount,
      targetRoles,
    });
    return { ...event, signal_level: signalLevel };
  });

  const nextCursor = queried.hasMore && items.length > 0 && queried.lastSortAt !== null
    ? encodeEntityEventsCursor(queried.lastSortAt, items[items.length - 1].ku_id)
    : null;

  return {
    response: {
      items,
      next_cursor: nextCursor,
      total_count: queried.totalCount,
      available_event_types: queried.availableEventTypes,
      coverage: entitySyncStatus(db, entityId),
    },
  };
}

export function setSaved(
  db: IntelligenceDatabase, userId: string, itemId: string, saved: boolean, now = Date.now(),
): boolean {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return false;
  setItemSaved(db, userId, itemId, saved, now);
  return true;
}

export function getSaved(
  db: IntelligenceDatabase, userId: string, cursor: string | null, limit: number,
): { items: FeedItem[]; next_cursor: string | null } | { error: string } {
  const decoded = decodeSavedCursor(cursor);
  if (cursor && !decoded) return { error: "分页游标无效" };
  const capped = Math.min(Math.max(limit, 1), 50);
  const rows = querySaved(db, userId, capped + 1, decoded);
  const hasMore = rows.length > capped;
  const page = hasMore ? rows.slice(0, capped) : rows;
  return {
    items: attachParticipants(db, page, userId),
    next_cursor: hasMore && page.length > 0 ? Buffer.from(`${page[page.length - 1].saved_at}:${page[page.length - 1].id}`).toString("base64url") : null,
  };
}

export function entitySyncStatus(db: IntelligenceDatabase, entityId: string): SyncStatus | null {
  const row = db.get<{
    entity_id: string; status: string; last_attempt_at: number | null; last_success_at: number | null;
    coverage_from: string | null; coverage_to: string | null; limits: string; next_run_at: number | null; message: string;
  }>("SELECT * FROM sync_states WHERE entity_id = ?", entityId);
  if (!row) return null;
  let limits: string[] = [];
  try {
    const parsed = JSON.parse(row.limits ?? "[]") as unknown;
    if (Array.isArray(parsed)) limits = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    limits = [];
  }
  return {
    entity_id: row.entity_id,
    status: row.status as SyncStatus["status"],
    ...(isDirectSyncActive(db, entityId) ? { syncing: true } : {}),
    last_attempt_at: row.last_attempt_at,
    last_success_at: row.last_success_at,
    coverage_from: row.coverage_from,
    coverage_to: row.coverage_to,
    limits,
    next_run_at: row.next_run_at,
    message: row.message,
  };
}

export function itemRecordFromFeed(item: FeedItem): IntelligenceItemRecord {
  return {
    id: item.id,
    target_entity_id: item.target_entity_id,
    target_entity_name: item.target_entity_name,
    event_id: item.event_id,
    kind: item.kind,
    signal_level: item.signal_level,
    title: item.title,
    summary: item.summary,
    relevance_reason: item.relevance_reason,
    impact_status: item.impact_status,
    created_at: item.created_at,
    read_at: item.read_at,
    saved_at: item.saved_at,
    dismissed_at: item.dismissed_at,
    dismiss_reason: item.dismiss_reason,
    is_unwatched: item.is_unwatched,
    ...(item.alert_meta ? { alert_meta: item.alert_meta } : {}),
    ...(item.feedback ? { feedback: item.feedback } : {}),
    paths: item.paths,
  };
}

export function relationForItem(db: IntelligenceDatabase, item: FeedItem): RelationRecord | null {
  const relationId = item.paths[0]?.relation_id;
  return relationId ? getRelation(db, relationId) : null;
}