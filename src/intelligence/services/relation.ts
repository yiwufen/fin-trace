// 关系服务 — 只沿一层企业关系，不向第二层扩展
// 红线：方向只来自明确角色或事件语义；参与方数组位置不能推断方向
//       共同出现、同场参会、身份不明或证据冲突一律降为 unverified，不进入自动提醒

import type { IntelligenceDatabase } from "../db/database.js";
import {
  addRelationEvidence, attachPath, getEntity, listCooccurringEntities,
  listEventsForEntity, listEventsForEntitySince, listExplicitRelationsFrom, listExplicitRelationsTo,
  listRelationsForEntity, listWatchPreferences, touchRelationSync, upsertIntelligenceItem, upsertRelation,
} from "../db/repositories.js";
import type { KgGatewayLike } from "../kg/gateway.js";
import { normalizeKgPayload, type NormalizedParticipant, type NormalizedUnit } from "../kg/normalize.js";
import { participantMatchesEntity, resolveParticipant } from "../kg/entity-resolver.js";
import type { EntityRecord, EventRecord, RelationRecord } from "../types.js";
import type { IntelligenceConfig } from "../config.js";
import { syncDirectEntity, type SyncDeps } from "./event-sync.js";
import { needsRelationSync } from "./watchlist.js";

const DAY_MS = 86_400_000;

// 角色词表依据 2026-12 线上 KG 实测（20 家公司 / 424 条事件 / 133 条带角色）
// 只收录能单独确定方向的词；转让方/受让方/合并方/被减持标的等不进入方向判断
const SUPPLIER_ROLES = ["supplier", "vendor", "供应商", "供货方", "供货商", "卖方"];
const CUSTOMER_ROLES = ["customer", "buyer", "purchaser", "客户", "采购方", "买方", "需方"];
const INVESTOR_ROLES = ["investor", "投资方", "投资机构", "股东", "控股股东", "新增股东", "注资方", "母公司", "收购方"];
const INVESTEE_ROLES = ["investee", "被投方", "被投资方", "融资方", "被注资方", "增资标的", "标的公司", "子公司", "被收购方"];
const PARTNER_ROLES = ["partner", "合作伙伴", "合作方", "签约方", "联合"];
// 含这些词的角色已有明确方向，不再按伙伴关系处理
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
  }, now);
  addRelationEvidence(db, id, candidate.evidenceKuIds);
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
      const id = persistCandidate(deps.db, candidate, now);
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
        const id = persistCandidate(deps.db, relation, now);
        created += 1;
        relatedIds.add(relation.from.id);
        relatedIds.add(relation.to.id);
      }
    }
  }
  return { calls, created };
}

function describeRelation(db: IntelligenceDatabase, target: EntityRecord, relation: RelationRecord): string {
  const otherId = relation.from_id === target.id ? relation.to_id : relation.from_id;
  const other = getEntity(db, otherId)?.canonical_name ?? "关联公司";
  switch (relation.type) {
    case "supplier":
      return relation.from_id === target.id
        ? `${other} 是「${target.canonical_name}」的客户`
        : `${other} 是「${target.canonical_name}」的供应商`;
    case "customer":
      return relation.from_id === target.id
        ? `${other} 是「${target.canonical_name}」的供应商`
        : `${other} 是「${target.canonical_name}」的客户`;
    case "investment":
      return relation.from_id === target.id
        ? `${other} 是「${target.canonical_name}」的被投企业`
        : `${other} 是「${target.canonical_name}」的投资方`;
    case "partnership":
      return `${other} 与「${target.canonical_name}」是合作伙伴`;
    case "competitor":
      return `${other} 与「${target.canonical_name}」是竞争者`;
    default:
      return `${other} 与「${target.canonical_name}」存在已核验的${TYPE_LABEL[relation.type] ?? "业务"}关系`;
  }
}

function passesRelationGate(relation: RelationRecord, event: EventRecord): boolean {
  const gate = TYPE_GATE[relation.type];
  if (!gate || !gate.has(event.event_type)) return false;
  const signal = BUSINESS_SIGNAL[relation.type];
  if (!signal) return false;
  return signal.test(`${event.summary} ${event.description}`);
}

export interface RelationSyncResult {
  relations: number;
  newItems: number;
  createdItemIds: string[];
  calls: number;
  skipped: number;
  limitations: string[];
}

/** 同步一层关联公司，并为新事件生成间接线索（仅 explicit 关系） */
export async function syncRelations(
  deps: SyncDeps, entity: EntityRecord, now: number,
): Promise<RelationSyncResult> {
  const config = deps.config;
  if (!config.indirect_enabled) {
    return { relations: 0, newItems: 0, createdItemIds: [], calls: 0, skipped: 0, limitations: ["间接提醒已关闭"] };
  }
  // 防御性检查：调度器已按开关取消任务，直接调用时再确认没有出现「所有关注者都关了间接提醒」仍投递的情况
  // 没有任何关注记录时（如内部工具直接触发）沿用原有行为
  const preferences = listWatchPreferences(deps.db, entity.id).map((pref) => pref.settings);
  if (preferences.length > 0 && !needsRelationSync(preferences, config)) {
    return { relations: 0, newItems: 0, createdItemIds: [], calls: 0, skipped: 0, limitations: ["所有关注者均已关闭间接提醒"] };
  }

  discoverRelationsFromEvents(deps, entity, now);
  const traced = await traceRelations(deps, entity, now);

  const relations = new Map<string, RelationRecord>();
  for (const relation of listExplicitRelationsFrom(deps.db, entity.id, config.limits.relations_per_entity, dateStr(now))) {
    relations.set(relation.id, relation);
  }
  for (const relation of listExplicitRelationsTo(deps.db, entity.id, config.limits.relations_per_entity, dateStr(now))) {
    relations.set(relation.id, relation);
  }

  let newItems = 0;
  const createdItemIds: string[] = [];
  let skipped = 0;
  const limitations = new Set<string>();
  const lookbackMs = config.sync.lookback_days * DAY_MS;

  for (const relation of relations.values()) {
    const relatedId = relation.from_id === entity.id ? relation.to_id : relation.from_id;
    const related = getEntity(deps.db, relatedId);
    if (!related) continue;

    // 同步关联公司的事件，但不为它生成直接情报（它可能没有关注者）
    const outcome = await syncDirectEntity(deps, related, {
      createDirectItems: false,
      respectWatchPreferences: false,
    });
    if (outcome.status === "failed") {
      limitations.add(`「${related.canonical_name}」事件同步失败`);
      continue;
    }

    const since = relation.last_sync_at ?? now - lookbackMs;
    const events = listEventsForEntitySince(deps.db, related.id, since, 50);
    for (const event of events) {
      if (event.event_time) {
        const eventMs = Date.parse(event.event_time);
        if (!Number.isNaN(eventMs) && eventMs < now - lookbackMs) continue;
      }
      const mentionsTarget = event.participants.some((p) => participantMatchesEntity(deps.db, {
        mention: p.mention,
        entity_id: p.kg_entity_id ?? undefined,
        entity_type: p.entity_type ?? undefined,
        role: p.role === "unknown" ? undefined : p.role,
      }, entity));
      if (mentionsTarget) continue;
      if (!passesRelationGate(relation, event)) {
        skipped += 1;
        continue;
      }
      const reason = `${describeRelation(deps.db, entity, relation)}。该事件可能影响这条关系，尚未证实对「${entity.canonical_name}」的实际影响。`;
      const result = upsertIntelligenceItem(deps.db, {
        target_entity_id: entity.id,
        event_id: event.ku_id,
        kind: "indirect",
        actor_entity_id: related.id,
        title: (event.summary || event.description || "关联公司新事件").slice(0, 90),
        summary: event.summary || event.description || "该记录缺少描述，请查看证据原文。",
        relevance_reason: reason,
        impact_status: "potential",
      }, now);
      attachPath(deps.db, result.id, relation.id, 0);
      if (result.created) {
        newItems += 1;
        createdItemIds.push(result.id);
      }
    }
    touchRelationSync(deps.db, relation.id, now);
  }

  return {
    relations: relations.size,
    newItems,
    createdItemIds,
    calls: traced.calls,
    skipped,
    limitations: [...limitations],
  };
}
