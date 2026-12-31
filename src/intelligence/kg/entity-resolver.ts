// 实体识别 — 优先读 Sync 主数据搜索（/entities/search，1 秒内可交互），未配置 / 端点缺失 / 冷却时走旧链路：
// 精确可订阅本地 → MCP lookup ENTITY_OVERVIEW → 本地容错
// 红线：名称相似、同名、相同别名都不足以合并两个实体；只有 KG ID 可作为合并依据
// 红线：主数据只在 searchEntities 函数层持久化，返回本地候选 id；关注提交不重新查询搜索端点，也不接受浏览器的 secid / 名称 / market 作为绑定输入

import type { IntelligenceDatabase } from "../db/database.js";
import {
  applySyncMasterData, ensureEntity, findEntityForParticipant, getEntityAliases, nextProfileOrder, searchEntitiesLocal,
  type SyncMarketTriple,
} from "../db/repositories.js";
import type { EntityCandidate, EntityRecord } from "../types.js";
import type { KgGatewayLike } from "./gateway.js";
import type { NormalizedParticipant } from "./normalize.js";
import { extractEntityProfiles } from "./normalize.js";
import {
  SYNC_ENTITY_SEARCH_EXACT_REASONS, SyncClientError,
  type SyncEntitySearchClientLike, type SyncEntitySearchItem, type SyncEntitySearchResponse,
} from "./sync-client.js";

export type EntitySearchSource = "local" | "kg" | "sync";

export interface EntitySearchResult {
  query: string;
  candidates: EntityCandidate[];
  ambiguous: boolean;
  source: EntitySearchSource;
  degraded: boolean;
  message: string;
}

/** Sync 主数据搜索能力的最小要求：缺失 searchEntities 的注入桩视作未配置该能力 */
export type SyncSearchClientLike = Partial<SyncEntitySearchClientLike>;

export interface EntitySearchContext {
  db: IntelligenceDatabase;
  gateway: KgGatewayLike | null;
  kgTimeoutMs: number;
  maxCandidates: number;
  minQueryLength: number;
  cacheTtlMs: number;
  /** Sync 主数据搜索客户端（与事件同步复用同一实例）；缺省或未配置时走旧链路 */
  syncClient?: SyncSearchClientLike | null;
}

interface CacheEntry {
  expiresAt: number;
  value: EntitySearchResult;
  /** 产生该结果的请求号：同一键只有较新成功请求能覆盖较旧结果 */
  order: number;
}

/** 搜索词归一：去首尾空白并压缩空白；服务与 handler 共用同一校验 */
export interface NormalizedSearchQuery {
  query: string;
  codePoints: number;
  tooShort: boolean;
  tooLong: boolean;
}

/** 搜索词上限（Unicode 码点），与上游 /entities/search 的 q 上限一致 */
export const SEARCH_QUERY_MAX_CODE_POINTS = 100;

export function normalizeSearchQuery(rawQuery: string, minQueryLength: number): NormalizedSearchQuery {
  const query = rawQuery.trim().replace(/\s+/g, " ");
  const codePoints = [...query].length;
  return { query, codePoints, tooShort: codePoints < minQueryLength, tooLong: codePoints > SEARCH_QUERY_MAX_CODE_POINTS };
}

/** 旧链（local / kg）结果缓存：模块级，按归一查询键 */
const searchCache = new Map<string, CacheEntry>();
/** Sync 结果缓存：以客户端 → 数据库对象关联的 WeakMap 作用域，键含 limit 与归一查询；与旧链缓存分开命名空间 */
const syncSearchCaches = new WeakMap<object, WeakMap<object, Map<string, CacheEntry>>>();
/** 供 clearEntitySearchCache 清理的全部 Sync 缓存叶子（WeakMap 不可遍历） */
const syncCacheLeaves = new Set<Map<string, CacheEntry>>();

export function clearEntitySearchCache(): void {
  searchCache.clear();
  for (const leaf of syncCacheLeaves) leaf.clear();
}

function syncCacheFor(client: object, db: object): Map<string, CacheEntry> {
  let byDb = syncSearchCaches.get(client);
  if (!byDb) {
    byDb = new WeakMap();
    syncSearchCaches.set(client, byDb);
  }
  let leaf = byDb.get(db);
  if (!leaf) {
    leaf = new Map();
    byDb.set(db, leaf);
    syncCacheLeaves.add(leaf);
  }
  return leaf;
}

/** 不支持关注的主体类型：人物、产品、资产、行业与概念、事件、地点、政策等。上游没有标注类型时不拦截 */
const NON_ORGANIZATION_TYPE = /person|people|individual|product|asset|industry|sector|concept|theme|event|location|place|region|country|city|policy|regulation/i;

/** 情报同步按公司档案查询事件，只有公司与机构可以关注 */
export function isOrganizationType(type: string | null | undefined): boolean {
  if (!type) return true;
  return !NON_ORGANIZATION_TYPE.test(type.trim());
}

export const NON_ORGANIZATION_REASON = "仅支持关注公司与机构，人物、产品等暂不支持";

function baseCandidate(entity: EntityRecord, aliases: string[]): Pick<EntityCandidate, "id" | "name" | "entity_type" | "aliases" | "resolution_status" | "kg_entity_id" | "subscribable" | "blocked_reason"> {
  const identified = entity.resolution_status === "verified" && !!entity.kg_entity_id;
  const organization = isOrganizationType(entity.entity_type);
  return {
    id: entity.id,
    name: entity.canonical_name,
    entity_type: entity.entity_type,
    aliases: aliases.filter((a) => a !== entity.canonical_name),
    resolution_status: entity.resolution_status,
    kg_entity_id: entity.kg_entity_id,
    subscribable: identified && organization,
    // 身份明确但类型不支持时单独说明原因；身份未核验的原因由 resolution_status 表达
    ...(identified && !organization ? { blocked_reason: NON_ORGANIZATION_REASON } : {}),
  };
}

function toCandidate(entity: EntityRecord, aliases: string[]): EntityCandidate {
  return baseCandidate(entity, aliases);
}

function localCandidates(db: IntelligenceDatabase, query: string, limit: number): EntityCandidate[] {
  return searchEntitiesLocal(db, query, limit).map((entity) => toCandidate(entity, getEntityAliases(db, entity.id)));
}

export function nameKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** 名称或任一别名与查询完全一致（忽略大小写与空白）才算精确匹配 */
function isExactName(name: string, aliases: string[], query: string): boolean {
  const key = nameKey(query);
  if (!key) return false;
  return nameKey(name) === key || aliases.some((a) => nameKey(a) === key);
}

/**
 * 精确匹配排首位，其余保持上游顺序（Array.prototype.sort 为稳定排序）。
 * 线上 lookup 会同时返回子公司、人物、结算机构等关联实体，目标公司通常在列表中但未必第一，
 * 因此不能用"候选数 > 1"判定歧义。
 */
function rankByExactMatch<T>(items: T[], query: string, nameOf: (item: T) => string, aliasesOf: (item: T) => string[]): { ranked: T[]; exactCount: number } {
  const exact = new Set<T>();
  for (const item of items) {
    if (isExactName(nameOf(item), aliasesOf(item), query)) exact.add(item);
  }
  const ranked = [...items].sort((a, b) => Number(exact.has(b)) - Number(exact.has(a)));
  return { ranked, exactCount: exact.size };
}

function ambiguityMessage(exactCount: number): string {
  if (exactCount >= 2) return "存在多个同名主体，请按全称或别名确认具体公司";
  if (exactCount === 0) return "未找到完全同名的主体，以下为名称相近的候选，请确认后再关注";
  return "";
}

/** 稳定排序：可关注项优先于不可关注项，其余保持上游相对顺序 */
function subscribableFirst<T extends { subscribable: boolean }>(items: T[]): T[] {
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => Number(b.item.subscribable) - Number(a.item.subscribable) || a.index - b.index)
    .map((x) => x.item);
}

function resolveSyncSearchClient(
  ctx: EntitySearchContext, now: number,
): { client: SyncEntitySearchClientLike; available: boolean } | null {
  const client = ctx.syncClient;
  if (!client || typeof client.searchEntities !== "function") return null;
  if (typeof client.isConfigured === "function" && !client.isConfigured()) return null;
  const available = typeof client.isEntitySearchAvailable === "function" ? client.isEntitySearchAvailable(now) : true;
  return { client: client as SyncEntitySearchClientLike, available };
}

/** 把一条 Sync 搜索结果持久化为本地实体（按 KG ID 去重、不合并同名）并生成候选 */
function syncCandidate(
  ctx: EntitySearchContext, item: SyncEntitySearchItem, order: number, now: number,
): EntityCandidate {
  const triple: SyncMarketTriple = { is_listed: item.is_listed, secid: item.secid, symbol: item.symbol, market: item.market };
  const applied = applySyncMasterData(ctx.db, {
    kgEntityId: item.entity_id,
    requestOrder: order,
    canonicalName: item.canonical_name,
    shortName: item.short_name,
    aliases: item.aliases,
    entity_type: item.entity_type,
    triple,
  }, now);
  const entity = applied.entity;
  const binding = applied.binding;
  return {
    ...baseCandidate(entity, getEntityAliases(ctx.db, entity.id)),
    short_name: entity.master_short_name ?? null,
    display_name: item.display_name || null,
    // 只输出已校验（is_listed=true 且 A/H 三元组自洽并通过 validSecid）的证券代码；其余为 null，不向前端提出无凭据的行情结论
    secid: binding?.secid ?? null,
    symbol: binding?.symbol ?? null,
    market: binding?.market ?? null,
    is_listed: binding !== null,
    match_reason: item.match_reason,
    identifiers: item.identifiers,
  };
}

/**
 * Sync 结果 → 候选：保持上游相对顺序（可关注项优先），歧义在去重后的可订阅候选上求：
 * 前六种 match_reason 为精确语义；两个及以上精确候选或至少两条同 canonical_name 的候选提示确认；仅 prefix / contains 时用近似结果提示
 */
function buildSyncResult(
  ctx: EntitySearchContext, response: SyncEntitySearchResponse, query: string, order: number, now: number,
): EntitySearchResult {
  if (response.items.length === 0) {
    return { query, candidates: [], ambiguous: false, source: "sync", degraded: false, message: "未找到匹配的公司，请确认全称或简称" };
  }
  const seen = new Set<string>();
  const candidates: EntityCandidate[] = [];
  for (const item of response.items) {
    if (seen.has(item.entity_id)) continue;
    seen.add(item.entity_id);
    candidates.push(syncCandidate(ctx, item, order, now));
  }
  const ranked = subscribableFirst(candidates);
  const subscribable = ranked.filter((c) => c.subscribable);
  const exact = subscribable.filter((c) => !!c.match_reason && SYNC_ENTITY_SEARCH_EXACT_REASONS.has(c.match_reason));
  const nameCounts = new Map<string, number>();
  for (const c of subscribable) nameCounts.set(nameKey(c.name), (nameCounts.get(nameKey(c.name)) ?? 0) + 1);
  const sameNameMax = Math.max(0, ...nameCounts.values());
  const ambiguous = exact.length >= 2 || sameNameMax >= 2;
  return {
    query,
    candidates: ranked,
    ambiguous,
    source: "sync",
    degraded: false,
    message: ambiguous ? "存在多个同名主体，请按全称或别名确认具体公司" : exact.length === 0 ? "未找到完全同名的主体，以下为名称相近的候选，请确认后再关注" : "",
  };
}

const DEGRADED_MESSAGE = "主数据搜索暂不可用，已切换备用搜索";

function composeDegraded(result: EntitySearchResult, degraded: { message: string } | null): EntitySearchResult {
  if (!degraded) return result;
  return {
    ...result,
    degraded: true,
    message: result.message ? `${degraded.message}；${result.message}` : degraded.message,
  };
}

/** 只返回本地候选（不访问图谱）的降级结果：供调用方自行执行唯一一次旧链路有界查找 */
function degradedLocalOnly(
  query: string, localRank: { ranked: EntityCandidate[]; exactCount: number }, message: string,
): EntitySearchResult {
  return {
    query,
    candidates: localRank.ranked,
    ambiguous: localRank.exactCount >= 2,
    source: "local",
    degraded: true,
    message,
  };
}

/** Sync 请求失败分流：401/403/429 立即返回本地候选（不再用同一凭据补发）；超时 / 5xx / 格式错误有本地候选就返回本地，否则按旧链路尝试一次（allowLegacy=false 时只返回本地候选） */
function onSyncFailure(
  ctx: EntitySearchContext, query: string, now: number, err: unknown, allowLegacy = true,
): Promise<EntitySearchResult> | EntitySearchResult {
  const local = localCandidates(ctx.db, query, ctx.maxCandidates);
  const localRank = rankByExactMatch(local, query, (c) => c.name, (c) => c.aliases);
  const status = err instanceof SyncClientError ? err.status : 0;
  if (status === 401 || status === 403 || status === 429) {
    return degradedLocalOnly(query, localRank, local.length > 0 ? "主数据搜索暂不可用，已显示本地目录中的候选" : DEGRADED_MESSAGE);
  }
  if (local.length > 0) {
    return degradedLocalOnly(query, localRank, "主数据搜索暂不可用，先显示本地候选");
  }
  if (!allowLegacy) return degradedLocalOnly(query, localRank, DEGRADED_MESSAGE);
  return legacySearch(ctx, query, now, { message: DEGRADED_MESSAGE });
}

async function syncSearch(
  ctx: EntitySearchContext, client: SyncEntitySearchClientLike, query: string, limit: number, now: number, allowLegacy = true,
): Promise<EntitySearchResult> {
  const cache = syncCacheFor(client, ctx.db);
  const key = `${limit}|${query.toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  // 在发起 Sync 搜索前取号：既是本次主数据写入的请求号，也是 market_profile_order 比较值
  const order = nextProfileOrder(ctx.db);
  let response: SyncEntitySearchResponse;
  try {
    response = await client.searchEntities({ q: query, listed_only: false, limit, offset: 0 });
  } catch (err) {
    return onSyncFailure(ctx, query, now, err, allowLegacy);
  }
  const result = buildSyncResult(ctx, response, query, order, now);
  // 对超时和业务失败不写 Sync 缓存；同一键只有较新成功请求能覆盖较旧结果
  const existing = cache.get(key);
  if (!existing || existing.order <= order) {
    cache.set(key, { expiresAt: now + ctx.cacheTtlMs, value: result, order });
  }
  return result;
}

/**
 * 旧链路：精确可订阅本地 → MCP lookup ENTITY_OVERVIEW → 本地容错。
 * degraded 非 null 表示 Sync 已配置但降级（端点缺失 / 冷却 / 失败回落）：响应一律 degraded:true 并附提示，且不写旧链缓存，
 * 以免缓存的降级结果屏蔽冷却到期后的 Sync 探测
 */
async function legacySearch(
  ctx: EntitySearchContext, query: string, now: number, degraded: { message: string } | null,
): Promise<EntitySearchResult> {
  const cacheKey = query.toLowerCase();
  const cached = degraded ? undefined : searchCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  const remember = (result: EntitySearchResult): EntitySearchResult => {
    if (!degraded) searchCache.set(cacheKey, { expiresAt: now + ctx.cacheTtlMs, value: result, order: 0 });
    return composeDegraded(result, degraded);
  };

  const local = localCandidates(ctx.db, query, ctx.maxCandidates);
  const localRank = rankByExactMatch(local, query, (c) => c.name, (c) => c.aliases);

  // 本地已有可订阅的精确匹配时不再访问图谱（lookup 长尾可达 20s 以上）
  if (localRank.ranked.some((c) => c.subscribable && isExactName(c.name, c.aliases, query))) {
    return remember({
      query, candidates: localRank.ranked, ambiguous: localRank.exactCount >= 2, source: "local", degraded: false,
      message: ambiguityMessage(localRank.exactCount),
    });
  }

  if (!ctx.gateway) {
    return remember({
      query, candidates: localRank.ranked, ambiguous: localRank.exactCount >= 2, source: "local", degraded: true,
      message: local.length > 0 ? "图谱服务未启用，仅显示本地目录" : "图谱服务未启用，暂时无法识别该公司",
    });
  }

  const profileOrder = nextProfileOrder(ctx.db);
  const outcome = await ctx.gateway.call(
    "lookup",
    { entities: [query], intent: "ENTITY_OVERVIEW", top_k: ctx.maxCandidates },
    ctx.kgTimeoutMs,
  );
  const result = outcome.result;

  if (!result.success) {
    return remember({
      query, candidates: localRank.ranked, ambiguous: localRank.exactCount >= 2, source: "local", degraded: true,
      message: local.length > 0
        ? "图谱查询超时或失败，先显示本地候选"
        : "图谱查询失败，请稍后重试",
    });
  }

  // 先按精确匹配排序再截断，避免目标公司因上游返回顺序靠后被 maxCandidates 切掉
  const profileRank = rankByExactMatch(
    extractEntityProfiles(result.data), query, (p) => p.name, (p) => p.aliases,
  );
  const profiles = profileRank.ranked.slice(0, ctx.maxCandidates);
  if (profiles.length === 0) {
    return remember({
      query, candidates: local, ambiguous: false, source: "local", degraded: false,
      message: local.length > 0 ? "" : "未找到匹配的公司，请确认全称或简称",
    });
  }

  const candidates: EntityCandidate[] = [];
  for (const profile of profiles) {
    const entity = ensureEntity(ctx.db, {
      kg_entity_id: profile.kg_entity_id,
      canonical_name: profile.name,
      entity_type: profile.entity_type,
      aliases: profile.aliases,
      secid: profile.secid,
      profileOrder,
      resolution_status: profile.kg_entity_id ? "verified" : "unresolved",
    }, now);
    candidates.push(toCandidate(entity, getEntityAliases(ctx.db, entity.id)));
  }

  const merged = [...candidates];
  for (const localCandidate of local) {
    if (!merged.some((c) => c.id === localCandidate.id)) merged.push(localCandidate);
  }

  // 歧义只看精确匹配数：同名主体 ≥2 才提示确认；"返回多个关联实体"不是歧义
  const exactCount = Math.max(profileRank.exactCount, localRank.exactCount);
  return remember({
    query,
    candidates: rankByExactMatch(merged, query, (c) => c.name, (c) => c.aliases).ranked.slice(0, ctx.maxCandidates),
    ambiguous: exactCount >= 2,
    source: "kg",
    degraded: false,
    message: ambiguityMessage(exactCount),
  });
}

export interface SearchEntitiesOptions {
  /** 强制走旧链路（精确本地 → MCP lookup → 本地容错），不探测 Sync；供显式 BJ 代码等上游不覆盖的场景使用 */
  legacyOnly?: boolean;
  /**
   * Sync 请求失败或处于冷却时不在内部回落旧链路的 MCP 查找，只返回本地候选（degraded:true）。
   * 供批量代码解析使用：调用方随后在旧分支自行执行唯一一次有界查找，避免同一词条两次图谱调用
   */
  legacyFallback?: boolean;
}

export async function searchEntities(
  ctx: EntitySearchContext, rawQuery: string, now = Date.now(), options: SearchEntitiesOptions = {},
): Promise<EntitySearchResult> {
  const normalized = normalizeSearchQuery(rawQuery, ctx.minQueryLength);
  const query = normalized.query;
  if (normalized.tooShort) {
    return { query, candidates: [], ambiguous: false, source: "local", degraded: false, message: "请输入至少两个字" };
  }
  const limit = Math.min(50, Math.max(1, Math.floor(ctx.maxCandidates)));
  const allowLegacy = options.legacyFallback !== false;

  const sync = options.legacyOnly ? null : resolveSyncSearchClient(ctx, now);
  if (sync) {
    if (sync.available) return syncSearch(ctx, sync.client, query, limit, now, allowLegacy);
    // 配置可用但处于冷却：走旧链路，不写旧链缓存，保证冷却到期后的下一次调用能重新探测 Sync
    if (!allowLegacy) {
      const localRank = rankByExactMatch(localCandidates(ctx.db, query, ctx.maxCandidates), query, (c) => c.name, (c) => c.aliases);
      return degradedLocalOnly(query, localRank, DEGRADED_MESSAGE);
    }
    return legacySearch(ctx, query, now, { message: DEGRADED_MESSAGE });
  }
  // 未配置：沿用旧 degraded 语义与旧链缓存
  return legacySearch(ctx, query, now, null);
}

/** 把 KU 参与方映射到本地实体；规则见 findEntityForParticipant，无法确认身份时返回 null，不强行映射 */
export function resolveParticipant(
  db: IntelligenceDatabase, participant: NormalizedParticipant,
): EntityRecord | null {
  return findEntityForParticipant(db, {
    mention: participant.mention,
    kg_entity_id: participant.entity_id ?? null,
  });
}

/**
 * 判断事件参与方是否归属到目标公司。规则统一在 findEntityForParticipant
 * （档案名 → 唯一别名 → KG ID），与事件写入、回链使用同一结论，保证公司档案与情报流一致。
 */
export function participantMatchesEntity(
  db: IntelligenceDatabase, participant: NormalizedParticipant, target: EntityRecord,
): boolean {
  return findEntityForParticipant(db, {
    mention: participant.mention,
    kg_entity_id: participant.entity_id ?? null,
  })?.id === target.id;
}
