// KG 载荷解析 — 只读取原始字段，不推断缺失信息
// 设计要点：
//   1. 区分有效空数组、错误载荷、缺字段和未知格式
//   2. 保留全部参与方（Agent 归档只保留一个主实体，关系判断不能复用旧报告）
//   3. 无 KU ID 的记录隔离计数，不生成情报
//   4. 来源名称、文档 ID、原文证据句、时间精度与置信度按上游原样保留，缺失即为空，不补写

import type { ToolResult } from "../../agent/state.js";
import { isEntityRole } from "./entity-role.js";
import type { SyncEventItem } from "./sync-client.js";

/** 每条事件最多保留的原文证据句数量 */
const MAX_EVIDENCE_TEXTS = 6;

export interface NormalizedParticipant {
  mention: string;
  entity_id?: string;
  entity_type?: string;
  role?: string;
}

export interface NormalizedUnit {
  ku_id: string;
  event_type: string;
  summary: string;
  description: string;
  event_time: string | null;
  published_at: string | null;
  cluster_id: string | null;
  source_name: string | null;
  source_url: string | null;
  /** 上游文档 ID，用于回溯原始记录；可能为空 */
  source_doc_id: string | null;
  /** 原文证据句，按上游顺序保留 */
  evidence_texts: string[];
  /** 事件时间精度（exact / contextual 等），由上游给出 */
  time_resolution: string | null;
  /** 时间粒度（day / hour 等） */
  time_grain: string | null;
  /** 上游抽取置信度 0–1 */
  confidence: number | null;
  participants: NormalizedParticipant[];
  /**
   * 参与方权威快照时间（epoch ms）：上游 entities 为完整闭集角色列表时才有；
   * 有值时 persistUnits 以整份列表替换该 KU 的 event_entities，缺省 / null 走旧增量兼容
   */
  participant_snapshot_at?: number | null;
  /** Sync API 游标推进与状态判断用（旧 MCP 链路可缺省） */
  ingested_at?: string | null;
  status?: string | null;
  entity_ids?: string[];
  raw: Record<string, unknown>;
}

export interface NormalizeResult {
  ok: boolean;
  units: NormalizedUnit[];
  empty: boolean;
  invalid: number;
  error?: string;
}

export interface NormalizedEntityProfile {
  secid?: string;
  kg_entity_id: string | null;
  name: string;
  entity_type: string | null;
  aliases: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asUrl(value: unknown): string | null {
  const text = asString(value);
  if (!text) return null;
  return /^https?:\/\//i.test(text) ? text : null;
}

interface ParsedTime {
  event_time: string | null;
  published_at: string | null;
  resolution: string | null;
  grain: string | null;
}

function parseTime(time: unknown): ParsedTime {
  if (typeof time === "string") return { event_time: time, published_at: null, resolution: null, grain: null };
  if (!isRecord(time)) return { event_time: null, published_at: null, resolution: null, grain: null };
  return {
    event_time: asString(time.event_time) ?? asString(time.timestamp) ?? asString(time.date),
    published_at: asString(time.published_at) ?? asString(time.publish_time),
    resolution: asString(time.event_time_resolution) ?? asString(time.resolution),
    grain: asString(time.time_grain) ?? asString(time.grain),
  };
}

function parseParticipants(entities: unknown, options: { canonicalRoles?: boolean } = {}): NormalizedParticipant[] {
  if (!Array.isArray(entities)) return [];
  const result: NormalizedParticipant[] = [];
  for (const entry of entities) {
    if (typeof entry === "string") {
      if (entry.trim()) result.push({ mention: entry.trim() });
      continue;
    }
    if (!isRecord(entry)) continue;
    const mention =
      asString(entry.mention) ??
      asString(entry.name) ??
      asString(entry.entity_name) ??
      asString(entry.canonical_name);
    if (!mention) continue;
    result.push({
      mention,
      entity_id: asString(entry.entity_id) ?? asString(entry.id) ?? undefined,
      entity_type: asString(entry.entity_type) ?? asString(entry.type) ?? undefined,
      role: normalizeParticipantRole(entry.role, options.canonicalRoles === true),
    });
  }
  return result;
}

/**
 * 参与方角色：旧 MCP 链路原样透传；Sync 链路对闭集成员保留精确值，null / 空值按 unknown，
 * 非闭集的旧值不强行归一（陌生值视作实质角色，由快照校验决定是否走旧增量兼容）
 */
function normalizeParticipantRole(value: unknown, canonicalRoles: boolean): string | undefined {
  if (canonicalRoles && (value === null || value === undefined)) return "unknown";
  if (canonicalRoles && typeof value === "string" && !value.trim()) return "unknown";
  return asString(value) ?? undefined;
}

/**
 * 参与方权威快照时间：entities 必须是数组——显式空数组视为"该事件无参与方"的权威清空（上游列表字段允许空数组，
 * 事件仓储回传完整 unit.entities）；非空时每项都通过标准对象 / mention 检查且 role 为闭集成员或显式 null，
 * 取可解析的 updated_at，否则 ingested_at；必须得到有限毫秒数。字段缺失、非数组、字符串列表、缺 role、非闭集或不完整响应返回 null
 */
function parseParticipantSnapshotAt(item: SyncEventItem): number | null {
  const entities = item.entities;
  if (!Array.isArray(entities)) return null;
  for (const entry of entities) {
    if (!isRecord(entry)) return null;
    if (!asString(entry.mention)) return null;
    // role 是契约必填键（EntityRole | null）：缺失（undefined）视为不完整响应，不算权威快照
    const role = entry.role;
    if (role !== null && !(typeof role === "string" && isEntityRole(role))) return null;
  }
  const updated = asString(item.updated_at);
  const ingested = asString(item.ingested_at);
  const updatedMs = updated ? Date.parse(updated) : Number.NaN;
  const ms = Number.isFinite(updatedMs) ? updatedMs : (ingested ? Date.parse(ingested) : Number.NaN);
  return Number.isFinite(ms) ? ms : null;
}

interface ParsedSource {
  source_name: string | null;
  source_url: string | null;
  source_doc_id: string | null;
}

function parseSource(unit: Record<string, unknown>): ParsedSource {
  let sourceName = asString(unit.source_name) ?? asString(unit.source);
  let sourceUrl = asUrl(unit.source_url) ?? asUrl(unit.url) ?? asUrl(unit.link);
  let docId = asString(unit.doc_id) ?? asString(unit.source_doc_id);
  if (isRecord(unit.source)) {
    // 线上 KG 实测：source 为对象 { doc_id, source_name, url }
    sourceName = sourceName
      ?? asString(unit.source.source_name)
      ?? asString(unit.source.name)
      ?? asString(unit.source.title);
    sourceUrl = sourceUrl ?? asUrl(unit.source.url) ?? asUrl(unit.source.link);
    docId = docId ?? asString(unit.source.doc_id) ?? asString(unit.source.id);
  }
  if (isRecord(unit.metadata)) {
    sourceName = sourceName ?? asString(unit.metadata.source_name) ?? asString(unit.metadata.source);
    sourceUrl = sourceUrl ?? asUrl(unit.metadata.source_url) ?? asUrl(unit.metadata.url);
  }
  return { source_name: sourceName, source_url: sourceUrl, source_doc_id: docId };
}

/** 原文证据句：接受字符串数组或 { text } 对象数组，去重并截断 */
function parseEvidenceTexts(entry: Record<string, unknown>): string[] {
  const raw = entry.evidence ?? entry.evidence_texts ?? entry.evidence_snippets;
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const piece of raw) {
    const text = typeof piece === "string"
      ? piece.trim()
      : isRecord(piece)
        ? asString(piece.text) ?? asString(piece.quote) ?? asString(piece.snippet)
        : null;
    if (text && !result.includes(text)) result.push(text);
    if (result.length >= MAX_EVIDENCE_TEXTS) break;
  }
  return result;
}

function parseConfidence(entry: Record<string, unknown>): number | null {
  const value = entry.confidence;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
}

/** 从 tool result 中提取 knowledge_units；返回统一结果，不抛异常 */
export function normalizeKgPayload(result: ToolResult): NormalizeResult {
  if (!result.success) {
    return { ok: false, units: [], empty: false, invalid: 0, error: result.error ?? "KG 调用失败" };
  }

  let data: unknown = result.data;
  if (isRecord(data) && isRecord(data.data)) {
    data = data.data;
  }

  let rawUnits: unknown;
  if (Array.isArray(data)) {
    rawUnits = data;
  } else if (isRecord(data)) {
    if (Array.isArray(data.knowledge_units)) rawUnits = data.knowledge_units;
    else if (Array.isArray(data.units)) rawUnits = data.units;
    else if (Array.isArray(data.events)) rawUnits = data.events;
    else if (typeof data.result === "string") {
      try {
        const parsed = JSON.parse(data.result) as unknown;
        rawUnits = Array.isArray(parsed)
          ? parsed
          : isRecord(parsed) && Array.isArray(parsed.knowledge_units)
            ? parsed.knowledge_units
            : undefined;
      } catch {
        rawUnits = undefined;
      }
    }
  } else if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data) as unknown;
      rawUnits = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.knowledge_units)
          ? parsed.knowledge_units
          : undefined;
    } catch {
      rawUnits = undefined;
    }
  }

  if (rawUnits === undefined) {
    return { ok: false, units: [], empty: false, invalid: 0, error: "KG 响应缺少 knowledge_units，无法确认覆盖范围" };
  }
  if (!Array.isArray(rawUnits)) {
    return { ok: false, units: [], empty: false, invalid: 0, error: "KG 响应格式无法识别" };
  }
  if (rawUnits.length === 0) {
    return { ok: true, units: [], empty: true, invalid: 0 };
  }

  const units: NormalizedUnit[] = [];
  let invalid = 0;
  for (const entry of rawUnits) {
    if (!isRecord(entry)) {
      invalid += 1;
      continue;
    }
    const kuId = asString(entry.ku_id) ?? asString(entry.id);
    if (!kuId) {
      invalid += 1;
      continue;
    }
    const time = parseTime(entry.time);
    const hasStructuredTime = !!(time.event_time || time.published_at);
    const event_time = hasStructuredTime ? time.event_time : asString(entry.event_time) ?? asString(entry.timestamp);
    const published_at = hasStructuredTime ? time.published_at : asString(entry.published_at);
    const summary = asString(entry.summary) ?? asString(entry.description) ?? asString(entry.title) ?? "";
    const description = asString(entry.description) ?? summary;
    const source = parseSource(entry);
    units.push({
      ku_id: kuId,
      event_type: asString(entry.unit_type) ?? asString(entry.event_type) ?? "unknown",
      summary,
      description,
      event_time,
      published_at,
      cluster_id: asString(entry.cluster_id),
      source_name: source.source_name,
      source_url: source.source_url,
      source_doc_id: source.source_doc_id,
      evidence_texts: parseEvidenceTexts(entry),
      time_resolution: time.resolution,
      time_grain: time.grain,
      confidence: parseConfidence(entry),
      participants: parseParticipants(entry.entities),
      raw: entry,
    });
  }

  if (units.length === 0 && invalid > 0) {
    return { ok: false, units: [], empty: false, invalid, error: "KG 返回的记录均缺少 KU ID，已隔离" };
  }
  return { ok: true, units, empty: units.length === 0, invalid };
}

/** 将 Sync API 返回的单条事件归一化为 NormalizedUnit；缺少 ku_id 返回 null */
export function normalizeSyncEventItem(item: SyncEventItem): NormalizedUnit | null {
  if (!isRecord(item)) return null;
  const kuId = asString(item.ku_id);
  if (!kuId) return null;
  const time = parseTime(item.time);
  const hasStructuredTime = !!(time.event_time || time.published_at);
  const event_time = hasStructuredTime ? time.event_time : asString(item.event_time);
  const published_at = hasStructuredTime ? time.published_at : asString(item.published_at);
  const summary = asString(item.summary) ?? asString(item.description) ?? "";
  const description = asString(item.description) ?? summary;
  const source = parseSource(item);
  const entityIds = Array.isArray(item.entity_ids)
    ? item.entity_ids.filter((id): id is string => typeof id === "string" && !!id.trim()).map((id) => id.trim())
    : undefined;
  // Sync 链路的参与方角色按七值闭集处理；快照时间只有整份列表都合格才有值
  const participantSnapshotAt = parseParticipantSnapshotAt(item);

  return {
    ku_id: kuId,
    event_type: asString(item.unit_type) ?? asString(item.event_type) ?? "unknown",
    summary,
    description,
    event_time,
    published_at,
    cluster_id: asString(item.cluster_id),
    source_name: source.source_name,
    source_url: source.source_url,
    source_doc_id: source.source_doc_id,
    evidence_texts: parseEvidenceTexts(item),
    time_resolution: time.resolution,
    time_grain: time.grain,
    confidence: parseConfidence(item),
    participants: parseParticipants(item.entities, { canonicalRoles: true }),
    participant_snapshot_at: participantSnapshotAt,
    ingested_at: asString(item.ingested_at),
    status: asString(item.status),
    ...(entityIds ? { entity_ids: entityIds } : {}),
    raw: item,
  };
}

/** 提取实体画像，供搜索候选使用。名称缺失的记录丢弃 */
export function extractEntityProfiles(data: unknown): NormalizedEntityProfile[] {
  let source: unknown = data;
  if (isRecord(source) && isRecord(source.data)) source = source.data;
  let list: unknown;
  if (Array.isArray(source)) list = source;
  else if (isRecord(source)) list = source.entities ?? source.entity_profiles ?? source.entity_list;
  if (!Array.isArray(list)) return [];

  const profiles: NormalizedEntityProfile[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const name =
      asString(entry.canonical_name) ??
      asString(entry.name) ??
      asString(entry.entity_name) ??
      asString(entry.mention);
    if (!name) continue;
    const kgId = asString(entry.entity_id) ?? asString(entry.id) ?? null;
    const key = kgId ?? name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const aliases = Array.isArray(entry.aliases)
      ? entry.aliases.filter((a): a is string => typeof a === "string" && !!a.trim()).map((a) => a.trim())
      : [];
    profiles.push({
      ...(typeof entry.secid === "string" ? { secid: entry.secid } : {}),
      kg_entity_id: kgId,
      name,
      entity_type: asString(entry.entity_type) ?? asString(entry.type),
      aliases,
    });
  }
  return profiles;
}