// 批量粘贴导入自选股服务 — 输入解析、并发限流（4）实体解析预览与部分成功批量关注

import type { IntelligenceDatabase } from "../db/database.js";
import type { IntelligenceConfig } from "../config.js";
import type { KgGatewayLike } from "../kg/gateway.js";
import {
  countWatches, findEntitiesByMarketCode, getEntityAliases, listWatches,
} from "../db/repositories.js";
import {
  isOrganizationType, nameKey, searchEntities, type EntitySearchContext,
} from "../kg/entity-resolver.js";
import type {
  BatchAddFailure, BatchAddResponse, BatchResolveItem, BatchResolveResponse,
  EntityCandidate, EntityRecord, WatchlistEntry,
} from "../types.js";
import { addWatch } from "./watchlist.js";

export const BATCH_MAX_ITEMS = 50;
export const BATCH_MAX_TEXT_BYTES = 10 * 1024;
export const BATCH_RESOLVE_CONCURRENCY = 4;

const ENGLISH_COMPANY_SUFFIX = /\b(?:ltd|inc|corp|co|llc|plc|group|holdings|limited)\.?(?=\s|$)/i;
// 列表序号前缀：1. / 01. （点后须有空白，避免误伤 600519.SH）、1、 / 1) / 1） / - / •
const LEADING_LIST_PREFIX = /^\s*(?:\d{1,3}\s*[、)）]\s*|\d{1,3}\.\s+|[-•*·]\s*)/;

// 股票代码格式：600519 / 600519.SH / SH600519 / 000001.SZ / SZ000001 / 00700 / 00700.HK / HK00700
const STOCK_CODE_PATTERN = /^(?:(SH|SZ|BJ|HK)[.\s-]?(\d{5,6})|(\d{5,6})(?:[.\s-]?(SH|SZ|BJ|HK))?)$/i;

export interface ParsedBatchToken {
  raw: string;
  normalizedCode: string | null;
}

export interface ParseBatchResult {
  tokens: ParsedBatchToken[];
  duplicate_count: number;
  truncated_count: number;
  invalid_inputs: string[];
}

export function extractStockCode(raw: string): string | null {
  const normalized = raw.normalize("NFKC").trim();
  const match = normalized.match(STOCK_CODE_PATTERN);
  if (!match) return null;
  const digits = match[2] ?? match[3];
  if (!digits) return null;
  const market = (match[1] ?? match[4] ?? "").toUpperCase();
  if (market === "HK" && digits.length !== 5) return null;
  if ((market === "SH" || market === "SZ" || market === "BJ") && digits.length !== 6) return null;
  if (!market && digits.length !== 5 && digits.length !== 6) return null;
  return digits;
}

/** 解析用户粘贴的自选股清单：支持换行、中英文逗号、顿号、分号、Tab、空格与序号前缀 */
export function parseBatchWatchInput(rawText: string): ParseBatchResult {
  const normalizedText = rawText.normalize("NFKC");
  const lines = normalizedText.split(/\r\n|\r|\n/);

  const rawTokens: string[] = [];
  for (const line of lines) {
    const strippedLine = line.trim().replace(LEADING_LIST_PREFIX, "").trim();
    if (!strippedLine) continue;
    for (const seg of strippedLine.split(/[,，、;；\t]+/)) {
      const cleaned = seg.trim().replace(LEADING_LIST_PREFIX, "").trim();
      if (!cleaned) continue;
      if (!ENGLISH_COMPANY_SUFFIX.test(cleaned) && /\s+/.test(cleaned)) {
        for (const piece of cleaned.split(/\s+/)) {
          const sub = piece.trim().replace(LEADING_LIST_PREFIX, "").trim();
          if (sub) rawTokens.push(sub);
        }
      } else {
        rawTokens.push(cleaned);
      }
    }
  }

  const seen = new Set<string>();
  const valid: ParsedBatchToken[] = [];
  const invalidInputs: string[] = [];
  let duplicateCount = 0;

  for (const token of rawTokens) {
    const code = extractStockCode(token);
    if (!code && (token.length < 2 || token.length > 80)) {
      invalidInputs.push(token);
      continue;
    }
    const dedupKey = code ? `code:${code}` : `name:${nameKey(token)}`;
    if (!dedupKey || dedupKey === "name:") {
      invalidInputs.push(token);
      continue;
    }
    if (seen.has(dedupKey)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(dedupKey);
    valid.push({ raw: token, normalizedCode: code });
  }

  const truncatedCount = Math.max(0, valid.length - BATCH_MAX_ITEMS);
  const tokens = valid.slice(0, BATCH_MAX_ITEMS);

  return {
    tokens,
    duplicate_count: duplicateCount,
    truncated_count: truncatedCount,
    invalid_inputs: invalidInputs,
  };
}

export interface MarketSearchLike {
  search(query: string): Promise<Array<{ secid: string; symbol?: string; code?: string; name: string; market?: string }> | null>;
}

export interface BatchResolveDeps {
  db: IntelligenceDatabase;
  gateway: KgGatewayLike | null;
  config: IntelligenceConfig;
  market?: MarketSearchLike | null;
  now?: () => number;
  concurrency?: number;
}

function entityToCandidate(db: IntelligenceDatabase, entity: EntityRecord): EntityCandidate {
  const aliases = getEntityAliases(db, entity.id);
  const identified = entity.resolution_status === "verified" && !!entity.kg_entity_id;
  const org = isOrganizationType(entity.entity_type);
  return {
    id: entity.id,
    name: entity.canonical_name,
    entity_type: entity.entity_type,
    aliases: aliases.filter((a) => a !== entity.canonical_name),
    resolution_status: entity.resolution_status,
    kg_entity_id: entity.kg_entity_id,
    subscribable: identified && org,
  };
}

function isExactCandidate(c: EntityCandidate, query: string): boolean {
  const key = nameKey(query);
  if (!key) return false;
  return nameKey(c.name) === key || c.aliases.some((a) => nameKey(a) === key);
}

async function resolveOneToken(
  token: ParsedBatchToken,
  searchCtx: EntitySearchContext,
  watchedIds: Set<string>,
  market: MarketSearchLike | null | undefined,
  now: number,
): Promise<BatchResolveItem> {
  // 1. A/H 股代码优先查本地 market_symbol/market_secid
  let queryForKg = token.raw;
  if (token.normalizedCode) {
    const byCode = findEntitiesByMarketCode(searchCtx.db, token.normalizedCode)
      .map((e) => entityToCandidate(searchCtx.db, e))
      .filter((c) => c.subscribable);
    if (byCode.length === 1) {
      const hit = byCode[0];
      return {
        raw: token.raw,
        normalized_code: token.normalizedCode,
        status: watchedIds.has(hit.id) ? "already_watched" : "matched",
        matched_entity: hit,
      };
    }
    if (byCode.length > 1) {
      return {
        raw: token.raw,
        normalized_code: token.normalizedCode,
        status: "ambiguous",
        candidates: byCode.slice(0, 5),
        reason: "代码命中多个主体，请手动确认",
      };
    }
    // 本地未命中代码 → 尝试通过行情搜索换取股票简称再查 KG
    if (market) {
      try {
        const stocks = await market.search(token.normalizedCode);
        const exactStock = stocks?.find((s) => s.symbol === token.normalizedCode || s.code === token.normalizedCode) ?? stocks?.[0];
        if (exactStock?.name) {
          queryForKg = exactStock.name;
        }
      } catch {
        // 行情不可用时继续用原始词条查 KG
      }
    }
  }

  // 2. 通过实体搜索解析
  const result = await searchEntities(searchCtx, queryForKg, now);
  const subscribable = result.candidates.filter((c) => c.subscribable);
  if (subscribable.length === 0) {
    const blocked = result.candidates.find((c) => !c.subscribable);
    return {
      raw: token.raw,
      normalized_code: token.normalizedCode,
      status: "not_found",
      reason: blocked?.blocked_reason ?? (result.degraded ? "图谱搜索暂时不可用" : "未找到可关注的公司或机构"),
    };
  }

  const exactMatches = subscribable.filter((c) => isExactCandidate(c, queryForKg) || isExactCandidate(c, token.raw));
  if (exactMatches.length === 1) {
    const hit = exactMatches[0];
    return {
      raw: token.raw,
      normalized_code: token.normalizedCode,
      status: watchedIds.has(hit.id) ? "already_watched" : "matched",
      matched_entity: hit,
    };
  }

  if (subscribable.length === 1 && !result.ambiguous) {
    const hit = subscribable[0];
    return {
      raw: token.raw,
      normalized_code: token.normalizedCode,
      status: watchedIds.has(hit.id) ? "already_watched" : "matched",
      matched_entity: hit,
    };
  }

  return {
    raw: token.raw,
    normalized_code: token.normalizedCode,
    status: "ambiguous",
    candidates: subscribable.slice(0, 5),
    reason: exactMatches.length >= 2 ? "存在多个同名公司，请选择具体主体" : "存在多个相近候选，请手动确认",
  };
}

/** 固定并发上限（4）批量解析自选股文本 */
export async function resolveBatchWatchlist(
  deps: BatchResolveDeps,
  userId: string,
  rawText: string,
): Promise<BatchResolveResponse> {
  const now = deps.now?.() ?? Date.now();
  const parsed = parseBatchWatchInput(rawText);
  const watches = listWatches(deps.db, userId);
  const watchedIds = new Set(watches.map((w) => w.entity_id));
  const remainingQuota = Math.max(0, deps.config.limits.watchlist_per_user - watches.length);

  const searchCtx: EntitySearchContext = {
    db: deps.db,
    gateway: deps.gateway,
    kgTimeoutMs: deps.config.search.kg_timeout_ms,
    maxCandidates: deps.config.search.max_candidates,
    minQueryLength: deps.config.search.min_query_length,
    cacheTtlMs: deps.config.search.cache_ttl_ms,
  };

  const concurrency = Math.max(1, Math.min(deps.concurrency ?? BATCH_RESOLVE_CONCURRENCY, 8));
  const items: BatchResolveItem[] = new Array(parsed.tokens.length);
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (true) {
      const currentIdx = nextIdx;
      nextIdx += 1;
      if (currentIdx >= parsed.tokens.length) break;
      items[currentIdx] = await resolveOneToken(
        parsed.tokens[currentIdx],
        searchCtx,
        watchedIds,
        deps.market,
        now,
      );
    }
  }

  const workerCount = Math.min(concurrency, parsed.tokens.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return {
    total_parsed: parsed.tokens.length,
    duplicate_count: parsed.duplicate_count,
    truncated_count: parsed.truncated_count,
    invalid_inputs: parsed.invalid_inputs,
    remaining_quota: remainingQuota,
    items,
  };
}

export interface BatchAddItemInput {
  entity_id: string;
  query?: string;
}

/** 批量提交关注（服务端按 entity_id 去重、逐条调用 addWatch、支持部分成功） */
export function commitBatchWatchlist(
  db: IntelligenceDatabase,
  userId: string,
  config: IntelligenceConfig,
  rawItems: readonly BatchAddItemInput[],
  now = Date.now(),
): BatchAddResponse {
  const seen = new Set<string>();
  const uniqueItems: BatchAddItemInput[] = [];
  for (const item of rawItems) {
    const id = typeof item.entity_id === "string" ? item.entity_id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueItems.push({ entity_id: id, query: typeof item.query === "string" ? item.query : undefined });
    if (uniqueItems.length >= BATCH_MAX_ITEMS) break;
  }

  const added: WatchlistEntry[] = [];
  const alreadyWatched: string[] = [];
  const failed: BatchAddFailure[] = [];

  return db.transaction(() => {
    for (const item of uniqueItems) {
      const res = addWatch(db, userId, item.entity_id, config, now, item.query);
      if (!res.ok) {
        failed.push({
          entity_id: item.entity_id,
          code: res.code ?? "error",
          error: res.message ?? "无法关注",
        });
      } else if (res.created && res.entry) {
        added.push(res.entry);
      } else {
        alreadyWatched.push(item.entity_id);
      }
    }

    const count = countWatches(db, userId);
    const limit = config.limits.watchlist_per_user;
    return {
      ok: true as const,
      added,
      already_watched: alreadyWatched,
      failed,
      count,
      limit,
      remaining: Math.max(0, limit - count),
    };
  });
}
