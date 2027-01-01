import { cancelSession } from "./session-runs.js";
// 会话持久化 — JSON 文件存储 — 对应 design-docs/frontend-design.md 第四节
//
// 文件结构: data/sessions/<uuid>.json
// 每个文件包含 Session 完整数据（含 ExplorationState 序列化）

import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Finding, EventThread, StepEvent, SerializedState } from "./agent/state.js";
import type { ExplorationOutput } from "./agent/state.js";
import type { ChatMessage } from "./chat/types.js";

// ─── 数据结构 ───

export interface Session {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  explorations: Exploration[];
  messages: ChatMessage[];
  /** 归属用户 ID（用户会话有值；旧数据/管理端会话无此字段） */
  owner_id?: string;
  /** 归档标记（旧数据无此字段视为未归档，向后兼容） */
  archived?: boolean;
  /** 归档时间（ISO） */
  archived_at?: string;
  /** 所有者手动设置过标题（含恰好等于旧默认名的文本）；为 true 时不再自动改标题 */
  title_explicit?: boolean;
}

export interface Exploration {
  id: string;
  goal: string;
  seed_entities: string[];
  max_depth: number;
  status: "running" | "completed" | "error" | "cancelled";
  output: ExplorationOutput | null;
  steps: StepSnapshot[];
  started_at: string;
  completed_at: string | null;
  serialized_state: SerializedState | null;
}

// 步骤快照 — 从 StepEvent 提取前端需要的子集
export interface StepSnapshot {
  step: number;
  phase: "EXPLORING" | "FINALIZE";
  decision?: string;
  tools_used?: string[];
  new_entities?: string[];
  new_findings_count?: number;
  total_findings?: number;
  total_entities?: number;
  total_events?: number;
}

// ─── 文件路径 ───

const DATA_DIR = join(process.cwd(), "data", "sessions");

function sessionPath(id: string): string {
  return join(DATA_DIR, `${id}.json`);
}

async function ensureDir(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
}

// ─── CRUD ───

export async function createSession(title?: string, ownerId?: string): Promise<Session> {
  await ensureDir();
  const session: Session = {
    id: randomUUID(),
    title: title ?? "新会话",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    explorations: [],
    messages: [],
  };
  if (ownerId) session.owner_id = ownerId;
  await writeFile(sessionPath(session.id), JSON.stringify(session, null, 2), "utf-8");
  return session;
}

// 同一会话的读改写和删除串行化。失败只影响当前操作，后续操作仍可继续。
const pending = new Map<string, Promise<void>>();

function ordered<T>(id: string, action: () => Promise<T>): Promise<T> {
  const result = (pending.get(id) ?? Promise.resolve()).then(action);
  const tail = result.then(() => {}, () => {});
  pending.set(id, tail);
  void tail.then(() => { if (pending.get(id) === tail) pending.delete(id); });
  return result;
}

export function getSession(id: string): Promise<Session | null> {
  return ordered(id, () => readSession(id));
}

export function addExploration(id: string, exploration: Exploration) {
  return ordered(id, async () => {
    const session = await readSession(id);
    if (!session) return false;
    session.explorations.push(exploration);
    await writeFile(sessionPath(id), JSON.stringify(session, null, 2), "utf-8");
    return true;
  });
}

export function markCancelled(id: string, explorationId: string) {
  return ordered(id, async () => {
    const session = await readSession(id);
    const item = session?.explorations.find((e) => e.id === explorationId);
    if (!item || !session) return;
    item.status = "cancelled";
    session.updated_at = item.completed_at = new Date().toISOString();
    await writeFile(sessionPath(id), JSON.stringify(session, null, 2), "utf-8");
  });
}

async function readSession(id: string): Promise<Session | null> {
  try {
    const raw = await readFile(sessionPath(id), "utf-8");
    const session = JSON.parse(raw) as Session;
    if (!session.messages) session.messages = [];
    return session;
  } catch {
    return null;
  }
}

export interface SessionSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  explorations: Exploration[];
  owner_id?: string;
  archived?: boolean;
  archived_at?: string;
}

/**
 * 列出会话摘要。
 * @param ownerId 可选，按归属过滤。传 undefined 返回全部（管理端用）。
 *                旧数据无 owner_id 字段，ownerId 过滤时会被排除（视为无主）。
 */
export async function listSessions(ownerId?: string): Promise<SessionSummary[]> {
  await ensureDir();
  const files = await readdir(DATA_DIR);
  const sessions: SessionSummary[] = [];

  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(DATA_DIR, file), "utf-8");
      const s = JSON.parse(raw) as Session;
      // 归档会话不在默认列表中（归档模型：隐藏但可恢复）
      if (s.archived === true) continue;
      // 按归属过滤
      if (ownerId !== undefined && s.owner_id !== ownerId) continue;
      sessions.push({
        id: s.id,
        title: s.title,
        created_at: s.created_at,
        updated_at: s.updated_at,
        explorations: s.explorations,
        owner_id: s.owner_id,
      });
    } catch {
      // 跳过损坏文件
    }
  }

  return sessions.sort(
    (a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
  );
}

export async function updateSession(
  id: string,
  patch: Partial<Pick<Session, "title" | "title_explicit">>,
): Promise<Session | null> {
  return ordered(id, async () => {
    const session = await readSession(id);
    if (!session) return null;

    if (patch.title !== undefined) session.title = patch.title;
    if (patch.title_explicit !== undefined) session.title_explicit = patch.title_explicit;
    session.updated_at = new Date().toISOString();

    await writeFile(sessionPath(id), JSON.stringify(session, null, 2), "utf-8");
    return session;
  });
}

export async function deleteSession(id: string): Promise<boolean> {
  cancelSession(id);
  return ordered(id, async () => {
    try {
      await unlink(sessionPath(id));
      return true;
    } catch {
      return false;
    }
  });
}

/** 会话文件读取 / 解析 / 删除失败（权限、I/O 等）：调用方应保留文件与账号索引并允许重试 */
export class SessionFileError extends Error {
  constructor(message: string, readonly cause: unknown) {
    super(message);
    this.name = "SessionFileError";
  }
}

function isENOENT(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * 严格读取会话记录：只有文件确实不存在（ENOENT）才返回 null；读取失败、JSON 解析失败或记录结构无效
 * （所有者与归属无法可靠核对）都抛 SessionFileError，调用方必须保留数据。
 * 合法旧格式（缺 owner_id、缺 messages）仍然接受；但必须是对象、id 与文件名一致、owner_id 若存在必须是字符串。
 */
async function readSessionStrict(id: string): Promise<Session | null> {
  let raw: string;
  try {
    raw = await readFile(sessionPath(id), "utf-8");
  } catch (err) {
    if (isENOENT(err)) return null;
    throw new SessionFileError(`会话文件读取失败：${(err as Error).message}`, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SessionFileError(`会话文件解析失败：${(err as Error).message}`, err);
  }
  const invalid = (reason: string): SessionFileError => new SessionFileError(`会话文件格式无效：${reason}`, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid("不是会话对象");
  const session = parsed as Partial<Session>;
  if (typeof session.id !== "string" || session.id !== id) throw invalid("id 与文件名不一致");
  if (session.owner_id !== undefined && typeof session.owner_id !== "string") throw invalid("owner_id 类型错误");
  if (session.explorations !== undefined && !Array.isArray(session.explorations)) throw invalid("explorations 类型错误");
  if (session.messages !== undefined && !Array.isArray(session.messages)) throw invalid("messages 类型错误");
  return session as Session;
}

async function unlinkSessionFile(id: string): Promise<boolean> {
  try {
    await unlink(sessionPath(id));
    return true;
  } catch (err) {
    if (isENOENT(err)) return false;
    throw new SessionFileError(`会话文件删除失败：${(err as Error).message}`, err);
  }
}

/**
 * 严格删除会话文件（admin 等无需核对归属的入口）：记录结构必须有效；
 * 只有文件本就不存在才返回 false，其他读取 / 解析 / unlink 失败抛 SessionFileError，不能当成"已删除"。
 * 确认是有效记录、即将删除时才取消该会话正在运行的任务。
 */
export async function deleteSessionStrict(id: string): Promise<boolean> {
  return ordered(id, async () => {
    const session = await readSessionStrict(id);
    if (!session) return false;
    cancelSession(id);
    return unlinkSessionFile(id);
  });
}

export type OwnedDeleteOutcome = "removed" | "missing" | "refused";

/**
 * 在会话的串行队列里一次完成：严格读取 → 归属校验 → 删除文件。
 *   - "missing"：只有读取明确返回 ENOENT 才算文件不存在，调用方可据此补交账号索引（上次删除在提交前被打断）
 *   - "refused"：文件存在且有效但不归调用方所有（owner_id 明确为他人），文件与运行中的任务都保留
 *   - 读取失败、解析失败、记录结构无效（所有者无法可靠核对）或 unlink 失败：抛 SessionFileError，文件与索引都保留
 * 只有确认归属、即将删除时才取消正在运行的调查；被拒绝的删除不影响运行中的任务。
 */
export async function deleteSessionIfOwned(id: string, owns: (session: Session) => boolean): Promise<OwnedDeleteOutcome> {
  return ordered(id, async () => {
    const session = await readSessionStrict(id);
    if (!session) return "missing";
    if (!owns(session)) return "refused";
    cancelSession(id);
    return (await unlinkSessionFile(id)) ? "removed" : "missing";
  });
}

// ─── 归档 / 恢复 ───

/**
 * 归档会话：写入 archived 标记与时间戳，持久化到会话 JSON 文件。
 * 幂等：重复归档返回 true。会话不存在返回 false。
 */
export async function archiveSession(id: string): Promise<boolean> {
  return ordered(id, async () => {
    const session = await readSession(id);
    if (!session) return false;
    session.archived = true;
    session.archived_at = session.archived_at ?? new Date().toISOString();
    await writeFile(sessionPath(id), JSON.stringify(session, null, 2), "utf-8");
    return true;
  });
}

/**
 * 恢复归档会话：清除归档标记，回到默认会话列表。
 * 幂等：未归档会话恢复同样返回 true。会话不存在返回 false。
 */
export async function restoreSession(id: string): Promise<boolean> {
  return ordered(id, async () => {
    const session = await readSession(id);
    if (!session) return false;
    delete session.archived;
    delete session.archived_at;
    session.updated_at = new Date().toISOString();
    await writeFile(sessionPath(id), JSON.stringify(session, null, 2), "utf-8");
    return true;
  });
}

/** 归档会话摘要（归档列表用，不含探索记录） */
export interface ArchivedSessionSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  archived_at?: string;
  owner_id?: string;
}

/**
 * 列出已归档会话摘要，按 archived_at 倒序。
 * @param ownerId 可选，按归属过滤；undefined 返回全部（管理端用）。
 */
export async function listArchivedSessions(ownerId?: string): Promise<ArchivedSessionSummary[]> {
  await ensureDir();
  const files = await readdir(DATA_DIR);
  const sessions: ArchivedSessionSummary[] = [];

  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(DATA_DIR, file), "utf-8");
      const s = JSON.parse(raw) as Session;
      if (s.archived !== true) continue;
      if (ownerId !== undefined && s.owner_id !== ownerId) continue;
      sessions.push({
        id: s.id,
        title: s.title,
        created_at: s.created_at,
        updated_at: s.updated_at,
        archived_at: s.archived_at,
        owner_id: s.owner_id,
      });
    } catch {
      // 跳过损坏文件
    }
  }

  return sessions.sort(
    (a, b) =>
      new Date(b.archived_at ?? b.updated_at).getTime() -
      new Date(a.archived_at ?? a.updated_at).getTime(),
  );
}

// ─── 对话消息操作 ───

export async function appendChatMessages(
  sessionId: string,
  newMessages: ChatMessage[],
  requiredTurn?: string,
): Promise<void> {
  return ordered(sessionId, async () => {
    const session = await readSession(sessionId);
    if (!session) return;

    if (requiredTurn && !session.messages.some((m) => m.turn_id === requiredTurn)) return;
    session.messages.push(...newMessages);
    session.updated_at = new Date().toISOString();
    await writeFile(sessionPath(sessionId), JSON.stringify(session, null, 2), "utf-8");
  });
}

// 只返回同一会话、同一逻辑请求的历史，不能包含下一轮。
export function previousChat(messages: ChatMessage[], requestId: string, content: string) {
  const start = messages.findIndex((m) => (m.request_id ?? m.turn_id) === requestId);
  if (start < 0) return;
  const first = messages[start];
  if (first.content !== content) return "conflict" as const;
  // 同一轮的回复也带相同 turn_id：结束点是下一轮（不同 turn_id）的首条消息，与客户端切片规则一致
  const turnId = first.turn_id;
  const end = messages.findIndex((m, i) => i > start && !!m.turn_id && m.turn_id !== turnId);
  const through = end < 0 ? messages : messages.slice(0, end);
  if (through.length === start + 1) return "pending" as const;
  return { status: "replayed", turn_id: first.turn_id, messages: through };
}

// 在注册运行实例的同一调用栈入队，后到的停止记录不能抢在用户消息之前。
export function beginChat(id: string, message: ChatMessage, reserve?: () => (() => void) | null) {
  return ordered(id, async () => {
    const session = await readSession(id);
    if (!session) return "missing" as const;
    // 已付费请求的重放/挂起仍按原顺序处理（只读历史，不新增扣次）
    if (message.request_id) {
      const previous = previousChat(session.messages, message.request_id, String(message.content));
      if (previous) return previous;
    }
    // 归档会话只读：在扣额与提问落盘之前识别，避免归档期间仍产生付费请求
    if (session.archived === true) return "archived" as const;
    // 与扣额、提问落盘共用串行队列，避免查重后另一请求抢先接单。
    const refund = reserve?.();
    if (refund === null) return "exhausted" as const;
    const history = session.messages.slice();
    // 只有未手动命名的会话才自动取首条提问作标题
    if (!session.title_explicit && (session.title === "新会话" || session.title === "会话" || /^访客-/.test(session.title))) {
      session.title = String(message.content).slice(0, 40);
    }
    session.messages.push(message);
    session.updated_at = new Date().toISOString();
    try {
      await writeFile(sessionPath(id), JSON.stringify(session, null, 2), "utf-8");
    } catch (err) {
      refund?.();
      throw err;
    }
    return history;
  });
}

// ─── 探索记录操作 ───

export function createExploration(
  goal: string,
  seedEntities: string[],
  maxDepth: number,
): Exploration {
  return {
    id: randomUUID(),
    goal,
    seed_entities: seedEntities,
    max_depth: maxDepth,
    status: "running",
    output: null,
    steps: [],
    started_at: new Date().toISOString(),
    completed_at: null,
    serialized_state: null,
  };
}

export async function appendStep(
  sessionId: string,
  explorationId: string,
  event: StepEvent,
): Promise<void> {
  return ordered(sessionId, async () => {
    const session = await readSession(sessionId);
    if (!session) return;

    const exploration = session.explorations.find((e) => e.id === explorationId);
    if (!exploration) return;

    exploration.steps.push({
      step: event.step,
      phase: event.phase,
      decision: event.decision,
      tools_used: event.tools_used,
      new_entities: event.new_entities,
      new_findings_count: event.new_findings_count,
      total_findings: event.total_findings,
      total_entities: event.total_entities,
      total_events: event.total_events,
    });

    session.updated_at = new Date().toISOString();
    await writeFile(sessionPath(sessionId), JSON.stringify(session, null, 2), "utf-8");
  });
}

export async function completeExploration(
  sessionId: string,
  explorationId: string,
  output: ExplorationOutput,
  serializedState?: SerializedState,
): Promise<void> {
  return ordered(sessionId, async () => {
    const session = await readSession(sessionId);
    if (!session) return;

    const exploration = session.explorations.find((e) => e.id === explorationId);
    if (!exploration) return;

    exploration.status = "completed";
    exploration.output = output;
    exploration.completed_at = new Date().toISOString();
    if (serializedState) exploration.serialized_state = serializedState;

    // 自动更新会话标题（首次探索时）
    if (session.explorations.indexOf(exploration) === 0 && session.title === "新会话") {
      session.title = exploration.goal.slice(0, 40);
    }

    session.updated_at = new Date().toISOString();
    await writeFile(sessionPath(sessionId), JSON.stringify(session, null, 2), "utf-8");
  });
}

export async function failExploration(
  sessionId: string,
  explorationId: string,
  error: string,
): Promise<void> {
  return ordered(sessionId, async () => {
    const session = await readSession(sessionId);
    if (!session) return;

    const exploration = session.explorations.find((e) => e.id === explorationId);
    if (!exploration) return;

    exploration.status = "error";
    exploration.completed_at = new Date().toISOString();
    if (!exploration.output) {
      exploration.output = {
        findings: [],
        event_threads: [],
        exploration_meta: {
          completion_reason: "frontier_empty",
          stats: {
            steps: exploration.steps.length,
            entities_visited: 0,
            findings_count: 0,
            events_buffered: 0,
            tokens_used: 0,
          },
          exploration_log: [],
          reliability_note: `探索失败: ${error}`,
        },
      };
    }

    session.updated_at = new Date().toISOString();
    await writeFile(sessionPath(sessionId), JSON.stringify(session, null, 2), "utf-8");
  });
}
