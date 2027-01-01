// 使用真实 SQLite 与 news MCP 返回形状，网络和系统时钟不参与交易日断言。
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { MIGRATIONS, runMigrations } from "../../src/intelligence/db/migrations.js";
import {
  applySyncMasterData,
  ensureEntity,
  isExplicitNoMappingTriple,
  isSupportedListedTriple,
  nextProfileOrder,
  insertWatch,
  deleteWatch,
  upsertEvent,
  upsertEventParticipant,
  upsertIntelligenceItem,
  unreadByEntity,
} from "../../src/intelligence/db/repositories.js";
import { marketGateway } from "../../src/intelligence/kg/market.js";
import { MarketService, eventDay } from "../../src/intelligence/services/market.js";
import { markRead } from "../../src/intelligence/services/feed.js";

const db = new IntelligenceDatabase(new DatabaseSync(":memory:"));
for (const m of MIGRATIONS.filter((m) => m.version <= 6)) db.exec(m.sql);
db.exec("PRAGMA user_version=6");
const settings = { notify_direct: true, notify_indirect: true };
const entity = (name: string, secid?: string) =>
  ensureEntity(db, { kg_entity_id: name, canonical_name: name, entity_type: "Company", secid }).id;
const id = entity("贵州茅台");
for (const user of ["a", "b"]) insertWatch(db, user, id, settings);
// 先验证 V7 已有的前缀推断会在 V8 清理。
db.exec(MIGRATIONS.find((m) => m.version === 7)!.sql);
db.exec("PRAGMA user_version=7");
const legacy = entity("独立子公司");
db.run("UPDATE entities SET market_secid='1.601318',market_name='中国平安' WHERE id=?", legacy);
db.exec("CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
for (const m of MIGRATIONS.filter((m) => m.version === 8 || m.version === 9)) db.exec(m.sql);
db.exec("PRAGMA user_version=9");
db.run("UPDATE entities SET market_bound_at=?,market_match_state='unsupported' WHERE id=?", Date.now(), id);
db.run("UPDATE entities SET market_bound_at=?,market_match_state='unmatched' WHERE id=?", Date.now(), legacy);
runMigrations(db);
runMigrations(db);
assert.equal(db.get<{ n: number }>("SELECT count(*) n FROM entities WHERE market_bound_at IS NOT NULL")?.n, 0);
assert.equal(
  db.get<{ market_secid: string | null }>("SELECT market_secid FROM entities WHERE id=?", legacy)
    ?.market_secid,
  null,
);
assert.equal(db.get<{ n: number }>("SELECT count(*) n FROM watchlists")?.n, 2);
const a = { secid: "1.600519", symbol: "600519", name: "贵州茅台", market: 1, asset_type: "stock" };
const hk = { secid: "116.00700", symbol: "00700", name: "腾讯控股", market: 116, asset_type: "stock" };
let searches = 0;
const service = new MarketService(
  db,
  marketGateway(async (name, args) => {
    if (name === "search_stocks") {
      searches++;
      return { candidates: [a, hk, { ...a, asset_type: "index" }] };
    }
    return {
      quotes: [
        {
          secid: a.secid,
          price: 1500,
          change_pct: -0.42,
          market_time: "2026-12-29T15:00:00+08:00",
          stale: true,
          as_of: "2026-12-29T15:00:00+08:00",
        },
      ],
    };
  }),
);
await service.backfill();
assert.equal(searches, 1);
const full = ensureEntity(db, {
  kg_entity_id: "alias",
  canonical_name: "贵州茅台酒股份有限公司",
  aliases: ["贵州茅台"],
}).id;
await service.resolve(full);
const beforeCachedRead = searches;
assert.equal((await service.profile("a", full, "30d")).status, "unmatched");
assert.equal(searches, beforeCachedRead);
const noHits = new MarketService(
  db,
  marketGateway(async () => ({ candidates: [] })),
);
for (const name of ["贵州茅台酒股份有限公司", "腾讯控股有限公司", "华新未上市股份有限公司", "信息不足", "特斯拉"]) {
  assert.equal((await noHits.profile("a", entity(name), "30d")).status, "no_results", name);
}
const outside = new MarketService(
  db,
  marketGateway(async () => ({
    candidates: [{ asset_type: "stock", market: 105, symbol: "NVDA", secid: "105.NVDA", name: "英伟达" }],
  })),
);
assert.equal((await outside.profile("a", entity("英伟达"), "30d")).status, "unsupported");
assert.deepEqual(await outside.search("英伟达"), []);
assert.equal(
  db.get<{ market_secid: string }>("SELECT market_secid FROM entities WHERE id=?", full)?.market_secid,
  null,
);
const child = ensureEntity(db, {
  kg_entity_id: "child",
  canonical_name: "中国平安财产保险股份有限公司",
  aliases: ["中国平安"],
});
const parent = { ...a, name: "中国平安", secid: "1.601318", symbol: "601318" };
const strict = new MarketService(
  db,
  marketGateway(async () => ({ candidates: [parent] })),
);
assert.equal((await strict.profile("a", child.id, "30d")).status, "unmatched");
const original = await service.watchlist("b");
assert.equal(original.items[0].quote?.change_pct, -0.42);
assert.equal(original.degraded, true);
assert.equal(await service.calibrate("a", id, "0.000001", "平安银行"), 400);
assert.equal(await service.calibrate("c", id, hk.secid, "腾讯控股"), 403);
assert.equal(await service.calibrate("a", id, hk.secid, "腾讯控股"), 200);
assert.equal((await service.watchlist("a")).items[0].secid, hk.secid);
assert.deepEqual(await service.watchlist("b"), original);
await service.calibrate("a", id, null, "");
assert.equal((await service.profile("a", id, "30d")).status, "unbound");
assert.equal((await service.watchlist("c")).items.length, 0);

const ambiguous = new MarketService(
  db,
  marketGateway(async () => ({ candidates: [a, hk].map((c) => ({ ...c, name: "同名公司" })) })),
);
const dual = entity("同名公司");
assert.equal((await ambiguous.profile("a", dual, "30d")).status, "ambiguous");
assert.equal(
  db.get<{ market_secid: string | null }>("SELECT market_secid FROM entities WHERE id=?", child.id)
    ?.market_secid,
  null,
);
insertWatch(db, "dual", dual, settings);
assert.equal(await ambiguous.calibrate("dual", dual, hk.secid, "同名公司"), 200);
assert.equal((await ambiguous.watchlist("dual")).items[0].secid, hk.secid);
assert.equal((await ambiguous.profile("other", dual, "30d")).status, "ambiguous");

for (let i = 0; i < 51; i++) insertWatch(db, "bulk", entity("公司" + i, "1." + String(600000 + i)), settings);
insertWatch(db, "bulk", entity("重复证券", "1.600000"), settings);
const batches: string[][] = [];
const bulk = new MarketService(
  db,
  marketGateway(async (name, args) => {
    const ids = args.symbols as string[];
    batches.push(ids);
    if (ids.length === 1) throw Error("上游中断");
    return { quotes: ids.map((secid) => ({ secid, price: null, change_pct: 0 })).reverse() };
  }),
);
const list = await bulk.watchlist("bulk");
assert.deepEqual(
  batches.map((b) => b.length),
  [50, 1],
);
assert.equal(list.items.length, 52);
assert.ok(list.degraded);
assert.equal(list.items.find((r) => r.secid === batches[0][0])?.quote?.price, null);
assert.equal(list.items.find((r) => r.secid === batches[1][0])?.quote, null);

const now = Date.parse("2026-12-28T16:30:00Z");
assert.equal(eventDay("2026-12-28T16:10:00Z", "second"), "2026-12-29");
assert.equal(eventDay("2026-12-28T16:10:00", "minute"), "2026-12-28");
assert.equal(eventDay("2026-12-01", "month"), null);
assert.equal(eventDay("2026-02-30", null), null);
for (const [i, event_time] of [
  "2026-12-28T16:10:00Z",
  "2026-12-29",
  "2026-12-27",
  null,
  "2026-10-20",
  "2026-12-29",
  "2026-12-29",
].entries()) {
  const ku_id = "ku" + i;
  upsertEvent(db, {
    ku_id,
    event_type: i === 5 ? "meeting" : i === 6 ? "stock_price_change" : i ? "investment" : "risk_warning",
    summary: "公告",
    description: "详情",
    event_time,
    published_at: null,
    cluster_id: null,
    source_name: "年报",
    source_url: null,
    payload: null,
    evidence_texts: ["原文"],
  });
  upsertEventParticipant(db, ku_id, { mention: "茅台", entity_id: id });
  upsertEventParticipant(db, ku_id, { mention: "贵州茅台", entity_id: id });
}
const item = upsertIntelligenceItem(db, {
  target_entity_id: id,
  event_id: "ku0",
  kind: "direct",
  title: "公告",
  summary: "摘要",
  relevance_reason: "直接",
});
assert.equal(unreadByEntity(db, "a").get(id), 1);
markRead(db, "a", item.id);
assert.equal(unreadByEntity(db, "a").get(id), undefined);
assert.equal(unreadByEntity(db, "b").get(id), 1);
const bars = ["2026-12-29", "2026-10-20"].map((date) => ({ date, open: 10, high: 12, low: 9, close: 11 }));
let aborted = false;
const histories: unknown[] = [];
const delayed = new MarketService(
  db,
  marketGateway(async (name, args, signal) => {
    if (name === "get_stock_quotes") {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise(() => {});
    }
    histories.push(args);
    return { adjust: "qfq", secid: a.secid, bars, degraded: true };
  }, 20),
);
const short = await delayed.profile("b", id, "30d", now);
assert.ok(aborted);
assert.deepEqual(histories[0], {
  symbol: a.secid,
  adjust: "qfq",
  start_date: "2026-11-30",
  end_date: "2026-12-29",
  limit: 90,
});
assert.equal(short.quote, null);
assert.equal(short.history_stale, true);
assert.deepEqual(short.anchors?.map((x) => x.event.ku_id).sort(), ["ku0", "ku1"]);
assert.deepEqual(short.anchors?.find((x) => x.risk)?.event.evidence_texts, ["原文"]);
const long = await delayed.profile("b", id, "90d", now);
assert.equal(long.anchors?.length, 3);
assert.equal(long.bars?.[0].date, "2026-10-20");
const failed = new MarketService(
  db,
  marketGateway(async (name) =>
    name === "get_stock_history" ? { error: "busy" } : { quotes: [{ secid: a.secid, price: 15 }] },
  ),
);
const partial = await failed.profile("b", id, "30d", now);
assert.equal(partial.quote?.price, 15);
assert.deepEqual(partial.bars, []);
// 同一毫秒取消后重建，旧请求不能依靠 created_at 或 SQLite rowid 区分关注。
const rewatch = () => insertWatch(db, "again", id, settings, 1234);
rewatch();
const late = service.calibrate("again", id, hk.secid, hk.name);
deleteWatch(db, "again", id);
rewatch();
assert.equal(await late, 403);
assert.equal((await service.watchlist("again")).items[0].secid, a.secid);
const overlapping = service.calibrate("again", id, hk.secid, hk.name);
await service.calibrate("again", id, null, "");
assert.equal(await overlapping, 403);

// 恢复后无人打开档案也应自动补齐。列表读取不做逐股搜索。
const retryId = entity(hk.name);
insertWatch(db, "retry", retryId, settings);
let attempts = 0;
const recovering = new MarketService(
  db,
  marketGateway(async (name) => {
    if (name !== "search_stocks") return { quotes: [] };
    if (++attempts === 1) throw Error("timeout");
    return { candidates: [hk] };
  }),
  undefined,
  20,
);
assert.equal(await recovering.resolve(retryId), false);
assert.equal((await recovering.watchlist("retry")).items[0].degraded, true);
assert.equal(attempts, 1);
await new Promise((resolve) => setTimeout(resolve, 60));
assert.equal((await recovering.watchlist("retry")).items[0].secid, hk.secid);
assert.equal(attempts, 2);
recovering.stop();

// 模拟 Phase 3 画像，忽略同名异 ID，保留用户解绑和缺字段时的权威代码。
let calls = 0;
const authority = new MarketService(
  db,
  marketGateway(async (name) => {
    if (name !== "search_knowledge") return { quotes: [] };
    calls++;
    return {
      entities: [
        { entity_id: "unrelated", canonical_name: a.name, secid: "1.600000" },
        { entity_id: a.name, canonical_name: a.name, secid: hk.secid },
      ],
    };
  }),
);
await authority.refreshAuthority();
assert.equal(calls, 6);
assert.equal((await authority.watchlist("b")).items[0].secid, hk.secid);
assert.equal((await authority.watchlist("a")).items[0].secid, null);
ensureEntity(db, { kg_entity_id: a.name, canonical_name: "更名" });
assert.equal((await authority.watchlist("b")).items[0].secid, hk.secid);
ensureEntity(db, { kg_entity_id: a.name, canonical_name: "更名", secid: a.secid });
assert.equal((await authority.watchlist("b")).items[0].secid, a.secid);

// 晚到的后台画像不能覆盖同一毫秒写入的较新前台结果，个人重选、解绑互不影响。
insertWatch(db, "manual", id, settings);
assert.equal(await service.calibrate("manual", id, hk.secid, hk.name), 200);
let release!: () => void;
const pause = new Promise<void>((done) => {
  release = done;
});
const olderSent = Promise.withResolvers<void>();
const older = new MarketService(
  db,
  marketGateway(async (_tool, args) => {
    if (!(args.entities as string[]).includes("更名")) return { entities: [] };
    olderSent.resolve();
    await pause;
    return { entities: [{ entity_id: a.name, canonical_name: "更名", secid: hk.secid }] };
  }),
);
const pending = older.refreshAuthority();
await olderSent.promise;
ensureEntity(db, { kg_entity_id: a.name, canonical_name: "更名", secid: a.secid }, 1234);
release();
await pending;
assert.equal((await service.watchlist("b")).items[0].secid, a.secid);
assert.equal(
  db.get<{ market_bound_at: number }>("SELECT market_bound_at FROM entities WHERE id=?", id)?.market_bound_at,
  1234,
);
assert.equal((await service.watchlist("manual")).items[0].secid, hk.secid);
assert.equal((await service.watchlist("a")).items[0].secid, null);

// 两次后台刷新逆序完成时，按发起顺序保留较新代码。
let unblock!: () => void;
const barrier = new Promise<void>((done) => {
  unblock = done;
});
const firstSent = Promise.withResolvers<void>();
const first = new MarketService(
  db,
  marketGateway(async (_, args) => {
    if (!(args.entities as string[]).includes("更名")) return { entities: [] };
    firstSent.resolve();
    await barrier;
    return { entities: [{ entity_id: a.name, canonical_name: "更名", secid: parent.secid }] };
  }),
).refreshAuthority();
await firstSent.promise;
await authority.refreshAuthority();
unblock();
await first;
assert.equal((await service.watchlist("b")).items[0].secid, hk.secid);
ensureEntity(db, { kg_entity_id: a.name, canonical_name: "更名", secid: a.secid });

// 第 11 个主体在第二批才发出。交错的前台请求在第二批之前或之后发出，分别测试两种返回顺序。
for (const frontFirst of [true, false]) {
  for (const frontReturnsFirst of [true, false]) {
    const isolated = new IntelligenceDatabase(new DatabaseSync(":memory:"));
    runMigrations(isolated);
    const names = Array.from({ length: 11 }, (_, i) => "主体" + i);
    for (const name of names) {
      const row = ensureEntity(isolated, { kg_entity_id: name, canonical_name: name });
      insertWatch(isolated, "watch", row.id, settings);
    }
    const firstBatch = Promise.withResolvers<void>();
    const secondBatch = Promise.withResolvers<void>();
    const secondSent = Promise.withResolvers<void>();
    const batches: string[][] = [];
    const background = new MarketService(isolated, marketGateway(async (_, args) => {
      const batch = args.entities as string[];
      batches.push(batch);
      if (batches.length === 1) {
        await firstBatch.promise;
        return { entities: [] };
      }
      secondSent.resolve();
      await secondBatch.promise;
      return { entities: [{ entity_id: batch[0], canonical_name: batch[0], secid: hk.secid }] };
    })).refreshAuthority();
    const target = names.find((name) => !batches[0].includes(name))!;
    let order = frontFirst ? nextProfileOrder(isolated) : 0;
    const completeFront = () => ensureEntity(isolated, {
      kg_entity_id: target, canonical_name: target, secid: a.secid, profileOrder: order,
    });
    if (frontFirst && frontReturnsFirst) completeFront();
    firstBatch.resolve();
    await secondSent.promise;
    assert.deepEqual(batches[1], [target]);
    if (!frontFirst) order = nextProfileOrder(isolated);
    if (!frontFirst && frontReturnsFirst) completeFront();
    secondBatch.resolve();
    await background;
    if (!frontReturnsFirst) completeFront();
    assert.equal(isolated.get<{ market_secid: string }>(
      "SELECT market_secid FROM entities WHERE kg_entity_id=?", target,
    )?.market_secid, frontFirst ? hk.secid : a.secid);
    isolated.close();
  }
}

// 上游主源 5 秒超时后返回的旧快照不应被本地提前截断。
const fallback = new MarketService(
  db,
  marketGateway(async (name) => {
    if (name === "get_stock_history") return { adjust: "qfq", secid: a.secid, bars, degraded: true };
    await new Promise((resolve) => setTimeout(resolve, 5050));
    return { quotes: [{ secid: a.secid, price: 12, stale: true, as_of: "2026-12-29T11:00:00+08:00" }] };
  }),
);
const snapshot = await fallback.profile("b", id, "30d", now);
assert.equal(snapshot.quote?.stale, true);
assert.equal(snapshot.quote?.price, 12);
assert.equal(snapshot.history_stale, true);
db.close();

// ─── #72 Sync 主数据绑定：有效三元组直接绑定且不再按名称搜索；明确无映射不再尝试；个人校准优先 ───
{
  const syncDb = new IntelligenceDatabase(new DatabaseSync(":memory:"));
  runMigrations(syncDb);
  let nameSearches = 0;
  const quoteCalls: string[][] = [];
  const gateway = marketGateway(async (name, args) => {
    if (name === "search_stocks") {
      nameSearches += 1;
      return { candidates: [a, hk] };
    }
    if (name === "get_stock_quotes") {
      quoteCalls.push(args.symbols as string[]);
      return { quotes: (args.symbols as string[]).map((secid) => ({ secid, price: 10, change_pct: 1.5 })) };
    }
    return { adjust: "qfq", secid: args.symbol as string, bars: [] };
  });
  const market = new MarketService(syncDb, gateway);
  const triple = (t: unknown) => t as Parameters<typeof isSupportedListedTriple>[0];

  // 三元组校验：只接受自洽且落在支持市场的代码
  assert.equal(isSupportedListedTriple(triple({ is_listed: true, secid: "0.000725", symbol: "000725", market: 0 })), true);
  assert.equal(isSupportedListedTriple(triple({ is_listed: true, secid: "1.600519", symbol: "600519", market: 1 })), true);
  assert.equal(isSupportedListedTriple(triple({ is_listed: true, secid: "116.00700", symbol: "00700", market: 116 })), true);
  for (const bad of [
    { is_listed: true, secid: "0.725", symbol: "725", market: 0 },              // 丢前导零
    { is_listed: true, secid: "116.007000", symbol: "007000", market: 116 },   // 港股 6 位
    { is_listed: true, secid: "0.00072", symbol: "00072", market: 0 },         // 沪深 5 位
    { is_listed: true, secid: "1.600519", symbol: "600519", market: 0 },       // market 与 secid 矛盾
    { is_listed: true, secid: "1.600519", symbol: "600519", market: "1" },     // market 非数字
    { is_listed: true, secid: "105.TSLA", symbol: "TSLA", market: 105 },       // 美股不在支持范围
    { is_listed: true, secid: "105.SPY", symbol: "SPY", market: 105 },         // 指数不在支持范围
    { is_listed: true, secid: null, symbol: null, market: null },              // 字段缺失
    { is_listed: false, secid: "0.000725", symbol: "000725", market: 0 },      // 未上市却带代码：矛盾
    { is_listed: "true", secid: "0.000725", symbol: "000725", market: 0 },     // 类型错误
  ]) {
    assert.equal(isSupportedListedTriple(triple(bad)), false, JSON.stringify(bad));
  }
  // 明确无映射：is_listed=false 且三字段全空，或自洽的非 0/1/116 三元组；部分字段缺失不算
  assert.equal(isExplicitNoMappingTriple(triple({ is_listed: false, secid: null, symbol: null, market: null })), true);
  assert.equal(isExplicitNoMappingTriple(triple({ is_listed: false, secid: "105.TSLA", symbol: "TSLA", market: 105 })), true);
  assert.equal(isExplicitNoMappingTriple(triple({ is_listed: false, secid: null, symbol: "600519", market: null })), false);
  assert.equal(isExplicitNoMappingTriple(triple({ is_listed: false, secid: "1.600519", symbol: "600519", market: 1 })), false);
  assert.equal(isExplicitNoMappingTriple(triple({ is_listed: true, secid: null, symbol: null, market: null })), false);

  // 上市主体：有效三元组直接绑定，报价按绑定代码取，不再按名称 search_stocks
  const boe = applySyncMasterData(syncDb, {
    kgEntityId: "kg_boe", requestOrder: nextProfileOrder(syncDb), canonicalName: "京东方科技集团股份有限公司", shortName: "京东方A",
    aliases: ["BOE"], entity_type: "Company", triple: { is_listed: true, secid: "0.000725", symbol: "000725", market: 0 },
  });
  assert.equal(boe.binding?.secid, "0.000725");
  assert.equal(boe.skipped, false);
  assert.equal(boe.entity.master_short_name, "京东方A");
  insertWatch(syncDb, "boe_user", boe.entity.id, settings);
  const boeProfile = await market.profile("boe_user", boe.entity.id, "30d", now);
  assert.equal(boeProfile.status, "bound");
  assert.deepEqual(boeProfile.status === "bound" ? boeProfile.stock : null, { secid: "0.000725", name: "京东方A", symbol: "000725" });
  assert.deepEqual(quoteCalls.at(-1), ["0.000725"]);
  // 未上市主体（特斯拉）：上游明确无 A/H 映射 → 标记 no_market，状态 unsupported，不调用 search_stocks
  const tesla = applySyncMasterData(syncDb, {
    kgEntityId: "kg_tesla", requestOrder: nextProfileOrder(syncDb), canonicalName: "Tesla, Inc.", shortName: "Tesla",
    aliases: ["TSLA"], entity_type: "Company", triple: { is_listed: false, secid: "105.TSLA", symbol: "TSLA", market: 105 },
  });
  assert.equal(tesla.binding, null);
  const teslaRow = syncDb.get<{ master_no_market: number; state: string | null }>("SELECT master_no_market, market_match_state AS state FROM entities WHERE id=?", tesla.entity.id);
  assert.deepEqual({ no_market: teslaRow?.master_no_market, state: teslaRow?.state }, { no_market: 1, state: "unsupported" });
  insertWatch(syncDb, "ev_user", tesla.entity.id, settings);
  assert.equal((await market.profile("ev_user", tesla.entity.id, "30d", now)).status, "unsupported");
  assert.equal((await market.profile("ev_user", tesla.entity.id, "90d", now)).status, "unsupported");
  const evList = await market.watchlist("ev_user");
  assert.equal(evList.items[0]?.secid, null);
  assert.equal(evList.items[0]?.quote, null);
  // backfill 只补尚未绑定且未被标记的主体：特斯拉被排除，京东方已绑定，零次名称搜索
  await market.backfill();
  assert.equal(nameSearches, 0, "主数据已给出绑定 / 无映射的主体不得再按名称搜索");
  // 旧配置（没有 Sync 主数据）的主体仍走名称精确命中链路
  const legacyName = ensureEntity(syncDb, { kg_entity_id: "kg_legacy_name", canonical_name: "贵州茅台", entity_type: "Company" });
  insertWatch(syncDb, "legacy_user", legacyName.id, settings);
  assert.equal((await market.profile("legacy_user", legacyName.id, "30d", now)).status, "bound");
  assert.equal(nameSearches, 1);

  // 有效主数据覆盖旧的名称猜测（非权威），但不动个人校准；空字符串解绑后对该用户仍是 unbound
  const guess = ensureEntity(syncDb, { kg_entity_id: "kg_guess", canonical_name: "京东方科技集团股份有限公司（猜测）", entity_type: "Company" });
  syncDb.run("UPDATE entities SET market_secid='1.601318', market_symbol='601318', market_name='中国平安', market_authoritative=0, market_match_state='unmatched' WHERE id=?", guess.id);
  for (const user of ["u_a", "u_b"]) insertWatch(syncDb, user, guess.id, settings);
  assert.equal(await market.calibrate("u_a", guess.id, hk.secid, "腾讯控股"), 200);
  const overridden = applySyncMasterData(syncDb, {
    kgEntityId: "kg_guess", requestOrder: nextProfileOrder(syncDb), canonicalName: "京东方科技集团股份有限公司（猜测）", shortName: null,
    aliases: [], entity_type: "Company", triple: { is_listed: true, secid: "1.600519", symbol: "600519", market: 1 },
  });
  assert.equal(overridden.binding?.secid, "1.600519", "有效三元组覆盖旧猜测");
  assert.equal(syncDb.get<{ authoritative: number }>("SELECT market_authoritative AS authoritative FROM entities WHERE id=?", guess.id)?.authoritative, 1);
  assert.equal((await market.watchlist("u_a")).items[0]?.secid, hk.secid, "个人校准不被全局主数据覆盖");
  assert.equal((await market.watchlist("u_b")).items[0]?.secid, "1.600519");
  assert.equal(await market.calibrate("u_a", guess.id, null, ""), 200);
  assert.equal((await market.profile("u_a", guess.id, "30d", now)).status, "unbound");
  assert.equal((await market.watchlist("u_b")).items[0]?.secid, "1.600519", "一人解绑不影响他人");

  // 明确无映射只清非权威猜测，保留权威绑定
  const staleGuess = ensureEntity(syncDb, { kg_entity_id: "kg_stale_guess", canonical_name: "比亚迪股份", entity_type: "Company" });
  syncDb.run("UPDATE entities SET market_secid='0.002594', market_symbol='002594', market_name='比亚迪', market_authoritative=0 WHERE id=?", staleGuess.id);
  applySyncMasterData(syncDb, {
    kgEntityId: "kg_stale_guess", requestOrder: nextProfileOrder(syncDb), canonicalName: "比亚迪股份", shortName: "比亚迪",
    aliases: [], entity_type: "Company", triple: { is_listed: false, secid: null, symbol: null, market: null },
  });
  const clearedRow = syncDb.get<{ secid: string | null; no_market: number; state: string | null }>("SELECT market_secid AS secid, master_no_market AS no_market, market_match_state AS state FROM entities WHERE id=?", staleGuess.id);
  assert.deepEqual({ secid: clearedRow?.secid, no_market: clearedRow?.no_market, state: clearedRow?.state }, { secid: null, no_market: 1, state: "unsupported" });
  const authoritative = applySyncMasterData(syncDb, {
    kgEntityId: "kg_boe", requestOrder: nextProfileOrder(syncDb) + 1, canonicalName: "京东方科技集团股份有限公司", shortName: "京东方A",
    aliases: ["BOE"], entity_type: "Company", triple: { is_listed: false, secid: null, symbol: null, market: null },
  });
  assert.equal(authoritative.binding?.secid, "0.000725", "权威绑定不被后来的无映射清掉");

  // 查询飞行期间写入主数据标记：晚到的按名称猜测结果不写回
  const inflight = ensureEntity(syncDb, { kg_entity_id: "kg_inflight", canonical_name: "英伟达", entity_type: "Company" });
  insertWatch(syncDb, "flight_user", inflight.id, settings);
  let release!: () => void;
  const pause = new Promise<void>((done) => { release = done; });
  const sent = Promise.withResolvers<void>();
  const slow = new MarketService(syncDb, marketGateway(async (name) => {
    if (name === "search_stocks") { sent.resolve(); await pause; return { candidates: [a] }; }
    return { quotes: [] };
  }));
  const pendingProfile = slow.profile("flight_user", inflight.id, "30d", now);
  await sent.promise;
  applySyncMasterData(syncDb, {
    kgEntityId: "kg_inflight", requestOrder: nextProfileOrder(syncDb), canonicalName: "英伟达", shortName: "NVIDIA",
    aliases: [], entity_type: "Company", triple: { is_listed: false, secid: "105.NVDA", symbol: "NVDA", market: 105 },
  });
  release();
  assert.equal((await pendingProfile).status, "unsupported");
  assert.equal(syncDb.get<{ secid: string | null }>("SELECT market_secid AS secid FROM entities WHERE id=?", inflight.id)?.secid, null, "晚到的猜测不写回");

  // 旧 Sync 回复不覆盖较新的画像；更新的 Sync 回复才能覆盖
  const raced = applySyncMasterData(syncDb, {
    kgEntityId: "kg_race", requestOrder: 10, canonicalName: "竞态主体", shortName: "竞态", aliases: [], entity_type: "Company",
    triple: { is_listed: true, secid: "0.000725", symbol: "000725", market: 0 },
  });
  ensureEntity(syncDb, { kg_entity_id: "kg_race", canonical_name: "竞态主体", secid: a.secid, profileOrder: 20 });
  const older = applySyncMasterData(syncDb, {
    kgEntityId: "kg_race", requestOrder: 15, canonicalName: "竞态主体", shortName: "竞态旧", aliases: [], entity_type: "Company",
    triple: { is_listed: true, secid: hk.secid, symbol: "00700", market: 116 },
  });
  assert.equal(older.skipped, false, "主体信息仍更新（master_search_order 10 < 15）");
  assert.equal(older.binding?.secid, a.secid, "请求号 15 不覆盖画像序号 20 的绑定");
  assert.equal(older.entity.master_short_name, "竞态旧");
  const newer = applySyncMasterData(syncDb, {
    kgEntityId: "kg_race", requestOrder: 25, canonicalName: "竞态主体", shortName: "竞态新", aliases: [], entity_type: "Company",
    triple: { is_listed: true, secid: hk.secid, symbol: "00700", market: 116 },
  });
  assert.equal(newer.skipped, false);
  assert.equal(newer.binding?.secid, hk.secid);
  const replay = applySyncMasterData(syncDb, {
    kgEntityId: "kg_race", requestOrder: 25, canonicalName: "重复回复", shortName: null, aliases: [], entity_type: "Company",
    triple: { is_listed: true, secid: "0.000725", symbol: "000725", market: 0 },
  });
  assert.equal(replay.skipped, true, "同一请求号的重放被跳过");
  assert.equal(replay.entity.canonical_name, "竞态主体");
  assert.equal(raced.binding?.secid, "0.000725");
  syncDb.close();
}
console.log("行情迁移、账户、分批、交易日、降级与 Sync 主数据绑定测试通过");
