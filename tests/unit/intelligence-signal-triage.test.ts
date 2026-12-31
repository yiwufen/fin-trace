// fin-trace#54 情报流三级信号降噪分级与多维筛选分诊 — 确定性单元测试（零 LLM / 零网络）
// 运行: npx tsx tests/unit/intelligence-signal-triage.test.ts

import { strict as assert } from "node:assert";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openIntelligenceDatabase, type IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { MIGRATIONS, runMigrations } from "../../src/intelligence/db/migrations.js";
import {
  attachPath, ensureEntity, escapeLike, getItemRow, insertWatch, listEventsForEntity,
  relinkEventParticipants, unreadByEntity, upsertEvent, upsertEventParticipant,
  upsertIntelligenceItem, upsertRelation,
} from "../../src/intelligence/db/repositories.js";
import {
  classifySignal, countDistinctParticipants, HIGH_IMPACT_EVENT_TYPES, highestSignalLevel,
  isPanMentionRole, isRealtimePushAllowed, isTargetRoleUnknown, isUnknownRole, LOW_NOISE_EVENT_TYPES,
  recomputeSignalLevelForItem,
} from "../../src/intelligence/services/signal.js";
import {
  dismiss, getEntityEvents, getEvidence, getFeed, getSaved, getUnreadBreakdown, getUnreadCount,
  markAllRead, markReadDetailed, markUnread, setSaved, undismiss,
} from "../../src/intelligence/services/feed.js";
import { DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";
import type { IntelligenceModule } from "../../src/intelligence/index.js";
import { handleIntelligenceRequest } from "../../src/intelligence/handler.js";
import {
  DEFAULT_FEED_FILTERS, DISMISS_REASONS, FEED_TOPICS, hasActiveFeedFilters,
  parseFeedFilterParams, serializeFeedFilterParams, signalLevelPresentation,
} from "../../web/src/intelligence/format.js";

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

const now = Date.UTC(2026, 11, 30, 8, 0, 0);

// ─── 1. 确定性三级信号分级规则 ───

await test("classifySignal: 全部 12 类高影响事件在非泛提及时归为 high", () => {
  assert.equal(HIGH_IMPACT_EVENT_TYPES.size, 12);
  for (const eventType of HIGH_IMPACT_EVENT_TYPES) {
    assert.equal(classifySignal({ eventType, participantCount: 0, targetRoles: [] }), "high", `${eventType} 0参与方应为 high`);
    assert.equal(classifySignal({ eventType, participantCount: 4, targetRoles: ["unknown"] }), "high", `${eventType} 4参与方应为 high`);
    assert.equal(classifySignal({ eventType, participantCount: 8, targetRoles: ["债务人"] }), "high", `${eventType} 有明确角色应为 high`);
    assert.equal(classifySignal({ eventType, participantCount: 6, targetRoles: ["unknown", "主体"] }), "high", `${eventType} 至少一个明确角色应为 high`);
  }
});

await test("classifySignal: 全部 12 类高影响事件在 role=unknown 且参与方 >= 5 时归为 low", () => {
  for (const eventType of HIGH_IMPACT_EVENT_TYPES) {
    for (const unknownRole of ["unknown", "", "未标注", "未知", "none", "N/A", "null"]) {
      assert.equal(
        classifySignal({ eventType, participantCount: 5, targetRoles: [unknownRole] }),
        "low",
        `${eventType} role=${unknownRole} 5参与方应为 low`,
      );
    }
    assert.equal(classifySignal({ eventType, participantCount: 5, targetRoles: [] }), "low");
  }
});

await test("classifySignal（#72）: mentioned_only 及其别名与旧 unknown 哨兵同视泛提及；5 vs 4 边界；任一实质角色（闭集或旧 MCP 自定义文字）不降级", () => {
  const mentionAliases = ["mentioned_only", "Mentioned_Only", "MENTIONED ONLY", "mentioned", "mention", "reference", "background", "context", "提及", "仅提及", "顺带提及", "背景提及", "对比提及"];
  for (const eventType of HIGH_IMPACT_EVENT_TYPES) {
    for (const role of mentionAliases) {
      assert.equal(classifySignal({ eventType, participantCount: 5, targetRoles: [role] }), "low", `${eventType} role=${role} 5参与方应为 low`);
      assert.equal(classifySignal({ eventType, participantCount: 4, targetRoles: [role] }), "high", `${eventType} role=${role} 4参与方未达阈值应为 high`);
      assert.equal(classifySignal({ eventType, participantCount: 50, targetRoles: [role] }), "low");
    }
    // 新旧混用：目标同时带 mentioned_only 与旧 unknown 哨兵 → 仍为泛提及
    assert.equal(classifySignal({ eventType, participantCount: 5, targetRoles: ["mentioned_only", "unknown", "未标注", ""] }), "low");
    assert.equal(classifySignal({ eventType, participantCount: 5, targetRoles: ["mentioned_only", null] }), "low");
    // 任一实质角色 → 不降级：核心闭集与旧 MCP 自定义角色文字都算实质角色
    for (const substantive of ["actor", "target", "counterparty", "regulator", "insider", "Target", "ACTOR", "Counter-Party", "债务人", "主体", "发行人", "被处罚方", "担保方", "合作方"]) {
      assert.equal(classifySignal({ eventType, participantCount: 9, targetRoles: [substantive] }), "high", `${substantive} 应为实质角色`);
      assert.equal(classifySignal({ eventType, participantCount: 9, targetRoles: [substantive, "mentioned_only", "unknown"] }), "high", `${substantive} 混用泛提及仍为 high`);
    }
    // 常规类型在实质角色下保持 normal（不被泛提及分支吞掉）
    assert.equal(classifySignal({ eventType: "strategic_cooperation", participantCount: 9, targetRoles: ["target", "mentioned_only"] }), "normal");
    assert.equal(classifySignal({ eventType: "strategic_cooperation", participantCount: 9, targetRoles: ["mentioned_only"] }), "low");
  }
  // mentioned_only 不是"未知"：isUnknownRole 哨兵集合不扩张，但 isPanMentionRole 覆盖两者
  assert.equal(isUnknownRole("mentioned_only"), false);
  assert.equal(isPanMentionRole("mentioned_only"), true);
  assert.equal(isPanMentionRole("unknown"), true);
  assert.equal(isPanMentionRole("债务人"), false);
  assert.equal(isTargetRoleUnknown(["mentioned_only", "unknown"]), true);
  assert.equal(isTargetRoleUnknown(["mentioned_only", "actor"]), false);
  assert.equal(isTargetRoleUnknown([]), true);
});

await test("classifySignal: 常规类型、unknown 与未识别类型分级", () => {
  const normalTypes = [
    "strategic_cooperation", "investment", "product_launch", "business_strategy",
    "dividend", "disclosure", "company_establishment", "policy_announcement",
    "unknown", "future_unseen_type",
  ];
  for (const eventType of normalTypes) {
    assert.equal(classifySignal({ eventType, participantCount: 2, targetRoles: ["unknown"] }), "normal", `${eventType} 小范围应为 normal`);
    assert.equal(classifySignal({ eventType, participantCount: 6, targetRoles: ["合作方"] }), "normal", `${eventType} 明确角色应为 normal`);
    assert.equal(classifySignal({ eventType, participantCount: 5, targetRoles: ["unknown"] }), "low", `${eventType} 泛提及应为 low`);
  }
});

await test("classifySignal: meeting 与 non_financial 恒定为 low", () => {
  assert.equal(LOW_NOISE_EVENT_TYPES.size, 2);
  for (const eventType of LOW_NOISE_EVENT_TYPES) {
    assert.equal(classifySignal({ eventType, participantCount: 1, targetRoles: ["主办方"] }), "low");
    assert.equal(classifySignal({ eventType, participantCount: 0, targetRoles: [] }), "low");
  }
});

await test("countDistinctParticipants 去重与 highestSignalLevel / isRealtimePushAllowed", () => {
  const count = countDistinctParticipants([
    { entity_id: "ent_1", mention: "公司A" },
    { entity_id: "ent_1", mention: "公司A简称" },
    { entity_id: null, mention: "未解析 公司" },
    { entity_id: null, mention: "未解析公司" },
    { entity_id: null, mention: "未解析·公司" },
  ]);
  assert.equal(count, 2, "同 entity_id 或规范化后相同的 mention 不应虚增参与方数");
  assert.equal(highestSignalLevel(["low", "normal", "low"]), "normal");
  assert.equal(highestSignalLevel(["low", "high", "normal"]), "high");
  assert.equal(highestSignalLevel(["low"]), "low");
  assert.equal(isRealtimePushAllowed("low"), false);
  assert.equal(isRealtimePushAllowed("normal"), true);
  assert.equal(isRealtimePushAllowed("high"), true);
});

// ─── 2. V11 迁移回填与 relink 重算 ───

await test("V10 升级至 V11 自动回填 signal_level 且幂等", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  // 手动执行 V1..V10，构造旧版数据库
  const shim: IntelligenceDatabase = {
    path: ":memory:",
    raw,
    exec(sql: string) { raw.exec(sql); },
    prepare(sql: string) { return raw.prepare(sql); },
    get<T>(sql: string, ...params: unknown[]) { return raw.prepare(sql).get(...(params as never[])) as T | undefined; },
    all<T>(sql: string, ...params: unknown[]) { return raw.prepare(sql).all(...(params as never[])) as T[]; },
    run(sql: string, ...params: unknown[]) { raw.prepare(sql).run(...(params as never[])); },
    transaction<T>(fn: () => T): T {
      raw.exec("BEGIN");
      try {
        const res = fn();
        raw.exec("COMMIT");
        return res;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
    close() { raw.close(); },
  };
  shim.exec("CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (const m of MIGRATIONS.filter((x) => x.version <= 10)) {
    shim.transaction(() => {
      shim.exec(m.sql);
      m.backfill?.(shim);
      shim.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
  assert.equal(shim.get<{ user_version: number }>("PRAGMA user_version")?.user_version, 10);

  // 写入 V10 存量数据：1 个 high，1 个 normal，1 个 low(泛提及)，1 个 indirect(high)
  const iso = new Date(now).toISOString();
  shim.run("INSERT INTO entities (id, kg_entity_id, canonical_name, resolution_status, created_at, updated_at) VALUES ('e1','kg1','甲公司','verified',?,?)", iso, iso);
  shim.run("INSERT INTO entities (id, kg_entity_id, canonical_name, resolution_status, created_at, updated_at) VALUES ('e2','kg2','乙供应商','verified',?,?)", iso, iso);
  shim.run("INSERT INTO events (ku_id, event_type, summary, description, first_seen_at, updated_at) VALUES ('ku_h','debt_default','违约','违约',?,?)", now, now);
  shim.run("INSERT INTO events (ku_id, event_type, summary, description, first_seen_at, updated_at) VALUES ('ku_n','strategic_cooperation','合作','合作',?,?)", now, now);
  shim.run("INSERT INTO events (ku_id, event_type, summary, description, first_seen_at, updated_at) VALUES ('ku_l','financial_performance','盘点','十家业绩汇总',?,?)", now, now);
  shim.run("INSERT INTO events (ku_id, event_type, summary, description, first_seen_at, updated_at) VALUES ('ku_ind','sanction','供应商被罚','供应商被罚',?,?)", now, now);

  shim.run("INSERT INTO event_entities (ku_id, entity_id, mention, role, resolved) VALUES ('ku_h','e1','甲公司','债务人',1)");
  shim.run("INSERT INTO event_entities (ku_id, entity_id, mention, role, resolved) VALUES ('ku_n','e1','甲公司','合作方',1)");
  for (let i = 1; i <= 5; i += 1) {
    shim.run("INSERT INTO event_entities (ku_id, entity_id, mention, role, resolved) VALUES ('ku_l',?,?,'unknown',?)", i === 1 ? "e1" : null, `公司${i}`, i === 1 ? 1 : 0);
  }
  shim.run("INSERT INTO event_entities (ku_id, entity_id, mention, role, resolved) VALUES ('ku_ind','e2','乙供应商','被处罚方',1)");

  shim.run("INSERT INTO relations (id, from_id, to_id, type, verification_status, updated_at) VALUES ('rel_1','e2','e1','supplier','explicit',?)", now);
  shim.run("INSERT INTO intelligence_items (id, target_entity_id, event_id, kind, title, summary, relevance_reason, impact_status, created_at, updated_at) VALUES ('item_h','e1','ku_h','direct','h','h','r','unknown',?,?)", now, now);
  shim.run("INSERT INTO intelligence_items (id, target_entity_id, event_id, kind, title, summary, relevance_reason, impact_status, created_at, updated_at) VALUES ('item_n','e1','ku_n','direct','n','n','r','unknown',?,?)", now, now);
  shim.run("INSERT INTO intelligence_items (id, target_entity_id, event_id, kind, title, summary, relevance_reason, impact_status, created_at, updated_at) VALUES ('item_l','e1','ku_l','direct','l','l','r','unknown',?,?)", now, now);
  shim.run("INSERT INTO intelligence_items (id, target_entity_id, event_id, kind, title, summary, relevance_reason, impact_status, created_at, updated_at) VALUES ('item_ind','e1','ku_ind','indirect','ind','ind','r','potential',?,?)", now, now);
  shim.run("INSERT INTO intelligence_paths (item_id, relation_id, position) VALUES ('item_ind','rel_1',0)");

  // 执行迁移至最新版本（含 V11 signal_level 回填）
  const latestVersion = MIGRATIONS[MIGRATIONS.length - 1].version;
  runMigrations(shim);
  assert.equal(shim.get<{ user_version: number }>("PRAGMA user_version")?.user_version, latestVersion);
  assert.equal(shim.get<{ signal_level: string }>("SELECT signal_level FROM intelligence_items WHERE id='item_h'")?.signal_level, "high");
  assert.equal(shim.get<{ signal_level: string }>("SELECT signal_level FROM intelligence_items WHERE id='item_n'")?.signal_level, "normal");
  assert.equal(shim.get<{ signal_level: string }>("SELECT signal_level FROM intelligence_items WHERE id='item_l'")?.signal_level, "low");
  assert.equal(shim.get<{ signal_level: string }>("SELECT signal_level FROM intelligence_items WHERE id='item_ind'")?.signal_level, "high");

  // 重复执行幂等
  runMigrations(shim);
  assert.equal(shim.get<{ user_version: number }>("PRAGMA user_version")?.user_version, latestVersion);
  shim.close();
});

await test("实体后建触发 relinkEventParticipants 后自动重算 signal_level", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  // 先建实体和事件，但事件里该实体尚未解析 entity_id（仅 mention + 明确角色），另有 4 个其他参与方（共 5 个）
  const target = ensureEntity(db, { kg_entity_id: "kg_late", canonical_name: "后建科技", aliases: [] }, now);
  upsertEvent(db, {
    ku_id: "ku_relink", event_type: "regulatory_action", summary: "监管点名", description: "监管点名",
    event_time: "2026-12-29T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_relink", { mention: "后建简称", entity_id: null, role: "被监管方", resolved: false });
  for (let i = 1; i <= 4; i += 1) {
    upsertEventParticipant(db, "ku_relink", { mention: `陪跑${i}`, entity_id: null, role: "unknown", resolved: false });
  }
  const created = upsertIntelligenceItem(db, {
    target_entity_id: target.id, event_id: "ku_relink", kind: "direct",
    title: "监管点名", summary: "监管点名", relevance_reason: "测试",
  }, now);
  // 此时 target 在 event_entities 中还没匹配上 entity_id -> targetRoles=[] & count=5 -> low
  assert.equal(getItemRow(db, created.id)?.signal_level, "low");

  // 为实体补充别名 "后建简称"，触发 relinkEventParticipants -> 重算为 high
  ensureEntity(db, { kg_entity_id: "kg_late", canonical_name: "后建科技", aliases: ["后建简称"] }, now + 1000);
  relinkEventParticipants(db, target.id);
  assert.equal(getItemRow(db, created.id)?.signal_level, "high");
  db.close();
});

// ─── 3. 多维筛选、LIKE 转义、游标分页与分诊状态写操作 ───

await test("多维筛选、hidden_low_count、LIKE 转义与多页游标稳定", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const userId = "u_triage";
  const a = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "宁德时代新能源科技股份有限公司" }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "比亚迪股份有限公司" }, now);
  const unwatched = ensureEntity(db, { kg_entity_id: "kg_u", canonical_name: "未关注公司" }, now);
  insertWatch(db, userId, a.id, { notify_direct: true, notify_indirect: true }, now, null, "宁德时代");
  insertWatch(db, userId, b.id, { notify_direct: true, notify_indirect: true }, now, null, "比亚迪");

  const seedItem = (opts: {
    ku: string; entity: typeof a; eventType: string; title: string; summary: string; desc?: string;
    time: string; panMention?: boolean; createdOffset?: number;
  }) => {
    upsertEvent(db, {
      ku_id: opts.ku, event_type: opts.eventType, summary: opts.summary, description: opts.desc ?? opts.summary,
      event_time: opts.time, published_at: null, cluster_id: null, source_name: "财联社", source_url: null, payload: null,
    }, now + (opts.createdOffset ?? 0));
    upsertEventParticipant(db, opts.ku, {
      mention: opts.entity.canonical_name, entity_id: opts.entity.id,
      role: opts.panMention ? "unknown" : "主体", resolved: true,
    });
    if (opts.panMention) {
      for (let i = 1; i <= 4; i += 1) {
        upsertEventParticipant(db, opts.ku, { mention: `泛提及${opts.ku}_${i}`, role: "unknown" });
      }
    }
    return upsertIntelligenceItem(db, {
      target_entity_id: opts.entity.id, event_id: opts.ku, kind: "direct",
      title: opts.title, summary: opts.summary, relevance_reason: "直连",
    }, now + (opts.createdOffset ?? 0)).id;
  };

  const idRisk = seedItem({ ku: "ku_1", entity: a, eventType: "regulatory_action", title: "100%_合规监管问询", summary: "监管函_详情", time: "2026-12-29T10:00:00Z", createdOffset: 10 });
  const idCapital = seedItem({ ku: "ku_2", entity: a, eventType: "restructuring", title: "并购重组进展", summary: "收购上下游资产", time: "2026-12-28T10:00:00Z", createdOffset: 20 });
  const idEarnings = seedItem({ ku: "ku_3", entity: b, eventType: "financial_performance", title: "三季报业绩预告", summary: "营收增长", time: "2026-12-27T10:00:00Z", createdOffset: 30 });
  const idBusiness = seedItem({ ku: "ku_4", entity: b, eventType: "strategic_cooperation", title: "达成战略合作", summary: "签署框架协议", time: "2026-12-26T10:00:00Z", createdOffset: 40 });
  const idPersonnel = seedItem({ ku: "ku_5", entity: a, eventType: "executive_change", title: "董事长辞任公告", summary: "高管变动详情", desc: "反斜杠\\与单引号'测试", time: "2026-12-25T10:00:00Z", createdOffset: 50 });
  const idLow = seedItem({ ku: "ku_6", entity: a, eventType: "financial_performance", title: "板块十只股业绩盘点", summary: "大盘盘点", time: "2026-12-24T10:00:00Z", panMention: true, createdOffset: 60 });

  // 默认隐藏 low，返回 hidden_low_count = 1
  const def = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in def);
  assert.equal(def.response.items.length, 5);
  assert.equal(def.response.hidden_low_count, 1);
  assert.ok(!def.response.items.some((x) => x.id === idLow));

  // hideLow = false 展开全部 6 条，hidden_low_count = 0
  const expanded = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, hideLow: false, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in expanded);
  assert.equal(expanded.response.items.length, 6);
  assert.equal(expanded.response.hidden_low_count, 0);
  assert.equal(expanded.response.items.find((x) => x.id === idLow)?.signal_level, "low");

  // signalLevels = ["high"] 忽略 hideLow，仅返回 4 条 high（不含 normal 的 idBusiness 与 low 的 idLow）
  const highOnly = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, {
    kind: null, signalLevels: ["high"], hideLow: false, unreadOnly: false, cursor: null, limit: 20,
  });
  assert.ok("response" in highOnly);
  assert.equal(highOnly.response.items.length, 4);
  assert.ok(highOnly.response.items.every((x) => x.signal_level === "high"));
  assert.ok(!highOnly.response.items.some((x) => x.id === idBusiness || x.id === idLow));

  // entityId 筛选 + 未关注实体返回空
  const onlyB = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { entityId: b.id, kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in onlyB);
  assert.deepEqual(onlyB.response.items.map((x) => x.id), [idEarnings, idBusiness]);
  const onlyUnwatched = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { entityId: unwatched.id, kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in onlyUnwatched);
  assert.equal(onlyUnwatched.response.items.length, 0);

  // 5 个 topic 精确映射
  const checkTopic = (topic: "risk" | "capital" | "earnings" | "business" | "personnel", expectedId: string) => {
    const res = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { topics: [topic], kind: null, unreadOnly: false, cursor: null, limit: 20 });
    assert.ok("response" in res);
    assert.deepEqual(res.response.items.map((x) => x.id), [expectedId], `topic=${topic}`);
  };
  checkTopic("risk", idRisk);
  checkTopic("capital", idCapital);
  checkTopic("earnings", idEarnings);
  checkTopic("business", idBusiness);
  checkTopic("personnel", idPersonnel);

  // q 关键词 + escapeLike（% _ \ '）
  assert.equal(escapeLike("100%_a\\b"), "100\\%\\_a\\\\b");
  const qPct = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { q: "100%_", kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in qPct);
  assert.deepEqual(qPct.response.items.map((x) => x.id), [idRisk], "含 % 和 _ 的关键词不得触发全表通配");
  const qSlashQuote = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { q: "\\与单引号'", kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in qSlashQuote);
  assert.deepEqual(qSlashQuote.response.items.map((x) => x.id), [idPersonnel]);
  const qDisplayName = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { q: "宁德时代", kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in qDisplayName);
  assert.equal(qDisplayName.response.items.length, 3);

  // 游标分页（limit=2，遍历 3 页共 5 条，不重不漏）
  const collected: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const res = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor, limit: 2 });
    assert.ok("response" in res);
    collected.push(...res.response.items.map((x) => x.id));
    cursor = res.response.next_cursor;
    if (!cursor) break;
  }
  assert.deepEqual(collected, [idRisk, idCapital, idEarnings, idBusiness, idPersonnel]);

  // 非法游标返回 error
  const badCursor = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: "not-valid", limit: 20 });
  assert.ok("error" in badCursor);

  db.close();
});

await test("hidden_low_count: 跨公司同事件一高一低时不重复计入隐藏弱提及", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const userId = "u_cross_low";
  const a = ensureEntity(db, { kg_entity_id: "kg_ca", canonical_name: "核心主体A" }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_cb", canonical_name: "陪跑公司B" }, now);
  insertWatch(db, userId, a.id, { notify_direct: true, notify_indirect: true }, now);
  insertWatch(db, userId, b.id, { notify_direct: true, notify_indirect: true }, now);

  // 同一事件 5 家参与方：A 角色明确（high），B 角色 unknown（low）
  upsertEvent(db, {
    ku_id: "ku_cross", event_type: "restructuring", summary: "跨公司并购", description: "跨公司并购",
    event_time: "2026-12-29T10:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_cross", { mention: "核心主体A", entity_id: a.id, role: "收购方", resolved: true });
  upsertEventParticipant(db, "ku_cross", { mention: "陪跑公司B", entity_id: b.id, role: "unknown", resolved: true });
  for (let i = 1; i <= 3; i += 1) {
    upsertEventParticipant(db, "ku_cross", { mention: `其他${i}`, role: "unknown" });
  }
  upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_cross", kind: "direct",
    title: "跨公司并购", summary: "跨公司并购", relevance_reason: "A",
  }, now);
  upsertIntelligenceItem(db, {
    target_entity_id: b.id, event_id: "ku_cross", kind: "direct",
    title: "跨公司并购", summary: "跨公司并购", relevance_reason: "B",
  }, now);

  // 全局视角：卡片已通过 A(high) 呈现，不应报告 hidden_low_count = 1
  const all = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in all);
  assert.equal(all.response.items.length, 1);
  assert.equal(all.response.items[0].signal_level, "high");
  assert.equal(all.response.hidden_low_count, 0);

  // 单看公司 B 视角：B 对该事件是 low，列表为空且 hidden_low_count = 1
  const onlyB = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, {
    entityId: b.id, kind: null, unreadOnly: false, cursor: null, limit: 20,
  });
  assert.ok("response" in onlyB);
  assert.equal(onlyB.response.items.length, 0);
  assert.equal(onlyB.response.hidden_low_count, 1);

  db.close();
});

await test("单条标已读/标未读（含基线前历史条目）、忽略/撤销、兄弟联动与未读数口径", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const userId = "u_state";
  const a = ensureEntity(db, { kg_entity_id: "kg_sa", canonical_name: "甲A" }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_sb", canonical_name: "乙B" }, now);
  // 设基线为 now + 5000，构造一条早于基线的历史条目
  const baselineIso = new Date(now + 5000).toISOString();
  insertWatch(db, userId, a.id, { notify_direct: true, notify_indirect: true }, now + 5000, baselineIso);
  insertWatch(db, userId, b.id, { notify_direct: true, notify_indirect: true }, now + 5000, baselineIso);

  // 1) 基线前历史条目（high）
  upsertEvent(db, {
    ku_id: "ku_old", event_type: "debt_default", summary: "历史违约", description: "历史违约",
    event_time: "2026-12-20T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_old", { mention: "甲A", entity_id: a.id, role: "债务人", resolved: true });
  const oldId = upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_old", kind: "direct",
    title: "历史违约", summary: "历史违约", relevance_reason: "直连",
  }, now).id;

  // 2) 基线后双公司共享事件（normal，测试兄弟联动）
  upsertEvent(db, {
    ku_id: "ku_shared", event_type: "strategic_cooperation", summary: "甲乙合作", description: "甲乙合作",
    event_time: "2026-12-29T00:00:00Z", published_at: null, cluster_id: "cl_shared", source_name: null, source_url: null, payload: null,
  }, now + 10_000);
  upsertEventParticipant(db, "ku_shared", { mention: "甲A", entity_id: a.id, role: "合作方", resolved: true });
  upsertEventParticipant(db, "ku_shared", { mention: "乙B", entity_id: b.id, role: "合作方", resolved: true });
  const sharedA = upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_shared", kind: "direct",
    title: "甲乙合作", summary: "甲乙合作", relevance_reason: "直连A",
  }, now + 10_000).id;
  const sharedB = upsertIntelligenceItem(db, {
    target_entity_id: b.id, event_id: "ku_shared", kind: "direct",
    title: "甲乙合作", summary: "甲乙合作", relevance_reason: "直连B",
  }, now + 10_000).id;

  // 3) 基线后弱提及（low）
  upsertEvent(db, {
    ku_id: "ku_low", event_type: "meeting", summary: "峰会", description: "同场参会",
    event_time: "2026-12-28T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now + 10_000);
  upsertEventParticipant(db, "ku_low", { mention: "甲A", entity_id: a.id, role: "参会方", resolved: true });
  upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_low", kind: "direct",
    title: "峰会", summary: "同场参会", relevance_reason: "直连",
  }, now + 10_000);

  // 初始：oldId 早于基线算已读；sharedA/B 合并为 1 条未读 normal；ku_low 是 low 不计入默认未读数
  const initBreakdown = getUnreadBreakdown(db, userId);
  assert.deepEqual(initBreakdown, { count: 1, high_count: 0, low_count: 1 });
  assert.equal(getUnreadCount(db, userId, true), 2);
  assert.equal(unreadByEntity(db, userId).get(a.id), 1);

  // 对基线前历史条目点「标为未读」：manual_unread = 1 生效
  const unreadRes = markUnread(db, userId, oldId);
  assert.ok(unreadRes);
  assert.equal(unreadRes.read_at, null);
  assert.equal(unreadRes.unread_count, 2);
  assert.deepEqual(getUnreadBreakdown(db, userId), { count: 2, high_count: 1, low_count: 1 });
  const unreadFeed = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: true, cursor: null, limit: 20 });
  assert.ok("response" in unreadFeed);
  assert.ok(unreadFeed.response.items.some((x) => x.id === oldId && x.read_at === null));

  // 先收藏 sharedA，再忽略 sharedA（不传原因），再补充原因 pan_mention
  assert.equal(setSaved(db, userId, sharedA, true, now + 11_000), true);
  const dis1 = dismiss(db, userId, sharedA, undefined, now + 12_000);
  assert.ok(dis1);
  assert.equal(dis1.dismiss_reason, null);
  assert.equal(dis1.unread_count, 1, "忽略应同步作用于兄弟条目 sharedB，未读数降为 1");

  const dis2 = dismiss(db, userId, sharedA, "pan_mention", now + 13_000);
  assert.ok(dis2);
  assert.equal(dis2.dismissed_at, dis1.dismissed_at, "重复忽略保留原 dismissed_at");
  assert.equal(dis2.dismiss_reason, "pan_mention", "显式传原因时更新 dismiss_reason");

  // 忽略后退出情报流，但不影响收藏与证据查看
  const afterDismissFeed = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in afterDismissFeed);
  assert.ok(!afterDismissFeed.response.items.some((x) => x.id === sharedA || x.id === sharedB));
  const saved = getSaved(db, userId, null, 20);
  assert.ok("items" in saved);
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0].dismissed_at, dis1.dismissed_at);
  const ev = getEvidence(db, userId, sharedA, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in ev);
  assert.equal(ev.evidence.item.dismiss_reason, "pan_mention");

  // 撤销忽略：恢复到情报流且未读数恢复
  const undis = undismiss(db, userId, sharedA);
  assert.ok(undis);
  assert.equal(undis.dismissed_at, null);
  assert.equal(undis.unread_count, 2);

  // markReadDetailed + markAllRead
  const readRes = markReadDetailed(db, userId, sharedA, now + 14_000);
  assert.ok(readRes);
  assert.equal(readRes.unread_count, 1);
  const marked = markAllRead(db, userId, now + 15_000);
  assert.ok(marked >= 1);
  assert.equal(getUnreadCount(db, userId), 0);
  assert.equal(getUnreadCount(db, userId, true), 0);

  db.close();
});

// ─── 3b. #72 mentioned_only 目标的条目分级、默认隐藏与证据页角色 ───

await test("#72 mentioned_only 目标：直连与间接条目均按泛提及降为 low 并默认隐藏；同事件核心角色主体仍为 high；证据页保留参与方角色", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const userId = "u_mention";
  const mentioned = ensureEntity(db, { kg_entity_id: "kg_m_target", canonical_name: "被顺带提及公司" }, now);
  const core = ensureEntity(db, { kg_entity_id: "kg_m_core", canonical_name: "核心主体公司" }, now);
  const actor = ensureEntity(db, { kg_entity_id: "kg_m_actor", canonical_name: "出事方公司" }, now);
  insertWatch(db, userId, mentioned.id, { notify_direct: true, notify_indirect: true }, now);
  insertWatch(db, userId, core.id, { notify_direct: true, notify_indirect: true }, now);
  upsertEvent(db, {
    ku_id: "ku_m_1", event_type: "debt_default", summary: "某盘点：十家公司债务情况", description: "盘点",
    event_time: "2026-12-29T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  // 目标 A 为 mentioned_only、目标 B 为 target（核心角色）、出事方为 actor，再加 3 个 unknown 陪跑 → 独立参与方 6 个
  upsertEventParticipant(db, "ku_m_1", { mention: "被顺带提及公司", entity_id: mentioned.id, role: "mentioned_only", resolved: true });
  upsertEventParticipant(db, "ku_m_1", { mention: "核心主体公司", entity_id: core.id, role: "target", resolved: true });
  upsertEventParticipant(db, "ku_m_1", { mention: "出事方公司", entity_id: actor.id, role: "actor", resolved: true });
  for (let i = 1; i <= 3; i += 1) upsertEventParticipant(db, "ku_m_1", { mention: `陪跑${i}`, role: "unknown" });

  const directMentioned = upsertIntelligenceItem(db, { target_entity_id: mentioned.id, event_id: "ku_m_1", kind: "direct", title: "t", summary: "s", relevance_reason: "r" }, now);
  const directCore = upsertIntelligenceItem(db, { target_entity_id: core.id, event_id: "ku_m_1", kind: "direct", title: "t", summary: "s", relevance_reason: "r" }, now);
  assert.equal(getItemRow(db, directMentioned.id)?.signal_level, "low", "mentioned_only 目标 + >=5 参与方 → low");
  assert.equal(getItemRow(db, directCore.id)?.signal_level, "high", "同事件核心角色主体不降级");

  // 间接条目：关联方（actor）出事 → 按关联方角色分级，仍为 high
  const relationId = upsertRelation(db, { from_id: actor.id, to_id: mentioned.id, type: "supplier", verification_status: "explicit" } as never, now);
  const indirect = upsertIntelligenceItem(db, {
    target_entity_id: mentioned.id, event_id: "ku_m_1", kind: "indirect", title: "i", summary: "s", relevance_reason: "r", actor_entity_id: actor.id,
  }, now);
  attachPath(db, indirect.id, relationId, 0);
  assert.equal(getItemRow(db, indirect.id)?.signal_level, "high", "间接条目按关联方角色（actor）分级");

  // 默认隐藏 low：核心主体的 1 条 high 仍呈现；同事件已有 high / direct 条目，按既有规则不重复计入 hidden_low_count，间接条目被 direct 压制
  const def = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in def);
  assert.deepEqual(def.response.items.map((x) => x.id), [directCore.id]);
  assert.equal(def.response.hidden_low_count, 0, "同事件一高一低不重复计入隐藏弱提及");
  assert.ok(!def.response.items.some((x) => x.id === directMentioned.id));
  assert.ok(!def.response.items.some((x) => x.id === indirect.id));
  const expanded = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, hideLow: false, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in expanded);
  // 展开后同一事件仍是一张卡：卡片等级取组内最高（high），low 条目本身在库中保持 low
  assert.equal(expanded.response.items.length, 1);
  assert.equal(expanded.response.items[0]?.signal_level, "high");
  assert.equal(getItemRow(db, directMentioned.id)?.signal_level, "low");

  // 纯泛提及事件（只有 mentioned_only 目标 + 4 个 unknown = 5 个参与方）→ low 且计入 hidden_low_count
  upsertEvent(db, {
    ku_id: "ku_m_2", event_type: "debt_default", summary: "行业债务盘点", description: "盘点",
    event_time: "2026-12-28T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_m_2", { mention: "被顺带提及公司", entity_id: mentioned.id, role: "mentioned_only", resolved: true });
  for (let i = 1; i <= 4; i += 1) upsertEventParticipant(db, "ku_m_2", { mention: `盘点${i}`, role: "unknown" });
  const pureLow = upsertIntelligenceItem(db, { target_entity_id: mentioned.id, event_id: "ku_m_2", kind: "direct", title: "t2", summary: "s2", relevance_reason: "r" }, now);
  assert.equal(getItemRow(db, pureLow.id)?.signal_level, "low");
  const def2 = getFeed(db, userId, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in def2);
  assert.equal(def2.response.hidden_low_count, 1);
  assert.ok(!def2.response.items.some((x) => x.id === pureLow.id));
  // 4 个参与方（去掉一个 unknown）未达阈值 → 恢复 high
  db.run("DELETE FROM event_entities WHERE ku_id = ? AND mention = ?", "ku_m_2", "盘点4");
  assert.equal(recomputeSignalLevelForItem(db, pureLow.id), "high");

  // 证据页参与方保留上游角色文字（mentioned_only 原样返回，由前端映射为"仅提及"）
  const evidence = getEvidence(db, userId, directMentioned.id, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in evidence);
  const roles = evidence.evidence.event.participants.map((p) => `${p.mention}:${p.role ?? ""}`);
  assert.ok(roles.includes("被顺带提及公司:mentioned_only"));
  assert.ok(roles.includes("出事方公司:actor"));
  assert.deepEqual(evidence.evidence.item.feedback, [], "未提交反馈时回显空数组");
  // 同一主体多个角色去重后只保留首个位置（展示折叠）
  upsertEventParticipant(db, "ku_m_1", { mention: "出事方公司（重复）", entity_id: actor.id, role: "mentioned_only", resolved: true });
  const collapsed = getEvidence(db, userId, directMentioned.id, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in collapsed);
  assert.equal(collapsed.evidence.event.participants.filter((p) => p.mention.includes("出事方公司")).length, 1, "同一实体重复参与方折叠为一条");
  db.close();
});

// ─── 4. 公司档案事件游标分页与类型/主题筛选 ───

await test("getEntityEvents: 35 条事件突破 30 条上限、同事件双角色去重、类型与主题筛选", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const entity = ensureEntity(db, { kg_entity_id: "kg_ent_ev", canonical_name: "大事件公司" }, now);

  for (let i = 1; i <= 35; i += 1) {
    const ku = `ku:ev_${String(i).padStart(2, "0")}`; // 故意含冒号验证游标按首个冒号分割
    const eventType = i <= 10 ? "regulatory_action" : i <= 20 ? "restructuring" : "strategic_cooperation";
    const ts = new Date(now - i * 3_600_000).toISOString();
    upsertEvent(db, {
      ku_id: ku, event_type: eventType, summary: `事件 ${i}`, description: `描述 ${i}`,
      event_time: ts, published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
    }, now);
    upsertEventParticipant(db, ku, { mention: "大事件公司", entity_id: entity.id, role: "主体", resolved: true });
    if (i === 1) {
      // 同事件同实体双角色，验证不产生重复行
      upsertEventParticipant(db, ku, { mention: "大事件公司", entity_id: entity.id, role: "当事方", resolved: true });
    }
  }

  // listEventsForEntity 也去重
  assert.equal(listEventsForEntity(db, entity.id, 50).length, 35);

  // 游标分 3 页（limit=15 -> 15 + 15 + 5 = 35）
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  while (true) {
    const res = getEntityEvents(db, entity.id, { limit: 15, cursor });
    assert.ok("response" in res);
    assert.equal(res.response.total_count, 35);
    assert.deepEqual(res.response.available_event_types, ["regulatory_action", "restructuring", "strategic_cooperation"]);
    for (const ev of res.response.items) {
      assert.ok(!seen.has(ev.ku_id), `重复事件 ${ev.ku_id}`);
      seen.add(ev.ku_id);
      if (ev.event_type === "regulatory_action" || ev.event_type === "restructuring") {
        assert.equal(ev.signal_level, "high");
      } else {
        assert.equal(ev.signal_level, "normal");
      }
    }
    pages += 1;
    cursor = res.response.next_cursor;
    if (!cursor) break;
  }
  assert.equal(pages, 3);
  assert.equal(seen.size, 35);

  // topic=risk 精确命中 10 条
  const riskOnly = getEntityEvents(db, entity.id, { limit: 20, cursor: null, topics: ["risk"] });
  assert.ok("response" in riskOnly);
  assert.equal(riskOnly.response.total_count, 10);
  assert.equal(riskOnly.response.items.length, 10);

  // event_type 与 topic 交集为空 -> 返回 0 条但保留 available_event_types
  const emptyIntersect = getEntityEvents(db, entity.id, {
    limit: 20, cursor: null, topics: ["risk"], eventTypes: ["restructuring"],
  });
  assert.ok("response" in emptyIntersect);
  assert.equal(emptyIntersect.response.total_count, 0);
  assert.equal(emptyIntersect.response.items.length, 0);
  assert.equal(emptyIntersect.response.available_event_types.length, 3);

  // 非法游标返回 error
  const bad = getEntityEvents(db, entity.id, { limit: 20, cursor: "bad_cursor" });
  assert.ok("error" in bad);

  db.close();
});

// ─── 5. HTTP 路由集成校验（400 参数校验 + 新端点响应） ───

function mockReq(method: string, url: string, body?: unknown): IncomingMessage {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  return Object.assign(stream, { method, url, headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
}

function mockRes(): { res: ServerResponse; status: () => number; json: () => Record<string, unknown> } {
  let code = 0;
  let body = "";
  const res = {
    writeHead(s: number) { code = s; return this; },
    end(chunk?: string | Buffer) { if (chunk) body += String(chunk); },
  } as unknown as ServerResponse;
  return { res, status: () => code, json: () => JSON.parse(body || "{}") as Record<string, unknown> };
}

await test("HTTP 路由: /feed 参数校验、DELETE /read、POST/DELETE /dismiss 与 /entities/:id/events", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const mod: IntelligenceModule = {
    enabled: true,
    available: true,
    config: DEFAULT_INTELLIGENCE_CONFIG,
    db,
    gateway: null,
    scheduler: null,
    message: "",
  };
  const userId = "u_http";
  const ent = ensureEntity(db, { kg_entity_id: "kg_http", canonical_name: "路由测试公司" }, now);
  insertWatch(db, userId, ent.id, { notify_direct: true, notify_indirect: true }, now);
  upsertEvent(db, {
    ku_id: "ku_http_1", event_type: "debt_default", summary: "债券违约", description: "债券违约",
    event_time: "2026-12-29T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_http_1", { mention: "路由测试公司", entity_id: ent.id, role: "债务人", resolved: true });
  const itemId = upsertIntelligenceItem(db, {
    target_entity_id: ent.id, event_id: "ku_http_1", kind: "direct",
    title: "债券违约", summary: "债券违约", relevance_reason: "直连",
  }, now).id;

  const call = async (method: string, url: string, body?: unknown) => {
    const r = mockRes();
    const handled = await handleIntelligenceRequest(mockReq(method, url, body), r.res, userId, mod);
    assert.equal(handled, true);
    return { status: r.status(), json: r.json() };
  };

  assert.equal((await call("GET", "/api/account/feed?topic=invalid")).status, 400);
  assert.equal((await call("GET", "/api/account/feed?signal_level=urgent")).status, 400);
  assert.equal((await call("GET", "/api/account/feed?hide_low=maybe")).status, 400);
  assert.equal((await call("GET", `/api/account/feed?q=${"a".repeat(101)}`)).status, 400);
  assert.equal((await call("GET", "/api/account/feed?cursor=broken")).status, 400);

  // #72 搜索：过长（> 100 码点）/ 过短查询返回 400 与明确错误码，不发请求
  const tooLong = await call("GET", `/api/account/entities/search?q=${encodeURIComponent("a".repeat(101))}`);
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.json.code, "query_too_long");
  const tooShort = await call("GET", "/api/account/entities/search?q=%20%E5%AE%81%20");
  assert.equal(tooShort.status, 400);
  assert.equal(tooShort.json.code, "query_too_short");
  // 恰好 100 码点通过校验（无 Sync / 无图谱 → 空结果 200）
  const boundary = await call("GET", `/api/account/entities/search?q=${encodeURIComponent("a".repeat(100))}`);
  assert.equal(boundary.status, 200);

  const unread0 = await call("GET", "/api/account/feed/unread-count");
  assert.equal(unread0.status, 200);
  assert.deepEqual(unread0.json, { count: 1, high_count: 1, low_count: 0 });

  const read1 = await call("POST", `/api/account/feed/${itemId}/read`);
  assert.equal(read1.status, 200);
  assert.equal(read1.json.unread_count, 0);

  const unread1 = await call("DELETE", `/api/account/feed/${itemId}/read`);
  assert.equal(unread1.status, 200);
  assert.equal(unread1.json.read_at, null);
  assert.equal(unread1.json.unread_count, 1);

  assert.equal((await call("POST", `/api/account/feed/${itemId}/dismiss`, { reason: "bad_reason" })).status, 400);
  const dis = await call("POST", `/api/account/feed/${itemId}/dismiss`, { reason: "not_interested" });
  assert.equal(dis.status, 200);
  assert.equal(dis.json.dismiss_reason, "not_interested");
  assert.equal(dis.json.unread_count, 0);

  const undis = await call("DELETE", `/api/account/feed/${itemId}/dismiss`);
  assert.equal(undis.status, 200);
  assert.equal(undis.json.dismissed_at, null);
  assert.equal(undis.json.unread_count, 1);

  assert.equal((await call("GET", `/api/account/entities/${ent.id}/events?topic=bad`)).status, 400);
  assert.equal((await call("GET", `/api/account/entities/${ent.id}/events?event_type=,,,`)).status, 400);
  const entEv = await call("GET", `/api/account/entities/${ent.id}/events?limit=10`);
  assert.equal(entEv.status, 200);
  assert.equal(entEv.json.total_count, 1);
  assert.equal(entEv.json.next_cursor, null);

  db.close();
});

// ─── 6. 前端纯函数（URL 筛选往返与展示标签） ───

await test("前端纯函数: URL 筛选往返无损、默认值不污染 URL、标签完整", () => {
  assert.equal(serializeFeedFilterParams(DEFAULT_FEED_FILTERS), "");
  assert.equal(hasActiveFeedFilters(DEFAULT_FEED_FILTERS), false);
  assert.deepEqual(parseFeedFilterParams(""), DEFAULT_FEED_FILTERS);

  const custom = {
    entityId: "ent_123",
    topic: "risk" as const,
    kind: "direct" as const,
    highOnly: true,
    hideLow: true,
    unreadOnly: true,
    q: "监管",
  };
  const qs = serializeFeedFilterParams(custom);
  assert.ok(qs.includes("entity=ent_123"));
  assert.ok(qs.includes("topic=risk"));
  assert.ok(qs.includes("level=high"));
  assert.ok(!qs.includes("hide_low=0"));
  assert.deepEqual(parseFeedFilterParams(qs), custom);
  assert.equal(hasActiveFeedFilters(custom), true);

  // highOnly 与 hide_low=0 冲突时以 highOnly 为准（强制 hideLow=true）
  const parsedConflict = parseFeedFilterParams("level=high&hide_low=0&topic=invalid");
  assert.equal(parsedConflict.highOnly, true);
  assert.equal(parsedConflict.hideLow, true);
  assert.equal(parsedConflict.topic, null);

  // 展开弱提及
  const showLow = { ...DEFAULT_FEED_FILTERS, hideLow: false };
  assert.equal(serializeFeedFilterParams(showLow), "hide_low=0");
  assert.deepEqual(parseFeedFilterParams("hide_low=0"), showLow);

  // 标签完整性
  assert.equal(signalLevelPresentation("high").label, "重点异动");
  assert.equal(signalLevelPresentation("normal").label, "常规动态");
  assert.equal(signalLevelPresentation("low").label, "弱相关提及");
  assert.equal(FEED_TOPICS.length, 5);
  assert.equal(DISMISS_REASONS.length, 3);
});

if (failures.length > 0) {
  console.error(`失败 ${failures.length} / ${passed + failures.length}:`);
  for (const f of failures) console.error(`\n- ${f}`);
  process.exit(1);
}
console.log(`intelligence-signal-triage.test.ts 全部通过（${passed} 项）`);
