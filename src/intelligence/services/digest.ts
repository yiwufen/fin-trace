// 统一聚合引擎 — 站内「今日重点速览」与站外定时日报共用 100% 同一聚合与去重口径
// 严格对齐 #54 三级信号分级（high / normal / low）与 cluster_id 归并规则；0 LLM 调用、0 额度扣减

import type { IntelligenceDatabase } from "../db/database.js";
import type { IntelligenceConfig } from "../config.js";
import {
  getNotificationSettingsRow, listQuietDeferredItemIds, listWatches, queryDigestRows,
  type DigestItemRow,
} from "../db/repositories.js";
import type { DigestEntry, DigestQuoteSnapshot, DigestResult, SignalLevel } from "../types.js";
import { highestSignalLevel } from "./signal.js";
import { parseAlertMeta, reasonForUser } from "./feed.js";

const HOUR_MS = 3_600_000;
const QUOTE_TIMEOUT_MS = 5_000;

export interface MarketWatchlistLike {
  watchlist(userId: string): Promise<{
    items: Array<{
      entity_id: string;
      secid: string | null;
      quote: {
        secid: string;
        price: number | null;
        change: number | null;
        change_pct: number | null;
        market_time: string | null;
        stale: boolean;
      } | null;
      pending: boolean;
      degraded: boolean;
    }>;
    degraded: boolean;
  }>;
}

export interface BuildDigestOptions {
  now?: number;
  windowHours?: number;
  windowStartMs?: number;
  includeQuietDeferred?: boolean;
  includeQuotes?: boolean;
  market?: MarketWatchlistLike | null;
  timezone?: string;
}

export function digestGroupKey(row: Pick<DigestItemRow, "cluster_id" | "ku_id">): string {
  return row.cluster_id ? `cluster:${row.cluster_id}` : `ku:${row.ku_id}`;
}

/** 与 feed.ts:buildFeedItems 100% 相同的代表条目决胜规则 */
export function selectRepresentativeRow<T extends Pick<DigestItemRow, "summary" | "sort_at" | "first_seen_at" | "ku_id">>(
  rows: readonly T[],
): T {
  return [...rows].sort(
    (a, b) => b.summary.length - a.summary.length
      || b.sort_at - a.sort_at
      || b.first_seen_at - a.first_seen_at
      || (a.ku_id < b.ku_id ? -1 : a.ku_id > b.ku_id ? 1 : 0),
  )[0];
}

export function rowToDigestEntry(
  rows: readonly DigestItemRow[],
  options: { quietDeferred?: boolean; quoteByEntity?: Map<string, DigestQuoteSnapshot> } = {},
): DigestEntry {
  const hasDirect = rows.some((r) => r.kind === "direct");
  const kind = hasDirect ? "direct" : "indirect";
  const relevantRows = hasDirect ? rows.filter((r) => r.kind === "direct") : rows;
  const rep = selectRepresentativeRow(relevantRows);
  const groupSignal = highestSignalLevel(rows.map((r) => (r.signal_level as SignalLevel) || "normal"));
  const names = [...new Set([rep.target_entity_name, ...relevantRows.map((r) => r.target_entity_name)])];
  const readTimes = rows.flatMap((r) => (r.read_at === null ? [] : [r.read_at]));
  const readAt = readTimes.length === rows.length ? Math.min(...readTimes) : null;
  const quote = options.quoteByEntity?.get(rep.target_entity_id) ?? null;
  const alertMeta = kind === "indirect"
    ? parseAlertMeta(rep.alert_meta, rep.target_canonical_name, rep.target_entity_name)
    : null;

  return {
    group_key: digestGroupKey(rep),
    item_id: rep.id,
    ku_id: rep.ku_id,
    target_entity_id: rep.target_entity_id,
    target_entity_name: rep.target_entity_name,
    target_entity_names: names,
    kind,
    signal_level: groupSignal,
    event_type: rep.event_type,
    title: rep.title,
    summary: rep.summary,
    relevance_reason: reasonForUser(rep.relevance_reason, rep.target_canonical_name, rep.target_entity_name),
    impact_status: rep.impact_status as DigestEntry["impact_status"],
    event_time: rep.event_time,
    time_resolution: rep.time_resolution,
    time_grain: rep.time_grain,
    source_name: rep.source_name,
    source_url: rep.source_url,
    sort_at: Math.max(...rows.map((r) => r.sort_at)),
    read_at: readAt,
    related_count: Math.max(0, rows.length - 1),
    ...(options.quietDeferred ? { quiet_deferred: true } : {}),
    ...(alertMeta ? { alert_meta: alertMeta } : {}),
    quote,
  };
}

async function fetchQuotesSafely(
  db: IntelligenceDatabase,
  userId: string,
  market?: MarketWatchlistLike | null,
): Promise<{ quotes: DigestQuoteSnapshot[]; degraded: boolean }> {
  if (!market) return { quotes: [], degraded: false };
  const watches = listWatches(db, userId);
  const nameByEntity = new Map(watches.map((w) => [w.entity_id, w.display_name || w.canonical_name] as const));

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      market.watchlist(userId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("行情拉取超时")), QUOTE_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    const quotes: DigestQuoteSnapshot[] = [];
    for (const item of res.items) {
      if (!item.secid || !item.quote) continue;
      const symbol = item.secid.includes(".") ? item.secid.split(".")[1] : item.secid;
      quotes.push({
        entity_id: item.entity_id,
        entity_name: nameByEntity.get(item.entity_id) ?? item.entity_id,
        secid: item.secid,
        symbol,
        price: item.quote.price,
        change: item.quote.change,
        change_pct: item.quote.change_pct,
        market_time: item.quote.market_time,
        stale: item.quote.stale,
      });
    }
    return { quotes, degraded: res.degraded };
  } catch {
    return { quotes: [], degraded: true };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SIGNAL_ORDER: Record<SignalLevel, number> = { high: 3, normal: 2, low: 1 };

export async function buildUserDigest(
  db: IntelligenceDatabase,
  userId: string,
  config: IntelligenceConfig,
  options: BuildDigestOptions = {},
): Promise<DigestResult> {
  const now = options.now ?? Date.now();
  const windowHours = Math.min(Math.max(Math.floor(options.windowHours ?? 24), 1), 168);
  const windowStartMs = options.windowStartMs ?? (now - windowHours * HOUR_MS);
  const dayBoundaryStartMs = now - Math.max(48, windowHours) * HOUR_MS;
  const userSettings = getNotificationSettingsRow(db, userId);
  const timezone = options.timezone ?? userSettings?.timezone ?? "Asia/Shanghai";

  const deferredSinceMs = Math.max(windowStartMs, now - 48 * HOUR_MS);
  const deferredItemIds = options.includeQuietDeferred
    ? listQuietDeferredItemIds(db, userId, deferredSinceMs)
    : [];
  const deferredItemSet = new Set(deferredItemIds);

  const rows = queryDigestRows(db, {
    userId,
    windowStartMs,
    dayBoundaryStartMs,
    indirectEnabled: config.indirect_enabled,
    extraItemIds: deferredItemIds,
  });

  const { quotes, degraded } = options.includeQuotes === false
    ? { quotes: [], degraded: false }
    : await fetchQuotesSafely(db, userId, options.market);
  const quoteByEntity = new Map(quotes.map((q) => [q.entity_id, q] as const));

  // 按 cluster_id / ku_id 严格去重归并
  const groups = new Map<string, DigestItemRow[]>();
  for (const row of rows) {
    const key = digestGroupKey(row);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const highlights: DigestEntry[] = [];
  const indirectClues: DigestEntry[] = [];
  const routine: DigestEntry[] = [];
  let filteredLowCount = 0;
  let quietDeferredCount = 0;

  for (const groupRows of groups.values()) {
    const isDeferred = groupRows.some((r) => deferredItemSet.has(r.id));
    const entry = rowToDigestEntry(groupRows, { quietDeferred: isDeferred, quoteByEntity });

    if (entry.signal_level === "low") {
      filteredLowCount += 1;
      continue;
    }

    if (isDeferred) quietDeferredCount += 1;

    if (entry.kind === "indirect") {
      indirectClues.push(entry);
    } else if (entry.signal_level === "high") {
      highlights.push(entry);
    } else {
      routine.push(entry);
    }
  }

  highlights.sort((a, b) => Number(!!b.quiet_deferred) - Number(!!a.quiet_deferred) || b.sort_at - a.sort_at);
  indirectClues.sort((a, b) => SIGNAL_ORDER[b.signal_level] - SIGNAL_ORDER[a.signal_level] || b.sort_at - a.sort_at);
  routine.sort((a, b) => b.sort_at - a.sort_at);

  const totalEffective = highlights.length + indirectClues.length + routine.length;

  return {
    generated_at: now,
    window_start_ms: windowStartMs,
    window_end_ms: now,
    window_hours: windowHours,
    timezone,
    has_effective_updates: totalEffective > 0,
    stats: {
      total_effective: totalEffective,
      high_count: highlights.length,
      indirect_count: indirectClues.length,
      routine_count: routine.length,
      filtered_low_count: filteredLowCount,
      quiet_deferred_count: quietDeferredCount,
    },
    highlights,
    indirect_clues: indirectClues,
    routine,
    quotes,
    quotes_degraded: degraded,
  };
}
