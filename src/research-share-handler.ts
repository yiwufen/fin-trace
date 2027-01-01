// 研报只读分享 HTTP handler — fin-trace #74 阶段 1
//
// 管理（账号 Cookie，本人会话）:
//   GET    /api/account/sessions/:sid/reports/:reportId/share[?preview=1]  状态 + 预览投影
//   POST   /api/account/sessions/:sid/reports/:reportId/share              创建 / 换链（条件版本 + 报告版本）
//   DELETE /api/account/sessions/:sid/reports/:reportId/share              撤销（条件版本）
// 公开（片段凭据，仅 GET）:
//   GET    /api/public/research-report   Authorization: Bearer <token>    快照或 404
//
// 隔离:
//   - 管理端先经账号鉴权，再以本人 session_ids 成员资格与 owner_id 一致为准；越权与不存在统一 404
//   - 公开端只认 Authorization: Bearer，不接受 Cookie；旧访客 token 与新凭据双向不通用
//   - 失效、撤销、所有者停用、来源消失统一 404；路径与日志不输出凭据
//   - 公共页、JSON 与管理响应均 no-store；公共响应 no-referrer + noindex

import type { IncomingMessage, ServerResponse } from "node:http";
import type { User } from "./user-store.js";
import { getUser, getUserSession } from "./user-store.js";
import { getSession } from "./session-store.js";
import {
  checkShareable, findSessionReport, projectReportSnapshot, reportVersion, validateReportSnapshot,
} from "./research-report.js";
import {
  createResearchShare, findResearchShareByToken, getResearchShare, revokeResearchShare,
  ResearchShareConflictError, ResearchShareStoreError,
} from "./research-share-store.js";
import { createLogger } from "./logger.js";

const log = createLogger("research-share");

const NO_STORE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
};

const PUBLIC_HEADERS: Record<string, string> = {
  ...NO_STORE_HEADERS,
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  Vary: "Authorization",
};

/** 公开页面壳（/report）与公开 JSON 共用的响应头 */
export const PUBLIC_PAGE_HEADERS = PUBLIC_HEADERS;

function send(res: ServerResponse, status: number, data: unknown, headers: Record<string, string>): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await new Promise<string>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function shareState(record: { id: string; created_at: string; report_version: string; snapshot: { generated_at: string } } | null) {
  if (!record) return null;
  return {
    id: record.id,
    created_at: record.created_at,
    report_version: record.report_version,
    generated_at: record.snapshot.generated_at,
  };
}

function describeReport(report: ReturnType<typeof findSessionReport>) {
  const check = checkShareable(report);
  return {
    version: report ? reportVersion(report.summary) : null,
    shareable: check.ok,
    ...(check.ok ? {} : { reason: check.reason }),
  };
}

/**
 * 处理 /api/account/sessions/:sid/reports/:reportId/share（调用方已完成账号鉴权）。
 * 返回 true 表示已处理。
 */
export async function handleResearchShareManage(
  req: IncomingMessage,
  res: ServerResponse,
  user: User,
  sessionId: string,
  reportId: string,
  url: string,
): Promise<boolean> {
  const method = req.method ?? "GET";
  // 本人归属：session_ids 成员资格 + owner_id 一致（无 owner_id 的旧会话按成员资格兼容）
  const owned = await getUserSession(user.id, sessionId);
  if (!owned) {
    send(res, 404, { error: "会话不存在" }, NO_STORE_HEADERS);
    return true;
  }
  const report = findSessionReport(owned.messages ?? [], reportId);
  // 停用前留下、快照删除失败的记录已经失效：管理端也按"未分享"显示，重新创建时直接覆盖
  const stored = getResearchShare(user.id, sessionId, reportId);
  const current = stored && liveRecord(stored, user.id) ? stored : null;

  if (method === "GET") {
    const preview = new URL(url, "http://localhost").searchParams.get("preview") === "1";
    const body: Record<string, unknown> = {
      shared: !!current,
      share: shareState(current),
      report: describeReport(report),
    };
    if (preview && report) {
      const check = checkShareable(report);
      if (check.ok) body.preview = projectReportSnapshot(report.summary, current?.snapshot.generated_at);
      else body.blocked = check.reason;
    }
    send(res, 200, body, NO_STORE_HEADERS);
    return true;
  }

  if (method === "POST") {
    if (!report) {
      send(res, 404, { error: "报告不存在或尚未保存" }, NO_STORE_HEADERS);
      return true;
    }
    const body = await readJson(req);
    // 请求体可能晚于一次停用到达：入口鉴权通过不代表现在仍可分享
    if (disabledOwner(user.id)) {
      send(res, 403, { error: "账号已停用，无法分享", code: "account_disabled" }, NO_STORE_HEADERS);
      return true;
    }
    // 客户端只提交条件版本：报告内容版本必须与服务端重新读取的持久化结果一致
    const clientReportVersion = typeof body.report_version === "string" ? body.report_version : null;
    if (clientReportVersion !== reportVersion(report.summary)) {
      send(res, 409, { error: "报告内容已变化，请重新预览后再分享", code: "report_changed" }, NO_STORE_HEADERS);
      return true;
    }
    const expectedShareId = typeof body.expected_share_id === "string" && body.expected_share_id
      ? body.expected_share_id
      : null;
    if ((current?.id ?? null) !== expectedShareId) {
      send(res, 409, { error: current ? "分享链接已变更，请重新加载后再试" : "分享链接已被撤销，请重新加载后再试", code: "share_changed" }, NO_STORE_HEADERS);
      return true;
    }
    const check = checkShareable(report);
    if (!check.ok) {
      send(res, 409, { error: check.reason, code: "not_shareable" }, NO_STORE_HEADERS);
      return true;
    }
    // 写入前对最终快照做与读取端相同的校验：不能生成可读取快照的报告不能"创建成功"
    const snapshot = projectReportSnapshot(report.summary);
    if (!validateReportSnapshot(snapshot)) {
      send(res, 409, { error: "报告内容无法生成可读取的快照，无法分享。", code: "not_shareable" }, NO_STORE_HEADERS);
      return true;
    }
    try {
      const ownerNow = getUser(user.id);
      const result = await createResearchShare({
        ownerId: user.id,
        sessionId,
        toolUseId: reportId,
        reportVersion: clientReportVersion!,
        snapshot,
        expectedShareId,
        ownerEpoch: ownerNow?.shares_epoch ?? null,
      });
      // 写入后复核：停用若恰好落在复核与写入之间，这条链接已经失效，不能当作创建成功返回凭据
      if (!liveShare(result.token)) {
        void revokeResearchShare(user.id, sessionId, reportId, result.record.id, result.record.owner_epoch ?? null).catch(() => {});
        if (disabledOwner(user.id)) {
          send(res, 403, { error: "账号已停用，无法分享", code: "account_disabled" }, NO_STORE_HEADERS);
        } else {
          send(res, 503, { error: "分享存储不可用，请稍后再试", code: "share_store_unavailable" }, NO_STORE_HEADERS);
        }
        return true;
      }
      // 原始凭据只随本响应返回一次
      send(res, 200, {
        shared: true,
        rotated: result.rotated,
        share: shareState(result.record),
        token: result.token,
      }, NO_STORE_HEADERS);
      return true;
    } catch (err) {
      if (err instanceof ResearchShareConflictError) {
        send(res, 409, { error: err.message, code: "share_changed" }, NO_STORE_HEADERS);
        return true;
      }
      if (err instanceof ResearchShareStoreError) {
        send(res, 503, { error: "分享存储不可用，请稍后再试", code: "share_store_unavailable" }, NO_STORE_HEADERS);
        return true;
      }
      throw err;
    }
  }

  if (method === "DELETE") {
    const body = await readJson(req);
    const expectedShareId = typeof body.expected_share_id === "string" && body.expected_share_id ? body.expected_share_id : null;
    try {
      const result = await revokeResearchShare(user.id, sessionId, reportId, expectedShareId, getUser(user.id)?.shares_epoch ?? null);
      send(res, 200, { shared: false, revoked: result }, NO_STORE_HEADERS);
      return true;
    } catch (err) {
      if (err instanceof ResearchShareConflictError) {
        send(res, 409, { error: err.message, code: "share_changed" }, NO_STORE_HEADERS);
        return true;
      }
      if (err instanceof ResearchShareStoreError) {
        send(res, 503, { error: "分享存储不可用，请稍后再试", code: "share_store_unavailable" }, NO_STORE_HEADERS);
        return true;
      }
      throw err;
    }
  }

  send(res, 405, { error: "Method not allowed" }, NO_STORE_HEADERS);
  return true;
}

/** 从 Authorization 头提取 Bearer 凭据；缺失或格式不符返回 null */
export function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{16,128})$/);
  return match ? match[1] : null;
}

/**
 * 当前凭据对应的生效链接与所有者状态（同步、无 await）。
 * 公开读取在发送前必须用同一函数再确认一次：期间可能有撤销 / 换链 / 停用 / 删除提交。
 */
/** 记录是否仍在所有者的当前失效边界内且所有者未停用（同步、无 await） */
function liveRecord(record: NonNullable<ReturnType<typeof findResearchShareByToken>>, ownerId: string) {
  const owner = getUser(ownerId);
  if (!owner || owner.disabled || !owner.session_ids.includes(record.session_id)) return false;
  // 失效边界：停用会改写所有者的 shares_epoch；记录创建时快照的值与当前不一致，说明链接早于最近一次停用
  return (record.owner_epoch ?? null) === (owner.shares_epoch ?? null);
}

function liveShare(token: string | null) {
  const record = token ? findResearchShareByToken(token) : null;
  if (!record) return null;
  return liveRecord(record, record.owner_id) ? record : null;
}

/** 请求体读完后重新读取所有者：入口鉴权时的身份可能已过时（期间被停用） */
function disabledOwner(userId: string): boolean {
  const owner = getUser(userId);
  return !owner || owner.disabled;
}

/**
 * GET /api/public/research-report — 公开只读快照。
 * 只接受 Bearer 凭据，不读 Cookie；每次请求重新校验链接、所有者状态与来源会话，
 * 并在最终发送前再次确认（会话读取期间提交的撤销、换链或停用对本次读取同样生效）。
 */
export async function handlePublicResearchReport(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if ((req.method ?? "GET") !== "GET") {
    send(res, 405, { error: "Method not allowed" }, PUBLIC_HEADERS);
    return true;
  }
  const token = bearerToken(req);
  const initial = liveShare(token);
  let snapshot: ReturnType<typeof validateReportSnapshot> = null;
  if (initial) {
    const session = await getSession(initial.session_id);
    const owned = !!session && (session.owner_id === undefined || session.owner_id === initial.owner_id);
    if (owned) {
      // 等待会话期间链接可能已被撤销 / 换链，所有者可能被停用或删除：
      // 发送前同步再取一次当前记录，只有仍是同一条链接才返回快照
      const latest = liveShare(token);
      if (latest && latest.id === initial.id && latest.created_at === initial.created_at) {
        snapshot = validateReportSnapshot(latest.snapshot);
      }
    }
  }
  if (!snapshot) {
    log.info({ found: !!initial }, "公开研报读取被拒绝");
    send(res, 404, { error: "链接无效或已失效" }, PUBLIC_HEADERS);
    return true;
  }
  send(res, 200, { report: snapshot }, PUBLIC_HEADERS);
  return true;
}
