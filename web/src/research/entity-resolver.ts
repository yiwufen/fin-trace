// 结构化实体下钻 — 名称 → 情报实体候选的解析与去重（复用 4A 搜索响应，#74）
//
// 规则：
//   - 唯一且已核验（subscribable）、精确命中主名/简称/显示名/别名的候选 → 直达档案
//   - 多个候选、低置信或非精确 → 展示简称、全称、证券代码/市场与核验状态供用户选择
//   - 未命中、停用、过短名称及上游失败 → 说明与重试
//   - 点击不写关注、不启动同步或调查；只在当前工作区短期缓存并并发去重
import type { EntityCandidate, EntitySearchResponse } from "../intelligence/types";
import { isExactEntityMatch, rankEntityCandidates, rankSyncCandidates, type RankedCandidate } from "../intelligence/format";

export const ENTITY_MIN_LENGTH = 2;

export type EntityResolution =
  | { kind: "unique"; candidate: EntityCandidate }
  | { kind: "candidates"; candidates: RankedCandidate[]; ambiguous: boolean; message: string }
  | { kind: "none"; message: string }
  | { kind: "unavailable"; message: string };

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** 候选名称（主名 / 简称 / 显示名 / 别名）是否与用户点击的名称精确一致 */
export function matchesClickedName(candidate: EntityCandidate, name: string): boolean {
  const key = normalize(name);
  if (!key) return false;
  const names = [candidate.name, candidate.short_name ?? "", candidate.display_name ?? "", ...candidate.aliases];
  return names.some((item) => normalize(item) === key);
}

/** 搜索响应 → 下钻结论 */
export function resolveEntitySearch(search: EntitySearchResponse | null, name: string): EntityResolution {
  const clicked = (name ?? "").trim();
  if (clicked.length < ENTITY_MIN_LENGTH) return { kind: "unavailable", message: "名称过短，无法定位公司档案" };
  if (!search) return { kind: "none", message: `未找到「${clicked}」的公司档案` };
  const candidates = Array.isArray(search.candidates) ? search.candidates : [];
  if (candidates.length === 0) {
    return { kind: "none", message: search.message || `未找到「${clicked}」的公司档案` };
  }
  const ranked = search.source === "sync" ? rankSyncCandidates(candidates) : rankEntityCandidates(candidates, clicked);
  const exact = (candidate: EntityCandidate): boolean => (search.source === "sync"
    ? !!candidate.match_reason && SYNC_EXACT.has(candidate.match_reason) || matchesClickedName(candidate, clicked)
    : isExactEntityMatch(candidate, clicked) || matchesClickedName(candidate, clicked));
  const navigable = candidates.filter((candidate) => candidate.subscribable && exact(candidate));
  // 唯一核验的精确匹配才直达；存在其他候选时一律让用户选择
  if (candidates.length === 1 && navigable.length === 1) return { kind: "unique", candidate: navigable[0] };
  const allBlocked = candidates.every((candidate) => !candidate.subscribable);
  const message = allBlocked
    ? `「${clicked}」匹配到的候选身份未核验或类型不支持，暂不能打开档案`
    : search.ambiguous || candidates.length > 1
      ? `找到 ${candidates.length} 个同名或相近的「${clicked}」，请选择正确主体`
      : search.message;
  return { kind: "candidates", candidates: ranked, ambiguous: search.ambiguous || candidates.length > 1, message };
}

const SYNC_EXACT = new Set(["secid_exact", "identifier_exact", "short_name_exact", "canonical_exact", "cross_lingual_exact", "alias_exact"]);

// ─── 短期缓存 + 并发去重 ───

const CACHE_TTL_MS = 5 * 60_000;

export class EntitySearchCache {
  private readonly entries = new Map<string, { at: number; value: Promise<EntitySearchResponse> }>();
  private readonly ttlMs: number;

  constructor(ttlMs = CACHE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /** 已切换上下文时清空，避免把上一个工作区的候选带到下一个 */
  clear(): void {
    this.entries.clear();
  }

  /** 同一名称的并发请求合并；过期后重新请求 */
  lookup(name: string, fetcher: () => Promise<EntitySearchResponse>): Promise<EntitySearchResponse> {
    const key = normalize(name);
    const hit = this.entries.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = fetcher();
    this.entries.set(key, { at: Date.now(), value });
    // 失败的结果不缓存，允许重试
    void value.catch(() => this.entries.delete(key));
    return value;
  }
}
