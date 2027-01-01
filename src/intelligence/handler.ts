// 情报模块 HTTP 路由 — 挂载在 /api/account/*，只在 requireUser 之后调用
// 所有用户 ID 来自服务端认证结果，禁止从请求体读取

import type { IncomingMessage, ServerResponse } from "node:http";
import { createLogger } from "../logger.js";
import { getIntelligence, type IntelligenceModule } from "./index.js";
import {
  countEventsForEntity, getEntity, getEntityAliases, getRelation, getWatch,
  listRelationsForEntity, listUserRelationWatchOverrides, setUserRelationWatch,
} from "./db/repositories.js";
import { validSecid } from "./services/market.js";
import { addWatch, listWatchlist, patchWatchSettings, removeWatch } from "./services/watchlist.js";
import {
  BATCH_MAX_ITEMS, BATCH_MAX_TEXT_BYTES, commitBatchWatchlist, resolveBatchWatchlist,
  type BatchAddItemInput,
} from "./services/watchlist-batch.js";
import {
  dismiss, entitySyncStatus, getEntityEvents, getEvidence, getFeed, getItemDetail, getSaved,
  getUnreadBreakdown, getUnreadCount, markAllRead, markReadDetailed, markUnread, setSaved, undismiss,
} from "./services/feed.js";
import { isValidDismissReason, isValidFeedTopic, isValidSignalLevel } from "./services/signal.js";
import { buildUserDigest } from "./services/digest.js";
import { NotificationWorker } from "./services/notifier.js";
import { normalizeSearchQuery, searchEntities } from "./kg/entity-resolver.js";
import { submitFeedback } from "./services/feedback.js";
import { isFeedbackLabel } from "./db/feedback-repository.js";
import type {
  DismissReason, FeedTopic, IntelligenceKind, NotificationChannel, NotificationSettingsPatch, SignalLevel,
} from "./types.js";

const log = createLogger("intelligence-api");
const MAX_BODY_BYTES = 1_000_000;
/** 反馈请求体上限：只接受 {"label": "..."}，远小于此 */
const FEEDBACK_BODY_MAX_BYTES = 256;

function send(res: ServerResponse, status: number, data: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("请求体过大");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseQuery(req: IncomingMessage): URLSearchParams {
  return new URL(req.url ?? "/", "http://localhost").searchParams;
}

function parseKind(value: string | null): IntelligenceKind | null {
  return value === "direct" || value === "indirect" ? value : null;
}

function parseBoolParam(value: string | null, defaultValue: boolean): { ok: true; value: boolean } | { ok: false } {
  if (value === null || value === "") return { ok: true, value: defaultValue };
  if (value === "1" || value === "true") return { ok: true, value: true };
  if (value === "0" || value === "false") return { ok: true, value: false };
  return { ok: false };
}

function parseCsvEnum<T extends string>(
  raw: string | null,
  guard: (v: string) => v is T,
): { ok: true; values: T[] | null } | { ok: false } {
  if (raw === null) return { ok: true, values: null };
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return { ok: false };
  const out: T[] = [];
  for (const part of parts) {
    if (!guard(part)) return { ok: false };
    if (!out.includes(part)) out.push(part);
  }
  return { ok: true, values: out };
}

export async function handleIntelligenceRequest(
  req: IncomingMessage, res: ServerResponse, userId: string, moduleOverride?: IntelligenceModule | null,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";
  const resolvedModule = moduleOverride !== undefined ? moduleOverride : getIntelligence();

  // 模块状态对已登录用户始终可见，便于前端决定是否展示新入口
  if (path === "/api/account/intelligence/status" && method === "GET") {
    const module = resolvedModule;
    if (!module) {
      send(res, 200, { enabled: false, available: false, indirect_enabled: false, message: "情报模块未启用" });
      return true;
    }
    send(res, 200, {
      enabled: module.enabled,
      available: module.available,
      indirect_enabled: module.available && module.config.indirect_enabled,
      limits: module.config.limits,
      sync: {
        direct_interval_hours: module.config.sync.direct_interval_hours,
        indirect_interval_hours: module.config.sync.indirect_interval_hours,
      },
      message: module.message,
    });
    return true;
  }

  const module = resolvedModule;
  if (!module || !module.available || !module.db) {
    send(res, 503, { error: "情报模块当前不可用，原有聊天与深度调查不受影响", code: "module_unavailable" });
    return true;
  }

  const db = module.db;
  const getNotifier = (): NotificationWorker =>
    module.notifier ?? new NotificationWorker(db, module.config, { market: module.market });

  // ─── 今日重点速览与多通道推送配置（固定路径先于动态 ID） ───
  if (path === "/api/account/digest" && method === "GET") {
    const rawHours = parseQuery(req).get("hours");
    let hours = 24;
    if (rawHours !== null && rawHours !== "") {
      if (!/^\d+$/.test(rawHours)) {
        send(res, 400, { error: "hours 参数须为 1–168 的整数" });
        return true;
      }
      hours = Number(rawHours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
        send(res, 400, { error: "hours 参数须为 1–168 的整数" });
        return true;
      }
    }
    const digest = await buildUserDigest(db, userId, module.config, {
      windowHours: hours,
      includeQuotes: true,
      market: module.market,
    });
    send(res, 200, digest);
    return true;
  }

  if (path === "/api/account/notifications/settings" && method === "GET") {
    send(res, 200, getNotifier().getSettingsResponse(userId));
    return true;
  }

  if (path === "/api/account/notifications/settings" && method === "PUT") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
      return true;
    }
    const patch: NotificationSettingsPatch = {};
    const boolKeys = [
      "feishu_enabled", "wecom_enabled", "email_enabled", "realtime_enabled",
      "quiet_hours_enabled", "morning_digest_enabled", "evening_digest_enabled", "weekend_mute",
    ] as const;
    for (const key of boolKeys) {
      if (typeof body[key] === "boolean") patch[key] = body[key] as boolean;
    }
    const nullableStringKeys = [
      "feishu_webhook_url", "feishu_secret", "wecom_webhook_url", "email_address",
    ] as const;
    for (const key of nullableStringKeys) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        const val = body[key];
        if (val === null || typeof val === "string") patch[key] = val;
        else {
          send(res, 400, { error: `字段 ${key} 类型无效`, field: key });
          return true;
        }
      }
    }
    const stringKeys = [
      "quiet_start", "quiet_end", "morning_digest_time", "evening_digest_time", "timezone",
    ] as const;
    for (const key of stringKeys) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        const val = body[key];
        if (typeof val === "string") patch[key] = val;
        else {
          send(res, 400, { error: `字段 ${key} 类型无效`, field: key });
          return true;
        }
      }
    }
    const result = await getNotifier().saveSettings(userId, patch);
    if (!result.ok) {
      send(res, 400, { error: result.error, ...(result.field ? { field: result.field } : {}) });
      return true;
    }
    send(res, 200, { ok: true, settings: result.settings });
    return true;
  }

  if (path === "/api/account/notifications/test" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
      return true;
    }
    const channel = body.channel;
    if (channel !== "feishu" && channel !== "wecom" && channel !== "email") {
      send(res, 400, { error: "无效的推送通道" });
      return true;
    }
    const result = await getNotifier().sendTest(userId, channel as NotificationChannel);
    if (result.status !== 200) {
      send(res, result.status, { error: result.error });
      return true;
    }
    send(res, 200, { ok: result.ok, ...(result.error ? { error: result.error } : {}), delivery: result.delivery });
    return true;
  }

  if (path === "/api/account/notifications/logs" && method === "GET") {
    const rawLimit = parseQuery(req).get("limit");
    let limit = 10;
    if (rawLimit !== null && rawLimit !== "") {
      if (!/^\d+$/.test(rawLimit)) {
        send(res, 400, { error: "limit 参数须为 1–50 的整数" });
        return true;
      }
      limit = Math.min(Math.max(Number(rawLimit), 1), 50);
    }
    send(res, 200, { items: getNotifier().getRecentLogs(userId, limit) });
    return true;
  }

  // ─── 实体搜索（固定路径先于动态 ID） ───
  if (path === "/api/account/entities/search" && method === "GET") {
    // 服务与 handler 共用同一归一与校验：压缩空白、去首尾空白、最短长度（默认 2）、最多 100 个 Unicode 码点
    const rawQuery = parseQuery(req).get("q") ?? "";
    const normalized = normalizeSearchQuery(rawQuery, module.config.search.min_query_length);
    if (normalized.tooLong) {
      send(res, 400, { error: "搜索关键词过长（最多 100 字）", code: "query_too_long" });
      return true;
    }
    if (normalized.tooShort) {
      send(res, 400, { error: "请输入至少两个字", code: "query_too_short" });
      return true;
    }
    const result = await searchEntities({
      db,
      gateway: module.gateway,
      kgTimeoutMs: module.config.search.kg_timeout_ms,
      maxCandidates: module.config.search.max_candidates,
      minQueryLength: module.config.search.min_query_length,
      cacheTtlMs: module.config.search.cache_ttl_ms,
      syncClient: module.syncClient ?? null,
    }, normalized.query, Date.now());
    send(res, 200, result);
    return true;
  }

  if (path === "/api/account/watchlist/quotes" && method === "GET" && module.market) {
    send(res, 200, await module.market.watchlist(userId));
    return true;
  }

  // ─── 批量粘贴导入自选股（固定路径先于 /watchlist/:entityId） ───
  if (path === "/api/account/watchlist/batch-resolve" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
      return true;
    }
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) {
      send(res, 400, { error: "请输入需要导入的公司名称或股票代码" });
      return true;
    }
    if (Buffer.byteLength(text, "utf-8") > BATCH_MAX_TEXT_BYTES) {
      send(res, 413, { error: "粘贴内容过长（最多 10KB）" });
      return true;
    }
    const resolved = await resolveBatchWatchlist({
      db,
      gateway: module.gateway,
      config: module.config,
      market: module.market ?? null,
      syncClient: module.syncClient ?? null,
    }, userId, text);
    send(res, 200, resolved);
    return true;
  }

  if (path === "/api/account/watchlist/batch" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
      return true;
    }
    const rawItems = Array.isArray(body.items) ? body.items : null;
    if (!rawItems || rawItems.length === 0) {
      send(res, 400, { error: "请至少选择一家公司进行关注" });
      return true;
    }
    if (rawItems.length > BATCH_MAX_ITEMS) {
      send(res, 400, { error: `单次最多批量关注 ${BATCH_MAX_ITEMS} 家公司` });
      return true;
    }
    const items: BatchAddItemInput[] = rawItems
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => ({
        entity_id: typeof x.entity_id === "string" ? x.entity_id : "",
        ...(typeof x.query === "string" ? { query: x.query } : {}),
      }));
    const result = commitBatchWatchlist(db, userId, module.config, items, Date.now());
    if (result.added.length > 0) {
      try {
        module.scheduler?.reconcile();
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, "批量关注后同步任务对账失败");
      }
      for (const entry of result.added) {
        void module.market?.resolve(entry.entity_id).catch(() => log.warn("行情匹配暂不可用"));
      }
    }
    send(res, 200, result);
    return true;
  }

  // ─── 关注 ───
  if (path === "/api/account/watchlist" && method === "GET") {
    send(res, 200, listWatchlist(db, userId, module.config.limits.watchlist_per_user));
    return true;
  }
  if (path === "/api/account/watchlist" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
      return true;
    }
    const entityId = typeof body.entity_id === "string" ? body.entity_id : "";
    if (!entityId) {
      send(res, 400, { error: "缺少 entity_id", code: "invalid_entity" });
      return true;
    }
    // query 是产生这批候选的搜索词（entities/search 响应里的 query），用来记下用户熟悉的叫法；不是必填
    const result = addWatch(db, userId, entityId, module.config, Date.now(), typeof body.query === "string" ? body.query : undefined);
    if (!result.ok) {
      send(res, result.code === "limit_reached" ? 409 : result.code === "not_found" ? 404 : 400, {
        error: result.message ?? "无法关注", code: result.code,
      });
      return true;
    }
    try {
      module.scheduler?.reconcile();
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "关注后同步任务对账失败");
    }
    if (result.created) void module.market?.resolve(entityId).catch(() => log.warn("行情匹配暂不可用"));
    send(res, result.created ? 201 : 200, { ok: true, entry: result.entry, created: !!result.created });
    return true;
  }

  const watchMatch = path.match(/^\/api\/account\/watchlist\/([^/]+)$/);
  if (watchMatch) {
    const entityId = decodeURIComponent(watchMatch[1]);
    if (method === "PATCH") {
      const body = await readJson(req);
      const result = patchWatchSettings(db, userId, entityId, body);
      // 提醒开关立即影响调度：关闭后取消对应待执行任务，重新开启后补回任务
      if (result.ok) {
        try {
          module.scheduler?.reconcile();
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, "提醒偏好更新后任务对账失败");
        }
      }
      send(res, result.ok ? 200 : 404, result.ok ? { ok: true } : { error: result.message });
      return true;
    }
    if (method === "DELETE") {
      const removed = removeWatch(db, userId, entityId);
      if (removed) {
        try {
          module.scheduler?.reconcile();
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, "取消关注后同步任务对账失败");
        }
      }
      send(res, 200, { ok: true });
      return true;
    }
  }

  // ─── 情报流（固定路径先于动态 ID） ───
  if (path === "/api/account/feed" && method === "GET") {
    const params = parseQuery(req);
    const parsedSignalLevels = parseCsvEnum<SignalLevel>(params.get("signal_level"), isValidSignalLevel);
    if (!parsedSignalLevels.ok) {
      send(res, 400, { error: "无效的信号等级参数" });
      return true;
    }
    const parsedHideLow = parseBoolParam(params.get("hide_low"), true);
    if (!parsedHideLow.ok) {
      send(res, 400, { error: "无效的 hide_low 参数" });
      return true;
    }
    const parsedTopics = parseCsvEnum<FeedTopic>(params.get("topic"), isValidFeedTopic);
    if (!parsedTopics.ok) {
      send(res, 400, { error: "无效的主题筛选参数" });
      return true;
    }
    const rawQ = params.get("q");
    const trimmedQ = rawQ ? rawQ.trim() : null;
    if (trimmedQ && trimmedQ.length > 100) {
      send(res, 400, { error: "搜索关键词过长（最多 100 字）" });
      return true;
    }
    const entityId = params.get("entity_id")?.trim() || null;
    const rawLimit = Number(params.get("limit") ?? 20);
    const result = getFeed(db, userId, module.config, {
      entityId,
      kind: parseKind(params.get("kind")),
      signalLevels: parsedSignalLevels.values,
      hideLow: parsedHideLow.value,
      topics: parsedTopics.values,
      unreadOnly: params.get("unread") === "1" || params.get("unread") === "true",
      q: trimmedQ || null,
      cursor: params.get("cursor"),
      limit: Number.isFinite(rawLimit) ? rawLimit : 20,
    });
    if ("error" in result) send(res, 400, { error: result.error });
    else send(res, 200, result.response);
    return true;
  }
  if (path === "/api/account/feed/unread-count" && method === "GET") {
    const params = parseQuery(req);
    const includeLow = params.get("include_low") === "1" || params.get("include_low") === "true";
    send(res, 200, getUnreadBreakdown(db, userId, includeLow));
    return true;
  }
  if (path === "/api/account/feed/read-all" && method === "POST") {
    // 固定路径放在 /feed/:id 之前，否则会被当成 itemId
    const body = await readJson(req);
    const entityId = typeof body.entity_id === "string" && body.entity_id.trim() ? body.entity_id.trim() : null;
    const marked = markAllRead(db, userId, Date.now(), entityId);
    send(res, 200, { ok: true, marked, count: getUnreadCount(db, userId) });
    return true;
  }
  if (path === "/api/account/saved" && method === "GET") {
    const params = parseQuery(req);
    const result = getSaved(db, userId, params.get("cursor"), Number(params.get("limit") ?? 20));
    if ("error" in result) send(res, 400, { error: result.error });
    else send(res, 200, result);
    return true;
  }

  const itemMatch = path.match(/^\/api\/account\/feed\/([^/]+)(\/evidence|\/read|\/save|\/dismiss|\/feedback)?$/);
  if (itemMatch) {
    let itemId: string;
    try {
      itemId = decodeURIComponent(itemMatch[1]);
    } catch {
      // 对反馈等子路由的无效编码按 400 处理，不进入业务逻辑
      send(res, 400, { error: "情报 ID 编码无效", code: "invalid_item_id" });
      return true;
    }
    const sub = itemMatch[2];
    if (!sub && method === "GET") {
      const result = getItemDetail(db, userId, itemId);
      if ("error" in result) send(res, result.status, { error: result.error });
      else send(res, 200, result);
      return true;
    }
    if (sub === "/evidence" && method === "GET") {
      const result = getEvidence(db, userId, itemId, module.config);
      if ("error" in result) send(res, result.status, { error: result.error });
      else send(res, 200, result.evidence);
      return true;
    }
    // ─── #72 用户反馈：POST /api/account/feed/:itemId/feedback，请求体只接受 {"label": "..."} ───
    if (sub === "/feedback" && method === "POST") {
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        send(res, 415, { error: "请求体须为 application/json", code: "unsupported_media_type" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJson(req, FEEDBACK_BODY_MAX_BYTES);
      } catch {
        send(res, 413, { error: "请求体过大", code: "payload_too_large" });
        return true;
      }
      const keys = Object.keys(body);
      if (keys.length !== 1 || !Object.prototype.hasOwnProperty.call(body, "label") || !isFeedbackLabel(body.label)) {
        send(res, 400, { error: "反馈标签无效", code: "invalid_label" });
        return true;
      }
      const result = await submitFeedback(
        { db, syncClient: module.syncClient ?? null }, userId, itemId, body.label,
      );
      const retryAfter = result.retryAfterSec !== null ? { "Retry-After": String(result.retryAfterSec) } : undefined;
      send(res, result.status, result.body, retryAfter);
      return true;
    }
    if (sub === "/read" && method === "POST") {
      const result = markReadDetailed(db, userId, itemId);
      send(res, result ? 200 : 404, result ?? { error: "情报不存在或无权查看" });
      return true;
    }
    if (sub === "/read" && method === "DELETE") {
      const result = markUnread(db, userId, itemId);
      send(res, result ? 200 : 404, result ?? { error: "情报不存在或无权查看" });
      return true;
    }
    if (sub === "/dismiss" && method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch (err) {
        send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
        return true;
      }
      let reason: DismissReason | null | undefined;
      if (Object.prototype.hasOwnProperty.call(body, "reason")) {
        if (body.reason === null) {
          reason = null;
        } else if (typeof body.reason === "string" && isValidDismissReason(body.reason)) {
          reason = body.reason;
        } else {
          send(res, 400, { error: "无效的忽略原因" });
          return true;
        }
      }
      const result = dismiss(db, userId, itemId, reason);
      send(res, result ? 200 : 404, result ?? { error: "情报不存在或无权查看" });
      return true;
    }
    if (sub === "/dismiss" && method === "DELETE") {
      const result = undismiss(db, userId, itemId);
      send(res, result ? 200 : 404, result ?? { error: "情报不存在或无权查看" });
      return true;
    }
    if (sub === "/save" && (method === "PUT" || method === "DELETE")) {
      const ok = setSaved(db, userId, itemId, method === "PUT");
      send(res, ok ? 200 : 404, ok ? { ok: true, saved: method === "PUT" } : { error: "情报不存在或无权查看" });
      return true;
    }
  }

  // ─── 单条关联关系监控开关（先于 /entities/:id/relations） ───
  const entityRelationMatch = path.match(/^\/api\/account\/entities\/([^/]+)\/relations\/([^/]+)$/);
  if (entityRelationMatch && method === "PATCH") {
    const entityId = decodeURIComponent(entityRelationMatch[1]);
    const relationId = decodeURIComponent(entityRelationMatch[2]);
    const entity = getEntity(db, entityId);
    if (!entity) {
      send(res, 404, { error: "公司不存在" });
      return true;
    }
    if (!getWatch(db, userId, entityId)) {
      send(res, 403, { error: "请先关注该公司" });
      return true;
    }
    const relation = getRelation(db, relationId);
    if (!relation || (relation.from_id !== entityId && relation.to_id !== entityId)) {
      send(res, 404, { error: "关联关系不存在" });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (err) {
      send(res, 413, { error: err instanceof Error ? err.message : "请求体无效" });
      return true;
    }
    if (typeof body.enabled !== "boolean") {
      send(res, 400, { error: "enabled 参数必须为布尔值" });
      return true;
    }
    setUserRelationWatch(db, userId, entityId, relationId, body.enabled, Date.now());
    try {
      module.scheduler?.reconcile();
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "关系监控开关更新后任务对账失败");
    }
    send(res, 200, { ok: true, relation_id: relationId, enabled: body.enabled });
    return true;
  }

  // ─── 实体详情（动态路由放最后） ───
  const entityMatch = path.match(/^\/api\/account\/entities\/([^/]+)(\/status|\/events|\/relations|\/market|\/sync)?$/);
  if (entityMatch) {
    const entityId = decodeURIComponent(entityMatch[1]);
    const sub = entityMatch[2];
    const entity = getEntity(db, entityId);
    if (!entity) {
      send(res, 404, { error: "公司不存在" });
      return true;
    }
    const watch = getWatch(db, userId, entityId);
    const watching = !!watch;

    if (sub === "/market" && module.market) {
      const market = module.market;
      if (method === "GET" && !url.searchParams.has("q")) {
        const range = url.searchParams.get("range") ?? "30d";
        if (range !== "30d" && range !== "90d") send(res, 400, { error: "无效行情区间" });
        else send(res, 200, await market.profile(userId, entityId, range));
        return true;
      }
      if (!watching) {
        send(res, 403, { error: "请先关注该公司" });
        return true;
      }
      if (method === "GET") {
        const q = url.searchParams.get("q")?.trim();
        if (!q || q.length > 64) send(res, 400, { error: "请输入股票代码或简称" });
        else {
          const candidates = await market.search(q);
          if (!candidates) send(res, 503, { error: "行情搜索暂不可用" });
          else send(res, 200, { candidates });
        }
        return true;
      }
      if (method === "PUT" || method === "DELETE") {
        const body = method === "PUT" ? await readJson(req) : {};
        const query = typeof body.query === "string" ? body.query.trim() : "";
        const secid = typeof body.secid === "string" ? body.secid : "";
        if (method === "PUT" && (!validSecid(secid) || !query || query.length > 64)) {
          send(res, 400, { error: "请选择有效的股票代码" });
          return true;
        }
        const code = await market.calibrate(userId, entityId, method === "PUT" ? secid : null, query, watch.watch_generation);
        send(res, code, code === 200 ? { ok: true } : { error: code === 503 ? "行情搜索暂不可用" : "请重新确认关注状态与股票代码" });
        return true;
      }
    }

    if (!sub && method === "GET") {
      send(res, 200, {
        entity,
        aliases: getEntityAliases(db, entityId),
        watching,
        display_name: watch?.display_name ?? null,
        sync_status: entitySyncStatus(db, entityId),
        event_count: countEventsForEntity(db, entityId),
      });
      return true;
    }
    if (sub === "/status" && method === "GET") {
      send(res, 200, { status: entitySyncStatus(db, entityId) });
      return true;
    }
    if (sub === "/events" && method === "GET") {
      const params = parseQuery(req);
      const rawLimit = Number(params.get("limit") ?? 20);
      const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
      const parsedTopics = parseCsvEnum<FeedTopic>(params.get("topic"), isValidFeedTopic);
      if (!parsedTopics.ok) {
        send(res, 400, { error: "无效的主题筛选参数" });
        return true;
      }
      const rawEventType = params.get("event_type");
      let eventTypes: string[] | null = null;
      if (rawEventType !== null) {
        const parts = [...new Set(rawEventType.split(",").map((s) => s.trim()).filter(Boolean))];
        if (parts.length === 0 || parts.length > 32) {
          send(res, 400, { error: "无效的事件类型参数" });
          return true;
        }
        eventTypes = parts;
      }
      const result = getEntityEvents(db, entityId, {
        limit,
        cursor: params.get("cursor"),
        eventTypes,
        topics: parsedTopics.values,
      });
      if ("error" in result) send(res, 400, { error: result.error });
      else send(res, 200, result.response);
      return true;
    }
    if (sub === "/relations" && method === "GET") {
      const overrides = listUserRelationWatchOverrides(db, userId, entityId);
      const items = listRelationsForEntity(db, entityId).map((rel) => ({
        ...rel,
        watch_enabled: overrides.get(rel.id) ?? true,
      }));
      send(res, 200, { items });
      return true;
    }
    if (sub === "/sync" && method === "POST") {
      if (!watching) {
        send(res, 403, { error: "请先关注该公司" });
        return true;
      }
      module.scheduler?.requestSync(entityId);
      send(res, 202, { ok: true });
      return true;
    }
  }

  log.debug({ path, method }, "未匹配的情报路由");
  return false;
}
