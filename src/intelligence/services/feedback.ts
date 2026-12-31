// 用户反馈回流服务 — 情报卡 / 证据页的三标签反馈（useful / noise / wrong_attribution）提交到上游 POST /api/sync/v1/feedback
// 红线：
//   1. 严格按会话用户隔离；external_id = ft:v1:<userId>:<sha256([ku_id,label])>，同一 (caller, external_id) 上游幂等
//   2. 浏览器只收到本地错误与公开投影，绝不返回 external_id、上游反馈 ID、凭据、内部地址或上游原始错误
//   3. 每次用户点击最多一次真实上游尝试；业务错误 rejected 永久提示，瞬态错误 retryable 由用户稍后手动重试
//   4. 不改任何计费 / 扣次路径

import { createHash } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { IntelligenceDatabase } from "../db/database.js";
import {
  claimFeedback, completeFeedback, getFeedback, getFeedbackUpstreamRetryUntil, listFeedbackForKus, releaseFeedbackLease,
  setFeedbackUpstreamRetryUntil, toPublicFeedbackState, type FeedbackLeaseKey, type FeedbackOutcome, type FeedbackRow,
} from "../db/feedback-repository.js";
import { getEntity, getItemVisibleToUser } from "../db/repositories.js";
import { SyncClientError, type SyncFeedbackClientLike, type SyncFeedbackSubmitPayload } from "../kg/sync-client.js";
import type { FeedbackLabel, FeedbackPublicState } from "../types.js";

const log = createLogger("intelligence-feedback");

/** 会话用户 ID 允许的格式：保证 external_id 总长不超过上游 128 字符上限（ft:v1: 6 + userId ≤ 57 + : 1 + sha256 64） */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,57}$/;
const KU_ID_MAX_CODE_POINTS = 64;
const ENTITY_ID_MAX_CODE_POINTS = 64;
/** 瞬态失败后的默认重试延迟 */
const DEFAULT_RETRY_MS = 2_000;
/** 上游 429 缺少有效 Retry-After 时的默认窗口 */
const DEFAULT_RATE_LIMIT_MS = 10_000;
const MIN_RETRY_MS = 1_000;

export type FeedbackClientLike = Partial<SyncFeedbackClientLike>;

export interface FeedbackDeps {
  db: IntelligenceDatabase;
  syncClient?: FeedbackClientLike | null;
  now?: () => number;
}

/**
 * 可重试错误的作用域：
 * - label：只约束本用户该 KU 该标签的反馈记录（409 发送中租约、记录级瞬态 503），同卡其他标签可独立提交
 * - user：当前用户的防刷限流
 * - service：所有用户共享（上游 429 共享退避、反馈通道路由冷却）
 * 前端只对 user / service 作用域的截止锁定同卡其他标签
 */
export type FeedbackRetryScope = "label" | "user" | "service";

export interface FeedbackErrorBody {
  error: string;
  code: string;
  retry_at: number | null;
  /** retry_at 的作用范围；没有截止的错误不带 */
  scope?: FeedbackRetryScope;
  feedback?: FeedbackPublicState;
}

export type FeedbackHttpResult =
  | { status: 200 | 201; body: { feedback: FeedbackPublicState }; retryAfterSec: null }
  | { status: 400 | 404 | 409 | 422 | 429 | 503; body: FeedbackErrorBody; retryAfterSec: number | null };

const MESSAGES: Record<string, string> = {
  not_found: "情报不存在或无权查看",
  feedback_ku_not_found: "该记录已不在知识库中，无法反馈",
  feedback_entity_not_found: "该主体已不在知识库中，无法反馈",
  feedback_rejected: "上游未接受该反馈",
  feedback_sending: "反馈正在发送，请稍候",
  feedback_rate_limited: "反馈过于频繁，请稍后再试",
  feedback_upstream_limited: "反馈服务限流，请稍后再试",
  feedback_unavailable: "反馈通道暂时不可用，请稍后重试",
  feedback_storage_error: "本地反馈记录暂不可用，请稍后重试",
};

const PERMANENT_404_CODES: ReadonlySet<string> = new Set(["feedback_ku_not_found", "feedback_entity_not_found"]);
const LIMITED_CODES: ReadonlySet<string> = new Set(["feedback_upstream_limited", "feedback_rate_limited"]);
/** 错误码 → 固定作用域；feedback_unavailable 兼有通道冷却（service）与记录级瞬态（label）两种语境，由调用方显式传入 */
const SCOPE_BY_CODE: Readonly<Record<string, FeedbackRetryScope>> = {
  feedback_sending: "label",
  feedback_rate_limited: "user",
  feedback_upstream_limited: "service",
};

function errorResult(
  status: 400 | 404 | 409 | 422 | 429 | 503, code: string, retryAt: number | null, now: number, feedback?: FeedbackPublicState,
  scope?: FeedbackRetryScope,
): FeedbackHttpResult {
  const resolvedScope = scope ?? SCOPE_BY_CODE[code];
  return {
    status,
    body: {
      error: MESSAGES[code] ?? "反馈提交失败",
      code,
      retry_at: retryAt,
      ...(retryAt !== null && resolvedScope ? { scope: resolvedScope } : {}),
      ...(feedback ? { feedback } : {}),
    },
    retryAfterSec: retryAt !== null ? Math.max(1, Math.ceil((retryAt - now) / 1000)) : null,
  };
}

function statusForCode(code: string | null): 404 | 422 {
  return code !== null && PERMANENT_404_CODES.has(code) ? 404 : 422;
}

/**
 * 当前仍生效的服务级限制的较晚截止：上游 429 共享退避与通道路由冷却都约束所有用户 / 标签（scope=service），
 * 顶层截止必须反映全部仍在生效的限制，否则前端会提前放行并撞上可预见的二次失败；都不生效为 null
 */
function serviceDeadline(globalRetryUntil: number | null | undefined, coolingUntil: number | null, now: number): number | null {
  const pending = [globalRetryUntil ?? null, coolingUntil].filter((v): v is number => v !== null && v > now);
  return pending.length > 0 ? Math.max(...pending) : null;
}

/**
 * 按已存记录回放终态：sent → 200；rejected → 永久提示（404 / 422）；sending → 409；retryable 未到期 → 429 / 503。
 * 顶层 retry_at 与 scope 只表述一种约束：
 * - 有服务级限制生效（上游 429 共享窗口或通道路由冷却）→ scope=service、retry_at=其中较晚者（即使记录自身的退避或租约更晚），
 *   其他标签只受这个共享窗口限制；本标签自己的退避 / 发送状态通过 feedback 投影（retry_at）保留，由前端对本标签取较晚者
 * - 没有：sending 租约与记录级瞬态只约束本条记录 → label、retry_at=记录截止
 */
function replayBlocked(
  row: FeedbackRow, now: number, globalRetryUntil: number | null, coolingUntil: number | null = null,
): FeedbackHttpResult | null {
  const state = toPublicFeedbackState(row, now, globalRetryUntil);
  if (state.status === "sent") return { status: 200, body: { feedback: state }, retryAfterSec: null };
  if (state.status === "rejected") return errorResult(statusForCode(row.last_code), row.last_code ?? "feedback_rejected", null, now, state);
  const shared = serviceDeadline(globalRetryUntil, coolingUntil, now);
  if (state.status === "sending") {
    // 409 仍表示现有租约；有服务级限制时顶层截止改为共享窗口（service），投影保留租约截止
    return errorResult(409, "feedback_sending", shared ?? state.retry_at, now, state, shared !== null ? "service" : "label");
  }
  const pending = row.next_attempt_at !== null && row.next_attempt_at > now;
  if (!pending) return null;
  const limited = row.last_code !== null && LIMITED_CODES.has(row.last_code);
  if (limited) {
    const code = row.last_code as string;
    // 记录自身的上游 429：顶层截止反映全部服务级限制；用户防刷仍只按记录截止
    return code === "feedback_upstream_limited"
      ? errorResult(429, code, shared ?? state.retry_at, now, state)
      : errorResult(429, code, state.retry_at, now, state);
  }
  // 记录级瞬态：有服务级限制 → service / 共享截止（记录退避见投影）；否则 label / 记录截止
  return errorResult(503, "feedback_unavailable", shared ?? state.retry_at, now, state, shared !== null ? "service" : "label");
}

/** 入口接受的可用反馈客户端：submitFeedback / isConfigured 必备，可用性查询与冷却查询方法可省略 */
export type UsableFeedbackClient = Pick<SyncFeedbackClientLike, "submitFeedback" | "isConfigured"> & Partial<SyncFeedbackClientLike>;

/** 通道路由冷却截止的统一安全读取：客户端未实现冷却查询方法时按无冷却（0）处理，与 usableFeedbackClient 的缺省一致 */
function feedbackCoolingUntil(client: UsableFeedbackClient | null): number {
  return client && typeof client.getFeedbackSubmitFallbackUntil === "function" ? client.getFeedbackSubmitFallbackUntil() : 0;
}

function usableFeedbackClient(
  deps: FeedbackDeps, now: number,
): { client: UsableFeedbackClient | null; coolingUntil: number | null } {
  const client = deps.syncClient;
  if (!client || typeof client.submitFeedback !== "function" || typeof client.isConfigured !== "function" || !client.isConfigured()) {
    return { client: null, coolingUntil: null };
  }
  const available = typeof client.isFeedbackSubmitAvailable !== "function" || client.isFeedbackSubmitAvailable(now);
  const until = feedbackCoolingUntil(client as UsableFeedbackClient);
  // 保留可选能力类型：调用方只能通过 feedbackCoolingUntil 读取冷却，不得把客户端断言为完整类型
  return { client: available ? (client as UsableFeedbackClient) : null, coolingUntil: !available && until > now ? until : null };
}

function retryDelayMs(retryAfterMs: number | null, fallbackMs: number): number {
  const base = retryAfterMs !== null && Number.isFinite(retryAfterMs) ? retryAfterMs : fallbackMs;
  return Math.max(MIN_RETRY_MS, Math.round(base));
}

/** Sync 错误 → 本地失败结果；以 CAS 释放租约并写入对应终态，CAS 未命中时按当前记录回放。now 为收到上游响应的时刻，用于计算 429 / 瞬态重试截止 */
function failureFromSyncError(
  db: IntelligenceDatabase, key: FeedbackLeaseKey, err: SyncClientError, now: number, client: UsableFeedbackClient | null,
): FeedbackHttpResult {
  let outcome: FeedbackOutcome;
  if (err.status === 404 && err.code === "KU_NOT_FOUND") {
    outcome = { kind: "rejected", code: "feedback_ku_not_found" };
  } else if (err.status === 404 && err.code === "ENTITY_NOT_FOUND") {
    outcome = { kind: "rejected", code: "feedback_entity_not_found" };
  } else if (err.status === 400 || err.status === 422
    || err.code === "INVALID_FEEDBACK" || err.code === "INVALID_FEEDBACK_LABEL" || err.code === "INVALID_ENTITY_ROLE") {
    outcome = { kind: "rejected", code: "feedback_rejected" };
  } else if (err.status === 429) {
    // 服务级共享截止：同一上游 429 窗口内所有用户的反馈都不再访问上游。
    // 按响应时刻起算（而非发起时刻），网络等待不会扣减退避窗口；数据库侧用 MAX 合并保留较晚窗口
    const retryAt = now + retryDelayMs(err.retryAfterMs, DEFAULT_RATE_LIMIT_MS);
    try {
      setFeedbackUpstreamRetryUntil(db, retryAt);
    } catch {
      // 存储异常不改变分类，记录截止仍写入
    }
    outcome = { kind: "retryable", code: "feedback_upstream_limited", nextAttemptAt: retryAt };
  } else if (err.isRouteMissing) {
    // 与结算处使用同一安全读取：省略冷却查询方法的客户端按无通道路由冷却处理
    const coolingUntil = feedbackCoolingUntil(client);
    outcome = { kind: "retryable", code: "feedback_unavailable", nextAttemptAt: coolingUntil > now ? coolingUntil : null };
  } else {
    // 401/403、503、传输超时已写、无效 201 等：等效 retryable 503，稍后以同一 external_id 重试
    outcome = { kind: "retryable", code: "feedback_unavailable", nextAttemptAt: now + retryDelayMs(err.retryAfterMs, DEFAULT_RETRY_MS) };
  }

  let written = false;
  try {
    written = completeFeedback(db, key, outcome, now);
  } catch {
    // 存储异常：终态未写入，租约到期后可重试
  }
  // 普通日志只记分类与状态码，不记 external_id、上游 ID、凭据、内部地址或上游原始错误
  log.warn({ status: err.status, code: outcome.code, routeMissing: err.isRouteMissing, settled: written }, "反馈提交未成功");

  // 读取当前记录与全局退避；undefined 表示读取失败（null 表示没有共享退避窗口）
  let current: FeedbackRow | null = null;
  let global: number | null | undefined;
  try {
    current = getFeedback(db, key.userId, key.kuId, key.label);
    global = getFeedbackUpstreamRetryUntil(db);
  } catch {
    global = undefined;
  }
  const fallbackUntil = feedbackCoolingUntil(client);
  const cooling = fallbackUntil > now ? fallbackUntil : null;
  // CAS 未命中（租约已被更新的请求接管）：按当前记录回放，服务级限制（上游 429 / 通道冷却）取较晚截止
  if (!written && current && global !== undefined) {
    const replay = replayBlocked(current, now, global, cooling);
    if (replay) return replay;
  }
  const state = current && global !== undefined ? toPublicFeedbackState(current, now, global) : undefined;
  if (outcome.kind === "rejected") return errorResult(statusForCode(outcome.code), outcome.code, null, now, state);
  // 顶层服务级截止反映全部仍生效的服务限制（刚写入的上游 429 窗口、并发写入的其他窗口、通道路由冷却）；记录自身的截止见投影
  const shared = serviceDeadline(global, cooling, now);
  if (outcome.code === "feedback_upstream_limited") return errorResult(429, outcome.code, shared ?? outcome.nextAttemptAt, now, state);
  // 路由冷却是反馈通道级（service）；没有任何服务级限制的瞬态失败只约束本条记录（label）
  return errorResult(503, outcome.code, shared ?? outcome.nextAttemptAt, now, state, shared !== null ? "service" : "label");
}

/**
 * 提交一条反馈。每次调用最多发起一次真实上游尝试；响应只含本地错误与公开投影。
 * 状态码：400 校验 / 404 不可见或永久不存在 / 409 发送中 / 429 节流 / 503 通道不可用 / 422 上游业务拒绝 / 201 首次落定 / 200 已确认回放
 */
export async function submitFeedback(
  deps: FeedbackDeps, userId: string, itemId: string, label: FeedbackLabel,
): Promise<FeedbackHttpResult> {
  const clock = (): number => deps.now?.() ?? Date.now();
  const now = clock();
  const db = deps.db;

  // 1. 可见性按会话与查询键判断：当前关注或已收藏的情报可反馈，他人私有条目一律 404
  let visible: ReturnType<typeof getItemVisibleToUser>;
  try {
    visible = getItemVisibleToUser(db, userId, itemId);
  } catch {
    return errorResult(503, "feedback_storage_error", null, now);
  }
  if (!visible) return errorResult(404, "not_found", null, now);
  const kuId = visible.ku_id;
  if (!kuId || [...kuId].length > KU_ID_MAX_CODE_POINTS) return errorResult(404, "not_found", null, now);
  if (!USER_ID_PATTERN.test(userId)) {
    log.warn({ reason: "identity_format" }, "反馈用户标识格式异常，已本地拒绝");
    return errorResult(503, "feedback_unavailable", null, now);
  }

  // 反馈通道可用性（未配置 / 路由冷却）只读客户端状态：先于记录回放判定，供回放结果标注服务级作用域
  const { client, coolingUntil } = usableFeedbackClient(deps, now);

  // 2. 已有记录优先回放：已确认的成功、永久拒绝、活动租约与未到期的重试截止
  let globalRetryUntil: number | null = null;
  try {
    globalRetryUntil = getFeedbackUpstreamRetryUntil(db);
    const existing = getFeedback(db, userId, kuId, label);
    if (existing) {
      const replay = replayBlocked(existing, now, globalRetryUntil, coolingUntil);
      if (replay) return replay;
    }
    if (globalRetryUntil !== null && globalRetryUntil > now) {
      // 顶层截止取上游 429 与通道路由冷却中较晚者：两者都是服务级限制，提前放行只会撞上可预见的二次失败
      return errorResult(429, "feedback_upstream_limited", serviceDeadline(globalRetryUntil, coolingUntil, now) ?? globalRetryUntil, now,
        existing ? toPublicFeedbackState(existing, now, globalRetryUntil) : undefined);
    }
  } catch {
    return errorResult(503, "feedback_storage_error", null, now);
  }

  // 3. 未配置 / 处于路由冷却：直接 503，附 retry_at（与仍在生效的上游 429 共享窗口取较晚者）
  if (!client) {
    let state: FeedbackPublicState | undefined;
    try {
      const existing = getFeedback(db, userId, kuId, label);
      state = existing ? toPublicFeedbackState(existing, now, globalRetryUntil) : undefined;
    } catch {
      // 读不到记录时省略投影
    }
    return errorResult(503, "feedback_unavailable", serviceDeadline(globalRetryUntil, coolingUntil, now) ?? coolingUntil, now, state, "service");
  }

  // 4. 原子占位（计数防刷、抢占租约、登记尝试）；payload 只在首次创建时写入
  let kgEntityId: string | null = null;
  try {
    kgEntityId = visible.kind === "direct" ? getEntity(db, visible.target_entity_id)?.kg_entity_id ?? null : null;
  } catch {
    kgEntityId = null;
  }
  const externalId = `ft:v1:${userId}:${createHash("sha256").update(JSON.stringify([kuId, label])).digest("hex")}`;
  const payload: SyncFeedbackSubmitPayload = {
    ku_id: kuId,
    label,
    external_id: externalId,
    ...(kgEntityId && [...kgEntityId].length <= ENTITY_ID_MAX_CODE_POINTS ? { entity_id: kgEntityId } : {}),
    submitted_at: new Date(now).toISOString(),
    source_context: { client: "fin-trace", kind: visible.kind },
  };
  let claim: ReturnType<typeof claimFeedback>;
  try {
    claim = claimFeedback(db, { userId, kuId, label, externalId, payload: JSON.stringify(payload) }, now);
  } catch {
    log.warn({ reason: "claim" }, "反馈占位写入失败");
    return errorResult(503, "feedback_storage_error", null, now);
  }
  if (claim.kind === "rate_limited") {
    return errorResult(429, "feedback_rate_limited", claim.retryAt, now);
  }
  if (claim.kind === "upstream_limited") {
    // 预读到占位之间其他进程写入了上游 429 共享截止：按 429 回放，不访问上游；顶层截止同样合并通道路由冷却
    const state = claim.row ? toPublicFeedbackState(claim.row, now, claim.retryAt) : undefined;
    return errorResult(429, "feedback_upstream_limited", serviceDeadline(claim.retryAt, coolingUntil, now) ?? claim.retryAt, now, state);
  }
  if (claim.kind === "state") {
    const replay = replayBlocked(claim.row, now, globalRetryUntil, coolingUntil);
    if (replay) return replay;
  }
  if (claim.kind !== "claimed") {
    // 记录处于不可回放也无法占位的中间态：只约束本条记录
    return errorResult(503, "feedback_unavailable", now + DEFAULT_RETRY_MS, now, undefined, "label");
  }

  const key: FeedbackLeaseKey = { userId, kuId, label, leaseToken: claim.row.lease_token ?? "" };

  // 5. 单次上游调用。租约与尝试计数沿用发起时刻 now；响应返回后重新取时，429 / 瞬态重试截止按响应时刻计算，
  //    否则请求在途的时间会扣减退避窗口（延迟 1.5s 返回的"等待 1s"若从发起时刻起算会在返回前就已过期）
  try {
    const response = await client.submitFeedback(JSON.parse(claim.row.payload) as SyncFeedbackSubmitPayload);
    const settledAt = clock();
    const accepted: FeedbackHttpResult = { status: 201, body: { feedback: { label, status: "sent", retry_at: null, code: null } }, retryAfterSec: null };
    let written = false;
    try {
      written = completeFeedback(db, key, { kind: "sent", upstreamFeedbackId: response.feedback_id }, settledAt);
    } catch {
      // 存储异常：记录仍为 sending，租约到期后以同一 external_id 重放可得到同一上游记录
    }
    if (written) return accepted;
    // CAS 未命中（租约已被更新的请求接管）：按当前记录回放；上游已以同一 external_id 接受，仍如实返回 201
    const row = getFeedback(db, userId, kuId, label);
    return (row ? replayBlocked(row, settledAt, globalRetryUntil, coolingUntil !== null && coolingUntil > settledAt ? coolingUntil : null) : null) ?? accepted;
  } catch (err) {
    if (err instanceof SyncClientError) {
      return failureFromSyncError(db, key, err, clock(), client);
    }
    // 非 Sync 错误（含本地存储异常）：释放租约并按可重试处理，不泄露细节
    log.warn({ reason: "unexpected" }, "反馈提交出现未预期错误");
    const settledAt = clock();
    try {
      releaseFeedbackLease(db, key, settledAt);
    } catch {
      // 存储异常忽略，租约到期后可重试
    }
    return errorResult(503, "feedback_unavailable", settledAt + DEFAULT_RETRY_MS, settledAt, undefined, "label");
  }
}

/** 情报流 / 详情 / 证据 / 收藏页回显：按已授权返回的 KU 批量映射当前用户的反馈状态；读失败按无记录处理 */
export function feedbackForKus(
  db: IntelligenceDatabase, userId: string, kuIds: readonly string[], now = Date.now(),
): Map<string, FeedbackPublicState[]> {
  const map = new Map<string, FeedbackPublicState[]>();
  const uniq = [...new Set(kuIds.filter(Boolean))];
  if (uniq.length === 0) return map;
  try {
    const global = getFeedbackUpstreamRetryUntil(db);
    for (const row of listFeedbackForKus(db, userId, uniq)) {
      const list = map.get(row.ku_id) ?? [];
      list.push(toPublicFeedbackState(row, now, global));
      map.set(row.ku_id, list);
    }
  } catch {
    return new Map();
  }
  return map;
}
