// 实体参与角色 — 与上游 contracts/v1/kg-contract.json 的 entity_roles 七值闭集对齐
// 三个口径分开：
//   1. 闭集成员（isEntityRole）：Sync 快照替换只接受这些值或显式 null
//   2. 泛提及（isPanMentionRole）：unknown 哨兵 + 仅提及别名，信号分级把这类角色视同"没有实质角色"
//   3. 展示优先级（displayRoleRank）：同一身份多条角色行时挑一个显示，不拿显示角色替代全量判定
// 红线：只做 trim / 大小写 / 空白与连字符转下划线的精确比对；陌生旧值原样保留为实质角色，禁止模糊子串误杀

export const ENTITY_ROLES = ["actor", "target", "counterparty", "regulator", "insider", "mentioned_only", "unknown"] as const;

export type EntityRole = (typeof ENTITY_ROLES)[number];

export const CORE_ENTITY_ROLES = ["actor", "target", "counterparty", "regulator", "insider"] as const;

export const EXTRACTION_ENTITY_ROLES = ["actor", "target", "counterparty", "regulator", "insider", "mentioned_only"] as const;

const ROLE_SET: ReadonlySet<string> = new Set(ENTITY_ROLES);

export function isEntityRole(value: unknown): value is EntityRole {
  return typeof value === "string" && ROLE_SET.has(value);
}

/** 角色比对键：trim、小写，空白与连字符统一转下划线 */
export function normalizeRoleKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** 旧 MCP / SQLite 中的 unknown 哨兵写法（与 signal.ts isUnknownRole、web participantRoleLabel 同口径） */
const UNKNOWN_ROLE_KEYS: ReadonlySet<string> = new Set(["unknown", "none", "null", "n/a", "未标注", "未知"]);

/** 仅提及的常见精确别名（中英文），与上游 mentioned_only 同义 */
const MENTION_ONLY_ROLE_KEYS: ReadonlySet<string> = new Set([
  "mentioned_only", "mentioned", "mention", "reference", "background", "context", "comparison", "peer", "secondary",
  "仅提及", "顺带提及", "提及", "背景提及", "对比提及", "参照", "引用", "非核心",
]);

export function isUnknownRoleSentinel(role: string | null | undefined): boolean {
  if (role === null || role === undefined) return true;
  const key = normalizeRoleKey(role);
  return !key || UNKNOWN_ROLE_KEYS.has(key);
}

export function isMentionOnlyRole(role: string | null | undefined): boolean {
  if (role === null || role === undefined) return false;
  const key = normalizeRoleKey(role);
  return !!key && MENTION_ONLY_ROLE_KEYS.has(key);
}

/** 泛提及：unknown 哨兵或仅提及别名，代表目标在该事件中没有可识别的实质角色 */
export function isPanMentionRole(role: string | null | undefined): boolean {
  return isUnknownRoleSentinel(role) || isMentionOnlyRole(role);
}

/** 有实质角色：非空、不是 unknown 哨兵、不是仅提及；陌生旧值（如"债务人"）也算实质角色 */
export function isSubstantiveRole(role: string | null | undefined): boolean {
  return !isPanMentionRole(role);
}

/**
 * 展示优先级（越小越优先）：actor > target > counterparty > regulator > insider > 实质旧角色 > unknown > mentioned_only。
 * 旧 unknown 哨兵与闭集 unknown 同级。
 */
export function displayRoleRank(role: string | null | undefined): number {
  if (role === null || role === undefined) return 6;
  const key = normalizeRoleKey(role);
  switch (key) {
    case "actor": return 0;
    case "target": return 1;
    case "counterparty": return 2;
    case "regulator": return 3;
    case "insider": return 4;
    default: break;
  }
  if (isMentionOnlyRole(key)) return 7;
  if (isUnknownRoleSentinel(key)) return 6;
  return 5;
}

/** 从同一身份的全部角色中挑一个显示角色；同优先级取首个出现的位置，保证稳定 */
export function pickDisplayRole(roles: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const role of roles) {
    const text = typeof role === "string" ? role : "";
    if (!text) continue;
    const rank = displayRoleRank(text);
    if (rank < bestRank) {
      best = text;
      bestRank = rank;
    }
  }
  return best;
}
