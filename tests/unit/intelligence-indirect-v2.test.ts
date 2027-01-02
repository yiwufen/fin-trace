// fin-trace#69 V13 迁移、Neo4j 四大直连边、5 道防噪音门禁、三段式预警、单关系开关与多通道推送单测
// 运行: npx tsx tests/unit/intelligence-indirect-v2.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { runMigrations } from "../../src/intelligence/db/migrations.js";
import {
  countUnread, ensureEntity, insertWatch, listRelationsForEntity, queryFeed, setUserRelationWatch, upsertEvent, upsertEventParticipant,
} from "../../src/intelligence/db/repositories.js";
import { resolveIntelligenceConfig } from "../../src/intelligence/config.js";
import type { SyncApiClientLike } from "../../src/intelligence/kg/sync-client.js";
import type { KgGatewayLike } from "../../src/intelligence/kg/gateway.js";
import { buildIndirectAlertMeta, passesRelationGate, syncRelations } from "../../src/intelligence/services/relation.js";
import { buildUserDigest } from "../../src/intelligence/services/digest.js";
import { NotificationWorker } from "../../src/intelligence/services/notifier.js";
import { buildEmailContent, buildFeishuPayload, buildWecomPayload, payloadTitle } from "../../src/intelligence/services/adapters.js";
import type { DigestEntry, IndirectAlertMeta } from "../../src/intelligence/types.js";

const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const noopGateway: KgGatewayLike = {
  async call() {
    return { result: { tool_name: "timeline", args: {}, success: true, data: { knowledge_units: [] }, total_count: 0 }, durationMs: 1 };
  },
  async close() {},
};

// 1. 迁移幂等性（当前 user_version = 14，Sprint 4A 追加主数据列 / 参与方快照列 / 反馈表）
await test("迁移幂等执行且表结构完整（V13 关系列与 V14 反馈表均在）", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  // 重复执行 runMigrations 应完全幂等
  runMigrations(db);
  const ver = db.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
  assert.equal(ver, 14);
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  assert.ok(tables.includes("sync_cursors"));
  assert.ok(tables.includes("user_relation_watches"));
  assert.ok(tables.includes("user_item_feedback"), "V14 应新增 user_item_feedback");
  assert.ok(tables.includes("feedback_attempts"), "V14 应新增 feedback_attempts");
  const relCols = db.all<{ name: string }>("PRAGMA table_info(relations)").map((c) => c.name);
  for (const col of ["relation_category", "subtype", "source", "confidence", "evidence_count", "first_seen", "last_seen"]) {
    assert.ok(relCols.includes(col), `relations 缺少列 ${col}`);
  }
  const itemCols = db.all<{ name: string }>("PRAGMA table_info(intelligence_items)").map((c) => c.name);
  assert.ok(itemCols.includes("alert_meta"), "intelligence_items 缺少 alert_meta");
  db.close();
});

// 2. 消费 Neo4j 4 大边类、无 source_ku_ids 降为 unverified、5 道门禁与多边去重
await test("消费 Neo4j 四大边类、5 道防噪音门禁、多边命中去重选最高优先级边与三段式模板", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const now = Date.parse("2026-12-30T10:00:00Z");

  const target = ensureEntity(db, { kg_entity_id: "kg_catl", canonical_name: "宁德时代新能源科技股份有限公司", entity_type: "Company", aliases: ["宁德时代"] });
  insertWatch(db, "user_a", target.id, { notify_direct: true, notify_indirect: true }, now - 3_600_000, null, "宁德时代");
  insertWatch(db, "user_b", target.id, { notify_direct: true, notify_indirect: true }, now - 3_600_000, null, null);

  const syncClient: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents() { throw new Error("unused"); },
    async getEntityRelations() {
      return {
        relations: [
          // 同一关联方有两条直连边：COMMERCIAL:供应 与 RISK:诉讼 → 命中同一事件应选 RISK 边为主边且不重复生成两张卡片
          {
            relation_type: "COMMERCIAL",
            subtype: "供应",
            direction: "incoming",
            counterpart: { entity_id: "kg_sup", canonical_name: "上游锂矿科技", entity_type: "Company" },
            confidence: 0.9,
            evidence_count: 2,
            source_ku_ids: ["ku_rel_1", "ku_rel_2"],
            first_seen: "2026-01-01",
            last_seen: "2026-12-20",
          },
          {
            relation_type: "RISK",
            subtype: "诉讼",
            direction: "incoming",
            counterpart: { entity_id: "kg_sup", canonical_name: "上游锂矿科技", entity_type: "Company" },
            confidence: 0.85,
            evidence_count: 1,
            source_ku_ids: ["ku_rel_risk_1"],
            first_seen: "2026-05-01",
            last_seen: "2026-12-25",
          },
          // 无 KU 依据 → 必须降为 unverified，不触发预警
          {
            relation_type: "OWNERSHIP",
            subtype: "股权控制",
            direction: "outgoing",
            counterpart: { entity_id: "kg_noev", canonical_name: "无证据子公司", entity_type: "Company" },
            confidence: 0.95,
            evidence_count: 0,
            source_ku_ids: [],
          },
        ],
        count: 3,
        has_more: false,
        corpus_version: 12,
      };
    },
    async getEventsFeed() {
      return {
        items: [
          // 通过全部 5 道门禁：关联方债务违约（high）
          {
            ku_id: "ku_sup_default",
            unit_type: "debt_default",
            summary: "上游锂矿科技宣布 5 亿元公司债违约",
            time: { event_time: "2026-12-29T12:00:00Z" },
            entities: [{ mention: "上游锂矿科技", entity_id: "kg_sup", entity_type: "Company", role: "subject" }],
          },
          // 门禁 1 拦截：直接提及目标公司 → 跳过
          {
            ku_id: "ku_direct_mention",
            unit_type: "debt_default",
            summary: "上游锂矿科技与宁德时代发生纠纷",
            time: { event_time: "2026-12-29T13:00:00Z" },
            entities: [
              { mention: "上游锂矿科技", entity_id: "kg_sup", entity_type: "Company", role: "subject" },
              { mention: "宁德时代", entity_id: "kg_catl", entity_type: "Company", role: "object" },
            ],
          },
          // 门禁 3 拦截：低信号 meeting → 跳过
          {
            ku_id: "ku_low_meeting",
            unit_type: "meeting",
            summary: "上游锂矿科技参加行业峰会",
            time: { event_time: "2026-12-29T14:00:00Z" },
            entities: [{ mention: "上游锂矿科技", entity_id: "kg_sup", entity_type: "Company", role: "unknown" }],
          },
          // 门禁 4 拦截：白名单外的 dividend → 跳过
          {
            ku_id: "ku_non_whitelist",
            unit_type: "dividend",
            summary: "上游锂矿科技派发现金红利",
            time: { event_time: "2026-12-29T15:00:00Z" },
            entities: [{ mention: "上游锂矿科技", entity_id: "kg_sup", entity_type: "Company", role: "subject" }],
          },
        ],
        count: 4,
        has_more: false,
        next_cursor: null,
        sync_cursor: "rel_cur_1",
      };
    },
  };

  const result = await syncRelations({ db, gateway: noopGateway, config, syncClient, now: () => now }, target, now);
  assert.equal(result.newItems, 1, "多边命中同一事件只能生成 1 张间接预警卡片，其余噪音全部拦截");

  // 检查无 KU 依据关系为 unverified
  const allRels = listRelationsForEntity(db, target.id);
  const noEvRel = allRels.find((r) => r.to_name === "无证据子公司" || r.from_name === "无证据子公司");
  assert.equal(noEvRel?.verification_status, "unverified");

  // 验证 user_a 看到 display_name 替换后的三段式元数据，且主边为 RISK
  const feedA = queryFeed(db, { userId: "user_a", kind: "indirect", unreadOnly: false, limit: 10, cursor: null });
  assert.equal(feedA.length, 1);
  assert.ok(feedA[0].alert_meta);
  const meta = JSON.parse(feedA[0].alert_meta!) as IndirectAlertMeta;
  assert.equal(meta.relation_category, "RISK");
  assert.ok(meta.who_happened.includes("上游锂矿科技"));
  assert.ok(meta.relation_basis.includes("ku_rel_risk_1"));
  assert.ok(meta.impact_limitation.includes("尚未证实"));

  // 3. 单条关系监控开关多用户隔离
  const primaryRelId = meta.relation_id;
  assert.equal(countUnread(db, "user_a"), 1);
  assert.equal(countUnread(db, "user_b"), 1);

  setUserRelationWatch(db, "user_a", target.id, primaryRelId, false, now);
  assert.equal(countUnread(db, "user_a"), 0, "user_a 关闭关系开关后未读数立即清零");
  assert.equal(countUnread(db, "user_b"), 1, "user_b 不受 user_a 开关影响");

  const digestAOff = await buildUserDigest(db, "user_a", config, { now, includeQuotes: false });
  assert.equal(digestAOff.indirect_clues.length, 0);
  const digestB = await buildUserDigest(db, "user_b", config, { now, includeQuotes: false });
  assert.equal(digestB.indirect_clues.length, 1);
  assert.equal(digestB.indirect_clues[0].alert_meta?.relation_category, "RISK");

  // 重新开启后立即恢复
  setUserRelationWatch(db, "user_a", target.id, primaryRelId, true, now + 1000);
  assert.equal(countUnread(db, "user_a"), 1);
  const digestAOn = await buildUserDigest(db, "user_a", config, { now, includeQuotes: false });
  assert.equal(digestAOn.indirect_clues.length, 1);
  assert.ok(digestAOn.indirect_clues[0].alert_meta?.impact_limitation.includes("「宁德时代」"));
  db.close();
});

async function indirectBatch(count: number, filtered = 0) {
  const db = await openIntelligenceDatabase(":memory:");
  const now = Date.parse("2026-12-30T10:00:00Z");
  const config = resolveIntelligenceConfig({});
  const target = ensureEntity(db, { kg_entity_id: "kg_target", canonical_name: "目标公司", entity_type: "Company" });
  insertWatch(db, "reader", target.id, { notify_direct: true, notify_indirect: true }, now - 3_600_000, null, null);
  const items = Array.from({ length: count }, (_, index) => ({
    ku_id: `ku_default_${index}`,
    unit_type: index >= count - filtered ? "product_launch" : "debt_default",
    summary: `供应商第 ${index + 1} 笔债券违约`,
    time: { event_time: "2026-12-30T08:00:00Z" },
    entities: ["actor", "counterparty"].map((role) => ({
      mention: "供应商", entity_id: "kg_supplier", entity_type: "Company", role,
    })),
  }));
  let exhausted = false;
  const syncClient: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents() { throw new Error("unused"); },
    async getEntityRelations() {
      return {
        relations: [{
          relation_type: "COMMERCIAL", subtype: "供应", direction: "incoming",
          counterpart: { entity_id: "kg_supplier", canonical_name: "供应商", entity_type: "Company" },
          confidence: 0.9, evidence_count: 1, source_ku_ids: ["ku_supply_contract"],
        }],
        count: 1, has_more: false,
      };
    },
    async getEventsFeed(params) {
      const offset = exhausted ? count : Number(params.cursor ?? 0);
      const page = items.slice(offset, offset + 100);
      const more = offset + page.length < count;
      exhausted = !more;
      return { items: page, count: page.length, has_more: more, next_cursor: more ? String(offset + page.length) : null, sync_cursor: "done" };
    },
  };

  const run = (at: number) => syncRelations({ db, gateway: noopGateway, config, syncClient, now: () => at }, target, at);
  const verify = () => {
    const feed = queryFeed(db, { userId: "reader", kind: "indirect", unreadOnly: false, limit: count, cursor: null });
    assert.deepEqual(new Set(feed.map((row) => row.ku_id)), new Set(items.slice(0, count - filtered).map((item) => item.ku_id)));
  };
  return { db, run, now, verify, config, syncClient };
}

for (const [count, filtered] of [[26, 0], [49, 0], [50, 0], [51, 0], [51, 3]]) {
  await test(`同毫秒多角色：${count} 个 KU，过滤 ${filtered} 个，下一轮不重复`, async () => {
    const { db, run, now, verify } = await indirectBatch(count, filtered);
    assert.equal((await run(now)).newItems, count - filtered);
    verify();
    assert.equal((await run(now + 1000)).newItems, 0);
    db.close();
  });
}

await test("本地预警中断回滚，空上游页可续扫同毫秒余量", async () => {
  const { db, run, now, verify } = await indirectBatch(205);
  db.exec(`CREATE TRIGGER interrupt_alert BEFORE INSERT ON intelligence_items
    WHEN (SELECT COUNT(*) FROM intelligence_items) = 55
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await assert.rejects(run(now), /interrupted/);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM intelligence_items")?.n, 0);
  assert.equal(db.get<{ cursor: string }>("SELECT cursor FROM sync_cursors WHERE endpoint='/events/feed'")?.cursor, "done");
  assert.equal(db.get<{ last_sync_at: number | null }>("SELECT last_sync_at FROM relations")?.last_sync_at, null);
  db.exec("DROP TRIGGER interrupt_alert");
  assert.equal((await run(now + 1000)).newItems, 200);
  assert.equal((await run(now + 2000)).newItems, 5);
  verify();
  assert.equal((await run(now + 3000)).newItems, 0);
  db.close();
});

await test("反向同步不推进原目标已完成的关系水位", async () => {
  const { db, run, now, config, syncClient } = await indirectBatch(0);
  await run(now);
  const supplier = ensureEntity(db, { kg_entity_id: "kg_supplier", canonical_name: "供应商", entity_type: "Company" });
  insertWatch(db, "other", supplier.id, { notify_direct: true, notify_indirect: true }, now, null, null);
  upsertEvent(db, {
    ku_id: "ku_between", event_type: "debt_default", summary: "供应商债券违约", description: "债券违约",
    event_time: "2026-12-30", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now + 100);
  upsertEventParticipant(db, "ku_between", { mention: "供应商", entity_id: supplier.id, role: "actor", resolved: true });
  await syncRelations({ db, gateway: noopGateway, config, syncClient, now: () => now + 200 }, supplier, now + 200);
  assert.equal((await run(now + 300)).newItems, 1);
  assert.equal((await run(now + 400)).newItems, 0);
  db.close();
});

await test("时钟回退不丢弃同毫秒的待续 KU 或回退已完成水位", async () => {
  const { db, run, now, verify } = await indirectBatch(203);
  assert.equal((await run(now)).newItems, 200);
  assert.equal((await run(now - 1)).newItems, 0);
  assert.equal((await run(now + 1)).newItems, 3);
  verify();
  assert.equal((await run(now - 1)).newItems, 0);
  const row = db.get("SELECT last_sync_at, cursor FROM sync_cursors WHERE endpoint='local:indirect'");
  assert.deepEqual({ ...row }, { last_sync_at: now + 1, cursor: null });
  db.close();
});

// 4. 24h 同目标×同关联方实时推送频控（最多 2 条）
await test("24h 同目标×同关联方实时间接预警最多触发 2 条，第 3 条不入实时队列但进日报", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const now = Date.parse("2026-12-30T10:00:00Z");

  const target = ensureEntity(db, { kg_entity_id: "kg_t", canonical_name: "目标公司", entity_type: "Company" });
  const actor = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "关联公司", entity_type: "Company" });
  insertWatch(db, "u1", target.id, { notify_direct: true, notify_indirect: true }, now - 3_600_000, null, null);

  // 配置飞书通道且关闭勿扰
  const notifier = new NotificationWorker(db, config, {
    listActiveUserIds: () => new Set(["u1"]),
    now: () => now,
    lookup: async () => [{ address: "1.2.3.4", family: 4 }],
    webhookPoster: async () => ({ statusCode: 200, bodyText: '{"code":0}' }),
  });
  const saved = await notifier.saveSettings("u1", {
    feishu_enabled: true,
    feishu_webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/test-hook-123",
    realtime_enabled: true,
    quiet_hours_enabled: false,
  });
  assert.equal(saved.ok, true);

  const syncClient: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents() { throw new Error("unused"); },
    async getEntityRelations() {
      return {
        relations: [{
          relation_type: "COMMERCIAL",
          subtype: "供应",
          direction: "incoming",
          counterpart: { entity_id: "kg_a", canonical_name: "关联公司", entity_type: "Company" },
          confidence: 0.9,
          evidence_count: 1,
          source_ku_ids: ["ku_rel_sup"],
        }],
        count: 1,
        has_more: false,
      };
    },
    async getEventsFeed() {
      return {
        items: [1, 2, 3].map((idx) => ({
          ku_id: `ku_risk_${idx}`,
          unit_type: "debt_default",
          summary: `关联公司第 ${idx} 笔债券违约`,
          time: { event_time: `2026-12-30T0${idx}:00:00Z` },
          entities: [{ mention: "关联公司", entity_id: "kg_a", entity_type: "Company", role: "subject" }],
        })),
        count: 3,
        has_more: false,
        next_cursor: null,
        sync_cursor: "c1",
      };
    },
  };

  const relRes = await syncRelations({ db, gateway: noopGateway, config, syncClient, now: () => now }, target, now);
  assert.equal(relRes.createdItemIds.length, 3);

  const enqueued = notifier.enqueueRealtimeForItems(relRes.createdItemIds, { isInitial: false });
  assert.equal(enqueued, 2, "同目标×同关联方 24h 内只应入队 2 条实时推送");

  const digest = await buildUserDigest(db, "u1", config, { now, includeQuotes: false });
  assert.equal(digest.indirect_clues.length, 3, "第 3 条仍应保留在日报与站内速览中");
  db.close();
});

// 5. adapters.ts 飞书分色条（red/orange/purple/blue）、企微 <= 4096B、邮件 HTML 转义与三段式渲染
await test("adapters.ts 飞书分色条、企微 4096B 截断与邮件三段式 HTML 转义", () => {
  const alertMeta: IndirectAlertMeta = {
    version: 1,
    actor_entity_id: "ent_actor",
    actor_entity_name: "供应方<script>",
    relation_id: "rel_1",
    relation_category: "COMMERCIAL",
    relation_subtype: "供应",
    relation_direction: "incoming",
    evidence_ku_ids: ["ku_1"],
    evidence_count: 1,
    who_happened: "关联方「供应方<script>」出现「债务违约」动态",
    relation_basis: "「供应方<script>」是「宁德时代」的供应方（商业往来·供应）",
    impact_limitation: "尚未证实对「宁德时代」构成实际影响",
  };
  const indirectRiskEntry: DigestEntry = {
    group_key: "ku:k1",
    item_id: "item_1",
    ku_id: "k1",
    target_entity_id: "ent_1",
    target_entity_name: "宁德时代",
    target_entity_names: ["宁德时代"],
    kind: "indirect",
    signal_level: "high",
    event_type: "debt_default",
    title: "违约",
    summary: "债务违约",
    relevance_reason: "legacy",
    impact_status: "potential",
    event_time: "2026-12-30T08:00:00Z",
    time_resolution: "exact",
    time_grain: "day",
    source_name: "财联社",
    source_url: null,
    sort_at: Date.parse("2026-12-30T08:00:00Z"),
    read_at: null,
    related_count: 0,
    alert_meta: alertMeta,
    quote: null,
  };

  // 实时标题与飞书警示橙色条
  const title = payloadTitle({ kind: "realtime", entry: indirectRiskEntry });
  assert.ok(title.startsWith("[间接关联预警] 宁德时代 ← 供应方<script>"));
  const feishuRisk = buildFeishuPayload({ kind: "realtime", entry: indirectRiskEntry }, { baseUrl: "https://ft.test" }) as {
    card: { header: { template: string }; elements: Array<{ content?: string }> };
  };
  assert.equal(feishuRisk.card.header.template, "orange");
  assert.ok(feishuRisk.card.elements[0].content?.includes("谁出事了"));
  assert.ok(feishuRisk.card.elements[0].content?.includes("关联依据"));
  assert.ok(feishuRisk.card.elements[0].content?.includes("影响局限"));

  // 非风险间接预警 -> purple
  const feishuNonRisk = buildFeishuPayload(
    { kind: "realtime", entry: { ...indirectRiskEntry, event_type: "restructuring" } },
    { baseUrl: "https://ft.test" },
  ) as { card: { header: { template: string } } };
  assert.equal(feishuNonRisk.card.header.template, "purple");

  // 企微 <= 4096 字节
  const wecom = buildWecomPayload({ kind: "realtime", entry: indirectRiskEntry }, { baseUrl: "https://ft.test" });
  assert.ok(Buffer.byteLength(wecom.markdown.content, "utf-8") <= 4096);
  assert.ok(wecom.markdown.content.includes("谁出事了"));

  // 邮件 HTML 转义 + 三段式
  const email = buildEmailContent({ kind: "realtime", entry: indirectRiskEntry }, { baseUrl: "https://ft.test" });
  assert.ok(!email.html.includes("<script>"), "HTML 必须转义 script 标签");
  assert.ok(email.html.includes("&lt;script&gt;"));
  assert.ok(email.html.includes("谁出事了"));
  assert.ok(email.text.includes("影响局限"));
});

// 6. passesRelationGate 白名单正反例 & buildIndirectAlertMeta 辅助检查
await test("passesRelationGate 精准白名单正反例验证", () => {
  const baseRel = {
    id: "r1", from_id: "e1", from_name: "A", to_id: "e2", to_name: "B",
    type: "GOVERNANCE:任职", relation_category: "GOVERNANCE" as const, subtype: "任职",
    verification_status: "explicit" as const, valid_from: null, valid_to: null,
    reviewed_at: null, evidence_ku_ids: ["k1"], updated_at: 0, last_sync_at: null,
  };
  const baseEvent = {
    ku_id: "k1", event_type: "executive_change", summary: "高管辞职", description: "",
    event_time: null, published_at: null, first_seen_at: 0, cluster_id: null,
    source_name: null, source_url: null, source_doc_id: null, evidence_texts: [],
    time_resolution: null, time_grain: null, confidence: null, participants: [],
  };
  assert.equal(passesRelationGate(baseRel, baseEvent), true);
  assert.equal(passesRelationGate(baseRel, { ...baseEvent, event_type: "product_launch" }), false);

  const meta = buildIndirectAlertMeta({
    target: { id: "e1", kg_entity_id: "kge1", canonical_name: "目标", entity_type: "Company", resolution_status: "verified", created_at: "", updated_at: "" },
    actor: { id: "e2", kg_entity_id: "kge2", canonical_name: "高管甲", entity_type: "Person", resolution_status: "verified", created_at: "", updated_at: "" },
    relation: baseRel,
    event: baseEvent,
  });
  assert.equal(meta.relation_direction, "outgoing");
  assert.ok(meta.relation_basis.includes("高管任职关联"));
});

// 7. P2-2 & P2-3: 新增关系不沿用旧共享游标按 since 回溯 + 勿扰时段同批 3 条全部记录为 quiet_deferred
await test("P2-2 & P2-3: 新增关系按 since 回溯不漏事件；勿扰时段同批 3 条间接预警均记入 quiet_deferred", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  // 2026-12-30 23:00 Asia/Shanghai（处于 22:30-07:30 勿扰时段）
  const quietNow = Date.parse("2026-12-30T15:00:00Z");

  const target = ensureEntity(db, { kg_entity_id: "kg_qt", canonical_name: "静默目标", entity_type: "Company" });
  insertWatch(db, "uq", target.id, { notify_direct: true, notify_indirect: true }, quietNow - 3_600_000, null, null);

  // 预先写入旧共享游标（模拟此前已有其他关系推进过游标）
  db.run(
    "INSERT INTO sync_cursors (scope_key, endpoint, cursor, last_sync_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    `relfeed:${target.id}`, "/events/feed", "old_shared_cursor", quietNow - 3_600_000, quietNow - 3_600_000,
  );

  const feedCalls: Array<{ cursor?: string | null; since?: string | null; entity_ids?: string[] }> = [];
  const syncClient: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents() { throw new Error("unused"); },
    async getEntityRelations() {
      return {
        relations: [{
          relation_type: "COMMERCIAL",
          subtype: "供应",
          direction: "incoming",
          counterpart: { entity_id: "kg_new_sup", canonical_name: "新增供应商", entity_type: "Company" },
          confidence: 0.9,
          evidence_count: 1,
          source_ku_ids: ["ku_new_rel"],
        }],
        count: 1,
        has_more: false,
      };
    },
    async getEventsFeed(params) {
      feedCalls.push({ cursor: params?.cursor, since: params?.since, entity_ids: params?.entity_ids });
      return {
        items: [1, 2, 3].map((idx) => ({
          ku_id: `ku_quiet_${idx}`,
          unit_type: "debt_default",
          summary: `新增供应商第 ${idx} 次违约`,
          time: { event_time: `2026-12-30T1${idx}:00:00Z` },
          entities: [{ mention: "新增供应商", entity_id: "kg_new_sup", entity_type: "Company", role: "subject" }],
        })),
        count: 3,
        has_more: false,
        next_cursor: null,
        sync_cursor: "new_shared_cursor",
      };
    },
  };

  const relRes = await syncRelations({ db, gateway: noopGateway, config, syncClient, now: () => quietNow }, target, quietNow);
  assert.equal(relRes.createdItemIds.length, 3);
  assert.equal(feedCalls.length, 1);
  assert.equal(feedCalls[0].cursor, undefined, "新增关系首次同步不得携带旧共享游标");
  assert.ok(feedCalls[0].since, "新增关系首次同步必须按 since 回溯");

  const notifier = new NotificationWorker(db, config, {
    listActiveUserIds: () => new Set(["uq"]),
    now: () => quietNow,
    lookup: async () => [{ address: "1.2.3.4", family: 4 }],
    webhookPoster: async () => ({ statusCode: 200, bodyText: '{"code":0}' }),
  });
  const saved = await notifier.saveSettings("uq", {
    feishu_enabled: true,
    feishu_webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/quiet-test",
    realtime_enabled: true,
    quiet_hours_enabled: true,
    quiet_start: "22:30",
    quiet_end: "07:30",
    timezone: "Asia/Shanghai",
  });
  assert.equal(saved.ok, true);

  const pending = notifier.enqueueRealtimeForItems(relRes.createdItemIds, { isInitial: false });
  assert.equal(pending, 0, "勿扰时段不应有 pending 实时推送");
  const deferredRows = db.all<{ status: string }>(
    "SELECT status FROM notification_deliveries WHERE user_id = ? AND kind = 'realtime' AND status = 'skipped'",
    "uq",
  );
  assert.equal(deferredRows.length, 3, "勿扰时段同批 3 条间接预警均应记录为 skipped 供次日晨报并入");
  db.close();
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
