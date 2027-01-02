// 仓储层 — 所有 SQL 集中在此，服务层不拼 SQL
// 约定：时间戳用 epoch 毫秒（INTEGER），事件时间用 ISO 字符串（保留原始语义）

import { randomUUID } from "node:crypto";
import type { IntelligenceDatabase, SqlParam } from "../db/database.js";
import { pickDisplayRole } from "../kg/entity-role.js";
import type {
  DismissReason, EntityRecord, EventParticipant, EventRecord, FeedTopic, IndirectAlertMeta, IntelligenceKind, ImpactStatus,
  IntelligencePathRecord, RelationCategory, RelationRecord, SignalLevel, SyncStatus, SyncStatusKind, WatchSettings,
} from "../types.js";
import {
  computeSignalLevelForItem, eventTypesForTopics, recomputeSignalLevelForItem, recomputeSignalLevelsForEvent,
} from "../services/signal.js";

interface EntityRow {
  id: string; kg_entity_id: string | null; canonical_name: string; entity_type: string | null;
  resolution_status: string; created_at: string; updated_at: string;
  market_secid: string | null; market_symbol: string | null; market_name: string | null;
  market_bound_at: number | null; market_authoritative: number; market_profile_order: number;
  market_match_state: string | null;
  master_short_name: string | null; master_search_order: number; master_no_market: number;
}
interface AliasRow { entity_id: string; alias: string; normalized_alias: string }
interface WatchRow {
  user_id: string; entity_id: string; created_at: string; baseline_at: string | null; baseline_ms: number | null;
  settings: string; display_name: string | null; watch_generation: string;
}
interface WatchJoinRow extends WatchRow {
  canonical_name: string; entity_type: string | null; resolution_status: string;
  sync_status: string | null; last_attempt_at: number | null; last_success_at: number | null;
  coverage_from: string | null; coverage_to: string | null; limits: string | null;
  next_run_at: number | null; message: string | null;
}
interface JobRow {
  id: string; entity_id: string; type: string; status: string; attempts: number;
  run_after: number; lease_until: number | null; leased_by: string | null;
  last_error: string | null; created_at: number; updated_at: number;
}
interface SyncStateRow {
  entity_id: string; status: string; last_attempt_at: number | null; last_success_at: number | null;
  coverage_from: string | null; coverage_to: string | null; limits: string; next_run_at: number | null;
  message: string; updated_at: number;
}
interface EventRow {
  ku_id: string; event_type: string; summary: string; description: string; event_time: string | null;
  published_at: string | null; first_seen_at: number; updated_at: number; cluster_id: string | null;
  source_name: string | null; source_url: string | null; payload: string | null;
  source_doc_id: string | null; evidence_texts: string | null;
  time_resolution: string | null; time_grain: string | null; confidence: number | null;
  sort_at: number | null;
  participant_snapshot_at?: number | null;
}
interface EventEntityRow {
  ku_id: string; entity_id: string | null; mention: string; kg_entity_id: string | null;
  entity_type: string | null; role: string; resolved: number;
}
interface ItemRow {
  id: string; target_entity_id: string; event_id: string; kind: string; signal_level: string;
  title: string; summary: string; relevance_reason: string; impact_status: string;
  alert_meta?: string | null;
  created_at: number; updated_at: number;
}
interface RelationRow {
  id: string; from_id: string; to_id: string; type: string; verification_status: string;
  valid_from: string | null; valid_to: string | null; reviewed_at: number | null; updated_at: number;
  last_sync_at: number | null;
  relation_category?: string | null;
  subtype?: string | null;
  source?: string | null;
  confidence?: number | null;
  evidence_count?: number | null;
  first_seen?: string | null;
  last_seen?: string | null;
}
interface UserStateRow {
  user_id: string; item_id: string; read_at: number | null; saved_at: number | null;
  dismissed_at: number | null; dismiss_reason: string | null; manual_unread: number;
}

export function nowIso(now = Date.now()): string {
  return new Date(now).toISOString();
}

export function normalizeName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\u3000]+/g, "").replace(/[·•・]/g, "");
}

/** 解析 JSON 字符串数组列；非法内容回落空数组 */
function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 提醒偏好：缺失字段、空值或损坏 JSON 按默认开启处理；只有显式 false 才算关闭 */
function parseSettings(raw: string | null | undefined): WatchSettings {
  const fallback: WatchSettings = { notify_direct: true, notify_indirect: true };
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<WatchSettings> | null;
    if (!parsed || typeof parsed !== "object") return fallback;
    return {
      notify_direct: typeof parsed.notify_direct === "boolean" ? parsed.notify_direct : true,
      notify_indirect: typeof parsed.notify_indirect === "boolean" ? parsed.notify_indirect : true,
    };
  } catch {
    return fallback;
  }
}

function toEntityRecord(row: EntityRow): EntityRecord {
  return {
    id: row.id,
    kg_entity_id: row.kg_entity_id,
    canonical_name: row.canonical_name,
    entity_type: row.entity_type,
    resolution_status: row.resolution_status as EntityRecord["resolution_status"],
    created_at: row.created_at,
    updated_at: row.updated_at,
    master_short_name: row.master_short_name ?? null,
  };
}

/** 参与方展示键：本地 entity_id → kg_entity_id → 规范化 mention（与归属规则 findEntityForParticipant 的优先级一致） */
function participantIdentityKey(p: Pick<EventEntityRow, "entity_id" | "kg_entity_id" | "mention">): string {
  if (p.entity_id) return `ent:${p.entity_id}`;
  if (p.kg_entity_id) return `kg:${p.kg_entity_id}`;
  return `m:${normalizeName(p.mention)}`;
}

/**
 * 展示层收敛：event_entities 主键含 role，同一身份可能有多条角色行（上游角色归一前后并存）。
 * 每个身份只保留首个出现位置，显示角色按 actor > target > counterparty > regulator > insider > 实质旧角色 > unknown > mentioned_only 取一个。
 * 仅用于展示，不替代 signal.ts 用全量角色做的判定
 */
function collapseParticipantsForDisplay(participants: EventEntityRow[]): EventParticipant[] {
  const groups = new Map<string, { index: number; roles: string[]; first: EventEntityRow; resolved: boolean }>();
  participants.forEach((p, index) => {
    const key = participantIdentityKey(p);
    const group = groups.get(key);
    if (group) {
      group.roles.push(p.role);
      group.resolved = group.resolved || p.resolved === 1;
      return;
    }
    groups.set(key, { index, roles: [p.role], first: p, resolved: p.resolved === 1 });
  });
  return [...groups.values()]
    .sort((a, b) => a.index - b.index)
    .map((group) => ({
      mention: group.first.mention,
      entity_id: group.first.entity_id,
      kg_entity_id: group.first.kg_entity_id,
      entity_type: group.first.entity_type,
      role: pickDisplayRole(group.roles) ?? group.first.role,
      resolved: group.resolved,
    }));
}

function toEventRecord(row: EventRow, participants: EventEntityRow[]): EventRecord {
  return {
    ku_id: row.ku_id,
    event_type: row.event_type,
    summary: row.summary,
    description: row.description,
    event_time: row.event_time,
    published_at: row.published_at,
    first_seen_at: row.first_seen_at,
    cluster_id: row.cluster_id,
    source_name: row.source_name,
    source_url: row.source_url,
    source_doc_id: row.source_doc_id ?? null,
    evidence_texts: parseJsonStringArray(row.evidence_texts),
    time_resolution: row.time_resolution ?? null,
    time_grain: row.time_grain ?? null,
    confidence: typeof row.confidence === "number" ? row.confidence : null,
    participants: collapseParticipantsForDisplay(participants),
  };
}

/** 在画像请求发出前取号，同毫秒或跨连接也按请求顺序比较。 */
export function nextProfileOrder(db: IntelligenceDatabase): number {
  return db.get<{ seq: number }>(
    "UPDATE schema_meta SET value=value+1 WHERE key='market_profile_order' RETURNING CAST(value AS INTEGER) AS seq",
  )!.seq;
}

export function writeMarketProfile(
  db: IntelligenceDatabase, id: string, kgId: string, secid: string, name: string, order: number, now: number,
): void {
  db.run(
    `UPDATE entities SET market_secid=?, market_symbol=?, market_name=?, market_bound_at=?,
       market_authoritative=1, market_profile_order=?, market_match_state=NULL
     WHERE id=? AND kg_entity_id=? AND market_profile_order < ?`,
    secid, secid.split(".")[1], name, now, order, id, kgId, order,
  );
}

export interface EntityInput {
  profileOrder?: number;
  secid?: string;
  kg_entity_id?: string | null;
  canonical_name: string;
  entity_type?: string | null;
  aliases?: string[];
  resolution_status?: EntityRecord["resolution_status"];
  /** 写入行情绑定时使用的名称（如市场短名），缺省用档案名 */
  marketName?: string;
}

/** 与 services/market.ts validSecid 同一规则：沪深六位、港股五位 */
const VALID_SECID_PATTERN = /^(?:[01]\.\d{6}|116\.\d{5})$/;
const SUPPORTED_MARKETS: ReadonlySet<number> = new Set([0, 1, 116]);

export function isValidMarketSecid(secid: unknown): secid is string {
  return typeof secid === "string" && VALID_SECID_PATTERN.test(secid);
}

/** 同步实体别名并回链尚未归属的参与方；新建实体或别名扩充后调用（事件可能先于实体入库） */
function syncAliasesAndRelink(db: IntelligenceDatabase, row: EntityRow, aliases: readonly string[], isNew: boolean): void {
  const known = new Set(
    db.all<{ normalized_alias: string }>("SELECT normalized_alias FROM entity_aliases WHERE entity_id = ?", row.id)
      .map((r) => r.normalized_alias),
  );
  const merged = new Set<string>([row.canonical_name, ...aliases].filter(Boolean));
  let aliasesAdded = false;
  for (const alias of merged) {
    const normalized = normalizeName(alias);
    if (!normalized) continue;
    db.run(
      "INSERT INTO entity_aliases (entity_id, alias, normalized_alias) VALUES (?, ?, ?) ON CONFLICT(entity_id, normalized_alias) DO UPDATE SET alias = excluded.alias",
      row.id, alias, normalized,
    );
    if (!known.has(normalized)) aliasesAdded = true;
  }
  if (isNew || aliasesAdded) relinkEventParticipants(db, row.id);
}

/** 新建或复用实体。kg_entity_id 是唯一合并依据，名称相同不足以合并 */
export function ensureEntity(db: IntelligenceDatabase, input: EntityInput, now = Date.now()): EntityRecord {
  return db.transaction(() => {
    const iso = nowIso(now);
    const status = input.resolution_status ?? "verified";
    const existing = input.kg_entity_id
      ? db.get<EntityRow>("SELECT * FROM entities WHERE kg_entity_id = ?", input.kg_entity_id)
      : undefined;
    // 名称相同不足以合并两个实体；没有 KG ID 时创建独立的未核验记录

    let row: EntityRow;
    if (existing) {
      db.run(
        "UPDATE entities SET kg_entity_id = COALESCE(?, kg_entity_id), canonical_name = ?, entity_type = COALESCE(?, entity_type), resolution_status = ?, updated_at = ? WHERE id = ?",
        input.kg_entity_id ?? null, input.canonical_name || existing.canonical_name,
        input.entity_type ?? null, status, iso, existing.id,
      );
      row = existing;
    } else {
      const id = `ent_${randomUUID()}`;
      db.run(
        "INSERT INTO entities (id, kg_entity_id, canonical_name, entity_type, resolution_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id, input.kg_entity_id ?? null, input.canonical_name, input.entity_type ?? null, status, iso, iso,
      );
      const inserted = db.get<EntityRow>("SELECT * FROM entities WHERE id = ?", id);
      if (!inserted) throw new Error("实体写入失败");
      row = inserted;
    }

    // 上游画像提供权威 secid 后优先采用，不改动个人校准。
    if (input.kg_entity_id && input.secid && VALID_SECID_PATTERN.test(input.secid)) {
      writeMarketProfile(db, row.id, input.kg_entity_id, input.secid, input.marketName ?? input.canonical_name,
        input.profileOrder ?? nextProfileOrder(db), now);
    } else if (existing && input.canonical_name && existing.canonical_name !== input.canonical_name) {
      db.run("UPDATE entities SET market_secid=NULL, market_symbol=NULL, market_name=NULL, market_bound_at=NULL, market_match_state=NULL WHERE id=? AND market_authoritative=0", row.id);
    }

    syncAliasesAndRelink(db, row, input.aliases ?? [], !existing);

    return toEntityRecord(db.get<EntityRow>("SELECT * FROM entities WHERE id = ?", row.id)!);
  });
}

/**
 * Sync 主数据中的上市三元组。
 * is_listed 缺失或非布尔为 null；代码字段缺失或类型不符为 undefined——两者都属"未知"，不等同于上游用显式 null / false 明确声明无映射
 */
export interface SyncMarketTriple {
  is_listed: boolean | null;
  secid: string | null | undefined;
  symbol: string | null | undefined;
  market: number | null | undefined;
}

/** 上市且自洽：is_listed=true、market ∈ {0,1,116}、secid 严格等于 market + "." + symbol、且通过 validSecid */
export function isSupportedListedTriple(triple: SyncMarketTriple): triple is SyncMarketTriple & { secid: string; symbol: string; market: number } {
  const { is_listed, secid, symbol, market } = triple;
  return is_listed === true
    && typeof market === "number" && Number.isInteger(market) && SUPPORTED_MARKETS.has(market)
    && typeof secid === "string" && typeof symbol === "string"
    && secid === `${market}.${symbol}`
    && VALID_SECID_PATTERN.test(secid);
}

/**
 * 上游明确不提供支持的代码：is_listed 显式为 false 且三字段均为显式 null，或自洽的非 0/1/116 三元组。
 * is_listed 缺失 / 非布尔、任一代码字段缺失或类型非法都返回 false（不完整响应不得清掉已有绑定）
 */
export function isExplicitNoMappingTriple(triple: SyncMarketTriple): boolean {
  if (triple.is_listed !== false) return false;
  const { secid, symbol, market } = triple;
  if (secid === null && symbol === null && market === null) return true;
  if (secid === undefined || symbol === undefined || market === undefined) return false;
  return typeof secid === "string" && typeof symbol === "string"
    && typeof market === "number" && Number.isInteger(market) && !SUPPORTED_MARKETS.has(market)
    && secid === `${market}.${symbol}`;
}

export interface SyncMasterInput {
  kgEntityId: string;
  /** 发起 Sync 搜索前取得的请求号（nextProfileOrder），同时作为 market_profile_order 比较值 */
  requestOrder: number;
  canonicalName: string;
  shortName: string | null;
  aliases: string[];
  entity_type: string | null;
  triple: SyncMarketTriple;
}

export interface SyncMasterResult {
  entity: EntityRecord;
  /** true 表示同一 KG ID 已有更新的主数据，本次旧回复被跳过（entity 为数据库当前状态） */
  skipped: boolean;
  /** 数据库当前有效绑定的三元组；没有或非 A/H 股为 null */
  binding: { secid: string; symbol: string; market: number } | null;
}

/**
 * 把 Sync /entities/search 返回的主体主数据写入本地（单次短事务，按 KG ID ensureEntity 防止同名合并）：
 * - 同一 KG ID 的旧回复（master_search_order >= 本次请求号）跳过主体与主数据写入，只读取数据库当前状态；
 * - 上市自洽三元组：走 writeMarketProfile（market_profile_order 比较）写全局绑定，名称用短名，master_no_market=0；
 * - 明确无映射：master_no_market=1，只清非权威旧猜测并标 unsupported，保留权威绑定与个人校准；
 * - 其余（缺失 / 类型错误 / 矛盾）：不动行情绑定，也不解锁已有 no_market 标记。
 * 别名只写真实短名 / aliases，不把 ticker 或 display_name 当作自然语言别名
 */
export function applySyncMasterData(db: IntelligenceDatabase, input: SyncMasterInput, now = Date.now()): SyncMasterResult {
  return db.transaction(() => {
    const readRow = (id: string): EntityRow => {
      const row = db.get<EntityRow>("SELECT * FROM entities WHERE id = ?", id);
      if (!row) throw new Error("实体写入失败");
      return row;
    };
    const bindingOf = (row: EntityRow): SyncMasterResult["binding"] => {
      if (!isValidMarketSecid(row.market_secid) || !row.market_symbol) return null;
      return { secid: row.market_secid, symbol: row.market_symbol, market: Number(row.market_secid.split(".")[0]) };
    };

    const existing = db.get<EntityRow>("SELECT * FROM entities WHERE kg_entity_id = ?", input.kgEntityId);
    if (existing && existing.master_search_order >= input.requestOrder) {
      return { entity: toEntityRecord(existing), skipped: true, binding: bindingOf(existing) };
    }

    const iso = nowIso(now);
    let row: EntityRow;
    if (existing) {
      db.run(
        `UPDATE entities SET canonical_name = ?, entity_type = COALESCE(?, entity_type), resolution_status = 'verified',
            master_search_order = ?, master_short_name = ?, updated_at = ?
          WHERE id = ?`,
        input.canonicalName, input.entity_type ?? null, input.requestOrder, input.shortName, iso, existing.id,
      );
      row = readRow(existing.id);
    } else {
      const id = `ent_${randomUUID()}`;
      db.run(
        `INSERT INTO entities (id, kg_entity_id, canonical_name, entity_type, resolution_status, created_at, updated_at,
            master_short_name, master_search_order)
         VALUES (?, ?, ?, ?, 'verified', ?, ?, ?, ?)`,
        id, input.kgEntityId, input.canonicalName, input.entity_type ?? null, iso, iso, input.shortName, input.requestOrder,
      );
      row = readRow(id);
    }

    if (isSupportedListedTriple(input.triple)) {
      writeMarketProfile(db, row.id, input.kgEntityId, input.triple.secid, input.shortName ?? input.canonicalName, input.requestOrder, now);
      db.run("UPDATE entities SET master_no_market = 0 WHERE id = ?", row.id);
    } else if (isExplicitNoMappingTriple(input.triple)) {
      // 仅清非权威旧猜测；晚到的已被接受的较新权威值与个人校准（watchlists）不动
      db.run(
        `UPDATE entities SET master_no_market = 1,
            market_secid = CASE WHEN market_authoritative = 1 THEN market_secid ELSE NULL END,
            market_symbol = CASE WHEN market_authoritative = 1 THEN market_symbol ELSE NULL END,
            market_name = CASE WHEN market_authoritative = 1 THEN market_name ELSE NULL END,
            market_bound_at = CASE WHEN market_authoritative = 1 THEN market_bound_at ELSE NULL END,
            market_match_state = CASE WHEN market_authoritative = 1 THEN market_match_state ELSE 'unsupported' END
          WHERE id = ?`,
        row.id,
      );
    }

    // 自然语言别名只来自真实短名与上游 aliases；ticker / display_name 不自动当作别名
    syncAliasesAndRelink(db, row, [input.shortName ?? "", ...input.aliases], !existing);
    row = readRow(row.id);
    return { entity: toEntityRecord(row), skipped: false, binding: bindingOf(row) };
  });
}

export function getEntity(db: IntelligenceDatabase, id: string): EntityRecord | null {
  const row = db.get<EntityRow>("SELECT * FROM entities WHERE id = ?", id);
  return row ? toEntityRecord(row) : null;
}

export function getEntityByKgId(db: IntelligenceDatabase, kgEntityId: string): EntityRecord | null {
  const row = db.get<EntityRow>("SELECT * FROM entities WHERE kg_entity_id = ?", kgEntityId);
  return row ? toEntityRecord(row) : null;
}

export function getEntityAliases(db: IntelligenceDatabase, entityId: string): string[] {
  return db.all<AliasRow>("SELECT alias FROM entity_aliases WHERE entity_id = ?", entityId).map((r) => r.alias);
}

export function searchEntitiesLocal(db: IntelligenceDatabase, query: string, limit: number): EntityRecord[] {
  const normalized = normalizeName(query);
  if (!normalized) return [];
  const rows = db.all<EntityRow>(
    `SELECT DISTINCT e.* FROM entities e
     LEFT JOIN entity_aliases a ON a.entity_id = e.id
     WHERE a.normalized_alias = ?
        OR a.normalized_alias LIKE ?
        OR e.canonical_name LIKE ?
     ORDER BY CASE WHEN a.normalized_alias = ? THEN 0 ELSE 1 END, e.canonical_name
     LIMIT ?`,
    normalized, `${normalized}%`, `%${query}%`, normalized, limit,
  );
  return rows.map(toEntityRecord);
}

export function findEntityByKgId(db: IntelligenceDatabase, kgEntityId: string): EntityRecord | null {
  const row = db.get<EntityRow>("SELECT * FROM entities WHERE kg_entity_id = ?", kgEntityId);
  return row ? toEntityRecord(row) : null;
}

/** 按 A/H 股代码或标准 secid 查本地已绑定实体（供批量导入快速命中） */
export function findEntitiesByMarketCode(db: IntelligenceDatabase, code: string): EntityRecord[] {
  const trimmed = code.trim();
  if (!trimmed) return [];
  const rows = db.all<EntityRow>(
    `SELECT * FROM entities
     WHERE market_symbol = ? OR market_secid = ?
     ORDER BY market_authoritative DESC, canonical_name ASC
     LIMIT 5`,
    trimmed, trimmed,
  );
  return rows.map(toEntityRecord);
}

/** 实体当前有效的行情绑定（secid 通过格式校验；权威绑定与旧猜测一视同仁，只回答"绑到了哪只股票"）；无有效绑定返回 null */
export function getEntityMarketBinding(db: IntelligenceDatabase, entityId: string): { secid: string; symbol: string } | null {
  const row = db.get<{ market_secid: string | null; market_symbol: string | null }>(
    "SELECT market_secid, market_symbol FROM entities WHERE id = ?", entityId,
  );
  if (!row || !isValidMarketSecid(row.market_secid)) return null;
  return { secid: row.market_secid, symbol: row.market_symbol ?? row.market_secid.split(".")[1] ?? "" };
}

/** 名称与档案名（canonical）或别名（alias）完全一致（忽略大小写、空白与间隔号）的实体；最多取 2 个用于判断是否唯一 */
function findEntitiesByName(db: IntelligenceDatabase, name: string, scope: "canonical" | "alias"): EntityRecord[] {
  const normalized = normalizeName(name);
  if (!normalized) return [];
  const rows = db.all<EntityRow>(
    scope === "canonical"
      ? `SELECT e.* FROM entities e JOIN entity_aliases a ON a.entity_id = e.id
         WHERE a.normalized_alias = ? AND a.alias = e.canonical_name
         ORDER BY e.canonical_name
         LIMIT 2`
      : `SELECT e.* FROM entities e JOIN entity_aliases a ON a.entity_id = e.id
         WHERE a.normalized_alias = ? AND a.alias <> e.canonical_name
         ORDER BY e.canonical_name
         LIMIT 2`,
    normalized,
  );
  return rows.map(toEntityRecord);
}

/**
 * 事件参与方归属到本地实体的唯一规则，写入事件、回链与情报流判断共用：
 * 1. 名称与某个实体的档案名完全一致且唯一 → 该实体；
 * 2. 否则与某个实体的别名完全一致且唯一 → 该实体；
 * 3. 否则 KG ID 命中本地实体 → 该实体（线上参与方常写"腾讯控股"，档案别名里没有它，只能靠 ID）；
 * 4. 其余不归属。
 * 名称能唯一对上时以名称为准，即使 ID 指向别的节点：线上实测部分事件参与方写"京东"却挂着京东云节点的 ID。
 * 不做前缀或包含匹配（"京东"不归到"京东云"），同名实体多于一个时无法判断，不归属。
 */
export function findEntityForParticipant(
  db: IntelligenceDatabase, participant: { mention: string; kg_entity_id?: string | null },
): EntityRecord | null {
  const canonical = findEntitiesByName(db, participant.mention, "canonical");
  if (canonical.length === 1) return canonical[0];
  if (canonical.length === 0) {
    const byAlias = findEntitiesByName(db, participant.mention, "alias");
    if (byAlias.length === 1) return byAlias[0];
  }
  if (participant.kg_entity_id) {
    const byKgId = findEntityByKgId(db, participant.kg_entity_id);
    if (byKgId) return byKgId;
  }
  return null;
}

/**
 * 把尚未归属到任何实体的事件参与方重新归属。实体可能晚于事件入库（别的公司同步时先带来了提到它的事件），
 * 新建实体或补充别名后调用，已缓存事件才会出现在该公司档案里。传入 entityId 时只处理可能与该实体对应的参与方。
 * 返回归属的行数。
 */
export function relinkEventParticipants(db: IntelligenceDatabase, entityId?: string): number {
  interface Group { mention: string; kg_entity_id: string | null }
  const groups = entityId
    ? db.all<Group>(
      `SELECT DISTINCT ee.mention, ee.kg_entity_id FROM event_entities ee
       WHERE ee.entity_id IS NULL
         AND (ee.kg_entity_id = (SELECT kg_entity_id FROM entities WHERE id = ?)
              OR ee.mention IN (SELECT alias FROM entity_aliases WHERE entity_id = ?))`,
      entityId, entityId,
    )
    : db.all<Group>("SELECT DISTINCT mention, kg_entity_id FROM event_entities WHERE entity_id IS NULL");
  let linked = 0;
  const affectedKuIds = new Set<string>();
  for (const group of groups) {
    const target = findEntityForParticipant(db, group);
    if (!target || (entityId && target.id !== entityId)) continue;
    const rows = db.all<{ ku_id: string }>(
      "SELECT DISTINCT ku_id FROM event_entities WHERE entity_id IS NULL AND mention = ? AND kg_entity_id IS ?",
      group.mention, group.kg_entity_id,
    );
    const result = db.prepare(
      `UPDATE event_entities SET entity_id = ?, resolved = 1
       WHERE entity_id IS NULL AND mention = ? AND kg_entity_id IS ?`,
    ).run(target.id, group.mention, group.kg_entity_id);
    const changes = Number(result.changes);
    if (changes > 0) {
      linked += changes;
      for (const row of rows) affectedKuIds.add(row.ku_id);
    }
  }
  for (const kuId of affectedKuIds) {
    recomputeSignalLevelsForEvent(db, kuId);
  }
  return linked;
}
export function countWatches(db: IntelligenceDatabase, userId: string): number {
  const row = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM watchlists WHERE user_id = ?", userId);
  return row?.n ?? 0;
}

export function getWatch(db: IntelligenceDatabase, userId: string, entityId: string): WatchRow | null {
  return db.get<WatchRow>("SELECT * FROM watchlists WHERE user_id = ? AND entity_id = ?", userId, entityId) ?? null;
}

export function insertWatch(
  db: IntelligenceDatabase, userId: string, entityId: string, settings: WatchSettings,
  now = Date.now(), baselineAt: string | null = null, displayName: string | null = null,
): void {
  db.run(
    "INSERT OR IGNORE INTO watchlists (user_id, entity_id, created_at, baseline_at, baseline_ms, settings, display_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
    userId, entityId, nowIso(now), baselineAt, baselineAt ? Date.parse(baselineAt) : null, JSON.stringify(settings), displayName,
  );
}

export function deleteWatch(db: IntelligenceDatabase, userId: string, entityId: string): boolean {
  const result = db.prepare("DELETE FROM watchlists WHERE user_id = ? AND entity_id = ?").run(userId, entityId);
  return Number(result.changes) > 0;
}

export function updateWatchSettings(
  db: IntelligenceDatabase, userId: string, entityId: string, settings: WatchSettings,
): boolean {
  const result = db.prepare("UPDATE watchlists SET settings = ? WHERE user_id = ? AND entity_id = ?")
    .run(JSON.stringify(settings), userId, entityId);
  return Number(result.changes) > 0;
}

export function countWatchers(db: IntelligenceDatabase, entityId: string): number {
  const row = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM watchlists WHERE entity_id = ?", entityId);
  return row?.n ?? 0;
}

export function listWatcherIds(db: IntelligenceDatabase, entityId: string): string[] {
  return db.all<{ user_id: string }>("SELECT user_id FROM watchlists WHERE entity_id = ?", entityId)
    .map((r) => r.user_id);
}

export interface WatchPreferenceRow {
  user_id: string;
  entity_id: string;
  settings: WatchSettings;
}

/** 关注项的提醒偏好（所有用户或指定公司）；settings 经容错解析，供调度器与同步服务判断是否需要投递 */
export function listWatchPreferences(db: IntelligenceDatabase, entityId?: string): WatchPreferenceRow[] {
  const rows = entityId
    ? db.all<{ user_id: string; entity_id: string; settings: string }>(
      "SELECT user_id, entity_id, settings FROM watchlists WHERE entity_id = ?", entityId,
    )
    : db.all<{ user_id: string; entity_id: string; settings: string }>(
      "SELECT user_id, entity_id, settings FROM watchlists",
    );
  return rows.map((row) => ({
    user_id: row.user_id,
    entity_id: row.entity_id,
    settings: parseSettings(row.settings),
  }));
}

/**
 * 同步结束后，把这家公司名下晚于本次同步开始时间的个人基线下压到同步开始时间（尚未建立基线的关注一并建立）。
 * 本次同步写入的情报对等待结果的用户是新情报，应当计为未读：包括首次建档、重试前失败的那次已入库的部分，
 * 以及同步进行期间才点关注的人。已有更早基线的关注不受影响。返回更新的行数
 */
export function lowerWatchBaselinesToSyncStart(db: IntelligenceDatabase, entityId: string, syncStartMs: number): number {
  const result = db.prepare(
    "UPDATE watchlists SET baseline_at = ?, baseline_ms = ? WHERE entity_id = ? AND (baseline_ms IS NULL OR baseline_ms > ?)",
  ).run(nowIso(syncStartMs), syncStartMs, entityId, syncStartMs);
  return Number(result.changes);
}

function toSyncStatus(row: WatchJoinRow | null | undefined, syncing = false): SyncStatus | null {
  if (!row || !row.sync_status) return null;
  let limits: string[] = [];
  try {
    const parsed = JSON.parse(row.limits ?? "[]") as unknown;
    if (Array.isArray(parsed)) limits = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    limits = [];
  }
  return {
    entity_id: row.entity_id,
    status: row.sync_status as SyncStatusKind,
    ...(syncing ? { syncing: true } : {}),
    last_attempt_at: row.last_attempt_at,
    last_success_at: row.last_success_at,
    coverage_from: row.coverage_from,
    coverage_to: row.coverage_to,
    limits,
    next_run_at: row.next_run_at,
    message: row.message ?? "",
  };
}

export interface WatchlistRow {
  entity_id: string; canonical_name: string; entity_type: string | null;
  resolution_status: EntityRecord["resolution_status"];
  created_at: string; baseline_at: string | null; settings: WatchSettings; display_name: string | null; sync_status: SyncStatus | null;
}

export function listWatches(db: IntelligenceDatabase, userId: string): WatchlistRow[] {
  const rows = db.all<WatchJoinRow>(
    `SELECT w.user_id, w.entity_id, w.created_at, w.baseline_at, w.settings, w.display_name,
            e.canonical_name, e.entity_type, e.resolution_status,
            s.status AS sync_status, s.last_attempt_at, s.last_success_at,
            s.coverage_from, s.coverage_to, s.limits, s.next_run_at, s.message
     FROM watchlists w
     JOIN entities e ON e.id = w.entity_id
     LEFT JOIN sync_states s ON s.entity_id = w.entity_id
     WHERE w.user_id = ?
     ORDER BY w.created_at DESC`,
    userId,
  );
  const active = listActiveDirectSyncEntityIds(db);
  return rows.map((row) => ({
    entity_id: row.entity_id,
    canonical_name: row.canonical_name,
    display_name: row.display_name,
    entity_type: row.entity_type,
    resolution_status: row.resolution_status as EntityRecord["resolution_status"],
    created_at: row.created_at,
    baseline_at: row.baseline_at,
    settings: parseSettings(row.settings),
    sync_status: toSyncStatus(row, active.has(row.entity_id)),
  }));
}

/**
 * 有直接同步任务正在执行、或已到期待领取（调度器正忙或本小时调用额度用尽时会在待领取状态停留）的实体。
 * 排在以后的例行任务与 done/failed 记录不算。只用于向用户展示「同步中」，不改变任务本身
 */
export function listActiveDirectSyncEntityIds(db: IntelligenceDatabase, now = Date.now()): Set<string> {
  const rows = db.all<{ entity_id: string }>(
    `SELECT DISTINCT entity_id FROM sync_jobs
     WHERE type = 'direct' AND (status = 'running' OR (status = 'pending' AND run_after <= ?))`,
    now,
  );
  return new Set(rows.map((row) => row.entity_id));
}

export function isDirectSyncActive(db: IntelligenceDatabase, entityId: string, now = Date.now()): boolean {
  return db.get<{ entity_id: string }>(
    `SELECT entity_id FROM sync_jobs
     WHERE entity_id = ? AND type = 'direct' AND (status = 'running' OR (status = 'pending' AND run_after <= ?))
     LIMIT 1`,
    entityId, now,
  ) !== undefined;
}

export function activeWatchCount(db: IntelligenceDatabase): number {
  const row = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM watchlists");
  return row?.n ?? 0;
}

export function ensureJob(
  db: IntelligenceDatabase, entityId: string, type: string, runAfter: number, now = Date.now(),
): void {
  db.run(
    `INSERT INTO sync_jobs (id, entity_id, type, status, attempts, run_after, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)
     ON CONFLICT(entity_id, type) WHERE status IN ('pending', 'running') DO NOTHING`,
    `job_${randomUUID()}`, entityId, type, runAfter, now, now,
  );
}

/**
 * 把已排期的待执行任务提前到 runAfter，只提前不推迟；运行中的任务不受影响。
 * 供用户手动触发使用。对账与退避重试仍走 ensureJob，不会被意外提前
 */
export function pullPendingJobForward(
  db: IntelligenceDatabase, entityId: string, type: string, runAfter: number, now = Date.now(),
): number {
  const result = db.prepare(
    "UPDATE sync_jobs SET run_after = ?, updated_at = ? WHERE entity_id = ? AND type = ? AND status = 'pending' AND run_after > ?",
  ).run(runAfter, now, entityId, type, runAfter);
  return Number(result.changes);
}

export function claimJob(
  db: IntelligenceDatabase, now: number, leaseMs: number, workerId: string,
): JobRow | null {
  return db.transaction(() => {
    const job = db.get<JobRow>(
      `SELECT * FROM sync_jobs
       WHERE (status = 'pending' AND run_after <= ?)
          OR (status = 'running' AND lease_until IS NOT NULL AND lease_until < ?)
       ORDER BY run_after ASC
       LIMIT 1`,
      now, now,
    );
    if (!job) return null;
    db.run(
      "UPDATE sync_jobs SET status = 'running', lease_until = ?, leased_by = ?, updated_at = ? WHERE id = ?",
      now + leaseMs, workerId, now, job.id,
    );
    return { ...job, status: "running", lease_until: now + leaseMs, leased_by: workerId };
  });
}

export function renewLease(db: IntelligenceDatabase, jobId: string, leaseUntil: number): void {
  db.run("UPDATE sync_jobs SET lease_until = ? WHERE id = ? AND status = 'running'", leaseUntil, jobId);
}

export function completeJob(
  db: IntelligenceDatabase, jobId: string, status: "done" | "pending" | "failed", runAfter: number | null, error: string | null,
): void {
  db.run(
    "UPDATE sync_jobs SET status = ?, run_after = ?, lease_until = NULL, leased_by = NULL, last_error = ?, updated_at = ? WHERE id = ?",
    status, runAfter ?? Date.now(), error, Date.now(), jobId,
  );
}

export function failJobWithBackoff(
  db: IntelligenceDatabase, job: { id: string; attempts: number }, error: string, backoffMs: number, maxAttempts: number, now: number,
): void {
  const attempts = job.attempts + 1;
  if (attempts >= maxAttempts) {
    db.run(
      "UPDATE sync_jobs SET status = 'failed', attempts = ?, last_error = ?, lease_until = NULL, leased_by = NULL, updated_at = ? WHERE id = ?",
      attempts, error, now, job.id,
    );
    return;
  }
  db.run(
    "UPDATE sync_jobs SET status = 'pending', attempts = ?, run_after = ?, last_error = ?, lease_until = NULL, leased_by = NULL, updated_at = ? WHERE id = ?",
    attempts, now + backoffMs, error, now, job.id,
  );
}

export function cancelUnwatchedPendingJobs(db: IntelligenceDatabase, entityId: string): void {
  const watchers = countWatchers(db, entityId);
  if (watchers > 0) return;
  db.run("DELETE FROM sync_jobs WHERE entity_id = ? AND status = 'pending'", entityId);
}

/** 取消某实体全部待执行任务（运行中的让本轮结束）；用于只剩禁用账号关注的公司 */
export function cancelPendingJobs(db: IntelligenceDatabase, entityId: string): void {
  db.run("DELETE FROM sync_jobs WHERE entity_id = ? AND status = 'pending'", entityId);
}

/** 取消某实体某类型的待执行任务（运行中的让本轮结束）；提醒开关关闭后不再排队对应任务 */
export function cancelPendingJobsOfType(db: IntelligenceDatabase, entityId: string, type: string): void {
  db.run("DELETE FROM sync_jobs WHERE entity_id = ? AND type = ? AND status = 'pending'", entityId, type);
}

export function pendingJobCount(db: IntelligenceDatabase): number {
  const row = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sync_jobs WHERE status IN ('pending', 'running')");
  return row?.n ?? 0;
}

export function getSyncState(db: IntelligenceDatabase, entityId: string): SyncStateRow | null {
  return db.get<SyncStateRow>("SELECT * FROM sync_states WHERE entity_id = ?", entityId) ?? null;
}

export function upsertSyncState(
  db: IntelligenceDatabase,
  state: {
    entity_id: string; status: SyncStatusKind; last_attempt_at?: number | null;
    last_success_at?: number | null; coverage_from?: string | null; coverage_to?: string | null;
    limits?: string[]; next_run_at?: number | null; message?: string;
  },
  now = Date.now(),
): void {
  db.run(
    `INSERT INTO sync_states
       (entity_id, status, last_attempt_at, last_success_at, coverage_from, coverage_to, limits, next_run_at, message, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_id) DO UPDATE SET
       status = excluded.status,
       last_attempt_at = excluded.last_attempt_at,
       last_success_at = excluded.last_success_at,
       coverage_from = excluded.coverage_from,
       coverage_to = excluded.coverage_to,
       limits = excluded.limits,
       next_run_at = excluded.next_run_at,
       message = excluded.message,
       updated_at = excluded.updated_at`,
    state.entity_id, state.status, state.last_attempt_at ?? null, state.last_success_at ?? null,
    state.coverage_from ?? null, state.coverage_to ?? null,
    JSON.stringify(state.limits ?? []), state.next_run_at ?? null, state.message ?? "", now,
  );
}

export interface EventUpsert {
  ku_id: string; event_type: string; summary: string; description: string;
  event_time: string | null; published_at: string | null; cluster_id: string | null;
  source_name: string | null; source_url: string | null; payload: string | null;
  source_doc_id?: string | null; evidence_texts?: string[] | null;
  time_resolution?: string | null; time_grain?: string | null; confidence?: number | null;
}

export function upsertEvent(db: IntelligenceDatabase, event: EventUpsert, now = Date.now()): boolean {
  const evidenceTexts = Array.isArray(event.evidence_texts) && event.evidence_texts.length > 0
    ? JSON.stringify(event.evidence_texts)
    : null;
  // 排序用的毫秒值只认能解析的时间；解析不了时留空，查询回退到 first_seen_at
  const parsedTime = event.event_time ? Date.parse(event.event_time) : Number.NaN;
  const sortAt = Number.isFinite(parsedTime) ? parsedTime : null;
  const result = db.prepare(
    `INSERT INTO events
       (ku_id, event_type, summary, description, event_time, published_at, first_seen_at, updated_at, cluster_id,
        source_name, source_url, payload, source_doc_id, evidence_texts, time_resolution, time_grain, confidence, sort_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ku_id) DO UPDATE SET
       event_type = excluded.event_type,
       summary = excluded.summary,
       description = excluded.description,
       event_time = COALESCE(excluded.event_time, events.event_time),
       sort_at = COALESCE(excluded.sort_at, events.sort_at),
       published_at = COALESCE(excluded.published_at, events.published_at),
       updated_at = excluded.updated_at,
       cluster_id = COALESCE(excluded.cluster_id, events.cluster_id),
       source_name = COALESCE(excluded.source_name, events.source_name),
       source_url = COALESCE(excluded.source_url, events.source_url),
       payload = COALESCE(excluded.payload, events.payload),
       source_doc_id = COALESCE(excluded.source_doc_id, events.source_doc_id),
       evidence_texts = COALESCE(excluded.evidence_texts, events.evidence_texts),
       time_resolution = COALESCE(excluded.time_resolution, events.time_resolution),
       time_grain = COALESCE(excluded.time_grain, events.time_grain),
       confidence = COALESCE(excluded.confidence, events.confidence)`,
  ).run(
    event.ku_id, event.event_type, event.summary, event.description, event.event_time, event.published_at,
    now, now, event.cluster_id, event.source_name, event.source_url, event.payload,
    event.source_doc_id ?? null, evidenceTexts, event.time_resolution ?? null, event.time_grain ?? null,
    event.confidence ?? null, sortAt,
  );
  return Number(result.changes) > 0;
}

export function upsertEventParticipant(
  db: IntelligenceDatabase,
  kuId: string,
  participant: { mention: string; entity_id?: string | null; kg_entity_id?: string | null; entity_type?: string | null; role?: string; resolved?: boolean },
): void {
  db.run(
    `INSERT INTO event_entities (ku_id, entity_id, mention, kg_entity_id, entity_type, role, resolved)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ku_id, mention, role) DO UPDATE SET
       entity_id = COALESCE(excluded.entity_id, event_entities.entity_id),
       kg_entity_id = COALESCE(excluded.kg_entity_id, event_entities.kg_entity_id),
       entity_type = COALESCE(excluded.entity_type, event_entities.entity_type),
       resolved = MAX(excluded.resolved, event_entities.resolved)`,
    kuId, participant.entity_id ?? null, participant.mention, participant.kg_entity_id ?? null,
    participant.entity_type ?? null, participant.role || "unknown", participant.resolved ? 1 : 0,
  );
}

/**
 * 同一 KU 的参与方批量变更只在末尾更新一次索引，避免每插入一行就重写全部参与方。
 * 标记、触发器取号和最终写入共用事务，旧版单行调用没有标记，仍由触发器直接更新。
 */
export function writeEventParticipants(
  db: IntelligenceDatabase, kuId: string, rows: Parameters<typeof upsertEventParticipant>[2][], replace: boolean,
): void {
  // 调用方已有单 KU 事务；小批量避免额外 savepoint 和标记写入。
  if (!replace && rows.length <= 2) {
    for (const row of rows) upsertEventParticipant(db, kuId, row);
    return;
  }
  db.transaction(() => {
    const before = indirectSequence(db, "indirect_seq");
    db.run("INSERT INTO schema_meta(key,value) VALUES ('indirect_batch',?)", kuId);
    if (replace) deleteEventParticipants(db, kuId);
    for (const row of rows) upsertEventParticipant(db, kuId, row);
    db.run("DELETE FROM schema_meta WHERE key='indirect_batch'");
    const after = indirectSequence(db, "indirect_seq");
    if (after !== before) db.run("UPDATE event_entities SET indirect_seq=? WHERE ku_id=?", after, kuId);
  });
}

export function getEvent(db: IntelligenceDatabase, kuId: string): EventRecord | null {
  const row = db.get<EventRow>("SELECT * FROM events WHERE ku_id = ?", kuId);
  if (!row) return null;
  const participants = db.all<EventEntityRow>("SELECT * FROM event_entities WHERE ku_id = ?", kuId);
  return toEventRecord(row, participants);
}

/** 事件当前的参与方权威快照时间；没有写过权威快照为 null */
export function getParticipantSnapshotAt(db: IntelligenceDatabase, kuId: string): number | null {
  const row = db.get<{ participant_snapshot_at: number | null }>(
    "SELECT participant_snapshot_at FROM events WHERE ku_id = ?", kuId,
  );
  return row?.participant_snapshot_at ?? null;
}

export function setParticipantSnapshotAt(db: IntelligenceDatabase, kuId: string, snapshotAt: number): void {
  db.run("UPDATE events SET participant_snapshot_at = ? WHERE ku_id = ?", snapshotAt, kuId);
}

/** 事件全部原始参与方行（含多角色行），供快照沿用已解析本地 ID 与精确信号判定 */
export function listEventEntities(db: IntelligenceDatabase, kuId: string): EventEntityRow[] {
  return db.all<EventEntityRow>("SELECT * FROM event_entities WHERE ku_id = ? ORDER BY rowid", kuId);
}

export function listEventEntitiesByKuIds(db: IntelligenceDatabase, kuIds: readonly string[]): Map<string, EventEntityRow[]> {
  const map = new Map<string, EventEntityRow[]>();
  const uniq = [...new Set(kuIds.filter(Boolean))];
  if (uniq.length === 0) return map;
  const placeholders = uniq.map(() => "?").join(",");
  for (const row of db.all<EventEntityRow>(`SELECT * FROM event_entities WHERE ku_id IN (${placeholders})`, ...uniq)) {
    const list = map.get(row.ku_id) ?? [];
    list.push(row);
    map.set(row.ku_id, list);
  }
  return map;
}

/** 删除某事件的全部参与方行（整份快照替换前调用） */
export function deleteEventParticipants(db: IntelligenceDatabase, kuId: string): void {
  db.run("DELETE FROM event_entities WHERE ku_id = ?", kuId);
}

export function getEventsByKuIds(db: IntelligenceDatabase, kuIds: string[]): EventRecord[] {
  if (kuIds.length === 0) return [];
  const placeholders = kuIds.map(() => "?").join(",");
  const rows = db.all<EventRow>(`SELECT * FROM events WHERE ku_id IN (${placeholders})`, ...kuIds);
  const participants = db.all<EventEntityRow>(
    `SELECT * FROM event_entities WHERE ku_id IN (${placeholders})`, ...kuIds,
  );
  const byEvent = new Map<string, EventEntityRow[]>();
  for (const p of participants) {
    const list = byEvent.get(p.ku_id) ?? [];
    list.push(p);
    byEvent.set(p.ku_id, list);
  }
  // IN 查询不保证返回顺序；按调用方传入的 kuIds 顺序回填（如"事件时间倒序"），避免退化成主键顺序
  const byKu = new Map(rows.map((row) => [row.ku_id, row] as const));
  return kuIds.flatMap((ku) => {
    const row = byKu.get(ku);
    return row ? [toEventRecord(row, byEvent.get(ku) ?? [])] : [];
  });
}

export function listEventsForEntity(db: IntelligenceDatabase, entityId: string, limit: number): EventRecord[] {
  const rows = db.all<EventRow>(
    `SELECT e.* FROM events e
     WHERE EXISTS (SELECT 1 FROM event_entities ee WHERE ee.ku_id = e.ku_id AND ee.entity_id = ?)
     ORDER BY COALESCE(e.sort_at, e.first_seen_at) DESC, e.ku_id DESC
     LIMIT ?`,
    entityId, limit,
  );
  return getEventsByKuIds(db, rows.map((r) => r.ku_id));
}

export interface EntityEventsCursor {
  sortAt: number;
  kuId: string;
}

export interface EntityEventsQuery {
  limit: number;
  cursor: EntityEventsCursor | null;
  eventTypes?: string[] | null;
}

export interface EntityEventsQueryResult {
  events: EventRecord[];
  lastSortAt: number | null;
  hasMore: boolean;
  totalCount: number;
  availableEventTypes: string[];
}

export function queryEntityEvents(
  db: IntelligenceDatabase, entityId: string, q: EntityEventsQuery,
): EntityEventsQueryResult {
  const availableEventTypes = db.all<{ event_type: string }>(
    `SELECT DISTINCT e.event_type FROM events e
     WHERE EXISTS (SELECT 1 FROM event_entities ee WHERE ee.ku_id = e.ku_id AND ee.entity_id = ?)
       AND e.event_type != ''
     ORDER BY e.event_type ASC`,
    entityId,
  ).map((r) => r.event_type);

  if (q.eventTypes && q.eventTypes.length === 0) {
    return { events: [], lastSortAt: null, hasMore: false, totalCount: 0, availableEventTypes };
  }

  const baseWhere: string[] = [
    "EXISTS (SELECT 1 FROM event_entities ee WHERE ee.ku_id = e.ku_id AND ee.entity_id = ?)",
  ];
  const baseParams: SqlParam[] = [entityId];
  if (q.eventTypes && q.eventTypes.length > 0) {
    baseWhere.push(`e.event_type IN (${q.eventTypes.map(() => "?").join(",")})`);
    baseParams.push(...q.eventTypes);
  }

  const totalRow = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events e WHERE ${baseWhere.join(" AND ")}`,
    ...baseParams,
  );
  const totalCount = totalRow?.n ?? 0;

  const pageWhere = [...baseWhere];
  const pageParams = [...baseParams];
  if (q.cursor) {
    pageWhere.push("(COALESCE(e.sort_at, e.first_seen_at) < ? OR (COALESCE(e.sort_at, e.first_seen_at) = ? AND e.ku_id < ?))");
    pageParams.push(q.cursor.sortAt, q.cursor.sortAt, q.cursor.kuId);
  }
  pageParams.push(q.limit + 1);

  const rows = db.all<{ ku_id: string; sort_at: number }>(
    `SELECT e.ku_id, COALESCE(e.sort_at, e.first_seen_at) AS sort_at
     FROM events e
     WHERE ${pageWhere.join(" AND ")}
     ORDER BY sort_at DESC, e.ku_id DESC
     LIMIT ?`,
    ...pageParams,
  );
  const hasMore = rows.length > q.limit;
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows;
  const events = getEventsByKuIds(db, pageRows.map((r) => r.ku_id));
  const lastSortAt = pageRows.length > 0 ? pageRows[pageRows.length - 1].sort_at : null;

  return { events, lastSortAt, hasMore, totalCount, availableEventTypes };
}

export function listNewEventIdsForEntity(db: IntelligenceDatabase, entityId: string, sinceMs: number): string[] {
  return db.all<{ ku_id: string }>(
    `SELECT DISTINCT e.ku_id FROM events e
     JOIN event_entities ee ON ee.ku_id = e.ku_id
     WHERE ee.entity_id = ? AND e.first_seen_at > ?
     ORDER BY e.first_seen_at ASC`,
    entityId, sinceMs,
  ).map((r) => r.ku_id);
}

export function countEventsForEntity(db: IntelligenceDatabase, entityId: string): number {
  const row = db.get<{ n: number }>(
    "SELECT COUNT(DISTINCT e.ku_id) AS n FROM events e JOIN event_entities ee ON ee.ku_id = e.ku_id WHERE ee.entity_id = ?",
    entityId,
  );
  return row?.n ?? 0;
}
export interface ItemUpsert {
  target_entity_id: string; event_id: string; kind: IntelligenceKind; title: string;
  summary: string; relevance_reason: string; impact_status?: ImpactStatus;
  /** 间接线索时关联方实体 ID，用于即时计算 signal_level */
  actor_entity_id?: string | null;
  /** 间接关联预警三段式结构化元数据 */
  alert_meta?: IndirectAlertMeta | null;
}

export function upsertIntelligenceItem(db: IntelligenceDatabase, item: ItemUpsert, now = Date.now()): { id: string; created: boolean } {
  return db.transaction(() => {
    const existing = db.get<ItemRow>(
      "SELECT * FROM intelligence_items WHERE target_entity_id = ? AND event_id = ? AND kind = ?",
      item.target_entity_id, item.event_id, item.kind,
    );
    const signalLevel = computeSignalLevelForItem(db, {
      itemId: existing?.id,
      eventId: item.event_id,
      targetEntityId: item.target_entity_id,
      kind: item.kind,
      actorEntityId: item.actor_entity_id,
    });
    const alertMetaJson = item.alert_meta ? JSON.stringify(item.alert_meta) : null;
    if (existing) {
      if (existing.signal_level !== signalLevel || (alertMetaJson && !existing.alert_meta)) {
        db.run(
          "UPDATE intelligence_items SET signal_level = ?, alert_meta = COALESCE(alert_meta, ?), updated_at = ? WHERE id = ?",
          signalLevel, alertMetaJson, now, existing.id,
        );
      }
      return { id: existing.id, created: false };
    }
    const id = `item_${randomUUID()}`;
    db.run(
      `INSERT INTO intelligence_items
         (id, target_entity_id, event_id, kind, signal_level, title, summary, relevance_reason, impact_status, alert_meta, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, item.target_entity_id, item.event_id, item.kind, signalLevel, item.title, item.summary,
      item.relevance_reason, item.impact_status ?? "unknown", alertMetaJson, now, now,
    );
    return { id, created: true };
  });
}

export function attachPath(
  db: IntelligenceDatabase, itemId: string, relationId: string | null, position: number,
): void {
  db.run(
    "INSERT OR IGNORE INTO intelligence_paths (item_id, relation_id, position) VALUES (?, ?, ?)",
    itemId, relationId, position,
  );
  recomputeSignalLevelForItem(db, itemId);
}

export function getItemRow(db: IntelligenceDatabase, itemId: string): ItemRow | null {
  return db.get<ItemRow>("SELECT * FROM intelligence_items WHERE id = ?", itemId) ?? null;
}

/** 情报流排序键：事件发生时间（毫秒），上游没有给出可解析的时间时用首次发现时间 */
const FEED_SORT_AT = "COALESCE(ev.sort_at, ev.first_seen_at)";
/** 同一事件的归并键：上游聚类 ID；没有聚类时每条记录自成一组 */
const FEED_GROUP_KEY = "COALESCE(ev.cluster_id, 'ku:' || ev.ku_id)";
/** 未忽略条件 */
const FEED_NOT_DISMISSED = "st.dismissed_at IS NULL";
/** 单条关联关系监控开关过滤：用户显式关闭某条关系（enabled = 0）后，该关系产生的间接预警不进入情报流/未读/速览/推送 */
const FEED_RELATION_WATCH_ENABLED = `(i.kind != 'indirect' OR NOT EXISTS (
  SELECT 1 FROM intelligence_paths ip
  JOIN user_relation_watches urw
    ON urw.relation_id = ip.relation_id
   AND urw.target_entity_id = i.target_entity_id
   AND urw.user_id = w.user_id
  WHERE ip.item_id = i.id AND ip.position = 0 AND urw.enabled = 0
))`;
/**
 * 未读判定：
 * 1. 未忽略（已忽略条目退出未读数与未读筛选）
 * 2. 未标已读（st.read_at IS NULL）
 * 3. 满足其一：无个人基线 / 情报在基线之后生成 / 用户显式点过「标为未读」(manual_unread = 1)
 */
const FEED_UNREAD =
  "(st.dismissed_at IS NULL AND st.read_at IS NULL AND (w.baseline_ms IS NULL OR i.created_at >= w.baseline_ms OR COALESCE(st.manual_unread, 0) = 1))";
/**
 * 返回给前端的有效 read_at：
 * - 显式标过已读：返回 st.read_at
 * - 显式标过未读：返回 NULL
 * - 未操作过但早于关注基线：返回 w.baseline_ms（视为已读，与未读数口径对齐）
 * - 其余：返回 NULL（未读）
 */
const FEED_EFFECTIVE_READ_AT =
  "CASE WHEN st.read_at IS NOT NULL THEN st.read_at WHEN COALESCE(st.manual_unread, 0) = 1 THEN NULL WHEN w.baseline_ms IS NOT NULL AND i.created_at < w.baseline_ms THEN w.baseline_ms ELSE NULL END";

export function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface KindVisibility {
  direct: string[];
  indirect: string[];
}

/**
 * 按本人各公司的提醒开关汇总可见实体的 ID。
 * 通知偏好存在 JSON 列里，这里用 JS 解析（损坏或缺失按默认开启），避免在 SQL 里 json_extract 遇到坏数据抛错
 */
function listKindVisibility(db: IntelligenceDatabase, userId: string): KindVisibility {
  const visibility: KindVisibility = { direct: [], indirect: [] };
  const watches = db.all<{ entity_id: string; settings: string }>(
    "SELECT entity_id, settings FROM watchlists WHERE user_id = ?", userId,
  );
  for (const watch of watches) {
    const settings = parseSettings(watch.settings);
    if (settings.notify_direct) visibility.direct.push(watch.entity_id);
    if (settings.notify_indirect) visibility.indirect.push(watch.entity_id);
  }
  return visibility;
}

/** 拼接情报类型与目标公司的可见性条件；两类提醒都关闭时返回恒假条件 */
function kindVisibilitySql(alias: string, visibility: KindVisibility, params: SqlParam[]): string {
  const clauses: string[] = [];
  if (visibility.direct.length > 0) {
    clauses.push(`(${alias}.kind = 'direct' AND ${alias}.target_entity_id IN (${visibility.direct.map(() => "?").join(",")}))`);
    params.push(...visibility.direct);
  }
  if (visibility.indirect.length > 0) {
    clauses.push(`(${alias}.kind = 'indirect' AND ${alias}.target_entity_id IN (${visibility.indirect.map(() => "?").join(",")}))`);
    params.push(...visibility.indirect);
  }
  return clauses.length > 0 ? `(${clauses.join(" OR ")})` : "0";
}

export interface FeedCursor {
  sortAt: number;
  createdAt: number;
  id: string;
}

export interface FeedQuery {
  userId: string;
  entityId?: string | null;
  kind: IntelligenceKind | null;
  signalLevels?: SignalLevel[] | null;
  hideLow?: boolean;
  topics?: FeedTopic[] | null;
  unreadOnly: boolean;
  q?: string | null;
  includeDismissed?: boolean;
  limit: number;
  cursor: FeedCursor | null;
}

export interface FeedItemRow extends ItemRow {
  /** 用户看到的公司名：关注时命中的显示名，没有则用档案名 */
  target_entity_name: string;
  target_canonical_name: string;
  read_at: number | null; saved_at: number | null;
  dismissed_at: number | null; dismiss_reason: string | null;
  /** 1 表示该条来自已取消关注公司的历史收藏（仅为兼容 SQLite 输出保留数字类型） */
  is_unwatched: number;
  ku_id: string; event_type: string; event_summary: string; event_description: string;
  event_time: string | null; published_at: string | null; first_seen_at: number;
  cluster_id: string | null; source_name: string | null; source_url: string | null;
  /** 事件发生时间的毫秒值（缺失时为首次发现时间），排序与游标都用它 */
  sort_at: number;
}

function appendFeedBaseFilters(
  db: IntelligenceDatabase,
  q: Pick<FeedQuery, "userId" | "entityId" | "kind" | "topics" | "unreadOnly" | "q" | "includeDismissed">,
  where: string[],
  params: SqlParam[],
): void {
  const visibility: KindVisibility = listKindVisibility(db, q.userId);
  where.push(kindVisibilitySql("i", visibility, params));
  where.push(FEED_RELATION_WATCH_ENABLED);
  if (!q.includeDismissed) {
    where.push(FEED_NOT_DISMISSED);
  }
  if (q.entityId) {
    where.push("i.target_entity_id = ?");
    params.push(q.entityId);
  }
  if (q.kind) {
    where.push("i.kind = ?");
    params.push(q.kind);
  }
  if (q.topics && q.topics.length > 0) {
    const eventTypes = eventTypesForTopics(q.topics);
    if (eventTypes.length > 0) {
      where.push(`ev.event_type IN (${eventTypes.map(() => "?").join(",")})`);
      params.push(...eventTypes);
    } else {
      where.push("0");
    }
  }
  if (q.unreadOnly) where.push(FEED_UNREAD);
  const keyword = q.q?.trim();
  if (keyword) {
    const pattern = `%${escapeLike(keyword.toLowerCase())}%`;
    where.push(`(
      LOWER(i.title) LIKE ? ESCAPE '\\'
      OR LOWER(i.summary) LIKE ? ESCAPE '\\'
      OR LOWER(ev.summary) LIKE ? ESCAPE '\\'
      OR LOWER(ev.description) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(w.display_name, e.canonical_name)) LIKE ? ESCAPE '\\'
      OR LOWER(e.canonical_name) LIKE ? ESCAPE '\\'
    )`);
    params.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }
}

/** 按事件发生时间倒序；同一毫秒批量入库的情报再按入库时间和 id 稳定排序；被本人关闭对应提醒的公司不进入情报流 */
export function queryFeed(db: IntelligenceDatabase, q: FeedQuery): FeedItemRow[] {
  const params: SqlParam[] = [q.userId, q.userId];
  const where: string[] = [];
  appendFeedBaseFilters(db, q, where, params);
  if (q.signalLevels && q.signalLevels.length > 0) {
    where.push(`i.signal_level IN (${q.signalLevels.map(() => "?").join(",")})`);
    params.push(...q.signalLevels);
  } else if (q.hideLow !== false) {
    where.push("i.signal_level != 'low'");
  }
  if (q.cursor) {
    where.push(`(${FEED_SORT_AT} < ? OR (${FEED_SORT_AT} = ? AND (i.created_at < ? OR (i.created_at = ? AND i.id < ?))))`);
    params.push(q.cursor.sortAt, q.cursor.sortAt, q.cursor.createdAt, q.cursor.createdAt, q.cursor.id);
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;
  params.push(q.limit);

  return db.all<FeedItemRow>(
    `SELECT i.*, COALESCE(w.display_name, e.canonical_name) AS target_entity_name, e.canonical_name AS target_canonical_name,
            ${FEED_EFFECTIVE_READ_AT} AS read_at, st.saved_at, st.dismissed_at, st.dismiss_reason, 0 AS is_unwatched,
            ev.ku_id, ev.event_type, ev.summary AS event_summary, ev.description AS event_description,
            ev.event_time, ev.published_at, ev.first_seen_at, ev.cluster_id, ev.source_name, ev.source_url,
            ${FEED_SORT_AT} AS sort_at
     FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN entities e ON e.id = i.target_entity_id
     JOIN events ev ON ev.ku_id = i.event_id
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     ${whereSql}
     ORDER BY sort_at DESC, i.created_at DESC, i.id DESC
     LIMIT ?`,
    ...params,
  );
}

/** 统计当前筛选条件（不含 signal_level/cursor）下被隐藏的弱提及事件数（仅统计组内全部可见条目均为 low 的事件组） */
export function countHiddenLowFeed(
  db: IntelligenceDatabase,
  q: Pick<FeedQuery, "userId" | "entityId" | "kind" | "topics" | "unreadOnly" | "q">,
): number {
  const params: SqlParam[] = [q.userId, q.userId];
  const where: string[] = [];
  appendFeedBaseFilters(db, q, where, params);
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (
       SELECT ${FEED_GROUP_KEY} AS g
       FROM intelligence_items i
       JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
       JOIN entities e ON e.id = i.target_entity_id
       JOIN events ev ON ev.ku_id = i.event_id
       LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
       WHERE ${where.join(" AND ")}
       GROUP BY g
       HAVING SUM(CASE WHEN i.signal_level != 'low' THEN 1 ELSE 0 END) = 0
     )`,
    ...params,
  );
  return row?.n ?? 0;
}

/** 收藏独立于关注与提醒偏好：取消关注后仍保留历史收藏，并标记公司已取消关注 */
export function querySaved(db: IntelligenceDatabase, userId: string, limit: number, cursor: { saved_at: number; id: string } | null): FeedItemRow[] {
  const params: SqlParam[] = [userId, userId];
  let where = "st.saved_at IS NOT NULL";
  if (cursor) {
    where += " AND (st.saved_at < ? OR (st.saved_at = ? AND i.id < ?))";
    params.push(cursor.saved_at, cursor.saved_at, cursor.id);
  }
  params.push(limit);
  return db.all<FeedItemRow>(
    `SELECT i.*, COALESCE(w.display_name, e.canonical_name) AS target_entity_name, e.canonical_name AS target_canonical_name,
            ${FEED_EFFECTIVE_READ_AT} AS read_at, st.saved_at, st.dismissed_at, st.dismiss_reason,
            CASE WHEN w.user_id IS NULL THEN 1 ELSE 0 END AS is_unwatched,
            ev.ku_id, ev.event_type, ev.summary AS event_summary, ev.description AS event_description,
            ev.event_time, ev.published_at, ev.first_seen_at, ev.cluster_id, ev.source_name, ev.source_url,
            ${FEED_SORT_AT} AS sort_at
     FROM intelligence_items i
     JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     LEFT JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN entities e ON e.id = i.target_entity_id
     JOIN events ev ON ev.ku_id = i.event_id
     WHERE ${where}
     ORDER BY st.saved_at DESC, i.id DESC
     LIMIT ?`,
    ...params,
  );
}

/** 当前关注或已收藏的情报可查看证据；取消关注后收藏仍可完整查看 */
export function getItemVisibleToUser(db: IntelligenceDatabase, userId: string, itemId: string): FeedItemRow | null {
  return db.get<FeedItemRow>(
    `SELECT i.*, COALESCE(w.display_name, e.canonical_name) AS target_entity_name, e.canonical_name AS target_canonical_name,
            ${FEED_EFFECTIVE_READ_AT} AS read_at, st.saved_at, st.dismissed_at, st.dismiss_reason,
            CASE WHEN w.user_id IS NULL THEN 1 ELSE 0 END AS is_unwatched,
            ev.ku_id, ev.event_type, ev.summary AS event_summary, ev.description AS event_description,
            ev.event_time, ev.published_at, ev.first_seen_at, ev.cluster_id, ev.source_name, ev.source_url,
            ${FEED_SORT_AT} AS sort_at
     FROM intelligence_items i
     LEFT JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN entities e ON e.id = i.target_entity_id
     JOIN events ev ON ev.ku_id = i.event_id
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     WHERE i.id = ? AND (w.user_id IS NOT NULL OR st.saved_at IS NOT NULL)`,
    userId, userId, itemId,
  ) ?? null;
}

/** 某条情报所在事件的其余记录：同一事件 ID，或上游聚类 ID 相同；只返回该用户关注范围内且提醒开关允许的记录，按事件时间倒序 */
export function listSiblingRows(db: IntelligenceDatabase, userId: string, itemId: string): FeedItemRow[] {
  const params: SqlParam[] = [userId, itemId, userId, itemId];
  const visibility: KindVisibility = listKindVisibility(db, userId);
  const visibilitySql = kindVisibilitySql("i", visibility, params);
  return db.all<FeedItemRow>(
    `SELECT i.*, COALESCE(w.display_name, e.canonical_name) AS target_entity_name, e.canonical_name AS target_canonical_name,
            ${FEED_EFFECTIVE_READ_AT} AS read_at, st.saved_at, st.dismissed_at, st.dismiss_reason, 0 AS is_unwatched,
            ev.ku_id, ev.event_type, ev.summary AS event_summary, ev.description AS event_description,
            ev.event_time, ev.published_at, ev.first_seen_at, ev.cluster_id, ev.source_name, ev.source_url,
            ${FEED_SORT_AT} AS sort_at
     FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN entities e ON e.id = i.target_entity_id
     JOIN events ev ON ev.ku_id = i.event_id
     JOIN events origin ON origin.ku_id = (SELECT event_id FROM intelligence_items WHERE id = ?)
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     WHERE i.id != ?
       AND ${visibilitySql}
       AND ${FEED_RELATION_WATCH_ENABLED}
       AND (i.event_id = origin.ku_id OR (origin.cluster_id IS NOT NULL AND ev.cluster_id = origin.cluster_id))
     ORDER BY sort_at DESC, i.created_at DESC, i.id DESC`,
    ...params,
  );
}

export function listPaths(db: IntelligenceDatabase, itemIds: string[]): Map<string, IntelligencePathRecord[]> {
  const map = new Map<string, IntelligencePathRecord[]>();
  if (itemIds.length === 0) return map;
  const placeholders = itemIds.map(() => "?").join(",");
  const rows = db.all<{
    item_id: string; relation_id: string | null; position: number;
    from_id: string; to_id: string; type: string; verification_status: string;
    from_name: string; to_name: string;
  }>(
    `SELECT p.item_id, p.relation_id, p.position, r.from_id, r.to_id, r.type, r.verification_status,
            ef.canonical_name AS from_name, et.canonical_name AS to_name
     FROM intelligence_paths p
     JOIN relations r ON r.id = p.relation_id
     JOIN entities ef ON ef.id = r.from_id
     JOIN entities et ON et.id = r.to_id
     WHERE p.item_id IN (${placeholders})
     ORDER BY p.item_id, p.position`,
    ...itemIds,
  );
  for (const row of rows) {
    const list = map.get(row.item_id) ?? [];
    list.push({
      relation_id: row.relation_id, from_entity_id: row.from_id, from_entity_name: row.from_name,
      to_entity_id: row.to_id, to_entity_name: row.to_name, relation_type: row.type,
      verification_status: row.verification_status, evidence_ku_ids: [],
    });
    map.set(row.item_id, list);
  }
  for (const paths of map.values()) {
    for (const path of paths) {
      if (!path.relation_id) continue;
      path.evidence_ku_ids = db.all<{ ku_id: string }>(
        "SELECT ku_id FROM relation_evidence WHERE relation_id = ?", path.relation_id,
      ).map((e) => e.ku_id);
    }
  }
  return map;
}

/** 未读数按"事件"计：同一事件的多条记录只算一条，与情报流卡片的归并方式一致；排除已忽略与弱提及 */
export function unreadByEntity(db: IntelligenceDatabase, userId: string): Map<string, number> {
  const params: SqlParam[] = [userId, userId];
  const visibility = kindVisibilitySql("i", listKindVisibility(db, userId), params);
  const rows = db.all<{ id: string; n: number }>(
    `SELECT i.target_entity_id AS id, COUNT(DISTINCT ${FEED_GROUP_KEY}) AS n
     FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN events ev ON ev.ku_id = i.event_id
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     WHERE ${FEED_UNREAD} AND i.signal_level != 'low' AND ${visibility} AND ${FEED_RELATION_WATCH_ENABLED} GROUP BY i.target_entity_id`,
    ...params,
  );
  return new Map(rows.map(({ id, n }) => [id, n]));
}

export function countUnread(db: IntelligenceDatabase, userId: string, includeLow = false): number {
  const params: SqlParam[] = [userId, userId];
  const visibilitySql = kindVisibilitySql("i", listKindVisibility(db, userId), params);
  const lowClause = includeLow ? "" : " AND i.signal_level != 'low'";
  const row = db.get<{ n: number }>(
    `SELECT COUNT(DISTINCT ${FEED_GROUP_KEY}) AS n
     FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN events ev ON ev.ku_id = i.event_id
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     WHERE ${FEED_UNREAD}${lowClause} AND ${visibilitySql} AND ${FEED_RELATION_WATCH_ENABLED}`,
    ...params,
  );
  return row?.n ?? 0;
}

export interface UnreadCountBreakdown {
  count: number;
  high_count: number;
  low_count: number;
}

export function countUnreadBreakdown(
  db: IntelligenceDatabase, userId: string, includeLow = false,
): UnreadCountBreakdown {
  const visibility = listKindVisibility(db, userId);
  const queryCount = (extraCondition: string): number => {
    const params: SqlParam[] = [userId, userId];
    const visibilitySql = kindVisibilitySql("i", visibility, params);
    const row = db.get<{ n: number }>(
      `SELECT COUNT(DISTINCT ${FEED_GROUP_KEY}) AS n
       FROM intelligence_items i
       JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
       JOIN events ev ON ev.ku_id = i.event_id
       LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
       WHERE ${FEED_UNREAD}${extraCondition} AND ${visibilitySql} AND ${FEED_RELATION_WATCH_ENABLED}`,
      ...params,
    );
    return row?.n ?? 0;
  };
  return {
    count: queryCount(includeLow ? "" : " AND i.signal_level != 'low'"),
    high_count: queryCount(" AND i.signal_level = 'high'"),
    low_count: queryCount(" AND i.signal_level = 'low'"),
  };
}

export function listUnreadItemIds(db: IntelligenceDatabase, userId: string, entityId?: string | null): string[] {
  const params: SqlParam[] = [userId, userId];
  const visibilitySql = kindVisibilitySql("i", listKindVisibility(db, userId), params);
  const entityClause = entityId ? " AND i.target_entity_id = ?" : "";
  if (entityId) params.push(entityId);
  return db.all<{ id: string }>(
    `SELECT i.id FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     WHERE ${FEED_UNREAD} AND ${visibilitySql} AND ${FEED_RELATION_WATCH_ENABLED}${entityClause}`,
    ...params,
  ).map((r) => r.id);
}

/** 把当前关注范围内的全部未读情报标为已读；只写 read_at 与清 manual_unread，不动收藏与忽略状态。返回处理的条数 */
export function markAllItemsRead(
  db: IntelligenceDatabase, userId: string, now = Date.now(), entityId?: string | null,
): number {
  const ids = listUnreadItemIds(db, userId, entityId);
  if (ids.length === 0) return 0;
  const upsert = db.prepare(
    `INSERT INTO user_item_states (user_id, item_id, read_at, saved_at, manual_unread) VALUES (?, ?, ?, NULL, 0)
     ON CONFLICT(user_id, item_id) DO UPDATE SET
       read_at = COALESCE(user_item_states.read_at, excluded.read_at),
       manual_unread = 0`,
  );
  return db.transaction(() => {
    for (const id of ids) upsert.run(userId, id, now);
    return ids.length;
  });
}

function listVisibleSiblingIds(db: IntelligenceDatabase, userId: string, itemId: string): string[] {
  const params: SqlParam[] = [itemId, userId, itemId];
  const visibilitySql = kindVisibilitySql("sibling", listKindVisibility(db, userId), params);
  return db.all<{ id: string }>(
    `SELECT sibling.id
     FROM intelligence_items sibling
     JOIN intelligence_items origin ON origin.id = ?
     JOIN events origin_event ON origin_event.ku_id = origin.event_id
     JOIN events sibling_event ON sibling_event.ku_id = sibling.event_id
     JOIN watchlists w ON w.entity_id = sibling.target_entity_id AND w.user_id = ?
     WHERE sibling.id != ?
       AND ${visibilitySql}
       AND (sibling.event_id = origin.event_id
            OR (origin_event.cluster_id IS NOT NULL AND sibling_event.cluster_id = origin_event.cluster_id))`,
    ...params,
  ).map((r) => r.id);
}

export function markItemRead(db: IntelligenceDatabase, userId: string, itemId: string, now = Date.now()): number {
  const ids = [itemId, ...listVisibleSiblingIds(db, userId, itemId)];
  const upsert = db.prepare(
    `INSERT INTO user_item_states (user_id, item_id, read_at, saved_at, manual_unread) VALUES (?, ?, ?, NULL, 0)
     ON CONFLICT(user_id, item_id) DO UPDATE SET
       read_at = COALESCE(user_item_states.read_at, excluded.read_at),
       manual_unread = 0`,
  );
  db.transaction(() => {
    for (const id of ids) upsert.run(userId, id, now);
  });
  const row = db.get<{ read_at: number | null }>(
    "SELECT read_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
    userId, itemId,
  );
  return row?.read_at ?? now;
}

export function markItemUnread(db: IntelligenceDatabase, userId: string, itemId: string): void {
  const ids = [itemId, ...listVisibleSiblingIds(db, userId, itemId)];
  const upsert = db.prepare(
    `INSERT INTO user_item_states (user_id, item_id, read_at, saved_at, manual_unread) VALUES (?, ?, NULL, NULL, 1)
     ON CONFLICT(user_id, item_id) DO UPDATE SET
       read_at = NULL,
       manual_unread = 1`,
  );
  db.transaction(() => {
    for (const id of ids) upsert.run(userId, id);
  });
}

export function dismissItem(
  db: IntelligenceDatabase,
  userId: string,
  itemId: string,
  reason: DismissReason | null | undefined,
  now = Date.now(),
): { dismissed_at: number; dismiss_reason: DismissReason | null } {
  const ids = [itemId, ...listVisibleSiblingIds(db, userId, itemId)];
  const hasExplicitReason = reason !== undefined;
  const upsert = db.prepare(
    hasExplicitReason
      ? `INSERT INTO user_item_states (user_id, item_id, read_at, saved_at, dismissed_at, dismiss_reason)
         VALUES (?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(user_id, item_id) DO UPDATE SET
           dismissed_at = COALESCE(user_item_states.dismissed_at, excluded.dismissed_at),
           dismiss_reason = excluded.dismiss_reason`
      : `INSERT INTO user_item_states (user_id, item_id, read_at, saved_at, dismissed_at, dismiss_reason)
         VALUES (?, ?, NULL, NULL, ?, NULL)
         ON CONFLICT(user_id, item_id) DO UPDATE SET
           dismissed_at = COALESCE(user_item_states.dismissed_at, excluded.dismissed_at)`,
  );
  db.transaction(() => {
    for (const id of ids) {
      if (hasExplicitReason) upsert.run(userId, id, now, reason ?? null);
      else upsert.run(userId, id, now);
    }
  });
  const row = db.get<{ dismissed_at: number | null; dismiss_reason: string | null }>(
    "SELECT dismissed_at, dismiss_reason FROM user_item_states WHERE user_id = ? AND item_id = ?",
    userId, itemId,
  );
  return {
    dismissed_at: row?.dismissed_at ?? now,
    dismiss_reason: (row?.dismiss_reason as DismissReason | null) ?? null,
  };
}

export function undismissItem(db: IntelligenceDatabase, userId: string, itemId: string): void {
  const ids = [itemId, ...listVisibleSiblingIds(db, userId, itemId)];
  const update = db.prepare(
    "UPDATE user_item_states SET dismissed_at = NULL, dismiss_reason = NULL WHERE user_id = ? AND item_id = ?",
  );
  db.transaction(() => {
    for (const id of ids) update.run(userId, id);
  });
}

export function setItemSaved(db: IntelligenceDatabase, userId: string, itemId: string, saved: boolean, now = Date.now()): void {
  if (saved) {
    db.run(
      `INSERT INTO user_item_states (user_id, item_id, read_at, saved_at) VALUES (?, ?, NULL, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET saved_at = excluded.saved_at`,
      userId, itemId, now,
    );
  } else {
    db.run(
      "UPDATE user_item_states SET saved_at = NULL WHERE user_id = ? AND item_id = ?",
      userId, itemId,
    );
  }
}

export interface RelationUpsert {
  from_id: string; to_id: string; type: string;
  verification_status: RelationRecord["verification_status"];
  valid_from?: string | null; valid_to?: string | null;
  relation_category?: RelationCategory | null;
  subtype?: string;
  source?: "neo4j_sync" | "inferred_local";
  confidence?: number | null;
  evidence_count?: number;
  first_seen?: string | null;
  last_seen?: string | null;
}

export function upsertRelation(db: IntelligenceDatabase, relation: RelationUpsert, now = Date.now()): string {
  return db.transaction(() => {
    const existing = db.get<RelationRow>(
      "SELECT * FROM relations WHERE from_id = ? AND to_id = ? AND type = ?",
      relation.from_id, relation.to_id, relation.type,
    );
    const category = relation.relation_category ?? null;
    const subtype = relation.subtype ?? "";
    const source = relation.source ?? "inferred_local";
    const confidence = typeof relation.confidence === "number" && Number.isFinite(relation.confidence) ? relation.confidence : null;
    const evidenceCount = typeof relation.evidence_count === "number" && Number.isFinite(relation.evidence_count) ? Math.max(0, Math.floor(relation.evidence_count)) : 0;
    const firstSeen = relation.first_seen ?? null;
    const lastSeen = relation.last_seen ?? null;

    if (existing) {
      db.run(
        `UPDATE relations
         SET verification_status = ?,
             valid_from = COALESCE(?, valid_from),
             valid_to = ?,
             reviewed_at = ?,
             relation_category = COALESCE(?, relation_category),
             subtype = CASE WHEN ? != '' THEN ? ELSE subtype END,
             source = CASE WHEN ? = 'neo4j_sync' THEN 'neo4j_sync' ELSE source END,
             confidence = COALESCE(?, confidence),
             evidence_count = MAX(evidence_count, ?),
             first_seen = COALESCE(first_seen, ?),
             last_seen = COALESCE(?, last_seen),
             updated_at = ?
         WHERE id = ?`,
        relation.verification_status, relation.valid_from ?? null, relation.valid_to ?? null,
        relation.verification_status === "explicit" ? now : existing.reviewed_at,
        category, subtype, subtype, source, confidence, evidenceCount, firstSeen, lastSeen,
        now, existing.id,
      );
      return existing.id;
    }
    const id = `rel_${randomUUID()}`;
    db.run(
      `INSERT INTO relations
         (id, from_id, to_id, type, verification_status, valid_from, valid_to, reviewed_at,
          relation_category, subtype, source, confidence, evidence_count, first_seen, last_seen, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, relation.from_id, relation.to_id, relation.type, relation.verification_status,
      relation.valid_from ?? null, relation.valid_to ?? null,
      relation.verification_status === "explicit" ? now : null,
      category, subtype, source, confidence, evidenceCount, firstSeen, lastSeen, now,
    );
    return id;
  });
}

export function addRelationEvidence(db: IntelligenceDatabase, relationId: string, kuIds: string[], now = Date.now()): void {
  for (const kuId of kuIds) {
    // 关系证据必须能回查；若证据 KU 尚未作为事件入库，先建立可追溯的占位记录
    const exists = db.get<{ ku_id: string }>("SELECT ku_id FROM events WHERE ku_id = ?", kuId);
    if (!exists) {
      db.run(
        "INSERT INTO events (ku_id, event_type, summary, description, first_seen_at, updated_at, payload) VALUES (?, 'relation_evidence', '', '', ?, ?, NULL)",
        kuId, now, now,
      );
    }
    db.run("INSERT OR IGNORE INTO relation_evidence (relation_id, ku_id) VALUES (?, ?)", relationId, kuId);
  }
}

function relationRecord(db: IntelligenceDatabase, row: RelationRow): RelationRecord {
  const from = db.get<EntityRow>("SELECT * FROM entities WHERE id = ?", row.from_id);
  const to = db.get<EntityRow>("SELECT * FROM entities WHERE id = ?", row.to_id);
  const evidence = db.all<{ ku_id: string }>("SELECT ku_id FROM relation_evidence WHERE relation_id = ?", row.id);
  const evidenceKuIds = evidence.map((e) => e.ku_id);
  return {
    id: row.id,
    from_id: row.from_id,
    from_name: from?.canonical_name ?? row.from_id,
    to_id: row.to_id,
    to_name: to?.canonical_name ?? row.to_id,
    type: row.type,
    relation_category: (row.relation_category as RelationCategory | null | undefined) ?? null,
    subtype: row.subtype ?? "",
    source: row.source === "neo4j_sync" ? "neo4j_sync" : "inferred_local",
    confidence: typeof row.confidence === "number" ? row.confidence : null,
    evidence_count: Math.max(row.evidence_count ?? 0, evidenceKuIds.length),
    first_seen: row.first_seen ?? null,
    last_seen: row.last_seen ?? null,
    verification_status: row.verification_status as RelationRecord["verification_status"],
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    reviewed_at: row.reviewed_at,
    evidence_ku_ids: evidenceKuIds,
    updated_at: row.updated_at,
    last_sync_at: row.last_sync_at ?? null,
  };
}

export function listRelationsForEntity(db: IntelligenceDatabase, entityId: string): RelationRecord[] {
  const rows = db.all<RelationRow>(
    "SELECT * FROM relations WHERE from_id = ? OR to_id = ? ORDER BY updated_at DESC",
    entityId, entityId,
  );
  return rows.map((row) => relationRecord(db, row));
}

export function getRelation(db: IntelligenceDatabase, relationId: string): RelationRecord | null {
  const row = db.get<RelationRow>("SELECT * FROM relations WHERE id = ?", relationId);
  return row ? relationRecord(db, row) : null;
}

export function listExplicitRelationsFrom(
  db: IntelligenceDatabase, fromEntityId: string, limit: number, nowIsoValue: string,
): RelationRecord[] {
  const rows = db.all<RelationRow>(
    `SELECT * FROM relations
     WHERE from_id = ? AND verification_status = 'explicit'
       AND (valid_to IS NULL OR valid_to >= ?)
     ORDER BY reviewed_at DESC, id
     LIMIT ?`,
    fromEntityId, nowIsoValue, limit,
  );
  return rows.map((row) => relationRecord(db, row));
}

export function listExplicitRelationsTo(
  db: IntelligenceDatabase, toEntityId: string, limit: number, nowIsoValue: string,
): RelationRecord[] {
  const rows = db.all<RelationRow>(
    `SELECT * FROM relations
     WHERE to_id = ? AND verification_status = 'explicit'
       AND (valid_to IS NULL OR valid_to >= ?)
     ORDER BY reviewed_at DESC, id
     LIMIT ?`,
    toEntityId, nowIsoValue, limit,
  );
  return rows.map((row) => relationRecord(db, row));
}

export function hasRelation(db: IntelligenceDatabase, fromId: string, toId: string, type: string): boolean {
  return !!db.get<RelationRow>(
    "SELECT id FROM relations WHERE from_id = ? AND to_id = ? AND type = ?", fromId, toId, type,
  );
}

export function listCooccurringEntities(
  db: IntelligenceDatabase, entityId: string, limit: number,
): Array<{ entity_id: string; count: number }> {
  return db.all<{ entity_id: string; count: number }>(
    `SELECT e2.entity_id, COUNT(*) AS count
     FROM events ev
     JOIN event_entities e1 ON e1.ku_id = ev.ku_id AND e1.entity_id = ?
     JOIN event_entities e2 ON e2.ku_id = ev.ku_id AND e2.entity_id IS NOT NULL AND e2.entity_id <> ?
     GROUP BY e2.entity_id
     ORDER BY count DESC, e2.entity_id
     LIMIT ?`,
    entityId, entityId, limit,
  );
}

/** 每个关联方一次有界索引查找。多角色先去重，多条边在同一 KU 上共同裁决。 */
export function listIndirectEventKeys(
  db: IntelligenceDatabase,
  windows: { relation: string; actor: string; after: number }[],
  limit: number,
) {
  const byActor = new Map<string, typeof windows>();
  for (const window of windows) {
    const group = byActor.get(window.actor) ?? [];
    group.push(window);
    byActor.set(window.actor, group);
  }
  const keys = new Map<string, { ku_id: string; seq: number; edges: Set<string> }>();
  const query = db.prepare(
    `SELECT DISTINCT indirect_seq AS seq, ku_id FROM event_entities
     WHERE entity_id=? AND indirect_seq>?
     ORDER BY indirect_seq, ku_id LIMIT ?`,
  );
  for (const [actor, group] of byActor) {
    const after = Math.min(...group.map((window) => window.after));
    for (const row of query.all(actor, after, limit)) {
      const ku_id = row.ku_id as string;
      const seq = row.seq as number;
      const key = keys.get(ku_id) ?? { ku_id, seq, edges: new Set<string>() };
      for (const window of group) {
        if (seq > window.after) key.edges.add(window.relation);
      }
      keys.set(ku_id, key);
    }
  }
  return Array.from(keys.values()).sort((a, b) => a.seq - b.seq).slice(0, limit);
}

export function indirectSequence(db: IntelligenceDatabase, key: "indirect_baseline" | "indirect_seq"): number {
  const value = db.get<{ value: string }>("SELECT value FROM schema_meta WHERE key=?", key)?.value;
  const seq = Number(value);
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("关联预警序号无效");
  return seq;
}

export function saveIndirectProgress(db: IntelligenceDatabase, scope: string, seq: number, now: number): void {
  db.run(
    `INSERT INTO sync_cursors(scope_key,endpoint,last_sync_at,updated_at,indirect_seq)
     VALUES (?, 'local:indirect', ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET cursor=NULL, last_sync_at=excluded.last_sync_at,
       updated_at=excluded.updated_at, indirect_seq=excluded.indirect_seq`,
    scope, now, now, seq,
  );
}

export function touchRelationSync(db: IntelligenceDatabase, relationId: string, now: number): void {
  db.run("UPDATE relations SET last_sync_at = ?, updated_at = ? WHERE id = ?", now, now, relationId);
}

// ─── #55 统一聚合、推送偏好、投递队列与日报游标 ───

export interface DigestItemRow extends FeedItemRow {
  time_resolution: string | null;
  time_grain: string | null;
}

export interface DigestRowsQuery {
  userId: string;
  windowStartMs: number;
  dayBoundaryStartMs: number;
  indirectEnabled: boolean;
  extraItemIds?: string[];
}

export function queryDigestRows(db: IntelligenceDatabase, q: DigestRowsQuery): DigestItemRow[] {
  const params: SqlParam[] = [q.userId, q.userId];
  const visibility = listKindVisibility(db, q.userId);
  const where: string[] = [
    kindVisibilitySql("i", visibility, params),
    FEED_RELATION_WATCH_ENABLED,
    FEED_NOT_DISMISSED,
  ];
  if (!q.indirectEnabled) {
    where.push("i.kind = 'direct'");
  }
  const timeClauses: string[] = [
    `${FEED_SORT_AT} >= ?`,
    `(i.created_at >= ? AND ${FEED_SORT_AT} >= ?)`,
  ];
  params.push(q.windowStartMs, q.windowStartMs, q.dayBoundaryStartMs);
  if (q.extraItemIds && q.extraItemIds.length > 0) {
    const uniq = [...new Set(q.extraItemIds)];
    timeClauses.push(`i.id IN (${uniq.map(() => "?").join(",")})`);
    params.push(...uniq);
  }
  where.push(`(${timeClauses.join(" OR ")})`);

  return db.all<DigestItemRow>(
    `SELECT i.*, COALESCE(w.display_name, e.canonical_name) AS target_entity_name, e.canonical_name AS target_canonical_name,
            ${FEED_EFFECTIVE_READ_AT} AS read_at, st.saved_at, st.dismissed_at, st.dismiss_reason, 0 AS is_unwatched,
            ev.ku_id, ev.event_type, ev.summary AS event_summary, ev.description AS event_description,
            ev.event_time, ev.published_at, ev.first_seen_at, ev.cluster_id, ev.source_name, ev.source_url,
            ev.time_resolution, ev.time_grain,
            ${FEED_SORT_AT} AS sort_at
     FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id AND w.user_id = ?
     JOIN entities e ON e.id = i.target_entity_id
     JOIN events ev ON ev.ku_id = i.event_id
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = ?
     WHERE ${where.join(" AND ")}
     ORDER BY sort_at DESC, i.created_at DESC, i.id DESC`,
    ...params,
  );
}

export interface RealtimeCandidateRow extends DigestItemRow {
  user_id: string;
  watch_settings: string;
  baseline_ms: number | null;
}

export function listRealtimeCandidatesForItemIds(
  db: IntelligenceDatabase, itemIds: string[],
): RealtimeCandidateRow[] {
  if (itemIds.length === 0) return [];
  const uniq = [...new Set(itemIds)];
  return db.all<RealtimeCandidateRow>(
    `SELECT i.*, w.user_id, w.settings AS watch_settings, w.baseline_ms,
            COALESCE(w.display_name, e.canonical_name) AS target_entity_name, e.canonical_name AS target_canonical_name,
            ${FEED_EFFECTIVE_READ_AT} AS read_at, st.saved_at, st.dismissed_at, st.dismiss_reason, 0 AS is_unwatched,
            ev.ku_id, ev.event_type, ev.summary AS event_summary, ev.description AS event_description,
            ev.event_time, ev.published_at, ev.first_seen_at, ev.cluster_id, ev.source_name, ev.source_url,
            ev.time_resolution, ev.time_grain,
            ${FEED_SORT_AT} AS sort_at
     FROM intelligence_items i
     JOIN watchlists w ON w.entity_id = i.target_entity_id
     JOIN entities e ON e.id = i.target_entity_id
     JOIN events ev ON ev.ku_id = i.event_id
     LEFT JOIN user_item_states st ON st.item_id = i.id AND st.user_id = w.user_id
     WHERE i.id IN (${uniq.map(() => "?").join(",")})
       AND st.dismissed_at IS NULL
       AND ${FEED_RELATION_WATCH_ENABLED}
       AND (w.baseline_ms IS NULL OR i.created_at >= w.baseline_ms)`,
    ...uniq,
  );
}

export function parseWatchSettingsSafe(raw: string | null | undefined): WatchSettings {
  return parseSettings(raw);
}

export interface NotificationSettingsRow {
  user_id: string;
  feishu_enabled: number;
  feishu_webhook_url: string | null;
  feishu_secret: string | null;
  wecom_enabled: number;
  wecom_webhook_url: string | null;
  email_enabled: number;
  email_address: string | null;
  realtime_enabled: number;
  quiet_hours_enabled: number;
  quiet_start: string;
  quiet_end: string;
  morning_digest_enabled: number;
  morning_digest_time: string;
  evening_digest_enabled: number;
  evening_digest_time: string;
  weekend_mute: number;
  timezone: string;
  updated_at: number;
}

export function getNotificationSettingsRow(
  db: IntelligenceDatabase, userId: string,
): NotificationSettingsRow | null {
  return db.get<NotificationSettingsRow>(
    "SELECT * FROM user_notification_settings WHERE user_id = ?",
    userId,
  ) ?? null;
}

export function upsertNotificationSettingsRow(
  db: IntelligenceDatabase, row: NotificationSettingsRow,
): void {
  db.run(
    `INSERT INTO user_notification_settings (
       user_id, feishu_enabled, feishu_webhook_url, feishu_secret,
       wecom_enabled, wecom_webhook_url, email_enabled, email_address,
       realtime_enabled, quiet_hours_enabled, quiet_start, quiet_end,
       morning_digest_enabled, morning_digest_time, evening_digest_enabled, evening_digest_time,
       weekend_mute, timezone, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       feishu_enabled = excluded.feishu_enabled,
       feishu_webhook_url = excluded.feishu_webhook_url,
       feishu_secret = excluded.feishu_secret,
       wecom_enabled = excluded.wecom_enabled,
       wecom_webhook_url = excluded.wecom_webhook_url,
       email_enabled = excluded.email_enabled,
       email_address = excluded.email_address,
       realtime_enabled = excluded.realtime_enabled,
       quiet_hours_enabled = excluded.quiet_hours_enabled,
       quiet_start = excluded.quiet_start,
       quiet_end = excluded.quiet_end,
       morning_digest_enabled = excluded.morning_digest_enabled,
       morning_digest_time = excluded.morning_digest_time,
       evening_digest_enabled = excluded.evening_digest_enabled,
       evening_digest_time = excluded.evening_digest_time,
       weekend_mute = excluded.weekend_mute,
       timezone = excluded.timezone,
       updated_at = excluded.updated_at`,
    row.user_id, row.feishu_enabled, row.feishu_webhook_url, row.feishu_secret,
    row.wecom_enabled, row.wecom_webhook_url, row.email_enabled, row.email_address,
    row.realtime_enabled, row.quiet_hours_enabled, row.quiet_start, row.quiet_end,
    row.morning_digest_enabled, row.morning_digest_time, row.evening_digest_enabled, row.evening_digest_time,
    row.weekend_mute, row.timezone, row.updated_at,
  );
}

export function listDigestCandidateUsers(db: IntelligenceDatabase): NotificationSettingsRow[] {
  return db.all<NotificationSettingsRow>(
    `SELECT * FROM user_notification_settings
     WHERE (feishu_enabled = 1 OR wecom_enabled = 1 OR email_enabled = 1)
       AND (morning_digest_enabled = 1 OR evening_digest_enabled = 1)`,
  );
}

export interface NotificationDeliveryRow {
  id: string;
  user_id: string;
  channel: string;
  kind: string;
  idempotency_key: string;
  event_group_key: string | null;
  item_id: string | null;
  window_key: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  lease_until: number | null;
  leased_by: string | null;
  payload_json: string;
  title: string;
  http_status: number | null;
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
  updated_at: number;
}

export interface InsertDeliveryInput {
  id?: string;
  user_id: string;
  channel: string;
  kind: string;
  idempotency_key: string;
  event_group_key?: string | null;
  item_id?: string | null;
  window_key?: string | null;
  status: string;
  max_attempts: number;
  next_attempt_at: number;
  payload_json: string;
  title: string;
  last_error?: string | null;
  now: number;
}

export function insertNotificationDelivery(
  db: IntelligenceDatabase, input: InsertDeliveryInput,
): { id: string; inserted: boolean } {
  const id = input.id ?? `ndl_${randomUUID()}`;
  const result = db.prepare(
    `INSERT OR IGNORE INTO notification_deliveries (
       id, user_id, channel, kind, idempotency_key, event_group_key, item_id, window_key,
       status, attempts, max_attempts, next_attempt_at, payload_json, title, last_error,
       created_at, sent_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    id, input.user_id, input.channel, input.kind, input.idempotency_key,
    input.event_group_key ?? null, input.item_id ?? null, input.window_key ?? null,
    input.status, input.max_attempts, input.next_attempt_at,
    input.payload_json, input.title, input.last_error ?? null,
    input.now, input.now,
  );
  return { id, inserted: Number(result.changes) > 0 };
}

export function claimNotificationDelivery(
  db: IntelligenceDatabase, now: number, leaseMs: number, workerId: string,
): NotificationDeliveryRow | null {
  return db.transaction(() => {
    const row = db.get<NotificationDeliveryRow>(
      `SELECT * FROM notification_deliveries
       WHERE (status = 'pending' AND next_attempt_at <= ?)
          OR (status = 'sending' AND lease_until IS NOT NULL AND lease_until < ?)
       ORDER BY next_attempt_at ASC, created_at ASC
       LIMIT 1`,
      now, now,
    );
    if (!row) return null;
    db.run(
      "UPDATE notification_deliveries SET status = 'sending', lease_until = ?, leased_by = ?, updated_at = ? WHERE id = ?",
      now + leaseMs, workerId, now, row.id,
    );
    return { ...row, status: "sending", lease_until: now + leaseMs, leased_by: workerId, updated_at: now };
  });
}

export function getNotificationDeliveryById(
  db: IntelligenceDatabase, id: string,
): NotificationDeliveryRow | null {
  return db.get<NotificationDeliveryRow>("SELECT * FROM notification_deliveries WHERE id = ?", id) ?? null;
}

export function markDeliverySent(
  db: IntelligenceDatabase, id: string, attempts: number, httpStatus: number | null, now: number,
): void {
  db.run(
    `UPDATE notification_deliveries
     SET status = 'sent', attempts = ?, http_status = ?, last_error = NULL,
         lease_until = NULL, leased_by = NULL, sent_at = ?, updated_at = ?
     WHERE id = ?`,
    attempts, httpStatus, now, now, id,
  );
}

export function markDeliverySkipped(
  db: IntelligenceDatabase, id: string, reason: string, now: number,
): void {
  db.run(
    `UPDATE notification_deliveries
     SET status = 'skipped', last_error = ?, lease_until = NULL, leased_by = NULL, updated_at = ?
     WHERE id = ?`,
    reason, now, id,
  );
}

export function markDeliveryFailed(
  db: IntelligenceDatabase, id: string, attempts: number, error: string, httpStatus: number | null, now: number,
): void {
  db.run(
    `UPDATE notification_deliveries
     SET status = 'failed', attempts = ?, http_status = ?, last_error = ?,
         lease_until = NULL, leased_by = NULL, updated_at = ?
     WHERE id = ?`,
    attempts, httpStatus, error, now, id,
  );
}

export function retryDeliveryWithBackoff(
  db: IntelligenceDatabase, id: string, attempts: number, nextAttemptAt: number,
  error: string, httpStatus: number | null, now: number,
): void {
  db.run(
    `UPDATE notification_deliveries
     SET status = 'pending', attempts = ?, next_attempt_at = ?, http_status = ?, last_error = ?,
         lease_until = NULL, leased_by = NULL, updated_at = ?
     WHERE id = ?`,
    attempts, nextAttemptAt, httpStatus, error, now, id,
  );
}

export function listRecentDeliveries(
  db: IntelligenceDatabase, userId: string, limit: number,
): NotificationDeliveryRow[] {
  return db.all<NotificationDeliveryRow>(
    `SELECT * FROM notification_deliveries
     WHERE user_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    userId, limit,
  );
}

export function listQuietDeferredItemIds(
  db: IntelligenceDatabase, userId: string, sinceMs: number,
): string[] {
  return db.all<{ item_id: string }>(
    `SELECT DISTINCT item_id FROM notification_deliveries
     WHERE user_id = ? AND kind = 'realtime' AND status = 'skipped'
       AND last_error LIKE '勿扰时段（%'
       AND item_id IS NOT NULL AND created_at >= ?`,
    userId, sinceMs,
  ).map((r) => r.item_id);
}

export interface DigestCursorRow {
  user_id: string;
  slot: string;
  local_date: string;
  outcome: string;
  window_end_ms: number;
  updated_at: number;
}

export function getDigestCursor(
  db: IntelligenceDatabase, userId: string, slot: string, localDate: string,
): DigestCursorRow | null {
  return db.get<DigestCursorRow>(
    "SELECT * FROM digest_cursors WHERE user_id = ? AND slot = ? AND local_date = ?",
    userId, slot, localDate,
  ) ?? null;
}

export function getLastEnqueuedDigestCursor(
  db: IntelligenceDatabase, userId: string,
): DigestCursorRow | null {
  return db.get<DigestCursorRow>(
    `SELECT * FROM digest_cursors
     WHERE user_id = ? AND outcome = 'enqueued'
     ORDER BY window_end_ms DESC
     LIMIT 1`,
    userId,
  ) ?? null;
}

export function upsertDigestCursor(db: IntelligenceDatabase, row: DigestCursorRow): void {
  db.run(
    `INSERT INTO digest_cursors (user_id, slot, local_date, outcome, window_end_ms, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, slot, local_date) DO UPDATE SET
       outcome = excluded.outcome,
       window_end_ms = excluded.window_end_ms,
       updated_at = excluded.updated_at`,
    row.user_id, row.slot, row.local_date, row.outcome, row.window_end_ms, row.updated_at,
  );
}

export function pruneOldNotificationData(db: IntelligenceDatabase, cutoffMs: number): void {
  db.run("DELETE FROM notification_deliveries WHERE created_at < ?", cutoffMs);
  db.run("DELETE FROM digest_cursors WHERE updated_at < ?", cutoffMs);
}

// ─── #69 确定性同步游标、单条关系监控开关与间接预警频控 ───

export interface SyncCursorRow {
  indirect_seq: number | null;
  scope_key: string;
  endpoint: string;
  cursor: string | null;
  corpus_version: number | null;
  last_ingested_at: string | null;
  last_sync_at: number;
  updated_at: number;
}

export function getSyncCursor(db: IntelligenceDatabase, scopeKey: string): SyncCursorRow | null {
  return db.get<SyncCursorRow>("SELECT * FROM sync_cursors WHERE scope_key = ?", scopeKey) ?? null;
}

export function upsertSyncCursor(
  db: IntelligenceDatabase,
  row: {
    scope_key: string;
    endpoint: string;
    cursor: string | null;
    corpus_version?: number | null;
    last_ingested_at?: string | null;
  },
  now = Date.now(),
): void {
  db.run(
    `INSERT INTO sync_cursors (scope_key, endpoint, cursor, corpus_version, last_ingested_at, last_sync_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET
       endpoint = excluded.endpoint,
       cursor = COALESCE(excluded.cursor, sync_cursors.cursor),
       corpus_version = COALESCE(excluded.corpus_version, sync_cursors.corpus_version),
       last_ingested_at = COALESCE(excluded.last_ingested_at, sync_cursors.last_ingested_at),
       last_sync_at = excluded.last_sync_at,
       updated_at = excluded.updated_at`,
    row.scope_key, row.endpoint, row.cursor, row.corpus_version ?? null, row.last_ingested_at ?? null, now, now,
  );
}

export function deleteSyncCursor(db: IntelligenceDatabase, scopeKey: string): void {
  db.run("DELETE FROM sync_cursors WHERE scope_key = ?", scopeKey);
}

/** 返回某用户对某目标公司显式关闭/开启的关系覆盖表（relation_id -> enabled） */
export function listUserRelationWatchOverrides(
  db: IntelligenceDatabase, userId: string, targetEntityId: string,
): Map<string, boolean> {
  const rows = db.all<{ relation_id: string; enabled: number }>(
    "SELECT relation_id, enabled FROM user_relation_watches WHERE user_id = ? AND target_entity_id = ?",
    userId, targetEntityId,
  );
  return new Map(rows.map((r) => [r.relation_id, r.enabled === 1] as const));
}

export function setUserRelationWatch(
  db: IntelligenceDatabase,
  userId: string,
  targetEntityId: string,
  relationId: string,
  enabled: boolean,
  now = Date.now(),
): void {
  db.run(
    `INSERT INTO user_relation_watches (user_id, target_entity_id, relation_id, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, target_entity_id, relation_id) DO UPDATE SET
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
    userId, targetEntityId, relationId, enabled ? 1 : 0, now,
  );
}

/** 判断某条关系是否至少被一位开启间接提醒的活跃关注者监控（无覆盖记录默认开启） */
export function isRelationWatchedByAnyActiveUser(
  db: IntelligenceDatabase,
  targetEntityId: string,
  relationId: string,
  activeIndirectUserIds: readonly string[],
): boolean {
  if (activeIndirectUserIds.length === 0) return false;
  const disabled = new Set(
    db.all<{ user_id: string }>(
      `SELECT user_id FROM user_relation_watches
       WHERE target_entity_id = ? AND relation_id = ? AND enabled = 0`,
      targetEntityId, relationId,
    ).map((r) => r.user_id),
  );
  return activeIndirectUserIds.some((uid) => !disabled.has(uid));
}

/** 统计 24h 内某用户针对同一目标公司×同一关联方已入队/发送的实时间接关联预警条目数（按 event_group_key 去重） */
export function countRecentIndirectRealtimePushes(
  db: IntelligenceDatabase,
  userId: string,
  targetEntityId: string,
  actorEntityId: string,
  sinceMs: number,
): number {
  const rows = db.all<{ event_group_key: string | null; item_id: string | null; payload_json: string }>(
    `SELECT DISTINCT event_group_key, item_id, payload_json
     FROM notification_deliveries
     WHERE user_id = ?
       AND kind = 'realtime'
       AND status IN ('pending', 'sending', 'sent')
       AND created_at >= ?`,
    userId, sinceMs,
  );
  const seenGroups = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload_json) as {
        kind?: string;
        entry?: { kind?: string; target_entity_id?: string; alert_meta?: { actor_entity_id?: string } | null };
      };
      const entry = parsed?.entry;
      if (!entry || entry.kind !== "indirect") continue;
      if (entry.target_entity_id !== targetEntityId) continue;
      if (entry.alert_meta?.actor_entity_id !== actorEntityId) continue;
      seenGroups.add(row.event_group_key ?? row.item_id ?? String(seenGroups.size));
    } catch {
      // ignore malformed payload
    }
  }
  return seenGroups.size;
}
