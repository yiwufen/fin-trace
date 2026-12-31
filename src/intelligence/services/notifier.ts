// 多通道推送引擎 — 偏好读写/脱敏、时区与勿扰时段、实时钩子、定时日报调度与 SQLite 持久化队列 Worker

import { randomUUID } from "node:crypto";
import type { IntelligenceDatabase } from "../db/database.js";
import type { IntelligenceConfig } from "../config.js";
import {
  claimNotificationDelivery, countRecentIndirectRealtimePushes, getDigestCursor, getLastEnqueuedDigestCursor,
  getNotificationDeliveryById, getNotificationSettingsRow, insertNotificationDelivery,
  listDigestCandidateUsers, listRealtimeCandidatesForItemIds, listRecentDeliveries,
  markDeliveryFailed, markDeliverySent, markDeliverySkipped, parseWatchSettingsSafe,
  pruneOldNotificationData, retryDeliveryWithBackoff, upsertDigestCursor,
  upsertNotificationSettingsRow, type NotificationDeliveryRow, type NotificationSettingsRow,
} from "../db/repositories.js";
import type {
  DeliveryLogItem, DeliveryStatus, DigestSlot, NotificationCapabilities, NotificationChannel,
  NotificationKind, NotificationSettingsPatch, NotificationSettingsResponse,
  NotificationSettingsView, SignalLevel,
} from "../types.js";
import { getUser, listUsers, type User } from "../../user-store.js";
import { createLogger } from "../../logger.js";
import { isHighPriorityRealtimeSignal } from "./signal.js";
import { buildUserDigest, digestGroupKey, rowToDigestEntry, type MarketWatchlistLike } from "./digest.js";
import {
  buildEmailContent, buildFeishuPayload, buildWecomPayload, payloadTitle, type DeliveryPayload,
} from "./adapters.js";
import {
  maskWebhookUrl, postWebhookJson, sanitizeSensitiveText, SsrfError, validateWebhookUrl,
  WebhookTransportError, type DnsLookupFn, type WebhookChannel,
} from "./ssrf.js";
import { isSmtpConfigured, sendSmtpMail, SmtpError, type SmtpSender } from "./smtp.js";

const log = createLogger("intelligence-notifier");

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const INDIRECT_REALTIME_MAX_PER_24H = 2;
const MAX_BACKOFF_MS = 30 * 60_000;
const PRUNE_INTERVAL_MS = 24 * HOUR_MS;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_TIMEZONE = "Asia/Shanghai";

// ─── 时区与勿扰时段纯函数（零外部依赖） ───

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseHHMM(value: string): number | null {
  const m = value.match(HHMM_PATTERN);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export interface LocalClock {
  localDate: string;
  minutesOfDay: number;
  isWeekend: boolean;
  timezone: string;
}

export function getLocalClock(nowMs: number, timeZone: string): LocalClock {
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));

  const map = new Map(parts.map((p) => [p.type, p.value] as const));
  const year = map.get("year") ?? "1970";
  const month = map.get("month") ?? "01";
  const day = map.get("day") ?? "01";
  const rawHour = Number(map.get("hour") ?? "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get("minute") ?? "0");
  const weekday = (map.get("weekday") ?? "").toLowerCase();

  return {
    localDate: `${year}-${month}-${day}`,
    minutesOfDay: hour * 60 + minute,
    isWeekend: weekday.startsWith("sat") || weekday.startsWith("sun"),
    timezone: tz,
  };
}

/**
 * 勿扰窗口判定（左闭右开 [start, end)）：
 * - start === end -> false
 * - start < end（同日）：minutesOfDay >= start && minutesOfDay < end
 * - start > end（跨午夜，如 22:30–07:30）：minutesOfDay >= start || minutesOfDay < end
 */
export function isInQuietHours(minutesOfDay: number, quietStart: string, quietEnd: string): boolean {
  const start = parseHHMM(quietStart);
  const end = parseHHMM(quietEnd);
  if (start === null || end === null || start === end) return false;
  if (start < end) return minutesOfDay >= start && minutesOfDay < end;
  return minutesOfDay >= start || minutesOfDay < end;
}

// ─── 偏好视图与脱敏 ───

function defaultSettingsRow(userId: string, now = 0): NotificationSettingsRow {
  return {
    user_id: userId,
    feishu_enabled: 0,
    feishu_webhook_url: null,
    feishu_secret: null,
    wecom_enabled: 0,
    wecom_webhook_url: null,
    email_enabled: 0,
    email_address: null,
    realtime_enabled: 1,
    quiet_hours_enabled: 1,
    quiet_start: "22:30",
    quiet_end: "07:30",
    morning_digest_enabled: 1,
    morning_digest_time: "08:30",
    evening_digest_enabled: 0,
    evening_digest_time: "18:00",
    weekend_mute: 0,
    timezone: DEFAULT_TIMEZONE,
    updated_at: now,
  };
}

export function toNotificationSettingsView(row: NotificationSettingsRow | null): NotificationSettingsView {
  const r = row ?? defaultSettingsRow("", 0);
  return {
    feishu_enabled: r.feishu_enabled === 1,
    feishu_webhook_configured: Boolean(r.feishu_webhook_url),
    feishu_webhook_masked: maskWebhookUrl(r.feishu_webhook_url, "feishu"),
    feishu_secret_configured: Boolean(r.feishu_secret),
    wecom_enabled: r.wecom_enabled === 1,
    wecom_webhook_configured: Boolean(r.wecom_webhook_url),
    wecom_webhook_masked: maskWebhookUrl(r.wecom_webhook_url, "wecom"),
    email_enabled: r.email_enabled === 1,
    email_address: r.email_address,
    realtime_enabled: r.realtime_enabled === 1,
    quiet_hours_enabled: r.quiet_hours_enabled === 1,
    quiet_start: r.quiet_start,
    quiet_end: r.quiet_end,
    morning_digest_enabled: r.morning_digest_enabled === 1,
    morning_digest_time: r.morning_digest_time,
    evening_digest_enabled: r.evening_digest_enabled === 1,
    evening_digest_time: r.evening_digest_time,
    weekend_mute: r.weekend_mute === 1,
    timezone: r.timezone,
    updated_at: row ? row.updated_at : null,
  };
}

export function toDeliveryLogItem(row: NotificationDeliveryRow): DeliveryLogItem {
  return {
    id: row.id,
    channel: row.channel as NotificationChannel,
    kind: row.kind as NotificationKind,
    status: row.status as DeliveryStatus,
    title: row.title,
    attempts: row.attempts,
    http_status: row.http_status,
    last_error: row.last_error ? sanitizeSensitiveText(row.last_error) : null,
    created_at: row.created_at,
    sent_at: row.sent_at,
  };
}

export function getNotificationCapabilities(
  config: IntelligenceConfig,
  userEmail: string,
): NotificationCapabilities {
  const emailAvailable = isSmtpConfigured(config.notify.smtp);
  return {
    email_available: emailAvailable,
    email_unavailable_reason: emailAvailable ? null : "服务端尚未配置 SMTP 邮件服务",
    default_email: userEmail,
    webhook_allowed_hosts: [...config.notify.webhook_allowed_hosts],
  };
}

export interface SaveSettingsResult {
  ok: true;
  settings: NotificationSettingsView;
}

export interface SaveSettingsError {
  ok: false;
  error: string;
  field?: string;
}

export type WebhookPoster = (
  url: string,
  channel: WebhookChannel,
  payload: unknown,
  options: { allowedHosts: readonly string[]; lookup?: DnsLookupFn; timeoutMs: number },
) => Promise<{ statusCode: number; bodyText: string }>;

export interface NotifierDeps {
  market?: MarketWatchlistLike | null;
  listActiveUserIds?: () => Set<string>;
  getUserById?: (userId: string) => User | null | undefined;
  lookup?: DnsLookupFn;
  webhookPoster?: WebhookPoster;
  smtpSender?: SmtpSender;
  now?: () => number;
}

export class NotificationWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private inFlight = new Set<Promise<void>>();
  private lastPruneAt = 0;
  private testRateLimits = new Map<string, number[]>();
  readonly workerId = `nworker_${randomUUID()}`;

  private readonly listActiveUserIds: () => Set<string>;
  private readonly getUserById: (userId: string) => User | null | undefined;
  private readonly webhookPoster: WebhookPoster;
  private readonly smtpSender: SmtpSender;
  private readonly nowFn: () => number;

  constructor(
    private readonly db: IntelligenceDatabase,
    private readonly config: IntelligenceConfig,
    private readonly deps: NotifierDeps = {},
  ) {
    this.listActiveUserIds = deps.listActiveUserIds
      ?? (() => new Set(listUsers().filter((u) => !u.disabled).map((u) => u.id)));
    this.getUserById = deps.getUserById ?? ((id) => getUser(id));
    this.webhookPoster = deps.webhookPoster ?? postWebhookJson;
    this.smtpSender = deps.smtpSender ?? sendSmtpMail;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  start(): void {
    if (!this.config.notify.enabled || this.timer || this.stopped) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.config.notify.tick_interval_ms);
    this.timer.unref();
    log.info({ worker: this.workerId }, "多通道推送队列已启动");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const pending = [...this.inFlight];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, 8_000);
        handle.unref();
      }),
    ]);
  }

  getSettingsResponse(userId: string): NotificationSettingsResponse {
    const row = getNotificationSettingsRow(this.db, userId);
    const user = this.getUserById(userId);
    return {
      settings: toNotificationSettingsView(row),
      capabilities: getNotificationCapabilities(this.config, user?.email ?? ""),
    };
  }

  getRecentLogs(userId: string, limit = 10): DeliveryLogItem[] {
    const capped = Math.min(Math.max(Math.floor(limit) || 10, 1), 50);
    return listRecentDeliveries(this.db, userId, capped).map(toDeliveryLogItem);
  }

  async saveSettings(userId: string, patch: NotificationSettingsPatch): Promise<SaveSettingsResult | SaveSettingsError> {
    const now = this.nowFn();
    const existing = getNotificationSettingsRow(this.db, userId) ?? defaultSettingsRow(userId, now);
    const next: NotificationSettingsRow = { ...existing, user_id: userId, updated_at: now };

    if (typeof patch.feishu_enabled === "boolean") next.feishu_enabled = patch.feishu_enabled ? 1 : 0;
    if (typeof patch.wecom_enabled === "boolean") next.wecom_enabled = patch.wecom_enabled ? 1 : 0;
    if (typeof patch.email_enabled === "boolean") next.email_enabled = patch.email_enabled ? 1 : 0;
    if (typeof patch.realtime_enabled === "boolean") next.realtime_enabled = patch.realtime_enabled ? 1 : 0;
    if (typeof patch.quiet_hours_enabled === "boolean") next.quiet_hours_enabled = patch.quiet_hours_enabled ? 1 : 0;
    if (typeof patch.morning_digest_enabled === "boolean") next.morning_digest_enabled = patch.morning_digest_enabled ? 1 : 0;
    if (typeof patch.evening_digest_enabled === "boolean") next.evening_digest_enabled = patch.evening_digest_enabled ? 1 : 0;
    if (typeof patch.weekend_mute === "boolean") next.weekend_mute = patch.weekend_mute ? 1 : 0;

    // 显式三态更新：undefined 保留原值；"" / null 清除；非空字符串校验后覆盖
    if (patch.feishu_webhook_url !== undefined) {
      if (patch.feishu_webhook_url === null || patch.feishu_webhook_url.trim() === "") {
        next.feishu_webhook_url = null;
      } else {
        try {
          const validated = await validateWebhookUrl(patch.feishu_webhook_url, "feishu", {
            allowedHosts: this.config.notify.webhook_allowed_hosts,
            lookup: this.deps.lookup,
          });
          next.feishu_webhook_url = validated.url;
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "飞书 Webhook 地址无效", field: "feishu_webhook_url" };
        }
      }
    }

    if (patch.feishu_secret !== undefined) {
      if (patch.feishu_secret === null || patch.feishu_secret.trim() === "") {
        next.feishu_secret = null;
      } else {
        const trimmed = patch.feishu_secret.trim();
        if (trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
          return { ok: false, error: "飞书签名密钥格式无效", field: "feishu_secret" };
        }
        next.feishu_secret = trimmed;
      }
    }

    if (patch.wecom_webhook_url !== undefined) {
      if (patch.wecom_webhook_url === null || patch.wecom_webhook_url.trim() === "") {
        next.wecom_webhook_url = null;
      } else {
        try {
          const validated = await validateWebhookUrl(patch.wecom_webhook_url, "wecom", {
            allowedHosts: this.config.notify.webhook_allowed_hosts,
            lookup: this.deps.lookup,
          });
          next.wecom_webhook_url = validated.url;
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "企业微信 Webhook 地址无效", field: "wecom_webhook_url" };
        }
      }
    }

    if (patch.email_address !== undefined) {
      if (patch.email_address === null || patch.email_address.trim() === "") {
        next.email_address = null;
      } else {
        const trimmed = patch.email_address.trim();
        if (trimmed.length > 254 || /[\r\n\0]/.test(trimmed) || !EMAIL_PATTERN.test(trimmed)) {
          return { ok: false, error: "收件邮箱格式不正确", field: "email_address" };
        }
        next.email_address = trimmed;
      }
    }

    const timeFields: Array<[keyof Pick<NotificationSettingsPatch, "quiet_start" | "quiet_end" | "morning_digest_time" | "evening_digest_time">, string]> = [
      ["quiet_start", "勿扰开始时间"],
      ["quiet_end", "勿扰结束时间"],
      ["morning_digest_time", "盘前晨报时间"],
      ["evening_digest_time", "盘后复盘时间"],
    ];
    for (const [field, label] of timeFields) {
      const value = patch[field];
      if (value === undefined) continue;
      if (typeof value !== "string" || parseHHMM(value.trim()) === null) {
        return { ok: false, error: `${label}格式须为 HH:MM`, field };
      }
      next[field] = value.trim();
    }

    if (patch.timezone !== undefined) {
      if (typeof patch.timezone !== "string" || !isValidTimeZone(patch.timezone.trim())) {
        return { ok: false, error: "无效的时区标识", field: "timezone" };
      }
      next.timezone = patch.timezone.trim();
    }

    // 通道开启前置校验
    if (next.feishu_enabled === 1 && !next.feishu_webhook_url) {
      return { ok: false, error: "请先填写飞书 Webhook 地址", field: "feishu_webhook_url" };
    }
    if (next.wecom_enabled === 1 && !next.wecom_webhook_url) {
      return { ok: false, error: "请先填写企业微信 Webhook 地址", field: "wecom_webhook_url" };
    }
    if (next.email_enabled === 1) {
      if (!isSmtpConfigured(this.config.notify.smtp)) {
        return { ok: false, error: "服务端尚未配置 SMTP 邮件服务", field: "email_enabled" };
      }
      const user = this.getUserById(userId);
      const targetEmail = next.email_address || user?.email || "";
      if (!targetEmail || !EMAIL_PATTERN.test(targetEmail)) {
        return { ok: false, error: "请填写有效的收件邮箱", field: "email_address" };
      }
    }

    upsertNotificationSettingsRow(this.db, next);
    return { ok: true, settings: toNotificationSettingsView(next) };
  }

  /** 同步写入新情报后调用：六道门禁 + 勿扰静默 + 严格幂等入队 */
  enqueueRealtimeForItems(itemIds: string[], options: { isInitial?: boolean } = {}): number {
    if (!this.config.notify.enabled || options.isInitial || itemIds.length === 0) return 0;
    const now = this.nowFn();
    const maxAgeMs = this.config.notify.realtime_max_age_hours * HOUR_MS;
    const activeUsers = this.listActiveUserIds();
    const candidates = listRealtimeCandidatesForItemIds(this.db, itemIds);
    if (candidates.length === 0) return 0;

    // 按 user_id + event_group_key 分组，确保同 cluster 多条只入队一次
    const byUserGroup = new Map<string, typeof candidates>();
    for (const row of candidates) {
      if (!activeUsers.has(row.user_id)) continue;
      if (!isHighPriorityRealtimeSignal((row.signal_level as SignalLevel) || "normal")) continue;
      if (row.kind === "indirect" && !this.config.indirect_enabled) continue;
      if (row.sort_at < now - maxAgeMs) continue;
      const watchSettings = parseWatchSettingsSafe(row.watch_settings);
      if (row.kind === "direct" && !watchSettings.notify_direct) continue;
      if (row.kind === "indirect" && !watchSettings.notify_indirect) continue;

      const groupKey = digestGroupKey(row);
      const compositeKey = `${row.user_id}\0${groupKey}`;
      const list = byUserGroup.get(compositeKey);
      if (list) list.push(row);
      else byUserGroup.set(compositeKey, [row]);
    }

    let enqueuedPending = 0;
    const settingsCache = new Map<string, NotificationSettingsRow | null>();
    const indirectBatchCounts = new Map<string, number>();

    for (const rows of byUserGroup.values()) {
      const userId = rows[0].user_id;
      let settings = settingsCache.get(userId);
      if (settings === undefined) {
        settings = getNotificationSettingsRow(this.db, userId);
        settingsCache.set(userId, settings);
      }
      if (!settings || settings.realtime_enabled !== 1) continue;
      const channels = this.enabledChannelsFor(settings);
      if (channels.length === 0) continue;

      const entry = rowToDigestEntry(rows);
      const clock = getLocalClock(now, settings.timezone);
      const quiet = settings.quiet_hours_enabled === 1
        && isInQuietHours(clock.minutesOfDay, settings.quiet_start, settings.quiet_end);

      // 门禁 5：非勿扰时段下，同一用户 × 同一目标公司 × 同一关联方 24h 内最多触发 2 条实时间接预警（勿扰时段记为 quiet_deferred 不占实时配额）
      let indirectPairKey: string | null = null;
      let indirectUsedCount = 0;
      if (!quiet && entry.kind === "indirect" && entry.alert_meta?.actor_entity_id) {
        indirectPairKey = `${userId}\0${entry.target_entity_id}\0${entry.alert_meta.actor_entity_id}`;
        const cached = indirectBatchCounts.get(indirectPairKey);
        indirectUsedCount = cached !== undefined
          ? cached
          : countRecentIndirectRealtimePushes(
            this.db,
            userId,
            entry.target_entity_id,
            entry.alert_meta.actor_entity_id,
            now - DAY_MS,
          );
        if (indirectUsedCount >= INDIRECT_REALTIME_MAX_PER_24H) {
          continue;
        }
      }

      const payload: DeliveryPayload = { kind: "realtime", entry };
      const title = payloadTitle(payload);
      let insertedPendingForEntry = 0;

      for (const channel of channels) {
        const res = insertNotificationDelivery(this.db, {
          user_id: userId,
          channel,
          kind: "realtime",
          idempotency_key: `rt:${userId}:${channel}:${entry.group_key}`,
          event_group_key: entry.group_key,
          item_id: entry.item_id,
          status: quiet ? "skipped" : "pending",
          max_attempts: this.config.notify.max_attempts,
          next_attempt_at: now,
          payload_json: JSON.stringify(payload),
          title,
          last_error: quiet
            ? `勿扰时段（${settings.quiet_start}–${settings.quiet_end}）已静默，已并入次日晨报`
            : null,
          now,
        });
        if (res.inserted && !quiet) {
          enqueuedPending += 1;
          insertedPendingForEntry += 1;
        }
      }

      if (indirectPairKey && insertedPendingForEntry > 0) {
        indirectBatchCounts.set(indirectPairKey, indirectUsedCount + 1);
      }
    }

    if (enqueuedPending > 0 && !this.stopped) {
      void this.drainQueue();
    }
    return enqueuedPending;
  }

  /** 评估并入队到达发送窗口的定时日报 */
  async evaluateDueDigests(now = this.nowFn()): Promise<number> {
    if (!this.config.notify.enabled) return 0;
    const activeUsers = this.listActiveUserIds();
    const candidates = listDigestCandidateUsers(this.db);
    let enqueued = 0;

    for (const settings of candidates) {
      if (!activeUsers.has(settings.user_id)) continue;
      const channels = this.enabledChannelsFor(settings);
      const clock = getLocalClock(now, settings.timezone);
      const slots: Array<{ slot: DigestSlot; enabled: boolean; time: string }> = [
        { slot: "morning", enabled: settings.morning_digest_enabled === 1, time: settings.morning_digest_time },
        { slot: "evening", enabled: settings.evening_digest_enabled === 1, time: settings.evening_digest_time },
      ];

      for (const s of slots) {
        if (!s.enabled) continue;
        if (getDigestCursor(this.db, settings.user_id, s.slot, clock.localDate)) continue;

        const targetMinutes = parseHHMM(s.time);
        if (targetMinutes === null) continue;
        if (clock.minutesOfDay < targetMinutes || clock.minutesOfDay >= targetMinutes + this.config.notify.digest_grace_minutes) {
          continue;
        }

        if (channels.length === 0) {
          upsertDigestCursor(this.db, {
            user_id: settings.user_id,
            slot: s.slot,
            local_date: clock.localDate,
            outcome: "skipped_no_channel",
            window_end_ms: now,
            updated_at: now,
          });
          continue;
        }

        if (settings.weekend_mute === 1 && clock.isWeekend) {
          upsertDigestCursor(this.db, {
            user_id: settings.user_id,
            slot: s.slot,
            local_date: clock.localDate,
            outcome: "skipped_weekend",
            window_end_ms: now,
            updated_at: now,
          });
          continue;
        }

        const lastEnqueued = getLastEnqueuedDigestCursor(this.db, settings.user_id);
        const windowStartMs = lastEnqueued && now - lastEnqueued.window_end_ms <= 36 * HOUR_MS
          ? lastEnqueued.window_end_ms
          : now - 24 * HOUR_MS;

        const digest = await buildUserDigest(this.db, settings.user_id, this.config, {
          now,
          windowStartMs,
          includeQuietDeferred: s.slot === "morning",
          includeQuotes: true,
          market: this.deps.market,
          timezone: clock.timezone,
        });

        if (!digest.has_effective_updates) {
          upsertDigestCursor(this.db, {
            user_id: settings.user_id,
            slot: s.slot,
            local_date: clock.localDate,
            outcome: "skipped_empty",
            window_end_ms: now,
            updated_at: now,
          });
          continue;
        }

        const kind: NotificationKind = s.slot === "morning" ? "digest_morning" : "digest_evening";
        const payload: DeliveryPayload = {
          kind,
          slot: s.slot,
          localDate: clock.localDate,
          digest,
        };
        const title = payloadTitle(payload);
        const windowKey = `${clock.localDate}:${s.slot}`;

        this.db.transaction(() => {
          upsertDigestCursor(this.db, {
            user_id: settings.user_id,
            slot: s.slot,
            local_date: clock.localDate,
            outcome: "enqueued",
            window_end_ms: now,
            updated_at: now,
          });
          for (const channel of channels) {
            const res = insertNotificationDelivery(this.db, {
              user_id: settings.user_id,
              channel,
              kind,
              idempotency_key: `digest:${settings.user_id}:${channel}:${clock.localDate}:${s.slot}`,
              window_key: windowKey,
              status: "pending",
              max_attempts: this.config.notify.max_attempts,
              next_attempt_at: now,
              payload_json: JSON.stringify(payload),
              title,
              now,
            });
            if (res.inserted) enqueued += 1;
          }
        });
      }
    }

    return enqueued;
  }

  /** 发送测试消息（限流：每用户每分钟最多 5 次） */
  async sendTest(
    userId: string,
    channel: NotificationChannel,
  ): Promise<
    | { status: 429; error: string }
    | { status: 400; error: string }
    | { status: 200; ok: boolean; error?: string; delivery: DeliveryLogItem }
  > {
    const now = this.nowFn();
    const recent = (this.testRateLimits.get(userId) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length >= 5) {
      return { status: 429, error: "测试发送过于频繁，请 1 分钟后再试" };
    }

    const settings = getNotificationSettingsRow(this.db, userId);
    if (channel === "feishu") {
      if (!settings?.feishu_webhook_url) {
        return { status: 400, error: "请先保存有效的飞书 Webhook 地址" };
      }
      try {
        await validateWebhookUrl(settings.feishu_webhook_url, "feishu", {
          allowedHosts: this.config.notify.webhook_allowed_hosts,
          lookup: this.deps.lookup,
        });
      } catch (err) {
        return { status: 400, error: err instanceof Error ? err.message : "飞书 Webhook 地址无效" };
      }
    } else if (channel === "wecom") {
      if (!settings?.wecom_webhook_url) {
        return { status: 400, error: "请先保存有效的企业微信 Webhook 地址" };
      }
      try {
        await validateWebhookUrl(settings.wecom_webhook_url, "wecom", {
          allowedHosts: this.config.notify.webhook_allowed_hosts,
          lookup: this.deps.lookup,
        });
      } catch (err) {
        return { status: 400, error: err instanceof Error ? err.message : "企业微信 Webhook 地址无效" };
      }
    } else if (channel === "email") {
      if (!isSmtpConfigured(this.config.notify.smtp)) {
        return { status: 400, error: "服务端尚未配置 SMTP 邮件服务" };
      }
      const user = this.getUserById(userId);
      const targetEmail = settings?.email_address || user?.email || "";
      if (!targetEmail || !EMAIL_PATTERN.test(targetEmail)) {
        return { status: 400, error: "未配置有效收件邮箱" };
      }
    }

    recent.push(now);
    this.testRateLimits.set(userId, recent);

    const channelLabel = channel === "feishu" ? "飞书机器人" : channel === "wecom" ? "企业微信机器人" : "邮件日报";
    const payload: DeliveryPayload = { kind: "test", channelLabel, sentAt: now };
    const title = payloadTitle(payload);
    const { id } = insertNotificationDelivery(this.db, {
      user_id: userId,
      channel,
      kind: "test",
      idempotency_key: `test:${userId}:${channel}:${randomUUID()}`,
      status: "sending",
      max_attempts: 1,
      next_attempt_at: now,
      payload_json: JSON.stringify(payload),
      title,
      now,
    });

    const row = getNotificationDeliveryById(this.db, id)!;
    await this.executeDelivery(row, { isTest: true });
    const updated = getNotificationDeliveryById(this.db, id)!;
    return {
      status: 200,
      ok: updated.status === "sent",
      ...(updated.status !== "sent" && updated.last_error ? { error: sanitizeSensitiveText(updated.last_error) } : {}),
      delivery: toDeliveryLogItem(updated),
    };
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const now = this.nowFn();
      if (now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = now;
        try {
          pruneOldNotificationData(this.db, now - 30 * DAY_MS);
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, "清理历史推送日志失败");
        }
      }
      await this.evaluateDueDigests(now);
      await this.drainQueue();
    } catch (err) {
      log.warn({ err: sanitizeSensitiveText(err instanceof Error ? err.message : String(err)) }, "推送队列调度异常");
    } finally {
      this.running = false;
    }
  }

  async drainQueue(): Promise<number> {
    const now = this.nowFn();
    const slots = Math.max(1, this.config.notify.concurrency);
    const claimed: NotificationDeliveryRow[] = [];
    for (let i = 0; i < slots; i += 1) {
      const row = claimNotificationDelivery(this.db, now, this.config.notify.lease_ms, this.workerId);
      if (!row) break;
      claimed.push(row);
    }
    if (claimed.length === 0) return 0;

    const tasks = claimed.map((row) => {
      const p = this.executeDelivery(row, { isTest: row.kind === "test" });
      this.inFlight.add(p);
      return p.finally(() => this.inFlight.delete(p));
    });
    await Promise.allSettled(tasks);
    return claimed.length;
  }

  private enabledChannelsFor(settings: NotificationSettingsRow): NotificationChannel[] {
    const channels: NotificationChannel[] = [];
    if (settings.feishu_enabled === 1 && settings.feishu_webhook_url) channels.push("feishu");
    if (settings.wecom_enabled === 1 && settings.wecom_webhook_url) channels.push("wecom");
    if (settings.email_enabled === 1 && isSmtpConfigured(this.config.notify.smtp)) channels.push("email");
    return channels;
  }

  private async executeDelivery(row: NotificationDeliveryRow, options: { isTest: boolean }): Promise<void> {
    const now = this.nowFn();
    const attemptNumber = row.attempts + 1;
    const channel = row.channel as NotificationChannel;

    let payload: DeliveryPayload;
    try {
      payload = JSON.parse(row.payload_json) as DeliveryPayload;
    } catch {
      markDeliveryFailed(this.db, row.id, attemptNumber, "推送内容快照损坏", null, now);
      return;
    }

    // 发前实时回查最新配置（队列中绝不存密钥）
    const settings = getNotificationSettingsRow(this.db, row.user_id);
    if (!options.isTest) {
      const activeUsers = this.listActiveUserIds();
      if (!activeUsers.has(row.user_id)) {
        markDeliverySkipped(this.db, row.id, "账号已禁用，跳过投递", now);
        return;
      }
      if (!settings) {
        markDeliverySkipped(this.db, row.id, "用户已关闭推送通道", now);
        return;
      }
      if (channel === "feishu" && (settings.feishu_enabled !== 1 || !settings.feishu_webhook_url)) {
        markDeliverySkipped(this.db, row.id, "飞书通道已关闭或地址已清空", now);
        return;
      }
      if (channel === "wecom" && (settings.wecom_enabled !== 1 || !settings.wecom_webhook_url)) {
        markDeliverySkipped(this.db, row.id, "企业微信通道已关闭或地址已清空", now);
        return;
      }
      if (channel === "email" && settings.email_enabled !== 1) {
        markDeliverySkipped(this.db, row.id, "邮件通道已关闭", now);
        return;
      }
    }

    try {
      if (channel === "feishu") {
        const url = settings?.feishu_webhook_url;
        if (!url) throw new DeliveryError("未配置飞书 Webhook 地址", { retryable: false });
        const body = buildFeishuPayload(payload, {
          baseUrl: this.config.notify.base_url,
          secret: settings?.feishu_secret,
          nowMs: now,
        });
        const res = await this.webhookPoster(url, "feishu", body, {
          allowedHosts: this.config.notify.webhook_allowed_hosts,
          lookup: this.deps.lookup,
          timeoutMs: this.config.notify.request_timeout_ms,
        });
        this.assertFeishuOk(res.statusCode, res.bodyText);
        markDeliverySent(this.db, row.id, attemptNumber, res.statusCode, this.nowFn());
        return;
      }

      if (channel === "wecom") {
        const url = settings?.wecom_webhook_url;
        if (!url) throw new DeliveryError("未配置企业微信 Webhook 地址", { retryable: false });
        const body = buildWecomPayload(payload, { baseUrl: this.config.notify.base_url });
        const res = await this.webhookPoster(url, "wecom", body, {
          allowedHosts: this.config.notify.webhook_allowed_hosts,
          lookup: this.deps.lookup,
          timeoutMs: this.config.notify.request_timeout_ms,
        });
        this.assertWecomOk(res.statusCode, res.bodyText);
        markDeliverySent(this.db, row.id, attemptNumber, res.statusCode, this.nowFn());
        return;
      }

      if (channel === "email") {
        if (!isSmtpConfigured(this.config.notify.smtp)) {
          throw new DeliveryError("服务端尚未配置 SMTP 邮件服务", { retryable: false });
        }
        const user = this.getUserById(row.user_id);
        const to = settings?.email_address || user?.email || "";
        if (!to || !EMAIL_PATTERN.test(to)) {
          throw new DeliveryError("未配置有效收件邮箱", { retryable: false });
        }
        const email = buildEmailContent(payload, { baseUrl: this.config.notify.base_url });
        await this.smtpSender(this.config.notify.smtp, {
          to,
          subject: email.subject,
          text: email.text,
          html: email.html,
        });
        markDeliverySent(this.db, row.id, attemptNumber, null, this.nowFn());
        return;
      }

      throw new DeliveryError(`未知推送通道：${channel}`, { retryable: false });
    } catch (err) {
      const finishedAt = this.nowFn();
      const message = sanitizeSensitiveText(err instanceof Error ? err.message : String(err));
      const httpStatus = (err instanceof DeliveryError || err instanceof WebhookTransportError)
        ? err.httpStatus
        : null;
      const retryable = !options.isTest && (
        err instanceof SsrfError
          ? false
          : (err instanceof DeliveryError || err instanceof WebhookTransportError || err instanceof SmtpError)
            ? err.retryable
            : true
      );

      if (retryable && attemptNumber < row.max_attempts) {
        const delayMs = Math.min(this.config.notify.backoff_base_ms * 2 ** (attemptNumber - 1), MAX_BACKOFF_MS);
        retryDeliveryWithBackoff(this.db, row.id, attemptNumber, finishedAt + delayMs, message, httpStatus, finishedAt);
        log.warn({ deliveryId: row.id, channel, attempt: attemptNumber, nextDelayMs: delayMs, err: message }, "推送失败，等待退避重试");
      } else {
        markDeliveryFailed(this.db, row.id, attemptNumber, message, httpStatus, finishedAt);
        log.warn({ deliveryId: row.id, channel, attempt: attemptNumber, err: message }, "推送最终失败");
      }
    }
  }

  private assertFeishuOk(statusCode: number, bodyText: string): void {
    if (statusCode === 429 || statusCode >= 500) {
      throw new DeliveryError(`飞书接口返回 HTTP ${statusCode}`, { retryable: true, httpStatus: statusCode });
    }
    if (statusCode < 200 || statusCode >= 300) {
      throw new DeliveryError(`飞书接口拒绝请求（HTTP ${statusCode}）`, { retryable: false, httpStatus: statusCode });
    }
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      const code = parsed.code ?? parsed.StatusCode;
      if (code === 0 || code === undefined) return;
      const msg = typeof parsed.msg === "string" ? parsed.msg : (typeof parsed.StatusMessage === "string" ? parsed.StatusMessage : "未知错误");
      throw new DeliveryError(`飞书返回错误（code=${String(code)}）：${msg}`, { retryable: false, httpStatus: statusCode });
    } catch (err) {
      if (err instanceof DeliveryError) throw err;
    }
  }

  private assertWecomOk(statusCode: number, bodyText: string): void {
    if (statusCode === 429 || statusCode >= 500) {
      throw new DeliveryError(`企业微信接口返回 HTTP ${statusCode}`, { retryable: true, httpStatus: statusCode });
    }
    if (statusCode < 200 || statusCode >= 300) {
      throw new DeliveryError(`企业微信接口拒绝请求（HTTP ${statusCode}）`, { retryable: false, httpStatus: statusCode });
    }
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      if (parsed.errcode === 0 || parsed.errcode === undefined) return;
      const msg = typeof parsed.errmsg === "string" ? parsed.errmsg : "未知错误";
      const retryable = parsed.errcode === -1 || parsed.errcode === 45009;
      throw new DeliveryError(`企业微信返回错误（errcode=${String(parsed.errcode)}）：${msg}`, { retryable, httpStatus: statusCode });
    } catch (err) {
      if (err instanceof DeliveryError) throw err;
    }
  }
}

class DeliveryError extends Error {
  readonly retryable: boolean;
  readonly httpStatus: number | null;
  constructor(message: string, options: { retryable: boolean; httpStatus?: number | null }) {
    super(message);
    this.name = "DeliveryError";
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus ?? null;
  }
}
