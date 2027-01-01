// 用户反馈持久化 — (user_id, ku_id, label) 唯一幂等记录、租约 CAS、每用户 60 秒 10 次真实上游尝试节流
// 所有时间戳为 epoch 毫秒；表结构见 migrations.ts V14。
// 红线：记录不引用 item ID 或 watchlist，取消关注后保留幂等记录；可见性由服务层按会话与查询键判断

import { randomUUID } from "node:crypto";
import type { IntelligenceDatabase } from "./database.js";
import type { FeedbackLabel, FeedbackPublicState, FeedbackState } from "../types.js";

export const FEEDBACK_LABELS = ["useful", "noise", "wrong_attribution"] as const;

export function isFeedbackLabel(value: unknown): value is FeedbackLabel {
  return value === "useful" || value === "noise" || value === "wrong_attribution";
}

export interface FeedbackRow {
  user_id: string;
  ku_id: string;
  label: FeedbackLabel;
  external_id: string;
  payload: string;
  state: FeedbackState;
  upstream_feedback_id: string | null;
  last_code: string | null;
  created_at: number;
  updated_at: number;
  next_attempt_at: number | null;
  lease_token: string | null;
  lease_until: number | null;
}

/** 发送租约时长：超时后可在同一 external_id 下由下一次请求重新占用 */
export const FEEDBACK_LEASE_MS = 10_000;
/** 防刷：每用户任意连续 60 秒最多 10 次真实上游尝试 */
export const FEEDBACK_RATE_WINDOW_MS = 60_000;
export const FEEDBACK_RATE_MAX_ATTEMPTS = 10;
/** schema_meta 中保存服务级上游 429 截止时间的键 */
export const FEEDBACK_UPSTREAM_RETRY_KEY = "feedback_upstream_retry_until";

interface FeedbackDbRow extends Omit<FeedbackRow, "state" | "label"> {
  state: string;
  label: string;
}

function toRow(row: FeedbackDbRow): FeedbackRow {
  return { ...row, state: row.state as FeedbackState, label: row.label as FeedbackLabel };
}

export function getFeedback(db: IntelligenceDatabase, userId: string, kuId: string, label: FeedbackLabel): FeedbackRow | null {
  const row = db.get<FeedbackDbRow>(
    "SELECT * FROM user_item_feedback WHERE user_id = ? AND ku_id = ? AND label = ?",
    userId, kuId, label,
  );
  return row ? toRow(row) : null;
}

/** 按已授权返回的 KU 批量读取某用户的反馈记录（PK 前缀 user_id + ku_id IN），供卡片回显 */
export function listFeedbackForKus(db: IntelligenceDatabase, userId: string, kuIds: readonly string[]): FeedbackRow[] {
  const uniq = [...new Set(kuIds.filter(Boolean))];
  if (uniq.length === 0) return [];
  const placeholders = uniq.map(() => "?").join(",");
  return db.all<FeedbackDbRow>(
    `SELECT * FROM user_item_feedback WHERE user_id = ? AND ku_id IN (${placeholders}) ORDER BY created_at ASC, label ASC`,
    userId, ...uniq,
  ).map(toRow);
}

/**
 * 公开投影：已过期租约的 sending 读作 retryable；retry_at 取记录截止与全局退避的最大值；sent 永远优先呈现为已反馈
 */
export function toPublicFeedbackState(row: FeedbackRow, now: number, globalRetryUntil: number | null): FeedbackPublicState {
  let status: FeedbackState = row.state;
  if (status === "sending" && (row.lease_until === null || row.lease_until <= now)) status = "retryable";
  let retryAt: number | null = null;
  if (status === "retryable" || status === "sending") {
    const candidates = [row.next_attempt_at, row.lease_until, globalRetryUntil].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v > now,
    );
    retryAt = candidates.length > 0 ? Math.max(...candidates) : null;
  }
  return { label: row.label, status, retry_at: retryAt, code: row.last_code ?? null };
}

export function getFeedbackUpstreamRetryUntil(db: IntelligenceDatabase): number | null {
  const row = db.get<{ value: string }>("SELECT value FROM schema_meta WHERE key = ?", FEEDBACK_UPSTREAM_RETRY_KEY);
  const parsed = row ? Number(row.value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** 服务级上游 429 截止：用 MAX 合并，较早返回的响应不能缩短已知窗口 */
export function setFeedbackUpstreamRetryUntil(db: IntelligenceDatabase, until: number): void {
  db.run(
    `INSERT INTO schema_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(schema_meta.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`,
    FEEDBACK_UPSTREAM_RETRY_KEY, String(Math.floor(until)),
  );
}

export function pruneFeedbackAttempts(db: IntelligenceDatabase, now: number): void {
  db.run("DELETE FROM feedback_attempts WHERE attempted_at <= ?", now - FEEDBACK_RATE_WINDOW_MS);
}

export function countRecentFeedbackAttempts(
  db: IntelligenceDatabase, userId: string, now: number,
): { count: number; earliestAt: number | null } {
  const row = db.get<{ n: number; earliest: number | null }>(
    "SELECT COUNT(*) AS n, MIN(attempted_at) AS earliest FROM feedback_attempts WHERE user_id = ? AND attempted_at > ?",
    userId, now - FEEDBACK_RATE_WINDOW_MS,
  );
  return { count: row?.n ?? 0, earliestAt: row?.earliest ?? null };
}

export interface ClaimFeedbackInput {
  userId: string;
  kuId: string;
  label: FeedbackLabel;
  externalId: string;
  payload: string;
}

export type ClaimFeedbackResult =
  | { kind: "claimed"; row: FeedbackRow; created: boolean }
  | { kind: "rate_limited"; retryAt: number }
  | { kind: "state"; row: FeedbackRow }
  /** 服务级上游 429 共享退避仍在窗口内（事务内复核），调用方按 429 回放且不访问上游 */
  | { kind: "upstream_limited"; retryAt: number; row: FeedbackRow | null };

/**
 * 以数据库短事务原子占位：清理过期槽、按用户计数、抢占记录并登记一次真实尝试。
 * 有旧记录时保留首次提交的 external_id / payload / created_at；过期租约可重新占用。
 * 返回 state 表示并发竞争下记录已被其他请求落定或正在发送，调用方按状态回放。
 * 事务内复核记录的 next_attempt_at 与服务级共享退避截止：封住调用方"预读到占位"之间被其他进程写入新截止的竞争
 */
export function claimFeedback(db: IntelligenceDatabase, input: ClaimFeedbackInput, now: number): ClaimFeedbackResult {
  return db.transaction(() => {
    const existing = getFeedback(db, input.userId, input.kuId, input.label);
    if (existing) {
      if (existing.state === "sent" || existing.state === "rejected") return { kind: "state", row: existing };
      if (existing.state === "sending" && existing.lease_until !== null && existing.lease_until > now) {
        return { kind: "state", row: existing };
      }
      if (existing.next_attempt_at !== null && existing.next_attempt_at > now) return { kind: "state", row: existing };
    }
    const shared = getFeedbackUpstreamRetryUntil(db);
    if (shared !== null && shared > now) return { kind: "upstream_limited", retryAt: shared, row: existing };

    pruneFeedbackAttempts(db, now);
    const recent = countRecentFeedbackAttempts(db, input.userId, now);
    if (recent.count >= FEEDBACK_RATE_MAX_ATTEMPTS) {
      return { kind: "rate_limited", retryAt: (recent.earliestAt ?? now) + FEEDBACK_RATE_WINDOW_MS };
    }

    const leaseToken = randomUUID();
    const leaseUntil = now + FEEDBACK_LEASE_MS;
    let created = false;
    if (existing) {
      db.run(
        `UPDATE user_item_feedback SET state = 'sending', lease_token = ?, lease_until = ?, next_attempt_at = NULL, updated_at = ?
          WHERE user_id = ? AND ku_id = ? AND label = ?`,
        leaseToken, leaseUntil, now, input.userId, input.kuId, input.label,
      );
    } else {
      created = true;
      db.run(
        `INSERT INTO user_item_feedback
           (user_id, ku_id, label, external_id, payload, state, upstream_feedback_id, last_code,
            created_at, updated_at, next_attempt_at, lease_token, lease_until)
         VALUES (?, ?, ?, ?, ?, 'sending', NULL, NULL, ?, ?, NULL, ?, ?)`,
        input.userId, input.kuId, input.label, input.externalId, input.payload, now, now, leaseToken, leaseUntil,
      );
    }
    db.run("INSERT INTO feedback_attempts (user_id, attempted_at) VALUES (?, ?)", input.userId, now);
    const row = getFeedback(db, input.userId, input.kuId, input.label);
    if (!row) throw new Error("反馈记录写入失败");
    return { kind: "claimed", row, created };
  });
}

export interface FeedbackLeaseKey {
  userId: string;
  kuId: string;
  label: FeedbackLabel;
  leaseToken: string;
}

export type FeedbackOutcome =
  | { kind: "sent"; upstreamFeedbackId: string }
  | { kind: "rejected"; code: string }
  | { kind: "retryable"; code: string; nextAttemptAt: number | null };

/** 用 (user_id, ku_id, label, lease_token) CAS 落定；晚到的过期请求不得覆盖新持有者。返回是否命中 */
export function completeFeedback(
  db: IntelligenceDatabase, key: FeedbackLeaseKey, outcome: FeedbackOutcome, now: number,
): boolean {
  const result = db.prepare(
    `UPDATE user_item_feedback
        SET state = ?, upstream_feedback_id = ?, last_code = ?, next_attempt_at = ?,
            lease_token = NULL, lease_until = NULL, updated_at = ?
      WHERE user_id = ? AND ku_id = ? AND label = ? AND lease_token = ? AND state = 'sending'`,
  ).run(
    outcome.kind,
    outcome.kind === "sent" ? outcome.upstreamFeedbackId : null,
    outcome.kind === "sent" ? null : outcome.code,
    outcome.kind === "retryable" ? outcome.nextAttemptAt : null,
    now,
    key.userId, key.kuId, key.label, key.leaseToken,
  );
  return Number(result.changes) > 0;
}

/** 存储出错等未完成路径释放当前租约（sending → retryable），由用户稍后手动重试 */
export function releaseFeedbackLease(db: IntelligenceDatabase, key: FeedbackLeaseKey, now: number): boolean {
  const result = db.prepare(
    `UPDATE user_item_feedback
        SET state = CASE WHEN state = 'sending' THEN 'retryable' ELSE state END,
            lease_token = NULL, lease_until = NULL, updated_at = ?
      WHERE user_id = ? AND ku_id = ? AND label = ? AND lease_token = ?`,
  ).run(now, key.userId, key.kuId, key.label, key.leaseToken);
  return Number(result.changes) > 0;
}
