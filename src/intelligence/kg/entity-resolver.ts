// 实体识别 — 先查本地名称与别名，未命中时按配置发起受限 lookup
// 红线：名称相似、同名、相同别名都不足以合并两个实体；只有 KG ID 可作为合并依据

import type { IntelligenceDatabase } from "../db/database.js";
import {
  ensureEntity, findEntityForParticipant, getEntityAliases, nextProfileOrder, searchEntitiesLocal,
} from "../db/repositories.js";
import type { EntityCandidate, EntityRecord } from "../types.js";
import type { KgGatewayLike } from "./gateway.js";
import type { NormalizedParticipant } from "./normalize.js";
import { extractEntityProfiles } from "./normalize.js";

export interface EntitySearchResult {
  query: string;
  candidates: EntityCandidate[];
  ambiguous: boolean;
  source: "local" | "kg";
  degraded: boolean;
  message: string;
}

export interface EntitySearchContext {
  db: IntelligenceDatabase;
  gateway: KgGatewayLike | null;
  kgTimeoutMs: number;
  maxCandidates: number;
  minQueryLength: number;
  cacheTtlMs: number;
}

interface CacheEntry {
  expiresAt: number;
  value: EntitySearchResult;
}

const searchCache = new Map<string, CacheEntry>();

export function clearEntitySearchCache(): void {
  searchCache.clear();
}

/** 不支持关注的主体类型：人物、产品、行业与概念、事件、地点、政策等。上游没有标注类型时不拦截 */
const NON_ORGANIZATION_TYPE = /person|people|individual|product|industry|sector|concept|theme|event|location|place|region|country|city|policy|regulation/i;

/** 情报同步按公司档案查询事件，只有公司与机构可以关注 */
export function isOrganizationType(type: string | null | undefined): boolean {
  if (!type) return true;
  return !NON_ORGANIZATION_TYPE.test(type.trim());
}

export const NON_ORGANIZATION_REASON = "仅支持关注公司与机构，人物、产品、概念等暂不支持";

function toCandidate(entity: EntityRecord, aliases: string[]): EntityCandidate {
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

export async function searchEntities(
  ctx: EntitySearchContext, rawQuery: string, now = Date.now(),
): Promise<EntitySearchResult> {
  const query = rawQuery.trim().replace(/\s+/g, " ");
  if (query.length < ctx.minQueryLength) {
    return { query, candidates: [], ambiguous: false, source: "local", degraded: false, message: "请输入至少两个字" };
  }

  const cached = searchCache.get(query.toLowerCase());
  if (cached && cached.expiresAt > now) return cached.value;

  const local = localCandidates(ctx.db, query, ctx.maxCandidates);
  const localRank = rankByExactMatch(local, query, (c) => c.name, (c) => c.aliases);

  // 本地已有可订阅的精确匹配时不再访问图谱（lookup 长尾可达 20s 以上）
  if (localRank.ranked.some((c) => c.subscribable && isExactName(c.name, c.aliases, query))) {
    const result: EntitySearchResult = {
      query, candidates: localRank.ranked, ambiguous: localRank.exactCount >= 2, source: "local", degraded: false,
      message: ambiguityMessage(localRank.exactCount),
    };
    searchCache.set(query.toLowerCase(), { expiresAt: now + ctx.cacheTtlMs, value: result });
    return result;
  }

  if (!ctx.gateway) {
    return {
      query, candidates: localRank.ranked, ambiguous: localRank.exactCount >= 2, source: "local", degraded: true,
      message: local.length > 0 ? "图谱服务未启用，仅显示本地目录" : "图谱服务未启用，暂时无法识别该公司",
    };
  }

  const profileOrder = nextProfileOrder(ctx.db);
  const outcome = await ctx.gateway.call(
    "lookup",
    { entities: [query], intent: "ENTITY_OVERVIEW", top_k: ctx.maxCandidates },
    ctx.kgTimeoutMs,
  );
  const result = outcome.result;

  if (!result.success) {
    return {
      query, candidates: localRank.ranked, ambiguous: localRank.exactCount >= 2, source: "local", degraded: true,
      message: local.length > 0
        ? "图谱查询超时或失败，先显示本地候选"
        : "图谱查询失败，请稍后重试",
    };
  }

  // 先按精确匹配排序再截断，避免目标公司因上游返回顺序靠后被 maxCandidates 切掉
  const profileRank = rankByExactMatch(
    extractEntityProfiles(result.data), query, (p) => p.name, (p) => p.aliases,
  );
  const profiles = profileRank.ranked.slice(0, ctx.maxCandidates);
  if (profiles.length === 0) {
    return {
      query, candidates: local, ambiguous: false, source: "local", degraded: false,
      message: local.length > 0 ? "" : "未找到匹配的公司，请确认全称或简称",
    };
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
  const response: EntitySearchResult = {
    query,
    candidates: rankByExactMatch(merged, query, (c) => c.name, (c) => c.aliases).ranked.slice(0, ctx.maxCandidates),
    ambiguous: exactCount >= 2,
    source: "kg",
    degraded: false,
    message: ambiguityMessage(exactCount),
  };
  searchCache.set(query.toLowerCase(), { expiresAt: now + ctx.cacheTtlMs, value: response });
  return response;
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