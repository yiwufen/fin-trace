import { DEFAULT_INTELLIGENCE_CONFIG } from "../config.js";
import { extractEntityProfiles } from "../kg/normalize.js";
import type { IntelligenceDatabase as DB } from "../db/database.js";
import { getEventsByKuIds, nextProfileOrder, writeMarketProfile } from "../db/repositories.js";
import { isObject, marketGateway } from "../kg/market.js";

export interface Stock {
  secid: string;
  symbol: string;
  name: string;
}
interface BindingRow {
  id: string;
  canonical_name: string;
  secid: string | null;
  name: string | null;
  market_bound_at: number | null;
  market_match_state: "unmatched" | "ambiguous" | "no_results" | "unsupported" | null;
  /** Sync 主数据明确标记上游不提供支持的代码：有标记且无绑定时跳过按名称 search_stocks */
  master_no_market: number;
}
const bindingSql = `SELECT e.id,e.canonical_name,COALESCE(w.market_override,e.market_secid) secid,
 COALESCE(w.market_override_name,e.market_name) name,e.market_bound_at,e.market_match_state,e.master_no_market
 FROM entities e LEFT JOIN watchlists w ON w.entity_id=e.id AND w.user_id=?`;

const oneDay = 86400000;
const exchangeDate = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
export function eventDay(value: string | null, grain: string | null) {
  if (!value || /^(year|quarter|month|week)$/i.test(grain ?? "") || !/^\d{4}-\d\d-\d\d(?:$|[T ])/.test(value))
    return null;
  const day = value.slice(0, 10);
  const midnight = Date.parse(day);
  if (!Number.isFinite(midnight) || exchangeDate(midnight) !== day) return null;
  if (value.length === 10 || grain === "day") return day;
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + "+08:00");
  return Number.isFinite(ms) ? exchangeDate(ms) : null;
}
const risks = new Set([
  "debt_default",
  "legal_proceeding",
  "risk_warning",
  "rating_change",
  "regulatory_action",
  "sanction",
]);
function anchors(db: DB, id: string, dates: string[], allowed: string[] | null) {
  if (!dates.length) return [];
  const days = new Set(dates);
  // 只按实际发生时间定位。预筛前后各留一天，兼容带时区的原始 KU。
  const rows = db.all<{ ku_id: string; event_type: string; event_time: string; time_grain: string | null }>(
    `SELECT DISTINCT e.ku_id,e.event_type,e.event_time,e.time_grain FROM events e JOIN event_entities ee ON ee.ku_id=e.ku_id
 WHERE ee.entity_id=? AND e.event_time>=? AND e.event_time<? ORDER BY e.event_time DESC,e.ku_id`,
    id,
    exchangeDate(Date.parse(dates[0]) - oneDay),
    exchangeDate(Date.parse(dates[dates.length - 1]) + 2 * oneDay),
  );
  const ids = rows
    .filter(
      (row) =>
        (!allowed || allowed.includes(row.event_type)) &&
        days.has(eventDay(row.event_time, row.time_grain) ?? ""),
    )
    .map((row) => row.ku_id);
  return getEventsByKuIds(db, ids).map((event) => ({
    date: eventDay(event.event_time, event.time_grain),
    risk: risks.has(event.event_type),
    event,
  }));
}

export function validSecid(id: string) {
  return /^(?:[01]\.\d{6}|116\.\d{5})$/.test(id);
}
const numeric = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const gateway = marketGateway();
export class MarketService {
  private pending = new Map<string, Promise<boolean>>();
  private stopped = false;
  private retry = new Map<string, ReturnType<typeof setTimeout>>();
  private failures = new Map<string, number>();
  private refreshTimer?: ReturnType<typeof setTimeout>;
  constructor(
    private db: DB,
    private call = gateway,
    private eventTypes = DEFAULT_INTELLIGENCE_CONFIG.sync.feed_event_types,
    private retryMs = 30000,
  ) {}
  stop() {
    this.stopped = true;
    clearTimeout(this.refreshTimer);
    for (const timer of this.retry.values()) clearTimeout(timer);
    this.retry.clear();
    this.failures.clear();
  }
  async search(query: string): Promise<Stock[] | null> {
    return (await this.lookup(query))?.candidates ?? null;
  }
  private async lookup(query: string) {
    const data = await this.call("search_stocks", { query, limit: 50 });
    if (!Array.isArray(data?.candidates) || (!data.candidates.length && String(data.note).includes("failed")))
      return null;
    // 空响应没有上市信息。仅将名称精确且编码自洽的范围外正股视作未覆盖证据。
    const outside = data.candidates.some((c) =>
      isObject(c) && c.asset_type === "stock" && typeof c.name === "string" && c.name.trim() === query &&
      typeof c.symbol === "string" && !!c.symbol.trim() && /^\d+$/.test(String(c.market)) &&
      !["0", "1", "116"].includes(String(c.market)) && c.secid === String(c.market) + "." + c.symbol,
    );
    const candidates = data.candidates.flatMap((c) => {
      if (
        !isObject(c) ||
        c.asset_type !== "stock" ||
        typeof c.secid !== "string" ||
        !validSecid(c.secid) ||
        typeof c.name !== "string" ||
        !c.name.trim() ||
        typeof c.symbol !== "string" ||
        c.secid !== String(c.market) + "." + c.symbol
      )
        return [];
      return [{ secid: c.secid, symbol: c.symbol, name: c.name }];
    });
    return { candidates, outside };
  }
  async calibrate(user: string, id: string, secid: string | null, query: string, generation?: string) {
    const watch = this.db.get<{ watch_generation: string }>(
      "SELECT watch_generation FROM watchlists WHERE user_id=? AND entity_id=?",
      user,
      id,
    );
    if (!watch || (generation && generation !== watch.watch_generation)) return 403;
    const candidates = secid ? await this.search(query) : [];
    if (!candidates) return 503;
    const selected = candidates.find((c) => c.secid === secid);
    if (secid && !selected) return 400;
    const result = this.db
      .prepare(
        "UPDATE watchlists SET market_override=?,market_override_name=?,watch_generation=lower(hex(randomblob(16))) WHERE user_id=? AND entity_id=? AND watch_generation=?",
      )
      .run(secid ?? "", selected?.name ?? null, user, id, watch.watch_generation);
    return result.changes ? 200 : 403;
  }
  // 启动后串行补齐旧关注。列表请求只读绑定，不触发逐股搜索。
  // 上游主数据已明确无 A/H 映射的主体不再按名称自动猜测；按 KG ID 校验的 refreshAuthority 仍可更正。
  async backfill() {
    const rows = this.db.all<{ id: string }>(
      `SELECT DISTINCT e.id FROM entities e JOIN watchlists w ON w.entity_id=e.id
       WHERE w.market_override IS NULL AND e.market_secid IS NULL AND e.resolution_status='verified' AND e.master_no_market=0`,
    );
    for (const row of rows) {
      if (this.stopped) return;
      await this.resolve(row.id);
    }
  }
  // 已关注主体也要接收后续画像更正。按 KG ID 校验后写入，不按名称猜测归属。
  async refreshAuthority() {
    const rows = this.db.all<{ id: string; kg_entity_id: string; canonical_name: string }>(
      `SELECT DISTINCT e.id,e.kg_entity_id,e.canonical_name FROM entities e JOIN watchlists w ON w.entity_id=e.id
       WHERE e.kg_entity_id IS NOT NULL AND e.resolution_status='verified'`,
    );
    for (let i = 0; i < rows.length; i += 10) {
      const batch = rows.slice(i, i + 10);
      // 每批独立发出，等待上一批时可能有前台或其他轮次请求插入。
      const order = nextProfileOrder(this.db);
      const result = await this.call("search_knowledge", {
        entities: batch.map((e) => e.canonical_name),
        intent: "ENTITY_OVERVIEW",
        top_k: 20,
      });
      if (this.stopped) return;
      for (const profile of extractEntityProfiles(result)) {
        const row = batch.find((e) => e.kg_entity_id === profile.kg_entity_id);
        if (!row || !profile.secid || !validSecid(profile.secid)) continue;
        writeMarketProfile(this.db, row.id, row.kg_entity_id, profile.secid, profile.name, order, Date.now());
      }
    }
  }

  start(onError: () => void) {
    const refresh = async () => {
      try {
        await this.refreshAuthority();
        if (!this.stopped) await this.backfill();
      } catch {
        onError();
      }
      if (!this.stopped) this.refreshTimer = setTimeout(refresh, 6 * 3600000).unref();
    };
    void this.backfill().catch(onError);
    this.refreshTimer = setTimeout(refresh, 60000).unref();
  }

  resolve(id: string): Promise<boolean> {
    const existing = this.pending.get(id);
    if (existing) return existing;
    clearTimeout(this.retry.get(id));
    this.retry.delete(id);
    const job = this.match(id)
      .then((ok) => {
        if (ok) this.failures.delete(id);
        if (!ok && !this.stopped) {
          const failures = this.failures.get(id) ?? 0;
          this.failures.set(id, failures + 1);
          const timer = setTimeout(
            () => {
              this.retry.delete(id);
              if (this.db.get("SELECT 1 FROM watchlists WHERE entity_id=? AND market_override IS NULL", id)) {
                void this.resolve(id).catch(() => {
                  /* 定期补齐会再次尝试 */
                });
              } else this.failures.delete(id);
            },
            Math.min(3600000, this.retryMs * 2 ** failures),
          ).unref();
          this.retry.set(id, timer);
        }
        return ok;
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, job);
    return job;
  }
  private async match(id: string) {
    const row = this.db.get<BindingRow>(
      bindingSql + " WHERE e.id=? AND e.resolution_status='verified'",
      "",
      id,
    );
    // 有标记且无绑定：上游明确无支持的代码，不再按名称调用 search_stocks（报价走"未覆盖"）
    if (!row || row.secid || row.master_no_market || Date.now() - (row.market_bound_at ?? 0) < oneDay) return true;
    // 别名可能指向上市母公司。仅接受主体名称唯一精确命中的正股。
    const query = row.canonical_name.trim();
    const result = await this.lookup(query);
    if (!result || this.stopped) return false;
    const { candidates, outside } = result;
    const exact = candidates.filter((c) => c.name.trim() === query.trim());
    const stock = exact.length === 1 && !outside ? exact[0] : null;
    // 全称可能查不到证券简称，不能据此判定市场未覆盖。
    let state: BindingRow["market_match_state"] = null;
    if (!stock) {
      if (exact.length) state = "ambiguous";
      else if (candidates.length) state = "unmatched";
      else state = outside ? "unsupported" : "no_results";
    }
    // 查询飞行期间若已写入主数据标记或较新绑定，本次按名称猜测的结果不得写回
    this.db.run(
      `UPDATE entities SET market_secid=?,market_symbol=?,market_name=?,market_bound_at=?,market_match_state=?
        WHERE id=? AND canonical_name=? AND market_secid IS NULL AND master_no_market=0`,
      stock?.secid ?? null,
      stock?.symbol ?? null,
      stock?.name ?? null,
      Date.now(),
      state,
      id,
      row.canonical_name,
    );
    return true;
  }
  private async quotes(ids: string[]) {
    const symbols = [...new Set(ids)];
    const batches = [];
    for (let i = 0; i < symbols.length; i += 50) batches.push(symbols.slice(i, i + 50));
    const results = await Promise.all(
      batches.map(async (batch) => {
        const data = await this.call("get_stock_quotes", { symbols: batch });
        if (!Array.isArray(data?.quotes)) return [];
        return data.quotes.flatMap((q) => {
          if (!isObject(q) || typeof q.secid !== "string" || !batch.includes(q.secid)) return [];
          return [
            {
              secid: q.secid,
              price: numeric(q.price),
              change: numeric(q.change),
              change_pct: numeric(q.change_pct),
              open: numeric(q.open),
              high: numeric(q.high),
              low: numeric(q.low),
              market_time: typeof q.market_time === "string" ? q.market_time : null,
              source: typeof q.source === "string" ? q.source : null,
              stale: q.stale === true || !!q.as_of || (data.degraded === true && q.stale !== false),
              as_of: typeof q.as_of === "string" ? q.as_of : null,
            },
          ];
        });
      }),
    );
    return new Map(results.flat().map((q) => [q.secid, q]));
  }
  async watchlist(user: string) {
    const rows = this.db.all<BindingRow>(bindingSql + " WHERE w.user_id IS NOT NULL", user);
    const pending = new Set(this.pending.keys());
    const quotes = await this.quotes(rows.flatMap((r) => (r.secid ? [r.secid] : [])));
    const items = rows.map((r) => {
      const quote = quotes.get(r.secid ?? "") ?? null;
      return {
        entity_id: r.id,
        secid: r.secid || null,
        pending: r.secid === null && pending.has(r.id),
        quote,
        degraded: r.secid === null ? this.retry.has(r.id) : !!r.secid && (!quote || quote.stale),
      };
    });
    return { items, degraded: items.some((i) => i.degraded) };
  }
  async profile(user: string, id: string, range: "30d" | "90d", now = Date.now()) {
    const read = () => this.db.get<BindingRow>(bindingSql + " WHERE e.id=?", user, id);
    let row = read();
    if (row?.secid === null) {
      if (!(await this.resolve(id))) return { status: "unavailable", degraded: true };
      row = read();
    }
    const secid = row?.secid;
    if (!secid)
      return { status: secid === "" ? "unbound" : (row?.market_match_state ?? "unmatched"), degraded: false };
    const start_date = exchangeDate(now - (range === "30d" ? 29 : 89) * oneDay),
      end_date = exchangeDate(now);
    const [quotes, history] = await Promise.all([
      this.quotes([secid]),
      this.call("get_stock_history", { symbol: secid, start_date, end_date, adjust: "qfq", limit: 90 }),
    ]);
    const quote = quotes.get(secid) ?? null;
    const raw =
      history?.secid === secid && history.adjust === "qfq" && Array.isArray(history.bars) ? history.bars : [];
    const seen = new Set<string>();
    const bars = raw
      .flatMap((b) => {
        if (
          !isObject(b) ||
          typeof b.date !== "string" ||
          b.date < start_date ||
          b.date > end_date ||
          eventDay(b.date, null) !== b.date ||
          seen.has(b.date)
        )
          return [];
        const open = numeric(b.open),
          close = numeric(b.close),
          high = numeric(b.high),
          low = numeric(b.low);
        if (
          open === null ||
          close === null ||
          high === null ||
          low === null ||
          high < Math.max(open, close) ||
          low > Math.min(open, close)
        )
          return [];
        seen.add(b.date);
        return [{ date: b.date, open, close, high, low }];
      })
      .sort((a, b) => a.date.localeCompare(b.date));
    const history_stale = history?.degraded === true;
    return {
      status: "bound",
      stock: { secid, name: row?.name, symbol: secid.split(".")[1] },
      range,
      quote,
      bars,
      history_stale,
      degraded: !quote || quote.stale || history_stale || !bars.length,
      anchors: anchors(
        this.db,
        id,
        bars.map((b) => b.date),
        this.eventTypes,
      ),
    };
  }
}
