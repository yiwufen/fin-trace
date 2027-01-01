// 研报只读分享 + 会话归档 / 恢复的 HTTP 集成回归（fin-trace #74 阶段 1）
// 运行: npx tsx tests/unit/research-share.test.ts
//
// 验收门槛（任一失败阻断合并）：
//   跨账号读取、被撤销链接仍能取回、误扣次；另覆盖：条件版本冲突、换链后旧链接失效、
//   旧弹层不能误撤销新链接、所有者停用 / 删除与来源消失后 404、归档不影响已发出的链接、存储损坏关闭读取。
//
// 测试隔离：所有存储路径按 process.cwd()/data 解析，测试在临时目录执行（process.chdir），不污染真实 data/。
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync as readFixture } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "fin-trace-share-test-"));
const origCwd = process.cwd();
mkdirSync(join(tmp, "data"), { recursive: true });
writeFileSync(join(tmp, "data", "settings.json"), JSON.stringify({ web: { admin_token: "" } }), "utf-8");
process.chdir(tmp);

interface Captured { status: number; body: string; headers: Record<string, string> }
function makeReq(url: string, method = "GET", body?: unknown, headers: Record<string, string> = {}, endStream = true): IncomingMessage {
  const req = new IncomingMessage({
    headers: {}, resume() {}, pause() {}, on() { return this; }, removeListener() { return this; }, destroy() {},
  } as never);
  (req as { url: string }).url = url;
  (req as { method: string }).method = method;
  // 真实 HTTP parser 会把头名转为小写；这里必须保持一致，否则 getCookie / req.headers.authorization 读不到
  const lower: Record<string, string> = { host: "localhost" };
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  req.headers = lower;
  // 用 Readable 缓冲区投递请求体：监听器晚于投递也能读到，不会丢 'end'
  if (body !== undefined) {
    const text = JSON.stringify(body);
    lower["content-type"] = "application/json";
    lower["content-length"] = String(Buffer.byteLength(text));
    req.push(Buffer.from(text));
  }
  // endStream=false：请求体稍后由调用方投递，用于控制处理器在 readJson 处的等待时序
  if (endStream) req.push(null);
  return req;
}
function makeRes(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: "", headers: {} };
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) { captured.headers[name.toLowerCase()] = value; },
    writeHead(code: number, headers?: Record<string, string>) {
      captured.status = code;
      for (const [k, v] of Object.entries(headers ?? {})) captured.headers[k.toLowerCase()] = String(v);
      return this;
    },
    end(data?: string | Buffer) { if (data) captured.body = String(data); return this; },
  } as unknown as ServerResponse;
  return { res, captured };
}

type Api = (url: string, method?: string, body?: unknown, headers?: Record<string, string>) => Promise<Captured>;
let api: Api;
let handleApi: typeof import("../../src/api.js").handleApiRequest;
let userStore: typeof import("../../src/user-store.js");
let auth: typeof import("../../src/auth/session.js");
let runs: typeof import("../../src/session-runs.js");
let shareStore: typeof import("../../src/share-store.js");
let sessionStore: typeof import("../../src/session-store.js");

const historical = JSON.parse(readFixture(new URL("../e2e/output/scenario-3-multi-hop.json", import.meta.url), "utf8"));
const reportContent = JSON.stringify({
  goal: historical.goal, seed_entities: historical.seed_entities,
  findings: historical.result.findings, event_threads: historical.result.event_threads,
  reliability_note: historical.result.exploration_meta.reliability_note,
  stats: { ...historical.result.exploration_meta.stats, completion_reason: historical.result.exploration_meta.completion_reason },
});

function reportMessages(toolId: string) {
  return [
    { role: "user", turn_id: "t1", created_at: "2026-06-24T00:00:00Z", content: "英伟达和特斯拉之间通过哪些中间实体产生关联" },
    { role: "assistant", turn_id: "t1", created_at: "2026-06-24T00:00:01Z", content: [
      { type: "tool_use", id: toolId, name: "graph_explore", input: { goal: historical.goal } },
      { type: "tool_result", tool_use_id: toolId, content: reportContent },
    ] },
  ];
}

const users: Record<string, { id: string; cookie: string; token?: string }> = {};
const sessions: Record<string, { id: string; toolId: string }> = {};

before(async () => {
  userStore = await import("../../src/user-store.js");
  auth = await import("../../src/auth/session.js");
  runs = await import("../../src/session-runs.js");
  shareStore = await import("../../src/share-store.js");
  sessionStore = await import("../../src/session-store.js");
  const { handleApiRequest } = await import("../../src/api.js");
  handleApi = handleApiRequest;
  api = async (url, method = "GET", body, headers = {}) => {
    const { res, captured } = makeRes();
    await handleApiRequest(makeReq(url, method, body, headers), res);
    return captured;
  };
  for (const name of ["alice", "bob"]) {
    const u = userStore.createUser({ email: `${name}@example.com`, password_hash: "x:y", usage_limit: 10 });
    users[name] = { id: u.id, cookie: `${auth.USER_COOKIE_NAME}=${auth.createSessionToken(u.id)}` };
  }
  for (const [name, owner] of [["a1", "alice"], ["a2", "alice"], ["b1", "bob"]] as const) {
    const s = await userStore.createUserSession(users[owner].id, `会话 ${name}`);
    await sessionStore.appendChatMessages(s.id, reportMessages(`toolu_${name}`));
    sessions[name] = { id: s.id, toolId: `toolu_${name}` };
  }
});

after(() => {
  process.chdir(origCwd);
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Windows 句柄占用：只告警 */ }
});

const shareUrl = (s: { id: string; toolId: string }) => `/api/account/sessions/${s.id}/reports/${s.toolId}/share`;
const json = (c: Captured) => JSON.parse(c.body) as Record<string, any>;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const publicRead = (token: string | null, headers: Record<string, string> = {}, method = "GET") =>
  api("/api/public/research-report", method, undefined, { ...(token ? bearer(token) : {}), ...headers });

test("未登录：管理端点一律 401，公开端点不读 Cookie 也要凭据", async () => {
  for (const method of ["GET", "POST", "DELETE"] as const) {
    const res = await api(shareUrl(sessions.a1), method, method === "GET" ? undefined : {});
    assert.equal(res.status, 401, `${method} 未登录`);
  }
  const anon = await publicRead(null, { Cookie: users.alice.cookie });
  assert.equal(anon.status, 404, "带账号 Cookie 但无 Bearer 凭据不能读公开快照");
});

test("状态与预览：GET 返回报告版本与同一服务端投影，响应 no-store", async () => {
  const res = await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie });
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const body = json(res);
  assert.equal(body.shared, false);
  assert.equal(body.share, null);
  assert.equal(body.report.shareable, true);
  assert.match(body.report.version, /^[0-9a-f]{16}$/);
  assert.equal(body.preview, undefined, "不带 ?preview=1 不返回预览");

  const preview = await api(`${shareUrl(sessions.a1)}?preview=1`, "GET", undefined, { Cookie: users.alice.cookie });
  const previewBody = json(preview);
  assert.equal(previewBody.preview.version, 1);
  assert.equal(previewBody.preview.goal, historical.goal);
  assert.equal(previewBody.preview.findings.length, historical.result.findings.length);
  assert.equal(previewBody.preview.generated_at !== undefined, true);
  assert.equal(JSON.stringify(previewBody.preview).includes("toolu_"), false, "快照不携带 tool_use_id / 运行信息");
});

test("跨账户隔离：B 对 A 的报告 GET / POST / DELETE 一律 404；不存在与越权不可区分", async () => {
  for (const method of ["GET", "POST", "DELETE"] as const) {
    const res = await api(shareUrl(sessions.a1), method, method === "GET" ? undefined : { expected_share_id: null, report_version: "x" }, { Cookie: users.bob.cookie });
    assert.equal(res.status, 404, `B ${method} A 的分享 → 404`);
  }
  const missing = await api(`/api/account/sessions/${sessions.a1.id}/reports/toolu_missing/share`, "GET", undefined, { Cookie: users.alice.cookie });
  assert.equal(missing.status, 200, "本人会话但报告不存在：返回状态并说明不可分享");
  assert.equal(json(missing).report.shareable, false);
  const missingPost = await api(`/api/account/sessions/${sessions.a1.id}/reports/toolu_missing/share`, "POST", { expected_share_id: null, report_version: "x" }, { Cookie: users.alice.cookie });
  assert.equal(missingPost.status, 404);
  assert.equal((await api(`/api/account/sessions/not-a-session/reports/x/share`, "GET", undefined, { Cookie: users.alice.cookie })).status, 404);
});

test("创建只提交条件版本：报告版本不符 409、陈旧分享记录 409；成功后只存摘要、凭据只返回一次", async () => {
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const stale = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: "deadbeef" }, { Cookie: users.alice.cookie });
  assert.equal(stale.status, 409);
  assert.equal(json(stale).code, "report_changed");

  const created = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie });
  assert.equal(created.status, 200);
  assert.equal(created.headers["cache-control"], "no-store");
  const body = json(created);
  assert.equal(body.shared, true);
  assert.equal(body.rotated, false);
  assert.match(body.token, /^[A-Za-z0-9_-]{43}$/, "32 字节 base64url 凭据");
  assert.match(body.share.id, /^[0-9a-f-]{36}$/);
  const token: string = body.token;

  const onDisk = readFileSync(join(tmp, "data", "research-shares.json"), "utf-8");
  assert.ok(!onDisk.includes(token), "原始凭据不落盘");
  assert.ok(onDisk.includes(body.share.id));
  const parsed = JSON.parse(onDisk) as { version: number; shares: { token_digest: string; snapshot: Record<string, unknown> }[] };
  assert.equal(parsed.version, 1);
  assert.equal(parsed.shares[0].token_digest.length, 64, "只保存 SHA-256 摘要");
  assert.equal(parsed.shares[0].snapshot.goal, historical.goal);
  assert.equal(JSON.stringify(parsed.shares[0].snapshot).includes(users.alice.id), false, "快照不含账号 ID");

  // 再次打开管理弹层：只有状态，没有凭据
  const again = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(again.shared, true);
  assert.equal(again.share.id, body.share.id);
  assert.equal(again.token, undefined);
  assert.equal(again.preview, undefined);

  // 陈旧的“无链接”弹层再点生成 → 409，不会覆盖已有链接
  const dup = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie });
  assert.equal(dup.status, 409);
  assert.equal(json(dup).code, "share_changed");
  users.alice.token = token;
});

test("公开读取：凭据只对公开端有效，旧访客 token 与新凭据双向隔离，响应 no-store / no-referrer / noindex", async () => {
  const token = users.alice.token!;
  const ok = await publicRead(token);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(ok.headers["referrer-policy"], "no-referrer");
  assert.equal(ok.headers["x-robots-tag"], "noindex, nofollow");
  assert.equal(ok.headers.vary, "Authorization");
  assert.equal(json(ok).report.goal, historical.goal);

  assert.equal((await publicRead("A".repeat(43))).status, 404, "随机凭据");
  assert.equal((await publicRead(token.slice(0, 10))).status, 404, "截断凭据");
  assert.equal((await publicRead(null)).status, 404, "缺凭据");
  assert.equal((await publicRead(token, {}, "POST")).status, 405, "公开端只提供 GET");
  // 公开端不认 Cookie 中的账号身份，也不接受 Cookie 形式的凭据
  assert.equal((await publicRead(null, { Cookie: `${auth.USER_COOKIE_NAME}=${token}` })).status, 404);
  // 管理端不认 Bearer 凭据
  const manage = await api(shareUrl(sessions.a1), "GET", undefined, bearer(token));
  assert.equal(manage.status, 401);
  // 旧访客 token 不能读公开快照；新凭据也不能当访客 token 用
  const visitor = shareStore.createToken({ label: "访客", usage_limit: 5 });
  assert.equal((await publicRead(visitor.token)).status, 404);
  const legacy = await api(`/api/public/token/${token}`, "GET");
  assert.equal(legacy.status, 404, "研报凭据不能当访客令牌");
});

test("撤销：条件版本不符 409；正确撤销后公开端 404；重复撤销幂等", async () => {
  const token = users.alice.token!;
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const wrongId = await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: "00000000-0000-4000-8000-000000000000" }, { Cookie: users.alice.cookie });
  assert.equal(wrongId.status, 409, "旧弹层的撤销不能误撤销当前链接");
  assert.equal((await publicRead(token)).status, 200, "冲突的撤销不影响当前链接");

  const revoked = await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: status.share.id }, { Cookie: users.alice.cookie });
  assert.equal(revoked.status, 200);
  assert.equal(json(revoked).revoked, "revoked");
  assert.equal((await publicRead(token)).status, 404, "撤销后下一次读取立即失败");
  const again = await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: status.share.id }, { Cookie: users.alice.cookie });
  assert.equal(again.status, 200, "重复撤销幂等");
  assert.equal(json(again).revoked, "absent");
  const after = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(after.shared, false);
});

test("换链：原子替换旧记录，旧凭据立即失效，旧弹层不能撤销新链接", async () => {
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const first = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie }));
  const second = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: first.share.id, report_version: status.report.version }, { Cookie: users.alice.cookie }));
  assert.equal(second.rotated, true);
  assert.notEqual(second.token, first.token);
  assert.notEqual(second.share.id, first.share.id);
  assert.equal((await publicRead(first.token)).status, 404, "换链后旧凭据失效");
  assert.equal((await publicRead(second.token)).status, 200);
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: unknown[] };
  assert.equal(onDisk.shares.length, 1, "每份报告最多一条生效链接");
  const staleDelete = await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: first.share.id }, { Cookie: users.alice.cookie });
  assert.equal(staleDelete.status, 409);
  assert.equal((await publicRead(second.token)).status, 200, "旧弹层的撤销没有误撤销新链接");
  // 收尾：撤销新链接，保持后续场景干净
  await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: second.share.id }, { Cookie: users.alice.cookie });
});

test("链接持续有效直到撤销或来源失效：改名 / 追加对话 / 归档不影响；会话删除、所有者停用与删除后 404", async () => {
  const status = json(await api(shareUrl(sessions.a2), "GET", undefined, { Cookie: users.alice.cookie }));
  const created = json(await api(shareUrl(sessions.a2), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie }));
  const token: string = created.token;
  const snapshot = json(await publicRead(token)).report;

  await userStore.renameUserSession(users.alice.id, sessions.a2.id, "改名后的会话");
  await sessionStore.appendChatMessages(sessions.a2.id, [{ role: "user", content: "再追问一句", created_at: new Date().toISOString() }]);
  assert.equal(json(await publicRead(token)).report.generated_at, snapshot.generated_at, "快照创建后不随对话变化");
  assert.equal(json(await publicRead(token)).report.goal, snapshot.goal);

  const archived = await api(`/api/account/sessions/${sessions.a2.id}/archive`, "POST", {}, { Cookie: users.alice.cookie });
  assert.equal(archived.status, 200);
  assert.equal((await publicRead(token)).status, 200, "归档不影响已发出的链接");

  // 停用走真实管理入口 PATCH /api/admin/users/:id；停用必须永久淘汰已发出的链接，重新启用不能让旧链接复活
  const disabled = await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: true });
  assert.equal(disabled.status, 200, "管理端停用");
  assert.equal((await publicRead(token)).status, 404, "所有者停用 → 404");
  assert.equal((await api(shareUrl(sessions.a2), "GET", undefined, { Cookie: users.alice.cookie })).status, 401, "停用账号不能管理");
  const enabled = await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: false });
  assert.equal(enabled.status, 200, "管理端重新启用");
  assert.equal((await publicRead(token)).status, 404, "重新启用后旧链接保持失效（阶段 2 审查 P1）");
  const afterEnable = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { owner_id: string }[] };
  assert.equal(afterEnable.shares.some((s) => s.owner_id === users.alice.id), false, "停用时清理该账号全部快照");
  const status2 = json(await api(shareUrl(sessions.a2), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(status2.shared, false, "重新启用后报告显示未分享");
  const recreated = json(await api(shareUrl(sessions.a2), "POST", { expected_share_id: null, report_version: status2.report.version }, { Cookie: users.alice.cookie }));
  assert.notEqual(recreated.token, token, "重新生成得到新凭据");
  assert.equal((await publicRead(recreated.token)).status, 200, "新链接可读");
  assert.equal((await publicRead(token)).status, 404, "旧凭据仍失效");

  await userStore.deleteUserSession(users.alice.id, sessions.a2.id);
  assert.equal((await publicRead(recreated.token)).status, 404, "来源会话删除 → 404");
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { session_id: string }[] };
  assert.equal(onDisk.shares.some((s) => s.session_id === sessions.a2.id), false, "删除会话清理快照");
});

test("并发撤销：DELETE 已返回 200 后，先启动且尚未响应的公开读取不能返回旧快照（阶段 2 审查 P1）", async () => {
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const created = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie }));
  const token: string = created.token;
  const shareId: string = created.share.id;

  // 控制时序：DELETE 先完成归属检查并停在等待请求体；此时公开读取在等待来源会话文件时被扣住；然后 DELETE 提交撤销
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const originalReadFile = fsp.readFile;
  const sessionFile = join("sessions", `${sessions.a1.id}.json`);
  let holdRead = false;
  let releaseRead: (() => void) | null = null;
  let markHeld: (() => void) | null = null;
  const held = new Promise<void>((resolve) => { markHeld = resolve; });
  fsp.readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    if (holdRead && String(args[0]).endsWith(sessionFile)) {
      holdRead = false;
      markHeld!();
      await new Promise<void>((resolve) => { releaseRead = resolve; });
    }
    return (originalReadFile as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.readFile;
  syncBuiltinESMExports();
  let deleteReq: IncomingMessage | null = null;
  try {
    // DELETE 请求体延迟投递：处理器先做归属检查，再在 readJson 处等待
    deleteReq = makeReq(shareUrl(sessions.a1), "DELETE", undefined, { Cookie: users.alice.cookie }, false);
    const { res: deleteRes, captured: deleteCaptured } = makeRes();
    const deleting = handleApi(deleteReq, deleteRes).then(() => deleteCaptured);
    const deadline = Date.now() + 5000;
    while (deleteReq.listenerCount("end") === 0) {
      if (Date.now() > deadline) throw new Error("DELETE 未进入请求体读取");
      await new Promise((resolve) => setImmediate(resolve));
    }

    holdRead = true;
    const inflight = publicRead(token);
    await Promise.race([held, new Promise((_, reject) => setTimeout(() => reject(new Error("来源会话读取未被扣住")), 5000).unref())]);
    deleteReq.push(Buffer.from(JSON.stringify({ expected_share_id: shareId })));
    deleteReq.push(null);
    const revoked = await deleting;
    assert.equal(revoked.status, 200, "DELETE 在读取等待期间提交");
    releaseRead!();
    const late = await inflight;
    assert.equal(late.status, 404, "DELETE 返回后，先启动的读取不得返回旧快照");
    assert.equal((await publicRead(token)).status, 404, "之后的新读取 404");
  } finally {
    releaseRead?.();
    holdRead = false;
    fsp.readFile = originalReadFile;
    syncBuiltinESMExports();
  }

  // 对照：没有撤销时同样的等待不会误伤正常读取
  const status2 = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const fresh = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status2.report.version }, { Cookie: users.alice.cookie }));
  assert.equal((await publicRead(fresh.token)).status, 200);
  // 收尾：撤销对照链接，不影响后续场景的初始状态
  assert.equal((await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: fresh.share.id }, { Cookie: users.alice.cookie })).status, 200);
});

test("创建与停用交错：入口鉴权通过后、请求体到达前账号被停用，POST 必须 403 且不留下任何链接（复核 P1）", async () => {
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(status.shared, false, "前置：a1 当前未分享");
  // POST 请求体延迟投递：处理器已完成入口鉴权与归属检查，停在 readJson 等待
  const post = makeReq(shareUrl(sessions.a1), "POST", undefined, { Cookie: users.alice.cookie }, false);
  const { res, captured } = makeRes();
  const creating = handleApi(post, res).then(() => captured);
  const deadline = Date.now() + 5000;
  while (post.listenerCount("end") === 0) {
    if (Date.now() > deadline) throw new Error("POST 未进入请求体读取");
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: true })).status, 200, "请求体到达前停用已生效");
  post.push(Buffer.from(JSON.stringify({ expected_share_id: null, report_version: status.report.version })));
  post.push(null);
  const result = await creating;
  assert.equal(result.status, 403, "用过期身份创建分享被拒绝");
  assert.equal(json(result).code, "account_disabled");
  assert.equal(json(result).token, undefined, "不返回凭据");
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { owner_id: string }[] };
  assert.equal(onDisk.shares.filter((s) => s.owner_id === users.alice.id).length, 0, "停用后到达的创建请求不落盘");
  assert.equal((await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: false })).status, 200);
  const after = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(after.shared, false, "重新启用后也没有链接");
});

test("快照存储暂不可读时停用：删除失败不能让旧链接在重新启用后复活，失效记录按未分享处理（复核 P1）", async () => {
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const created = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie }));
  const token: string = created.token;
  const shareId: string = created.share.id;
  assert.equal((await publicRead(token)).status, 200, "前置：链接有效");

  // 快照文件暂不可读：同步 readFileSync 对该路径抛错（存储按损坏处理，停用时的删除静默失败）
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalReadFileSync = fs.readFileSync;
  const sharesPath = join("data", "research-shares.json");
  let unreadable = true;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (unreadable && String(args[0]).endsWith(sharesPath)) throw new Error("EACCES: 模拟快照文件暂不可读");
    return (originalReadFileSync as (...a: unknown[]) => unknown)(...args);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    assert.equal((await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: true })).status, 200, "停用不受快照存储异常影响");
    assert.equal((await publicRead(token)).status, 404, "停用期间 404");
    assert.equal((await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: false })).status, 200, "管理端重新启用");
  } finally {
    unreadable = false;
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { id: string; owner_epoch?: string | null }[] };
  const stale = onDisk.shares.find((s) => s.id === shareId);
  assert.ok(stale, "前置：删除确实失败，停用前的记录还在磁盘上");
  assert.notEqual(stale?.owner_epoch, userStore.getUser(users.alice.id)?.shares_epoch, "记录的失效边界早于最近一次停用");
  assert.equal((await publicRead(token)).status, 404, "文件恢复、账号重新启用后，停用前的链接仍失效");
  const after = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(after.shared, false, "失效记录按未分享显示");
  const renewed = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie });
  assert.equal(renewed.status, 200, "失效记录不阻碍重新创建（不报冲突）");
  const fresh = json(renewed);
  assert.notEqual(fresh.token, token);
  assert.equal((await publicRead(fresh.token)).status, 200, "新链接可读");
  assert.equal((await publicRead(token)).status, 404, "旧链接仍失效");
  const replaced = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { id: string }[] };
  assert.equal(replaced.shares.filter((s) => s.id === shareId).length, 0, "重新创建覆盖了失效记录");
  // 收尾：撤销，不影响后续场景
  assert.equal((await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: fresh.share.id }, { Cookie: users.alice.cookie })).status, 200);
});

test("坏报告不能分享：预览标记不可分享并给出原因，创建返回 409 而不是写入一条读取 404 的链接（阶段 2 审查 P2）", async () => {
  const broken = await userStore.createUserSession(users.alice.id, "证据引用损坏的会话");
  const parsed = JSON.parse(reportContent) as { findings: unknown[] };
  const content = JSON.stringify({ ...parsed, findings: [{ ...(parsed.findings[0] as object), evidence: [123] }], event_threads: [] });
  await sessionStore.appendChatMessages(broken.id, [
    { role: "user", turn_id: "t1", created_at: "2026-06-24T00:00:00Z", content: "问题" },
    { role: "assistant", turn_id: "t1", created_at: "2026-06-24T00:00:01Z", content: [
      { type: "tool_use", id: "toolu_broken", name: "graph_explore", input: { goal: "g" } },
      { type: "tool_result", tool_use_id: "toolu_broken", content },
    ] },
  ]);
  const url = `/api/account/sessions/${broken.id}/reports/toolu_broken/share`;
  const preview = json(await api(`${url}?preview=1`, "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(preview.report.shareable, false, "预览标记不可分享");
  assert.equal(preview.report.reason, preview.blocked, "状态与预览给出同一原因");
  assert.match(String(preview.blocked), /没有可用的发现或事件证据/);
  assert.equal(preview.preview, undefined, "不可分享时没有预览正文");
  const created = await api(url, "POST", { expected_share_id: null, report_version: preview.report.version }, { Cookie: users.alice.cookie });
  assert.equal(created.status, 409);
  assert.equal(json(created).code, "not_shareable");
  assert.equal(json(await api(url, "GET", undefined, { Cookie: users.alice.cookie })).shared, false, "没有写入任何记录");
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { session_id: string }[] };
  assert.equal(onDisk.shares.some((s) => s.session_id === broken.id), false);
  // 预览只包含发现与脉络实际引用的证据（该历史样本没有 evidence_records，预览不得补造）
  const good = json(await api(`${shareUrl(sessions.a1)}?preview=1`, "GET", undefined, { Cookie: users.alice.cookie }));
  const previewKus = (good.preview.evidence_records as { ku_id: string }[]).map((r) => r.ku_id);
  const referenced = new Set<string>([
    ...(good.preview.findings as { evidence: string[] }[]).flatMap((f) => f.evidence),
    ...(good.preview.event_threads as { thread_events: { ku_id: string }[] }[]).flatMap((t) => t.thread_events.map((e) => e.ku_id)),
  ]);
  assert.ok(referenced.size > 0, "样本有引用");
  assert.deepEqual(previewKus.filter((ku) => !referenced.has(ku)), [], "预览不含未引用证据");
  // 收尾：删除临时会话，不影响后续场景的初始状态
  await userStore.deleteUserSession(users.alice.id, broken.id);
});

test("存储损坏或版本未知时关闭读取、写入 503；不向客户端泄露内部错误", async () => {
  const path = join(tmp, "data", "research-shares.json");
  const backup = readFileSync(path, "utf-8");
  const version = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie })).report.version;
  try {
    writeFileSync(path, "{ not json", "utf-8");
    const status = await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie });
    assert.equal(status.status, 200);
    assert.equal(json(status).shared, false, "损坏时视为无链接");
    const create = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: version }, { Cookie: users.alice.cookie });
    assert.equal(create.status, 503);
    assert.equal(json(create).code, "share_store_unavailable");
    assert.equal(create.body.includes("research-shares.json"), false, "不泄露存储路径");
    writeFileSync(path, JSON.stringify({ version: 99, shares: [] }), "utf-8");
    assert.equal((await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: version }, { Cookie: users.alice.cookie })).status, 503, "未知版本关闭写入");
    assert.equal((await publicRead(users.alice.token!)).status, 404, "损坏期间任何凭据都读不到");
  } finally {
    writeFileSync(path, backup, "utf-8");
  }
  assert.equal((await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie })).status, 200);
});

test("分享、预览、撤销与归档恢复都不扣次数；归档会话发送返回 409 且未扣次", async () => {
  const beforeUsage = userStore.getUser(users.alice.id)!.usage_count;
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const created = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie });
  assert.equal(created.status, 200);
  await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: json(created).share.id }, { Cookie: users.alice.cookie });
  await api(`/api/account/sessions/${sessions.a1.id}/archive`, "POST", {}, { Cookie: users.alice.cookie });
  await api(`/api/account/sessions/${sessions.a1.id}/restore`, "POST", {}, { Cookie: users.alice.cookie });
  assert.equal(userStore.getUser(users.alice.id)!.usage_count, beforeUsage, "只读操作不扣次");

  await api(`/api/account/sessions/${sessions.a1.id}/archive`, "POST", {}, { Cookie: users.alice.cookie });
  const chat = await api(`/api/account/sessions/${sessions.a1.id}/chat`, "POST", { message: "继续追问", turn_id: "turn_archived", request_id: "req_archived" }, { Cookie: users.alice.cookie });
  assert.equal(chat.status, 409, "归档会话发送 → 409");
  assert.equal(json(chat).code, "session_archived");
  assert.equal(userStore.getUser(users.alice.id)!.usage_count, beforeUsage, "被拒的发送不扣次");
  assert.equal((await sessionStore.getSession(sessions.a1.id))!.messages.length, 2, "被拒的提问不落盘");
  await api(`/api/account/sessions/${sessions.a1.id}/restore`, "POST", {}, { Cookie: users.alice.cookie });
});

test("会话归档 / 恢复：活动与归档列表分离、/me 只含活动会话、运行中 409、跨账号 404、恢复后历史可用", async () => {
  const me0 = json(await api("/api/account/me", "GET", undefined, { Cookie: users.alice.cookie }));
  assert.deepEqual(me0.sessions.map((s: { id: string }) => s.id).sort(), [sessions.a1.id].sort(), "a2 已在上一场景删除");

  // 运行中的会话不能归档
  runs.runningExplorations.set(sessions.a1.id, { explorationId: "x", abortController: new AbortController(), onCancel: () => {} });
  const running = await api(`/api/account/sessions/${sessions.a1.id}/archive`, "POST", {}, { Cookie: users.alice.cookie });
  assert.equal(running.status, 409);
  assert.equal(json(running).code, "session_running");
  runs.runningExplorations.delete(sessions.a1.id);

  assert.equal((await api(`/api/account/sessions/${sessions.b1.id}/archive`, "POST", {}, { Cookie: users.alice.cookie })).status, 404, "不能归档他人会话");
  assert.equal((await api(`/api/account/sessions/${sessions.b1.id}/restore`, "POST", {}, { Cookie: users.alice.cookie })).status, 404, "不能恢复他人会话");
  assert.equal((await api(`/api/account/sessions/nope/archive`, "POST", {}, { Cookie: users.alice.cookie })).status, 404);

  // 最后一个活动会话也能归档
  const archived = await api(`/api/account/sessions/${sessions.a1.id}/archive`, "POST", {}, { Cookie: users.alice.cookie });
  assert.equal(archived.status, 200);
  assert.equal(json(archived).archived, true);
  assert.equal(json(await api(`/api/account/sessions/${sessions.a1.id}/archive`, "POST", {}, { Cookie: users.alice.cookie })).already, true, "重复归档幂等");
  assert.deepEqual(json(await api("/api/account/sessions", "GET", undefined, { Cookie: users.alice.cookie })), []);
  const archivedList = json(await api("/api/account/sessions?archived=1", "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(archivedList.length, 1);
  assert.equal(archivedList[0].id, sessions.a1.id);
  assert.equal(archivedList[0].archived, true);
  assert.equal(typeof archivedList[0].archived_at, "string");
  assert.equal((archivedList[0] as { messages?: unknown }).messages, undefined, "列表不含消息全文");
  assert.deepEqual(json(await api("/api/account/me", "GET", undefined, { Cookie: users.alice.cookie })).sessions, [], "/me 只含活动会话");
  assert.equal(json(await api("/api/account/sessions?archived=1", "GET", undefined, { Cookie: users.bob.cookie })).some((s: { id: string }) => s.id === sessions.a1.id), false, "归档列表也按账号隔离");

  // 归档会话仍可读（报告与分享链接可用）
  const detail = await api(`/api/account/sessions/${sessions.a1.id}`, "GET", undefined, { Cookie: users.alice.cookie });
  assert.equal(detail.status, 200);
  assert.equal(json(detail).archived, true);
  assert.equal((json(detail).messages as unknown[]).length, 2);

  const restored = await api(`/api/account/sessions/${sessions.a1.id}/restore`, "POST", {}, { Cookie: users.alice.cookie });
  assert.equal(restored.status, 200);
  assert.equal(json(restored).restored, true);
  assert.deepEqual(json(await api("/api/account/sessions?archived=1", "GET", undefined, { Cookie: users.alice.cookie })), []);
  assert.equal(json(await api("/api/account/sessions", "GET", undefined, { Cookie: users.alice.cookie })).length, 1);
  assert.equal(json(await api(`/api/account/sessions/${sessions.a1.id}/restore`, "POST", {}, { Cookie: users.alice.cookie })).already, true, "未归档时恢复幂等");
  const raw = JSON.parse(readFileSync(join(tmp, "data", "sessions", `${sessions.a1.id}.json`), "utf-8")) as { archived?: boolean; messages: unknown[] };
  assert.equal(raw.archived, undefined, "恢复后清除归档标记");
  assert.equal(raw.messages.length, 2, "历史消息保留");
});

test("重命名写入显式标题标志：手动命名（包括等于默认名的文本）不再被自动标题覆盖", async () => {
  const renamed = await api(`/api/account/sessions/${sessions.a1.id}`, "PATCH", { title: "  我的调研  " }, { Cookie: users.alice.cookie });
  assert.equal(renamed.status, 200);
  const raw = JSON.parse(readFileSync(join(tmp, "data", "sessions", `${sessions.a1.id}.json`), "utf-8")) as { title: string; title_explicit?: boolean };
  assert.equal(raw.title, "我的调研", "去首尾空白");
  assert.equal(raw.title_explicit, true);
  assert.equal((await api(`/api/account/sessions/${sessions.a1.id}`, "PATCH", { title: "   " }, { Cookie: users.alice.cookie })).status, 400);
  assert.equal((await api(`/api/account/sessions/${sessions.a1.id}`, "PATCH", { title: "x".repeat(81) }, { Cookie: users.alice.cookie })).status, 400);
  assert.equal((await api(`/api/account/sessions/${sessions.b1.id}`, "PATCH", { title: "劫持" }, { Cookie: users.alice.cookie })).status, 404, "不能改名他人会话（与会话不存在不可区分）");
  const asDefault = await sessionStore.createSession("新会话", users.alice.id);
  await sessionStore.updateSession(asDefault.id, { title: "新会话", title_explicit: true });
  const opened = await sessionStore.beginChat(asDefault.id, { role: "user", content: "这是一条很长的提问内容", created_at: new Date().toISOString() });
  assert.equal(Array.isArray(opened), true, "成功开启返回历史消息");
  assert.equal((await sessionStore.getSession(asDefault.id))!.title, "新会话", "显式命名为默认名时不被自动标题覆盖");
  const auto = await sessionStore.createSession(undefined, users.alice.id);
  await sessionStore.beginChat(auto.id, { role: "user", content: "自动标题的提问", created_at: new Date().toISOString() });
  assert.equal((await sessionStore.getSession(auto.id))!.title, "自动标题的提问", "未显式命名仍自动取首条提问");
  await sessionStore.deleteSession(asDefault.id);
  await sessionStore.deleteSession(auto.id);
});

test("账号删除级联清理分享快照", async () => {
  const status = json(await api(shareUrl(sessions.b1), "GET", undefined, { Cookie: users.bob.cookie }));
  const created = json(await api(shareUrl(sessions.b1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.bob.cookie }));
  assert.equal((await publicRead(created.token)).status, 200);
  await userStore.deleteUser(users.bob.id);
  assert.equal((await publicRead(created.token)).status, 404);
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { owner_id: string }[] };
  assert.equal(onDisk.shares.some((s) => s.owner_id === users.bob.id), false);
});

test("/report 页面壳：no-store、no-referrer、noindex（需已构建 web/dist）", async () => {
  const { handleStatic } = await import("../../src/static-files.js");
  const built = existsSync(join(origCwd, "web", "dist", "index.html"));
  if (!built) { console.log("  ℹ web/dist 未构建，跳过 /report 页面壳断言"); return; }
  const { res, captured } = makeRes();
  assert.equal(handleStatic(makeReq("/report"), res), true);
  assert.equal(captured.status, 200);
  assert.equal(captured.headers["cache-control"], "no-store");
  assert.equal(captured.headers["referrer-policy"], "no-referrer");
  assert.equal(captured.headers["x-robots-tag"], "noindex, nofollow");
  assert.match(captured.body, /<meta name="robots" content="noindex, nofollow" \/>/);
  const normal = makeRes();
  handleStatic(makeReq("/app"), normal.res);
  assert.equal(normal.captured.headers["cache-control"], "no-cache", "普通 SPA 路径仍走 no-cache");
});
