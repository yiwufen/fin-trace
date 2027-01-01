// 确定性同步平面客户端 — /api/sync/v1/*（基于原生 fetch，零新增外部依赖）
// 复用 MCP knowledge_graph 凭据与地址自动推导；支持重试、错误分级与 404 路由缺失自动熔断降级
// Sprint 4A：新增实体搜索（GET /entities/search）与反馈回流（POST /feedback），
// 三组独立冷却（旧 Phase 2 GET 组 / GET search / POST feedback），新端点单次请求、不套用 GET 重试

import type { IntelligenceConfig } from "../config.js";
import { resolveSyncApiConnection } from "../config.js";
import type { RelationCategory } from "../types.js";

// ─── 上游 Sync API 契约类型 ───

export interface SyncEntityRef {
  entity_id: string;
  canonical_name: string;
  entity_type?: string | null;
  primary_identifier?: string | null;
  aliases?: string[];
}

export interface SyncEventEntity {
  mention: string;
  entity_id?: string | null;
  entity_type?: string | null;
  role?: string | null;
}

export interface SyncEventTime {
  event_time?: string | null;
  published_at?: string | null;
  event_time_resolution?: string | null;
  resolution?: string | null;
  time_grain?: string | null;
  grain?: string | null;
}

export interface SyncEventSource {
  doc_id?: string | null;
  source_name?: string | null;
  name?: string | null;
  url?: string | null;
}

export interface SyncEventEvidence {
  text?: string | null;
  quote?: string | null;
  snippet?: string | null;
}

export interface SyncEventItem {
  ku_id: string;
  unit_type?: string | null;
  event_type?: string | null;
  summary?: string | null;
  description?: string | null;
  status?: string | null;
  ingested_at?: string | null;
  updated_at?: string | null;
  cluster_id?: string | null;
  confidence?: number | null;
  time?: SyncEventTime | string | null;
  source?: SyncEventSource | null;
  evidence?: Array<SyncEventEvidence | string> | null;
  entities?: SyncEventEntity[] | null;
  entity_ids?: string[] | null;
  [key: string]: unknown;
}

export interface SyncEntityEventsParams {
  cursor?: string | null;
  limit?: number;
  since?: string | null;
  until?: string | null;
  event_types?: string[];
  include_superseded?: boolean;
}

export interface SyncEntityEventsResponse {
  entity?: SyncEntityRef | null;
  items: SyncEventItem[];
  count: number;
  has_more: boolean;
  next_cursor: string | null;
  sync_cursor: string | null;
  corpus_version?: number | null;
}

export interface SyncEventsFeedParams {
  cursor?: string | null;
  limit?: number;
  entity_ids?: string[];
  since?: string | null;
  until?: string | null;
  event_types?: string[];
  include_superseded?: boolean;
}

export interface SyncEventsFeedResponse {
  items: SyncEventItem[];
  count: number;
  has_more: boolean;
  next_cursor: string | null;
  sync_cursor: string | null;
  corpus_version?: number | null;
  unknown_entity_ids?: string[];
}

export interface SyncRelationItem {
  relation_type: RelationCategory | string;
  subtype?: string | null;
  direction?: "outgoing" | "incoming" | string;
  source_entity_id?: string | null;
  target_entity_id?: string | null;
  counterpart: SyncEntityRef;
  confidence?: number | null;
  evidence_count?: number | null;
  source_ku_ids?: string[] | null;
  first_seen?: string | null;
  last_seen?: string | null;
}

export interface SyncEntityRelationsParams {
  relation_types?: RelationCategory[];
  direction?: "outgoing" | "incoming" | "both";
  min_confidence?: number;
  limit?: number;
}

export interface SyncEntityRelationsResponse {
  entity?: SyncEntityRef | null;
  relations: SyncRelationItem[];
  count: number;
  has_more: boolean;
  corpus_version?: number | null;
}

export interface SyncApiClientLike {
  isConfigured(): boolean;
  isAvailable(now?: number): boolean;
  getEntityEvents(entityId: string, params?: SyncEntityEventsParams): Promise<SyncEntityEventsResponse>;
  getEventsFeed(params?: SyncEventsFeedParams): Promise<SyncEventsFeedResponse>;
  getEntityRelations(entityId: string, params?: SyncEntityRelationsParams): Promise<SyncEntityRelationsResponse>;
}

// ─── 实体搜索与反馈契约（对齐 contracts/kg-contract.json 1.3.0） ───

/** 上游 EntitySearchItem.match_reason 八值闭集（news schemas.py:25–34） */
export const SYNC_ENTITY_SEARCH_MATCH_REASONS = [
  "secid_exact", "identifier_exact", "short_name_exact", "canonical_exact",
  "cross_lingual_exact", "alias_exact", "prefix_match", "contains_match",
] as const;
export type SyncEntitySearchMatchReason = (typeof SYNC_ENTITY_SEARCH_MATCH_REASONS)[number];
/** 前六种为精确语义，prefix/contains 为近似 */
export const SYNC_ENTITY_SEARCH_EXACT_REASONS: ReadonlySet<string> = new Set(SYNC_ENTITY_SEARCH_MATCH_REASONS.slice(0, 6));

export const SYNC_ENTITY_SEARCH_TYPES = ["Company", "Organization", "Person", "Product", "Asset"] as const;
export type SyncEntitySearchType = (typeof SYNC_ENTITY_SEARCH_TYPES)[number];

export const SYNC_FEEDBACK_LABELS = ["useful", "noise", "wrong_attribution"] as const;
export type SyncFeedbackLabel = (typeof SYNC_FEEDBACK_LABELS)[number];

/** 请求上限（与契约 sync_api.limits 一致） */
export const SYNC_ENTITY_SEARCH_LIMITS = {
  queryMaxLen: 100,
  limitMin: 1,
  limitMax: 50,
  offsetMax: 500,
  /** 端到端上游预算（含读响应体） */
  timeoutMs: 800,
} as const;
export const SYNC_FEEDBACK_LIMITS = {
  timeoutMs: 4_000,
  kuIdMaxLen: 64,
  externalIdMaxLen: 128,
  entityIdMaxLen: 64,
} as const;

export interface SyncEntitySearchItem {
  entity_id: string;
  canonical_name: string;
  short_name: string | null;
  display_name: string;
  /** 上游显式 null 为 null；字段缺失或类型非法为 undefined（未知，不得当作"明确无代码"） */
  secid: string | null | undefined;
  symbol: string | null | undefined;
  market: number | null | undefined;
  entity_type: string | null;
  aliases: string[];
  identifiers: Record<string, string>;
  /** 上游原值；缺失或非布尔为 null（未知），不得归一成 false 而被当作"明确无映射" */
  is_listed: boolean | null;
  ku_count: number | null;
  match_reason: SyncEntitySearchMatchReason | null;
  score: number | null;
}

export interface SyncEntitySearchParams {
  q: string;
  entity_type?: SyncEntitySearchType;
  listed_only?: boolean;
  limit?: number;
  offset?: number;
}

export interface SyncEntitySearchResponse {
  query: string;
  items: SyncEntitySearchItem[];
  count: number;
  total: number | null;
  limit: number | null;
  offset: number | null;
  has_more: boolean;
  corpus_version: number | null;
}

/** 阶段 1 发出的反馈字段；external_id 在客户端请求类型中必填（上游幂等键） */
export interface SyncFeedbackSubmitPayload {
  ku_id: string;
  label: SyncFeedbackLabel;
  external_id: string;
  entity_id?: string;
  cluster_id?: string | null;
  expected_role?: string | null;
  expected_entity_id?: string | null;
  reason_code?: string | null;
  comment?: string | null;
  source_context: Record<string, unknown>;
  submitted_at?: string | null;
}

export interface SyncFeedbackSubmitResponse {
  feedback_id: string;
  ku_id: string;
  entity_id: string | null;
  cluster_id: string | null;
  label: SyncFeedbackLabel;
  status: string | null;
  deduplicated: boolean;
  created_at: string | null;
}

/** 窄接口：只要求实体搜索能力；缺失该能力的注入桩视作未配置 */
export interface SyncEntitySearchClientLike {
  isConfigured(): boolean;
  isEntitySearchAvailable(now?: number): boolean;
  searchEntities(params: SyncEntitySearchParams): Promise<SyncEntitySearchResponse>;
}

/** 窄接口：只要求反馈回流能力 */
export interface SyncFeedbackClientLike {
  isConfigured(): boolean;
  isFeedbackSubmitAvailable(now?: number): boolean;
  getFeedbackSubmitFallbackUntil(): number;
  submitFeedback(payload: SyncFeedbackSubmitPayload): Promise<SyncFeedbackSubmitResponse>;
}

/** 情报模块持有的客户端类型：旧 GET 接口必有，新能力可选 */
export type IntelligenceSyncClientLike = SyncApiClientLike & Partial<SyncEntitySearchClientLike & SyncFeedbackClientLike>;

// ─── 错误分级 ───

export interface SyncClientErrorOptions {
  status: number;
  code: string;
  retryable: boolean;
  retryAfterMs?: number | null;
  isRouteMissing?: boolean;
}

export class SyncClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly isRouteMissing: boolean;

  constructor(message: string, options: SyncClientErrorOptions) {
    super(message);
    this.name = "SyncClientError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.isRouteMissing = options.isRouteMissing ?? false;
  }
}

// ─── 客户端实现 ───

export interface SyncClientOptions {
  enabled: boolean;
  baseUrl: string | null;
  apiKey?: string;
  timeoutMs?: number;
  fallbackCooldownMs?: number;
  callerId?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 3_000];
/** 旧 GET 组重试退避上限（含 Retry-After 解析上限） */
const MAX_RETRY_AFTER_MS = 10_000;
/** 反馈路径的 Retry-After 上限：与服务级共享截止同用，独立于旧 GET 组 */
const FEEDBACK_RETRY_AFTER_MAX_MS = 3_600_000;

/** 冷却分组：旧 Phase 2 GET 组 / GET search / POST feedback 互不污染 */
type CooldownGroup = "legacy" | "search" | "feedback";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRetryAfterMs(header: string | null, nowMs: number, capMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) return Math.min(Math.round(sec * 1000), capMs);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - nowMs;
    return Math.min(Math.max(0, diff), capMs);
  }
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const handle = setTimeout(resolve, ms);
    handle.unref();
  });
}

/** 解析上游统一错误 envelope { detail, code, retryable }：detail 可为字符串或对象，也可带顶层 code / error 对象 */
function extractErrorBody(body: unknown): { code: string | null; message: string | null } {
  if (!isRecord(body)) return { code: null, message: null };
  const containers: Record<string, unknown>[] = [];
  if (isRecord(body.detail)) containers.push(body.detail);
  if (isRecord(body.error)) containers.push(body.error);
  containers.push(body);
  let code: string | null = null;
  for (const container of containers) {
    if (typeof container.code === "string" && container.code) {
      code = container.code;
      break;
    }
  }
  let message: string | null = null;
  for (const container of containers) {
    for (const key of ["message", "error", "detail"] as const) {
      const value = container[key];
      if (typeof value === "string" && value.trim()) {
        message = value;
        break;
      }
    }
    if (message) break;
  }
  return { code, message };
}

/** 上游明确给出的业务错误码（非 HTTP_ 兜底），如 KU_NOT_FOUND / ENTITY_NOT_FOUND */
function isBusinessCode(code: string | null): boolean {
  return !!code && !/^HTTP_\d+$/.test(code);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** 上市三元组字段：显式 null 保留为 null（上游明确"无"）；缺失或类型非法为 undefined（响应不完整 / 畸形，属未知） */
function optionalCodeString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalMarket(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function normalizeSearchItem(raw: Record<string, unknown>, id: string, name: string): SyncEntitySearchItem {
  const rawAliases = Array.isArray(raw.aliases) ? raw.aliases : [];
  const identifiers: Record<string, string> = {};
  if (isRecord(raw.identifiers)) {
    for (const [key, value] of Object.entries(raw.identifiers)) {
      if (typeof value === "string") identifiers[key] = value;
    }
  }
  const reason = typeof raw.match_reason === "string" && (SYNC_ENTITY_SEARCH_MATCH_REASONS as readonly string[]).includes(raw.match_reason)
    ? (raw.match_reason as SyncEntitySearchMatchReason)
    : null;
  return {
    entity_id: id,
    canonical_name: name,
    short_name: nonEmptyString(raw.short_name),
    display_name: typeof raw.display_name === "string" ? raw.display_name : "",
    // symbol 保留前导零，按字符串原样返回
    secid: optionalCodeString(raw.secid),
    symbol: optionalCodeString(raw.symbol),
    market: optionalMarket(raw.market),
    entity_type: nonEmptyString(raw.entity_type),
    aliases: rawAliases.filter((a): a is string => typeof a === "string" && !!a.trim()).map((a) => a.trim()),
    identifiers,
    // 不把缺失 / 非布尔的 is_listed 归一成 false：那会让不完整响应被写入层解释为"上游明确声明无映射"而清掉已有绑定
    is_listed: typeof raw.is_listed === "boolean" ? raw.is_listed : null,
    ku_count: typeof raw.ku_count === "number" && Number.isFinite(raw.ku_count) ? raw.ku_count : null,
    match_reason: reason,
    score: typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : null,
  };
}

/**
 * 搜索 200 校验：对象且 items 为数组；逐条校验有效 entity_id / canonical_name 并按 ID 去重保留首项。
 * 空 items 是有效结果；有 items 但全部无法识别主体，或 items 缺失，记 INVALID_RESPONSE。
 */
function normalizeSearchResponse(data: unknown, fallbackQuery: string): SyncEntitySearchResponse {
  if (!isRecord(data) || !Array.isArray(data.items)) {
    throw new SyncClientError("Sync API 搜索响应缺少 items 数组", { status: 200, code: "INVALID_RESPONSE", retryable: false });
  }
  const seen = new Set<string>();
  const items: SyncEntitySearchItem[] = [];
  for (const raw of data.items) {
    if (!isRecord(raw)) continue;
    const id = nonEmptyString(raw.entity_id);
    const name = nonEmptyString(raw.canonical_name);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    items.push(normalizeSearchItem(raw, id, name));
  }
  if (data.items.length > 0 && items.length === 0) {
    throw new SyncClientError("Sync API 搜索结果均无法识别主体", { status: 200, code: "INVALID_RESPONSE", retryable: false });
  }
  return {
    query: typeof data.query === "string" ? data.query : fallbackQuery,
    items,
    count: typeof data.count === "number" && Number.isFinite(data.count) ? data.count : items.length,
    total: typeof data.total === "number" && Number.isFinite(data.total) ? data.total : null,
    limit: typeof data.limit === "number" && Number.isFinite(data.limit) ? data.limit : null,
    offset: typeof data.offset === "number" && Number.isFinite(data.offset) ? data.offset : null,
    has_more: data.has_more === true,
    corpus_version: typeof data.corpus_version === "number" && Number.isFinite(data.corpus_version) ? data.corpus_version : null,
  };
}

interface OnceOptions {
  method: "GET" | "POST";
  qs?: URLSearchParams;
  body?: string;
  timeoutMs: number;
  group: CooldownGroup;
  /** 新端点：带明确业务 code 的 404 保留为业务错误，不触发路由缺失冷却 */
  strictBusiness404: boolean;
  retryAfterCapMs: number;
  /** 新端点拒绝重定向（上游固定路径不应跳转）；旧 GET 组沿用 fetch 默认行为 */
  redirect?: RequestRedirect;
}

export class IntelligenceSyncClient implements SyncApiClientLike, SyncEntitySearchClientLike, SyncFeedbackClientLike {
  private readonly enabled: boolean;
  private readonly baseUrl: string | null;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fallbackCooldownMs: number;
  private readonly callerId: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly cooldownUntil: Record<CooldownGroup, number> = { legacy: 0, search: 0, feedback: 0 };

  constructor(options: SyncClientOptions) {
    this.enabled = options.enabled;
    this.baseUrl = options.baseUrl ? options.baseUrl.replace(/\/+$/, "") : null;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fallbackCooldownMs = options.fallbackCooldownMs ?? 600_000;
    this.callerId = options.callerId ?? "fin-trace-intelligence";
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  static fromConfig(config: IntelligenceConfig, overrides?: Partial<SyncClientOptions>): IntelligenceSyncClient {
    const conn = resolveSyncApiConnection(config);
    return new IntelligenceSyncClient({
      enabled: conn.enabled,
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      timeoutMs: config.sync.sync_api_timeout_ms,
      fallbackCooldownMs: config.sync.sync_api_fallback_cooldown_ms,
      ...overrides,
    });
  }

  isConfigured(): boolean {
    return this.enabled && !!this.baseUrl;
  }

  isAvailable(now = this.nowFn()): boolean {
    if (!this.isConfigured()) return false;
    return now >= this.cooldownUntil.legacy;
  }

  /** 供单测检查冷却截止时间（旧 Phase 2 GET 组） */
  getFallbackUntil(): number {
    return this.cooldownUntil.legacy;
  }

  isEntitySearchAvailable(now = this.nowFn()): boolean {
    if (!this.isConfigured()) return false;
    return now >= this.cooldownUntil.search;
  }

  getEntitySearchFallbackUntil(): number {
    return this.cooldownUntil.search;
  }

  isFeedbackSubmitAvailable(now = this.nowFn()): boolean {
    if (!this.isConfigured()) return false;
    return now >= this.cooldownUntil.feedback;
  }

  /** 反馈冷却截止：供服务端给浏览器返回 retry_at */
  getFeedbackSubmitFallbackUntil(): number {
    return this.cooldownUntil.feedback;
  }

  async getEntityEvents(
    entityId: string,
    params: SyncEntityEventsParams = {},
  ): Promise<SyncEntityEventsResponse> {
    const qs = new URLSearchParams();
    if (params.cursor) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(Math.min(200, Math.max(1, Math.floor(params.limit)))));
    if (params.since) qs.set("since", params.since);
    if (params.until) qs.set("until", params.until);
    if (params.event_types && params.event_types.length > 0) qs.set("event_types", params.event_types.join(","));
    if (params.include_superseded !== undefined) qs.set("include_superseded", String(params.include_superseded));

    const path = `/entities/${encodeURIComponent(entityId)}/events`;
    const data = await this.requestJson<SyncEntityEventsResponse>(path, qs);
    return {
      entity: data.entity ?? null,
      items: Array.isArray(data.items) ? data.items : [],
      count: typeof data.count === "number" ? data.count : (Array.isArray(data.items) ? data.items.length : 0),
      has_more: data.has_more === true,
      next_cursor: typeof data.next_cursor === "string" && data.next_cursor ? data.next_cursor : null,
      sync_cursor: typeof data.sync_cursor === "string" && data.sync_cursor ? data.sync_cursor : null,
      corpus_version: typeof data.corpus_version === "number" ? data.corpus_version : null,
    };
  }

  async getEventsFeed(params: SyncEventsFeedParams = {}): Promise<SyncEventsFeedResponse> {
    const qs = new URLSearchParams();
    if (params.cursor) qs.set("cursor", params.cursor);
    if (params.limit !== undefined) qs.set("limit", String(Math.min(200, Math.max(1, Math.floor(params.limit)))));
    if (params.entity_ids && params.entity_ids.length > 0) {
      qs.set("entity_ids", params.entity_ids.slice(0, 100).join(","));
    }
    if (params.since) qs.set("since", params.since);
    if (params.until) qs.set("until", params.until);
    if (params.event_types && params.event_types.length > 0) qs.set("event_types", params.event_types.join(","));
    if (params.include_superseded !== undefined) qs.set("include_superseded", String(params.include_superseded));

    const data = await this.requestJson<SyncEventsFeedResponse>("/events/feed", qs);
    return {
      items: Array.isArray(data.items) ? data.items : [],
      count: typeof data.count === "number" ? data.count : (Array.isArray(data.items) ? data.items.length : 0),
      has_more: data.has_more === true,
      next_cursor: typeof data.next_cursor === "string" && data.next_cursor ? data.next_cursor : null,
      sync_cursor: typeof data.sync_cursor === "string" && data.sync_cursor ? data.sync_cursor : null,
      corpus_version: typeof data.corpus_version === "number" ? data.corpus_version : null,
      unknown_entity_ids: Array.isArray(data.unknown_entity_ids)
        ? data.unknown_entity_ids.filter((id): id is string => typeof id === "string" && !!id)
        : [],
    };
  }

  async getEntityRelations(
    entityId: string,
    params: SyncEntityRelationsParams = {},
  ): Promise<SyncEntityRelationsResponse> {
    const qs = new URLSearchParams();
    if (params.relation_types && params.relation_types.length > 0) {
      qs.set("relation_types", params.relation_types.join(","));
    }
    if (params.direction) qs.set("direction", params.direction);
    if (params.min_confidence !== undefined) qs.set("min_confidence", String(params.min_confidence));
    if (params.limit !== undefined) qs.set("limit", String(Math.min(500, Math.max(1, Math.floor(params.limit)))));

    const path = `/entities/${encodeURIComponent(entityId)}/relations`;
    const data = await this.requestJson<SyncEntityRelationsResponse>(path, qs);
    return {
      entity: data.entity ?? null,
      relations: Array.isArray(data.relations) ? data.relations : [],
      count: typeof data.count === "number" ? data.count : (Array.isArray(data.relations) ? data.relations.length : 0),
      has_more: data.has_more === true,
      corpus_version: typeof data.corpus_version === "number" ? data.corpus_version : null,
    };
  }

  /**
   * 轻量实体搜索：q 去首尾空白后 1–100 Unicode 码点，limit 1–50，offset 0–500；
   * 单次请求，端到端上游预算 min(sync timeout, 800ms) 含读响应体，不套用 1s/3s GET 重试
   */
  async searchEntities(params: SyncEntitySearchParams): Promise<SyncEntitySearchResponse> {
    const q = (params.q ?? "").trim();
    if (!q || [...q].length > SYNC_ENTITY_SEARCH_LIMITS.queryMaxLen) {
      throw new SyncClientError("搜索词须为 1–100 个字符", { status: 0, code: "INVALID_QUERY", retryable: false });
    }
    if (params.entity_type !== undefined && !(SYNC_ENTITY_SEARCH_TYPES as readonly string[]).includes(params.entity_type)) {
      throw new SyncClientError("不支持的实体类型", { status: 0, code: "INVALID_ENTITY_TYPE", retryable: false });
    }
    const limit = Math.min(SYNC_ENTITY_SEARCH_LIMITS.limitMax, Math.max(SYNC_ENTITY_SEARCH_LIMITS.limitMin, Math.floor(params.limit ?? 10)));
    const offset = Math.min(SYNC_ENTITY_SEARCH_LIMITS.offsetMax, Math.max(0, Math.floor(params.offset ?? 0)));
    const qs = new URLSearchParams();
    qs.set("q", q);
    if (params.entity_type !== undefined) qs.set("entity_type", params.entity_type);
    if (params.listed_only !== undefined) qs.set("listed_only", String(params.listed_only));
    qs.set("limit", String(limit));
    qs.set("offset", String(offset));

    const { data } = await this.requestOnce("/entities/search", {
      method: "GET",
      qs,
      timeoutMs: Math.min(this.timeoutMs, SYNC_ENTITY_SEARCH_LIMITS.timeoutMs),
      group: "search",
      strictBusiness404: true,
      retryAfterCapMs: MAX_RETRY_AFTER_MS,
      redirect: "error",
    });
    return normalizeSearchResponse(data, q);
  }

  /**
   * 反馈回流：JSON，期望 201（含 deduplicated:true 的幂等回放）；超时 min(sync timeout, 4000ms) 含读响应体，无自动重试。
   * 响应必须带有效 feedback_id、与请求严格一致的 ku_id 与 label，否则记 INVALID_RESPONSE，不假装成功
   */
  async submitFeedback(payload: SyncFeedbackSubmitPayload): Promise<SyncFeedbackSubmitResponse> {
    const kuId = typeof payload.ku_id === "string" ? payload.ku_id : "";
    if (!kuId || [...kuId].length > SYNC_FEEDBACK_LIMITS.kuIdMaxLen) {
      throw new SyncClientError("反馈缺少有效的 ku_id", { status: 0, code: "INVALID_FEEDBACK", retryable: false });
    }
    if (!(SYNC_FEEDBACK_LABELS as readonly string[]).includes(payload.label)) {
      throw new SyncClientError("反馈标签无效", { status: 0, code: "INVALID_FEEDBACK_LABEL", retryable: false });
    }
    const externalId = typeof payload.external_id === "string" ? payload.external_id : "";
    if (!externalId || [...externalId].length > SYNC_FEEDBACK_LIMITS.externalIdMaxLen) {
      throw new SyncClientError("反馈缺少有效的 external_id", { status: 0, code: "INVALID_FEEDBACK", retryable: false });
    }
    if (payload.entity_id !== undefined && (!payload.entity_id || [...payload.entity_id].length > SYNC_FEEDBACK_LIMITS.entityIdMaxLen)) {
      throw new SyncClientError("反馈 entity_id 无效", { status: 0, code: "INVALID_FEEDBACK", retryable: false });
    }

    const { status, data } = await this.requestOnce("/feedback", {
      method: "POST",
      body: JSON.stringify(payload),
      timeoutMs: Math.min(this.timeoutMs, SYNC_FEEDBACK_LIMITS.timeoutMs),
      group: "feedback",
      strictBusiness404: true,
      retryAfterCapMs: FEEDBACK_RETRY_AFTER_MAX_MS,
      redirect: "error",
    });
    const invalid = (): SyncClientError => new SyncClientError("Sync API 反馈响应无效", {
      status, code: "INVALID_RESPONSE", retryable: true,
    });
    if (status !== 201 || !isRecord(data)) throw invalid();
    const feedbackId = nonEmptyString(data.feedback_id);
    if (!feedbackId || data.ku_id !== payload.ku_id || data.label !== payload.label) throw invalid();
    return {
      feedback_id: feedbackId,
      ku_id: payload.ku_id,
      entity_id: nonEmptyString(data.entity_id),
      cluster_id: nonEmptyString(data.cluster_id),
      label: payload.label,
      status: nonEmptyString(data.status),
      deduplicated: data.deduplicated === true,
      created_at: nonEmptyString(data.created_at),
    };
  }

  /** 旧 Phase 2 GET 组：保留 1s/3s 重试与 Retry-After（≤10s）退避，最多 2 次 */
  private async requestJson<T>(path: string, qs: URLSearchParams): Promise<T> {
    if (!this.isConfigured() || !this.baseUrl) {
      throw new SyncClientError("Sync API 未配置或已禁用", {
        status: 0,
        code: "NOT_CONFIGURED",
        retryable: false,
        isRouteMissing: true,
      });
    }

    let lastError: SyncClientError | null = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const { data } = await this.requestOnce(path, {
          method: "GET",
          qs,
          timeoutMs: this.timeoutMs,
          group: "legacy",
          strictBusiness404: false,
          retryAfterCapMs: MAX_RETRY_AFTER_MS,
        });
        return data as T;
      } catch (err) {
        if (err instanceof SyncClientError) {
          if (!err.retryable || attempt >= MAX_RETRIES) throw err;
          lastError = err;
          const delayMs = err.retryAfterMs ?? DEFAULT_RETRY_DELAYS_MS[attempt] ?? 3_000;
          await this.sleepFn(delayMs);
          continue;
        }
        // 网络错误 / AbortSignal 超时等其他异常
        const message = err instanceof Error ? err.message : String(err);
        const netErr = new SyncClientError(`Sync API 网络异常: ${message}`, {
          status: 0,
          code: "NETWORK_ERROR",
          retryable: true,
        });
        if (attempt >= MAX_RETRIES) throw netErr;
        lastError = netErr;
        const delayMs = DEFAULT_RETRY_DELAYS_MS[attempt] ?? 3_000;
        await this.sleepFn(delayMs);
      }
    }

    throw lastError ?? new SyncClientError("Sync API 请求失败", {
      status: 0,
      code: "UNKNOWN_ERROR",
      retryable: false,
    });
  }

  /** 单次 HTTP 请求：组装 URL / Bearer / X-Caller-Id，解析响应并按分组判定路由缺失冷却与业务错误 */
  private async requestOnce(path: string, opts: OnceOptions): Promise<{ status: number; data: unknown }> {
    if (!this.isConfigured() || !this.baseUrl) {
      throw new SyncClientError("Sync API 未配置或已禁用", {
        status: 0,
        code: "NOT_CONFIGURED",
        retryable: false,
        isRouteMissing: true,
      });
    }

    const query = opts.qs ? opts.qs.toString() : "";
    // 地址只由已配置的 baseUrl 与固定端点路径拼接，Bearer 只会发往该上游
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Caller-Id": this.callerId,
    };
    if (opts.method === "POST") headers["Content-Type"] = "application/json";
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const startedAt = this.nowFn();
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(url, {
        method: opts.method,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        ...(opts.redirect ? { redirect: opts.redirect } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new SyncClientError(`Sync API 网络异常: ${message}`, {
        status: 0,
        code: "NETWORK_ERROR",
        retryable: true,
      });
    }

    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (res.ok) {
      if (!isRecord(parsed)) {
        throw new SyncClientError("Sync API 响应不是有效 JSON 对象", {
          status: res.status,
          code: "INVALID_RESPONSE",
          retryable: false,
        });
      }
      // 冷却到期后由本次探测成功解封；请求飞行期间同组其他请求新设的冷却窗口不得被清除
      this.clearCooldownIfStale(opts.group, startedAt);
      return { status: res.status, data: parsed };
    }

    const errInfo = extractErrorBody(parsed);
    const code = errInfo.code ?? `HTTP_${res.status}`;
    const headerRetryAfter = parseRetryAfterMs(res.headers.get("retry-after"), this.nowFn(), opts.retryAfterCapMs);
    // 缺 Retry-After 头时解析 news 的合法 retry_after 数字秒（429 envelope）
    const bodyRetryAfter = headerRetryAfter === null && isRecord(parsed) && typeof parsed.retry_after === "number"
      && Number.isFinite(parsed.retry_after) && parsed.retry_after >= 0
      ? Math.min(Math.round(parsed.retry_after * 1000), opts.retryAfterCapMs)
      : null;
    const retryAfterMs = headerRetryAfter ?? bodyRetryAfter;

    // 404（新端点：无业务错误码）/ 405 / 501：上游未部署对应路由 → 进入该分组冷却
    const routeMissing404 = res.status === 404 && (opts.strictBusiness404 ? !isBusinessCode(errInfo.code) : code !== "ENTITY_NOT_FOUND");
    if (routeMissing404 || res.status === 405 || res.status === 501) {
      this.cooldownUntil[opts.group] = this.nowFn() + this.fallbackCooldownMs;
      throw new SyncClientError(errInfo.message ?? `Sync API 路由不可用 (${res.status})`, {
        status: res.status,
        code,
        retryable: false,
        isRouteMissing: true,
      });
    }

    // 404 ENTITY_NOT_FOUND：单实体不存在，不熔断全局；新端点其他带明确业务 code 的 404 同样保留业务错误
    if (res.status === 404 && (code === "ENTITY_NOT_FOUND" || (opts.strictBusiness404 && isBusinessCode(errInfo.code)))) {
      throw new SyncClientError(errInfo.message ?? "上游对象不存在", {
        status: 404,
        code,
        retryable: false,
        isRouteMissing: false,
      });
    }

    // 400 INVALID_CURSOR：由同步层清游标自愈
    if (res.status === 400 && code === "INVALID_CURSOR") {
      throw new SyncClientError(errInfo.message ?? "同步游标无效", {
        status: 400,
        code: "INVALID_CURSOR",
        retryable: false,
      });
    }

    // 401 UNAUTHORIZED：凭据错误，不重试
    if (res.status === 401 || res.status === 403) {
      throw new SyncClientError("同步平面鉴权失败，请检查知识图谱 API Key 配置", {
        status: res.status,
        code: res.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        retryable: false,
      });
    }

    // 503 GRAPH_UNAVAILABLE：Neo4j 暂不可用，不浪费本地重试，交由调用方保留缓存与退避
    if (res.status === 503 && code === "GRAPH_UNAVAILABLE") {
      throw new SyncClientError(errInfo.message ?? "图数据库暂不可用", {
        status: 503,
        code: "GRAPH_UNAVAILABLE",
        retryable: false,
        retryAfterMs,
      });
    }

    // 429 / 503 / 502 / 504 可重试瞬态错误；其余 4xx 为业务错误
    const retryable = res.status === 429 || res.status === 503 || res.status === 502 || res.status === 504;
    throw new SyncClientError(errInfo.message ?? `Sync API 请求失败 (HTTP ${res.status})`, {
      status: res.status,
      code,
      retryable,
      retryAfterMs,
    });
  }

  private clearCooldownIfStale(group: CooldownGroup, startedAt: number): void {
    const until = this.cooldownUntil[group];
    if (until !== 0 && until <= startedAt) this.cooldownUntil[group] = 0;
  }
}
