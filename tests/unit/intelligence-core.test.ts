// 情报模块核心确定性测试 — 不连接线上 KG/LLM
// 运行: npx tsx tests/unit/intelligence-core.test.ts

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { openIntelligenceDatabase, type IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import type { EntityRecord } from "../../src/intelligence/types.js";
import {
  ensureEntity, getEntity, getEntityAliases, listWatches, upsertEvent, upsertEventParticipant,
  upsertIntelligenceItem, lowerWatchBaselinesToSyncStart, upsertSyncState, getSyncState,
  listEventsForEntity,
} from "../../src/intelligence/db/repositories.js";
import { addWatch, listWatchlist, pickDisplayName, removeWatch } from "../../src/intelligence/services/watchlist.js";
import { getFeed, getUnreadCount, markAllRead, markRead, setSaved, getSaved, getEvidence, reasonForUser } from "../../src/intelligence/services/feed.js";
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
  assert.equal(row?.user_version, 13);
  const eventCols = db.all<{ name: string }>("PRAGMA table_info(events)").map((c) => c.name);
  for (const col of ["source_doc_id", "evidence_texts", "time_resolution", "time_grain", "confidence", "sort_at"]) {
    assert.ok(eventCols.includes(col), `events 应含列 ${col}`);
  }
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  for (const table of ["entities", "entity_aliases", "watchlists", "sync_jobs", "sync_states", "sync_cursors", "events", "event_entities", "intelligence_items", "relations", "relation_evidence", "intelligence_paths", "user_item_states", "user_relation_watches", "user_notification_settings", "notification_deliveries", "digest_cursors"]) {
    assert.ok(tables.includes(table), `缺少表 ${table}`);
  }
  const cols = db.all<{ name: string }>("PRAGMA table_info(relations)").map((c) => c.name);
  assert.ok(cols.includes("last_sync_at"), "relations 应含 last_sync_at");
  const watchCols = db.all<{ name: string }>("PRAGMA table_info(watchlists)").map((c) => c.name);
  for (const col of ["baseline_ms", "display_name"]) {
    assert.ok(watchCols.includes(col), `watchlists 应含列 ${col}`);
  }
  const itemCols = db.all<{ name: string }>("PRAGMA table_info(intelligence_items)").map((c) => c.name);
  assert.ok(itemCols.includes("signal_level"), "intelligence_items 应含 signal_level");
  const stateCols = db.all<{ name: string }>("PRAGMA table_info(user_item_states)").map((c) => c.name);
  for (const col of ["dismissed_at", "dismiss_reason", "manual_unread"]) {
    assert.ok(stateCols.includes(col), `user_item_states 应含列 ${col}`);
  }
});

await test("config.example.json 的 intelligence 节与代码默认值逐键一致：照示例配置得到的就是实测过的参数", () => {
  const example = JSON.parse(readFileSync(new URL("../../config.example.json", import.meta.url), "utf8")) as { intelligence: unknown };
  assert.deepStrictEqual(example.intelligence, JSON.parse(JSON.stringify(DEFAULT_INTELLIGENCE_CONFIG)));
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

await test("同步完成后个人基线不晚于同步开始时间：等待期间的情报计为未读，之后的同步不抬高基线", () => {
  const pendingEntity = ensureEntity(db, { kg_entity_id: "kg_pending", canonical_name: "待初始化公司" }, now);
  const config = { ...DEFAULT_INTELLIGENCE_CONFIG, limits: { ...DEFAULT_INTELLIGENCE_CONFIG.limits, watchlist_per_user: 10 } };
  addWatch(db, "user_d", pendingEntity.id, config, now);
  const before = listWatches(db, "user_d").find((w) => w.entity_id === pendingEntity.id);
  assert.equal(before?.baseline_at, null, "公司还没有档案时不建基线");
  // 同步开始（now+1000）之后、结束之前才点关注的人，同样在等这批结果
  addWatch(db, "user_d2", pendingEntity.id, config, now + 2000);
  const changed = lowerWatchBaselinesToSyncStart(db, pendingEntity.id, now + 1000);
  assert.equal(changed, 2, "两位关注者的基线都落到同步开始时间");
  const after = listWatches(db, "user_d").find((w) => w.entity_id === pendingEntity.id);
  assert.equal(after?.baseline_at, new Date(now + 1000).toISOString());

  // 同步在开始时间同一毫秒写入一条情报：对两人都是未读（按毫秒比较，不能因为截断到秒而丢掉）
  upsertEvent(db, {
    ku_id: "ku_pending_1", event_type: "sanction", summary: "待初始化公司受到处罚",
    description: "待初始化公司受到处罚", event_time: "2026-12-20", published_at: null,
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now + 1000);
  upsertIntelligenceItem(db, {
    target_entity_id: pendingEntity.id, event_id: "ku_pending_1", kind: "direct",
    title: "待初始化公司受到处罚", summary: "待初始化公司受到处罚",
    relevance_reason: "事件参与方包含「待初始化公司」", impact_status: "unknown",
  }, now + 1000);
  assert.equal(getUnreadCount(db, "user_d"), 1);
  assert.equal(getUnreadCount(db, "user_d2"), 1, "同步进行期间才关注的人也把这批结果视为未读");

  const later = lowerWatchBaselinesToSyncStart(db, pendingEntity.id, now + 100_000);
  assert.equal(later, 0, "基线已不晚于同步开始时间时不改动");
  assert.equal(listWatches(db, "user_d").find((w) => w.entity_id === pendingEntity.id)?.baseline_at, new Date(now + 1000).toISOString());
});

await test("已建档案的公司：后来关注的人不把历史情报当未读", () => {
  const cached = ensureEntity(db, { kg_entity_id: "kg_cached", canonical_name: "已缓存公司" }, now);
  upsertEvent(db, {
    ku_id: "ku_cached_1", event_type: "dividend", summary: "已缓存公司公告分红",
    description: "已缓存公司公告分红", event_time: "2026-12-18", published_at: null,
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertIntelligenceItem(db, {
    target_entity_id: cached.id, event_id: "ku_cached_1", kind: "direct",
    title: "已缓存公司公告分红", summary: "已缓存公司公告分红",
    relevance_reason: "事件参与方包含「已缓存公司」", impact_status: "unknown",
  }, now);
  upsertSyncState(db, { entity_id: cached.id, status: "partial", last_success_at: now, limits: [] }, now);
  const config = { ...DEFAULT_INTELLIGENCE_CONFIG, limits: { ...DEFAULT_INTELLIGENCE_CONFIG.limits, watchlist_per_user: 10 } };
  assert.equal(addWatch(db, "user_cached", cached.id, config, now + 60_000).ok, true);
  assert.equal(getUnreadCount(db, "user_cached"), 0, "覆盖不完整但已有档案：历史情报不计未读");
});

await test("关注时按搜索词记录显示名：命中别名且档案名冗长时用别名，其余保留档案名；关注列表、情报流、收藏与证据页一致", async () => {
  const nameDb = await openIntelligenceDatabase(":memory:");
  const tesla = ensureEntity(nameDb, {
    kg_entity_id: "kg_tesla", canonical_name: "特斯拉汽车销售服务（雄安）有限公司", entity_type: "Company",
    aliases: ["特斯拉", "Tesla", "美国特斯拉公司"],
  }, now);
  const moutai = ensureEntity(nameDb, {
    kg_entity_id: "kg_moutai", canonical_name: "贵州茅台", entity_type: "Company", aliases: ["茅台", "贵州茅台酒股份有限公司"],
  }, now);
  const sanfeng = ensureEntity(nameDb, {
    kg_entity_id: "kg_sanfeng", canonical_name: "三丰智能", entity_type: "Company", aliases: ["三丰", "智能"],
  }, now);

  // 推导规则
  const teslaAliases = getEntityAliases(nameDb, tesla.id);
  assert.equal(pickDisplayName(tesla.canonical_name, teslaAliases, " 特斯拉 "), "特斯拉", "命中别名且档案名冗长：用别名");
  assert.equal(pickDisplayName(tesla.canonical_name, teslaAliases, "tesLA"), "Tesla", "忽略大小写与空白，采用档案里的写法");
  assert.equal(pickDisplayName(tesla.canonical_name, teslaAliases, "特斯拉汽车销售服务（雄安）有限公司"), null, "与档案名一致：不另存");
  assert.equal(pickDisplayName(tesla.canonical_name, teslaAliases, "特斯拉汽车"), null, "只是名称的一部分：不采用");
  assert.equal(pickDisplayName(tesla.canonical_name, teslaAliases, "<script>alert(1)</script>"), null, "不是这家公司的名称：不采用");
  assert.equal(pickDisplayName(tesla.canonical_name, teslaAliases, undefined), null, "没有搜索词：沿用档案名");
  assert.equal(pickDisplayName(moutai.canonical_name, getEntityAliases(nameDb, moutai.id), "茅台"), null, "档案名已是包含它的简短名称：保留档案名");
  assert.equal(pickDisplayName(moutai.canonical_name, getEntityAliases(nameDb, moutai.id), "贵州茅台酒股份有限公司"), "贵州茅台酒股份有限公司", "用户输入的是全称：用全称");
  assert.equal(pickDisplayName(sanfeng.canonical_name, getEntityAliases(nameDb, sanfeng.id), "智能"), null, "泛词别名不替换简短档案名");

  // 两个用户关注同一家合并节点：各自的显示名互不影响；不带搜索词（从档案页关注）时沿用档案名
  const first = addWatch(nameDb, "user_tesla_a", tesla.id, DEFAULT_INTELLIGENCE_CONFIG, now, "特斯拉");
  assert.ok(first.ok && first.entry);
  assert.equal(first.entry?.display_name, "特斯拉");
  const viaProfile = addWatch(nameDb, "user_tesla_b", tesla.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  assert.ok(viaProfile.ok && viaProfile.entry);
  assert.equal(viaProfile.entry?.display_name, null, "从档案页关注（没有搜索词）时沿用档案名");
  const again = addWatch(nameDb, "user_tesla_a", tesla.id, DEFAULT_INTELLIGENCE_CONFIG, now, "Tesla");
  assert.equal(again.created, false);
  assert.equal(again.entry?.display_name, "特斯拉", "重复关注保留第一次记下的显示名");
  assert.equal(listWatchlist(nameDb, "user_tesla_a", 10).items[0]?.display_name, "特斯拉");
  assert.equal(listWatchlist(nameDb, "user_tesla_b", 10).items[0]?.display_name, null);

  // 情报流、收藏与证据页的公司名跟着显示名走
  upsertEvent(nameDb, {
    ku_id: "ku_tesla_1", event_type: "rating_change", summary: "摩根大通上调特斯拉评级", description: "摩根大通上调特斯拉评级",
    event_time: "2026-12-20", published_at: "2026-12-21", cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now + 1000);
  upsertIntelligenceItem(nameDb, {
    target_entity_id: tesla.id, event_id: "ku_tesla_1", kind: "direct", title: "摩根大通上调特斯拉评级", summary: "摩根大通上调特斯拉评级",
    relevance_reason: "事件参与方包含「特斯拉汽车销售服务（雄安）有限公司」", impact_status: "unknown",
  }, now + 2000);
  const feedQuery = { kind: null, unreadOnly: false, cursor: null, limit: 20 } as const;
  const feedA = getFeed(nameDb, "user_tesla_a", DEFAULT_INTELLIGENCE_CONFIG, feedQuery);
  const feedB = getFeed(nameDb, "user_tesla_b", DEFAULT_INTELLIGENCE_CONFIG, feedQuery);
  assert.ok("response" in feedA && "response" in feedB);
  assert.equal(feedA.response.items[0]?.target_entity_name, "特斯拉", "情报流卡片用显示名");
  assert.equal(feedB.response.items[0]?.target_entity_name, "特斯拉汽车销售服务（雄安）有限公司", "另一用户没有显示名，仍是档案名");
  assert.equal(feedA.response.items[0]?.relevance_reason, "事件参与方包含「特斯拉」", "关联依据里的关注公司名跟随显示名");
  assert.equal(feedB.response.items[0]?.relevance_reason, "事件参与方包含「特斯拉汽车销售服务（雄安）有限公司」", "没有显示名时关联依据保持原文");
  assert.equal(reasonForUser("「甲公司」的事件可能影响这条关系，尚未证实对「乙公司」的影响。", "乙公司", "乙"), "「甲公司」的事件可能影响这条关系，尚未证实对「乙」的影响。", "只替换关注公司自己的名称");
  assert.equal(reasonForUser("乙公司出现在别处", "乙公司", "乙"), "乙公司出现在别处", "没有书名号的同名文字不动");
  const evidence = getEvidence(nameDb, "user_tesla_a", feedA.response.items[0]!.id, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in evidence);
  assert.equal(evidence.evidence.target_name, "特斯拉", "证据页的显示名");
  assert.equal(evidence.evidence.target.canonical_name, "特斯拉汽车销售服务（雄安）有限公司", "证据页仍给出档案名供核对");
  assert.equal(evidence.evidence.item.relevance_reason, "事件参与方包含「特斯拉」", "证据页的关联依据与卡片一致");
  assert.equal(setSaved(nameDb, "user_tesla_a", feedA.response.items[0]!.id, true, now + 3000), true);
  const saved = getSaved(nameDb, "user_tesla_a", null, 20);
  assert.ok(!("error" in saved));
  assert.equal(saved.items[0]?.target_entity_name, "特斯拉", "收藏列表用显示名");
  nameDb.close();
});

await test("同一事件涉及两家关注公司：合并成一张卡片，读过即整组已读，收藏不受影响", async () => {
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
  assert.equal(feed.response.items.length, 1, "两家公司的情报合并成一张卡片");
  const card = feed.response.items[0];
  assert.equal(card.related?.length, 1, "另一条记录放在关联记录里");
  assert.deepEqual([...(card.target_entity_names ?? [])].sort(), ["共享乙公司", "共享甲公司"], "卡片列出涉及的全部关注公司");
  assert.equal(card.read_at, null);
  assert.equal(getUnreadCount(shareDb, "user_share"), 1, "未读数按事件计");

  // 详情页与卡片的归并一致：从任一条进入都能看到同一事件的其余记录
  const detail = getEvidence(shareDb, "user_share", card.id, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in detail);
  assert.deepEqual(detail.evidence.item.related?.map((r) => r.id), card.related?.map((r) => r.id));
  const otherId = card.related![0].id;
  const otherDetail = getEvidence(shareDb, "user_share", otherId, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in otherDetail);
  assert.deepEqual(otherDetail.evidence.item.related?.map((r) => r.id), [card.id]);

  const savedId = otherId;
  assert.equal(setSaved(shareDb, "user_share", savedId, true, now + 4000), true);
  assert.equal(markRead(shareDb, "user_share", card.id, now + 5000), true);
  assert.equal(getUnreadCount(shareDb, "user_share"), 0, "读过卡片后整组不再计为未读");
  const stateOther = shareDb.get<{ read_at: number | null; saved_at: number | null }>(
    "SELECT read_at, saved_at FROM user_item_states WHERE user_id = ? AND item_id = ?", "user_share", savedId,
  );
  assert.equal(stateOther?.read_at, now + 5000, "兄弟条目写入同一已读时间");
  assert.equal(stateOther?.saved_at, now + 4000, "同步已读不改动收藏状态");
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

// ─── 情报流：按事件时间排序、同一事件归并、全部已读、覆盖统计 ───

/** 建一个只有一家关注公司的库，返回写入一条直接情报的函数（入库时间与事件时间可以不同） */
async function feedDbWithWatch(prefix: string): Promise<{ db: IntelligenceDatabase; entity: EntityRecord; insert: (kuId: string, eventTime: string | null, createdAt: number, clusterId?: string | null) => string }> {
  const feedDb = await openIntelligenceDatabase(":memory:");
  const watched = ensureEntity(feedDb, { kg_entity_id: `kg_${prefix}`, canonical_name: `${prefix}公司` }, now);
  assert.equal(addWatch(feedDb, `user_${prefix}`, watched.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, true);
  const insert = (kuId: string, eventTime: string | null, createdAt: number, clusterId: string | null = null): string => {
    upsertEvent(feedDb, {
      ku_id: kuId, event_type: "rating_change", summary: `${prefix}事件 ${kuId}`, description: `${prefix}事件 ${kuId}`,
      event_time: eventTime, published_at: null, cluster_id: clusterId, source_name: null, source_url: null, payload: null,
    }, createdAt);
    return upsertIntelligenceItem(feedDb, {
      target_entity_id: watched.id, event_id: kuId, kind: "direct",
      title: `${prefix}事件 ${kuId}`, summary: `${prefix}事件 ${kuId}`,
      relevance_reason: `事件参与方包含「${prefix}公司」`, impact_status: "unknown",
    }, createdAt).id;
  };
  return { db: feedDb, entity: watched, insert };
}

await test("情报流按事件发生时间倒序：晚入库的旧事件不排到前面，时间无法解析时按首次发现时间", async () => {
  const { db: orderDb, insert } = await feedDbWithWatch("排序");
  // 入库顺序与发生顺序相反：最早发生的事件最后入库
  insert("ku_order_new", "2026-12-20T02:00:00Z", now);
  insert("ku_order_mid", "2026-12-10", now + 1000);
  insert("ku_order_old_late", "2026-11-01", now + 2000);
  // 上游给不出可解析的时间：按首次发现时间排，不丢
  insert("ku_order_unknown", "上游未给出时间", now + 3000);
  const feed = getFeed(orderDb, "user_排序", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in feed);
  assert.deepEqual(feed.response.items.map((i) => i.event_id), ["ku_order_unknown", "ku_order_new", "ku_order_mid", "ku_order_old_late"]);
  const unknown = feed.response.items[0];
  assert.equal(unknown.event.event_time, "上游未给出时间", "原始时间原样保留");
  assert.ok("evidence" in getEvidence(orderDb, "user_排序", unknown.id, DEFAULT_INTELLIGENCE_CONFIG), "时间无法解析的情报仍可查看证据");
  orderDb.close();
});

await test("同一事件的多条记录合并成一张卡片：翻页不丢记录、不重复，未读按事件计", async () => {
  const { db: clusterDb, insert } = await feedDbWithWatch("聚类");
  // 12-20 三条同一事件；12-19 两条同一事件（其中一条的时间写成 12-18，仍按聚类归并）；12-17 一条独立事件
  const ids = [
    insert("ku_c1", "2026-12-20", now, "clu_a"), insert("ku_c2", "2026-12-20", now, "clu_a"), insert("ku_c3", "2026-12-20", now, "clu_a"),
    insert("ku_c4", "2026-12-19", now, "clu_b"), insert("ku_c5", "2026-12-18", now, "clu_b"),
    insert("ku_c6", "2026-12-17", now),
  ];
  const query = (cursor: string | null) => {
    const result = getFeed(clusterDb, "user_聚类", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor, limit: 2 });
    assert.ok("response" in result);
    return result.response;
  };
  const page1 = query(null);
  assert.equal(page1.items.length, 2, "每页最多两张卡片");
  // 代表条目取摘要最长的一条；摘要等长时按事件时间最新、KU ID 决胜，不依赖随机的 item ID
  assert.equal(page1.items[0].related?.length, 2, "同一聚类的三条记录并进一张卡片");
  assert.deepEqual([page1.items[0].event_id, ...page1.items[0].related!.map((r) => r.ku_id)].sort(), ["ku_c1", "ku_c2", "ku_c3"]);
  assert.equal(page1.items[0].event_id, "ku_c1", "摘要与时间都相同时按 KU ID 取代表");
  assert.equal(page1.items[1].event_id, "ku_c4", "摘要等长时取事件时间最新的记录作代表");
  assert.deepEqual(page1.items[1].related?.map((r) => r.ku_id), ["ku_c5"], "聚类相同但时间不同的记录也并进同一张卡片");
  assert.ok(page1.next_cursor, "还有剩余记录");
  const page2 = query(page1.next_cursor);
  assert.deepEqual(page2.items.map((i) => i.event_id), ["ku_c6"]);
  assert.equal(page2.next_cursor, null, "最后一页不再给游标");
  const seen = [page1.items[0].id, ...page1.items[0].related!.map((r) => r.id), page1.items[1].id, ...page1.items[1].related!.map((r) => r.id), ...page2.items.map((i) => i.id)];
  assert.deepEqual([...seen].sort(), [...ids].sort(), "两页合起来恰好是全部 6 条记录");
  assert.equal(new Set(seen).size, seen.length, "跨页不重复");
  assert.equal(getUnreadCount(clusterDb, "user_聚类"), 3, "未读数按事件计：3 个事件");

  // 只看未读时按卡片计满一页；读过卡片里任一条记录，整张卡片算已读
  markRead(clusterDb, "user_聚类", page1.items[0].related![0].id, now + 1000);
  assert.equal(getUnreadCount(clusterDb, "user_聚类"), 2);
  const unread = getFeed(clusterDb, "user_聚类", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: true, cursor: null, limit: 1 });
  assert.ok("response" in unread);
  assert.equal(unread.response.items.length, 1, "未读筛选下仍按卡片计满一页");
  assert.equal(unread.response.items[0].event_id, "ku_c4");
  clusterDb.close();
});

await test("全部已读：只处理本人的未读，收藏状态保留，其他账号不受影响", async () => {
  const { db: readDb, insert } = await feedDbWithWatch("已读");
  const first = insert("ku_read_1", "2026-12-20", now);
  const second = insert("ku_read_2", "2026-12-19", now);
  assert.equal(getUnreadCount(readDb, "user_已读"), 2);
  assert.equal(setSaved(readDb, "user_已读", first, true, now + 1000), true);
  assert.equal(markAllRead(readDb, "user_已读", now + 2000), 2);
  assert.equal(getUnreadCount(readDb, "user_已读"), 0);
  const states = readDb.all<{ item_id: string; read_at: number | null; saved_at: number | null }>(
    "SELECT item_id, read_at, saved_at FROM user_item_states WHERE user_id = ? ORDER BY item_id", "user_已读",
  );
  assert.deepEqual(states.map((s) => s.read_at), [now + 2000, now + 2000]);
  assert.deepEqual(states.filter((s) => s.saved_at !== null).map((s) => s.item_id), [first], "全部已读不改动收藏");
  assert.equal(markAllRead(readDb, "user_已读", now + 3000), 0, "没有未读时不写入");
  assert.equal(getUnreadCount(readDb, "user_已读"), 0);
  const other = getFeed(readDb, "user_其他", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in other);
  assert.equal(other.response.items.length, 0, "未关注的人看不到，也不能被标记");
  assert.ok(second);
  readDb.close();
});

await test("覆盖统计：有数据但未完全覆盖的公司计入已更新，尚未同步的计入建立档案中", async () => {
  const covDb = await openIntelligenceDatabase(":memory:");
  const watched = ensureEntity(covDb, { kg_entity_id: "kg_cov", canonical_name: "覆盖公司" }, now);
  addWatch(covDb, "user_cov", watched.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  const query = () => {
    const result = getFeed(covDb, "user_cov", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
    assert.ok("response" in result);
    return result.response.coverage;
  };
  assert.deepEqual([query().watchlist_count, query().ready_count, query().initializing_count], [1, 0, 1]);
  upsertSyncState(covDb, {
    entity_id: watched.id, status: "partial", last_success_at: now,
    limits: ["还有部分日期的事件没查完，稍后自动继续补查"],
  }, now);
  const coverage = query();
  assert.deepEqual([coverage.ready_count, coverage.initializing_count], [1, 0], "覆盖不完整但已有数据：计入已更新");
  assert.deepEqual(coverage.limits, ["还有部分日期的事件没查完，稍后自动继续补查"]);
  assert.equal(coverage.last_success_at, now);
  covDb.close();
});

await test("人物与产品不能关注，公司与机构可以；搜索候选给出不能关注的原因", async () => {
  const person = ensureEntity(db, { kg_entity_id: "kg_person", canonical_name: "某人物", entity_type: "Person" }, now);
  const blocked = addWatch(db, "user_type", person.id, DEFAULT_INTELLIGENCE_CONFIG, now);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "not_subscribable");
  assert.ok(blocked.message?.includes("公司与机构"), "拒绝原因对用户可读");
  const product = ensureEntity(db, { kg_entity_id: "kg_product", canonical_name: "某产品", entity_type: "product" }, now);
  assert.equal(addWatch(db, "user_type", product.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, false);
  const untyped = ensureEntity(db, { kg_entity_id: "kg_untyped", canonical_name: "未标类型的机构" }, now);
  assert.equal(addWatch(db, "user_type", untyped.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, true, "上游没有标注类型时不拦截");
  const organization = ensureEntity(db, { kg_entity_id: "kg_org", canonical_name: "某基金会", entity_type: "Organization" }, now);
  assert.equal(addWatch(db, "user_type", organization.id, DEFAULT_INTELLIGENCE_CONFIG, now).ok, true);

  clearEntitySearchCache();
  const gateway = new LookupGateway([
    { entity_id: "kg_person", canonical_name: "某人物", entity_type: "Person", aliases: [] },
    company("ent_institute", "某研究院", []),
    { entity_id: "kg_fund", canonical_name: "某基金会二号", entity_type: "Organization", aliases: [] },
  ]);
  const result = await searchEntities(searchCtx(gateway), "某基金会二号", now);
  const candidate = result.candidates.find((c) => c.name === "某基金会二号");
  assert.equal(candidate?.subscribable, true);
  const personResult = await searchEntities(searchCtx(new LookupGateway([
    { entity_id: "kg_person", canonical_name: "某人物", entity_type: "Person", aliases: [] },
  ])), "某人物", now);
  const personCandidate = personResult.candidates.find((c) => c.name === "某人物");
  assert.equal(personCandidate?.subscribable, false);
  assert.ok(personCandidate?.blocked_reason?.includes("公司与机构"));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
db.close();