// 关注服务 — 写关注与登记初始化任务在同一事务内完成
// 用户 ID 只来自服务端认证结果；实体必须已核验、且是公司或机构才允许订阅

import type { IntelligenceDatabase } from "../db/database.js";
import {
  cancelUnwatchedPendingJobs, countWatches, ensureJob, getEntity, getSyncState,
  insertWatch, listWatches, updateWatchSettings, deleteWatch, countWatchers,
} from "../db/repositories.js";
import { isOrganizationType } from "../kg/entity-resolver.js";
import type { WatchSettings, WatchlistEntry } from "../types.js";
import type { IntelligenceConfig } from "../config.js";

export type WatchErrorCode = "not_found" | "not_subscribable" | "limit_reached";

export interface WatchResult {
  ok: boolean;
  code?: WatchErrorCode;
  message?: string;
  entry?: WatchlistEntry;
  created?: boolean;
}

const DEFAULT_SETTINGS: WatchSettings = { notify_direct: true, notify_indirect: false };

function toEntry(row: ReturnType<typeof listWatches>[number]): WatchlistEntry {
  return {
    entity_id: row.entity_id,
    canonical_name: row.canonical_name,
    entity_type: row.entity_type,
    resolution_status: row.resolution_status,
    created_at: row.created_at,
    baseline_at: row.baseline_at,
    settings: row.settings,
    sync_status: row.sync_status,
  };
}

export function listWatchlist(db: IntelligenceDatabase, userId: string, limit: number) {
  const rows = listWatches(db, userId);
  return {
    items: rows.map(toEntry),
    count: rows.length,
    limit,
    remaining: Math.max(0, limit - rows.length),
  };
}

export function addWatch(
  db: IntelligenceDatabase, userId: string, entityId: string, config: IntelligenceConfig, now = Date.now(),
): WatchResult {
  const entity = getEntity(db, entityId);
  if (!entity) return { ok: false, code: "not_found", message: "公司不存在，请重新搜索" };
  if (entity.resolution_status !== "verified" || !entity.kg_entity_id) {
    return { ok: false, code: "not_subscribable", message: "该公司身份尚未核验，请选择带明确身份的候选" };
  }
  if (!isOrganizationType(entity.entity_type)) {
    return { ok: false, code: "not_subscribable", message: "仅支持关注公司与机构，人物、产品、概念等暂不支持关注" };
  }

  return db.transaction(() => {
    // 先判重复，再判额度：重复关注不能被额度上限拒绝
    const existing = listWatches(db, userId).find((w) => w.entity_id === entityId);
    if (existing) {
      return { ok: true, entry: toEntry(existing), created: false };
    }

    const current = countWatches(db, userId);
    if (current >= config.limits.watchlist_per_user) {
      return {
        ok: false,
        code: "limit_reached",
        message: `最多关注 ${config.limits.watchlist_per_user} 家公司，请先取消部分关注`,
      };
    }

    const state = getSyncState(db, entityId);
    // 同步成功过的公司（含覆盖不完整的）都已有档案可看，关注时即建立个人基线，历史情报不算未读；
    // 与同步服务判断"首次同步"的依据一致
    const cached = !!state?.last_success_at;
    // 已有缓存时以关注时间建立个人基线；初始化中的档案在首次同步完成后统一补基线
    const baselineAt = cached ? new Date(now).toISOString() : null;
    insertWatch(db, userId, entityId, { ...DEFAULT_SETTINGS }, now, baselineAt);
    ensureJob(db, entityId, "direct", now, now);
    if (!state) {
      // sync_states 由同步任务创建；此处仅确保任务已登记
    }
    const entry = listWatches(db, userId).find((w) => w.entity_id === entityId);
    return { ok: true, entry: entry ? toEntry(entry) : undefined, created: true };
  });
}

export function removeWatch(db: IntelligenceDatabase, userId: string, entityId: string): boolean {
  const removed = deleteWatch(db, userId, entityId);
  if (removed) cancelUnwatchedPendingJobs(db, entityId);
  return removed;
}

export function patchWatchSettings(
  db: IntelligenceDatabase, userId: string, entityId: string, patch: Partial<WatchSettings>,
): { ok: boolean; message?: string } {
  const rows = listWatches(db, userId);
  const row = rows.find((w) => w.entity_id === entityId);
  if (!row) return { ok: false, message: "未关注该公司" };
  const next: WatchSettings = {
    notify_direct: typeof patch.notify_direct === "boolean" ? patch.notify_direct : row.settings.notify_direct,
    notify_indirect: typeof patch.notify_indirect === "boolean" ? patch.notify_indirect : row.settings.notify_indirect,
  };
  updateWatchSettings(db, userId, entityId, next);
  return { ok: true };
}

export function watchSummary(db: IntelligenceDatabase, userId: string) {
  const rows = listWatches(db, userId);
  return {
    count: rows.length,
    ready: rows.filter((r) => ["ready", "empty", "partial"].includes(r.sync_status?.status ?? "")).length,
    initializing: rows.filter((r) => !r.sync_status || r.sync_status.status === "initializing").length,
  };
}

export function isWatching(db: IntelligenceDatabase, userId: string, entityId: string): boolean {
  return listWatches(db, userId).some((w) => w.entity_id === entityId);
}

export function watchersCount(db: IntelligenceDatabase, entityId: string): number {
  return countWatchers(db, entityId);
}