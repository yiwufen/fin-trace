// 使用真实 SQLite 与 news MCP 返回形状，网络和系统时钟不参与交易日断言。
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import { MIGRATIONS, runMigrations } from "../../src/intelligence/db/migrations.js";
import {
  ensureEntity,
  insertWatch,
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
runMigrations(db);
runMigrations(db);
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
await Promise.all([service.backfill(), service.resolve(id)]);
assert.equal(searches, 1);
const full = ensureEntity(db, {
  kg_entity_id: "alias",
  canonical_name: "贵州茅台酒股份有限公司",
  aliases: ["贵州茅台"],
}).id;
await service.resolve(full);
assert.equal(
  db.get<{ market_secid: string }>("SELECT market_secid FROM entities WHERE id=?", full)?.market_secid,
  a.secid,
);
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
assert.equal((await service.profile("a", entity("英伟达"), "30d")).status, "unsupported");
const ambiguous = new MarketService(
  db,
  marketGateway(async () => ({ candidates: [a, hk].map((c) => ({ ...c, name: "同名公司" })) })),
);
assert.equal((await ambiguous.profile("a", entity("同名公司"), "30d")).status, "unsupported");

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
].entries()) {
  const ku_id = "ku" + i;
  upsertEvent(db, {
    ku_id,
    event_type: i ? "investment" : "risk_warning",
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
db.close();
console.log("行情迁移、账户、分批、交易日与降级测试通过");
