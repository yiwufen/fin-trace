// 情报流服务 — 统一授权检查、稳定分页、证据组装
// 列表、详情、证据、计数和写操作都走同一个可见性判断，前端隐藏按钮不能替代服务端校验

import type { IntelligenceDatabase } from "../db/database.js";
import {
  countUnread, getEntity, getEventsByKuIds, getItemVisibleToUser, getRelation,
  listPaths, listWatches, markItemRead, queryFeed, querySaved, setItemSaved,
  type FeedItemRow,
} from "../db/repositories.js";
import type {
  EventRecord, EvidenceResponse, FeedItem, FeedResponse, IntelligenceKind, IntelligenceItemRecord,
  RelationRecord, SyncStatus,
} from "../types.js";
import type { IntelligenceConfig } from "../config.js";

function encodeCursor(row: FeedItemRow): string {
  return Buffer.from(`${row.created_at}:${row.id}`).toString("base64url");
}

function decodeCursor(cursor: string | null): { created_at: number; id: string } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf-8");
    const [createdAt, id] = decoded.split(":");
    const parsed = Number(createdAt);
    if (!Number.isFinite(parsed) || !id || !/^item_/.test(id)) return null;
    return { created_at: parsed, id };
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

/** 优先使用完整事件记录（含原文证据句与时间精度）；缺失时回落到联表字段 */
function toFeedItem(row: FeedItemRow, paths: FeedItem["paths"], eventRecord: EventRecord | null): FeedItem {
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
  return {
    id: row.id,
    target_entity_id: row.target_entity_id,
    target_entity_name: row.target_entity_name,
    event_id: row.event_id,
    kind: row.kind as IntelligenceKind,
    title: row.title,
    summary: row.summary,
    relevance_reason: row.relevance_reason,
    impact_status: row.impact_status as FeedItem["impact_status"],
    created_at: row.created_at,
    read_at: row.read_at,
    saved_at: row.saved_at,
    paths,
    event,
  };
}

/** 补齐参与方与完整事件记录；列表、详情、证据共用同一组装逻辑 */
function attachParticipants(db: IntelligenceDatabase, rows: FeedItemRow[]): FeedItem[] {
  const events = getEventsByKuIds(db, rows.map((r) => r.ku_id));
  const eventMap = new Map(events.map((e) => [e.ku_id, e]));
  const pathMap = listPaths(db, rows.map((r) => r.id));
  return rows.map((row) => toFeedItem(row, pathMap.get(row.id) ?? [], eventMap.get(row.ku_id) ?? null));
}

export interface FeedQueryInput {
  kind: IntelligenceKind | null;
  unreadOnly: boolean;
  cursor: string | null;
  limit: number;
}

export function getFeed(
  db: IntelligenceDatabase, userId: string, config: IntelligenceConfig, input: FeedQueryInput,
): { response: FeedResponse } | { error: string } {
  const cursor = decodeCursor(input.cursor);
  if (input.cursor && !cursor) return { error: "分页游标无效" };
  const limit = Math.min(Math.max(input.limit, 1), 50);
  const rows = queryFeed(db, { userId, kind: input.kind, unreadOnly: input.unreadOnly, limit: limit + 1, cursor });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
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
      items: attachParticipants(db, page),
      next_cursor: hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : null,
      coverage: {
        watchlist_count: watches.length,
        ready_count: watches.filter((w) => w.sync_status?.status === "ready" || w.sync_status?.status === "empty").length,
        last_success_at: lastSuccess,
        limits: [...limits],
      },
    },
  };
}

function timeGrainLabel(grain: string): string {
  const labels: Record<string, string> = { day: "天", hour: "小时", minute: "分钟", month: "月", year: "年" };
  return labels[grain] ?? grain;
}

export function getUnreadCount(db: IntelligenceDatabase, userId: string): number {
  return countUnread(db, userId);
}

export function getItemDetail(
  db: IntelligenceDatabase, userId: string, itemId: string,
): { item: FeedItem } | { error: string; status: number } {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return { error: "情报不存在或无权查看", status: 404 };
  return { item: attachParticipants(db, [row])[0] };
}

export function getEvidence(
  db: IntelligenceDatabase, userId: string, itemId: string, config: IntelligenceConfig,
): { evidence: EvidenceResponse } | { error: string; status: number } {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return { error: "情报不存在或无权查看", status: 404 };
  const item = attachParticipants(db, [row])[0];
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

  return {
    evidence: {
      item,
      event: item.event,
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

export function markRead(db: IntelligenceDatabase, userId: string, itemId: string, now = Date.now()): boolean {
  const row = getItemVisibleToUser(db, userId, itemId);
  if (!row) return false;
  markItemRead(db, userId, itemId, now);
  return true;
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
    items: attachParticipants(db, page),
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
    title: item.title,
    summary: item.summary,
    relevance_reason: item.relevance_reason,
    impact_status: item.impact_status,
    created_at: item.created_at,
    read_at: item.read_at,
    saved_at: item.saved_at,
    paths: item.paths,
  };
}

export function relationForItem(db: IntelligenceDatabase, item: FeedItem): RelationRecord | null {
  const relationId = item.paths[0]?.relation_id;
  return relationId ? getRelation(db, relationId) : null;
}