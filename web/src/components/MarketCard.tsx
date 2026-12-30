import type { MarketResult } from "../types";

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => Array.isArray(value)
  ? value.filter(item => item && typeof item === "object") : [];
const label = (value: unknown) => typeof value === "string" ? value : "";
const format = (value: unknown, signed = false, suffix = "") =>
  typeof value === "number" && Number.isFinite(value)
    ? (signed && value > 0 ? "+" : "") + value.toLocaleString("zh-CN", {
        minimumFractionDigits: 2, maximumFractionDigits: 4,
      }) + suffix
    : "—";

function Changes({ row }: { row: Row }) {
  const value = row.change_pct ?? row.change;
  const color = typeof value !== "number" || !value ? "text-gray-600" : value > 0 ? "text-red-600" : "text-green-700";
  return <span className={color + " text-sm font-semibold"}>
    {format(row.change, true)}　{format(row.change_pct, true, "%")}
  </span>;
}

function Candidates({ items }: { items: Row[] }) {
  return <ul className="divide-y divide-gray-100">
    {items.map((item, i) => <li key={i} className="flex flex-wrap justify-between gap-2 py-1.5">
      <strong>{label(item.name)}</strong>
      <code>{label(item.secid) || label(item.symbol)}</code>
    </li>)}
  </ul>;
}

function Metadata({ row, fallback }: { row: Row; fallback?: string }) {
  const time = label(row.market_time) || fallback;
  const snapshot = label(row.as_of) || time;
  return <>
    {(row.stale || row.degraded || row.as_of) && <p className="text-xs font-medium text-amber-800 bg-amber-50 rounded-lg px-2 py-1.5">
      {row.degraded ? "行情已降级 · " : ""}旧快照 {snapshot || "时间未提供"}
    </p>}
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-500">
      <span>行情时间 {time || "未提供"}</span>
      <span>来源 {label(row.source) || "未提供"}</span>
    </div>
  </>;
}

export function MarketCard({ result }: { result: MarketResult }) {
  const range = result.range;
  const quotes = rows(result.quotes);
  return <section aria-label="证券行情" className="w-full max-w-md rounded-2xl rounded-bl-md border border-gray-200 bg-white p-4 space-y-2 text-sm text-gray-800 tabular-nums [overflow-wrap:anywhere]">
    {result.degraded === true && quotes.length > 0 && quotes.every(q => q.stale === false) &&
      <p className="text-xs font-medium text-amber-800">行情已降级，请留意各标的快照时间</p>}
    {quotes.map((quote, i) => (
      <div key={i} className="space-y-1.5 border-gray-100 [&+div]:border-t [&+div]:pt-3">
        <div className="flex items-baseline flex-wrap gap-x-2">
          <strong>{label(quote.name)}</strong>
          <span className="text-xs text-gray-500">{label(quote.secid) || label(quote.symbol)}</span>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-4">
          <span className="text-2xl font-semibold">{format(quote.price)}</span>
          <Changes row={quote} />
        </div>
        {quote.price == null && <p>暂无报价</p>}
        <Metadata row={{ ...result, ...quote, degraded: quote.degraded || (result.degraded && quote.stale !== false) }} />
      </div>
    ))}
    {range && <div className="space-y-1.5">
      <strong>{label(result.name) || label(result.query?.symbol)}　{label(result.secid)}</strong>
      <p className="text-xs text-gray-500">{label(range.start)} 至 {label(range.end)} · 前复权日线首末价</p>
      <div className="flex flex-wrap items-baseline gap-x-4">
        <span className="text-lg font-semibold">{format(range.first)} → {format(range.last)}</span>
        {range.change == null ? "仅一个交易日" : <Changes row={range} />}
      </div>
      <Metadata row={result} fallback={label(range.end)} />
    </div>}
    {label(result.warning).trim() && <p role="alert" className="text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
      {label(result.warning).trim()}
    </p>}
    {label(result.notice) && <p>{label(result.notice)}</p>}
    {!range && !quotes.length && !!(result.degraded || result.stale || result.as_of) && <Metadata row={result} />}
    <Candidates items={rows(result.candidates)} />
    {rows(result.unresolved).map((item, i) => {
      const choices = rows(item.candidates);
      return <div key={i}>
        <p><strong>{label(item.symbol)}</strong>　{choices.length || item.reason === "ambiguous"
          ? "请确认标的并回复完整代码。"
          : item.reason === "not_found" ? label(result.coverage) : "暂未取得行情，请稍后重试。"}</p>
        <Candidates items={choices} />
      </div>;
    })}
  </section>;
}
