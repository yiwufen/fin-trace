// fin-trace#69 批量粘贴导入自选股解析器、并发限流与 50 家上限单测
// 运行: npx tsx tests/unit/intelligence-watchlist-batch.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { ensureEntity, insertWatch } from "../../src/intelligence/db/repositories.js";
import { resolveIntelligenceConfig } from "../../src/intelligence/config.js";
import {
  commitBatchWatchlist, parseBatchWatchInput, resolveBatchWatchlist,
} from "../../src/intelligence/services/watchlist-batch.js";
import { clearEntitySearchCache } from "../../src/intelligence/kg/entity-resolver.js";
import type { KgGatewayLike } from "../../src/intelligence/kg/gateway.js";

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

// 1. parseBatchWatchInput 分隔符、序号、代码格式、去重与 50 条截断
await test("parseBatchWatchInput 支持混合分隔符、序号前缀、代码规范化与去重截断", () => {
  const input = [
    "1. 宁德时代, 比亚迪，贵州茅台",
    "2、600519.SH 00700.HK; SH600519",
    "- 腾讯控股\tApple Inc.",
    "宁德时代",
    "a",
  ].join("\n");

  const parsed = parseBatchWatchInput(input);
  assert.equal(parsed.tokens.length, 7);
  assert.deepEqual(parsed.tokens.map((t) => t.raw), [
    "宁德时代", "比亚迪", "贵州茅台", "600519.SH", "00700.HK", "腾讯控股", "Apple Inc.",
  ]);
  assert.equal(parsed.duplicate_count, 2);
  assert.deepEqual(parsed.invalid_inputs, ["a"]);

  const codeItem = parsed.tokens.find((t) => t.raw === "600519.SH");
  assert.equal(codeItem?.normalizedCode, "600519");
  const hkItem = parsed.tokens.find((t) => t.raw === "00700.HK");
  assert.equal(hkItem?.normalizedCode, "00700");

  // 超过 50 条截断
  const sixty = Array.from({ length: 60 }, (_, i) => `测试公司${i + 1}`).join("\n");
  const truncated = parseBatchWatchInput(sixty);
  assert.equal(truncated.tokens.length, 50);
  assert.equal(truncated.truncated_count, 10);
});

// 2. 批量解析四类状态与并发上限 <= 4 验证
await test("resolveBatchWatchlist 分类（matched/already_watched/ambiguous/not_found）且并发不超过 4", async () => {
  clearEntitySearchCache();
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const eCatl = ensureEntity(db, { kg_entity_id: "kg_catl", canonical_name: "宁德时代", entity_type: "Company" });
  const eWatched = ensureEntity(db, { kg_entity_id: "kg_byd", canonical_name: "比亚迪", entity_type: "Company" });
  ensureEntity(db, { kg_entity_id: "kg_dup_1", canonical_name: "长城科技股份", entity_type: "Company", aliases: ["长城"] });
  ensureEntity(db, { kg_entity_id: "kg_dup_2", canonical_name: "长城汽车集团", entity_type: "Company", aliases: ["长城"] });

  insertWatch(db, "u1", eWatched.id, { notify_direct: true, notify_indirect: true });

  let inFlight = 0;
  let maxInFlight = 0;
  const gateway: KgGatewayLike = {
    async call(_tool, args) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      const entities = (args.entities as string[]) ?? [];
      const q = entities[0] ?? "";
      if (q.startsWith("未知公司")) {
        return { result: { tool_name: "lookup", args, success: true, data: { entities: [] }, total_count: 0 }, durationMs: 15 };
      }
      return { result: { tool_name: "lookup", args, success: true, data: { entities: [] }, total_count: 0 }, durationMs: 15 };
    },
    async close() {},
  };

  const text = [
    "宁德时代",
    "比亚迪",
    "长城",
    "未知公司1",
    "未知公司2",
    "未知公司3",
    "未知公司4",
    "未知公司5",
    "未知公司6",
  ].join("\n");

  const res = await resolveBatchWatchlist({ db, gateway, config }, "u1", text);
  assert.equal(res.remaining_quota, 49, "默认关注上限应已提升至 50");
  assert.ok(maxInFlight <= 4, `并发上限应 <= 4，实测 ${maxInFlight}`);

  const byRaw = new Map(res.items.map((item) => [item.raw, item] as const));
  assert.equal(byRaw.get("宁德时代")?.status, "matched");
  assert.equal(byRaw.get("宁德时代")?.matched_entity?.id, eCatl.id);
  assert.equal(byRaw.get("比亚迪")?.status, "already_watched");
  assert.equal(byRaw.get("长城")?.status, "ambiguous");
  assert.equal(byRaw.get("长城")?.candidates?.length, 2);
  assert.equal(byRaw.get("未知公司1")?.status, "not_found");
  db.close();
});

// 3. 批量提交部分成功（剩余名额不足时前 N 家成功、超出项返回 limit_reached）与 50 上限
await test("commitBatchWatchlist 支持部分成功与新上限 50", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({ limits: { watchlist_per_user: 3 } });

  const entities = Array.from({ length: 5 }, (_, i) =>
    ensureEntity(db, { kg_entity_id: `kg_c${i}`, canonical_name: `公司${i}`, entity_type: "Company" }),
  );
  // 预先关注 1 家，剩余名额 2 家
  insertWatch(db, "u1", entities[0].id, { notify_direct: true, notify_indirect: true });

  const result = commitBatchWatchlist(db, "u1", config, [
    { entity_id: entities[0].id }, // already_watched
    { entity_id: entities[1].id }, // added (1/2)
    { entity_id: entities[2].id }, // added (2/2)
    { entity_id: entities[3].id }, // limit_reached
    { entity_id: entities[4].id }, // limit_reached
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.already_watched.length, 1);
  assert.equal(result.added.length, 2);
  assert.equal(result.failed.length, 2);
  assert.equal(result.failed[0].code, "limit_reached");
  assert.equal(result.count, 3);
  assert.equal(result.remaining, 0);

  // 验证默认配置上限为 50
  const defaultCfg = resolveIntelligenceConfig(undefined);
  assert.equal(defaultCfg.limits.watchlist_per_user, 50);
  assert.equal(defaultCfg.limits.relations_per_entity, 15);
  db.close();
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
