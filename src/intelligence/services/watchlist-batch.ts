// 批量粘贴导入自选股服务 — 输入解析、并发限流（4）实体解析预览与部分成功批量关注
// Sprint 4A：名称与代码走同一个 searchEntities（Sync 主数据优先）；旧"股票代码 → 行情名称 → KG"逻辑只在 Sync 不可用的 legacy 分支生效

import type { IntelligenceDatabase } from "../db/database.js";
import type { IntelligenceConfig } from "../config.js";
import type { KgGatewayLike } from "../kg/gateway.js";
import {
  countWatches, findEntitiesByMarketCode, getEntityAliases, getEntityMarketBinding, isValidMarketSecid, listWatches,
} from "../db/repositories.js";
import {
  isOrganizationType, nameKey, searchEntities, type EntitySearchContext, type EntitySearchResult, type SyncSearchClientLike,
} from "../kg/entity-resolver.js";
import { SYNC_ENTITY_SEARCH_EXACT_REASONS } from "../kg/sync-client.js";
import type {
  BatchAddFailure, BatchAddResponse, BatchResolveItem, BatchResolveResponse,
  EntityCandidate, EntityRecord, WatchlistEntry,
} from "../types.js";
import { addWatch } from "./watchlist.js";

export const BATCH_MAX_ITEMS = 50;
export const BATCH_MAX_TEXT_BYTES = 10 * 1024;
export const BATCH_RESOLVE_CONCURRENCY = 4;

const ENGLISH_COMPANY_SUFFIX = /\b(?:ltd|inc|corp|co|llc|plc|group|holdings|limited)\.?(?=\s|$)/i;
// 列表序号前缀：1. / 01. （点后须有空白，避免误伤 600519.SH 与东财 secid 0.000725）、1、 / 1) / 1） / - / •
const LEADING_LIST_PREFIX = /^\s*(?:\d{1,3}\s*[、)）]\s*|\d{1,3}\.\s+|[-•*·]\s*)/;

// 股票代码格式：600519 / 600519.SH / SH600519 / 000001.SZ / SZ000001 / 00700 / 00700.HK / HK00700 / 显式 BJ 格式
const STOCK_CODE_PATTERN = /^(?:(SH|SZ|BJ|HK)[.\s-]?(\d{5,6})|(\d{5,6})(?:[.\s-]?(SH|SZ|BJ|HK))?)$/i;
// 东财 secid 格式：0.000725（深）/ 1.600519（沪）/ 116.00710（港）
const EASTMONEY_SECID_PATTERN = /^(0|1|116)\.(\d{5,6})$/;

export interface ParsedBatchToken {
  raw: string;
  normalizedCode: string | null;
  /** 显式交易所（含东财 secid 前缀推断出的市场）；裸代码为 null */
  exchange: "SH" | "SZ" | "HK" | "BJ" | null;
  /** 由显式交易所或东财格式推出的完整 secid（保留前导零）；裸代码与显式 BJ 格式为 null */
  secid: string | null;
}

export interface ParseBatchResult {
  tokens: ParsedBatchToken[];
  duplicate_count: number;
  truncated_count: number;
  invalid_inputs: string[];
}

/** 解析单条股票代码为归一数字串（兼容旧调用）；非代码格式返回 null */
export function extractStockCode(raw: string): string | null {
  return extractStockIdentity(raw)?.code ?? null;
}

/** 解析代码身份：数字串、显式交易所与完整东财 secid（SH→1.xxxxxx / SZ→0.xxxxxx / HK→116.xxxxx；BJ 仍走旧链路，不生成 secid） */
export function extractStockIdentity(raw: string): { code: string; exchange: ParsedBatchToken["exchange"]; secid: string | null } | null {
  const normalized = raw.normalize("NFKC").trim().toUpperCase();
  const eastmoney = normalized.match(EASTMONEY_SECID_PATTERN);
  if (eastmoney) {
    const digits = eastmoney[2];
    const market = eastmoney[1];
    if (market === "116" ? digits.length !== 5 : digits.length !== 6) return null;
    return { code: digits, exchange: market === "116" ? "HK" : market === "1" ? "SH" : "SZ", secid: `${market}.${digits}` };
  }
  const match = normalized.match(STOCK_CODE_PATTERN);
  if (!match) return null;
  const digits = match[2] ?? match[3];
  if (!digits) return null;
  let market = (match[1] ?? match[4] ?? "").toUpperCase();
  if (market === "HK" && digits.length !== 5) return null;
  if ((market === "SH" || market === "SZ" || market === "BJ") && digits.length !== 6) return null;
  if (!market && digits.length !== 5 && digits.length !== 6) return null;
  // 5 位裸代码按港股、6 位裸代码无法区分沪深：都保留原始数字交给 Sync 按 symbol 严格匹配
  const exchange = (market || null) as ParsedBatchToken["exchange"];
  const secid = exchange === "SH" ? `1.${digits}` : exchange === "SZ" ? `0.${digits}` : exchange === "HK" ? `116.${digits}` : null;
  return { code: digits, exchange, secid };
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
    const identity = extractStockIdentity(token);
    const code = identity?.code ?? null;
    if (!code && (token.length < 2 || token.length > 80)) {
      invalidInputs.push(token);
      continue;
    }
    // 去重键保留显式身份：有 secid 按完整 secid（600519.SH / SH600519 / 1.600519 折叠为同一身份），
    // 显式 BJ 按交易所 + 数字，裸代码按数字；000001 / 000001.SH / 000001.SZ 是三条不同约束，不得只留第一条
    const dedupKey = code
      ? identity?.secid
        ? `secid:${identity.secid}`
        : identity?.exchange
          ? `code:${identity.exchange}:${code}`
          : `code:${code}`
      : `name:${nameKey(token)}`;
    if (!dedupKey || dedupKey === "name:") {
      invalidInputs.push(token);
      continue;
    }
    if (seen.has(dedupKey)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(dedupKey);
    valid.push({ raw: token, normalizedCode: code, exchange: identity?.exchange ?? null, secid: identity?.secid ?? null });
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
  /** Sync 主数据搜索客户端；缺省或未配置时代码走旧"行情名称 → KG"链路 */
  syncClient?: SyncSearchClientLike | null;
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
  return nameKey(c.name) === key || (!!c.short_name && nameKey(c.short_name) === key) || c.aliases.some((a) => nameKey(a) === key);
}

function syncSearchUsable(searchCtx: EntitySearchContext, now: number): boolean {
  const client = searchCtx.syncClient;
  return !!client && typeof client.searchEntities === "function"
    && (typeof client.isConfigured !== "function" || client.isConfigured())
    && (typeof client.isEntitySearchAvailable !== "function" || client.isEntitySearchAvailable(now));
}

/** 以 Sync 结果解析股票代码：只在唯一候选的有效 secid 与显式完整码一致（或裸码与有效 symbol 一致）且 reason 为 secid_exact / identifier_exact 时自动命中 */
function resolveSyncCode(token: ParsedBatchToken, result: EntitySearchResult, watchedIds: Set<string>): BatchResolveItem {
  const base = { raw: token.raw, normalized_code: token.normalizedCode };
  const subscribable = result.candidates.filter((c) => c.subscribable);
  const asHit = (hit: EntityCandidate): BatchResolveItem => ({
    ...base, status: watchedIds.has(hit.id) ? "already_watched" : "matched", matched_entity: hit,
  });
  if (subscribable.length === 0) {
    const blocked = result.candidates.find((c) => !c.subscribable);
    return { ...base, status: "not_found", reason: blocked?.blocked_reason ?? "未找到该代码对应的公司" };
  }
  // 有效候选：secid 通过校验且与 market / symbol 自洽
  const valid = subscribable.filter((c) => isValidMarketSecid(c.secid) && c.market !== null && c.market !== undefined
    && c.symbol !== null && c.symbol !== undefined && c.secid === `${c.market}.${c.symbol}`);
  const strictReason = (c: EntityCandidate): boolean => c.match_reason === "secid_exact" || c.match_reason === "identifier_exact";
  const strict = valid.filter((c) => strictReason(c) && (token.secid ? c.secid === token.secid : c.symbol === token.normalizedCode));
  if (strict.length === 1) return asHit(strict[0]);
  if (valid.length > 1) {
    return { ...base, status: "ambiguous", candidates: valid.slice(0, 5), reason: "代码命中多个主体，请手动确认" };
  }
  // 无严格命中：允许手选近似候选，不自动代选
  return { ...base, status: "ambiguous", candidates: subscribable.slice(0, 5), reason: "未找到严格匹配该代码的上市主体，请手动确认" };
}

/** 以 Sync 结果解析名称：只自动命中唯一精确且无歧义的可关注主体（精确 = 上游精确 match_reason 或名称 / 短名 / 别名完全一致），其余给手选 */
function resolveSyncName(token: ParsedBatchToken, result: EntitySearchResult, watchedIds: Set<string>): BatchResolveItem {
  const base = { raw: token.raw, normalized_code: token.normalizedCode };
  const subscribable = result.candidates.filter((c) => c.subscribable);
  if (subscribable.length === 0) {
    const blocked = result.candidates.find((c) => !c.subscribable);
    return { ...base, status: "not_found", reason: blocked?.blocked_reason ?? "未找到可关注的公司或机构" };
  }
  const exactMatches = subscribable.filter((c) =>
    (!!c.match_reason && SYNC_ENTITY_SEARCH_EXACT_REASONS.has(c.match_reason)) || isExactCandidate(c, token.raw));
  if (exactMatches.length === 1 && !result.ambiguous) {
    return { ...base, status: watchedIds.has(exactMatches[0].id) ? "already_watched" : "matched", matched_entity: exactMatches[0] };
  }
  return {
    ...base,
    status: "ambiguous",
    candidates: subscribable.slice(0, 5),
    reason: exactMatches.length >= 2 || result.ambiguous
      ? "存在多个同名公司，请选择具体主体"
      : exactMatches.length === 0 ? "未找到完全同名的公司，请从相近候选中手动确认" : "存在多个相近候选，请手动确认",
  };
}

/** 候选主体的行情绑定与显式交易所的关系 */
export type MarketRelation = "match" | "conflict" | "unknown";

/**
 * 显式交易所身份必须贯穿到最终自动选择：
 * - 无有效行情绑定 → unknown（市场未知：可手选，不自动命中）
 * - 显式 SH / SZ / HK（有完整 secid）：绑定 secid 相等 → match，否则 conflict
 * - 显式 BJ：沪深港 secid 无法表示北交所；沪 / 港绑定（1.x / 116.x）可断定为其他交易所 → conflict，
 *   0.x 市场无法区分深 / 京 → unknown（只可手选，绝不把裸数字单结果视作已验证）
 */
export function marketRelation(db: IntelligenceDatabase, entityId: string, token: ParsedBatchToken): MarketRelation {
  const binding = getEntityMarketBinding(db, entityId);
  if (!binding) return "unknown";
  if (token.secid !== null) return binding.secid === token.secid ? "match" : "conflict";
  return binding.secid.startsWith("0.") ? "unknown" : "conflict";
}

/**
 * 旧链路名称结果的分类（与 #69 行为一致）：唯一精确 → 唯一可订阅 → 歧义手选 → 未找到。
 * 显式交易所的代码词条（token.exchange 非空）先按 marketRelation 过滤：conflict 的候选既不预选也不展示；
 * 只在 match（绑定 secid 与输入一致）唯一时自动命中；只有 unknown 候选时留给手选，没有候选则未找到
 */
function classifyLegacyNameResult(
  token: ParsedBatchToken, result: EntitySearchResult, queryForKg: string, watchedIds: Set<string>,
  db?: IntelligenceDatabase, manualCandidates: EntityCandidate[] = [],
): BatchResolveItem {
  const base = { raw: token.raw, normalized_code: token.normalizedCode };
  const explicit = token.exchange !== null && !!db;
  let subscribable = result.candidates.filter((c) => c.subscribable);
  if (explicit) {
    const ranked = subscribable.map((candidate) => ({ candidate, relation: marketRelation(db, candidate.id, token) }));
    const matches = ranked.filter((r) => r.relation === "match").map((r) => r.candidate);
    const pool = ranked.filter((r) => r.relation !== "conflict").map((r) => r.candidate);
    for (const extra of manualCandidates) {
      if (!pool.some((c) => c.id === extra.id)) pool.push(extra);
    }
    const asHit = (hit: EntityCandidate): BatchResolveItem => ({ ...base, status: watchedIds.has(hit.id) ? "already_watched" : "matched", matched_entity: hit });
    if (matches.length === 1) return asHit(matches[0]);
    if (matches.length > 1) return { ...base, status: "ambiguous", candidates: matches.slice(0, 5), reason: "代码命中多个主体，请手动确认" };
    if (pool.length === 0) {
      return { ...base, status: "not_found", reason: result.degraded ? "图谱搜索暂时不可用" : "未找到与该交易所代码一致的公司" };
    }
    return { ...base, status: "ambiguous", candidates: pool.slice(0, 5), reason: "无法确认候选的交易所与输入代码一致，请手动确认" };
  }
  if (subscribable.length === 0) {
    const blocked = result.candidates.find((c) => !c.subscribable);
    return {
      ...base,
      status: "not_found",
      reason: blocked?.blocked_reason ?? (result.degraded ? "图谱搜索暂时不可用" : "未找到可关注的公司或机构"),
    };
  }

  const exactMatches = subscribable.filter((c) => isExactCandidate(c, queryForKg) || isExactCandidate(c, token.raw));
  if (exactMatches.length === 1) {
    const hit = exactMatches[0];
    return { ...base, status: watchedIds.has(hit.id) ? "already_watched" : "matched", matched_entity: hit };
  }

  if (subscribable.length === 1 && !result.ambiguous) {
    const hit = subscribable[0];
    return { ...base, status: watchedIds.has(hit.id) ? "already_watched" : "matched", matched_entity: hit };
  }

  return {
    ...base,
    status: "ambiguous",
    candidates: subscribable.slice(0, 5),
    reason: exactMatches.length >= 2 ? "存在多个同名公司，请选择具体主体" : "存在多个相近候选，请手动确认",
  };
}

/**
 * legacy 分支：A/H 股代码先查本地 market_symbol/market_secid，未命中时经行情搜索换取股票简称再查 KG。
 * 显式交易所的代码全程保留身份：本地命中、行情结果与最终 KG 自动选择都只认 marketRelation=match，市场未知的候选只留给手选
 */
async function legacyResolveOneToken(
  token: ParsedBatchToken,
  searchCtx: EntitySearchContext,
  watchedIds: Set<string>,
  market: MarketSearchLike | null | undefined,
  now: number,
): Promise<BatchResolveItem> {
  // 1. A/H 股代码优先查本地 market_symbol/market_secid：A/H 显式代码按完整 secid 查；BJ 只能按裸数字查，命中结果须经 marketRelation 分流
  let queryForKg = token.raw;
  const explicit = token.exchange !== null;
  const manualCandidates: EntityCandidate[] = [];
  if (token.normalizedCode) {
    const hits = findEntitiesByMarketCode(searchCtx.db, token.secid ?? token.normalizedCode)
      .map((entity) => ({ candidate: entityToCandidate(searchCtx.db, entity), relation: explicit ? marketRelation(searchCtx.db, entity.id, token) : "match" as MarketRelation }))
      .filter((h) => h.candidate.subscribable && h.relation !== "conflict");
    const matched = hits.filter((h) => h.relation === "match").map((h) => h.candidate);
    if (matched.length === 1) {
      const hit = matched[0];
      return {
        raw: token.raw,
        normalized_code: token.normalizedCode,
        status: watchedIds.has(hit.id) ? "already_watched" : "matched",
        matched_entity: hit,
      };
    }
    if (matched.length > 1) {
      return {
        raw: token.raw,
        normalized_code: token.normalizedCode,
        status: "ambiguous",
        candidates: matched.slice(0, 5),
        reason: "代码命中多个主体，请手动确认",
      };
    }
    // 市场未知的本地命中（含 BJ 碰到同数字的沪深绑定）：不自动命中，留作手选候选
    manualCandidates.push(...hits.filter((h) => h.relation === "unknown").map((h) => h.candidate));
    // 本地无可自动命中的结果 → 尝试通过行情搜索换取股票简称再查 KG；A/H 显式代码只认同 secid 的结果，不回退首项
    if (market) {
      try {
        const stocks = await market.search(token.normalizedCode);
        const exactStock = token.secid
          ? stocks?.find((s) => s.secid === token.secid)
          : (stocks?.find((s) => s.symbol === token.normalizedCode || s.code === token.normalizedCode) ?? stocks?.[0]);
        if (exactStock?.name) {
          queryForKg = exactStock.name;
        }
      } catch {
        // 行情不可用时继续用原始词条查 KG
      }
    }
  }

  // 2. 旧分支只走有界本地 / MCP 查找，不再探测 Sync：首次降级已用掉本词条的 Sync 预算，
  //    同批次内对已回报 429 的上游重复请求只会继续被限流；此处的有界查找是降级后的唯一一次
  const result = await searchEntities(searchCtx, queryForKg, now, { legacyOnly: true });
  return classifyLegacyNameResult(token, result, queryForKg, watchedIds, searchCtx.db, manualCandidates);
}

async function resolveOneToken(
  token: ParsedBatchToken,
  searchCtx: EntitySearchContext,
  watchedIds: Set<string>,
  market: MarketSearchLike | null | undefined,
  now: number,
): Promise<BatchResolveItem> {
  // 名称词条：同一个 searchEntities；Sync 结果按主数据规则，回落旧链时按旧分类
  if (!token.normalizedCode) {
    const result = await searchEntities(searchCtx, token.raw, now);
    return result.source === "sync" ? resolveSyncName(token, result, watchedIds) : classifyLegacyNameResult(token, result, token.raw, watchedIds);
  }
  // 显式 BJ 格式仍走旧链路（上游不覆盖北交所）
  if (token.exchange === "BJ" || !syncSearchUsable(searchCtx, now)) {
    return legacyResolveOneToken(token, searchCtx, watchedIds, market, now);
  }
  // 有交易所的代码先按交易所生成完整 secid（保留前导零），裸代码传原始数字。
  // Sync 失败时不在 searchEntities 内部回落旧链路（那会用代码串做一次无意义的 MCP 查找），统一交给 legacyResolveOneToken 只做一次有界查找
  const result = await searchEntities(searchCtx, token.secid ?? token.normalizedCode, now, { legacyFallback: false });
  if (result.source === "sync") return resolveSyncCode(token, result, watchedIds);
  return legacyResolveOneToken(token, searchCtx, watchedIds, market, now);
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
    syncClient: deps.syncClient ?? null,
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
