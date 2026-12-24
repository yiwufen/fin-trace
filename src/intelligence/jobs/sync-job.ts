// 同步任务执行器 — 每个任务独立 KG 连接，结束即关闭

import type { IntelligenceDatabase } from "../db/database.js";
import { getEntity, getSyncState } from "../db/repositories.js";
import { IntelligenceKgGateway, type KgBudget } from "../kg/gateway.js";
import type { IntelligenceConfig } from "../config.js";
import { syncDirectEntity } from "../services/event-sync.js";
import { syncRelations } from "../services/relation.js";

export interface JobExecutionResult {
  status: "done" | "failed";
  error?: string;
}

export async function runSyncJob(
  db: IntelligenceDatabase,
  job: { id: string; entity_id: string; type: string; attempts: number },
  config: IntelligenceConfig,
  budget: KgBudget,
  now: number,
): Promise<JobExecutionResult> {
  const entity = getEntity(db, job.entity_id);
  if (!entity) return { status: "failed", error: "实体不存在，任务终止" };

  const gateway = new IntelligenceKgGateway(config.scheduler.budget_per_hour, budget);
  try {
    const deps = { db, gateway, config, now: () => now };
    if (job.type === "relation") {
      const result = await syncRelations(deps, entity, now);
      return { status: result.limitations.some((l) => l.includes("失败")) ? "done" : "done" };
    }
    const state = getSyncState(db, entity.id);
    const outcome = await syncDirectEntity(deps, entity, { initial: !state?.last_success_at });
    return { status: outcome.status === "failed" ? "failed" : "done", error: outcome.error };
  } finally {
    await gateway.close();
  }
}