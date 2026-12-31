// fin-trace#69 批量粘贴导入自选股解析器、并发限流与 50 家上限单测
// 运行: npx tsx tests/unit/intelligence-watchlist-batch.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { ensureEntity, insertWatch, listWatches } from "../../src/intelligence/db/repositories.js";
import { resolveIntelligenceConfig } from "../../src/intelligence/config.js";
import {
  commitBatchWatchlist, extractStockCode, extractStockIdentity, parseBatchWatchInput, resolveBatchWatchlist,
} from "../../src/intelligence/services/watchlist-batch.js";
import { clearEntitySearchCache } from "../../src/intelligence/kg/entity-resolver.js";
import type { KgGatewayLike } from "../../src/intelligence/kg/gateway.js";
import { SyncClientError, type SyncEntitySearchClientLike, type SyncEntitySearchItem, type SyncEntitySearchParams } from "../../src/intelligence/kg/sync-client.js";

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

// 4. #72 代码身份解析：显式交易所生成完整 secid（保留前导零），东财 secid 格式，裸代码传原始数字，BJ 不生成 secid
await test("extractStockIdentity：SH/SZ/HK 显式格式、东财 secid 与裸代码的身份解析", () => {
  assert.deepEqual(extractStockIdentity("600519.SH"), { code: "600519", exchange: "SH", secid: "1.600519" });
  assert.deepEqual(extractStockIdentity("SH600519"), { code: "600519", exchange: "SH", secid: "1.600519" });
  assert.deepEqual(extractStockIdentity("000001.SZ"), { code: "000001", exchange: "SZ", secid: "0.000001" });
  assert.deepEqual(extractStockIdentity("00700.HK"), { code: "00700", exchange: "HK", secid: "116.00700" });
  assert.deepEqual(extractStockIdentity("0.000725"), { code: "000725", exchange: "SZ", secid: "0.000725" });
  assert.deepEqual(extractStockIdentity("1.600519"), { code: "600519", exchange: "SH", secid: "1.600519" });
  assert.deepEqual(extractStockIdentity("116.00710"), { code: "00710", exchange: "HK", secid: "116.00710" });
  // 裸代码保留原始数字，不推断交易所；前导零不丢
  assert.deepEqual(extractStockIdentity("000725"), { code: "000725", exchange: null, secid: null });
  assert.deepEqual(extractStockIdentity("00700"), { code: "00700", exchange: null, secid: null });
  // BJ 显式格式仍走旧链路，不生成 secid
  assert.deepEqual(extractStockIdentity("BJ430047"), { code: "430047", exchange: "BJ", secid: null });
  // 非法长度与格式
  assert.equal(extractStockIdentity("116.600519"), null, "港股须 5 位");
  assert.equal(extractStockIdentity("0.00700"), null, "沪深须 6 位");
  assert.equal(extractStockIdentity("2.600519"), null, "只接受 0 / 1 / 116 市场");
  assert.equal(extractStockIdentity("贵州茅台"), null);
  // 兼容旧调用
  assert.equal(extractStockCode("600519.SH"), "600519");
  assert.equal(extractStockCode("0.000725"), "000725");
  // 序号前缀 "1." 后跟空白才剥，东财 secid 0.000725 不受影响；600519.SH 与 1.600519 同码被折叠为重复
  const parsed = parseBatchWatchInput("1. 京东方\n0.000725 1.600519 600519.SH 116.00710 BJ430047");
  assert.deepEqual(parsed.tokens.map((t) => [t.raw, t.normalizedCode, t.secid, t.exchange]), [
    ["京东方", null, null, null],
    ["0.000725", "000725", "0.000725", "SZ"],
    ["1.600519", "600519", "1.600519", "SH"],
    ["116.00710", "00710", "116.00710", "HK"],
    ["BJ430047", "430047", null, "BJ"],
  ]);
  assert.equal(parsed.duplicate_count, 1);
});

// 5. #72 Sync 代码 / 名称解析：严格 secid / symbol 命中自动 matched，多候选手选，无严格命中不自动代选
function syncItem(overrides: Partial<SyncEntitySearchItem> & { entity_id: string; canonical_name: string }): SyncEntitySearchItem {
  return {
    short_name: null, display_name: "", secid: null, symbol: null, market: null, entity_type: "Company", aliases: [],
    identifiers: {}, is_listed: false, ku_count: 1, match_reason: "canonical_exact", score: 100, ...overrides,
  };
}

function syncStub(respond: (q: string, params: SyncEntitySearchParams) => SyncEntitySearchItem[]) {
  const stub = {
    calls: [] as string[],
    async searchEntities(params: SyncEntitySearchParams) {
      stub.calls.push(params.q);
      const items = respond(params.q, params);
      return { query: params.q, items, count: items.length, total: items.length, limit: params.limit ?? null, offset: 0, has_more: false, corpus_version: 1 };
    },
    isConfigured: () => true,
    isEntitySearchAvailable: () => true,
  };
  return stub;
}

const BOE = (reason: SyncEntitySearchItem["match_reason"], overrides: Partial<SyncEntitySearchItem> = {}) => syncItem({
  entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", short_name: "京东方A",
  secid: "0.000725", symbol: "000725", market: 0, is_listed: true, match_reason: reason, ...overrides,
});
const MOUTAI = (reason: SyncEntitySearchItem["match_reason"]) => syncItem({
  entity_id: "kg_moutai", canonical_name: "贵州茅台酒股份有限公司", short_name: "贵州茅台",
  secid: "1.600519", symbol: "600519", market: 1, is_listed: true, match_reason: reason,
});
const TENCENT = syncItem({
  entity_id: "kg_tencent", canonical_name: "腾讯控股有限公司", short_name: "腾讯控股",
  secid: "116.00700", symbol: "00700", market: 116, is_listed: true, match_reason: "secid_exact",
});
const TESLA = syncItem({
  entity_id: "kg_tesla", canonical_name: "Tesla, Inc.", short_name: "Tesla", aliases: ["TSLA"],
  secid: null, symbol: null, market: null, is_listed: false, match_reason: "alias_exact",
});

const CORPUS: Array<(q: string) => SyncEntitySearchItem[]> = [
  // 显式完整码 / 东财 secid：按 secid 严格命中
  (q) => (q === "0.000725" ? [BOE("secid_exact")] : []),
  (q) => (q === "1.600519" ? [MOUTAI("secid_exact")] : []),
  (q) => (q === "116.00700" ? [TENCENT] : []),
  // 裸码：同一 symbol 对应两个有效候选时给手选，不自动代选
  (q) => (q === "000002" ? [
    syncItem({ entity_id: "kg_wanzi_a", canonical_name: "万科A", short_name: "万科A", secid: "0.000002", symbol: "000002", market: 0, is_listed: true, match_reason: "identifier_exact" }),
    syncItem({ entity_id: "kg_wanzi_b", canonical_name: "万科B", short_name: "万科B", secid: "0.000002", symbol: "000002", market: 0, is_listed: true, match_reason: "identifier_exact" }),
  ] : []),
  // 名称：京东方 → 唯一精确；Tesla / TSLA → 唯一精确（未上市）；长城 → 两个精确同名
  (q) => (q === "京东方" ? [BOE("short_name_exact")] : []),
  (q) => (["Tesla", "TSLA"].includes(q) ? [TESLA] : []),
  (q) => (q === "长城" ? [
    syncItem({ entity_id: "kg_gw_a", canonical_name: "长城科技股份", match_reason: "alias_exact" }),
    syncItem({ entity_id: "kg_gw_b", canonical_name: "长城汽车集团", match_reason: "alias_exact" }),
  ] : []),
  // 近似命中不自动代选：查询"平安银行"只返回 prefix_match 的候选
  (q) => (q === "平安银行" ? [syncItem({ entity_id: "kg_pingan", canonical_name: "中国平安", match_reason: "prefix_match" })] : []),
];

await test("resolveBatchWatchlist（Sync）：交易所代码 / 东财 secid / 裸代码 / 名称的严格命中、多候选手选与 not_found；预览 id 与提交 id 一致", async () => {
  clearEntitySearchCache();
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const stub = syncStub((q) => CORPUS.flatMap((rule) => rule(q)));
  const gateway: KgGatewayLike = {
    async call() { throw new Error("Sync 可用时代码解析不应调用 MCP"); },
    async close() {},
  };
  let marketSearches = 0;
  const market = { async search() { marketSearches += 1; return null; } };

  const text = [
    "0.000725", "600519.SH", "116.00700", "1.600519", "000002", "京东方", "Tesla", "TSLA", "长城", "平安银行", "不存在的公司",
  ].join("\n");
  const res = await resolveBatchWatchlist({ db, gateway, config, market, syncClient: stub as SyncEntitySearchClientLike }, "u_sync", text);
  const byRaw = new Map(res.items.map((item) => [item.raw, item] as const));

  // 东财 secid 与显式交易所代码：secid_exact 自动 matched
  assert.equal(byRaw.get("0.000725")?.status, "matched");
  assert.equal(byRaw.get("0.000725")?.matched_entity?.kg_entity_id, "kg_boe");
  assert.equal(byRaw.get("0.000725")?.matched_entity?.secid, "0.000725");
  assert.equal(byRaw.get("600519.SH")?.status, "matched", "显式 SH 格式按完整 secid 1.600519 严格命中");
  assert.equal(byRaw.get("600519.SH")?.matched_entity?.kg_entity_id, "kg_moutai");
  assert.equal(byRaw.get("116.00700")?.status, "matched", "港股 5 位代码按完整 secid 严格命中");
  assert.equal(byRaw.get("116.00700")?.matched_entity?.kg_entity_id, "kg_tencent");
  // 有交易所的代码先按交易所生成完整 secid（保留前导零）；显式格式不以原始词条查询
  assert.ok(stub.calls.includes("1.600519") && stub.calls.includes("0.000725") && stub.calls.includes("116.00700"), stub.calls.join(","));
  assert.ok(!stub.calls.includes("600519.SH"));
  // 代码去重仍按归一数字：600519.SH 与 1.600519 同码，后者被折叠为重复，不再查询
  assert.ok(!byRaw.has("1.600519"));
  assert.equal(res.duplicate_count, 1);
  // 裸代码传原始数字（前导零保留）；同一代码多个有效候选 → 手选，不自动代选
  assert.ok(stub.calls.includes("000002"));
  assert.equal(byRaw.get("000002")?.status, "ambiguous");
  assert.equal(byRaw.get("000002")?.candidates?.length, 2);
  assert.equal(byRaw.get("000002")?.matched_entity, undefined);
  // 名称：唯一精确且无歧义的可关注主体自动 matched（Tesla 未上市仍可关注，三元组为 null）
  assert.equal(byRaw.get("京东方")?.status, "matched");
  assert.equal(byRaw.get("京东方")?.matched_entity?.short_name, "京东方A");
  assert.equal(byRaw.get("Tesla")?.status, "matched");
  assert.equal(byRaw.get("TSLA")?.status, "matched");
  assert.equal(byRaw.get("TSLA")?.matched_entity?.kg_entity_id, "kg_tesla");
  assert.equal(byRaw.get("TSLA")?.matched_entity?.subscribable, true);
  assert.equal(byRaw.get("TSLA")?.matched_entity?.secid, null);
  assert.equal(byRaw.get("TSLA")?.matched_entity?.is_listed, false);
  // 多候选给手选
  assert.equal(byRaw.get("长城")?.status, "ambiguous");
  assert.equal(byRaw.get("长城")?.candidates?.length, 2);
  // 无严格命中：允许手选近似候选且不自动代选
  assert.equal(byRaw.get("平安银行")?.status, "ambiguous");
  assert.equal(byRaw.get("平安银行")?.candidates?.[0]?.kg_entity_id, "kg_pingan");
  assert.equal(byRaw.get("平安银行")?.matched_entity, undefined);
  // 空结果为 not_found
  assert.equal(byRaw.get("不存在的公司")?.status, "not_found");
  // Sync 可用时不走旧的"代码 → 行情名称"链路，也不调用 MCP
  assert.equal(marketSearches, 0);
  // 预览 id 与提交 id 一致：预览返回的 matched_entity.id 可直接提交关注
  const previewIds = res.items.filter((item) => item.status === "matched").map((item) => item.matched_entity!.id);
  const commit = commitBatchWatchlist(db, "u_sync", config, res.items.filter((item) => item.status === "matched").map((item) => ({ entity_id: item.matched_entity!.id, query: item.raw })));
  assert.equal(commit.ok, true);
  assert.deepEqual(commit.added.map((entry) => entry.entity_id).sort(), [...new Set(previewIds)].sort());
  assert.equal(commit.failed.length, 0);
  // 关注显示名优先用主数据短名
  assert.equal(listWatches(db, "u_sync").find((w) => w.display_name === "京东方A")?.entity_id, byRaw.get("京东方")?.matched_entity?.id);
  db.close();
});

await test("resolveBatchWatchlist（Sync 不可用）：BJ 显式格式与冷却 / 未配置仍走旧链路，不访问 Sync", async () => {
  clearEntitySearchCache();
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const stub = syncStub(() => [BOE("secid_exact")]);
  const gateway: KgGatewayLike = {
    async call(_tool, args) {
      const q = ((args.entities as string[]) ?? [])[0] ?? "";
      const id = `kg_legacy_${q}`;
      return { result: { tool_name: "lookup", args, success: true, data: { entities: [{ entity_id: id, canonical_name: q, entity_type: "Company", aliases: [] }] }, total_count: 1 }, durationMs: 1 };
    },
    async close() {},
  };
  // 冷却中：所有词条走旧链路，Sync 零调用
  const cooling = { ...stub, isEntitySearchAvailable: () => false };
  const res = await resolveBatchWatchlist({ db, gateway, config, syncClient: cooling as SyncEntitySearchClientLike }, "u_legacy", "京东方\n600519.SH");
  assert.equal(stub.calls.length, 0, "冷却中不访问 Sync");
  assert.equal(res.items[0]?.status, "matched");
  assert.ok(res.items[0]?.matched_entity?.kg_entity_id.startsWith("kg_legacy_"));
  // Sync 可用但 BJ 显式格式仍走旧链路
  const bj = await resolveBatchWatchlist({ db, gateway, config, syncClient: stub as SyncEntitySearchClientLike }, "u_legacy", "BJ430047\n0.000725");
  assert.deepEqual(stub.calls, ["0.000725"], "BJ 格式不访问 Sync，东财 secid 走 Sync");
  assert.notEqual(bj.items[0]?.status, undefined);
  assert.equal(bj.items[1]?.status, "matched");
  assert.equal(bj.items[1]?.matched_entity?.kg_entity_id, "kg_boe");
  db.close();
});

// 6. P1-2 修复：解析阶段按完整身份去重，显式交易所不丢
await test("P1-2 修复：000001 / 000001.SH / 000001.SZ 是三条不同约束各自保留；同一 secid 的不同写法（SZ000001 / 000001.SZ、SH600519 / 600519.SH）折叠", () => {
  const parsed = parseBatchWatchInput("000001\n000001.SH\n000001.SZ\nSZ000001\n1.000001\n000001\nSH600519\n600519.SH\nBJ430047\n430047");
  assert.deepEqual(parsed.tokens.map((t) => [t.raw, t.secid, t.exchange]), [
    ["000001", null, null],
    ["000001.SH", "1.000001", "SH"],
    ["000001.SZ", "0.000001", "SZ"],
    ["SH600519", "1.600519", "SH"],
    ["BJ430047", null, "BJ"],
    ["430047", null, null],
  ]);
  assert.equal(parsed.duplicate_count, 4, "SZ000001、1.000001、第二个 000001、600519.SH 为重复");
  // 既有断言仍成立：600519.SH 与 1.600519 同 secid 折叠
  assert.equal(parseBatchWatchInput("600519.SH 1.600519").duplicate_count, 1);
});

// 7. P1-2 修复：Sync 不可用时显式交易所的代码全程只认同 secid 的主体
await test("P1-2 修复（Sync 不可用）：显式交易所只命中同 secid 的本地主体；同数字跨交易所的裸码给手选；相反市场的行情单项不自动预选", async () => {
  clearEntitySearchCache();
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const pingan = ensureEntity(db, { kg_entity_id: "kg_pingan", canonical_name: "平安银行股份有限公司", entity_type: "Company", aliases: ["平安银行"], secid: "0.000001", marketName: "平安银行" });
  const shCompany = ensureEntity(db, { kg_entity_id: "kg_sh_000001", canonical_name: "浦发银行股份有限公司", entity_type: "Company", aliases: ["浦发银行"], secid: "1.000001", marketName: "浦发银行" });
  assert.equal(pingan.id !== shCompany.id, true);
  const stub = syncStub(() => []);
  const cooling = { ...stub, isEntitySearchAvailable: () => false };
  const gateway: KgGatewayLike = {
    async call(_tool, args) {
      return { result: { tool_name: "lookup", args, success: true, data: { entities: [] }, total_count: 0 }, durationMs: 1 };
    },
    async close() {},
  };
  let marketSearches = 0;
  const market = {
    async search(code: string) {
      marketSearches += 1;
      return [
        { secid: "0.000001", symbol: "000001", code, name: "平安银行" },
        { secid: "1.000001", symbol: "000001", code, name: "浦发银行" },
      ];
    },
  };
  const res = await resolveBatchWatchlist({ db, gateway, config, market, syncClient: cooling as SyncEntitySearchClientLike }, "u_p12", "000001.SZ\n000001.SH\n000001\n1.000001\nSZ000001");
  const byRaw = new Map(res.items.map((item) => [item.raw, item as const]));
  assert.equal(stub.calls.length, 0, "冷却中不访问 Sync");
  // 显式 SZ 按完整 secid 命中深圳主体，显式 SH 命中上海主体，二者不互相串
  assert.equal(byRaw.get("000001.SZ")?.status, "matched");
  assert.equal(byRaw.get("000001.SZ")?.matched_entity?.kg_entity_id, "kg_pingan");
  assert.equal(byRaw.get("000001.SH")?.status, "matched");
  assert.equal(byRaw.get("000001.SH")?.matched_entity?.kg_entity_id, "kg_sh_000001");
  assert.ok(!byRaw.has("1.000001"), "东财 secid 1.000001 与显式 000001.SH 同身份被折叠");
  assert.ok(!byRaw.has("SZ000001"), "SZ000001 与 000001.SZ 同身份被折叠");
  // 同数字跨交易所的裸码：两个本地主体 → 手选，不自动预选
  assert.equal(byRaw.get("000001")?.status, "ambiguous");
  assert.deepEqual(byRaw.get("000001")?.candidates?.map((c) => c.kg_entity_id).sort(), ["kg_pingan", "kg_sh_000001"]);
  assert.equal(byRaw.get("000001")?.matched_entity, undefined);
  assert.equal(marketSearches, 0, "本地已命中时不查行情");
  db.close();

  // 本地只有深圳主体时输入 000001.SH：行情只返回相反市场的单项 → 不采用、不预选，留给手选 / 报告未找到
  clearEntitySearchCache();
  const onlySz = await openIntelligenceDatabase(":memory:");
  ensureEntity(onlySz, { kg_entity_id: "kg_pingan", canonical_name: "平安银行股份有限公司", entity_type: "Company", aliases: ["平安银行"], secid: "0.000001", marketName: "平安银行" });
  const opposite = await resolveBatchWatchlist({
    db: onlySz, gateway, config, syncClient: cooling as SyncEntitySearchClientLike,
    market: { async search(code: string) { return [{ secid: "0.000001", symbol: "000001", code, name: "平安银行" }]; } },
  }, "u_p12", "000001.SH\n000001.SZ");
  const oppByRaw = new Map(opposite.items.map((item) => [item.raw, item as const]));
  assert.notEqual(oppByRaw.get("000001.SH")?.status, "matched", "相反市场的显式代码不得自动 matched");
  assert.equal(oppByRaw.get("000001.SH")?.matched_entity, undefined);
  assert.ok(["not_found", "ambiguous"].includes(oppByRaw.get("000001.SH")?.status ?? ""), oppByRaw.get("000001.SH")?.status);
  assert.equal(oppByRaw.get("000001.SZ")?.status, "matched", "同市场的显式代码照常命中");
  assert.equal(oppByRaw.get("000001.SZ")?.matched_entity?.kg_entity_id, "kg_pingan");
  onlySz.close();
});

// 8. P2-3 修复：Sync 超时 / 429 后代码词条不再二次探测 Sync，旧分支有界查找只执行一次
await test("P2-3 修复：Sync 超时 / 429 后每个代码词条只请求一次 Sync，降级后的有界查找只执行一次", async () => {
  const cases: Array<[string, SyncClientError]> = [
    ["timeout", new SyncClientError("Sync API 网络异常: timeout", { status: 0, code: "NETWORK_ERROR", retryable: true })],
    ["429", new SyncClientError("Sync API 限流", { status: 429, code: "RATE_LIMITED", retryable: true, retryAfterMs: 1_000 })],
  ];
  for (const [name, error] of cases) {
    clearEntitySearchCache();
    const db = await openIntelligenceDatabase(":memory:");
    const config = resolveIntelligenceConfig({});
    const stub = {
      calls: [] as string[],
      async searchEntities(params: SyncEntitySearchParams) {
        stub.calls.push(params.q);
        throw error;
      },
      isConfigured: () => true,
      isEntitySearchAvailable: () => true,
    };
    const gatewayQueries: string[] = [];
    const gateway: KgGatewayLike = {
      async call(_tool, args) {
        const q = ((args.entities as string[]) ?? [])[0] ?? "";
        gatewayQueries.push(q);
        const entities = q === "贵州茅台"
          ? [{ entity_id: "kg_moutai_legacy", canonical_name: "贵州茅台酒股份有限公司", entity_type: "Company", aliases: ["贵州茅台"], secid: "1.600519" }]
          : [];
        return { result: { tool_name: "lookup", args, success: true, data: { entities }, total_count: entities.length }, durationMs: 1 };
      },
      async close() {},
    };
    // 行情对任何代码只返回贵州茅台（secid 1.600519）；KG 结果带与输入一致的 secid，使本用例同时约束调用次数与交易所身份校验
    const market = { async search() { return [{ secid: "1.600519", symbol: "600519", name: "贵州茅台" }]; } };
    const res = await resolveBatchWatchlist({ db, gateway, config, market, syncClient: stub as SyncEntitySearchClientLike }, "u_p23", "600519.SH\n000001.SZ");
    assert.deepEqual(stub.calls, ["1.600519", "0.000001"], `${name}: 每个代码词条只请求一次 Sync`);
    assert.deepEqual(gatewayQueries, ["贵州茅台", "000001.SZ"], `${name}: 降级后每个词条只做一次有界查找，且不用代码串多做一次`);
    assert.equal(res.items[0]?.status, "matched", name);
    assert.equal(res.items[0]?.matched_entity?.kg_entity_id, "kg_moutai_legacy");
    // 000001.SZ：行情只返回沪市贵州茅台，不采用 → 按原始词条查找无结果 → 未找到
    assert.equal(res.items[1]?.status, "not_found", name);
    assert.equal(res.items[1]?.matched_entity, undefined);
    db.close();
  }
});

// 9. 复核 P1-B：显式交易所约束覆盖最终 KG 自动选择；BJ 不以裸数字命中沪深绑定
await test("复核 P1-B：KG 回退候选绑定相反交易所 → 不预选（无候选则未找到）；无绑定 → 只可手选；绑定一致 → 自动命中；显式 BJ 碰到同数字沪深本地绑定不预选", async () => {
  const config = resolveIntelligenceConfig({});
  /** 网关按查询串返回指定画像；行情返回 null（模拟行情无结果） */
  const run = async (opts: {
    input: string; local: Array<Parameters<typeof ensureEntity>[1]>; kg: (q: string) => Array<Record<string, unknown>>;
    market?: Array<{ secid: string; symbol?: string; code?: string; name: string }>; sync?: "cooling" | "none";
  }) => {
    clearEntitySearchCache();
    const db = await openIntelligenceDatabase(":memory:");
    for (const entity of opts.local) ensureEntity(db, entity);
    const gateway: KgGatewayLike = {
      async call(_tool, args) {
        const q = ((args.entities as string[]) ?? [])[0] ?? "";
        const entities = opts.kg(q);
        return { result: { tool_name: "lookup", args, success: true, data: { entities }, total_count: entities.length }, durationMs: 1 };
      },
      async close() {},
    };
    const stub = syncStub(() => { throw new Error("显式代码的旧分支不应探测 Sync"); });
    const syncClient = opts.sync === "none" ? null : { ...stub, isEntitySearchAvailable: () => false };
    const market = opts.market ? { async search() { return opts.market as Array<{ secid: string; name: string }>; } } : null;
    const res = await resolveBatchWatchlist({ db, gateway, config, market, syncClient: syncClient as SyncEntitySearchClientLike }, "u_r2", opts.input);
    return { db, res, syncCalls: stub.calls.length };
  };
  const pinganProfile = { entity_id: "kg_pingan", canonical_name: "平安银行股份有限公司", entity_type: "Company", aliases: ["平安银行"], secid: "0.000001" };
  const pufaShProfile = { entity_id: "kg_pufa", canonical_name: "浦发银行股份有限公司", entity_type: "Company", aliases: ["浦发银行"], secid: "1.000001" };
  const unboundProfile = { entity_id: "kg_unbound", canonical_name: "平安银行股份有限公司", entity_type: "Company", aliases: ["平安银行"] };

  // a. 行情无结果，KG 唯一返回绑定 0.000001 的深圳主体：输入 000001.SH 不得 matched
  {
    const { db, res, syncCalls } = await run({ input: "000001.SH", local: [], kg: (q) => (q === "000001.SH" ? [pinganProfile] : []) });
    assert.equal(syncCalls, 0);
    assert.equal(res.items[0]?.status, "not_found", "相反交易所的 KG 候选既不预选也不展示");
    assert.equal(res.items[0]?.matched_entity, undefined);
    assert.deepEqual(res.items[0]?.candidates, undefined);
    db.close();
  }
  // b. 行情正确找到 1.000001 浦发银行，但 KG 按简称返回深圳绑定主体 → 不 matched
  {
    const { db, res } = await run({
      input: "000001.SH", local: [], kg: () => [pinganProfile],
      market: [{ secid: "1.000001", symbol: "000001", name: "浦发银行" }],
    });
    assert.equal(res.items[0]?.status, "not_found", "行情中间结果正确也不得让反市场 KG 候选通过");
    assert.equal(res.items[0]?.matched_entity, undefined);
    db.close();
  }
  // c. 行情找到 1.000001 浦发银行，KG 返回绑定 1.000001 的主体 → 自动命中（正向对照）
  {
    const { db, res } = await run({
      input: "000001.SH", local: [], kg: () => [pufaShProfile],
      market: [{ secid: "1.000001", symbol: "000001", name: "浦发银行" }],
    });
    assert.equal(res.items[0]?.status, "matched");
    assert.equal(res.items[0]?.matched_entity?.kg_entity_id, "kg_pufa");
    db.close();
  }
  // d. KG 候选没有行情绑定（市场未知）→ 只可手选，不自动命中
  {
    const { db, res } = await run({ input: "000001.SH", local: [], kg: (q) => (q === "000001.SH" ? [unboundProfile] : []) });
    assert.equal(res.items[0]?.status, "ambiguous", "市场未知的候选留给手选");
    assert.deepEqual(res.items[0]?.candidates?.map((c) => c.kg_entity_id), ["kg_unbound"]);
    assert.equal(res.items[0]?.matched_entity, undefined);
    db.close();
  }
  // e. 本地命中同 secid 主体时 KG 不再参与；本地无命中且 KG 返回带正确 secid 的同数字主体 → matched
  {
    const { db, res } = await run({ input: "000001.SZ", local: [], kg: (q) => (q === "000001.SZ" ? [pinganProfile] : []) });
    assert.equal(res.items[0]?.status, "matched");
    assert.equal(res.items[0]?.matched_entity?.kg_entity_id, "kg_pingan");
    db.close();
  }
  // f. 显式 000001.BJ：本地只有同数字的沪深绑定 0.000001 → 不预选；0.x 市场无法区分深 / 京 → 留作手选
  {
    const { db, res } = await run({
      input: "000001.BJ", local: [{ kg_entity_id: "kg_pingan", canonical_name: "平安银行股份有限公司", entity_type: "Company", aliases: ["平安银行"], secid: "0.000001", marketName: "平安银行" }],
      kg: () => [],
    });
    assert.equal(res.items[0]?.status, "ambiguous", "BJ 不得把裸数字单结果视作已验证");
    assert.equal(res.items[0]?.matched_entity, undefined);
    assert.deepEqual(res.items[0]?.candidates?.map((c) => c.kg_entity_id), ["kg_pingan"], "可手选但不预选");
    db.close();
  }
  // g. 显式 000001.BJ 碰到沪市绑定 1.000001：可断定为其他交易所 → 排除 → 未找到
  {
    const { db, res } = await run({
      input: "000001.BJ", local: [{ kg_entity_id: "kg_pufa", canonical_name: "浦发银行股份有限公司", entity_type: "Company", aliases: ["浦发银行"], secid: "1.000001", marketName: "浦发银行" }],
      kg: () => [],
    });
    assert.equal(res.items[0]?.status, "not_found");
    assert.equal(res.items[0]?.matched_entity, undefined);
    db.close();
  }
  // h. BJ 的 KG 候选带沪深港绑定（1.x）同样不得预选；无绑定的 BJ 候选只可手选
  {
    const { db, res } = await run({ input: "430047.BJ", local: [], kg: () => [pufaShProfile] });
    assert.equal(res.items[0]?.status, "not_found");
    const { db: db2, res: res2 } = await run({ input: "430047.BJ", local: [], kg: () => [unboundProfile] });
    assert.equal(res2.items[0]?.status, "ambiguous");
    assert.equal(res2.items[0]?.matched_entity, undefined);
    db.close();
    db2.close();
  }
  // i. 裸代码不受显式约束：KG 唯一候选仍按旧语义自动命中
  {
    const { db, res } = await run({ input: "000001", local: [], kg: (q) => (q === "000001" ? [pinganProfile] : []) });
    assert.equal(res.items[0]?.status, "matched");
    db.close();
  }
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
