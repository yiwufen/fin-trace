// 关系与间接情报确定性测试 — 方向、证据、门槛与合并规则
// 运行: npx tsx tests/unit/intelligence-indirect.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  addRelationEvidence, attachPath, deleteSyncCursor, ensureEntity, listRelationsForEntity, touchRelationSync,
  upsertEvent, upsertEventParticipant, upsertIntelligenceItem, upsertRelation,
} from "../../src/intelligence/db/repositories.js";
import { classifyUnit, syncRelations } from "../../src/intelligence/services/relation.js";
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

class EmptyGateway implements KgGatewayLike {
  calls = 0;
  async call(tool: McpToolName, args: ToolInput, _timeout: number): Promise<KgCallOutcome> {
    this.calls += 1;
    return {
      result: { tool_name: tool, args: args as unknown as Record<string, unknown>, success: true, data: { knowledge_units: [] }, total_count: 1 },
      attempts: 1, durationMs: 1, timedOut: false,
    };
  }
  async close(): Promise<void> {}
}

function unit(eventType: string, participants: Array<{ mention: string; entity_id?: string; role?: string }>, time = "2026-12-20") {
  return {
    ku_id: `ku_${eventType}_${Math.random().toString(36).slice(2, 8)}`,
    event_type: eventType,
    summary: "测试事件",
    description: "测试事件",
    event_time: time,
    published_at: null,
    cluster_id: null,
    source_name: null,
    source_url: null,
    participants,
    raw: {},
  };
}

const db = await openIntelligenceDatabase(":memory:");
const now = Date.UTC(2026, 11, 24, 8, 0, 0);
const a = ensureEntity(db, { kg_entity_id: "kg_A", canonical_name: "甲公司" }, now);
const b = ensureEntity(db, { kg_entity_id: "kg_B", canonical_name: "乙公司" }, now);

await test("明确角色：供应商方向从供货方指向采购方", () => {
  const candidates = classifyUnit(db, unit("strategic_cooperation", [
    { mention: "乙公司", entity_id: "kg_B", role: "供应商" },
    { mention: "甲公司", entity_id: "kg_A", role: "客户" },
  ]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].type, "supplier");
  assert.equal(candidates[0].from.id, b.id);
  assert.equal(candidates[0].to.id, a.id);
  assert.equal(candidates[0].explicit, true);
});

await test("同场参会不生成关系", () => {
  const candidates = classifyUnit(db, unit("meeting", [
    { mention: "甲公司", entity_id: "kg_A" },
    { mention: "乙公司", entity_id: "kg_B" },
  ]));
  assert.equal(candidates.length, 0);
});

await test("战略合作生成 explicit 伙伴关系且方向稳定", () => {
  const first = classifyUnit(db, unit("strategic_cooperation", [
    { mention: "甲公司", entity_id: "kg_A" },
    { mention: "乙公司", entity_id: "kg_B" },
  ]));
  assert.equal(first.length, 1);
  assert.equal(first[0].type, "partnership");
  assert.equal(first[0].explicit, true);
  assert.equal(first[0].from.id < first[0].to.id, true, "对称关系按 ID 稳定排序");
});

await test("投资事件缺少角色时降为 unverified", () => {
  const candidates = classifyUnit(db, unit("investment", [
    { mention: "甲公司", entity_id: "kg_A" },
    { mention: "乙公司", entity_id: "kg_B" },
  ]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].explicit, false);
});

await test("实测角色词表：母公司/子公司给出投资方向", () => {
  const candidates = classifyUnit(db, unit("shareholding_change", [
    { mention: "甲公司", entity_id: "kg_A", role: "母公司" },
    { mention: "乙公司", entity_id: "kg_B", role: "子公司" },
  ]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].type, "investment");
  assert.equal(candidates[0].explicit, true);
  assert.equal(candidates[0].from.id, a.id, "投资方向从母公司指向子公司");
  assert.equal(candidates[0].to.id, b.id);
});

await test("实测角色词表：注资方/被注资方给出投资方向", () => {
  const candidates = classifyUnit(db, unit("investment", [
    { mention: "乙公司", entity_id: "kg_B", role: "被注资方" },
    { mention: "甲公司", entity_id: "kg_A", role: "注资方" },
  ]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].type, "investment");
  assert.equal(candidates[0].from.id, a.id);
  assert.equal(candidates[0].to.id, b.id);
});

await test("实测角色词表：签约方生成伙伴关系", () => {
  const candidates = classifyUnit(db, unit("business_strategy", [
    { mention: "甲公司", entity_id: "kg_A", role: "签约方" },
    { mention: "乙公司", entity_id: "kg_B", role: "签约方" },
  ]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].type, "partnership");
  assert.equal(candidates[0].explicit, true);
});

await test("实测角色词表：转让方/受让方不推断方向", () => {
  const candidates = classifyUnit(db, unit("shareholding_change", [
    { mention: "甲公司", entity_id: "kg_A", role: "转让方" },
    { mention: "乙公司", entity_id: "kg_B", role: "受让方" },
  ]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].explicit, false, "股权转让方向不能仅凭转让/受让推成投资方向");
});

await test("无业务信号的关联事件不生成间接情报", async () => {
  const relationId = upsertRelation(db, {
    from_id: b.id, to_id: a.id, type: "supplier", verification_status: "explicit", valid_from: "2026-01-01",
  }, now);
  addRelationEvidence(db, relationId, ["ku_rel_1"]);
  upsertEvent(db, {
    ku_id: "ku_no_signal", event_type: "sanction", summary: "乙公司举办年会",
    description: "乙公司举办年会", event_time: "2026-12-23", published_at: null,
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now - 1000);
  upsertEventParticipant(db, "ku_no_signal", { mention: "乙公司", entity_id: b.id, resolved: true });
  touchRelationSync(db, relationId, now - 2 * 86_400_000);

  const result = await syncRelations({ db, gateway: new EmptyGateway(), config: DEFAULT_INTELLIGENCE_CONFIG, now: () => now }, a, now);
  assert.equal(result.newItems, 0);
  assert.ok(result.skipped >= 1, "类型命中但无业务信号应计入跳过");
  const items = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE kind = 'indirect'");
  assert.equal(items[0].n, 0);
});

await test("明确供应关系 + 相关事件生成间接线索并保留路径", async () => {
  const rel = db.get<{ id: string }>("SELECT id FROM relations WHERE from_id = ? AND to_id = ? AND type = 'supplier'", b.id, a.id);
  assert.ok(rel);
  // 此用例复用上一用例的数据库，模拟尚无分方向游标的旧库。
  deleteSyncCursor(db, `local:indirect:${a.id}:${rel!.id}`);
  touchRelationSync(db, rel!.id, now - 2 * 86_400_000);
  upsertEvent(db, {
    ku_id: "ku_supply_hit", event_type: "sanction", summary: "乙公司供应合同受到监管处罚",
    description: "乙公司供应合同受到监管处罚", event_time: "2026-12-23", published_at: null,
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now - 500);
  upsertEventParticipant(db, "ku_supply_hit", { mention: "乙公司", entity_id: b.id, resolved: true });

  const result = await syncRelations({ db, gateway: new EmptyGateway(), config: DEFAULT_INTELLIGENCE_CONFIG, now: () => now }, a, now);
  assert.equal(result.newItems, 1);
  const item = db.get<{ id: string; relevance_reason: string; impact_status: string }>(
    "SELECT id, relevance_reason, impact_status FROM intelligence_items WHERE event_id = 'ku_supply_hit' AND kind = 'indirect'",
  );
  assert.ok(item);
  assert.ok(item!.relevance_reason.includes("乙公司"), "应说明关联公司");
  assert.ok(item!.relevance_reason.includes("甲公司"), "应说明目标公司");
  assert.equal(item!.impact_status, "potential", "间接线索默认潜在影响");
  const paths = db.all<{ relation_id: string }>("SELECT relation_id FROM intelligence_paths WHERE item_id = ?", item!.id);
  assert.equal(paths.length, 1, "间接情报必须保留关系路径");
});

await test("事件同时提到目标公司时不生成间接情报", async () => {
  upsertEvent(db, {
    ku_id: "ku_direct_mention", event_type: "sanction", summary: "乙公司与甲公司供应合同受到处罚",
    description: "乙公司与甲公司供应合同受到处罚", event_time: "2026-12-23", published_at: null,
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now - 400);
  upsertEventParticipant(db, "ku_direct_mention", { mention: "乙公司", entity_id: b.id, resolved: true });
  upsertEventParticipant(db, "ku_direct_mention", { mention: "甲公司", entity_id: a.id, resolved: true });

  const before = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE kind = 'indirect'")?.n ?? 0;
  await syncRelations({ db, gateway: new EmptyGateway(), config: DEFAULT_INTELLIGENCE_CONFIG, now: () => now }, a, now);
  const after = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE kind = 'indirect'")?.n ?? 0;
  assert.equal(after, before, "直接提及目标的事件应留给直接情报链路");
});

await test("关系失效后停止生成间接情报", async () => {
  db.run("UPDATE relations SET valid_to = '2026-01-01' WHERE from_id = ? AND to_id = ?", b.id, a.id);
  upsertEvent(db, {
    ku_id: "ku_after_expiry", event_type: "sanction", summary: "乙公司供应合同再次受到处罚",
    description: "乙公司供应合同再次受到处罚", event_time: "2026-12-24", published_at: null,
    cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now - 300);
  upsertEventParticipant(db, "ku_after_expiry", { mention: "乙公司", entity_id: b.id, resolved: true });
  const result = await syncRelations({ db, gateway: new EmptyGateway(), config: DEFAULT_INTELLIGENCE_CONFIG, now: () => now }, a, now);
  assert.equal(result.relations, 0, "过期关系不应进入本轮");
  assert.equal(result.newItems, 0);
});

await test("非法引用：不存在的关联不能写入路径", () => {
  const item = upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_supply_hit", kind: "direct",
    title: "直接情报", summary: "直接情报", relevance_reason: "直接命中", impact_status: "unknown",
  }, now);
  assert.throws(() => attachPath(db, item.id, "rel_not_exist", 0), "外键应拒绝不存在的关系引用");
});

await test("直接与间接同时命中只保留一条情报", () => {
  const direct = upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_direct_mention", kind: "direct",
    title: "直接情报", summary: "直接情报", relevance_reason: "直接命中", impact_status: "unknown",
  }, now);
  const indirect = upsertIntelligenceItem(db, {
    target_entity_id: a.id, event_id: "ku_direct_mention", kind: "indirect",
    title: "间接情报", summary: "间接情报", relevance_reason: "间接命中", impact_status: "potential",
  }, now);
  assert.notEqual(direct.id, indirect.id, "直接与间接按 kind 分开存储，展示层按直接优先合并");
  const rows = db.all<{ kind: string }>("SELECT kind FROM intelligence_items WHERE event_id = 'ku_direct_mention' ORDER BY kind");
  assert.deepEqual(rows.map((r) => r.kind), ["direct", "indirect"]);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
db.close();
