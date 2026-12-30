// 同步任务执行器 — 每个任务独立 KG 连接，结束即关闭

import type { IntelligenceDatabase } from "../db/database.js";
import { getEntity, getSyncState, listWatchPreferences } from "../db/repositories.js";
import { IntelligenceKgGateway, type KgBudget } from "../kg/gateway.js";
import type { SyncApiClientLike } from "../kg/sync-client.js";
import type { IntelligenceConfig } from "../config.js";
import { syncDirectEntity } from "../services/event-sync.js";
import { syncRelations } from "../services/relation.js";
import { needsDirectSync, needsRelationSync } from "../services/watchlist.js";

export interface JobExecutionResult {
  status: "done" | "failed";
  error?: string;
  /** 同步服务给出的下次运行时间：有未查完的区间时是尽快重试，否则是常规周期；没有时由调度器按周期计算 */
  nextRunAt?: number;
  /** 按当前提醒偏好无需执行：结束本轮且不再续排，由对账在开关开启后补回 */
  idle?: boolean;
  /** 本次同步新建的情报条目 ID（供实时推送钩子消费） */
  createdItemIds?: string[];
  /** 是否为首次建档同步（首次回补 30 天历史不触发实时推送） */
  isInitial?: boolean;
}

export async function runSyncJob(
  db: IntelligenceDatabase,
  job: { id: string; entity_id: string; type: string; attempts: number },
  config: IntelligenceConfig,
  budget: KgBudget,
  now: number,
  options: { syncClient?: SyncApiClientLike | null; activeUserIds?: Set<string> } = {},
): Promise<JobExecutionResult> {
  const entity = getEntity(db, job.entity_id);
  if (!entity) return { status: "failed", error: "实体不存在，任务终止" };

  // 任务排队后用户可能已关闭提醒：领取时再核对一次偏好，无需投递则不消耗 KG 调用
  const preferences = listWatchPreferences(db, entity.id);
  if (preferences.length > 0) {
    const settings = preferences.map((pref) => pref.settings);
    const wantsSync = job.type === "relation"
      ? needsRelationSync(settings, config)
      : needsDirectSync(settings, config);
    if (!wantsSync) return { status: "done", idle: true };
  }

  const gateway = new IntelligenceKgGateway(config.scheduler.budget_per_hour, budget);
  try {
    const deps = { db, gateway, config, syncClient: options.syncClient ?? null, now: () => now };
    if (job.type === "relation") {
      const relOutcome = await syncRelations(deps, entity, now, { activeUserIds: options.activeUserIds });
      return { status: "done", createdItemIds: relOutcome.createdItemIds, isInitial: false };
    }
    const state = getSyncState(db, entity.id);
    const outcome = await syncDirectEntity(deps, entity, { initial: !state?.last_success_at });
    if (outcome.skippedByPreference) return { status: "done", idle: true };
    return {
      status: outcome.status === "failed" ? "failed" : "done",
      error: outcome.error,
      nextRunAt: outcome.nextRunAt,
      createdItemIds: outcome.createdItemIds,
      isInitial: outcome.isInitial,
    };
  } finally {
    await gateway.close();
  }
}
