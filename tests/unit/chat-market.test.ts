import test from "node:test";
import assert from "node:assert/strict";
import { handleUserMessage } from "../../src/chat/loop.js";
import { directMarketQuery, MARKET_TOOLS, queryMarket } from "../../src/chat/market.js";
import { TOOL_DEFINITIONS } from "../../src/agent/tools.js";
import type { MarketCall } from "../../src/intelligence/kg/market.js";

const candidates = [
  { name: "平安银行", secid: "0.000001" },
  { name: "上证指数", secid: "1.000001" },
];

async function turn(question: string, payload: unknown) {
  const calls: unknown[] = [];
  const events: [string, any][] = [];
  const call: MarketCall = async (name, args) => {
    calls.push({ name, args });
    return payload;
  };
  const messages = await handleUserMessage([], question, (e, d) => events.push([e, d]), "human", undefined, call);
  assert.deepEqual(events.map(([e]) => e), ["tool_start", "tool_result", "message_complete"]);
  assert.notEqual(events[0][1].tool_name, "graph_explore");
  const result = events[1][1].result;
  const blocks = messages[0].content;
  assert.ok(Array.isArray(blocks) && blocks[1].type === "tool_result");
  assert.deepEqual(JSON.parse(blocks[1].content), result);
  return { calls, result };
}

test("A/H 行情直出，批量与旧快照字段原样持久化", async () => {
  for (const [question, symbols] of [
    ["贵州茅台今天涨多少", ["贵州茅台"]], ["00700 现价？", ["00700"]],
    ["腾讯控股和贵州茅台的最新价", ["腾讯控股", "贵州茅台"]],
  ] as const) {
    const quotes = symbols.map(name => ({ name, price: 123, change: 0, change_pct: 0,
      stale: true, as_of: "2026-01-01", market_time: "15:00", source: "test" }));
    const { calls, result } = await turn(question, { quotes, degraded: true });
    assert.deepEqual(calls, [{ name: "get_stock_quotes", args: { symbols } }]);
    assert.deepEqual(result.quotes, quotes);
    assert.equal(result.degraded, true);
  }
});

test("近一月按交易所时区及月末截断，前复权首末日比较", async () => {
  const start = directMarketQuery("比亚迪最近一个月走势如何", Date.parse("2024-03-30T16:01Z"));
  assert.deepEqual(start?.input, { symbol: "比亚迪", start_date: "2024-02-29", end_date: "2024-03-31" });
  for (const question of ["比亚迪最近一个月走势如何", "腾讯控股近一月涨跌幅"]) {
    const dates = directMarketQuery(question)!.input;
    const bars = [{ date: dates.start_date, close: 80 }, { date: dates.end_date, close: 90 }];
    const { calls, result } = await turn(question, { adjust: "qfq", bars, degraded: true });
    assert.deepEqual(calls, [{ name: "get_stock_history", args: { ...dates, adjust: "qfq", limit: 500 } }]);
    assert.equal(result.range.change_pct, 12.5);
    assert.equal(result.degraded, true);
    assert.equal((await turn(question, { adjust: "qfq", bars: bars.reverse() })).result.range, undefined);
  }
});

test("歧义不猜测，日线业务错误保留候选，搜索只转发白名单参数", async () => {
  const unresolved = [{ symbol: "000001", reason: "ambiguous", candidates }];
  const quote = await turn("000001现价", { quotes: [], unresolved });
  assert.deepEqual(quote.result.unresolved, unresolved);
  assert.deepEqual(quote.calls, [{ name: "get_stock_quotes", args: { symbols: ["000001"] } }]);
  const history = await turn("000001近一个月走势", { error: "Ambiguous symbol", candidates });
  assert.deepEqual(history.result.candidates, candidates);
  assert.match(history.result.notice, /确认/);
  let sent;
  const result = await queryMarket("search_stocks", { query: "000001", extra: true }, undefined, async (_, args) => {
    sent = args;
    return { candidates };
  });
  assert.deepEqual(sent, { query: "000001" });
  assert.deepEqual(result.candidates, candidates);
});

test("覆盖边界、暂时不可用分别提示，取消不广播伪结果", async () => {
  for (const question of ["英伟达股价", "特斯拉现价", "未上市公司股价", "沪深300ETF行情"]) {
    const { result, calls } = await turn(question, null);
    assert.match(result.notice, /暂未覆盖/);
    assert.equal(calls.length, 0);
  }
  assert.match((await turn("某某科技近一月走势", { error: "Unknown symbol: x" })).result.notice, /暂未覆盖/);
  assert.match((await turn("腾讯控股行情", { error: "secret" })).result.notice, /暂时不可用/);
  const controller = new AbortController();
  const events: string[] = [];
  await assert.rejects(handleUserMessage([], "腾讯控股现价", e => events.push(e), "human", controller.signal,
    async (_, __, signal) => { controller.abort(); signal.throwIfAborted(); }), { name: "AbortError" });
  assert.deepEqual(events, ["tool_start"]);
});

test("因果与关系交给外层，行情工具不进入内层", () => {
  for (const q of ["腾讯今天为什么跌", "事件影响茅台股价", "比亚迪近一月走势和供应链风险", "它的股价"]) {
    assert.equal(directMarketQuery(q), undefined);
  }
  assert.deepEqual(MARKET_TOOLS.map(t => t.name), ["search_stocks", "get_stock_quotes", "get_stock_history"]);
  assert.deepEqual(TOOL_DEFINITIONS.map(t => t.name), ["lookup", "trace", "timeline", "expand", "scan"]);
});
