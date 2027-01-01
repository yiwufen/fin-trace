// 研报只读分享存储 — JSON 文件存储（fin-trace #74 阶段 1）
//
// 文件结构: data/research-shares.json
//   { version: 1, shares: ResearchShareRecord[] }
//
// 设计要点:
//   - 每份完成报告（owner + session + tool_use）最多一条生效链接
//   - 凭据用 Node 标准库生成高熵随机串，存储只保留 SHA-256 摘要；原始链接只在创建/换链响应里返回一次
//   - 同目录临时写入 + 原子替换；所有变更经同一串行队列，写失败不留下半提交
//   - 版本不是 1 或文件损坏时关闭读取（所有查询返回 null），写入抛错；旧服务回滚时新增 token 不提供读取
//   - 与 share-store.ts（管理员→访客聊天令牌）完全独立：令牌互不通用

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ResearchReportSnapshot } from "./research-report.js";
import { createLogger } from "./logger.js";

const log = createLogger("research-share-store");

export const RESEARCH_SHARE_VERSION = 1 as const;

export interface ResearchShareRecord {
  version: typeof RESEARCH_SHARE_VERSION;
  /** 分享记录 ID；换链后更新，作为条件版本防止旧弹层误操作新链接 */
  id: string;
  owner_id: string;
  session_id: string;
  tool_use_id: string;
  /** 创建快照时的报告内容版本 */
  report_version: string;
  created_at: string;
  updated_at: string;
  /** 原始凭据的 SHA-256 十六进制摘要；原始凭据不落盘 */
  token_digest: string;
  /** 只对外展示的快照；创建后不随聊天、重命名或归档变化 */
  snapshot: ResearchReportSnapshot;
  /** 创建时所有者的分享失效边界（user.shares_epoch）；与当前值不一致即失效（旧记录缺省视为 null） */
  owner_epoch?: string | null;
}

interface StoreShape {
  version: typeof RESEARCH_SHARE_VERSION;
  shares: ResearchShareRecord[];
}

const DATA_DIR = resolve(process.cwd(), "data");
const STORE_PATH = resolve(DATA_DIR, "research-shares.json");

/** 存储不可用（损坏或版本未知）时写入抛出此错误 */
export class ResearchShareStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchShareStoreError";
  }
}

export class ResearchShareConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchShareConflictError";
  }
}

// ─── 读写 ───

let corrupt = false;

function emptyStore(): StoreShape {
  return { version: RESEARCH_SHARE_VERSION, shares: [] };
}

function readStore(): StoreShape {
  corrupt = false;
  if (!existsSync(STORE_PATH)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, "utf-8")) as StoreShape;
    if (parsed.version !== RESEARCH_SHARE_VERSION || !Array.isArray(parsed.shares)) {
      corrupt = true;
      return emptyStore();
    }
    return parsed;
  } catch {
    corrupt = true;
    return emptyStore();
  }
}

function writeStore(store: StoreShape): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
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
        while (Date.now() < until) { /* 同步短暂等待，串行队列内无其他写入 */ }
        continue;
      }
      try { unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
      throw err;
    }
  }
}

function digestToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function generateToken(): string {
  // 32 字节高熵随机 → base64url（43 字符），片段凭据只用于公开读取端点
  return randomBytes(32).toString("base64url");
}

// ─── 串行队列：读改写与删除按提交顺序执行 ───

let tail: Promise<void> = Promise.resolve();

function ordered<T>(action: () => T): Promise<T> {
  const result = tail.then(action, action);
  const next = result.then(() => {}, () => {});
  tail = next;
  return result;
}

// ─── 查询（同步，供 HTTP handler 在串行边界外快速判断） ───

export function getResearchShare(ownerId: string, sessionId: string, toolUseId: string): ResearchShareRecord | null {
  const store = readStore();
  if (corrupt) return null;
  return store.shares.find((s) => s.owner_id === ownerId && s.session_id === sessionId && s.tool_use_id === toolUseId) ?? null;
}

/** 按原始凭据查找；存储不可用时返回 null（公开端统一 404） */
export function findResearchShareByToken(token: string): ResearchShareRecord | null {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) return null;
  const store = readStore();
  if (corrupt) return null;
  const digest = digestToken(token);
  return store.shares.find((s) => s.token_digest === digest) ?? null;
}

// ─── 变更 ───

export interface CreateResearchShareInput {
  ownerId: string;
  sessionId: string;
  toolUseId: string;
  reportVersion: string;
  snapshot: ResearchReportSnapshot;
  /** 客户端上次看到的分享记录 ID：无链接时为 null；与服务端不一致视为冲突 */
  expectedShareId: string | null;
  /** 所有者当前的分享失效边界，由调用方在读完请求体后重新读取 */
  ownerEpoch: string | null;
}

export interface CreateResearchShareResult {
  record: ResearchShareRecord;
  /** 原始凭据，仅此响应返回 */
  token: string;
  /** true 表示替换了已生效的旧链接（换链） */
  rotated: boolean;
}

/** 记录是否仍在其所有者的当前失效边界内（停用前留下、删除失败的记录视为不存在） */
function withinEpoch(record: ResearchShareRecord, ownerEpoch: string | null): boolean {
  return (record.owner_epoch ?? null) === ownerEpoch;
}

export function createResearchShare(input: CreateResearchShareInput): Promise<CreateResearchShareResult> {
  return ordered(() => {
    const store = readStore();
    if (corrupt) throw new ResearchShareStoreError("分享存储不可用");
    const idx = store.shares.findIndex((s) => s.owner_id === input.ownerId && s.session_id === input.sessionId && s.tool_use_id === input.toolUseId);
    const found = idx >= 0 ? store.shares[idx] : null;
    // 停用前留下、快照删除失败的记录已经失效：当作不存在，直接覆盖而不是报冲突
    const existing = found && withinEpoch(found, input.ownerEpoch) ? found : null;
    const expected = input.expectedShareId;
    if ((existing?.id ?? null) !== expected) {
      throw new ResearchShareConflictError(existing ? "分享链接已变更，请重新加载后再试" : "分享链接已被撤销，请重新加载后再试");
    }
    const now = new Date().toISOString();
    const token = generateToken();
    const record: ResearchShareRecord = {
      version: RESEARCH_SHARE_VERSION,
      id: randomUUID(),
      owner_id: input.ownerId,
      session_id: input.sessionId,
      tool_use_id: input.toolUseId,
      report_version: input.reportVersion,
      created_at: now,
      updated_at: now,
      token_digest: digestToken(token),
      snapshot: input.snapshot,
      owner_epoch: input.ownerEpoch,
    };
    if (idx >= 0) store.shares[idx] = record;
    else store.shares.push(record);
    writeStore(store);
    if (existing) log.info({ shareId: record.id }, "研报分享链接已换链");
    else log.info({ shareId: record.id }, "研报分享链接已创建");
    return { record, token, rotated: !!existing };
  });
}

export type RevokeResult = "revoked" | "absent";

/**
 * 撤销当前链接。条件版本为客户端看到的分享记录 ID：
 *   - 与当前记录一致 → 删除并返回 revoked
 *   - 已无记录 → 幂等返回 absent
 *   - 与当前记录不一致（期间已换链）→ 抛冲突，旧弹层不能误撤销新链接
 *   - 记录已不在所有者当前失效边界内（停用前留下、删除失败）→ 当作不存在：顺手清理，不报冲突
 */
export function revokeResearchShare(ownerId: string, sessionId: string, toolUseId: string, expectedShareId: string | null, ownerEpoch: string | null = null): Promise<RevokeResult> {
  return ordered(() => {
    const store = readStore();
    if (corrupt) throw new ResearchShareStoreError("分享存储不可用");
    const idx = store.shares.findIndex((s) => s.owner_id === ownerId && s.session_id === sessionId && s.tool_use_id === toolUseId);
    if (idx < 0) return "absent";
    const found = store.shares[idx];
    if (!withinEpoch(found, ownerEpoch)) {
      store.shares.splice(idx, 1);
      writeStore(store);
      return expectedShareId === found.id ? "revoked" : "absent";
    }
    if (found.id !== expectedShareId) throw new ResearchShareConflictError("分享链接已变更，请重新加载后再试");
    store.shares.splice(idx, 1);
    writeStore(store);
    log.info({ shareId: expectedShareId }, "研报分享链接已撤销");
    return "revoked";
  });
}

/** 会话删除时清理快照；清理失败只告警（公开读取仍因来源消失而关闭） */
export function deleteResearchSharesForSession(sessionId: string): Promise<number> {
  return ordered(() => {
    const store = readStore();
    if (corrupt) return 0;
    const before = store.shares.length;
    store.shares = store.shares.filter((s) => s.session_id !== sessionId);
    const removed = before - store.shares.length;
    if (removed > 0) writeStore(store);
    return removed;
  });
}

/** 账号删除时清理全部快照 */
export function deleteResearchSharesForOwner(ownerId: string): Promise<number> {
  return ordered(() => {
    const store = readStore();
    if (corrupt) return 0;
    const before = store.shares.length;
    store.shares = store.shares.filter((s) => s.owner_id !== ownerId);
    const removed = before - store.shares.length;
    if (removed > 0) writeStore(store);
    return removed;
  });
}

/** 启动时初始化：首次写入自动创建目录与文件 */
export function migrateResearchShares(): void {
  if (existsSync(STORE_PATH)) {
    // 触发一次读取以记录损坏状态
    readStore();
    return;
  }
  try {
    writeStore(emptyStore());
    log.info("research-shares.json 已初始化");
  } catch (err) {
    log.warn({ err }, "research-shares.json 初始化失败");
  }
}
