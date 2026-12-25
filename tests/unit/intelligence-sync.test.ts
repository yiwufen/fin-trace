// 事件同步确定性测试 — 用假 KG 和固定时钟验证幂等、拆窗、截断、失败与基线
// 运行: npx tsx tests/unit/intelligence-sync.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  ensureEntity, getEntityAliases, listWatches, upsertSyncState, getSyncState, countEventsForEntity,
} from "../../src/intelligence/db/repositories.js";
import { participantMatchesEntity, resolveParticipant } from "../../src/intelligence/kg/entity-resolver.js";
import { addWatch } from "../../src/intelligence/services/watchlist.js";
import { syncDirectEntity } from "../../src/intelligence/services/event-sync.js";
import { entitySyncStatus, getUnreadCount } from "../../src/intelligence/services/feed.js";
import { normalizeKgPayload } from "../../src/intelligence/kg/normalize.js";
import {
  claimJob, ensureJob, failJobWithBackoff, isDirectSyncActive, listActiveDirectSyncEntityIds, pendingJobCount, pullPendingJobForward,
} from "../../src/intelligence/db/repositories.js";
import { IntelligenceScheduler, scheduleAfterSyncResult } from "../../src/intelligence/jobs/scheduler.js";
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
  type EventRow = { ku_id: string; summary: string; first_seen_at: number; updated_at: number };
  const before = db.all<EventRow>("SELECT ku_id, summary, first_seen_at, updated_at FROM events");
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    ku("ku_d1", "同步测试公司受到监管处罚（更正）", [{ mention: "同步测试公司", entity_id: "kg_sync" }]),
  ]));
  const first = await syncDirectEntity({ db, gateway, config, now: () => now + 1000 }, entity);
  assert.equal(first.newEvents, 0);
  assert.equal(first.newItems, 0);
  const events = db.all<EventRow>("SELECT ku_id, summary, first_seen_at, updated_at FROM events");
  assert.equal(events.length, before.length, "重放不得新增事件行");
  const replayed = events.find((e) => e.ku_id === "ku_d1");
  assert.equal(replayed?.summary, "同步测试公司受到监管处罚（更正）", "同 KU 应更新为最新内容");
  assert.equal(replayed?.updated_at, now + 1000, "内容更正应推进更新时间");
  for (const row of events) {
    assert.equal(row.first_seen_at, before.find((b) => b.ku_id === row.ku_id)?.first_seen_at, `${row.ku_id} 重放不得改变首次发现时间`);
  }
});

await test("疑似截断：单日触顶直接标记 partial，多日窗口触顶后拆分且调用受预算限制", async () => {
  const capped = ensureEntity(db, { kg_entity_id: "kg_cap", canonical_name: "触顶公司" }, now);
  const units = Array.from({ length: 100 }, (_, i) => ku(`ku_t${i}`, `截断样本 ${i}`, [{ mention: "触顶公司", entity_id: "kg_cap" }]));
  // 单日窗口：每个窗口都返回 100 条，无法再拆，直接标记上限
  const single = new FakeGateway();
  for (let i = 0; i < 45; i += 1) single.queue.push(success(units));
  const dayOutcome = await syncDirectEntity({ db, gateway: single, config, now: () => now + 5000 }, capped, { initial: true });
  assert.equal(dayOutcome.status, "partial");
  assert.equal(dayOutcome.truncated, true);
  assert.equal(dayOutcome.calls, 31);
  assert.ok(dayOutcome.limitations.some((l) => l.includes("上限")));
  // 多日窗口：触顶后按日期二分，直到预算用尽
  const wide = { ...config, sync: { ...config.sync, window_days: 3 } };
  const split = new FakeGateway();
  for (let i = 0; i < 45; i += 1) split.queue.push(success(units));
  const outcome = await syncDirectEntity({ db, gateway: split, config: wide, now: () => now + 6000 }, capped, { initial: true });
  assert.equal(outcome.status, "partial");
  assert.equal(outcome.truncated, true);
  assert.ok(outcome.calls > 10, `触顶后应拆窗，实际调用 ${outcome.calls}`);
  assert.ok(outcome.calls <= wide.sync.max_calls_per_job, `调用次数应受预算限制，实际 ${outcome.calls}`);
  assert.ok(outcome.limitations.some((l) => l.includes("上限") || l.includes("没查完")));
  assert.ok(!outcome.limitations.some((l) => /预算|额度|调用次数/.test(l)), "限制原因直接给用户看，不写内部术语");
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

/** 按调用序号决定失败的假网关；成功的调用返回一条本公司事件，事件时间取窗口日期 */
class FlakyGateway implements KgGatewayLike {
  calls = 0;
  constructor(private readonly failAt: (index: number) => boolean, private readonly mention: string) {}
  async call(tool: McpToolName, args: ToolInput, _timeout: number): Promise<KgCallOutcome> {
    this.calls += 1;
    if (this.failAt(this.calls)) return { result: failure(`第 ${this.calls} 次调用失败`), attempts: 3, durationMs: 1, timedOut: false };
    const range = typeof args.time_range === "string" ? args.time_range : "";
    const unit = ku(`ku_flaky_${this.calls}`, `${this.mention}事件 ${range}`, [{ mention: this.mention, entity_id: "kg_flaky" }], { time: range.slice(0, 10) || "2026-12-20" });
    return { result: success([unit]), attempts: 1, durationMs: 1, timedOut: false };
  }
  async close(): Promise<void> {}
}

await test("单个区间查询失败不中断整批：其余日期照常入库、标记 partial 且不推进覆盖", async () => {
  const flakyDb = await openIntelligenceDatabase(":memory:");
  const flakyEntity = ensureEntity(flakyDb, { kg_entity_id: "kg_flaky", canonical_name: "容错公司" }, now);
  const gateway = new FlakyGateway((index) => index === 5, "容错公司");
  const outcome = await syncDirectEntity({ db: flakyDb, gateway, config, now: () => now }, flakyEntity, { initial: true });
  assert.equal(outcome.calls, 31, "失败后继续查询其余日期");
  assert.equal(outcome.status, "partial");
  assert.equal(countEventsForEntity(flakyDb, flakyEntity.id), 30, "30 个成功窗口各一条事件入库");
  assert.ok(outcome.limitations.some((l) => l.includes("查询失败") && !l.includes("KG")), "限制原因用可读文案记录失败的日期");
  assert.ok(outcome.error?.includes("第 5 次调用失败"), "原始错误放在结果里供排查");
  const state = getSyncState(flakyDb, flakyEntity.id);
  assert.equal(state?.coverage_to, null, "有失败窗口时不推进覆盖边界");
  assert.equal(state?.last_success_at, null, "有失败窗口时不记成功");
  flakyDb.close();
});

await test("连续 3 个区间查询失败视为图谱不可用：停止本批，不多耗调用", async () => {
  const downDb = await openIntelligenceDatabase(":memory:");
  const downEntity = ensureEntity(downDb, { kg_entity_id: "kg_down", canonical_name: "宕机公司" }, now);
  const gateway = new FlakyGateway((index) => index >= 4, "宕机公司");
  const outcome = await syncDirectEntity({ db: downDb, gateway, config, now: () => now }, downEntity, { initial: true });
  assert.equal(outcome.calls, 6, "前 3 次成功，第 4～6 次失败后停止");
  assert.equal(outcome.status, "partial");
  assert.equal(countEventsForEntity(downDb, downEntity.id), 3, "失败前的窗口已入库");
  assert.ok(outcome.limitations.some((l) => l.includes("连续 3 次") && l.includes("25 段日期")), "写明剩余日期未查询");
  downDb.close();
});

/** 每个窗口返回一条本公司事件，KU ID 按窗口日期生成（重试时同一天不会产生重复记录） */
class DailyGateway implements KgGatewayLike {
  calls: Array<{ tool: McpToolName; args: ToolInput }> = [];
  constructor(private readonly mention: string, private readonly kgId: string) {}
  async call(tool: McpToolName, args: ToolInput, _timeout: number): Promise<KgCallOutcome> {
    this.calls.push({ tool, args });
    const range = typeof args.time_range === "string" ? args.time_range : "";
    const day = range.slice(0, 10);
    const unit = ku(`ku_day_${day}`, `${this.mention}事件 ${day}`, [{ mention: this.mention, entity_id: this.kgId }], { time: day });
    return { result: success([unit]), attempts: 1, durationMs: 1, timedOut: false };
  }
  async close(): Promise<void> {}
}

await test("查询额度用完：覆盖边界停在缺口前一天，尽快重试并从边界接上补齐缺口", async () => {
  const budgetDb = await openIntelligenceDatabase(":memory:");
  const budgetEntity = ensureEntity(budgetDb, { kg_entity_id: "kg_budget", canonical_name: "额度公司" }, now);
  const cfg = { ...config, limits: { ...config.limits, watchlist_per_user: 10 } };
  addWatch(budgetDb, "user_budget", budgetEntity.id, cfg, now);
  const limited = { ...cfg, sync: { ...cfg.sync, max_calls_per_job: 5 } };

  // 首次同步：31 个按天窗口只查得了前 5 天（11-24 至 11-28），最近的日期没查
  const firstGateway = new DailyGateway("额度公司", "kg_budget");
  const first = await syncDirectEntity({ db: budgetDb, gateway: firstGateway, config: limited, now: () => now }, budgetEntity, { initial: true });
  assert.equal(first.calls, 5, "额度用完即停止发请求");
  assert.equal(first.status, "partial");
  assert.equal(first.error, undefined, "额度用完不是查询失败");
  const state = getSyncState(budgetDb, budgetEntity.id);
  assert.equal(state?.coverage_to, "2026-11-28", "覆盖边界停在缺口前一天，不写成今天");
  assert.equal(first.nextRunAt, now + cfg.scheduler.backoff_base_ms, "按退避时间尽快重试，不等 6 小时");
  assert.ok(first.limitations.some((l) => l.includes("没查完")), "限制原因说明还有日期没查完");
  assert.equal(countEventsForEntity(budgetDb, budgetEntity.id), 5);
  assert.equal(getUnreadCount(budgetDb, "user_budget"), 5, "等待首次结果的用户把这批情报计为未读");

  // 首次同步完成后才关注的人：已有档案，历史情报不算未读
  addWatch(budgetDb, "user_late", budgetEntity.id, cfg, now + 2000);
  assert.equal(getUnreadCount(budgetDb, "user_late"), 0);

  // 重试：从边界 11-28 接着查到当天，缺口补齐
  const retryAt = now + cfg.scheduler.backoff_base_ms;
  const retryGateway = new DailyGateway("额度公司", "kg_budget");
  const second = await syncDirectEntity({
    db: budgetDb, gateway: retryGateway, config: { ...limited, sync: { ...limited.sync, max_calls_per_job: 40 } }, now: () => retryAt,
  }, budgetEntity);
  const ranges = retryGateway.calls.map((c) => String((c.args as { time_range?: string }).time_range));
  assert.equal(ranges[0], "2026-11-28:2026-11-28", "从上次覆盖到的日期接上");
  assert.equal(ranges[ranges.length - 1], "2026-12-24:2026-12-24", "一直查到当天");
  assert.equal(second.status, "ready", "缺口补齐后回到已更新");
  assert.equal(second.error, undefined);
  const after = getSyncState(budgetDb, budgetEntity.id);
  assert.equal(after?.coverage_to, "2026-12-24");
  assert.deepEqual(JSON.parse(after?.limits ?? "null"), [], "缺口补齐后不再提示");
  assert.equal(second.nextRunAt, retryAt + cfg.sync.direct_interval_hours * 3_600_000, "补齐后回到常规周期");
  assert.equal(countEventsForEntity(budgetDb, budgetEntity.id), 31, "30 天回查加当天共 31 天，一天不漏");
  assert.equal(getUnreadCount(budgetDb, "user_budget"), 31, "重试补上的日期对等待的用户同样是新情报");
  // 重试从 11-28 接上，与首次同步重叠一天：那一条对后来关注的人是历史情报，其余 26 天是新情报
  assert.equal(getUnreadCount(budgetDb, "user_late"), 26, "后来关注的人只把关注之后同步到的情报计为未读");
  budgetDb.close();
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
  // 执行期间续租：把租约推进到当前时间之后，按天查询的长时间同步不会被其他进程重复领取
  const renewEntity = ensureEntity(jobDb, { kg_entity_id: "kg_job_renew", canonical_name: "续租公司" }, now);
  ensureJob(jobDb, renewEntity.id, "direct", now - 1000, now);
  const renewJob = claimJob(jobDb, now, 60_000, "worker_renew");
  const renewBefore = Date.now();
  new IntelligenceScheduler(jobDb, DEFAULT_INTELLIGENCE_CONFIG).renew(renewJob!.id);
  const renewed = jobDb.get<{ lease_until: number }>("SELECT lease_until FROM sync_jobs WHERE id = ?", renewJob!.id)?.lease_until ?? 0;
  assert.ok(renewed >= renewBefore + DEFAULT_INTELLIGENCE_CONFIG.scheduler.lease_ms, "续租应推进租约");
  jobDb.close();
});
await test("立即同步：把排在以后的待执行任务提前到现在；对账与退避不被提前", async () => {
  const manualDb = await openIntelligenceDatabase(":memory:");
  const entity = ensureEntity(manualDb, { kg_entity_id: "kg_manual", canonical_name: "手动同步公司" }, now);
  // 例行任务排在 6 小时后：用户点「立即同步」应立刻可执行，而不是提示已安排却等到原定时间
  // requestSync 用真实时钟，这一段按真实时钟断言
  const t = Date.now();
  ensureJob(manualDb, entity.id, "direct", t + 6 * 3_600_000, t);
  const scheduler = new IntelligenceScheduler(manualDb, DEFAULT_INTELLIGENCE_CONFIG, { listActiveUserIds: () => new Set() });
  await scheduler.stop(); // 不启动定时器；stop 后 tick 直接返回，这里只验证 requestSync 对任务表的改动
  const before = Date.now();
  scheduler.requestSync(entity.id);
  const after = Date.now();
  const pulled = manualDb.get<{ status: string; run_after: number }>(
    "SELECT status, run_after FROM sync_jobs WHERE entity_id = ? AND type = 'direct'", entity.id,
  );
  assert.equal(pulled?.status, "pending");
  assert.ok(pulled! && pulled.run_after >= before && pulled.run_after <= after, `待执行任务被提前到现在（${pulled?.run_after}）`);
  assert.ok(pulled! && pulled.run_after < t + 6 * 3_600_000, "早于原定时间");
  // 对账按原定时间再调 ensureJob 不会把任务推回去，也不会重复建任务
  ensureJob(manualDb, entity.id, "direct", t + 6 * 3_600_000, t);
  assert.equal(
    manualDb.get<{ run_after: number }>("SELECT run_after FROM sync_jobs WHERE entity_id = ? AND type = 'direct'", entity.id)?.run_after,
    pulled?.run_after, "不会被更晚的时间推迟",
  );
  assert.equal(pendingJobCount(manualDb), 1);
  // 失败退避期间对账不提前重试：退避节奏由 failJobWithBackoff 决定
  const claimed = claimJob(manualDb, after, 60_000, "worker_manual");
  assert.ok(claimed);
  failJobWithBackoff(manualDb, claimed!, "网络错误", 1000, 3, after);
  const backoffAt = manualDb.get<{ run_after: number }>("SELECT run_after FROM sync_jobs WHERE id = ?", claimed!.id)?.run_after ?? 0;
  assert.ok(backoffAt > after, "退避后重试");
  ensureJob(manualDb, entity.id, "direct", after, after);
  assert.equal(
    manualDb.get<{ run_after: number }>("SELECT run_after FROM sync_jobs WHERE id = ?", claimed!.id)?.run_after,
    backoffAt, "对账不改变退避时间",
  );
  // 运行中的任务不受手动触发影响，也不会多出一个可领取的任务
  assert.equal(claimJob(manualDb, backoffAt, 60_000, "worker_manual_2")?.id, claimed!.id);
  assert.equal(pullPendingJobForward(manualDb, entity.id, "direct", backoffAt + 5000, backoffAt + 5000), 0);
  const running = manualDb.get<{ status: string; run_after: number }>("SELECT status, run_after FROM sync_jobs WHERE id = ?", claimed!.id);
  assert.equal(running?.status, "running");
  assert.equal(running?.run_after, backoffAt);
  assert.equal(claimJob(manualDb, backoffAt + 6000, 60_000, "worker_manual_3"), null);
  manualDb.close();
});
await test("同步中状态：执行中与到期待领取的直接任务标记 syncing；例行排期、关联任务与已结束的记录不算", async () => {
  const syncDb = await openIntelligenceDatabase(":memory:");
  const t = Date.now();
  const entity = ensureEntity(syncDb, { kg_entity_id: "kg_syncing", canonical_name: "同步中公司" }, now);
  assert.equal(addWatch(syncDb, "user_syncing", entity.id, DEFAULT_INTELLIGENCE_CONFIG, t).ok, true);
  // 刚关注：初始任务已到期、等待调度器领取 → 对用户来说同步已在进行
  assert.equal(isDirectSyncActive(syncDb, entity.id), true, "到期待领取");
  assert.deepEqual([...listActiveDirectSyncEntityIds(syncDb)], [entity.id]);
  assert.equal(listWatches(syncDb, "user_syncing")[0].sync_status, null, "尚无同步状态行时不编造状态");
  const claimed = claimJob(syncDb, Date.now(), 60_000, "worker_syncing");
  assert.ok(claimed);
  assert.equal(isDirectSyncActive(syncDb, entity.id), true, "运行中");
  upsertSyncState(syncDb, { entity_id: entity.id, status: "ready", last_success_at: t, coverage_from: "2026-11-24", coverage_to: "2026-12-24" }, t);
  const during = listWatches(syncDb, "user_syncing")[0].sync_status;
  assert.equal(during?.status, "ready");
  assert.equal(during?.syncing, true, "关注列表带出 syncing");
  assert.equal(entitySyncStatus(syncDb, entity.id)?.syncing, true, "档案接口带出 syncing");
  // 完成后排到 6 小时后：例行任务不算同步中，字段不出现（旧客户端与既有测试不受影响）
  scheduleAfterSyncResult(syncDb, claimed!, { status: "done" }, DEFAULT_INTELLIGENCE_CONFIG, Date.now());
  assert.equal(isDirectSyncActive(syncDb, entity.id), false, "例行任务排在以后");
  assert.deepEqual([...listActiveDirectSyncEntityIds(syncDb)], []);
  assert.equal(listWatches(syncDb, "user_syncing")[0].sync_status?.syncing, undefined, "仅在 true 时出现");
  assert.equal(entitySyncStatus(syncDb, entity.id)?.syncing, undefined);
  // 关联（间接）任务运行中不算：用户看到的「同步中」指直接事件同步
  ensureJob(syncDb, entity.id, "relation", Date.now(), Date.now());
  assert.equal(claimJob(syncDb, Date.now(), 60_000, "worker_relation")?.type, "relation");
  assert.equal(isDirectSyncActive(syncDb, entity.id), false);
  assert.deepEqual([...listActiveDirectSyncEntityIds(syncDb)], []);
  // 「立即同步」把例行任务提前到现在；调度器正忙或额度用尽时任务停在待领取，仍显示同步中而不是回到旧状态
  assert.equal(pullPendingJobForward(syncDb, entity.id, "direct", Date.now(), Date.now()), 1);
  assert.equal(listWatches(syncDb, "user_syncing")[0].sync_status?.syncing, true, "到期待领取也算同步中");
  assert.equal(listWatches(syncDb, "nobody").length, 0);
  syncDb.close();
});
await test("调度：有区间查询失败的 partial 按失败退避重试，成功后按正常周期", async () => {
  const planDb = await openIntelligenceDatabase(":memory:");
  const planEntity = ensureEntity(planDb, { kg_entity_id: "kg_plan", canonical_name: "排程公司" }, now);
  ensureJob(planDb, planEntity.id, "direct", now - 1000, now);
  const first = claimJob(planDb, now, 60_000, "worker_plan");
  assert.ok(first);
  scheduleAfterSyncResult(planDb, first!, { status: "done", error: "KG 请求超过 25000ms 未返回" }, config, now);
  let row = planDb.get<{ status: string; attempts: number; run_after: number; last_error: string | null }>(
    "SELECT status, attempts, run_after, last_error FROM sync_jobs WHERE id = ?", first!.id,
  );
  assert.equal(row?.status, "pending", "有区间失败时不按 6 小时周期，而是退避重试");
  assert.equal(row?.attempts, 1);
  assert.equal(row?.run_after, now + config.scheduler.backoff_base_ms);
  assert.ok(row?.last_error?.includes("25000ms"), "原始错误写入任务记录供排查");
  const retryAt = now + config.scheduler.backoff_base_ms + 1;
  const second = claimJob(planDb, retryAt, 60_000, "worker_plan");
  assert.ok(second, "退避到期后可再次领取");
  scheduleAfterSyncResult(planDb, second!, { status: "done" }, config, retryAt);
  row = planDb.get("SELECT status FROM sync_jobs WHERE id = ?", second!.id);
  assert.equal(row?.status, "done");
  const next = planDb.get<{ run_after: number }>("SELECT run_after FROM sync_jobs WHERE entity_id = ? AND status = 'pending'", planEntity.id);
  assert.equal(next?.run_after, retryAt + config.sync.direct_interval_hours * 3_600_000, "成功后按正常周期排队");
  planDb.close();
});

await test("调度：查询额度用完的结果按同步服务给出的时间尽快重试", async () => {
  const planDb = await openIntelligenceDatabase(":memory:");
  const planEntity = ensureEntity(planDb, { kg_entity_id: "kg_plan2", canonical_name: "排程公司二" }, now);
  ensureJob(planDb, planEntity.id, "direct", now - 1000, now);
  const job = claimJob(planDb, now, 60_000, "worker_plan2");
  assert.ok(job);
  scheduleAfterSyncResult(planDb, job!, { status: "done", nextRunAt: now + 300_000 }, config, now);
  const row = planDb.get<{ status: string; run_after: number; attempts: number }>(
    "SELECT status, run_after, attempts FROM sync_jobs WHERE id = ?", job!.id,
  );
  assert.equal(row?.status, "done", "额度用完不算失败，不计入退避次数");
  assert.equal(row?.attempts, 0);
  assert.equal(row?.run_after, now + 300_000, "任务记录与同步服务给出的下次运行时间一致");
  const next = planDb.get<{ run_after: number }>("SELECT run_after FROM sync_jobs WHERE entity_id = ? AND status = 'pending'", planEntity.id);
  assert.equal(next?.run_after, now + 300_000);
  assert.equal(claimJob(planDb, now + 299_999, 60_000, "worker_plan2b"), null, "重试时间未到不可领取");
  assert.ok(claimJob(planDb, now + 300_000, 60_000, "worker_plan2c"), "到点即可领取");
  planDb.close();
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
await test("按天对齐的窗口：首次同步每天一窗，连续无缝并覆盖到当天", async () => {
  const winEntity = ensureEntity(db, { kg_entity_id: "kg_windows", canonical_name: "窗口公司" }, now);
  const gateway = new FakeGateway();
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now }, winEntity, { initial: true });
  assert.equal(outcome.status, "empty");
  const ranges = gateway.calls.map((c) => String((c.args as { time_range?: string }).time_range));
  assert.equal(ranges.length, 31, "30 天回查加当天共 31 个窗口");
  assert.equal(ranges[0], "2026-11-24:2026-11-24");
  assert.equal(ranges[ranges.length - 1], "2026-12-24:2026-12-24");
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i].split(":");
    assert.equal(start, end, `单日窗口两端应为同一天：${ranges[i]}`);
    if (i > 0) {
      const prev = Date.parse(`${ranges[i - 1].split(":")[0]}T00:00:00Z`);
      const cur = Date.parse(`${start}T00:00:00Z`);
      assert.equal(cur - prev, 86_400_000, "窗口应按天连续且不重叠");
    }
  }
  assert.ok(gateway.calls.every((c) => c.tool === "timeline"));
});

await test("跨过自然周后的例行同步回查 14 天，平时回看 3 天", async () => {
  const weekEntity = ensureEntity(db, { kg_entity_id: "kg_week", canonical_name: "周查公司" }, now);
  const rangesOf = (g: FakeGateway) => g.calls.map((c) => String((c.args as { time_range?: string }).time_range));
  const initial = new FakeGateway();
  await syncDirectEntity({ db, gateway: initial, config, now: () => now }, weekEntity, { initial: true });
  const sameWeek = new FakeGateway();
  await syncDirectEntity({ db, gateway: sameWeek, config, now: () => now + 2 * 86_400_000 }, weekEntity);
  const nextWeek = new FakeGateway();
  await syncDirectEntity({ db, gateway: nextWeek, config, now: () => now + 9 * 86_400_000 }, weekEntity);
  const routine = rangesOf(sameWeek);
  const weekly = rangesOf(nextWeek);
  assert.equal(routine.length, 4, "例行回看 3 天加当天");
  assert.equal(routine[0].split(":")[0], "2026-12-23");
  assert.equal(weekly.length, 15, "跨周后回查 14 天加当天");
  assert.equal(weekly[0].split(":")[0], "2026-12-19");
  assert.equal(weekly[weekly.length - 1].split(":")[1], "2027-01-02");
});

await test("参与方归属：KG ID 命中即归属，名称只认完全一致且唯一，不做前缀匹配", async () => {
  const a = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "甲公司", aliases: ["JA"] }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "甲公司云" }, now);
  assert.equal(resolveParticipant(db, { mention: "甲公司控股", entity_id: "kg_a" })?.id, a.id, "ID 命中本地实体即归属，不依赖名称写法");
  assert.equal(resolveParticipant(db, { mention: "甲公司控股", entity_id: "kg_a_other_node" }), null, "ID 对不上且名称不一致时不归属");
  const gateway = new FakeGateway();
  gateway.queue.push(success([
    // 线上实测：参与方写"腾讯控股"、ID 与档案一致，但档案别名里没有"腾讯控股"
    ku("ku_id_hit", "甲公司控股发布分红", [{ mention: "甲公司控股", entity_id: "kg_a" }], { eventType: "dividend" }),
    // 同一家公司在 KG 有另一个节点：ID 不同，别名完全一致
    ku("ku_name_hit", "JA 与甲公司签约", [{ mention: "JA", entity_id: "kg_a_other_node" }], { eventType: "strategic_cooperation" }),
    ku("ku_prefix_miss", "甲公司云发布产品", [{ mention: "甲公司云", entity_id: "kg_b" }], { eventType: "product_launch" }),
    ku("ku_no_match", "无关公司受到处罚", [{ mention: "无关公司", entity_id: "kg_none" }], { eventType: "sanction" }),
  ]));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now + 30_000 }, a, { initial: true });
  assert.equal(outcome.status, "ready");
  const linked = db.all<{ ku_id: string }>(
    "SELECT e.ku_id FROM events e JOIN event_entities ee ON ee.ku_id = e.ku_id WHERE ee.entity_id = ?", a.id,
  ).map((r) => r.ku_id);
  assert.ok(linked.includes("ku_id_hit"), "ID 一致但名称写法不同应归属");
  assert.ok(linked.includes("ku_name_hit"), "别名完全一致且唯一应归属");
  assert.ok(!linked.includes("ku_prefix_miss"), "名称只是前缀相同不得归属");
  assert.ok(!linked.includes("ku_no_match"));
  assert.equal(outcome.newItems, 2, "情报与档案的归属结论一致");
  assert.equal(countEventsForEntity(db, b.id), 1, "前缀相同的事件归给名称完全一致的那家");
  // 线上实测：部分事件参与方写"京东"却挂着京东云节点的 ID，而京东云的别名里也有"京东"。
  // 文本里写的名称能唯一对上档案名时以名称为准，ID 只在名称对不上或有歧义时使用
  const jd = ensureEntity(db, { kg_entity_id: "kg_jd", canonical_name: "京东", aliases: ["JD"] }, now);
  const jdc = ensureEntity(db, { kg_entity_id: "kg_jdc", canonical_name: "京东云", aliases: ["京东"] }, now);
  assert.equal(resolveParticipant(db, { mention: "京东", entity_id: "kg_jdc" })?.id, jd.id, "档案名完全一致优先于 ID");
  assert.equal(resolveParticipant(db, { mention: "京东云", entity_id: "kg_jd" })?.id, jdc.id);
  assert.equal(resolveParticipant(db, { mention: "JD", entity_id: "kg_jdc" })?.id, jd.id, "唯一别名优先于 ID");
  assert.equal(resolveParticipant(db, { mention: "京东", entity_id: "kg_unknown_node" })?.id, jd.id, "ID 对不上时仍按唯一档案名");
  assert.equal(resolveParticipant(db, { mention: "京东集团", entity_id: "kg_jdc" })?.id, jdc.id, "名称对不上时按 ID");
  // 库里只有子公司时，提到母公司的参与方不能因为前缀相同被归到子公司
  ensureEntity(db, { kg_entity_id: "kg_sub", canonical_name: "己公司云科技" }, now);
  assert.equal(resolveParticipant(db, { mention: "己公司", entity_id: "kg_parent_unknown" }), null, "名称只匹配到前缀时不归属");
  assert.equal(resolveParticipant(db, { mention: "己公司云科技" })?.kg_entity_id, "kg_sub", "完全一致才归属");
});

await test("同名实体不唯一时档案与情报流都不自动归属，避免派给错误的公司", async () => {
  const c1 = ensureEntity(db, { kg_entity_id: "kg_c1", canonical_name: "丙公司", aliases: ["丙"] }, now);
  ensureEntity(db, { kg_entity_id: "kg_c2", canonical_name: "丙集团", aliases: ["丙"] }, now);
  const c2 = db.get<{ id: string }>("SELECT id FROM entities WHERE kg_entity_id = 'kg_c2'")!;
  assert.equal(resolveParticipant(db, { mention: "丙" }), null, "两个实体共用别名时无法判断");
  assert.equal(participantMatchesEntity(db, { mention: "丙" }, c1), false);
  assert.equal(participantMatchesEntity(db, { mention: "丙", entity_id: "kg_c1" }, c1), true, "KG ID 能定夺时按 ID 归属");
  assert.equal(participantMatchesEntity(db, { mention: "丙", entity_id: "kg_c1" }, { id: c2.id } as EntityRecord), false);
  const gateway = new FakeGateway();
  gateway.queue.push(success([ku("ku_c_amb", "丙公告分红", [{ mention: "丙" }], { eventType: "dividend" })]));
  const outcome = await syncDirectEntity({ db, gateway, config, now: () => now + 40_000 }, c1, { initial: true });
  assert.equal(countEventsForEntity(db, c1.id), 0, "名称有歧义的事件不挂到任何一家");
  assert.equal(outcome.newItems, 0);
});

await test("实体晚于事件入库：建档后已有事件回链，首次同步按档案补齐情报", async () => {
  const d = ensureEntity(db, { kg_entity_id: "kg_d", canonical_name: "丁公司" }, now);
  const first = new FakeGateway();
  // 丁公司的同步带来了提到戊公司的事件，此时戊公司尚未建档；参与方写法是"戊公司控股"，只能靠 KG ID 回链
  first.queue.push(success([
    ku("ku_e_late", "戊公司公告分红", [{ mention: "戊公司控股", entity_id: "kg_e" }, { mention: "丁公司", entity_id: "kg_d" }], { eventType: "dividend" }),
    ku("ku_e_noise", "戊公司股价波动", [{ mention: "戊公司控股", entity_id: "kg_e" }], { eventType: "stock_price_change" }),
  ]));
  await syncDirectEntity({ db, gateway: first, config, now: () => now + 50_000 }, d, { initial: true });
  const e = ensureEntity(db, { kg_entity_id: "kg_e", canonical_name: "戊公司" }, now);
  assert.equal(countEventsForEntity(db, e.id), 2, "建档后已缓存事件应立即回链，不必等 KG 再次返回");
  const second = new FakeGateway(); // KG 这次没有返回任何事件
  const outcome = await syncDirectEntity({ db, gateway: second, config, now: () => now + 60_000 }, e, { initial: true });
  assert.equal(outcome.newItems, 1, "首次同步按档案补齐情报，行情类仍被类型过滤拦下");
  const item = db.get<{ target_entity_id: string }>(
    "SELECT target_entity_id FROM intelligence_items WHERE event_id = 'ku_e_late' AND target_entity_id = ?", e.id,
  );
  assert.ok(item, "补齐的情报应挂在戊公司名下");
  assert.equal(
    db.all<{ target_entity_id: string }>("SELECT target_entity_id FROM intelligence_items WHERE event_id = 'ku_e_noise'").length, 0,
    "行情类事件不进任何公司的情报流",
  );
});

await test("名称归一化：大小写、空白与间隔号写法不同仍视为同一名称", () => {
  const f = ensureEntity(db, { kg_entity_id: "kg_f", canonical_name: "迈克尔·巴里" }, now);
  const aliases = getEntityAliases(db, f.id);
  assert.equal(participantMatchesEntity(db, { mention: "迈克尔•巴里" }, f), true);
  assert.equal(participantMatchesEntity(db, { mention: "迈克尔 巴里" }, f), true);
  assert.equal(participantMatchesEntity(db, { mention: "迈克尔·巴里二世" }, f), false);
  assert.equal(resolveParticipant(db, { mention: "迈克尔•巴里" })?.id, f.id);
});
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
db.close();