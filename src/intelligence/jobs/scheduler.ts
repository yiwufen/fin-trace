// 后台调度器 — 短事务领取任务、事务外请求 KG、退出时停止领取
// 不在 15 秒退出窗口内假设所有请求都能完成；in-flight 最多等待 12 秒

import { randomUUID } from "node:crypto";
import type { IntelligenceDatabase } from "../db/database.js";
import {
  cancelPendingJobs, cancelPendingJobsOfType, claimJob, completeJob, ensureJob, failJobWithBackoff, getSyncState,
  listWatchPreferences, pullPendingJobForward, renewLease,
} from "../db/repositories.js";
import type { WatchSettings } from "../types.js";
import { needsDirectSync, needsRelationSync } from "../services/watchlist.js";
import { KgBudget } from "../kg/gateway.js";
import type { IntelligenceConfig } from "../config.js";
import { runSyncJob, type JobExecutionResult } from "./sync-job.js";
import { listUsers } from "../../user-store.js";
import { createLogger } from "../../logger.js";

const log = createLogger("intelligence-scheduler");

/** 对账间隔：运行中禁用或启用账号后，最多这么久内停止或恢复为其调度 */
const RECONCILE_INTERVAL_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 6 * 3_600_000;

/**
 * 按同步结果安排下一次运行。任务失败，或结果为 partial 但有区间查询失败（error 非空）时退避重试，
 * 尽快补上缺口；其余结果按同步服务给出的时间（本批次查询额度用完时是尽快重试），没有时按正常周期。
 * 退避次数用完后任务标记 failed，由对账重新排队
 */
export function scheduleAfterSyncResult(
  db: IntelligenceDatabase, job: { id: string; entity_id: string; type: string; attempts: number },
  result: JobExecutionResult, config: IntelligenceConfig, now: number,
): void {
  if (result.status === "failed" || result.error) {
    const backoff = Math.min(config.scheduler.backoff_base_ms * 2 ** job.attempts, MAX_BACKOFF_MS);
    failJobWithBackoff(db, job, result.error ?? "同步失败", backoff, config.scheduler.max_attempts, now);
    return;
  }
  const intervalHours = job.type === "relation"
    ? config.sync.indirect_interval_hours
    : config.sync.direct_interval_hours;
  const nextRun = result.nextRunAt ?? now + intervalHours * 3_600_000;
  completeJob(db, job.id, "done", nextRun, null);
  // 按当前提醒偏好无需执行的任务只结束本轮，不续排；开关重新开启后由对账补回
  if (!result.idle) ensureJob(db, job.entity_id, job.type, nextRun, now);
}

export interface SchedulerDeps {
  /** 当前未禁用的账号 ID 集合；默认读取 users.json，测试可注入 */
  listActiveUserIds?: () => Set<string>;
  /** 同步产出新情报条目后的实时推送钩子 */
  onItemsCreated?: (itemIds: string[], meta: { isInitial: boolean }) => void;
}

export class IntelligenceScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private inFlight = new Set<Promise<void>>();
  private budget: KgBudget;
  private listActiveUserIds: () => Set<string>;
  private onItemsCreated?: (itemIds: string[], meta: { isInitial: boolean }) => void;
  private lastReconcileAt = 0;
  readonly workerId = `worker_${randomUUID()}`;

  constructor(
    private readonly db: IntelligenceDatabase,
    private readonly config: IntelligenceConfig,
    deps: SchedulerDeps = {},
  ) {
    this.budget = new KgBudget(config.scheduler.budget_per_hour);
    this.listActiveUserIds = deps.listActiveUserIds
      ?? (() => new Set(listUsers().filter((u) => !u.disabled).map((u) => u.id)));
    this.onItemsCreated = deps.onItemsCreated;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    try {
      this.reconcile();
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "任务对账失败");
    }
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.config.scheduler.tick_interval_ms);
    this.timer.unref();
    log.info({ worker: this.workerId }, "情报调度器已启动");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const pending = [...this.inFlight];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, 12_000);
        handle.unref();
      }),
    ]);
  }

  /** 重启或规则变更后补齐缺失任务，清理历史完成任务 */
  reconcile(): void {
    const now = Date.now();
    this.lastReconcileAt = now;
    this.db.run("DELETE FROM sync_jobs WHERE status = 'done' AND updated_at < ?", now - 7 * 86_400_000);
    this.db.run("DELETE FROM sync_jobs WHERE status = 'failed' AND updated_at < ?", now - 86_400_000);

    // 只为至少有一个未禁用关注者的公司调度；只剩禁用账号关注的公司取消待执行任务，不再消耗 KG 预算
    const activeUsers = this.listActiveUserIds();
    const watched = new Set<string>();
    const activePrefs = new Map<string, WatchSettings[]>();
    for (const row of listWatchPreferences(this.db)) {
      watched.add(row.entity_id);
      if (!activeUsers.has(row.user_id)) continue;
      const prefs = activePrefs.get(row.entity_id) ?? [];
      prefs.push(row.settings);
      activePrefs.set(row.entity_id, prefs);
    }
    for (const entityId of watched) {
      if (!activePrefs.has(entityId)) cancelPendingJobs(this.db, entityId);
    }

    // 提醒开关决定调度：直接同步只在有人需要直接提醒（或其间接提醒需要事件缓存）时执行；
    // 关系同步只在有人开启间接提醒时执行。关闭后取消对应待执行任务，重新开启后由对账补回
    for (const [entityId, prefs] of activePrefs) {
      const state = getSyncState(this.db, entityId);
      const next = Math.min(state?.next_run_at ?? now, now);
      const wantsRelation = needsRelationSync(prefs, this.config);
      const wantsDirect = needsDirectSync(prefs, this.config);
      if (wantsDirect) {
        ensureJob(this.db, entityId, "direct", next, now);
      } else {
        cancelPendingJobsOfType(this.db, entityId, "direct");
      }
      if (wantsRelation) {
        const indirectNext = Math.min(next + this.config.sync.indirect_interval_hours * 3_600_000, now);
        ensureJob(this.db, entityId, "relation", indirectNext, now);
      } else {
        cancelPendingJobsOfType(this.db, entityId, "relation");
      }
    }
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const now = Date.now();
      // 运行中禁用或启用账号后，按固定间隔重新对账，不必等到重启
      if (now - this.lastReconcileAt >= RECONCILE_INTERVAL_MS) {
        try {
          this.reconcile();
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, "任务对账失败");
        }
      }
      const slots = Math.max(1, this.config.scheduler.concurrency);
      const jobs = [];
      for (let i = 0; i < slots; i += 1) {
        if (this.budget.remaining(now) < 3) break;
        const job = claimJob(this.db, now, this.config.scheduler.lease_ms, this.workerId);
        if (!job) break;
        jobs.push(job);
      }
      if (jobs.length === 0) return;
      await Promise.all(jobs.map((job) => this.runOne(job, now)));
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "调度循环异常");
    } finally {
      this.running = false;
    }
  }

  private async runOne(job: { id: string; entity_id: string; type: string; attempts: number }, startedAt: number): Promise<void> {
    // 执行期间定期续租：首次同步要按天查询数十次，KG 变慢时可能超过初始租约，否则会被重复领取
    const renewal = setInterval(
      () => this.renew(job.id),
      Math.max(10_000, Math.floor(this.config.scheduler.lease_ms / 3)),
    );
    renewal.unref();
    const task = (async () => {
      try {
        const result = await runSyncJob(this.db, job, this.config, this.budget, startedAt);
        scheduleAfterSyncResult(this.db, job, result, this.config, Date.now());
        if (result.createdItemIds && result.createdItemIds.length > 0 && this.onItemsCreated) {
          try {
            this.onItemsCreated(result.createdItemIds, { isInitial: !!result.isInitial });
          } catch (notifyErr) {
            log.warn({ jobId: job.id, err: notifyErr instanceof Error ? notifyErr.message : String(notifyErr) }, "实时推送入队异常");
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const backoff = Math.min(this.config.scheduler.backoff_base_ms * 2 ** job.attempts, MAX_BACKOFF_MS);
        failJobWithBackoff(this.db, job, message, backoff, this.config.scheduler.max_attempts, Date.now());
        log.warn({ jobId: job.id, err: message }, "同步任务异常");
      }
    })();
    this.inFlight.add(task);
    try {
      await task;
    } finally {
      clearInterval(renewal);
      this.inFlight.delete(task);
    }
  }

  /** 手动触发某实体的直接同步（用户点击重试或立即同步） */
  requestSync(entityId: string): void {
    const now = Date.now();
    ensureJob(this.db, entityId, "direct", now, now);
    // 例行任务可能排在几小时后：只补缺不提前的话，按钮提示“已安排同步”却要等到原定时间才跑
    pullPendingJobForward(this.db, entityId, "direct", now, now);
    void this.tick();
  }

  renew(jobId: string): void {
    renewLease(this.db, jobId, Date.now() + this.config.scheduler.lease_ms);
  }
}
