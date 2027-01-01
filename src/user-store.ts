// 用户账号存储 — JSON 文件存储，仿 share-store.ts 模式
//
// 文件结构: data/users.json
//   { users: User[] }
//
// 与 share-store 的关系:
//   - share-store 的 token 模式保留不动（访客入口 /s/:token）
//   - user-store 是独立的账号体系（注册用户入口 /app）
//   - 两套体系各自维护自己的 session_ids，互不干扰
//   - session 文件通过 owner_id 字段标记归属（user-store 创建时写入）

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  createSession, getSession, deleteSession, appendChatMessages, updateSession,
  archiveSession, restoreSession,
} from "./session-store.js";
import type { Session } from "./session-store.js";
import { runningExplorations } from "./session-runs.js";
import { deleteResearchSharesForOwner, deleteResearchSharesForSession } from "./research-share-store.js";
import { createLogger } from "./logger.js";

const log = createLogger("user-store");

export interface User {
  id: string;
  email: string;             // 唯一，存储时小写化
  password_hash: string;     // scrypt 哈希，格式 "saltHex:hashHex"
  display_name: string;      // 展示名，默认取 email @ 前缀
  usage_limit: number;       // 注册赠送的额度
  usage_count: number;       // 已用次数（跨会话累计）
  session_ids: string[];     // 该用户的会话列表
  created_at: string;
  last_active_at: string | null;
  disabled: boolean;         // admin 可禁用
  /**
   * 分享失效边界：每次停用改写；分享记录创建时快照该值，与当前值不一致即失效。
   * 重新启用不改写，所以旧链接不复活；删除快照只是尽力而为，存储异常不影响停用的撤销结果。
   */
  shares_epoch?: string | null;
}

interface StoreShape {
  users: User[];
}

const DATA_DIR = resolve(process.cwd(), "data");
const STORE_PATH = resolve(DATA_DIR, "users.json");

// ─── 读写（兼容初始化）───

function readStore(): StoreShape {
  try {
    if (existsSync(STORE_PATH)) {
      const raw = readFileSync(STORE_PATH, "utf-8");
      const parsed = JSON.parse(raw) as StoreShape;
      if (!Array.isArray(parsed.users)) return { users: [] };
      return parsed;
    }
  } catch {
    // 文件损坏
  }
  return { users: [] };
}

function writeStore(store: StoreShape): void {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), "utf-8");
}

/** 启动时初始化（index.ts 调用） */
export function migrateUsers(): void {
  if (!existsSync(STORE_PATH)) {
    writeStore({ users: [] });
    log.info("users.json 已初始化");
  }
}

// ─── 查询 ───

export function listUsers(): User[] {
  return readStore().users.sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
  );
}

export function getUser(id: string): User | null {
  return readStore().users.find((u) => u.id === id) ?? null;
}

export function findUserByEmail(email: string): User | null {
  const normalized = email.trim().toLowerCase();
  return readStore().users.find((u) => u.email === normalized) ?? null;
}

// ─── 创建 ───

export interface CreateUserInput {
  email: string;
  password_hash: string;
  display_name?: string;
  usage_limit: number;
}

export function createUser(input: CreateUserInput): User {
  const store = readStore();
  const email = input.email.trim().toLowerCase();
  const now = new Date().toISOString();

  const user: User = {
    id: randomUUID(),
    email,
    password_hash: input.password_hash,
    display_name: input.display_name?.trim() || email.split("@")[0] || "用户",
    usage_limit: Math.max(0, Math.floor(input.usage_limit)),
    usage_count: 0,
    session_ids: [],
    created_at: now,
    last_active_at: null,
    disabled: false,
  };
  store.users.push(user);
  writeStore(store);
  log.info({ userId: user.id, email }, "新用户注册");
  return user;
}

// ─── 更新 ───

export function disableUser(id: string, disabled: boolean): User | null {
  const store = readStore();
  const u = store.users.find((x) => x.id === id);
  if (!u) return null;
  u.disabled = disabled;
  // 停用即永久淘汰该账号已发出的只读链接：失效边界与 disabled 同一次落盘，
  // 不依赖快照文件的删除结果（文件暂不可读时重新启用也不能让旧链接变回可读）
  if (disabled) u.shares_epoch = randomUUID();
  writeStore(store);
  if (disabled) {
    void deleteResearchSharesForOwner(id).catch((err) => log.warn({ err, userId: id }, "清理停用账号的分享快照失败"));
  }
  return u;
}

/** 调整用户额度（admin） */
export function setUserQuota(id: string, newLimit: number): User | null {
  const store = readStore();
  const u = store.users.find((x) => x.id === id);
  if (!u) return null;
  u.usage_limit = Math.max(0, Math.floor(newLimit));
  writeStore(store);
  return u;
}

/** 重置用户密码（admin）。passwordHash 已是哈希值。 */
export function setUserPassword(id: string, passwordHash: string): User | null {
  const store = readStore();
  const u = store.users.find((x) => x.id === id);
  if (!u) return null;
  u.password_hash = passwordHash;
  writeStore(store);
  log.info({ userId: id }, "admin 重置用户密码");
  return u;
}

/** 原子地 +1 使用次数并返回更新后的 user */
export function incrementUserUsage(id: string): User | null {
  const store = readStore();
  const u = store.users.find((x) => x.id === id);
  if (!u || u.disabled || u.usage_count >= u.usage_limit) return null;
  u.usage_count += 1;
  u.last_active_at = new Date().toISOString();
  writeStore(store);
  return u;
}

// 会话文件写入失败时，只退回本次计数，不覆盖其他会话的并发更新。
export function refundUserUsage(id: string): void {
  const store = readStore();
  const record = store.users.find((x) => x.id === id);
  if (!record || record.usage_count <= 0) return;
  record.usage_count--;
  writeStore(store);
}

export function touchUser(id: string): void {
  const store = readStore();
  const u = store.users.find((x) => x.id === id);
  if (!u) return;
  u.last_active_at = new Date().toISOString();
  writeStore(store);
}

// ─── 用户会话管理 ───

/**
 * 为用户创建新会话。
 * session 文件写入 owner_id 标记归属。
 */
export async function createUserSession(userId: string, title?: string): Promise<Session | null> {
  const store = readStore();
  const u = store.users.find((x) => x.id === userId);
  if (!u) return null;

  const session = await createSession(title ?? `会话`, u.id);
  u.session_ids.push(session.id);
  writeStore(store);
  log.info({ userId, sessionId: session.id }, "用户创建新会话");
  return session;
}

/** 用户会话摘要（列表用，不含 messages 全文）；archived / archived_at 为增量字段，旧数据缺省视为未归档 */
export interface UserSessionSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  archived?: boolean;
  archived_at?: string;
}

/** 会话是否归本人所有：session_ids 成员，且 owner_id 未标记为他人（无 owner_id 的旧会话按成员资格兼容） */
function ownsSession(user: User, session: Session): boolean {
  if (!user.session_ids.includes(session.id)) return false;
  return session.owner_id === undefined || session.owner_id === user.id;
}

/**
 * 获取用户的会话摘要（不含 messages 全文）。
 * 按本人 session_ids 遍历，并按归档状态分 active / archived；缺省只返回活动会话。
 */
export async function listUserSessions(userId: string, filter: { archived?: boolean } = {}): Promise<UserSessionSummary[]> {
  const u = getUser(userId);
  if (!u) return [];

  const wantArchived = filter.archived === true;
  const result: UserSessionSummary[] = [];
  for (const sid of u.session_ids) {
    const s = await getSession(sid);
    if (!s || !ownsSession(u, s)) continue;
    if ((s.archived === true) !== wantArchived) continue;
    result.push({
      id: s.id,
      title: s.title,
      created_at: s.created_at,
      updated_at: s.updated_at,
      message_count: (s.messages ?? []).length,
      ...(s.archived === true ? { archived: true, archived_at: s.archived_at } : {}),
    });
  }
  return result.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
}

/**
 * 获取用户指定会话（校验归属）
 */
export async function getUserSession(userId: string, sessionId: string): Promise<Session | null> {
  const u = getUser(userId);
  if (!u || !u.session_ids.includes(sessionId)) return null;
  const session = await getSession(sessionId);
  if (!session || !ownsSession(u, session)) return null;
  return session;
}

/**
 * 重命名用户指定会话（校验归属）。标题去首尾空白，1–80 字符，非法则拒绝。
 * 手动命名（包括恰好等于旧默认标题的文本）写入显式标题标志，之后不再被自动标题覆盖。
 */
export async function renameUserSession(userId: string, sessionId: string, title: string): Promise<boolean> {
  const trimmed = typeof title === "string" ? title.trim() : "";
  if (!trimmed || trimmed.length > 80) return false;
  if (!getUser(userId)?.session_ids.includes(sessionId)) return false;
  const session = await updateSession(sessionId, { title: trimmed, title_explicit: true });
  return !!session;
}

export type ArchiveResult = "archived" | "missing" | "running" | "already";

/** 归档本人会话：运行中的调查不能归档（409），其余幂等。归档不影响既有公开链接与账本。 */
export async function archiveUserSession(userId: string, sessionId: string): Promise<ArchiveResult> {
  const u = getUser(userId);
  if (!u || !u.session_ids.includes(sessionId)) return "missing";
  const session = await getSession(sessionId);
  if (!session || !ownsSession(u, session)) return "missing";
  if (runningExplorations.has(sessionId)) return "running";
  if (session.archived === true) return "already";
  return (await archiveSession(sessionId)) ? "archived" : "missing";
}

export type RestoreResult = "restored" | "missing" | "already";

/** 恢复本人归档会话：相同会话 ID、历史消息与报告地址可用；未归档时幂等。 */
export async function restoreUserSession(userId: string, sessionId: string): Promise<RestoreResult> {
  const u = getUser(userId);
  if (!u || !u.session_ids.includes(sessionId)) return "missing";
  const session = await getSession(sessionId);
  if (!session || !ownsSession(u, session)) return "missing";
  if (session.archived !== true) return "already";
  return (await restoreSession(sessionId)) ? "restored" : "missing";
}

/** 删除会话时清理其分享快照（清理失败只告警，公开读取仍因来源消失而关闭） */
async function cleanShares(sessionId: string): Promise<void> {
  try {
    await deleteResearchSharesForSession(sessionId);
  } catch (err) {
    log.warn({ err, sessionId }, "清理会话分享快照失败");
  }
}

/**
 * 删除用户指定会话。
 * 用户至少保留 1 个会话（首个不可删，与 ShareView 行为一致）。
 */
export async function deleteUserSession(userId: string, sessionId: string): Promise<boolean> {
  const store = readStore();
  const u = store.users.find((x) => x.id === userId);
  if (!u) return false;
  const idx = u.session_ids.indexOf(sessionId);
  if (idx === -1) return false;
  // 首个会话（默认会话）不可删除
  if (idx === 0) return false;

  try {
    await deleteSession(sessionId);
  } catch (err) {
    log.warn({ err, userId, sessionId }, "删除会话文件失败");
  }
  await cleanShares(sessionId);
  u.session_ids.splice(idx, 1);
  writeStore(store);
  return true;
}

/**
 * 用户级联清理：删除用户及其所有会话与研报分享快照（admin 操作）
 */
export async function deleteUser(userId: string): Promise<{ deleted: boolean; sessions_cleaned: number }> {
  const store = readStore();
  const idx = store.users.findIndex((u) => u.id === userId);
  if (idx === -1) return { deleted: false, sessions_cleaned: 0 };

  const u = store.users[idx];
  let cleaned = 0;
  for (const sid of u.session_ids) {
    try {
      const ok = await deleteSession(sid);
      if (ok) cleaned++;
    } catch (err) {
      log.warn({ err, sessionId: sid }, "级联删除会话失败");
    }
  }
  try {
    await deleteResearchSharesForOwner(userId);
  } catch (err) {
    log.warn({ err, userId }, "清理用户分享快照失败");
  }
  store.users.splice(idx, 1);
  writeStore(store);
  log.info({ userId, cleaned }, "用户已删除，级联清理会话");
  return { deleted: true, sessions_cleaned: cleaned };
}

export { appendChatMessages };
