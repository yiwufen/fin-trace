import test from "node:test";
import assert from "node:assert/strict";
import { handleUserMessage, historyToApiMessages } from "../../src/chat/loop.js";
import { directMarketQuery, MARKET_TOOLS, queryMarket } from "../../src/chat/market.js";
import { TOOL_DEFINITIONS } from "../../src/agent/tools.js";
import { messagesToOpenAi } from "../../src/llm/openai.js";
import type { LlmClient, CreateParams } from "../../src/llm/client.js";
import type { Message } from "../../src/llm/types.js";
import type { ChatMessage } from "../../src/chat/types.js";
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
  for (const q of [
    "腾讯今天为什么跌",
    "事件影响茅台股价",
    "比亚迪近一月走势和供应链风险",
    "它的股价",
    "这家公司股价",
    "这只股票今天涨了多少",
    "那家公司最近一个月走势",
    "上面那家股价",
    "再查一下茅台股价",
    "还有比亚迪的股价",
    "那比亚迪股价呢",
    "比亚迪近半年涨跌幅",
    "比亚迪近两周涨了多少",
    "比亚迪2025年涨跌幅",
    "比亚迪1月走势",
  ]) {
    assert.equal(directMarketQuery(q), undefined, q);
  }
  assert.deepEqual(directMarketQuery("贵州茅台今天涨多少"), {
    name: "get_stock_quotes",
    input: { symbols: ["贵州茅台"] },
  });
  assert.equal(directMarketQuery("比亚迪最近一个月走势如何")?.name, "get_stock_history");
  assert.deepEqual(directMarketQuery("腾讯控股现价"), {
    name: "get_stock_quotes",
    input: { symbols: ["腾讯控股"] },
  });
  assert.deepEqual(directMarketQuery("000001 现价"), {
    name: "get_stock_quotes",
    input: { symbols: ["000001"] },
  });
  assert.equal(directMarketQuery("00700近30天走势")?.name, "get_stock_history");
  assert.deepEqual(MARKET_TOOLS.map(t => t.name), ["search_stocks", "get_stock_quotes", "get_stock_history"]);
  assert.deepEqual(TOOL_DEFINITIONS.map(t => t.name), ["lookup", "trace", "timeline", "expand", "scan"]);
});

test("search_stocks 在线搜索失败返回不可用，空结果无失败备注才返回暂未覆盖", async () => {
  const failed = await queryMarket("search_stocks", { query: "某公司" }, undefined, async () => ({
    candidates: [],
    note: "local universe empty and online search failed: timeout",
  }));
  assert.match(failed.notice ?? "", /暂时不可用/);
  assert.doesNotMatch(failed.notice ?? "", /暂未覆盖/);

  const uncovered = await queryMarket("search_stocks", { query: "某公司" }, undefined, async () => ({
    candidates: [],
  }));
  assert.match(uncovered.notice ?? "", /暂未覆盖/);
});

test("快路径直出后第 2 轮追问保持 Anthropic 与 OpenAI 角色交替合法性", async () => {
  const user1: ChatMessage = { role: "user", content: "贵州茅台今天涨多少", created_at: "2026-01-01T00:00:00Z" };
  const fastPathMsgs = await handleUserMessage(
    [],
    user1.content as string,
    () => {},
    "human",
    undefined,
    async () => ({ quotes: [{ name: "贵州茅台", secid: "1.600519", price: 1500, change: 10, change_pct: 0.67 }] }),
  );
  // 持久化存储仍为原始 [tool_use, tool_result]，未被污染
  assert.equal(fastPathMsgs.length, 1);
  assert.ok(Array.isArray(fastPathMsgs[0].content) && fastPathMsgs[0].content.length === 2);

  const history: ChatMessage[] = [user1, ...fastPathMsgs];
  const apiMessages = [...historyToApiMessages(history), { role: "user" as const, content: "这家公司为什么涨" }];
  assert.deepEqual(apiMessages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.equal(apiMessages[3].content, "已展示上述行情查询结果。");

  const openAiMsgs = messagesToOpenAi(apiMessages, "system prompt");
  assert.deepEqual(openAiMsgs.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "user"]);
  // tool 后面不能直接跟 user
  for (let i = 0; i < openAiMsgs.length - 1; i++) {
    assert.ok(!(openAiMsgs[i].role === "tool" && openAiMsgs[i + 1].role === "user"));
  }

  // 正常轮次（tool_result 后已有 assistant 总结文本）不会重复插入兜底文本
  const normalHistory: ChatMessage[] = [
    user1,
    ...fastPathMsgs,
    { role: "assistant", content: "贵州茅台今日上涨 0.67%。", created_at: "2026-01-01T00:00:01Z" },
  ];
  const normalApi = historyToApiMessages(normalHistory);
  assert.deepEqual(normalApi.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(normalApi[3].content, "贵州茅台今日上涨 0.67%。");
});

function createMockLlm(responses: Message[]): { client: LlmClient; calls: CreateParams[] } {
  const calls: CreateParams[] = [];
  let idx = 0;
  const client: LlmClient = {
    messages: {
      async create(params) {
        calls.push(structuredClone(params));
        return responses[idx++];
      },
      stream(params) {
        calls.push(structuredClone(params));
        const msg = responses[idx++];
        const textCbs: Array<(text: string) => void> = [];
        return {
          on(event, cb) {
            if (event === "text") textCbs.push(cb);
          },
          async finalMessage() {
            for (const block of msg.content) {
              if (block.type === "text") {
                for (const cb of textCbs) cb(block.text);
              }
            }
            return msg;
          },
        };
      },
    },
  };
  return { client, calls };
}

test("外层 runOuterTurn 调用三种行情工具并校验非法参数与日期边界", async () => {
  const marketCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const marketCall: MarketCall = async (name, args) => {
    marketCalls.push({ name, args });
    if (name === "search_stocks") return { candidates };
    if (name === "get_stock_quotes") {
      return { quotes: [{ name: "贵州茅台", secid: "1.600519", price: 1500, change: 15, change_pct: 1.01 }] };
    }
    if (name === "get_stock_history") {
      return {
        name: "比亚迪",
        secid: "0.002594",
        adjust: "qfq",
        bars: [
          { date: "2025-01-02", close: 200 },
          { date: "2025-01-10", close: 220 },
        ],
      };
    }
    return null;
  };

  const { client, calls } = createMockLlm([
    {
      id: "msg_1",
      content: [
        { type: "tool_use", id: "t_search", name: "search_stocks", input: { query: "平安" } },
        { type: "tool_use", id: "t_quote", name: "get_stock_quotes", input: { symbols: ["贵州茅台"] } },
        {
          type: "tool_use",
          id: "t_hist_ok",
          name: "get_stock_history",
          input: { symbol: "比亚迪", start_date: "2025-01-01", end_date: "2025-01-15" },
        },
        // 非法参数：start_date > end_date、无效日历日期、空 symbols
        {
          type: "tool_use",
          id: "t_hist_rev",
          name: "get_stock_history",
          input: { symbol: "比亚迪", start_date: "2025-02-01", end_date: "2025-01-01" },
        },
        {
          type: "tool_use",
          id: "t_hist_bad_date",
          name: "get_stock_history",
          input: { symbol: "比亚迪", start_date: "2025-02-30", end_date: "2025-03-01" },
        },
        {
          type: "tool_use",
          id: "t_quote_empty",
          name: "get_stock_quotes",
          input: { symbols: [] },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 10 },
    },
    {
      id: "msg_2",
      content: [{ type: "text", text: "已完成行情核验。" }],
      usage: { input_tokens: 20, output_tokens: 10 },
    },
  ]);

  const events: Array<[string, any]> = [];
  const messages = await handleUserMessage(
    [],
    "帮我对比分析贵州茅台和比亚迪的走势",
    (e, d) => events.push([e, d]),
    "human",
    undefined,
    marketCall,
    client,
  );

  assert.equal(calls.length, 2);
  // 只有 3 个合法调用实际发出到上游市场网关
  assert.deepEqual(
    marketCalls.map((c) => c.name),
    ["search_stocks", "get_stock_quotes", "get_stock_history"],
  );

  const toolResults = new Map(
    events.filter(([e]) => e === "tool_result").map(([, d]) => [d.tool_use_id, d.result]),
  );
  assert.deepEqual(toolResults.get("t_search").candidates, candidates);
  assert.equal(toolResults.get("t_quote").quotes[0].price, 1500);
  assert.equal(toolResults.get("t_hist_ok").range.change_pct, 10);
  assert.match(toolResults.get("t_hist_rev").notice, /请确认证券名称、代码或查询日期/);
  assert.match(toolResults.get("t_hist_bad_date").notice, /请确认证券名称、代码或查询日期/);
  assert.match(toolResults.get("t_quote_empty").notice, /请确认证券名称、代码或查询日期/);

  // 最终文本总结正常落盘
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1].content, [{ type: "text", text: "已完成行情核验。" }]);

  // 额外校验超过 50 个 symbols 与空 query 被参数校验拦截
  const tooMany = await queryMarket(
    "get_stock_quotes",
    { symbols: Array.from({ length: 51 }, (_, i) => String(i + 1)) },
    undefined,
    async () => {
      throw new Error("should not call upstream");
    },
  );
  assert.match(tooMany.notice ?? "", /请确认证券名称、代码或查询日期/);
  const emptyQuery = await queryMarket("search_stocks", { query: "   " }, undefined, async () => {
    throw new Error("should not call upstream");
  });
  assert.match(emptyQuery.notice ?? "", /请确认证券名称、代码或查询日期/);
});
