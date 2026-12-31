// 情报模块 API — 同源携带 fin-trace-user cookie；错误带 HTTP 状态码供页面区分 404/409/503
import type {
  BatchAddResponse, BatchResolveResponse,
  DeliveryLogItem, DigestResult, DismissReason, EntityDetail, EntityEventsQuery, EntityEventsResponse,
  EntitySearchResponse, EvidenceResponse, FeedItem, FeedQuery, FeedResponse, FeedbackLabel, FeedbackPublicState,
  FeedbackRetryScope, FeedbackSubmitResponse, IntelligenceStatus,
  NotificationChannel, NotificationSettingsPatch, NotificationSettingsResponse, NotificationSettingsView,
  RelationsResponse, SavedResponse, SyncStatus, TestNotificationResponse, UnreadCountResponse,
  WatchlistEntry, WatchlistResponse, WatchSettings,
} from "./types";

export class IntelligenceApiError extends Error {
  readonly status: number;
  readonly code?: string;
  /** 服务端给出的最早可重试时间（epoch ms）；仅 429 / 503 等可重试错误携带 */
  readonly retryAt?: number | null;
  /** retry_at 的作用范围；记录级（label）只约束出错的那一个标签，user / service 跨标签生效 */
  readonly scope?: FeedbackRetryScope;
  /** 服务端回显的反馈公开投影（反馈接口的错误响应） */
  readonly feedback?: FeedbackPublicState;
  constructor(
    message: string, status: number, code?: string,
    extra?: { retry_at?: number | null; scope?: FeedbackRetryScope; feedback?: FeedbackPublicState },
  ) {
    super(message);
    this.name = "IntelligenceApiError";
    this.status = status;
    this.code = code;
    this.retryAt = extra?.retry_at ?? null;
    this.scope = extra?.scope;
    this.feedback = extra?.feedback;
  }
}

function encode(value: string): string {
  return encodeURIComponent(value);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/account${path}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string; code?: string; retry_at?: number | null; scope?: FeedbackRetryScope; feedback?: FeedbackPublicState;
    };
    throw new IntelligenceApiError(
      body.error ?? `请求失败（HTTP ${res.status}）`, res.status, body.code,
      { retry_at: body.retry_at ?? null, scope: body.scope, feedback: body.feedback },
    );
  }
  return res.json() as Promise<T>;
}

function withQuery(path: string, params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `${path}?${text}` : path;
}

export const intelligenceApi = {
  quotes: (signal: AbortSignal) => request<{ items: import("./types").WatchQuote[] }>("/watchlist/quotes", { signal }),
  market: (id: string, range: string, signal: AbortSignal) =>
    request<import("./types").Market>(withQuery(`/entities/${encode(id)}/market`, { range }), { signal }),
  stocks: (id: string, q: string) =>
    request<{ candidates: import("./types").Stock[] }>(withQuery(`/entities/${encode(id)}/market`, { q })),
  bind: (id: string, secid: string | null, query: string) =>
    request(`/entities/${encode(id)}/market`, secid ? { method: "PUT", body: JSON.stringify({ secid, query }) } : { method: "DELETE" }),

  status: () => request<IntelligenceStatus>("/intelligence/status"),

  searchEntities: (q: string) => request<EntitySearchResponse>(withQuery("/entities/search", { q })),

  entity: (entityId: string) => request<EntityDetail>(`/entities/${encode(entityId)}`),

  entityStatus: (entityId: string) =>
    request<{ status: SyncStatus | null }>(`/entities/${encode(entityId)}/status`),

  entityEvents: (entityId: string, options: number | EntityEventsQuery = 20) => {
    const query: EntityEventsQuery = typeof options === "number" ? { limit: options } : options;
    return request<EntityEventsResponse>(withQuery(`/entities/${encode(entityId)}/events`, {
      limit: query.limit ?? 20,
      cursor: query.cursor,
      event_type: query.event_type,
      topic: query.topic,
    }));
  },

  entityRelations: (entityId: string) =>
    request<RelationsResponse>(`/entities/${encode(entityId)}/relations`),

  toggleEntityRelationWatch: (entityId: string, relationId: string, enabled: boolean) =>
    request<{ ok: boolean; relation_id: string; enabled: boolean }>(
      `/entities/${encode(entityId)}/relations/${encode(relationId)}`,
      { method: "PATCH", body: JSON.stringify({ enabled }) },
    ),

  requestSync: (entityId: string) =>
    request<{ ok: boolean }>(`/entities/${encode(entityId)}/sync`, { method: "POST" }),

  watchlist: () => request<WatchlistResponse>("/watchlist"),

  batchResolveWatchlist: (text: string) =>
    request<BatchResolveResponse>("/watchlist/batch-resolve", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  batchAddWatchlist: (items: Array<{ entity_id: string; query?: string }>) =>
    request<BatchAddResponse>("/watchlist/batch", {
      method: "POST",
      body: JSON.stringify({ items }),
    }),

  /** query：产生这个候选的搜索词，服务端据此记下用户熟悉的公司叫法；从档案页关注时可不传 */
  watch: (entityId: string, query?: string) =>
    request<{ ok: boolean; entry?: WatchlistEntry; created: boolean }>("/watchlist", {
      method: "POST",
      body: JSON.stringify({ entity_id: entityId, ...(query ? { query } : {}) }),
    }),

  patchWatch: (entityId: string, patch: Partial<WatchSettings>) =>
    request<{ ok: boolean }>(`/watchlist/${encode(entityId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  unwatch: (entityId: string) =>
    request<{ ok: boolean }>(`/watchlist/${encode(entityId)}`, { method: "DELETE" }),

  feed: (query: FeedQuery = {}) =>
    request<FeedResponse>(withQuery("/feed", {
      entity_id: query.entity_id,
      kind: query.kind,
      signal_level: query.signal_level,
      hide_low: query.hide_low === false ? 0 : undefined,
      topic: query.topic,
      unread: query.unread ? 1 : undefined,
      q: query.q?.trim() || undefined,
      cursor: query.cursor,
      limit: query.limit ?? 20,
    })),

  unreadCount: (includeLow = false) =>
    request<UnreadCountResponse>(withQuery("/feed/unread-count", { include_low: includeLow ? 1 : undefined })),

  item: (itemId: string) => request<{ item: FeedItem }>(`/feed/${encode(itemId)}`),

  evidence: (itemId: string) => request<EvidenceResponse>(`/feed/${encode(itemId)}/evidence`),

  markRead: (itemId: string) =>
    request<{ ok: boolean; read_at?: number; unread_count?: number }>(`/feed/${encode(itemId)}/read`, { method: "POST" }),

  markUnread: (itemId: string) =>
    request<{ ok: boolean; read_at: null; unread_count: number }>(`/feed/${encode(itemId)}/read`, { method: "DELETE" }),

  dismissItem: (itemId: string, reason?: DismissReason | null) =>
    request<{ ok: boolean; dismissed_at: number; dismiss_reason: DismissReason | null; unread_count: number }>(
      `/feed/${encode(itemId)}/dismiss`,
      {
        method: "POST",
        body: JSON.stringify(reason === undefined ? {} : { reason }),
      },
    ),

  undismissItem: (itemId: string) =>
    request<{ ok: boolean; dismissed_at: null; dismiss_reason: null; unread_count: number }>(
      `/feed/${encode(itemId)}/dismiss`,
      { method: "DELETE" },
    ),

  /** #72 对一条情报的 KU 提交三标签反馈；请求体严格为 {"label"}，服务端按 (user, ku, label) 幂等 */
  submitFeedback: (itemId: string, label: FeedbackLabel) =>
    request<FeedbackSubmitResponse>(`/feed/${encode(itemId)}/feedback`, {
      method: "POST",
      body: JSON.stringify({ label }),
    }),

  /** 把当前关注范围内的全部未读情报标为已读，返回处理的条数与剩余未读数 */
  markAllRead: (entityId?: string | null) =>
    request<{ ok: boolean; marked: number; count: number }>("/feed/read-all", {
      method: "POST",
      body: JSON.stringify(entityId ? { entity_id: entityId } : {}),
    }),

  setSaved: (itemId: string, saved: boolean) =>
    request<{ ok: boolean; saved: boolean }>(`/feed/${encode(itemId)}/save`, { method: saved ? "PUT" : "DELETE" }),

  saved: (cursor?: string | null, limit = 20) =>
    request<SavedResponse>(withQuery("/saved", { cursor, limit })),

  digest: (hours = 24) =>
    request<DigestResult>(withQuery("/digest", { hours })),

  notificationSettings: () =>
    request<NotificationSettingsResponse>("/notifications/settings"),

  saveNotificationSettings: (patch: NotificationSettingsPatch) =>
    request<{ ok: boolean; settings: NotificationSettingsView }>("/notifications/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  testNotification: (channel: NotificationChannel) =>
    request<TestNotificationResponse>("/notifications/test", {
      method: "POST",
      body: JSON.stringify({ channel }),
    }),

  notificationLogs: (limit = 10) =>
    request<{ items: DeliveryLogItem[] }>(withQuery("/notifications/logs", { limit })),
};

export function errorMessage(err: unknown, fallback = "操作失败，请稍后重试"): string {
  if (err instanceof IntelligenceApiError || err instanceof Error) return err.message || fallback;
  return fallback;
}
