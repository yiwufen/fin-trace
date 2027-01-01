// 账号体系路由 handler — 挂载在 /api/account/*
//
// 与现有体系的关系:
//   - /api/public/* （访客 token 模式）保留不动
//   - admin 门禁（/api/sessions* 等）保留不动
//   - 本模块走独立命名空间，插入在 admin 门禁之前（免 admin 鉴权）
//
// 鉴权: 用户 cookie "fin-trace-user" → 内存会话 token → userId → User
// 用户会话端点（sessions/*）额外校验会话归属

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  findUserByEmail, findUserByEmailStrict, getUser, getUserStrict, createUser, listUsers,
  incrementUserUsage, refundUserUsage, disableUser, setUserQuota, deleteUser,
  createUserSession, listUserSessions, getUserSession, deleteUserSession, renameUserSession,
  archiveUserSession, restoreUserSession, UserStoreError,
  type User,
} from "./user-store.js";
import { SessionFileError } from "./session-store.js";
import { hashPassword, verifyPassword, validatePasswordStrength } from "./auth/password.js";
import {
  createSessionToken, getUserIdFromToken, revokeSessionToken, revokeAllUserSessions,
  USER_COOKIE_NAME,
} from "./auth/session.js";
import { getCookie, setCookie, clearCookie, isProductionSecure } from "./auth/cookies.js";
import { readSettings } from "./settings-store.js";
import { createLogger } from "./logger.js";
import { handleIntelligenceRequest } from "./intelligence/handler.js";
import { getIntelligence } from "./intelligence/index.js";
import { handleResearchShareManage } from "./research-share-handler.js";

// 从 api.ts 复用的工具
import { sendJSON, readBody, CORS_HEADERS, handleChat, handleCancel, handleSSE, currentTurn, isExplorationRunning } from "./api.js";

const log = createLogger("account");

/**
 * 账号表存储故障 → 可处理的 503 响应（服务继续运行，旧文件不被改写）。
 * 写入口捕获到异常后调用；返回 true 表示已响应。
 */
function replyStoreError(res: ServerResponse, err: unknown): boolean {
  if (!(err instanceof UserStoreError)) return false;
  log.warn({ err: err.message }, "账号存储不可用，账号写操作未提交");
  sendJSON(res, 503, { error: "账号存储不可用，请稍后再试", code: "user_store_unavailable" });
  return true;
}
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 天，与 auth/session.ts 的 TTL 一致

// ─── 简易 IP 限流（防爆破，验证期内存计数）───
const ipHits = new Map<string, { count: number; reset: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 分钟窗口
const RATE_LIMIT_MAX = 10; // 每窗口每 IP 最多 10 次注册/登录

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  let entry = ipHits.get(ip);
  if (!entry || entry.reset < now) {
    entry = { count: 0, reset: now + RATE_LIMIT_WINDOW };
    ipHits.set(ip, entry);
  }
  entry.count++;
  return entry.count <= RATE_LIMIT_MAX;
}

function getClientIp(req: IncomingMessage): string {
  return (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
}

// ─── 鉴权辅助 ───

/** 从请求中解析已登录用户。未登录返回 null；账号表存储故障抛 UserStoreError（由分发层映射为 503） */
export function requireUser(req: IncomingMessage): User | null {
  const token = getCookie(req, USER_COOKIE_NAME);
  if (!token) return null;
  const userId = getUserIdFromToken(token);
  if (!userId) return null;
  const user = getUserStrict(userId);
  if (!user || user.disabled) return null;
  return user;
}

/** 脱敏用户信息（不含 password_hash） */
export function publicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    usage_limit: user.usage_limit,
    usage_count: user.usage_count,
    remaining: Math.max(0, user.usage_limit - user.usage_count),
    created_at: user.created_at,
  };
}

function setUserCookie(res: ServerResponse, token: string): void {
  setCookie(res, USER_COOKIE_NAME, token, {
    maxAge: SESSION_TTL_SECONDS,
    secure: isProductionSecure(),
  });
}

// ─── 主分发 ───

export async function handleAccount(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? "/";
  const path = url.split("?")[0];

  // ─── 无需登录的端点 ───

  // POST /api/account/register
  if (path === "/api/account/register" && req.method === "POST") {
    await handleRegister(req, res);
    return;
  }

  // POST /api/account/login
  if (path === "/api/account/login" && req.method === "POST") {
    await handleLogin(req, res);
    return;
  }

  // GET /api/account/config — 注册页前置信息（是否开放注册、是否需邀请码）
  if (path === "/api/account/config" && req.method === "GET") {
    const web = readSettings().web ?? {};
    sendJSON(res, 200, {
      registration_enabled: web.user_registration_enabled !== false,
      invite_code_required: Array.isArray(web.invite_codes) && web.invite_codes.length > 0,
    });
    return;
  }

  // ─── 以下端点需登录 ───
  let user: User | null;
  try {
    user = requireUser(req);
  } catch (err) {
    // 账号表故障按存储故障（503）暴露，而不是误导客户端"会话已过期"去登出
    if (replyStoreError(res, err)) return;
    throw err;
  }
  if (!user) {
    sendJSON(res, 401, { error: "未登录或会话已过期" });
    return;
  }

  // POST /api/account/logout
  if (path === "/api/account/logout" && req.method === "POST") {
    const token = getCookie(req, USER_COOKIE_NAME);
    if (token) revokeSessionToken(token);
    clearCookie(res, USER_COOKIE_NAME);
    sendJSON(res, 200, { ok: true });
    return;
  }

  // GET /api/account/me
  if (path === "/api/account/me" && req.method === "GET") {
    // 只含活动会话；归档列表经 GET /sessions?archived=1 单独读取
    const sessions = await listUserSessions(user.id);
    const intelligence = getIntelligence();
    sendJSON(res, 200, {
      user: publicUser(user),
      sessions,
      intelligence_enabled: !!intelligence?.available,
      intelligence_indirect: !!intelligence?.available && intelligence.config.indirect_enabled,
    });
    return;
  }

  // ─── 用户会话管理 ───

  // GET /api/account/sessions — 列表（缺省只含活动会话；?archived=1 为归档列表）
  const sessionsListMatch = path === "/api/account/sessions";
  if (sessionsListMatch && req.method === "GET") {
    const archived = new URL(url, "http://localhost").searchParams.get("archived") === "1";
    const sessions = await listUserSessions(user.id, { archived });
    res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(sessions));
    return;
  }

  // POST /api/account/sessions — 创建
  if (sessionsListMatch && req.method === "POST") {
    const body = await readBody(req);
    const { title } = JSON.parse(body || "{}");
    let session;
    try {
      session = await createUserSession(user.id, typeof title === "string" ? title : undefined);
    } catch (err) {
      if (replyStoreError(res, err)) return;
      throw err;
    }
    if (!session) {
      sendJSON(res, 500, { error: "创建会话失败" });
      return;
    }
    res.writeHead(201, { ...CORS_HEADERS, "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: session.id, title: session.title, created_at: session.created_at }));
    return;
  }

  // /api/account/sessions/:id/* — 需校验归属
  const sessionMatch = path.match(/^\/api\/account\/sessions\/([^/]+)(?:\/(.+))?$/);
  if (sessionMatch) {
    const sessionId = sessionMatch[1];
    const sub = sessionMatch[2]; // messages | chat | stream | status | undefined

    // DELETE /api/account/sessions/:id — 删除会话（首个不可删）
    // 归属校验与补提交都在 deleteUserSession 内完成：文件存在时按 owner_id 校验，文件已不存在时只差账号表
    // 提交（存储故障 503 后的重试）——所以不经过下面"会话文件必须存在"的归属校验
    if (!sub && req.method === "DELETE") {
      let ok: boolean;
      try {
        ok = await deleteUserSession(user.id, sessionId);
      } catch (err) {
        // 账号表故障：会话文件可能已删而账号表未提交，503 让客户端稍后重试（重试幂等）
        if (replyStoreError(res, err)) return;
        // 会话文件删不掉（权限 / I/O）：账号索引未改、文件仍在，明确告知可重试
        if (err instanceof SessionFileError) {
          log.warn({ err: err.message, sessionId }, "会话文件暂无法删除，账号索引保持不变");
          sendJSON(res, 503, { error: "会话文件暂无法删除，请稍后重试", code: "session_file_unavailable" });
          return;
        }
        throw err;
      }
      if (!ok) {
        sendJSON(res, 404, { error: "会话不存在或不可删除" });
        return;
      }
      sendJSON(res, 200, { ok: true });
      return;
    }

    // 归属校验
    const owned = await getUserSession(user.id, sessionId);
    if (!owned) {
      sendJSON(res, 404, { error: "会话不存在" });
      return;
    }
    // 交给会话端点处理（阶段 3 实现，此处先占位）
    await handleSessionAction(req, res, user, sessionId, sub);
    return;
  }

  if (await handleIntelligenceRequest(req, res, user.id)) return;
  sendJSON(res, 404, { error: "Not found" });
}

// ─── 注册 ───

async function handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    sendJSON(res, 429, { error: "请求过于频繁，请稍后再试" });
    return;
  }

  const web = readSettings().web ?? {};
  if (web.user_registration_enabled === false) {
    sendJSON(res, 403, { error: "注册已关闭" });
    return;
  }

  const body = await readBody(req);
  const { email, password, invite_code, display_name } = JSON.parse(body || "{}");

  // 基础校验
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    sendJSON(res, 400, { error: "邮箱格式不正确" });
    return;
  }
  if (typeof password !== "string") {
    sendJSON(res, 400, { error: "密码必填" });
    return;
  }
  const pwdError = validatePasswordStrength(password);
  if (pwdError) {
    sendJSON(res, 400, { error: pwdError });
    return;
  }

  // 邀请码校验（配置了 invite_codes 才校验）
  if (Array.isArray(web.invite_codes) && web.invite_codes.length > 0) {
    if (typeof invite_code !== "string" || !web.invite_codes.includes(invite_code.trim())) {
      sendJSON(res, 403, { error: "邀请码无效" });
      return;
    }
  }

  // 邮箱唯一性
  if (findUserByEmail(email)) {
    sendJSON(res, 409, { error: "该邮箱已注册" });
    return;
  }

  // 创建用户
  const quota = web.user_signup_quota ?? 20;
  const passwordHash = await hashPassword(password);
  let user: User;
  try {
    user = createUser({
      email,
      password_hash: passwordHash,
      display_name: typeof display_name === "string" ? display_name : undefined,
      usage_limit: quota,
    });
  } catch (err) {
    // 账号表故障：注册未提交，不能让异常越过 HTTP 回调
    if (replyStoreError(res, err)) return;
    throw err;
  }

  // 下发会话 token
  const token = createSessionToken(user.id);
  setUserCookie(res, token);

  log.info({ userId: user.id, email: user.email, ip }, "用户注册成功");
  sendJSON(res, 201, { user: publicUser(user) });
}

// ─── 登录 ───

async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    sendJSON(res, 429, { error: "请求过于频繁，请稍后再试" });
    return;
  }

  const body = await readBody(req);
  const { email, password } = JSON.parse(body || "{}");

  if (typeof email !== "string" || typeof password !== "string") {
    sendJSON(res, 400, { error: "邮箱和密码必填" });
    return;
  }

  let user: User | null;
  try {
    user = findUserByEmailStrict(email);
  } catch (err) {
    if (replyStoreError(res, err)) return;
    throw err;
  }
  if (!user) {
    sendJSON(res, 401, { error: "邮箱或密码错误" });
    return;
  }
  if (user.disabled) {
    sendJSON(res, 403, { error: "账号已被禁用" });
    return;
  }

  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    sendJSON(res, 401, { error: "邮箱或密码错误" });
    return;
  }

  // 下发会话 token
  const token = createSessionToken(user.id);
  setUserCookie(res, token);

  log.info({ userId: user.id, email: user.email, ip }, "用户登录成功");
  sendJSON(res, 200, { user: publicUser(user) });
}

// ─── 会话端点（messages / chat / stream / status / delete）───

async function handleSessionAction(
  req: IncomingMessage,
  res: ServerResponse,
  user: User,
  sessionId: string,
  sub: string | undefined,
): Promise<void> {
  // POST /api/account/sessions/:id/archive — 归档（幂等；运行中的调查返回 409，任务结束后再归档）
  if (sub === "archive" && req.method === "POST") {
    const result = await archiveUserSession(user.id, sessionId);
    if (result === "missing") {
      sendJSON(res, 404, { error: "会话不存在" });
      return;
    }
    if (result === "running") {
      sendJSON(res, 409, { error: "会话仍有调查在进行，请等待任务结束后再归档", code: "session_running" });
      return;
    }
    sendJSON(res, 200, { archived: true, already: result === "already" });
    return;
  }

  // POST /api/account/sessions/:id/restore — 恢复归档（幂等）
  if (sub === "restore" && req.method === "POST") {
    const result = await restoreUserSession(user.id, sessionId);
    if (result === "missing") {
      sendJSON(res, 404, { error: "会话不存在" });
      return;
    }
    sendJSON(res, 200, { restored: true, already: result === "already" });
    return;
  }

  // /api/account/sessions/:id/reports/:reportId/share — 研报只读分享管理（GET 状态/预览、POST 创建/换链、DELETE 撤销）
  const shareMatch = sub?.match(/^reports\/([^/]+)\/share$/);
  if (shareMatch) {
    await handleResearchShareManage(req, res, user, sessionId, decodeURIComponent(shareMatch[1]), req.url ?? "/");
    return;
  }

  // GET /api/account/sessions/:id/messages — 获取会话消息
  if (sub === "messages" && req.method === "GET") {
    const session = await getUserSession(user.id, sessionId);
    if (!session) {
      sendJSON(res, 404, { error: "会话不存在" });
      return;
    }
    sendJSON(res, 200, {
      messages: session.messages ?? [],
      processing: isExplorationRunning(sessionId),
      turn_id: currentTurn(sessionId),
    });
    return;
  }

  if (sub === "cancel" && req.method === "POST") return handleCancel(sessionId, res, req);

  // POST /api/account/sessions/:id/chat — 发送消息（配额检查 + 复用 handleChat）
  if (sub === "chat" && req.method === "POST") {
    // 必须先识别重试，额度用尽时仍允许取回已付费的结果。
    // 预读取 body 并注入（handleChat 支持从 _preReadBody 读取，避免重复消费流）
    const body = await readBody(req);
    (req as unknown as Record<string, unknown>)._preReadBody = body;
    // 复用核心聊天逻辑（防并发、SSE 广播、断线恢复 buffer 全部共用）
    await handleChat(sessionId, req, res, () => incrementUserUsage(user.id) ? () => refundUserUsage(user.id) : null);
    return;
  }

  // GET /api/account/sessions/:id/stream — SSE（复用 handleSSE，断线重连 buffer 自动重放）
  if (sub === "stream" && req.method === "GET") {
    handleSSE(sessionId, req, res);
    return;
  }

  // GET /api/account/sessions/:id/status — 断线恢复状态查询
  if (sub === "status" && req.method === "GET") {
    sendJSON(res, 200, { running: isExplorationRunning(sessionId), turn_id: currentTurn(sessionId) });
    return;
  }

  // PATCH /api/account/sessions/:id — 重命名（情报页"深入调查"复用空会话时使用；归属已在上层校验）
  // 手动命名写入显式标题标志，之后首条提问不再覆盖标题
  if (!sub && req.method === "PATCH") {
    const body = await readBody(req);
    let title: unknown;
    try { title = JSON.parse(body || "{}").title; } catch { title = undefined; }
    const ok = await renameUserSession(user.id, sessionId, typeof title === "string" ? title : "");
    if (!ok) {
      sendJSON(res, 400, { error: "标题无效（需 1–80 字符）或会话不可修改" });
      return;
    }
    sendJSON(res, 200, { ok: true });
    return;
  }

  // GET /api/account/sessions/:id — 会话详情
  if (!sub && req.method === "GET") {
    const session = await getUserSession(user.id, sessionId);
    if (!session) {
      sendJSON(res, 404, { error: "会话不存在" });
      return;
    }
    res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json" });
    res.end(JSON.stringify(session));
    return;
  }

  sendJSON(res, 404, { error: "Not found" });
}
