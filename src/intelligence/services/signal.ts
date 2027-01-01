// 情报信号三级确定性分级引擎 + 主题映射表（纯规则，绝不调用 LLM）

import type { IntelligenceDatabase } from "../db/database.js";
import type { DismissReason, FeedTopic, IntelligenceKind, SignalLevel } from "../types.js";
import { isMentionOnlyRole as isMentionOnlyRoleKey, isUnknownRoleSentinel } from "../kg/entity-role.js";

export type { SignalLevel, FeedTopic, DismissReason };

export interface SignalClassifyInput {
  eventType: string | null | undefined;
  /** 事件去重后的独立参与方数量（按 entity_id 或规范化 mention 去重） */
  participantCount: number;
  /**
   * 目标实体在该事件中的全部原始 role 字符串。
   * - direct 情报：target_entity_id 在 event_entities 中的 role 列表
   * - indirect 情报：关联方（路径另一端实体）在 event_entities 中的 role 列表
   */
  targetRoles: readonly string[];
}

/** 重点异动候选类型（12 类，满足非泛提及条件时归为 high） */
export const HIGH_IMPACT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "debt_default",          // 债务违约
  "legal_proceeding",      // 法律诉讼
  "risk_warning",          // 风险警示
  "regulatory_action",     // 监管措施
  "sanction",              // 制裁处罚
  "restructuring",         // 重组并购
  "executive_change",      // 高管变动
  "shareholding_change",   // 股权变动
  "equity_pledge",         // 股权质押
  "financial_performance", // 经营业绩
  "rating_change",         // 评级调整
  "ipo",                   // 上市增发
]);

/** 固有低信号噪音类型（2 类：默认不进 feed_event_types；若配置为 null 或档案页展示，恒定归为 low） */
export const LOW_NOISE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "meeting",       // 会议会见 / 同场参会
  "non_financial", // 非金融
]);

export const PAN_MENTION_PARTICIPANT_THRESHOLD = 5;

const UNKNOWN_ROLE_PATTERN = /^(?:unknown|none|null|n\/a|未标注|未知)$/i;

/**
 * 判断单个 role 是否为未标注哨兵（unknown/none/null/n/a/未标注/未知/空值）。
 * 含义与 #54 保持一致；web/src/intelligence/format.ts:participantRoleLabel 用同一组哨兵隐藏标签
 */
export function isUnknownRole(role: string | null | undefined): boolean {
  const trimmed = (role ?? "").trim();
  return !trimmed || UNKNOWN_ROLE_PATTERN.test(trimmed);
}

/** 判断单个 role 是否为"仅提及"：上游七值闭集的 mentioned_only 及其常见精确别名（含旧 MCP 写法） */
export function isMentionOnlyRole(role: string | null | undefined): boolean {
  return isMentionOnlyRoleKey(role);
}

/** 泛提及角色：unknown 哨兵或仅提及，代表目标在该事件中没有可识别的实质角色 */
export function isPanMentionRole(role: string | null | undefined): boolean {
  return isUnknownRoleSentinel(role) || isMentionOnlyRoleKey(role);
}

/** 目标公司是否缺少实质角色：没有匹配到任何角色，或所有角色均为 unknown 哨兵 / mentioned_only（含明确别名） */
export function isTargetRoleUnknown(targetRoles: readonly string[]): boolean {
  if (targetRoles.length === 0) return true;
  return targetRoles.every((role) => isPanMentionRole(role));
}

/** 独立参与方数去重口径：已解析按 entity_id，未解析按规范化 mention */
export function countDistinctParticipants(
  participants: readonly { entity_id: string | null; mention: string }[],
): number {
  const keys = new Set<string>();
  for (const p of participants) {
    if (p.entity_id) {
      keys.add(`ent:${p.entity_id}`);
    } else {
      const norm = p.mention.normalize("NFKC").toLowerCase().replace(/[\s\u3000]+/g, "").replace(/[·•・]/g, "");
      if (norm) keys.add(`m:${norm}`);
    }
  }
  return keys.size;
}

/**
 * 确定性三级信号分级（优先级严格为 low > high > normal）：
 * 1. 固有低信号噪音类型（meeting / non_financial） -> low
 * 2. 泛提及场景（目标公司无任何角色，或全部角色为 unknown 哨兵 / 仅提及，且独立参与方数 >= 5） -> low；
 *    出现任一实质角色（含旧 MCP 的自定义角色文字）则本分支不降
 * 3. 高影响事件类型（12 类） -> high
 * 4. 其余常规与未知类型兜底 -> normal
 */
export function classifySignal(input: SignalClassifyInput): SignalLevel {
  const eventType = (input.eventType ?? "").trim().toLowerCase() || "unknown";

  if (LOW_NOISE_EVENT_TYPES.has(eventType)) {
    return "low";
  }

  const targetRoleUnknown = isTargetRoleUnknown(input.targetRoles);
  if (targetRoleUnknown && input.participantCount >= PAN_MENTION_PARTICIPANT_THRESHOLD) {
    return "low";
  }

  if (HIGH_IMPACT_EVENT_TYPES.has(eventType)) {
    return "high";
  }

  return "normal";
}

const SIGNAL_RANK: Record<SignalLevel, number> = { high: 3, normal: 2, low: 1 };

export function highestSignalLevel(levels: readonly SignalLevel[]): SignalLevel {
  let best: SignalLevel = "low";
  for (const level of levels) {
    if (SIGNAL_RANK[level] > SIGNAL_RANK[best]) best = level;
  }
  return best;
}

/**
 * 实时推送硬拦截守卫（供后续 #55 实时推送模块调用）：
 * 弱相关提及（low）绝不进入实时推送。
 */
export function isRealtimePushAllowed(level: SignalLevel): boolean {
  return level !== "low";
}

/**
 * #55 重点异动实时推送门禁：仅 high 级事件触发即时推送，normal/low 不做实时推送。
 */
export function isHighPriorityRealtimeSignal(level: SignalLevel): boolean {
  return level === "high";
}

export const SIGNAL_LEVELS: readonly SignalLevel[] = ["high", "normal", "low"];

export const FEED_TOPICS: readonly FeedTopic[] = ["risk", "capital", "earnings", "business", "personnel"];

export const DISMISS_REASONS: readonly DismissReason[] = ["pan_mention", "not_interested", "wrong_entity"];

export const TOPIC_EVENT_TYPES: Record<FeedTopic, readonly string[]> = {
  risk: ["debt_default", "legal_proceeding", "risk_warning", "regulatory_action", "sanction", "policy_announcement"],
  capital: ["restructuring", "ipo", "shareholding_change", "equity_pledge", "dividend", "investment", "company_establishment"],
  earnings: ["financial_performance", "rating_change", "disclosure"],
  business: ["strategic_cooperation", "product_launch", "business_strategy"],
  personnel: ["executive_change"],
};

export function eventTypesForTopics(topics: readonly FeedTopic[]): string[] {
  const result = new Set<string>();
  for (const topic of topics) {
    for (const eventType of TOPIC_EVENT_TYPES[topic]) {
      result.add(eventType);
    }
  }
  return [...result];
}

export function isValidSignalLevel(value: string): value is SignalLevel {
  return value === "high" || value === "normal" || value === "low";
}

export function isValidFeedTopic(value: string): value is FeedTopic {
  return value === "risk" || value === "capital" || value === "earnings" || value === "business" || value === "personnel";
}

export function isValidDismissReason(value: string): value is DismissReason {
  return value === "pan_mention" || value === "not_interested" || value === "wrong_entity";
}

interface ParticipantSignalRow {
  entity_id: string | null;
  mention: string;
  role: string;
}

function resolveIndirectActorEntityId(
  db: IntelligenceDatabase, itemId: string, targetEntityId: string,
): string | null {
  const rel = db.get<{ from_id: string; to_id: string }>(
    `SELECT r.from_id, r.to_id
     FROM intelligence_paths p
     JOIN relations r ON r.id = p.relation_id
     WHERE p.item_id = ?
     ORDER BY p.position ASC
     LIMIT 1`,
    itemId,
  );
  if (!rel) return null;
  return rel.from_id === targetEntityId ? rel.to_id : rel.from_id;
}

export function computeSignalLevelForItem(
  db: IntelligenceDatabase,
  params: {
    eventId: string;
    targetEntityId: string;
    kind: IntelligenceKind;
    /** 间接线索时为关联公司实体 ID；省略时自动从 intelligence_paths -> relations 解析 */
    actorEntityId?: string | null;
    itemId?: string;
  },
): SignalLevel {
  const event = db.get<{ event_type: string }>("SELECT event_type FROM events WHERE ku_id = ?", params.eventId);
  const participants = db.all<ParticipantSignalRow>(
    "SELECT entity_id, mention, role FROM event_entities WHERE ku_id = ?",
    params.eventId,
  );
  const participantCount = countDistinctParticipants(participants);

  let actorId: string | null = null;
  if (params.kind === "direct") {
    actorId = params.targetEntityId;
  } else {
    actorId = params.actorEntityId ?? (params.itemId ? resolveIndirectActorEntityId(db, params.itemId, params.targetEntityId) : null);
  }

  const targetRoles = actorId
    ? participants.filter((p) => p.entity_id === actorId).map((p) => p.role)
    : [];

  return classifySignal({
    eventType: event?.event_type ?? "unknown",
    participantCount,
    targetRoles,
  });
}

/** 重算单条情报的 signal_level（如 indirect 挂接关系路径后调用） */
export function recomputeSignalLevelForItem(db: IntelligenceDatabase, itemId: string): SignalLevel | null {
  const item = db.get<{ id: string; event_id: string; target_entity_id: string; kind: string }>(
    "SELECT id, event_id, target_entity_id, kind FROM intelligence_items WHERE id = ?",
    itemId,
  );
  if (!item) return null;
  const level = computeSignalLevelForItem(db, {
    itemId: item.id,
    eventId: item.event_id,
    targetEntityId: item.target_entity_id,
    kind: item.kind as IntelligenceKind,
  });
  db.run("UPDATE intelligence_items SET signal_level = ? WHERE id = ?", level, item.id);
  return level;
}

/** 重算某事件关联的全部情报条目的 signal_level（参与方回链或事件更新后调用） */
export function recomputeSignalLevelsForEvent(db: IntelligenceDatabase, eventId: string): number {
  const items = db.all<{ id: string; target_entity_id: string; kind: string }>(
    "SELECT id, target_entity_id, kind FROM intelligence_items WHERE event_id = ?",
    eventId,
  );
  if (items.length === 0) return 0;

  const event = db.get<{ event_type: string }>("SELECT event_type FROM events WHERE ku_id = ?", eventId);
  const participants = db.all<ParticipantSignalRow>(
    "SELECT entity_id, mention, role FROM event_entities WHERE ku_id = ?",
    eventId,
  );
  const participantCount = countDistinctParticipants(participants);
  const update = db.prepare("UPDATE intelligence_items SET signal_level = ? WHERE id = ?");

  for (const item of items) {
    const actorId = item.kind === "direct"
      ? item.target_entity_id
      : resolveIndirectActorEntityId(db, item.id, item.target_entity_id);
    const targetRoles = actorId
      ? participants.filter((p) => p.entity_id === actorId).map((p) => p.role)
      : [];
    const level = classifySignal({
      eventType: event?.event_type ?? "unknown",
      participantCount,
      targetRoles,
    });
    update.run(level, item.id);
  }
  return items.length;
}

/** V11 迁移回填：在事务内为全部存量 intelligence_items 写入确定性 signal_level */
export function backfillSignalLevels(db: IntelligenceDatabase): void {
  const items = db.all<{ id: string; target_entity_id: string; event_id: string; kind: string }>(
    "SELECT id, target_entity_id, event_id, kind FROM intelligence_items",
  );
  if (items.length === 0) return;

  const eventTypeCache = new Map<string, string>();
  const participantCache = new Map<string, ParticipantSignalRow[]>();
  const getEventType = (eventId: string): string => {
    let type = eventTypeCache.get(eventId);
    if (type === undefined) {
      type = db.get<{ event_type: string }>("SELECT event_type FROM events WHERE ku_id = ?", eventId)?.event_type ?? "unknown";
      eventTypeCache.set(eventId, type);
    }
    return type;
  };
  const getParticipants = (eventId: string): ParticipantSignalRow[] => {
    let rows = participantCache.get(eventId);
    if (rows === undefined) {
      rows = db.all<ParticipantSignalRow>(
        "SELECT entity_id, mention, role FROM event_entities WHERE ku_id = ?",
        eventId,
      );
      participantCache.set(eventId, rows);
    }
    return rows;
  };

  const update = db.prepare("UPDATE intelligence_items SET signal_level = ? WHERE id = ?");
  for (const item of items) {
    const participants = getParticipants(item.event_id);
    const participantCount = countDistinctParticipants(participants);
    const actorId = item.kind === "direct"
      ? item.target_entity_id
      : resolveIndirectActorEntityId(db, item.id, item.target_entity_id);
    const targetRoles = actorId
      ? participants.filter((p) => p.entity_id === actorId).map((p) => p.role)
      : [];
    const level = classifySignal({
      eventType: getEventType(item.event_id),
      participantCount,
      targetRoles,
    });
    update.run(level, item.id);
  }
}
