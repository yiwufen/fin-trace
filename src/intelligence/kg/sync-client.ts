// 确定性同步平面客户端 — /api/sync/v1/*（基于原生 fetch，零新增外部依赖）
// 复用 MCP knowledge_graph 凭据与地址自动推导；支持重试、错误分级与 404 路由缺失自动熔断降级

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
const MAX_RETRY_AFTER_MS = 10_000;

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) return Math.min(Math.round(sec * 1000), MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    return Math.min(Math.max(0, diff), MAX_RETRY_AFTER_MS);
  }
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const handle = setTimeout(resolve, ms);
    handle.unref();
  });
}

function extractErrorBody(body: unknown): { code: string | null; message: string | null } {
  if (!body || typeof body !== "object") return { code: null, message: null };
  const record = body as Record<string, unknown>;
  const detail = record.detail && typeof record.detail === "object"
    ? (record.detail as Record<string, unknown>)
    : record;
  const code = typeof detail.code === "string"
    ? detail.code
    : typeof record.code === "string"
      ? record.code
      : null;
  const message = typeof detail.message === "string"
    ? detail.message
    : typeof record.message === "string"
      ? record.message
      : typeof record.error === "string"
        ? record.error
        : typeof record.detail === "string"
          ? record.detail
          : null;
  return { code, message };
}

export class IntelligenceSyncClient implements SyncApiClientLike {
  private readonly enabled: boolean;
  private readonly baseUrl: string | null;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fallbackCooldownMs: number;
  private readonly callerId: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private fallbackUntil = 0;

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
    return now >= this.fallbackUntil;
  }

  /** 供单测检查冷却截止时间 */
  getFallbackUntil(): number {
    return this.fallbackUntil;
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

  private async requestJson<T>(path: string, qs: URLSearchParams): Promise<T> {
    if (!this.isConfigured() || !this.baseUrl) {
      throw new SyncClientError("Sync API 未配置或已禁用", {
        status: 0,
        code: "NOT_CONFIGURED",
        retryable: false,
        isRouteMissing: true,
      });
    }

    const query = qs.toString();
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Caller-Id": this.callerId,
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let lastError: SyncClientError | null = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const res = await this.fetchFn(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        const text = await res.text();
        let parsed: unknown = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
        }

        if (res.ok) {
          if (parsed === null || typeof parsed !== "object") {
            throw new SyncClientError("Sync API 响应不是有效 JSON 对象", {
              status: res.status,
              code: "INVALID_RESPONSE",
              retryable: false,
            });
          }
          // 半开探测成功，清除冷却标记
          if (this.fallbackUntil > 0) this.fallbackUntil = 0;
          return parsed as T;
        }

        const errInfo = extractErrorBody(parsed);
        const code = errInfo.code ?? `HTTP_${res.status}`;
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));

        // 404（非 ENTITY_NOT_FOUND） / 405 / 501：上游未部署 Phase 2 路由 → 全局冷却熔断
        if ((res.status === 404 && code !== "ENTITY_NOT_FOUND") || res.status === 405 || res.status === 501) {
          this.fallbackUntil = this.nowFn() + this.fallbackCooldownMs;
          throw new SyncClientError(errInfo.message ?? `Sync API 路由不可用 (${res.status})`, {
            status: res.status,
            code,
            retryable: false,
            isRouteMissing: true,
          });
        }

        // 404 ENTITY_NOT_FOUND：单实体不存在，不熔断全局
        if (res.status === 404 && code === "ENTITY_NOT_FOUND") {
          throw new SyncClientError(errInfo.message ?? "上游实体不存在", {
            status: 404,
            code: "ENTITY_NOT_FOUND",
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

        // 429 / 503 / 502 / 504 可重试瞬态错误
        const retryable = res.status === 429 || res.status === 503 || res.status === 502 || res.status === 504;
        const err = new SyncClientError(errInfo.message ?? `Sync API 请求失败 (HTTP ${res.status})`, {
          status: res.status,
          code,
          retryable,
          retryAfterMs,
        });
        if (!retryable || attempt >= MAX_RETRIES) throw err;

        lastError = err;
        const delayMs = retryAfterMs ?? DEFAULT_RETRY_DELAYS_MS[attempt] ?? 3_000;
        await this.sleepFn(delayMs);
      } catch (err) {
        if (err instanceof SyncClientError) {
          throw err;
        }
        // 网络错误 / AbortSignal 超时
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
}
