import type { Tool } from "../llm/types.js";
import { isObject, marketGateway, type MarketCall } from "../intelligence/kg/market.js";

type Args = Record<string, unknown>;
type MarketName = Exclude<Parameters<MarketCall>[0], "search_knowledge">;
const symbolSchema = { type: "string", description: "用户原始名称、代码或已确认的 secid，保留前导零" };
const dateSchema = { type: "string", description: "交易所日期 YYYY-MM-DD" };
export const MARKET_TOOLS: Tool[] = [
  {
    name: "search_stocks",
    description: "按代码、名称、拼音搜索证券，返回候选供用户确认。",
    input_schema: { type: "object", properties: { query: symbolSchema }, required: ["query"] },
  },
  {
    name: "get_stock_quotes",
    description: "批量查询 A 股、港股正股和常用指数最新行情、涨跌额和涨跌幅。",
    input_schema: {
      type: "object", properties: { symbols: { type: "array", items: symbolSchema, minItems: 1, maxItems: 50 } },
      required: ["symbols"],
    },
  },
  {
    name: "get_stock_history",
    description: "查询指定区间前复权日线和首末收盘涨跌幅，最多 500 根。",
    input_schema: {
      type: "object", properties: { symbol: symbolSchema, start_date: dateSchema, end_date: dateSchema },
      required: ["symbol", "start_date", "end_date"],
    },
  },
];

export function isMarketTool(name: string): name is MarketName {
  return MARKET_TOOLS.some(tool => tool.name === name);
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const tradingDate = (now: number) => iso(new Date(now + 8 * 3600000));

// 仅匹配独立、目标明确的短问句。复合问题和上下文指代留给外层模型。
export function directMarketQuery(message: string, now = Date.now()) {
  if (message.length > 120) return;
  const compact = message.replace(/\s+/g, "").replace(/[？?。！!]+$/, "")
    .replace(/^(?:请问|麻烦|帮我|请)+/, "");
  if (/^(?:再|还|还有|那|另外|顺便|以及)/.test(compact)) return;
  const text = compact
    .replace(/^(?:查一下|看看|查询|查查|看一下|查)/, "")
    .replace(/^(?:今天|今日|现在|当前|实时)/, "");
  if (/为什么|为何|原因|归因|风险|影响|关系|分析|如何看|逻辑|预测|事件|关联|供应链|消息|新闻|昨天|昨日|上周|上月|去年|今年|本周|本月|年初|这周|这月|半年|近[半两二四五六七八九十]|20\d\d年/.test(text)) return;
  if (/这|那|该|上述|前面|上面|刚|它们?|两家|这只|那只|前者|后者/.test(text)) return;
  if (/^(?:(?:0|1|116)\.)?\d{5,6}(?:\.(?:SH|SZ|HK))?$/i.test(text)) {
    return { name: "get_stock_quotes" as const, input: { symbols: [text] } };
  }
  const match = text.match(/^(.+?)的?((?:最近|近|过去)(?:一|1|三|3)?个?月|(?:最近|近|过去)\d{1,3}天|今天|今日|现在|目前|当前|最新|实时)?的?(?:股票|股价|行情|价格|现价|最新价|报价|市价|涨跌幅?|涨幅|跌幅|涨跌额|涨了?|跌了?|走势|表现|K线|收盘价|多少钱|多少|几个点|怎么样|如何|是多少|为多少|了吗|吗|呢|啊|点|元|块钱?|%){1,5}$/i);
  if (!match) return;
  const [, target, period = ""] = match;
  if (!period && !/股价|行情|价格|现价|最新价|报价|市价|涨|跌|走势|K线|收盘价|多少钱/.test(text.slice(target.length))) return;
  const symbols = target.split(/、|，|,|以及|(?<=.{2})[和与](?=.{2})/);
  if (symbols.some(s => !/^[\p{Script=Han}\w.*-]{2,16}$/u.test(s) || /^(?:公司|股票|最近|过去|今天|今日|现在|当前|实时)$|最近|近一|过去|涨跌|走势|行情|股价|多少|帮我|对比|比较|看看|\d{1,2}月/.test(s))) return;
  if (symbols.some(s => /港股|^[AH]股|今天|今日|现在|目前|当前|最新|实时|近\d|近三|能否|会不会|怎么|什么|哪个|大盘|基金净值|黄金价格/i.test(s))) return;
  if (/月$|\d天$/.test(period)) {
    if (symbols.length !== 1) return;
    const end_date = tradingDate(now);
    const start = new Date(end_date);
    if (period.endsWith("天")) {
      const days = Number(period.match(/\d+/)?.[0]);
      if (!days || days > 500) return;
      start.setUTCDate(start.getUTCDate() - days);
    } else {
      const day = start.getUTCDate();
      start.setUTCMonth(start.getUTCMonth() - (/[三3]/.test(period) ? 3 : 1), 1);
      const last = new Date(start);
      last.setUTCMonth(last.getUTCMonth() + 1, 0);
      start.setUTCDate(Math.min(day, last.getUTCDate()));
    }
    return { name: "get_stock_history" as const, input: { symbol: target, start_date: iso(start), end_date } };
  }
  if (/走势|K线|表现/i.test(text)) return;
  return { name: "get_stock_quotes" as const, input: { symbols } };
}

function validSymbol(s: unknown): s is string {
  return typeof s === "string" && !!s.trim() && s.length <= 80;
}

function validDate(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) &&
    Number.isFinite(Date.parse(s)) && iso(new Date(s)) === s;
}

function parameters(name: MarketName, args: Args) {
  const { query, symbols, symbol, start_date, end_date } = args;
  switch (name) {
    case "search_stocks": return validSymbol(query) ? { query } : null;
    case "get_stock_quotes":
      return Array.isArray(symbols) && symbols.length && symbols.length <= 50 && symbols.every(validSymbol)
        ? { symbols } : null;
    case "get_stock_history":
      return validSymbol(symbol) && validDate(start_date) && validDate(end_date) && start_date <= end_date
        ? { symbol, start_date, end_date, adjust: "qfq", limit: 500 } : null;
  }
}

function interval(data: Args, args: Args) {
  if (!Array.isArray(data.bars) || !data.bars.length || data.adjust !== "qfq") return;
  let previous = "";
  for (const bar of data.bars) {
    if (!isObject(bar) || !validDate(bar.date) || bar.date <= previous ||
        bar.date < String(args.start_date) || bar.date > String(args.end_date) ||
        typeof bar.close !== "number" || !Number.isFinite(bar.close) || bar.close <= 0) return;
    previous = bar.date;
  }
  const first = data.bars[0], last = data.bars.at(-1);
  return {
    start: first.date, end: last.date, first: first.close, last: last.close,
    change: first === last ? null : +(last.close - first.close).toFixed(4),
    change_pct: first === last ? null : +((last.close / first.close - 1) * 100).toFixed(2),
  };
}

const coverage = "暂未覆盖该标的行情。当前支持 A 股、港股正股和常用指数，可继续追踪事件与关系情报。";
const unavailable = "行情服务暂时不可用，未取得有效数据，请稍后重试。";

export async function queryMarket(name: MarketName, args: Args, signal?: AbortSignal, call?: MarketCall) {
  const input = parameters(name, args);
  const base = { kind: "market", tool: name, query: input };
  if (!input) return { ...base, notice: "请确认证券名称、代码或查询日期。" };
  signal?.throwIfAborted();
  const targets = input.symbols ?? [input.query ?? input.symbol];
  const unsupported = (s: string) => /美股|未上市|非上市|ETF|特斯拉|英伟达|^(TSLA|NVDA|Tesla|Nvidia)$|\.US$/i.test(s);
  if (targets.every(unsupported)) return { ...base, notice: coverage };
  const data = await marketGateway(call, undefined, signal)(name, input);
  signal?.throwIfAborted();
  if (!data) return { ...base, notice: unavailable };
  // 原样保留上游字段；仅附加本地展示信息，不把缺失数值补成零。
  const result = { ...data, ...base };
  if (Array.isArray(data.candidates)) {
    if (!data.candidates.length && typeof data.note === "string" && data.note.includes("failed")) {
      return { ...result, notice: unavailable };
    }
    return { ...result, notice: data.candidates.length ? "请确认标的并回复完整代码。" : coverage };
  }
  if (Array.isArray(data.unresolved) && data.unresolved.length) {
    return { ...result, coverage };
  }
  if (name === "get_stock_history") {
    const range = interval(data, input);
    if (range) return { ...result, range };
    if (Array.isArray(data.bars) && !data.bars.length) return { ...result, notice: "该区间暂无日线数据。" };
  }
  if (name === "get_stock_quotes" && Array.isArray(data.quotes) && data.quotes.length) return result;
  return { ...result, notice: unavailable };
}
