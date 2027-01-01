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

import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  createSession, getSession, deleteSession, deleteSessionIfOwned, appendChatMessages, updateSession,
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

/** 账号表存在但无法读取 / 解析：写入必须中止，不能把"读不到"当成空表写回 */
export class UserStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserStoreError";
  }
}

/** 读取（查询用）：文件缺失或损坏按空表处理 */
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

/** 写入前的读取：文件存在但读不到 / 解析失败时抛错，由调用方决定如何处理 */
function readStoreForWrite(): StoreShape {
  if (!existsSync(STORE_PATH)) return { users: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(STORE_PATH, "utf-8"));
  } catch (err) {
    throw new UserStoreError(`users.json 无法读取或解析：${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as StoreShape).users)) {
    throw new UserStoreError("users.json 格式无效");
  }
  return parsed as StoreShape;
}

/** 严格查询（删除等写入口的前置检查用）：存储故障抛 UserStoreError，而不是把"读不到"当成"不存在" */
export function getUserStrict(id: string): User | null {
  return readStoreForWrite().users.find((u) => u.id === id) ?? null;
}

/** 严格按邮箱查询（登录用）：存储故障抛 UserStoreError，而不是报"邮箱或密码错误" */
export function findUserByEmailStrict(email: string): User | null {
  const normalized = email.trim().toLowerCase();
  return readStoreForWrite().users.find((u) => u.email === normalized) ?? null;
}

function writeStore(store: StoreShape): void {
  // 任何写入失败（权限 / 磁盘满 / I/O 错误 / 原子替换失败）都归一为 UserStoreError：
  // HTTP 层据此返回可重试的 503 user_store_unavailable，而不是通用 500
  try {
    if (!existsSync(DATA_DIR)) {
      mkdirSync(DATA_DIR, { recursive: true });
    }
    // 先写临时文件再替换：写入失败不会留下半写的账号表，旧文件保持完整
    const tmp = `${STORE_PATH}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(store, null, 2), "utf-8");
      // Windows 下并发读取或杀毒扫描可能短暂占用目标文件，按 EPERM/EBUSY 线性退避重试
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tmp, STORE_PATH);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if ((code === "EPERM" || code === "EBUSY") && attempt < 5) {
            const until = Date.now() + 20 * (attempt + 1);
            while (Date.now() < until) { /* 同步短暂等待，单进程内无其他账号表写入 */ }
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
      const e = err as NodeJS.ErrnoException;
      throw new UserStoreError(`users.json 写入失败：${e?.code ?? ""} ${e?.message ?? err}`.trim());
    }
  } catch (err) {
    if (err instanceof UserStoreError) throw err;
    throw new UserStoreError(`users.json 无法写入：${(err as Error).message}`);
  }
}

/**
 * 账号表的唯一写入口：同步的读-改-写，中间不得有 await。
 * 会话文件等 I/O 必须在调用之前完成——带着读到的整份账号表跨过 await 再写回，会覆盖期间提交的
 * 停用状态、分享失效边界（shares_epoch）以及同一存储里的其他并发更新（包括其他账号的更新）。
 * mutate 返回 false 表示没有状态变化（如额度不足的拒绝、账号不存在），此时不写文件。
 */
function mutateStore(mutate: (store: StoreShape) => boolean | void): void {
  const store = readStoreForWrite();
  if (mutate(store) === false) return;
  writeStore(store);
}

/** 按账号修改：账号不存在时不写入；返回修改后的账号或 null */
function updateUser(id: string, mutate: (user: User) => void): User | null {
  let updated: User | null = null;
  mutateStore((store) => {
    const user = store.users.find((x) => x.id === id);
    if (!user) return false;
    mutate(user);
    updated = user;
    return true;
  });
  return updated;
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
  mutateStore((store) => { store.users.push(user); });
  log.info({ userId: user.id, email }, "新用户注册");
  return user;
}

// ─── 更新（全部经 updateUser / mutateStore 同步读-改-写）───

export function disableUser(id: string, disabled: boolean): User | null {
  const u = updateUser(id, (user) => {
    user.disabled = disabled;
    // 停用即永久淘汰该账号已发出的只读链接：失效边界与 disabled 同一次落盘，
    // 不依赖快照文件的删除结果（文件暂不可读时重新启用也不能让旧链接变回可读）
    if (disabled) user.shares_epoch = randomUUID();
  });
  if (u && disabled) {
    void deleteResearchSharesForOwner(id).catch((err) => log.warn({ err, userId: id }, "清理停用账号的分享快照失败"));
  }
  return u;
}

/** 调整用户额度（admin） */
export function setUserQuota(id: string, newLimit: number): User | null {
  return updateUser(id, (user) => { user.usage_limit = Math.max(0, Math.floor(newLimit)); });
}

/** 重置用户密码（admin）。passwordHash 已是哈希值。 */
export function setUserPassword(id: string, passwordHash: string): User | null {
  const u = updateUser(id, (user) => { user.password_hash = passwordHash; });
  if (u) log.info({ userId: id }, "admin 重置用户密码");
  return u;
}

/** 原子地 +1 使用次数并返回更新后的 user；停用或额度用完时不写入（无状态变化的拒绝不重写账号表） */
export function incrementUserUsage(id: string): User | null {
  let charged: User | null = null;
  mutateStore((store) => {
    const user = store.users.find((x) => x.id === id);
    if (!user || user.disabled || user.usage_count >= user.usage_limit) return false;
    user.usage_count += 1;
    user.last_active_at = new Date().toISOString();
    charged = user;
    return true;
  });
  return charged;
}

// 会话文件写入失败时，只退回本次计数，不覆盖其他会话的并发更新。
export function refundUserUsage(id: string): void {
  mutateStore((store) => {
    const user = store.users.find((x) => x.id === id);
    if (!user || user.usage_count <= 0) return false;
    user.usage_count--;
    return true;
  });
}

/** 非关键的活跃时间戳：账号表暂不可写时只告警 */
export function touchUser(id: string): void {
  try {
    updateUser(id, (user) => { user.last_active_at = new Date().toISOString(); });
  } catch (err) {
    log.warn({ err, userId: id }, "更新活跃时间失败");
  }
}

// ─── 用户会话管理 ───

/**
 * 为用户创建新会话。
 * session 文件写入 owner_id 标记归属。会话文件先落盘，账号表最后同步追加：
 * 不能带着读到的整份账号表跨过文件写入再写回（会覆盖期间提交的停用状态与其他更新）。
 */
export async function createUserSession(userId: string, title?: string): Promise<Session | null> {
  if (!getUser(userId)) return null;
  const session = await createSession(title ?? `会话`, userId);
  let attached: User | null = null;
  try {
    mutateStore((store) => {
      const user = store.users.find((x) => x.id === userId);
      // 等待期间账号被删除：会话不挂到任何账号下
      if (!user) return false;
      if (!user.session_ids.includes(session.id)) user.session_ids.push(session.id);
      attached = user;
      return true;
    });
  } catch (err) {
    // 账号表暂不可读等存储故障：登记失败，删掉刚建的会话文件不留孤儿，再把故障交给 HTTP 层映射为 503
    log.warn({ err, userId, sessionId: session.id }, "账号表不可写，新建会话未登记");
    void deleteSession(session.id).catch(() => {});
    throw err;
  }
  if (!attached) {
    void deleteSession(session.id).catch(() => {});
    return null;
  }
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
 *
 * 归属校验分三种情况（阶段 0B：账号表 session_ids 与会话文件 owner_id 一致，兼容无 owner_id 的旧文件）：
 *   - 会话文件存在：owner_id 明确标记为他人 → 拒绝并保留文件与索引（即使账号索引不一致也不能删别人的文件）
 *   - 会话文件读取 / 解析失败（所有者无法可靠核对）→ 抛 SessionFileError（HTTP 503），文件、索引与分享快照都保留
 *   - 会话文件确实不存在（ENOENT）：只差账号表提交（上次删除在提交前遇到存储故障）→ 允许幂等补提交
 * 文件删除失败（权限 / I/O）同样抛 SessionFileError：不改账号索引，稍后可重试。
 */
export async function deleteUserSession(userId: string, sessionId: string): Promise<boolean> {
  // 前置检查用严格读取：账号表故障要作为存储故障（503）暴露，而不是"会话不存在"
  const u = getUserStrict(userId);
  if (!u) return false;
  const idx = u.session_ids.indexOf(sessionId);
  if (idx === -1) return false;
  // 首个会话（默认会话）不可删除
  if (idx === 0) return false;

  // 严格读取 → 归属校验 → 删除，在同一会话串行操作内完成；只有明确 ENOENT 才走补提交
  const outcome = await deleteSessionIfOwned(sessionId, (session) => ownsSession(u, session));
  if (outcome === "refused") {
    log.warn({ userId, sessionId }, "会话文件归属与账号索引不一致，拒绝删除");
    return false;
  }
  await cleanShares(sessionId);
  // 文件 I/O 之后再从最新的账号表同步移除，不写回等待期间读到的旧表。
  // 若此处遇到存储故障则抛 UserStoreError（HTTP 503）：文件已删，重试删除会幂等地补上账号表的移除
  let removed = false;
  mutateStore((store) => {
    const current = store.users.find((x) => x.id === userId);
    if (!current) return false;
    const at = current.session_ids.indexOf(sessionId);
    // 期间若变成首个会话则保持"首个不可删除"
    if (at <= 0) return false;
    current.session_ids.splice(at, 1);
    removed = true;
    return true;
  });
  return removed;
}

/**
 * 用户级联清理：删除用户及其所有会话与研报分享快照（admin 操作）
 */
export async function deleteUser(userId: string): Promise<{ deleted: boolean; sessions_cleaned: number }> {
  // 前置检查用严格读取：账号表故障要作为存储故障（503）暴露，而不是"用户不存在"
  const u = getUserStrict(userId);
  if (!u) return { deleted: false, sessions_cleaned: 0 };

  let cleaned = 0;
  for (const sid of u.session_ids) {
    // 级联删除同样区分缺失与故障：明确属于他人的文件、读不到 / 解析不了 / 删不掉的文件都跳过并保留；
    // sessions_cleaned 只计本次实际成功移除的文件，已缺失的文件只随账号表一起清理登记
    try {
      const outcome = await deleteSessionIfOwned(sid, (session) => session.owner_id === undefined || session.owner_id === userId);
      if (outcome === "refused") {
        log.warn({ sessionId: sid }, "会话文件归属与账号索引不一致，级联删除跳过");
      } else if (outcome === "removed") {
        cleaned++;
      }
    } catch (err) {
      log.warn({ err, sessionId: sid }, "级联删除会话失败，文件保留");
    }
  }
  try {
    await deleteResearchSharesForOwner(userId);
  } catch (err) {
    log.warn({ err, userId }, "清理用户分享快照失败");
  }
  // 级联 I/O 之后再从最新的账号表同步删除，不覆盖期间其他账号的更新
  let deleted = false;
  mutateStore((store) => {
    const idx = store.users.findIndex((x) => x.id === userId);
    if (idx === -1) return false;
    store.users.splice(idx, 1);
    deleted = true;
    return true;
  });
  if (deleted) log.info({ userId, cleaned }, "用户已删除，级联清理会话");
  return { deleted, sessions_cleaned: cleaned };
}

export { appendChatMessages };
