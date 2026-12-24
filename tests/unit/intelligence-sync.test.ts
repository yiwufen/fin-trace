// 事件同步确定性测试 — 用假 KG 和固定时钟验证幂等、拆窗、截断、失败与基线
// 运行: npx tsx tests/unit/intelligence-sync.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  ensureEntity, listWatches, upsertSyncState, getSyncState, countEventsForEntity,
} from "../../src/intelligence/db/repositories.js";
import { addWatch } from "../../src/intelligence/services/watchlist.js";
import { syncDirectEntity } from "../../src/intelligence/services/event-sync.js";
import { normalizeKgPayload } from "../../src/intelligence/kg/normalize.js";
import { claimJob, ensureJob, failJobWithBackoff, pendingJobCount } from "../../src/intelligence/db/repositories.js";
import { IntelligenceScheduler } from "../../src/intelligence/jobs/scheduler.js";
import type { KgGatewayLike, KgCallOutcome } from "../../src/intelligence/kg/gateway.js";
import type { McpToolName, ToolResult } from "../../src/agent/state.js";
import type { ToolInput } from "../../src/agent/tools.js";
import { DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";

const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

class FakeGateway implements KgGatewayLike {
  calls: Array<{ tool: McpToolName; args: ToolInput }> = [];
  queue: ToolResult[] = [];

  async call(tool: McpToolName, args: ToolInput, _timeout: number): Promise<KgCallOutcome> {
    this.calls.push({ tool, args });
    const result = this.queue.shift() ?? {
      tool_name: tool, args: args as unknown as Record<string, unknown>, success: true,
      data: { knowledge_units: [] }, total_count: 1,
    };
    return { result, attempts: result.success ? 1 : 3, durationMs: 1, timedOut: false };
  }

  async close(): Promise<void> {}
}

function success(units: unknown[]): ToolResult {
  return { tool_name: "timeline", args: {}, success: true, data: { knowledge_units: units }, total_count: 1 };
}

function failure(message: string): ToolResult {
  return { tool_name: "timeline", args: {}, success: false, data: null, error: message, total_count: 0 };
}

interface KuOptions {
  eventType?: string;
  time?: string;
  sourceUrl?: string | null;
  /** 线上实测形状：source 为对象 { doc_id, source_name, url } */
  source?: Record<string, unknown>;
  evidence?: unknown[];
  timeExtra?: Record<string, unknown>;
  confidence?: number;
}

function ku(id: string, summary: string, participants: unknown[], options: KuOptions = {}): Record<string, unknown> {
  const unit: Record<string, unknown> = {
    ku_id: id,
    unit_type: options.eventType ?? "sanction",
    summary,
    description: summary,
    time: { event_time: options.time ?? "2026-12-20", ...(options.timeExtra ?? {}) },
    source_url: options.sourceUrl ?? null,
    entities: participants.map((p) => (typeof p === "string" ? { mention: p } : p)),
  };
  if (options.source) unit.source = options.source;
  if (options.evidence) unit.evidence = options.evidence;
  if (typeof options.confidence === "number") unit.confidence = options.confidence;
  return unit;
}

const db = await openIntelligenceDatabase(":memory:");
const now = Date.UTC(2026, 11, 24, 8, 0, 0);
const entity = ensureEntity(db, { kg_entity_id: "kg_sync", canonical_name: "同步测试公司", aliases: ["同步公司"] }, now);

await test("normalize: 正常载荷保留全部参与方", () => {
  const result = normalizeKgPayload(success([
    ku("ku_1", "甲公司受到处罚", [
      { mention: "同步测试公司", entity_id: "kg_sync", role: "subject" },
      { mention: "监管机构", role: "regulator" },
    ]),
  ]));
  assert.equal(result.ok, true);
  assert.equal(result.units.length, 1);
  assert.equal(result.units[0].participants.length, 2);
  assert.equal(result.units[0].event_type, "sanction");
});

await test("normalize: 空数组与错误载荷区分", () => {
  const empty = normalizeKgPayload(success([]));
  assert.equal(empty.ok, true);
  assert.equal(empty.empty, true);

  const failed = normalizeKgPayload(failure("timeout"));
  assert.equal(failed.ok, false);
  assert.equal(failed.empty, false);

  const missing = normalizeKgPayload({ tool_name: "timeline", args: {}, success: true, data: { foo: 1 }, total_count: 1 });
  assert.equal(missing.ok, false);

  const invalid = normalizeKgPayload(success([{ summary: "没有 KU ID" }]));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.invalid, 1);
});

await test("normalize: 线上实测形状保留来源名、文档 ID、原文证据句与时间精度", () => {
  const result = normalizeKgPayload(success([
    ku("ku_src", "宁德时代净流入居前", ["宁德时代"], {
      source: { doc_id: "em_202612223961129673", source_name: "东方财富快讯", url: null },
      evidence: [
        { text: "宁德时代主力资金净流入居前。", start_offset: null, end_offset: null },
        { text: "宁德时代主力资金净流入居前。" }, // 重复句去重
        "锋龙股份净买入超4亿元。",
      ],
      timeExtra: { published_at: "2026-12-22T02:53:59Z", event_time_resolution: "contextual", time_grain: "day" },
      confidence: 0.8,
    }),
  ]));
  assert.equal(result.ok, true);
  const unit = result.units[0];
  assert.equal(unit.source_name, "东方财富快讯", "source.source_name 应被读取");
  assert.equal(unit.source_doc_id, "em_202612223961129673");
  assert.equal(unit.source_url, null);
  assert.deepEqual(unit.evidence_texts, ["宁德时代主力资金净流入居前。", "锋龙股份净买入超4亿元。"], "去重并保留顺序");
  assert.equal(unit.time_resolution, "contextual");
  assert.equal(unit.time_grain, "day");
  assert.equal(unit.confidence, 0.8);
  assert.equal(unit.published_at, "2026-12-22T02:53:59Z");
});

await test("normalize: 字符串 JSON 载荷可解析", () => {
  const payload = JSON.stringify({ knowledge_units: [ku("ku_s1", "字符串载荷", ["同步测试公司"])] });
  const result = normalizeKgPayload({ tool_name: "timeline", args: {}, success: true, data: payload, total_count: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.units[0].ku_id, "ku_s1");
});

const config = {
  ...DEFAULT_INTELLIGENCE_CONFIG,
  sync: {
    ...DEFAULT_INTELLIGENCE_CONFIG.sync,
    initial_lookback_days: 30,
    lookback_days: 3,
    top_k: 100,
    max_calls_per_job: 16,
    request_timeout_ms: 1000,
  },
};

await test("首次同步：只对参与方匹配的事件生成直接情报", async () => {
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    ku("ku_d1", "同步测试公司受到监管处罚", [{ mention: "同步测试公司", entity_id: "kg_sync" }]),
    ku("ku_other", "无关公司的处罚", [{ mention: "无关公司", entity_id: "kg_none" }]),
  ]));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now }, entity, { initial: true });
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.newEvents, 2);
  assert.equal(outcome.newItems, 1, "只应为匹配目标的事件生成情报");
  assert.equal(countEventsForEntity(db, entity.id), 1, "无关事件不应挂在目标公司下");
});

await test("同一公司在 KG 有多个实体节点：ID 不同但名称一致仍生成本公司情报", async () => {
  // 线上实测：隆基绿能的档案 ID 与事件参与方引用的 ID 不同，名称相同；ID 严格相等会漏掉分红、回购、高管变动等核心事件
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    ku("ku_dup_node", "同步测试公司公告中期分红", [{ mention: "同步测试公司", entity_id: "kg_sync_other_node" }], { eventType: "dividend" }),
    ku("ku_dup_other", "名称不同的另一家公司分红", [{ mention: "同步测试公司（集团）", entity_id: "kg_sync_other_node" }], { eventType: "dividend" }),
  ]));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now + 300 }, entity);
  assert.equal(outcome.newItems, 1, "ID 不同但名称精确一致应生成情报；名称不一致仍不生成");
  const created = db.get<{ event_id: string }>("SELECT event_id FROM intelligence_items WHERE event_id = 'ku_dup_node'");
  assert.ok(created, "同名的另一节点事件应进入情报流");
  const other = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE event_id = 'ku_dup_other'");
  assert.equal(other?.n, 0, "名称仅相似不算匹配");
});

await test("情报流过滤：行情类事件仍写入档案但不生成直接情报", async () => {
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    ku("ku_noise", "宁德时代股价上涨", [{ mention: "同步测试公司", entity_id: "kg_sync" }], { eventType: "stock_price_change" }),
    ku("ku_signal", "同步测试公司发布新产品", [{ mention: "同步测试公司", entity_id: "kg_sync" }], { eventType: "product_launch",
      source: { source_name: "东方财富快讯", doc_id: "em_1" }, evidence: [{ text: "同步测试公司发布新产品。" }] }),
  ]));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now + 500 }, entity);
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.newEvents, 2, "噪音事件也应缓存进公司档案");
  assert.equal(outcome.newItems, 1, "只有允许列表内的事件进入情报流");
  const signal = db.get<{ source_name: string | null; evidence_texts: string | null; source_doc_id: string | null }>(
    "SELECT source_name, evidence_texts, source_doc_id FROM events WHERE ku_id = 'ku_signal'",
  );
  assert.equal(signal?.source_name, "东方财富快讯");
  assert.equal(signal?.source_doc_id, "em_1");
  assert.deepEqual(JSON.parse(signal!.evidence_texts ?? "[]"), ["同步测试公司发布新产品。"]);
  const noise = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE event_id = 'ku_noise'");
  assert.equal(noise?.n, 0);
});

await test("feed_event_types 为 null 时不过滤", async () => {
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    ku("ku_noise_pass", "同步测试公司股价波动", [{ mention: "同步测试公司", entity_id: "kg_sync" }], { eventType: "stock_price_change" }),
  ]));
  const open = { ...config, sync: { ...config.sync, feed_event_types: null } };
  const outcome = await syncDirectEntity({ db, gateway, config: open, now: () => now + 700 }, entity);
  assert.equal(outcome.newItems, 1, "null 表示关闭过滤");
});

await test("重复输入重放不增加事件与情报", async () => {
  const before = db.all<{ ku_id: string; summary: string }>("SELECT ku_id, summary FROM events");
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    ku("ku_d1", "同步测试公司受到监管处罚（更正）", [{ mention: "同步测试公司", entity_id: "kg_sync" }]),
  ]));
  const first = await syncDirectEntity({ db, gateway, config, now: () => now + 1000 }, entity);
  assert.equal(first.newEvents, 0);
  assert.equal(first.newItems, 0);
  const events = db.all<{ ku_id: string; summary: string }>("SELECT ku_id, summary FROM events");
  assert.equal(events.length, before.length, "重放不得新增事件行");
  assert.equal(events.find((e) => e.ku_id === "ku_d1")?.summary, "同步测试公司受到监管处罚（更正）", "同 KU 应更新为最新内容");
});

await test("疑似截断：拆窗并标记 partial", async () => {
  const gateway = new FakeGateway();
  const units = Array.from({ length: 100 }, (_, i) => ku(`ku_t${i}`, `截断样本 ${i}`, [{ mention: "同步测试公司", entity_id: "kg_sync" }]));
  // 每个窗口都返回 100 条，触发递归拆分直到预算或单日
  for (let i = 0; i < 30; i += 1) gateway.queue.push(success(units));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now + 5000 }, entity);
  assert.equal(outcome.status, "partial");
  assert.equal(outcome.truncated, true);
  assert.ok(outcome.calls <= 16, `调用次数应受预算限制，实际 ${outcome.calls}`);
  assert.ok(outcome.limitations.some((l) => l.includes("上限") || l.includes("预算")));
});

await test("查询失败保留旧数据且不推进覆盖边界", async () => {
  const before = getSyncState(db, entity.id);
  assert.ok(before?.coverage_to, "前置条件：已有覆盖区间");
  const gateway = new FakeGateway();
  gateway.queue.push(failure("KG 服务不可用"));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now + 10_000 }, entity);
  assert.equal(outcome.status, "failed");
  const after = getSyncState(db, entity.id);
  assert.equal(after?.coverage_to, before?.coverage_to, "失败不得推进覆盖边界");
  assert.equal(after?.last_success_at, before?.last_success_at);
  assert.equal(countEventsForEntity(db, entity.id) > 0, true, "旧数据必须保留");
});

await test("首次同步完成补齐待定基线", async () => {
  const pending = ensureEntity(db, { kg_entity_id: "kg_base", canonical_name: "基线公司" }, now);
  const cfg = { ...config, limits: { ...config.limits, watchlist_per_user: 10 } };
  addWatch(db, "user_base", pending.id, cfg, now);
  const before = listWatches(db, "user_base").find((w) => w.entity_id === pending.id);
  assert.equal(before?.baseline_at, null);

  const gateway = new FakeGateway();
  gateway.queue.push(success([ku("ku_base_1", "基线公司事件", [{ mention: "基线公司", entity_id: "kg_base" }])]));
  await syncDirectEntity({ db, gateway, config, now: () => now + 20_000 }, pending, { initial: true });
  const after = listWatches(db, "user_base").find((w) => w.entity_id === pending.id);
  assert.ok(after?.baseline_at, "初始化完成后应写入基线");
});

await test("任务领取、租约与退避", async () => {
  const jobDb = await openIntelligenceDatabase(":memory:");
  const jobEntity = ensureEntity(jobDb, { kg_entity_id: "kg_job", canonical_name: "任务公司" }, now);
  ensureJob(jobDb, jobEntity.id, "direct", now - 1000, now);
  const job = claimJob(jobDb, now, 60_000, "worker_test");
  assert.ok(job);
  assert.equal(job?.status, "running");
  assert.equal(claimJob(jobDb, now + 10_000, 60_000, "worker_test_2"), null, "租约内不可重复领取");
  const reclaimed = claimJob(jobDb, now + 120_000, 60_000, "worker_test_3");
  assert.ok(reclaimed, "租约到期后可恢复");
  assert.equal(reclaimed?.id, job?.id);
  failJobWithBackoff(jobDb, reclaimed!, "网络错误", 1000, 3, now + 120_000);
  const row = jobDb.get<{ status: string; attempts: number; run_after: number }>(
    "SELECT status, attempts, run_after FROM sync_jobs WHERE id = ?", reclaimed!.id,
  );
  assert.equal(row?.status, "pending");
  assert.equal(row?.attempts, 1);
  assert.ok((row?.run_after ?? 0) > now + 120_000);
  failJobWithBackoff(jobDb, { id: reclaimed!.id, attempts: 2 }, "再次失败", 1000, 3, now + 130_000);
  const failed = jobDb.get<{ status: string }>("SELECT status FROM sync_jobs WHERE id = ?", reclaimed!.id);
  assert.equal(failed?.status, "failed");
  jobDb.close();
});
await test("调度对账：只剩禁用账号关注的公司不再排队任务，重新启用后补回", async () => {
  const schedDb = await openIntelligenceDatabase(":memory:");
  const enabledEntity = ensureEntity(schedDb, { kg_entity_id: "kg_active", canonical_name: "启用账号关注的公司" }, now);
  const disabledEntity = ensureEntity(schedDb, { kg_entity_id: "kg_disabled", canonical_name: "仅禁用账号关注的公司" }, now);
  assert.equal(addWatch(schedDb, "user_on", enabledEntity.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, true);
  assert.equal(addWatch(schedDb, "user_off", disabledEntity.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, true);
  assert.ok(pendingJobCount(schedDb) >= 2, "关注时已登记初始化任务");
  const scheduler = new IntelligenceScheduler(schedDb, DEFAULT_INTELLIGENCE_CONFIG, {
    listActiveUserIds: () => new Set(["user_on"]),
  });
  scheduler.reconcile();
  const queued = schedDb.all<{ entity_id: string }>("SELECT entity_id FROM sync_jobs WHERE status IN ('pending', 'running')");
  assert.ok(queued.some((j) => j.entity_id === enabledEntity.id), "启用账号关注的公司保留任务");
  assert.ok(!queued.some((j) => j.entity_id === disabledEntity.id), "仅禁用账号关注的公司不再有待执行任务");
  // 账号重新启用后，下一轮对账补回任务
  const revived = new IntelligenceScheduler(schedDb, DEFAULT_INTELLIGENCE_CONFIG, {
    listActiveUserIds: () => new Set(["user_on", "user_off"]),
  });
  revived.reconcile();
  assert.ok(
    schedDb.get("SELECT id FROM sync_jobs WHERE entity_id = ? AND status = 'pending'", disabledEntity.id),
    "重新启用后补回任务",
  );
  schedDb.close();
});
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
db.close();