// 关系服务 — 只沿一层企业关系，不向第二层扩展
// 优先消费 Sync API /entities/{id}/relations（Neo4j 4 大直连边）+ /events/feed 批量拉取关联方事件；
// 不可用时安全降级回既有事件角色启发式 + trace 链路。
// 红线：无 KU 依据的关系降为 unverified 不参与自动预警；5 道防噪音门禁；三段式大白话模板（0 LLM）

import type { IntelligenceDatabase } from "../db/database.js";
import {
  addRelationEvidence, attachPath, deleteSyncCursor, ensureEntity, getEntity, getSyncCursor,
  isRelationWatchedByAnyActiveUser, listCooccurringEntities, listEventsForEntity,
  getEventsByKuIds, listIndirectEventKeys, listExplicitRelationsFrom, listExplicitRelationsTo,
  listRelationsForEntity, listWatchPreferences, upsertIntelligenceItem,
  upsertRelation, upsertSyncCursor,
} from "../db/repositories.js";
import { normalizeKgPayload, normalizeSyncEventItem, type NormalizedUnit } from "../kg/normalize.js";
import { isOrganizationType, participantMatchesEntity, resolveParticipant } from "../kg/entity-resolver.js";
import { SyncClientError, type SyncRelationItem } from "../kg/sync-client.js";
import type { EntityRecord, EventRecord, IndirectAlertMeta, RelationCategory, RelationRecord } from "../types.js";
import { persistUnits, syncDirectEntity, type SyncDeps } from "./event-sync.js";
import { classifySignal, countDistinctParticipants } from "./signal.js";
import { needsRelationSync } from "./watchlist.js";

const DAY_MS = 86_400_000;
const FEED_BATCH_LIMIT = 100;

// ─── 旧本地启发式角色词表与门禁（100% 兼容降级路径与既有单测）───

const SUPPLIER_ROLES = ["supplier", "vendor", "供应商", "供货方", "供货商", "卖方"];
const CUSTOMER_ROLES = ["customer", "buyer", "purchaser", "客户", "采购方", "买方", "需方"];
const INVESTOR_ROLES = ["investor", "投资方", "投资机构", "股东", "控股股东", "新增股东", "注资方", "母公司", "收购方"];
const INVESTEE_ROLES = ["investee", "被投方", "被投资方", "融资方", "被注资方", "增资标的", "标的公司", "子公司", "被收购方"];
const PARTNER_ROLES = ["partner", "合作伙伴", "合作方", "签约方", "联合"];
const PARTNER_EXCLUDED = ["母公司", "子公司", "供应商", "客户", "投资方", "被投"];

const RELATION_EVENT_TYPES = new Set([
  "strategic_cooperation", "shareholding_change", "investment", "restructuring",
]);

const TYPE_GATE: Record<string, Set<string>> = {
  supplier: new Set(["regulatory_action", "sanction", "debt_default", "risk_warning"]),
  customer: new Set(["debt_default", "restructuring", "business_strategy"]),
  investment: new Set(["shareholding_change", "investment", "restructuring", "risk_warning"]),
  partnership: new Set(["strategic_cooperation", "business_strategy", "product_launch"]),
  competitor: new Set(["product_launch", "business_strategy", "investment"]),
};

const BUSINESS_SIGNAL: Record<string, RegExp> = {
  supplier: /供应|供货|采购|订单|合同|原材料|零部件|芯片|组件|产能|交付|断供|涨价|降价|supply|vendor|procure|order|contract|component|material/i,
  customer: /销售|订单|客户|采购|合同|营收|回款|交付|需求|customer|sales|order|contract|revenue/i,
  investment: /持股|股份|股权|投资|股东|增持|减持|融资|估值|回购|分红|invest|shareholder|equity|stake|funding/i,
  partnership: /合作|签约|战略|协议|联合|携手|共建|备忘录|partnership|cooperation|agreement|strategic/i,
  competitor: /竞争|市场份额|产品|发布|价格|替代|招标|中标|compet|market share|launch|product/i,
};

const TYPE_LABEL: Record<string, string> = {
  supplier: "供应商",
  customer: "客户",
  investment: "投资关系",
  partnership: "合作伙伴",
  competitor: "竞争者",
};

// ─── Neo4j 4 大边类 × 事件类型精准白名单（§4.2）───

const VALID_CATEGORIES = new Set<RelationCategory>(["OWNERSHIP", "GOVERNANCE", "COMMERCIAL", "RISK"]);

const CATEGORY_PRIORITY: Record<RelationCategory | "LEGACY", number> = {
  RISK: 5,
  OWNERSHIP: 4,
  COMMERCIAL: 3,
  GOVERNANCE: 2,
  LEGACY: 1,
};

const CATEGORY_LABEL: Record<RelationCategory | "LEGACY", string> = {
  OWNERSHIP: "股权控制",
  GOVERNANCE: "治理任职",
  COMMERCIAL: "商业往来",
  RISK: "风险关联",
  LEGACY: "关联关系",
};

const EVENT_TYPE_LABELS: Record<string, string> = {
  debt_default: "债务违约",
  legal_proceeding: "法律诉讼",
  risk_warning: "风险警示",
  regulatory_action: "监管措施",
  sanction: "制裁处罚",
  restructuring: "重组并购",
  executive_change: "高管变动",
  shareholding_change: "股权变动",
  equity_pledge: "股权质押",
  financial_performance: "经营业绩",
  rating_change: "评级调整",
  ipo: "上市增发",
  strategic_cooperation: "战略合作",
  investment: "投融资",
  product_launch: "产品发布",
  business_strategy: "业务策略",
  dividend: "分红派息",
  disclosure: "公告披露",
  company_establishment: "设立新公司",
  policy_announcement: "政策动态",
  unknown: "其他动态",
};

const OWNERSHIP_EVENTS = new Set([
  "debt_default", "legal_proceeding", "risk_warning", "regulatory_action", "sanction",
  "restructuring", "shareholding_change", "equity_pledge", "executive_change", "financial_performance", "ipo",
]);

const GOVERNANCE_POSITION_EVENTS = new Set([
  "legal_proceeding", "regulatory_action", "sanction", "risk_warning", "executive_change",
]);

const GOVERNANCE_REGULATORY_EVENTS = new Set([
  "regulatory_action", "sanction", "policy_announcement", "risk_warning",
]);

const COMMERCIAL_SUPPLY_EVENTS = new Set([
  "debt_default", "sanction", "regulatory_action", "risk_warning", "legal_proceeding", "restructuring",
]);

const COMMERCIAL_COOP_EVENTS = new Set([
  "debt_default", "sanction", "regulatory_action", "risk_warning", "strategic_cooperation", "restructuring",
]);

const COMMERCIAL_INVEST_EVENTS = new Set([
  "debt_default", "risk_warning", "regulatory_action", "sanction", "restructuring",
  "shareholding_change", "ipo", "financial_performance",
]);

const RISK_COMPETITION_EVENTS = new Set([
  "product_launch", "business_strategy", "regulatory_action", "sanction", "restructuring", "financial_performance",
]);

const RISK_DEFAULT_EVENTS = new Set([
  "legal_proceeding", "sanction", "regulatory_action", "risk_warning", "debt_default",
]);

function isPersonType(entityType: string | null | undefined): boolean {
  if (!entityType) return false;
  const lower = entityType.trim().toLowerCase();
  return lower === "person" || lower === "individual" || lower === "人物" || lower === "自然人";
}

function isCounterpartAllowed(category: RelationCategory, entityType: string | null | undefined): boolean {
  if (isOrganizationType(entityType)) return true;
  if (isPersonType(entityType) && (category === "GOVERNANCE" || category === "RISK")) return true;
  return false;
}

function resolveRelationCategory(relation: Pick<RelationRecord, "relation_category" | "type">): RelationCategory | "LEGACY" {
  if (relation.relation_category && VALID_CATEGORIES.has(relation.relation_category)) {
    return relation.relation_category;
  }
  const prefix = relation.type.split(":")[0] as RelationCategory;
  if (VALID_CATEGORIES.has(prefix)) return prefix;
  return "LEGACY";
}

function resolveRelationSubtype(relation: Pick<RelationRecord, "subtype" | "type">): string {
  if (relation.subtype && relation.subtype.trim()) return relation.subtype.trim();
  const idx = relation.type.indexOf(":");
  if (idx > 0) {
    const sub = relation.type.slice(idx + 1).trim();
    return sub === "general" ? "" : sub;
  }
  return relation.type;
}

/** 门禁 4：关系大类/子类 × 事件类型精准白名单（兼容 Neo4j 直连边与旧本地推导边） */
export function passesRelationGate(relation: RelationRecord, event: EventRecord): boolean {
  const category = resolveRelationCategory(relation);
  const subtype = resolveRelationSubtype(relation);

  if (category === "LEGACY") {
    const gate = TYPE_GATE[relation.type];
    if (!gate || !gate.has(event.event_type)) return false;
    const signal = BUSINESS_SIGNAL[relation.type];
    if (!signal) return false;
    return signal.test(`${event.summary} ${event.description}`);
  }

  switch (category) {
    case "OWNERSHIP":
      return OWNERSHIP_EVENTS.has(event.event_type);
    case "GOVERNANCE":
      if (subtype.includes("任职")) return GOVERNANCE_POSITION_EVENTS.has(event.event_type);
      return GOVERNANCE_REGULATORY_EVENTS.has(event.event_type);
    case "COMMERCIAL":
      if (subtype.includes("供应")) return COMMERCIAL_SUPPLY_EVENTS.has(event.event_type);
      if (subtype.includes("合作")) return COMMERCIAL_COOP_EVENTS.has(event.event_type);
      return COMMERCIAL_INVEST_EVENTS.has(event.event_type);
    case "RISK":
      if (subtype.includes("竞争")) return RISK_COMPETITION_EVENTS.has(event.event_type);
      return RISK_DEFAULT_EVENTS.has(event.event_type);
  }
}

function directionPlainText(
  targetName: string,
  actorName: string,
  category: RelationCategory | "LEGACY",
  subtype: string,
  direction: "outgoing" | "incoming",
): string {
  if (category === "OWNERSHIP") {
    if (subtype.includes("控制") || subtype === "" || subtype === "general") {
      return direction === "outgoing"
        ? `「${targetName}」对「${actorName}」存在股权控制关系`
        : `「${actorName}」对「${targetName}」存在股权控制关系`;
    }
    return direction === "outgoing"
      ? `「${targetName}」与「${actorName}」存在${subtype}关系`
      : `「${actorName}」与「${targetName}」存在${subtype}关系`;
  }
  if (category === "COMMERCIAL") {
    if (subtype.includes("供应")) {
      return direction === "incoming"
        ? `「${actorName}」是「${targetName}」的供应方`
        : `「${actorName}」是「${targetName}」的下游采购方`;
    }
    if (subtype.includes("合作")) {
      return `「${actorName}」与「${targetName}」存在商业合作关系`;
    }
    if (subtype.includes("投资") || subtype.includes("并购") || subtype.includes("收购")) {
      return direction === "outgoing"
        ? `「${targetName}」对「${actorName}」存在${subtype}关系`
        : `「${actorName}」对「${targetName}」存在${subtype}关系`;
    }
    return `「${actorName}」与「${targetName}」存在商业往来关系`;
  }
  if (category === "GOVERNANCE") {
    if (subtype.includes("任职")) {
      return `「${actorName}」与「${targetName}」存在高管任职关联`;
    }
    return `「${actorName}」与「${targetName}」存在${subtype || "监管治理"}关联`;
  }
  if (category === "RISK") {
    return `「${actorName}」与「${targetName}」存在${subtype || "风险"}关联`;
  }
  // LEGACY
  switch (subtype) {
    case "supplier":
      return direction === "outgoing"
        ? `「${actorName}」是「${targetName}」的客户`
        : `「${actorName}」是「${targetName}」的供应商`;
    case "customer":
      return direction === "outgoing"
        ? `「${actorName}」是「${targetName}」的供应商`
        : `「${actorName}」是「${targetName}」的客户`;
    case "investment":
      return direction === "outgoing"
        ? `「${actorName}」是「${targetName}」的被投企业`
        : `「${actorName}」是「${targetName}」的投资方`;
    case "partnership":
      return `「${actorName}」与「${targetName}」是合作伙伴`;
    case "competitor":
      return `「${actorName}」与「${targetName}」是竞争者`;
    default:
      return `「${actorName}」与「${targetName}」存在已核验的${TYPE_LABEL[subtype] ?? "业务"}关系`;
  }
}

/** 确定性三段式大白话生成模板（0 LLM，不编造未证实结论） */
export function buildIndirectAlertMeta(params: {
  target: EntityRecord;
  actor: EntityRecord;
  relation: RelationRecord;
  event: EventRecord;
}): IndirectAlertMeta {
  const { target, actor, relation, event } = params;
  const category = resolveRelationCategory(relation);
  const subtype = resolveRelationSubtype(relation);
  const direction: "outgoing" | "incoming" = relation.from_id === target.id ? "outgoing" : "incoming";
  const eventLabel = EVENT_TYPE_LABELS[event.event_type] ?? (event.event_type || "动态");
  const rawSummary = (event.summary || event.description || "发生新动态").trim();
  const shortSummary = rawSummary.length > 100 ? `${rawSummary.slice(0, 99)}…` : rawSummary;

  const evidenceKuIds = relation.evidence_ku_ids.slice(0, 10);
  const evidenceCount = Math.max(relation.evidence_count ?? 0, relation.evidence_ku_ids.length);
  const top3KuIds = evidenceKuIds.slice(0, 3).join("、");
  const catLabel = CATEGORY_LABEL[category];
  const subtypeSuffix = subtype && subtype !== catLabel && category !== "LEGACY" ? `·${subtype}` : "";
  const kuSuffix = evidenceCount > 0
    ? `，图谱依据 ${evidenceCount} 条记录${top3KuIds ? `：${top3KuIds}` : ""}`
    : "";

  const whoHappened = `关联方「${actor.canonical_name}」出现「${eventLabel}」动态：${shortSummary}`;
  const relationBasis = `${directionPlainText(target.canonical_name, actor.canonical_name, category, subtype, direction)}（${catLabel}${subtypeSuffix}${kuSuffix}）`;
  const impactLimitation = `该事件原文未直接提及「${target.canonical_name}」，属于沿一层图谱关系生成的潜在预警，尚未证实对「${target.canonical_name}」构成实际经营或财务影响，建议点击「深入调查」核验。`;

  return {
    version: 1,
    actor_entity_id: actor.id,
    actor_entity_name: actor.canonical_name,
    relation_id: relation.id,
    relation_category: category,
    relation_subtype: subtype,
    relation_direction: direction,
    evidence_ku_ids: evidenceKuIds,
    evidence_count: evidenceCount,
    who_happened: whoHappened,
    relation_basis: relationBasis,
    impact_limitation: impactLimitation,
  };
}

function roleMatches(role: string | undefined, keywords: string[]): boolean {
  if (!role) return false;
  const value = role.toLowerCase();
  return keywords.some((keyword) => value.includes(keyword.toLowerCase()));
}

function dateStr(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

interface RelationCandidate {
  from: EntityRecord;
  to: EntityRecord;
  type: string;
  explicit: boolean;
  evidenceKuIds: string[];
  validFrom: string | null;
}

function eventToUnit(event: EventRecord): NormalizedUnit {
  return {
    ku_id: event.ku_id,
    event_type: event.event_type,
    summary: event.summary,
    description: event.description,
    event_time: event.event_time,
    published_at: event.published_at,
    cluster_id: event.cluster_id,
    source_name: event.source_name,
    source_url: event.source_url,
    source_doc_id: event.source_doc_id,
    evidence_texts: event.evidence_texts,
    time_resolution: event.time_resolution,
    time_grain: event.time_grain,
    confidence: event.confidence,
    participants: event.participants.map((p) => ({
      mention: p.mention,
      entity_id: p.kg_entity_id ?? undefined,
      entity_type: p.entity_type ?? undefined,
      role: p.role === "unknown" ? undefined : p.role,
    })),
    raw: {},
  };
}

/** 从单个 KU 提取可核对的关系候选；无法确定方向时标记 unverified */
export function classifyUnit(db: IntelligenceDatabase, unit: NormalizedUnit): RelationCandidate[] {
  if (!RELATION_EVENT_TYPES.has(unit.event_type) && !unit.participants.some((p) => p.role)) return [];

  const resolved: Array<{ entity: EntityRecord; role?: string }> = [];
  const seen = new Set<string>();
  for (const participant of unit.participants) {
    const entity = resolveParticipant(db, participant);
    if (!entity || !entity.kg_entity_id || entity.resolution_status !== "verified") continue;
    if (seen.has(entity.id)) continue;
    seen.add(entity.id);
    resolved.push({ entity, role: participant.role });
  }
  if (resolved.length < 2) return [];

  const candidates: RelationCandidate[] = [];
  for (let i = 0; i < resolved.length; i += 1) {
    for (let j = i + 1; j < resolved.length; j += 1) {
      const a = resolved[i];
      const b = resolved[j];
      const validFrom = unit.event_time ? unit.event_time.slice(0, 10) : null;

      if (roleMatches(a.role, SUPPLIER_ROLES) && roleMatches(b.role, CUSTOMER_ROLES)) {
        candidates.push({ from: a.entity, to: b.entity, type: "supplier", explicit: true, evidenceKuIds: [unit.ku_id], validFrom });
        continue;
      }
      if (roleMatches(a.role, CUSTOMER_ROLES) && roleMatches(b.role, SUPPLIER_ROLES)) {
        candidates.push({ from: b.entity, to: a.entity, type: "supplier", explicit: true, evidenceKuIds: [unit.ku_id], validFrom });
        continue;
      }
      if (roleMatches(a.role, INVESTOR_ROLES) && roleMatches(b.role, INVESTEE_ROLES)) {
        candidates.push({ from: a.entity, to: b.entity, type: "investment", explicit: true, evidenceKuIds: [unit.ku_id], validFrom });
        continue;
      }
      if (roleMatches(a.role, INVESTEE_ROLES) && roleMatches(b.role, INVESTOR_ROLES)) {
        candidates.push({ from: b.entity, to: a.entity, type: "investment", explicit: true, evidenceKuIds: [unit.ku_id], validFrom });
        continue;
      }
      const aPartner = roleMatches(a.role, PARTNER_ROLES) && !roleMatches(a.role, PARTNER_EXCLUDED);
      const bPartner = roleMatches(b.role, PARTNER_ROLES) && !roleMatches(b.role, PARTNER_EXCLUDED);
      if (unit.event_type === "strategic_cooperation" || aPartner || bPartner) {
        const [from, to] = a.entity.id < b.entity.id ? [a.entity, b.entity] : [b.entity, a.entity];
        candidates.push({ from, to, type: "partnership", explicit: true, evidenceKuIds: [unit.ku_id], validFrom });
        continue;
      }
      if (unit.event_type === "shareholding_change" || unit.event_type === "investment") {
        const [from, to] = a.entity.id < b.entity.id ? [a.entity, b.entity] : [b.entity, a.entity];
        candidates.push({ from, to, type: "investment", explicit: false, evidenceKuIds: [unit.ku_id], validFrom });
      }
    }
  }
  return candidates;
}

function persistCandidate(db: IntelligenceDatabase, candidate: RelationCandidate, now: number): string {
  const id = upsertRelation(db, {
    from_id: candidate.from.id,
    to_id: candidate.to.id,
    type: candidate.type,
    verification_status: candidate.explicit ? "explicit" : "unverified",
    valid_from: candidate.validFrom,
    source: "inferred_local",
  }, now);
  addRelationEvidence(db, id, candidate.evidenceKuIds, now);
  return id;
}

/** 从已缓存的多参与方事件中提取关系 */
export function discoverRelationsFromEvents(deps: SyncDeps, entity: EntityRecord, now: number): number {
  const events = listEventsForEntity(deps.db, entity.id, 100);
  let created = 0;
  for (const event of events) {
    for (const candidate of classifyUnit(deps.db, eventToUnit(event))) {
      const before = listRelationsForEntity(deps.db, entity.id)
        .some((r) => r.from_id === candidate.from.id && r.to_id === candidate.to.id && r.type === candidate.type);
      persistCandidate(deps.db, candidate, now);
      if (!before) created += 1;
    }
  }
  return created;
}

/** 对共现但没有关系记录的候选调用 trace，补充可核对的关系证据 */
export async function traceRelations(
  deps: SyncDeps, entity: EntityRecord, now: number,
): Promise<{ calls: number; created: number }> {
  const config = deps.config;
  if (!config.indirect_enabled) return { calls: 0, created: 0 };
  const candidates = listCooccurringEntities(deps.db, entity.id, 10);
  const existing = listRelationsForEntity(deps.db, entity.id);
  const relatedIds = new Set(existing.flatMap((r) => [r.from_id, r.to_id]));
  let calls = 0;
  let created = 0;
  const maxCalls = Math.min(3, config.limits.relations_per_entity);

  for (const candidate of candidates) {
    if (calls >= maxCalls) break;
    if (relatedIds.has(candidate.entity_id)) continue;
    const other = getEntity(deps.db, candidate.entity_id);
    if (!other) continue;
    const outcome = await deps.gateway.call("trace", {
      entity_a: entity.canonical_name,
      entity_b: other.canonical_name,
      hops: 2,
      time_range: `${dateStr(now - 180 * DAY_MS)}:${dateStr(now)}`,
    }, config.sync.request_timeout_ms);
    calls += 1;
    if (!outcome.result.success) continue;
    const parsed = normalizeKgPayload(outcome.result);
    if (!parsed.ok) continue;
    for (const unit of parsed.units) {
      for (const relation of classifyUnit(deps.db, unit)) {
        persistCandidate(deps.db, relation, now);
        created += 1;
        relatedIds.add(relation.from.id);
        relatedIds.add(relation.to.id);
      }
    }
  }
  return { calls, created };
}

/** 通过 Sync API /entities/{id}/relations 拉取 Neo4j 4 大直连边并落库 */
async function syncRelationsViaSyncApi(
  deps: SyncDeps,
  entity: EntityRecord,
  now: number,
): Promise<{ used: boolean; calls: number; limitations: string[]; graphUnavailable?: boolean }> {
  const syncClient = deps.syncClient;
  if (!syncClient || !entity.kg_entity_id || !syncClient.isAvailable(now)) {
    return { used: false, calls: 0, limitations: [] };
  }
  try {
    const res = await syncClient.getEntityRelations(entity.kg_entity_id, {
      relation_types: ["OWNERSHIP", "GOVERNANCE", "COMMERCIAL", "RISK"],
      direction: "both",
      min_confidence: deps.config.sync.sync_api_min_relation_confidence,
      limit: deps.config.sync.sync_api_relations_limit,
    });

    deps.db.transaction(() => {
      for (const rel of res.relations) {
        persistSyncRelationItem(deps.db, entity, rel, now);
      }
    });
    return { used: true, calls: 1, limitations: [] };
  } catch (err) {
    if (err instanceof SyncClientError) {
      if (err.isRouteMissing || err.code === "ENTITY_NOT_FOUND") {
        return { used: false, calls: 1, limitations: [] };
      }
      if (err.code === "GRAPH_UNAVAILABLE") {
        return {
          used: true,
          calls: 1,
          limitations: ["图谱关系服务暂时不可用，保留已缓存关系，稍后自动重试"],
          graphUnavailable: true,
        };
      }
      return {
        used: true,
        calls: 1,
        limitations: [`关系同步暂遇异常（${err.code}），保留已缓存关系`],
      };
    }
    return {
      used: true,
      calls: 1,
      limitations: ["关系同步暂遇异常，保留已缓存关系"],
    };
  }
}

function persistSyncRelationItem(
  db: IntelligenceDatabase,
  target: EntityRecord,
  item: SyncRelationItem,
  now: number,
): string | null {
  const rawCategory = String(item.relation_type || "").toUpperCase() as RelationCategory;
  if (!VALID_CATEGORIES.has(rawCategory)) return null;
  if (!item.counterpart?.entity_id || !item.counterpart?.canonical_name) return null;
  if (!isCounterpartAllowed(rawCategory, item.counterpart.entity_type)) return null;

  const counterpart = ensureEntity(db, {
    kg_entity_id: item.counterpart.entity_id,
    canonical_name: item.counterpart.canonical_name,
    entity_type: item.counterpart.entity_type ?? null,
    aliases: item.counterpart.aliases,
    resolution_status: "verified",
  }, now);
  if (counterpart.id === target.id) return null;

  const isOutgoing = item.direction === "outgoing"
    || (item.source_entity_id && item.source_entity_id === target.kg_entity_id);
  const fromId = isOutgoing ? target.id : counterpart.id;
  const toId = isOutgoing ? counterpart.id : target.id;
  const subtype = (item.subtype ?? "").trim();
  const type = `${rawCategory}:${subtype || "general"}`;
  const kuIds = Array.isArray(item.source_ku_ids)
    ? [...new Set(item.source_ku_ids.filter((id): id is string => typeof id === "string" && !!id.trim()).map((id) => id.trim()))]
    : [];
  const hasEvidence = kuIds.length > 0;
  const verificationStatus = hasEvidence ? "explicit" : "unverified";

  const relationId = upsertRelation(db, {
    from_id: fromId,
    to_id: toId,
    type,
    verification_status: verificationStatus,
    valid_from: item.first_seen ? item.first_seen.slice(0, 10) : null,
    relation_category: rawCategory,
    subtype,
    source: "neo4j_sync",
    confidence: typeof item.confidence === "number" ? item.confidence : null,
    evidence_count: Math.max(typeof item.evidence_count === "number" ? item.evidence_count : 0, kuIds.length),
    first_seen: item.first_seen ?? null,
    last_seen: item.last_seen ?? null,
  }, now);

  if (kuIds.length > 0) {
    addRelationEvidence(db, relationId, kuIds, now);
  }
  return relationId;
}

/** 批量拉取关联方事件（优先 /api/sync/v1/events/feed，降级逐个 syncDirectEntity） */
async function fetchRelatedEntitiesEvents(
  deps: SyncDeps,
  target: EntityRecord,
  relatedEntities: EntityRecord[],
  now: number,
  limitations: Set<string>,
  newlyAddedRelatedIds: ReadonlySet<string> = new Set(),
): Promise<number> {
  const syncClient = deps.syncClient;
  const lookbackMs = deps.config.sync.lookback_days * DAY_MS;
  const sinceIso = new Date(now - lookbackMs).toISOString();
  let calls = 0;

  const withKgId = relatedEntities.filter((e): e is EntityRecord & { kg_entity_id: string } => !!e.kg_entity_id);
  const withoutKgId = relatedEntities.filter((e) => !e.kg_entity_id);
  const fallbackEntities: EntityRecord[] = [...withoutKgId];

  if (syncClient && syncClient.isAvailable(now) && withKgId.length > 0) {
    const scopeKey = `relfeed:${target.id}`;
    // 区分首次同步的新增关联方（无游标按 since 回溯）与已同步过的关联方（带共享游标增量续传），避免新增关系漏掉旧游标前的回溯事件
    const freshList = withKgId.filter((e) => newlyAddedRelatedIds.has(e.id));
    const incrementalList = withKgId.filter((e) => !newlyAddedRelatedIds.has(e.id));

    const pullBatch = async (
      list: Array<EntityRecord & { kg_entity_id: string }>,
      useSharedCursor: boolean,
      seedSharedCursor: boolean,
    ): Promise<boolean> => {
      for (let offset = 0; offset < list.length; offset += FEED_BATCH_LIMIT) {
        const chunk = list.slice(offset, offset + FEED_BATCH_LIMIT);
        const chunkScope = offset === 0 ? scopeKey : `${scopeKey}:${Math.floor(offset / FEED_BATCH_LIMIT)}`;
        let cursor = useSharedCursor ? (getSyncCursor(deps.db, chunkScope)?.cursor ?? null) : null;
        let cursorResetRetried = false;

        for (let pageIndex = 0; pageIndex < deps.config.sync.sync_api_max_pages; pageIndex += 1) {
          try {
            calls += 1;
            const page = await syncClient.getEventsFeed({
              entity_ids: chunk.map((e) => e.kg_entity_id),
              ...(cursor ? { cursor } : { since: sinceIso }),
              limit: Math.min(200, Math.max(deps.config.sync.sync_api_page_limit, 100)),
              include_superseded: false,
            });
            const units: NormalizedUnit[] = [];
            for (const rawItem of page.items) {
              const unit = normalizeSyncEventItem(rawItem);
              if (!unit || unit.status === "superseded") continue;
              units.push(unit);
            }
            const lastIngestedAt = units.length > 0 ? units[units.length - 1].ingested_at ?? null : null;
            const cursorStuck = page.has_more && !!page.next_cursor && page.next_cursor === cursor;
            const hasNextPage = page.has_more && !!page.next_cursor && !cursorStuck;
            const persistedCursor = hasNextPage
              ? page.next_cursor
              : (page.sync_cursor ?? page.next_cursor ?? cursor);

            deps.db.transaction(() => {
              persistUnits(deps.db, units, now);
              if (useSharedCursor || seedSharedCursor) {
                upsertSyncCursor(deps.db, {
                  scope_key: chunkScope,
                  endpoint: "/events/feed",
                  cursor: persistedCursor,
                  corpus_version: page.corpus_version ?? null,
                  last_ingested_at: lastIngestedAt,
                }, now);
              }
            });

            if (cursorStuck) {
              limitations.add("关联方事件分页游标未推进，本批已提前停止，稍后重试");
              break;
            }
            if (hasNextPage) {
              cursor = page.next_cursor;
            } else {
              break;
            }
          } catch (err) {
            if (err instanceof SyncClientError && err.code === "INVALID_CURSOR" && useSharedCursor && !cursorResetRetried) {
              cursorResetRetried = true;
              deleteSyncCursor(deps.db, chunkScope);
              cursor = null;
              pageIndex -= 1;
              continue;
            }
            if (err instanceof SyncClientError && err.isRouteMissing) {
              return true;
            }
            limitations.add("关联方批量事件拉取暂时异常，稍后自动重试");
            break;
          }
        }
      }
      return false;
    };

    let routeFallback = false;
    if (freshList.length > 0) {
      routeFallback = await pullBatch(freshList, false, incrementalList.length === 0);
    }
    if (!routeFallback && incrementalList.length > 0) {
      routeFallback = await pullBatch(incrementalList, true, false);
    }
    if (routeFallback) {
      fallbackEntities.push(...withKgId);
    }
  } else {
    fallbackEntities.push(...withKgId);
  }

  for (const related of fallbackEntities) {
    const outcome = await syncDirectEntity(deps, related, {
      createDirectItems: false,
      respectWatchPreferences: false,
    });
    calls += outcome.calls;
    if (outcome.status === "failed") {
      limitations.add(`「${related.canonical_name}」事件同步失败`);
    }
  }

  return calls;
}

export interface RelationSyncResult {
  relations: number;
  newItems: number;
  createdItemIds: string[];
  calls: number;
  skipped: number;
  limitations: string[];
}

export interface SyncRelationsOptions {
  activeUserIds?: Set<string>;
}

/** 同步一层关联公司，并为新事件生成三段式间接关联预警（仅 explicit 关系 + 5 道防噪音门禁） */
export async function syncRelations(
  deps: SyncDeps,
  entity: EntityRecord,
  now: number,
  options: SyncRelationsOptions = {},
): Promise<RelationSyncResult> {
  const config = deps.config;
  if (!config.indirect_enabled) {
    return { relations: 0, newItems: 0, createdItemIds: [], calls: 0, skipped: 0, limitations: ["间接提醒已关闭"] };
  }

  const allPrefs = listWatchPreferences(deps.db, entity.id);
  const activePrefs = options.activeUserIds
    ? allPrefs.filter((p) => options.activeUserIds!.has(p.user_id))
    : allPrefs;
  if (allPrefs.length > 0 && !needsRelationSync(activePrefs.map((p) => p.settings), config)) {
    return { relations: 0, newItems: 0, createdItemIds: [], calls: 0, skipped: 0, limitations: ["所有关注者均已关闭间接提醒"] };
  }

  const limitations = new Set<string>();
  let totalCalls = 0;

  // 1. 优先通过 Sync API 拉取 Neo4j 4 大直连边；路由缺失或未配置时降级回旧事件发现 + trace
  const syncRel = await syncRelationsViaSyncApi(deps, entity, now);
  totalCalls += syncRel.calls;
  for (const lim of syncRel.limitations) limitations.add(lim);

  if (!syncRel.used) {
    discoverRelationsFromEvents(deps, entity, now);
    const traced = await traceRelations(deps, entity, now);
    totalCalls += traced.calls;
  } else if (syncRel.graphUnavailable) {
    // Neo4j 暂不可用时仅跑本地事件启发式发现，不发大量 trace
    discoverRelationsFromEvents(deps, entity, now);
  }

  // 2. 收集全部 explicit 关系并按用户级单条关系监控开关筛选
  const candidateLimit = Math.max(config.limits.relations_per_entity * 3, 50);
  const allRelations = new Map<string, RelationRecord>();
  for (const relation of listExplicitRelationsFrom(deps.db, entity.id, candidateLimit, dateStr(now))) {
    allRelations.set(relation.id, relation);
  }
  for (const relation of listExplicitRelationsTo(deps.db, entity.id, candidateLimit, dateStr(now))) {
    allRelations.set(relation.id, relation);
  }

  const activeIndirectUserIds = activePrefs
    .filter((p) => p.settings.notify_indirect)
    .map((p) => p.user_id);

  const watchedRelations = [...allRelations.values()]
    .filter((rel) => {
      if (activeIndirectUserIds.length === 0) return true; // 内部/单测无 watch 记录时保持原行为
      return isRelationWatchedByAnyActiveUser(deps.db, entity.id, rel.id, activeIndirectUserIds);
    })
    .sort((a, b) => {
      const lastA = a.last_seen ?? "";
      const lastB = b.last_seen ?? "";
      if (lastA !== lastB) return lastB.localeCompare(lastA);
      const confDiff = (b.confidence ?? 0) - (a.confidence ?? 0);
      if (confDiff !== 0) return confDiff;
      return (b.reviewed_at ?? 0) - (a.reviewed_at ?? 0);
    })
    .slice(0, config.limits.relations_per_entity);

  // 旧关系水位仅用于首次接续；两个方向此后独立记录进度。
  const localScope = (relation: RelationRecord) => `local:indirect:${entity.id}:${relation.id}`;
  const relatedEntityMap = new Map<string, EntityRecord>();
  const newlyAddedRelatedIds = new Set<string>();
  for (const relation of watchedRelations) {
    const relatedId = relation.from_id === entity.id ? relation.to_id : relation.from_id;
    if (relation.last_sync_at === null && !getSyncCursor(deps.db, localScope(relation))) {
      newlyAddedRelatedIds.add(relatedId);
    }
    if (relatedEntityMap.has(relatedId)) continue;
    const related = getEntity(deps.db, relatedId);
    if (related) relatedEntityMap.set(relatedId, related);
  }

  if (relatedEntityMap.size > 0) {
    totalCalls += await fetchRelatedEntitiesEvents(
      deps,
      entity,
      [...relatedEntityMap.values()],
      now,
      limitations,
      newlyAddedRelatedIds,
    );
  }

  // 4. 5 道防噪音门禁 + 多边命中同一事件去重（优先级 RISK > OWNERSHIP > COMMERCIAL > GOVERNANCE > LEGACY）
  // 上游游标只代表事件已入库。本地扫描、水位和预警写入共用一个无网络事务。
  return deps.db.transaction(() => {
    const limit = 200;
    const lookbackMs = config.sync.lookback_days * DAY_MS;
    const windows = watchedRelations.flatMap((relation) => {
      const actor = relation.from_id === entity.id ? relation.to_id : relation.from_id;
      if (!relatedEntityMap.has(actor)) return [];
      const scope = localScope(relation);
      const progress = getSyncCursor(deps.db, scope);
      const since = progress?.last_sync_at ?? relation.last_sync_at ?? now - lookbackMs;
      if (now < since) return [];
      return [{ relation: relation.id, actor, scope, since, after: progress?.cursor ?? null }];
    });
    const keys = listIndirectEventKeys(deps.db, windows, now, limit + 1);
    const hasMore = keys.length > limit;
    if (hasMore) keys.pop();
    const boundary = keys.at(-1);
    const createdItemIds: string[] = [];
    let skipped = 0;

    // 先处理最早的积压窗口，窗口内保持新事件优先。每次只展开 50 个 KU 的参与方。
    keys.reverse();
    for (let offset = 0; offset < keys.length; offset += 50) {
      const page = keys.slice(offset, offset + 50);
      const ids = page.map((key) => key.ku_id);
      const events = getEventsByKuIds(deps.db, ids);
      const edges = new Map(page.map((key) => [key.ku_id, new Set<string>(JSON.parse(key.matched_edges))]));
      const batch = matchIndirectEvents(deps, entity, watchedRelations, relatedEntityMap, events, edges, now, lookbackMs);
      skipped += batch.skipped;
      createdItemIds.push(...batch.createdItemIds);
    }

    if (hasMore) limitations.add("关联预警仍有积压，下轮从已处理的事件继续");
    for (const window of windows) {
      if (hasMore && boundary) {
        // 不回退已有进度（不同关系的起点可能不同）；与 SQLite BINARY 的字节序一致。
        if (boundary.first_seen_at < window.since) continue;
        if (boundary.first_seen_at === window.since && (window.after === null ||
          Buffer.compare(Buffer.from(boundary.ku_id), Buffer.from(window.after)) <= 0)) continue;
        upsertSyncCursor(deps.db, {
          scope_key: window.scope, endpoint: "local:indirect", cursor: boundary.ku_id,
        }, boundary.first_seen_at);
      } else {
        // null 表示该毫秒已扫完。通用 upsert 会保留旧游标，先在同一事务内清除续扫键。
        if (window.after !== null) deleteSyncCursor(deps.db, window.scope);
        upsertSyncCursor(deps.db, { scope_key: window.scope, endpoint: "local:indirect", cursor: null }, now);
      }
    }
    return {
      relations: watchedRelations.length, newItems: createdItemIds.length, createdItemIds,
      calls: totalCalls, skipped, limitations: [...limitations],
    };
  });
}

function matchIndirectEvents(
  deps: SyncDeps, entity: EntityRecord, watchedRelations: RelationRecord[], relatedEntityMap: Map<string, EntityRecord>,
  events: EventRecord[], edges: Map<string, Set<string>>, now: number, lookbackMs: number,
) {
  let skipped = 0;
  interface EventMatch {
    event: EventRecord;
    matches: Array<{ relation: RelationRecord; actor: EntityRecord }>;
  }
  const eventMatches = new Map<string, EventMatch>();

  for (const relation of watchedRelations) {
    const relatedId = relation.from_id === entity.id ? relation.to_id : relation.from_id;
    const related = relatedEntityMap.get(relatedId);
    if (!related) continue;

    for (const event of events) {
      if (!edges.get(event.ku_id)?.has(relation.id)) continue;
      // 门禁 2：时效与 superseded 状态门禁
      if (event.event_time) {
        const eventMs = Date.parse(event.event_time);
        if (!Number.isNaN(eventMs) && eventMs < now - lookbackMs) continue;
      }

      // 门禁 1：直接提及目标关注公司 → 跳过（归直接情报）
      const mentionsTarget = event.participants.some((p) => participantMatchesEntity(deps.db, {
        mention: p.mention,
        entity_id: p.kg_entity_id ?? undefined,
        entity_type: p.entity_type ?? undefined,
        role: p.role === "unknown" ? undefined : p.role,
      }, entity));
      if (mentionsTarget) continue;

      // 门禁 3：关联方在该事件中的信号等级硬拦截（low 直接跳过）
      const actorRoles = event.participants
        .filter((p) => p.entity_id === related.id)
        .map((p) => p.role);
      const signalLevel = classifySignal({
        eventType: event.event_type,
        participantCount: countDistinctParticipants(event.participants),
        targetRoles: actorRoles,
      });
      if (signalLevel === "low") {
        skipped += 1;
        continue;
      }

      // 门禁 4：关系大类/子类 × 事件类型精准白名单
      if (!passesRelationGate(relation, event)) {
        skipped += 1;
        continue;
      }

      let entry = eventMatches.get(event.ku_id);
      if (!entry) {
        entry = { event, matches: [] };
        eventMatches.set(event.ku_id, entry);
      }
      entry.matches.push({ relation, actor: related });
    }
  }

  const createdItemIds: string[] = [];
  for (const { event, matches } of eventMatches.values()) {
    // 多边命中同一事件：按大类优先级 + 置信度选 1 条主边生成三段式卡片，其余边挂为 position = 1, 2...
    matches.sort((a, b) => {
      const pDiff = CATEGORY_PRIORITY[resolveRelationCategory(b.relation)] - CATEGORY_PRIORITY[resolveRelationCategory(a.relation)];
      if (pDiff !== 0) return pDiff;
      return (b.relation.confidence ?? 0) - (a.relation.confidence ?? 0);
    });

    const primary = matches[0];
    const alertMeta = buildIndirectAlertMeta({
      target: entity,
      actor: primary.actor,
      relation: primary.relation,
      event,
    });
    const reason = `${alertMeta.who_happened}；${alertMeta.relation_basis}。${alertMeta.impact_limitation}`;

    const result = upsertIntelligenceItem(deps.db, {
      target_entity_id: entity.id,
      event_id: event.ku_id,
      kind: "indirect",
      actor_entity_id: primary.actor.id,
      title: (event.summary || event.description || "关联公司新事件").slice(0, 90),
      summary: event.summary || event.description || "该记录缺少描述，请查看证据原文。",
      relevance_reason: reason,
      impact_status: "potential",
      alert_meta: alertMeta,
    }, now);

    for (let idx = 0; idx < matches.length; idx += 1) {
      attachPath(deps.db, result.id, matches[idx].relation.id, idx);
    }

    if (result.created) {
      createdItemIds.push(result.id);
    }
  }

  return { createdItemIds, skipped };
}
