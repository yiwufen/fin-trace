import { useEffect, useRef, useState } from "react";
import { marketTime } from "../format";
import { intelligenceApi, errorMessage } from "../api";
import type { Anchor, Bar, Market, Stock, WatchQuote } from "../types";
import { Button, Card, inputClass } from "./ui";

const price = (x: number | null, signed = false) =>
  x === null
    ? "—"
    : (signed && x > 0 ? "+" : "") +
      x.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 3, useGrouping: false });
const percent = (x: number | null) => (x === null ? "—" : price(x, true) + "%");
const tone = (x: number | null) => (!x ? "text-gray-700" : x > 0 ? "text-red-600" : "text-emerald-700");
export function QuoteLabel({ item }: { item?: WatchQuote }) {
  if (!item?.secid) {
    if (item?.pending) return <p className="text-xs text-gray-500">正在匹配行情</p>;
    if (item?.degraded) return <p className="text-xs text-amber-700">行情匹配待重试</p>;
    return null;
  }
  const q = item.quote;
  if (!q) return <p className="text-xs text-gray-500">行情暂不可用</p>;
  return (
    <div className="tabular-nums text-right">
      <div className={"text-sm font-semibold " + tone(q.change_pct)}>
        {price(q.price)} <span className="ml-1">{percent(q.change_pct)}</span>
      </div>
      <div className="text-[11px] text-gray-500">
        {q.stale && <span className="text-amber-700">过期快照 · </span>}
        {item.secid.startsWith("116.") ? "港元" : "元"} ·{" "}
        {marketTime(q.as_of ?? q.market_time).replace(/^\d{4}-/, "")}
      </div>
    </div>
  );
}

function Chart({
  bars,
  anchors,
  onPick,
}: {
  bars: Bar[];
  anchors: Anchor[];
  onPick: (date: string | null) => void;
}) {
  const [hover, setHover] = useState<string>();
  const byDate = new Map<string, Anchor[]>();
  for (const a of anchors) byDate.set(a.date, [...(byDate.get(a.date) ?? []), a]);
  const hi = Math.max(...bars.map((b) => b.high)),
    lo = Math.min(...bars.map((b) => b.low));
  const pad = (hi - lo) * 0.08 || 0.05;
  const max = hi + pad,
    min = lo - pad;
  const y = (v: number) => (100 * (max - v)) / (max - min) + "%";
  const active = bars.find((b) => b.date === hover) ?? bars[bars.length - 1];
  const focused = hover ? byDate.get(hover) : undefined;
  // 标记与蜡烛共用同一列。按实际宽度错开触控区域，窄屏也能看到完整区间。
  const plot = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(260);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(plot.current!);
    return () => observer.disconnect();
  }, []);
  const last: number[] = [];
  const marks = bars.map((b, i) => {
    if (!byDate.has(b.date)) return -1;
    let lane = 0;
    while (lane < last.length && ((i - last[lane]) * width) / bars.length < 25) lane++;
    last[lane] = i;
    return lane;
  });
  const lanes = Math.max(0, ...marks) + 1;
  return (
    <div onMouseLeave={() => setHover(undefined)}>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-gray-600 my-3">
        <strong>{active.date}</strong>
        <span>开 {price(active.open)}</span>
        <span>高 {price(active.high)}</span>
        <span>低 {price(active.low)}</span>
        <span>收 {price(active.close)}</span>
      </div>
      <div className="flex gap-2 pt-2">
        <div className="h-36 relative text-[10px] text-gray-500 tabular-nums text-right">
          {[max, (max + min) / 2, min].map((v) => (
            <div key={v} className="relative -translate-y-1/2 h-0" style={{ top: y(v) }}>
              <span className="block -translate-y-1/2">{price(v)}</span>
            </div>
          ))}
        </div>
        <div className="min-w-0 flex-1 mx-2.5">
          <div ref={plot}>
            <div className="h-36 relative flex border-y border-gray-100">
              <div className="absolute w-full top-1/2 border-t border-dashed border-gray-200" />
              {bars.map((b, i) => {
                const points = byDate.get(b.date);
                const color =
                  b.close > b.open ? "bg-red-500" : b.close < b.open ? "bg-emerald-600" : "bg-gray-500";
                return (
                  <div
                    key={b.date}
                    onMouseEnter={() => setHover(b.date)}
                    onTouchStart={() => setHover(b.date)}
                    className={"relative flex-1 " + (active === b ? "bg-slate-100" : "")}
                  >
                    <span
                      className={"absolute left-1/2 -translate-x-1/2 w-px " + color}
                      style={{ top: y(b.high), bottom: (100 * (b.low - min)) / (max - min) + "%" }}
                    />
                    <span
                      className={"absolute left-1/2 -translate-x-1/2 w-[65%] max-w-4 min-h-px " + color}
                      style={{
                        top: y(Math.max(b.open, b.close)),
                        height: (100 * Math.abs(b.open - b.close)) / (max - min) + "%",
                      }}
                    />
                    {points && (
                      <button
                        type="button"
                        aria-label={b.date + " " + points.length + " 条事件 " + points[0].event.summary}
                        className="absolute left-1/2 -translate-x-1/2 w-6 h-6 flex justify-center items-center cursor-pointer rounded-full hover:bg-blue-50 focus-visible:outline-blue-500"
                        style={{ top: "calc(100% + " + (4 + marks[i] * 25) + "px)" }}
                        onFocus={() => setHover(b.date)}
                        onClick={() => onPick(b.date)}
                      >
                        <span
                          className={
                            "rounded-full text-[10px] leading-4 text-white font-semibold " +
                            (points.every((a) => a.risk)
                              ? "bg-amber-700"
                              : points.some((a) => a.risk)
                                ? "bg-linear-to-r from-amber-700 from-50% to-blue-700 to-50%"
                                : "bg-blue-700") +
                            (points.length > 1 ? " w-4 h-4" : " w-2.5 h-2.5")
                          }
                        >
                          {points.length > 1 ? points.length : ""}
                        </span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <div
              style={{ marginTop: anchors.length ? 6 + lanes * 25 : 6 }}
              className="flex justify-between text-[11px] text-gray-500"
            >
              {bars.length > 1 && <span>{bars[0].date.slice(5)}</span>}
              {bars.length > 6 && <span>{bars[Math.floor(bars.length / 2)].date.slice(5)}</span>}
              <span>{bars[bars.length - 1].date.slice(5)}</span>
            </div>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-3 text-xs text-gray-500">
        <span>
          <span className="text-amber-600">●</span> 风险
        </span>
        <span>
          <span className="text-blue-600">●</span> 常规
        </span>
        <span>{anchors.length ? "点击标记查看当日事件" : "交易日内暂无已缓存的重大情报"}</span>
      </div>
      {focused && (
        <p className="mt-2 bg-gray-50 text-xs text-gray-700 p-2 rounded-lg break-words line-clamp-3">
          {focused.length} 条 ·{" "}
          {focused
            .map((a) => (a.risk ? "风险 · " : "常规 · ") + (a.event.summary || a.event.ku_id))
            .join(" / ")}
        </p>
      )}
    </div>
  );
}
function Calibration({ id, bound, refresh }: { id: string; bound: boolean; refresh: () => void }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Stock[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(secid?: string | null) {
    setBusy(true);
    setError("");
    try {
      if (secid === undefined) setResults((await intelligenceApi.stocks(id, query)).candidates);
      else {
        await intelligenceApi.bind(id, secid, query);
        refresh();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-3 border-t border-gray-100 pt-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && query.trim()) void run();
        }}
      >
        <input
          className={inputClass + " min-w-0"}
          maxLength={64}
          disabled={busy}
          placeholder="A 股或港股代码、简称"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setResults(undefined);
          }}
        />
        <Button type="submit" size="sm" disabled={busy || !query.trim()}>
          搜索
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-red-600 mt-2">
          {error}
        </p>
      )}
      {results?.length === 0 && <p className="mt-2">没有匹配的股票</p>}
      <div className="max-h-48 overflow-y-auto">
        {results?.map((s) => (
          <button
            className="block w-full text-left py-2 hover:text-blue-700"
            key={s.secid}
            disabled={busy}
            onClick={() => void run(s.secid)}
          >
            绑定 {s.name} · {s.secid}
          </button>
        ))}
      </div>
      <p className="mt-2 text-gray-500">
        仅影响你的关注列表与档案。
        {bound && (
          <Button
            size="sm"
            variant="ghost"
            className="text-red-600"
            disabled={busy}
            onClick={() => void run(null)}
          >
            解绑
          </Button>
        )}
      </p>
    </div>
  );
}

export function MarketPanel({
  id,
  watching,
  onPick,
  revision,
  onAnchors,
  coverage,
}: {
  id: string;
  watching: boolean;
  onPick: (date: string | null) => void;
  revision: number;
  onAnchors: (items: Anchor[]) => void;
  coverage: string;
}) {
  const [range, setRange] = useState("30d");
  const [version, setVersion] = useState(0);
  const [editing, setEditing] = useState(false);
  const [data, setData] = useState<Market>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setData(undefined);
    intelligenceApi
      .market(id, range, signal)
      .then((d) => {
        if (signal.aborted) return;
        setData(d);
        onAnchors(d.status === "bound" ? d.anchors : []);
      })
      .catch(() => {
        if (signal.aborted) return;
        setData({ status: "unavailable" });
        onAnchors([]);
      });
    return () => controller.abort();
  }, [id, range, version, watching, revision, onAnchors]);
  const refresh = () => {
    onPick(null);
    setEditing(false);
    setVersion((v) => v + 1);
  };
  const bound = data?.status === "bound" ? data : null;
  const q = bound?.quote;
  return (
    <Card className="p-4 text-xs text-gray-600">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="break-all">
          {bound ? (
            <>
              <strong className="text-sm text-gray-900">{bound.stock.name}</strong> · {bound.stock.secid} ·{" "}
              {bound.stock.secid.startsWith("116.") ? "港元" : "人民币元"}
            </>
          ) : !data ? (
            "行情加载中…"
          ) : data.status === "unbound" ? (
            "已解绑股票代码"
          ) : data.status === "ambiguous" ? (
            watching ? (
              "有多个同名证券，请校准代码"
            ) : (
              "有多个同名证券，关注后可校准代码"
            )
          ) : data.status === "unmatched" ? (
            watching ? (
              "未精确匹配，请用股票代码或简称校准"
            ) : (
              "未精确匹配，关注后可手动校准"
            )
          ) : data.status === "no_results" ? (
            <>
              {watching ? "未查到证券，可用代码或简称校准" : "未查到证券，关注后可校准"}
              <span className="block">美股和未上市企业暂未覆盖行情，事件情报持续追踪</span>
            </>
          ) : data.status === "unavailable" ? (
            "行情暂不可用"
          ) : (
            "暂未覆盖该市场行情，事件情报持续追踪"
          )}
        </span>
        <div className="flex">
          {(bound || data?.status === "unavailable") && (
            <Button size="sm" variant="ghost" onClick={refresh}>
              刷新
            </Button>
          )}
          {watching && (
            <Button size="sm" variant="ghost" className="text-blue-700" onClick={() => setEditing(!editing)}>
              {editing ? "收起" : "校准代码"}
            </Button>
          )}
        </div>
      </div>
      {watching && editing && <Calibration id={id} bound={!!bound} refresh={refresh} />}
      {bound &&
        (q ? (
          <>
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 my-2 tabular-nums">
              <div className={"flex items-baseline gap-2 font-semibold " + tone(q.change_pct)}>
                <span className="text-2xl">{price(q.price)}</span>
                <span className="text-sm">
                  {price(q.change, true)}　{percent(q.change_pct)}
                </span>
              </div>
              <div className="flex flex-wrap gap-x-4">
                <span>开 {price(q.open)}</span>
                <span>高 {price(q.high)}</span>
                <span>低 {price(q.low)}</span>
              </div>
            </div>
            <p className="text-gray-500">
              {q.stale && <strong className="text-amber-700">过期快照 · </strong>}
              {marketTime(q.as_of ?? q.market_time)} 北京时间 ·{" "}
              {q.source === "eastmoney"
                ? "东方财富"
                : q.source === "tencent"
                  ? "腾讯财经"
                  : (q.source ?? "来源未知")}
            </p>
          </>
        ) : (
          <p className="mt-2">报价暂不可用</p>
        ))}
      {(bound || !data) && (
        <div className="border-t border-gray-100 pt-3 mt-3">
          <div className="flex flex-wrap justify-between items-center gap-2">
            <strong className="text-gray-900 text-sm">
              日 K 线 <span className="text-xs text-gray-500 font-normal">前复权</span>
            </strong>
            <div className="rounded-lg bg-gray-100 p-0.5">
              {["30d", "90d"].map((r) => (
                <button
                  key={r}
                  className={
                    "cursor-pointer px-3 py-1.5 rounded-md " +
                    (r === range ? "bg-white shadow-sm text-blue-700 font-medium" : "")
                  }
                  aria-pressed={r === range}
                  onClick={() => {
                    if (range !== r) {
                      onPick(null);
                      setRange(r);
                    }
                  }}
                >
                  近 {r.slice(0, 2)} 日
                </button>
              ))}
            </div>
          </div>
          {bound && (
            <p className="mt-2 text-gray-500">
              仅标注已缓存的重大情报{" "}
              <span className="inline-block">{coverage ? "事件覆盖 " + coverage : "事件覆盖区间未知"}</span>
            </p>
          )}
          {bound?.history_stale && <p className="text-amber-700 mt-2">历史行情来自缓存，可能已过期</p>}
          {bound &&
            (bound.bars.length ? (
              <Chart bars={bound.bars} anchors={bound.anchors} onPick={onPick} />
            ) : (
              <p className="mt-2">暂无可用日 K 线</p>
            ))}
        </div>
      )}
    </Card>
  );
}
