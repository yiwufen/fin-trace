// 情报模块核心确定性测试 — 不连接线上 KG/LLM
// 运行: npx tsx tests/unit/intelligence-core.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  ensureEntity, getEntity, listWatches, upsertEvent, upsertEventParticipant,
  upsertIntelligenceItem, setBaselineForPendingWatches, upsertSyncState, getSyncState,
  listEventsForEntity,
} from "../../src/intelligence/db/repositories.js";
import { addWatch, listWatchlist, removeWatch } from "../../src/intelligence/services/watchlist.js";
import { getFeed, getUnreadCount, markRead, setSaved, getSaved, getEvidence } from "../../src/intelligence/services/feed.js";
import { DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";
import { clearEntitySearchCache, searchEntities } from "../../src/intelligence/kg/entity-resolver.js";
import type { KgGatewayLike, KgCallOutcome } from "../../src/intelligence/kg/gateway.js";
import type { McpToolName, ToolResult } from "../../src/agent/state.js";
import type { ToolInput } from "../../src/agent/tools.js";

/** 只回答 lookup 的假网关；按线上实测形状返回 entities[]，目标公司可被关联实体挤到后面 */
class LookupGateway implements KgGatewayLike {
  calls = 0;
  constructor(private readonly entities: unknown[], private readonly fail = false) {}
  async call(tool: McpToolName, args: ToolInput, _timeout: number): Promise<KgCallOutcome> {
    this.calls += 1;
    const result: ToolResult = this.fail
      ? { tool_name: tool, args: args as unknown as Record<string, unknown>, success: false, data: null, error: "timeout", total_count: 0 }
      : { tool_name: tool, args: args as unknown as Record<string, unknown>, success: true, data: { entities: this.entities }, total_count: this.entities.length };
    return { result, attempts: result.success ? 1 : 3, durationMs: 1, timedOut: false };
  }
  async close(): Promise<void> {}
}

function company(entityId: string, name: string, aliases: string[] = []): Record<string, unknown> {
  return { entity_id: entityId, canonical_name: name, entity_type: "Company", aliases };
}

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

const db = await openIntelligenceDatabase(":memory:");
const now = Date.UTC(2026, 11, 24, 8, 0, 0);
const iso = new Date(now).toISOString();

await test("迁移版本与表结构", () => {
  const row = db.get<{ user_version: number }>("PRAGMA user_version");
  assert.equal(row?.user_version, 4);
  const eventCols = db.all<{ name: string }>("PRAGMA table_info(events)").map((c) => c.name);
  for (const col of ["source_doc_id", "evidence_texts", "time_resolution", "time_grain", "confidence"]) {
    assert.ok(eventCols.includes(col), `events 应含列 ${col}`);
  }
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  for (const table of ["entities", "entity_aliases", "watchlists", "sync_jobs", "sync_states", "events", "event_entities", "intelligence_items", "relations", "relation_evidence", "intelligence_paths", "user_item_states"]) {
    assert.ok(tables.includes(table), `缺少表 ${table}`);
  }
  const cols = db.all<{ name: string }>("PRAGMA table_info(relations)").map((c) => c.name);
  assert.ok(cols.includes("last_sync_at"), "relations 应含 last_sync_at");
});

await test("同名但 KG ID 不同的实体不合并", () => {
  const a = ensureEntity(db, { kg_entity_id: "kg_1", canonical_name: "同名公司", entity_type: "company" }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_2", canonical_name: "同名公司", entity_type: "company" }, now);
  assert.notEqual(a.id, b.id);
  const again = ensureEntity(db, { kg_entity_id: "kg_1", canonical_name: "同名公司", aliases: ["别名A"] }, now);
  assert.equal(again.id, a.id);
  assert.equal(getEntity(db, a.id)?.kg_entity_id, "kg_1");
});

await test("未核验实体不能订阅", () => {
  const unresolved = ensureEntity(db, { kg_entity_id: null, canonical_name: "未知公司", resolution_status: "unresolved" }, now);
  const result = addWatch(db, "user_a", unresolved.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  assert.equal(result.ok, false);
  assert.equal(result.code, "not_subscribable");
});

const entity = ensureEntity(db, { kg_entity_id: "kg_cat", canonical_name: "测试猫业", aliases: ["猫业"] }, now);

await test("关注上限、重复关注与任务登记", () => {
  const config = { ...DEFAULT_INTELLIGENCE_CONFIG, limits: { ...DEFAULT_INTELLIGENCE_CONFIG.limits, watchlist_per_user: 1 } };
  const first = addWatch(db, "user_a", entity.id, config, now);
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  const duplicate = addWatch(db, "user_a", entity.id, config, now + 1000);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.equal(listWatches(db, "user_a").length, 1);
  const jobs = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM sync_jobs WHERE entity_id = ? AND status IN ('pending','running')", entity.id);
  assert.equal(jobs[0].n, 1, "重复关注只应保留一个活动任务");

  const other = ensureEntity(db, { kg_entity_id: "kg_other", canonical_name: "另一家公司" }, now);
  const second = addWatch(db, "user_a", other.id, config, now + 2000);
  assert.equal(second.ok, false);
  assert.equal(second.code, "limit_reached");
});

await test("跨账号关注与偏好隔离", () => {
  const listA = listWatchlist(db, "user_a", 10);
  const listB = listWatchlist(db, "user_b", 10);
  assert.equal(listA.count, 1);
  assert.equal(listB.count, 0);
  assert.equal(listB.items.length, 0);
  const removed = removeWatch(db, "user_b", entity.id);
  assert.equal(removed, false, "B 不能取消 A 的关注");
  assert.equal(listWatches(db, "user_a").length, 1);
});

await test("已有缓存时关注建立个人基线", () => {
  upsertSyncState(db, { entity_id: entity.id, status: "ready", last_success_at: now }, now);
  const before = Date.now();
  addWatch(db, "user_c", entity.id, DEFAULT_INTELLIGENCE_CONFIG, before);
  const watch = listWatches(db, "user_c").find((w) => w.entity_id === entity.id);
  assert.ok(watch?.baseline_at, "缓存已就绪时应写入基线");
});

await test("初始化完成后补齐待定基线", () => {
  const pendingEntity = ensureEntity(db, { kg_entity_id: "kg_pending", canonical_name: "待初始化公司" }, now);
  const config = { ...DEFAULT_INTELLIGENCE_CONFIG, limits: { ...DEFAULT_INTELLIGENCE_CONFIG.limits, watchlist_per_user: 10 } };
  addWatch(db, "user_d", pendingEntity.id, config, now);
  const before = listWatches(db, "user_d").find((w) => w.entity_id === pendingEntity.id);
  assert.equal(before?.baseline_at, null);
  const changed = setBaselineForPendingWatches(db, pendingEntity.id, new Date(now + 1000).toISOString(), new Date(now + 5000).toISOString());
  assert.equal(changed, 1);
  const after = listWatches(db, "user_d").find((w) => w.entity_id === pendingEntity.id);
  assert.ok(after?.baseline_at);
});

await test("同一事件涉及两家关注公司：读过一条后另一条也计为已读，收藏不受影响", async () => {
  const shareDb = await openIntelligenceDatabase(":memory:");
  const a = ensureEntity(shareDb, { kg_entity_id: "kg_share_a", canonical_name: "共享甲公司" }, now);
  const b = ensureEntity(shareDb, { kg_entity_id: "kg_share_b", canonical_name: "共享乙公司" }, now);
  addWatch(shareDb, "user_share", a.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  addWatch(shareDb, "user_share", b.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  upsertEvent(shareDb, {
    ku_id: "ku_share_1", event_type: "strategic_cooperation", summary: "甲公司与乙公司签署合作协议",
    description: "甲公司与乙公司签署合作协议", event_time: "2026-12-20", published_at: "2026-12-21",
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now + 1000);
  const base = {
    event_id: "ku_share_1", kind: "direct" as const, title: "甲公司与乙公司签署合作协议", summary: "甲公司与乙公司签署合作协议",
    impact_status: "unknown" as const,
  };
  const itemA = upsertIntelligenceItem(shareDb, { ...base, target_entity_id: a.id, relevance_reason: "事件参与方包含「共享甲公司」" }, now + 2000);
  const itemB = upsertIntelligenceItem(shareDb, { ...base, target_entity_id: b.id, relevance_reason: "事件参与方包含「共享乙公司」" }, now + 3000);
  const feed = getFeed(shareDb, "user_share", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in feed);
  assert.equal(feed.response.items.length, 2, "两家公司各一条情报（卡片合并是待办）");
  assert.equal(getUnreadCount(shareDb, "user_share"), 2);
  assert.equal(setSaved(shareDb, "user_share", itemB.id, true, now + 4000), true);
  assert.equal(markRead(shareDb, "user_share", itemA.id, now + 5000), true);
  assert.equal(getUnreadCount(shareDb, "user_share"), 0, "读过一条后另一条不再计为未读");
  const stateB = shareDb.get<{ read_at: number | null; saved_at: number | null }>(
    "SELECT read_at, saved_at FROM user_item_states WHERE user_id = ? AND item_id = ?", "user_share", itemB.id,
  );
  assert.equal(stateB?.read_at, now + 5000, "兄弟条目写入同一已读时间");
  assert.equal(stateB?.saved_at, now + 4000, "同步已读不改动收藏状态");
  const saved = getSaved(shareDb, "user_share", null, 20);
  assert.ok(!("error" in saved));
  assert.equal(saved.items.length, 1, "收藏不被同步到兄弟条目");
  shareDb.close();
});

await test("情报未读、已读、收藏与证据授权", () => {
  upsertEvent(db, {
    ku_id: "ku_test_1", event_type: "sanction", summary: "测试公司受到处罚",
    description: "监管机构对测试公司作出处罚", event_time: "2026-12-20", published_at: "2026-12-21",
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_test_1", { mention: "测试猫业", entity_id: entity.id, role: "subject", resolved: true });
  const item = upsertIntelligenceItem(db, {
    target_entity_id: entity.id, event_id: "ku_test_1", kind: "direct",
    title: "测试公司受到处罚", summary: "监管机构对测试公司作出处罚",
    relevance_reason: "事件参与方包含「测试猫业」", impact_status: "unknown",
  }, now + 1000);

  const feed = getFeed(db, "user_a", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in feed);
  assert.equal(feed.response.items.length, 1);
  assert.equal(feed.response.items[0].event.ku_id, "ku_test_1");
  assert.equal(getUnreadCount(db, "user_a"), 1, "基线早于情报创建时间应计为未读");

  const otherUserFeed = getFeed(db, "user_e", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in otherUserFeed);
  assert.equal(otherUserFeed.response.items.length, 0, "未关注用户看不到个性化情报");

  const evidence = getEvidence(db, "user_a", item.id, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in evidence);
  assert.ok(evidence.evidence.limitations.some((l) => l.includes("原文链接")), "缺少来源链接应明确提示");
  assert.equal(getEvidence(db, "user_e", item.id, DEFAULT_INTELLIGENCE_CONFIG).status, 404);

  assert.equal(markRead(db, "user_a", item.id, now + 2000), true);
  assert.equal(getUnreadCount(db, "user_a"), 0);

  assert.equal(setSaved(db, "user_a", item.id, true, now + 3000), true);
  const saved = getSaved(db, "user_a", null, 20);
  assert.ok(!("error" in saved));
  assert.equal(saved.items.length, 1);
  assert.equal(setSaved(db, "user_a", item.id, false, now + 4000), true);
  const savedAfter = getSaved(db, "user_a", null, 20);
  assert.ok(!("error" in savedAfter));
  assert.equal(savedAfter.items.length, 0);
});

await test("情报流翻页期间新增情报：不重复、不遗漏（同一毫秒批量写入，仅靠 id 区分）", () => {
  const pageEntity = ensureEntity(db, { kg_entity_id: "kg_page", canonical_name: "分页测试公司" }, now);
  addWatch(db, "user_page", pageEntity.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  const insertItem = (kuId: string, createdAt: number): string => {
    upsertEvent(db, {
      ku_id: kuId, event_type: "investment", summary: `分页事件 ${kuId}`,
      description: `分页事件 ${kuId}`, event_time: "2026-12-01", published_at: "2026-12-02",
      cluster_id: null, source_name: null, source_url: null, payload: null,
    }, now);
    upsertEventParticipant(db, kuId, { mention: "分页测试公司", entity_id: pageEntity.id, role: "subject", resolved: true });
    return upsertIntelligenceItem(db, {
      target_entity_id: pageEntity.id, event_id: kuId, kind: "direct",
      title: `分页事件 ${kuId}`, summary: `分页事件 ${kuId}`,
      relevance_reason: "事件参与方包含「分页测试公司」", impact_status: "unknown",
    }, createdAt).id;
  };
  // 一次同步批量写入 5 条，created_at 完全相同：排序与游标只能靠 id 作为第二键
  const batchAt = now + 10_000;
  const originalIds = [0, 1, 2, 3, 4].map((i) => insertItem(`ku_page_${i}`, batchAt));
  const query = (cursor: string | null) => {
    const result = getFeed(db, "user_page", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor, limit: 2 });
    assert.ok("response" in result);
    return result.response;
  };

  const page1 = query(null);
  assert.equal(page1.items.length, 2);
  assert.ok(page1.items.every((item) => item.created_at === batchAt));
  assert.ok(page1.next_cursor, "还有剩余条目时应返回游标");

  // 用户停在第一页时，调度器又同步到一条更新的情报
  const lateId = insertItem("ku_page_late", batchAt + 60_000);

  const page2 = query(page1.next_cursor);
  assert.ok(page2.next_cursor);
  const page3 = query(page2.next_cursor);
  assert.equal(page3.next_cursor, null, "最后一页不应再有游标");

  const seen = [...page1.items, ...page2.items, ...page3.items].map((item) => item.id);
  assert.equal(seen.length, 5, "翻页期间新增的情报不应混入后续页");
  assert.equal(new Set(seen).size, seen.length, "跨页不应出现重复");
  assert.deepEqual([...seen].sort(), [...originalIds].sort(), "三页合起来应恰好是最初的 5 条");
  assert.ok(!seen.includes(lateId));

  // 新情报在刷新后的第一页顶部出现
  const refreshed = query(null);
  assert.equal(refreshed.items[0].id, lateId);
  assert.equal(refreshed.items[0].created_at, batchAt + 60_000);
  assert.equal(refreshed.items.length, 2);

  // 非法游标明确报错，不静默回到第一页
  const invalid = getFeed(db, "user_page", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: "not-a-cursor", limit: 2 });
  assert.ok("error" in invalid);
});

await test("旧事件延迟入库：发生时间与发现时间分开返回，补录更正不改写首次发现时间", () => {
  const lateEntity = ensureEntity(db, { kg_entity_id: "kg_late", canonical_name: "延迟入库公司" }, now);
  assert.equal(addWatch(db, "user_late", lateEntity.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, true);
  // 事件发生在 9 月，上游 100 天后才补录；此时用户已经在关注这家公司
  const discoveredAt = now + 100 * 86_400_000;
  const lateEvent = (summary: string) => ({
    ku_id: "ku_late_1", event_type: "sanction", summary,
    description: "处罚发生在三个月前，上游今天才补录", event_time: "2026-09-15", published_at: "2026-09-16",
    cluster_id: null, source_name: null, source_url: null, payload: null,
  });
  upsertEvent(db, lateEvent("延迟入库公司受到处罚"), discoveredAt);
  upsertEventParticipant(db, "ku_late_1", { mention: "延迟入库公司", entity_id: lateEntity.id, role: "subject", resolved: true });
  upsertIntelligenceItem(db, {
    target_entity_id: lateEntity.id, event_id: "ku_late_1", kind: "direct",
    title: "延迟入库公司受到处罚", summary: "处罚发生在三个月前，上游今天才补录",
    relevance_reason: "事件参与方包含「延迟入库公司」", impact_status: "unknown",
  }, discoveredAt);

  const query = () => getFeed(db, "user_late", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  const first = query();
  assert.ok("response" in first);
  const item = first.response.items.find((i) => i.event_id === "ku_late_1");
  assert.ok(item, "补录的历史事件应进入情报流");
  assert.equal(item.event.event_time, "2026-09-15", "发生时间保持为事件真实时间，不被改写成入库当天");
  assert.equal(item.event.first_seen_at, discoveredAt, "发现时间为入库时间");
  assert.equal(item.created_at, discoveredAt, "进入情报的时间单独返回，页面据此分开显示");
  assert.equal(getUnreadCount(db, "user_late"), 1, "刚入库的补录对关注者是一条新情报");

  // 上游更正内容后再次下发：内容更新，首次发现时间与情报条数不变
  upsertEvent(db, lateEvent("延迟入库公司受到处罚（更正）"), discoveredAt + 60_000);
  const again = query();
  assert.ok("response" in again);
  const corrected = again.response.items.find((i) => i.event_id === "ku_late_1");
  assert.equal(corrected?.event.first_seen_at, discoveredAt, "补录更正不得改写首次发现时间");
  assert.equal(corrected?.event.summary, "延迟入库公司受到处罚（更正）");
  assert.equal(corrected?.id, item.id, "同一条情报原地更新，不产生第二条");
  assert.equal(again.response.items.filter((i) => i.event_id === "ku_late_1").length, 1);
});

await test("实体事件与关系读取（按事件时间倒序，不受 ku_id 顺序影响）", () => {
  // ku_aaa 的字典序在 ku_test_1 之前，但事件时间更早：列表必须按事件时间排序
  upsertEvent(db, {
    ku_id: "ku_aaa_older", event_type: "investment", summary: "更早的投资事件",
    description: "更早的投资事件", event_time: "2026-12-01", published_at: "2026-12-02",
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_aaa_older", { mention: "测试猫业", entity_id: entity.id, role: "subject", resolved: true });
  const events = listEventsForEntity(db, entity.id, 10);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.ku_id), ["ku_test_1", "ku_aaa_older"], "应为事件时间倒序");
  assert.equal(events[0].participants[0].mention, "测试猫业");
});

await test("删除最后一位关注者后取消待执行任务", () => {
  const solo = ensureEntity(db, { kg_entity_id: "kg_solo", canonical_name: "独关注公司" }, now);
  const config = { ...DEFAULT_INTELLIGENCE_CONFIG, limits: { ...DEFAULT_INTELLIGENCE_CONFIG.limits, watchlist_per_user: 10 } };
  addWatch(db, "user_solo", solo.id, config, now);
  removeWatch(db, "user_solo", solo.id);
  const jobs = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM sync_jobs WHERE entity_id = ? AND status = 'pending'", solo.id);
  assert.equal(jobs[0].n, 0);
});

// ─── 实体搜索：精确匹配优先，歧义只看精确同名数 ───
const searchCtx = (gateway: KgGatewayLike | null) => ({
  db, gateway, kgTimeoutMs: 1000, maxCandidates: 8, minQueryLength: 2, cacheTtlMs: 60_000,
});

await test("搜索：目标公司被关联实体挤到后面时仍排首位且不提示歧义", async () => {
  clearEntitySearchCache();
  const gateway = new LookupGateway([
    company("ent_sub", "宁德时代新能源科技股份有限公司", []), // 子公司，名称相近但非别名
    company("ent_person", "曾毓群", []),
    company("ent_catl", "宁德时代", ["CATL"]),
    company("ent_idx", "创业板指", []),
  ]);
  const result = await searchEntities(searchCtx(gateway), "宁德时代", now);
  assert.equal(result.source, "kg");
  assert.equal(result.candidates[0]?.name, "宁德时代", "精确匹配应排首位");
  assert.equal(result.ambiguous, false, "返回多个关联实体不是歧义");
  assert.equal(result.message, "");
  assert.ok(result.candidates.length >= 3, "非精确候选仍应保留");
});

await test("搜索：两个精确同名主体才标记歧义", async () => {
  clearEntitySearchCache();
  const gateway = new LookupGateway([
    company("ent_pk_a", "平安", []),
    company("ent_pk_b", "平安", ["中国平安"]),
  ]);
  const result = await searchEntities(searchCtx(gateway), "平安", now);
  assert.equal(result.ambiguous, true);
  assert.ok(result.message.includes("同名"));
  assert.equal(result.candidates[0]?.name, "平安");
});

await test("搜索：别名精确匹配也算精确，且不再访问图谱", async () => {
  clearEntitySearchCache();
  const first = await searchEntities(searchCtx(new LookupGateway([company("ent_alias", "甲公司", ["AA"])])), "AA", now);
  assert.equal(first.source, "kg");
  assert.equal(first.ambiguous, false);
  assert.equal(first.candidates[0]?.name, "甲公司");
  // 本地已有可订阅的精确匹配 → 清缓存后第二次即使网关失败也应命中本地
  clearEntitySearchCache();
  const failing = new LookupGateway([], true);
  const second = await searchEntities(searchCtx(failing), "AA", now + 1000);
  assert.equal(second.source, "local");
  assert.equal(second.degraded, false);
  assert.equal(failing.calls, 0, "本地命中时不应调用图谱");
  assert.equal(second.candidates[0]?.name, "甲公司");
});

await test("搜索：没有精确匹配时给出相近提示", async () => {
  clearEntitySearchCache();
  const result = await searchEntities(searchCtx(new LookupGateway([company("ent_catl", "宁德时代", ["CATL"])])), "宁德", now);
  assert.equal(result.ambiguous, false);
  assert.ok(result.message.includes("相近"), "无精确匹配应提示用户确认");
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
db.close();