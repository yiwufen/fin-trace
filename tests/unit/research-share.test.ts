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
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from "node:fs";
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

test("账号表并发写入防御：停用期间完成的同账号 / 跨账号新建会话不能回退停用状态与分享失效边界；显式启用只恢复账号（复核 P1）", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalWriteFile = fsp.writeFile;
  const originalReadFileSync = fs.readFileSync;
  const adminUser = `/api/admin/users/${users.alice.id}`;
  const me = (cookie: string) => api("/api/account/me", "GET", undefined, { Cookie: cookie });
  const sharesPath = join("data", "research-shares.json");

  for (const [label, writer] of [["同账号", "alice"], ["跨账号", "bob"]] as const) {
    assert.equal((await me(users.alice.cookie)).status, 200, `${label}：前置 alice 可用`);
    const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
    assert.equal(status.shared, false, `${label}：前置 a1 未分享`);
    const created = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status.report.version }, { Cookie: users.alice.cookie }));
    const token: string = created.token;
    assert.equal((await publicRead(token)).status, 200, `${label}：前置旧链接可读`);

    // 新建会话停在会话文件写入处（账号表尚未登记）
    let holdSessionWrite = true;
    let releaseWrite: (() => void) | null = null;
    let markHeld: (() => void) | null = null;
    const held = new Promise<void>((resolve) => { markHeld = resolve; });
    fsp.writeFile = (async (...args: Parameters<typeof fsp.writeFile>) => {
      if (holdSessionWrite && String(args[0]).includes(join("data", "sessions"))) {
        holdSessionWrite = false;
        markHeld!();
        await new Promise<void>((resolve) => { releaseWrite = resolve; });
      }
      return (originalWriteFile as (...a: unknown[]) => unknown)(...args);
    }) as typeof fsp.writeFile;
    syncBuiltinESMExports();
    const creating = api("/api/account/sessions", "POST", { title: `${label}停用期间新建` }, { Cookie: users[writer].cookie });
    let epoch: string | null | undefined;
    try {
      await Promise.race([held, new Promise((_, reject) => setTimeout(() => reject(new Error("会话文件写入未被扣住")), 5000).unref())]);
      // 快照存储暂不可读：停用时的清理失败，旧记录留在磁盘上
      let sharesUnreadable = true;
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        if (sharesUnreadable && String(args[0]).endsWith(sharesPath)) throw new Error("EACCES: 模拟快照文件暂不可读");
        return (originalReadFileSync as (...a: unknown[]) => unknown)(...args);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      try {
        assert.equal((await api(adminUser, "PATCH", { disabled: true })).status, 200, `${label}：会话写入悬挂期间管理停用`);
        epoch = userStore.getUser(users.alice.id)?.shares_epoch;
        assert.ok(epoch, `${label}：停用写入失效边界`);
        assert.equal((await me(users.alice.cookie)).status, 401, `${label}：停用后 /me 401`);
        assert.equal((await publicRead(token)).status, 404, `${label}：停用期间旧链接 404`);
      } finally {
        sharesUnreadable = false;
        fs.readFileSync = originalReadFileSync;
        syncBuiltinESMExports();
      }
      const onDisk = JSON.parse(readFileSync(join(tmp, "data", "research-shares.json"), "utf-8")) as { shares: { id: string }[] };
      assert.ok(onDisk.shares.some((s) => s.id === created.share.id), `${label}：前置：清理失败，旧记录仍在磁盘上`);

      // 释放会话写入：登记必须基于最新账号表，不能把停用前读到的旧表写回
      releaseWrite!();
      const session = await creating;
      assert.equal(session.status, 201, `${label}：悬挂的新建会话随后完成`);
      const afterWrite = userStore.getUser(users.alice.id);
      assert.equal(afterWrite?.disabled, true, `${label}：会话写入完成后仍处于停用`);
      assert.equal(afterWrite?.shares_epoch, epoch, `${label}：失效边界未被回退`);
      assert.equal((await me(users.alice.cookie)).status, 401, `${label}：显式启用前 /me 持续 401`);
      assert.equal((await publicRead(token)).status, 404, `${label}：显式启用前旧链接 404`);

      // 显式重新启用：只恢复账号，不恢复旧快照
      assert.equal((await api(adminUser, "PATCH", { disabled: false })).status, 200, `${label}：管理启用`);
      assert.equal((await me(users.alice.cookie)).status, 200, `${label}：启用后 /me 200`);
      assert.equal(userStore.getUser(users.alice.id)?.shares_epoch, epoch, `${label}：启用不改写失效边界`);
      assert.equal((await publicRead(token)).status, 404, `${label}：启用后旧链接仍 404`);
      const status2 = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
      assert.equal(status2.shared, false, `${label}：管理端显示未分享`);
      const renewed = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status2.report.version }, { Cookie: users.alice.cookie });
      assert.equal(renewed.status, 200, `${label}：新建分享 200`);
      const fresh = json(renewed);
      assert.equal((await publicRead(fresh.token)).status, 200, `${label}：新链接可读`);
      assert.equal((await publicRead(token)).status, 404, `${label}：旧链接仍 404`);
      assert.equal((await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: fresh.share.id }, { Cookie: users.alice.cookie })).status, 200, `${label}：收尾撤销`);
      // 收尾：删除本轮新建的会话（归发起写入的账号所有），后续场景依赖 alice 只剩 a1
      const createdSessionId = json(session).id as string;
      assert.ok(createdSessionId, `${label}：响应带会话 id`);
      assert.equal((await api(`/api/account/sessions/${createdSessionId}`, "DELETE", undefined, { Cookie: users[writer].cookie })).status, 200, `${label}：收尾删除新建会话`);
    } finally {
      releaseWrite?.();
      fsp.writeFile = originalWriteFile;
      syncBuiltinESMExports();
    }
  }
});

test("账号表暂不可读：登记与管理修改都不写回（不把读不到当成空表），停用状态、失效边界与其他账号全部保留（复核 P1）", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalWriteFile = fsp.writeFile;
  const originalReadFileSync = fs.readFileSync;
  const usersPath = join("data", "users.json");
  const adminUser = `/api/admin/users/${users.alice.id}`;
  const me = (cookie: string) => api("/api/account/me", "GET", undefined, { Cookie: cookie });

  assert.equal((await me(users.alice.cookie)).status, 200, "前置：alice 可用");
  const status = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  const created = json(await api(shareUrl(sessions.a1), "POST", { expected_share_id: status.shared ? status.share.id : null, report_version: status.report.version }, { Cookie: users.alice.cookie }));
  const token: string = created.token;
  assert.equal((await publicRead(token)).status, 200, "前置：旧链接可读");
  const sessionsBefore = json(await api("/api/account/sessions", "GET", undefined, { Cookie: users.alice.cookie })) as unknown[];
  const aliceBefore = userStore.getUser(users.alice.id)!;

  // 新建会话停在会话文件写入处
  let holdSessionWrite = true;
  let releaseWrite: (() => void) | null = null;
  let markHeld: (() => void) | null = null;
  const held = new Promise<void>((resolve) => { markHeld = resolve; });
  fsp.writeFile = (async (...args: Parameters<typeof fsp.writeFile>) => {
    if (holdSessionWrite && String(args[0]).includes(join("data", "sessions"))) {
      holdSessionWrite = false;
      markHeld!();
      await new Promise<void>((resolve) => { releaseWrite = resolve; });
    }
    return (originalWriteFile as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.writeFile;
  syncBuiltinESMExports();
  const creating = api("/api/account/sessions", "POST", { title: "账号表不可读期间新建" }, { Cookie: users.alice.cookie });
  let usersUnreadable = false;
  let epoch: string | null | undefined;
  try {
    await Promise.race([held, new Promise((_, reject) => setTimeout(() => reject(new Error("会话文件写入未被扣住")), 5000).unref())]);
    // 会话写入悬挂期间：管理停用正常提交
    assert.equal((await api(adminUser, "PATCH", { disabled: true })).status, 200, "管理停用");
    epoch = userStore.getUser(users.alice.id)?.shares_epoch;
    assert.ok(epoch);
    assert.equal((await me(users.alice.cookie)).status, 401, "停用后 /me 401");
    // 账号表随后暂不可读
    usersUnreadable = true;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (usersUnreadable && String(args[0]).endsWith(usersPath)) throw new Error("EACCES: 模拟账号表暂不可读");
      return (originalReadFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    // 账号表不可读时的管理修改：503，且绝不写回
    const refused = await api(adminUser, "PATCH", { disabled: false });
    assert.equal(refused.status, 503, "账号表不可读时管理修改被拒绝");
    assert.equal(json(refused).code, "user_store_unavailable");
    // 释放会话写入：登记读到的是故障，不是空表 → 拒绝登记并把存储故障映射为结构化 503，而不是写回
    releaseWrite!();
    const session = await creating;
    assert.equal(session.status, 503, "账号表不可读时新建会话登记失败（503 user_store_unavailable）");
    assert.equal(json(session).code, "user_store_unavailable");
  } finally {
    releaseWrite?.();
    usersUnreadable = false;
    fs.readFileSync = originalReadFileSync;
    fsp.writeFile = originalWriteFile;
    syncBuiltinESMExports();
  }
  const onDisk = JSON.parse(readFileSync(join(tmp, "data", "users.json"), "utf-8")) as { users: { id: string; disabled?: boolean; shares_epoch?: string | null; session_ids?: string[] }[] };
  const alice = onDisk.users.find((u) => u.id === users.alice.id);
  assert.ok(onDisk.users.some((u) => u.id === users.bob.id), "其他账号全部保留，没有被空表覆盖");
  assert.equal(alice?.disabled, true, "停用状态保留");
  assert.equal(alice?.shares_epoch, epoch, "失效边界保留");
  assert.deepEqual(alice?.session_ids, aliceBefore.session_ids, "登记失败的新建会话不挂在账号下");
  assert.equal((await me(users.alice.cookie)).status, 401, "恢复可读后仍是停用");
  assert.equal((await publicRead(token)).status, 404, "旧链接 404");
  // 显式启用：只恢复账号
  assert.equal((await api(adminUser, "PATCH", { disabled: false })).status, 200);
  assert.equal((await me(users.alice.cookie)).status, 200);
  assert.equal(userStore.getUser(users.alice.id)?.shares_epoch, epoch, "启用不改写失效边界");
  assert.equal(json(await api("/api/account/sessions", "GET", undefined, { Cookie: users.alice.cookie })).length, sessionsBefore.length, "启用后 alice 会话列表不变（登记失败的新建会话未挂载）");
  assert.equal((await publicRead(token)).status, 404, "启用后旧链接仍 404");
  const status2 = json(await api(shareUrl(sessions.a1), "GET", undefined, { Cookie: users.alice.cookie }));
  assert.equal(status2.shared, false);
  const renewed = await api(shareUrl(sessions.a1), "POST", { expected_share_id: null, report_version: status2.report.version }, { Cookie: users.alice.cookie });
  assert.equal(renewed.status, 200, "新建分享 200");
  const fresh = json(renewed);
  assert.equal((await publicRead(fresh.token)).status, 200, "新链接可读");
  assert.equal((await publicRead(token)).status, 404, "旧链接仍 404");
  assert.equal((await api(shareUrl(sessions.a1), "DELETE", { expected_share_id: fresh.share.id }, { Cookie: users.alice.cookie })).status, 200, "收尾撤销");
});

test("账号表并发写入防御：删除会话 / 删除账号跨文件 I/O 后只改最新账号表，期间的其他账号更新与停用状态不被覆盖", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const originalUnlink = fsp.unlink;
  const holdNextUnlink = () => {
    let hold = true;
    let release: (() => void) | null = null;
    let markHeld: (() => void) | null = null;
    const held = new Promise<void>((resolve) => { markHeld = resolve; });
    fsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
      if (hold && String(args[0]).includes(join("data", "sessions"))) {
        hold = false;
        markHeld!();
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return (originalUnlink as (...a: unknown[]) => unknown)(...args);
    }) as typeof fsp.unlink;
    syncBuiltinESMExports();
    return { held, release: () => release?.(), restore: () => { fsp.unlink = originalUnlink; syncBuiltinESMExports(); } };
  };

  // 删除会话：停在会话文件删除处，期间停用本人并修改另一账号的额度
  const doomed = await userStore.createUserSession(users.alice.id, "并发删除样本");
  assert.ok(doomed);
  const aliceLimit = userStore.getUser(users.alice.id)!.usage_limit;
  const gate = holdNextUnlink();
  try {
    const deleting = userStore.deleteUserSession(users.alice.id, doomed.id);
    await Promise.race([gate.held, new Promise((_, reject) => setTimeout(() => reject(new Error("会话文件删除未被扣住")), 5000).unref())]);
    assert.ok(userStore.disableUser(users.alice.id, true), "删除悬挂期间停用 alice");
    const epoch = userStore.getUser(users.alice.id)?.shares_epoch;
    assert.equal(userStore.setUserQuota(users.bob.id, 77)?.usage_limit, 77, "删除悬挂期间修改 bob 额度");
    gate.release();
    assert.equal(await deleting, true);
    const alice = userStore.getUser(users.alice.id)!;
    assert.equal(alice.disabled, true, "停用状态未被删除会话的写回覆盖");
    assert.equal(alice.shares_epoch, epoch, "失效边界未被覆盖");
    assert.equal(alice.session_ids.includes(doomed.id), false, "会话已从最新账号表移除");
    assert.equal(userStore.getUser(users.bob.id)?.usage_limit, 77, "其他账号的更新未被整表写回覆盖");
    assert.equal(alice.usage_limit, aliceLimit, "本人的其他字段不变");
  } finally {
    gate.release();
    gate.restore();
  }
  assert.equal(userStore.disableUser(users.alice.id, false)?.disabled, false, "收尾：重新启用 alice");

  // 删除账号：停在级联删除会话处，期间停用另一账号
  const carol = userStore.createUser({ email: "carol@example.com", password_hash: "x:y", usage_limit: 3 });
  const carolSession = await userStore.createUserSession(carol.id, "待级联删除");
  assert.ok(carolSession);
  const gate2 = holdNextUnlink();
  try {
    const removing = userStore.deleteUser(carol.id);
    await Promise.race([gate2.held, new Promise((_, reject) => setTimeout(() => reject(new Error("级联删除未被扣住")), 5000).unref())]);
    assert.ok(userStore.disableUser(users.bob.id, true), "删除悬挂期间停用 bob");
    const bobEpoch = userStore.getUser(users.bob.id)?.shares_epoch;
    gate2.release();
    assert.deepEqual(await removing, { deleted: true, sessions_cleaned: 1 });
    assert.equal(userStore.getUser(carol.id), null, "carol 已删除");
    const bob = userStore.getUser(users.bob.id)!;
    assert.equal(bob.disabled, true, "删除账号的写回没有覆盖期间对 bob 的停用");
    assert.equal(bob.shares_epoch, bobEpoch, "bob 的失效边界未被覆盖");
    assert.equal(userStore.getUser(users.alice.id)?.disabled, false, "alice 保持启用");
  } finally {
    gate2.release();
    gate2.restore();
  }
  assert.equal(userStore.disableUser(users.bob.id, false)?.disabled, false, "收尾：重新启用 bob");
  assert.equal(userStore.setUserQuota(users.bob.id, 10)?.usage_limit, 10, "收尾：恢复 bob 额度");
});

test("账号表故障转换为可处理的 HTTP 响应：注册 / 删除会话 / 管理删除返回 503，旧文件不被改写，删除可安全重试；零额度拒绝不写账号表（复核 P2 / P3）", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalUnlink = fsp.unlink;
  const originalWriteFileSync = fs.writeFileSync;
  const usersPath = join(tmp, "data", "users.json");
  const assertStoreUnchanged = (expected: string, label: string) => assert.equal(readFileSync(usersPath, "utf-8"), expected, label);

  // ── 注册：账号表暂不能解析 → 503，文件保持原样，恢复后可注册 ──
  const backup = readFileSync(usersPath, "utf-8");
  writeFileSync(usersPath, "{");
  let registered;
  try {
    registered = await api("/api/account/register", "POST", { email: "fault@example.com", password: "ProbePass123!" });
    assert.equal(registered.status, 503, "注册在账号表故障时返回 503，而不是让异常越过 HTTP 回调");
    assert.equal(json(registered).code, "user_store_unavailable");
    assertStoreUnchanged("{", "故障期间旧文件（哪怕已损坏）没有被改写");
  } finally {
    writeFileSync(usersPath, backup);
  }
  const afterRestore = await api("/api/account/register", "POST", { email: "fault@example.com", password: "ProbePass123!" });
  assert.equal(afterRestore.status, 201, "恢复后注册正常");
  const faultUser = userStore.findUserByEmail("fault@example.com")!;
  assert.ok(faultUser, "恢复后注册的账号已落盘");

  // ── 管理删除：账号表故障时 503（而不是把"读不到"当成"不存在"的 404）──
  const latest = readFileSync(usersPath, "utf-8");
  writeFileSync(usersPath, "{");
  try {
    const refused = await api(`/api/admin/users/${faultUser.id}`, "DELETE");
    assert.equal(refused.status, 503, "账号表故障时管理删除返回 503");
    assert.equal(json(refused).code, "user_store_unavailable");
    assertStoreUnchanged("{", "管理删除没有改写故障文件");
  } finally {
    writeFileSync(usersPath, latest);
  }
  assert.equal(userStore.getUser(faultUser.id)?.email, "fault@example.com", "账号表已恢复");

  // ── 删除会话：文件 unlink 后、提交账号表前发生故障 → 503，重试幂等补上移除 ──
  const doomed = await userStore.createUserSession(users.alice.id, "故障中删除");
  assert.ok(doomed);
  const sessionFile = join(tmp, "data", "sessions", `${doomed.id}.json`);
  const beforeDelete = readFileSync(usersPath, "utf-8");
  let corruptOnce = true;
  fsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
    const result = await (originalUnlink as (...a: unknown[]) => unknown)(...args);
    if (corruptOnce && String(args[0]) === sessionFile) {
      corruptOnce = false;
      writeFileSync(usersPath, "{");
    }
    return result;
  }) as typeof fsp.unlink;
  syncBuiltinESMExports();
  let refusedDelete;
  try {
    refusedDelete = await api(`/api/account/sessions/${doomed.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  } finally {
    fsp.unlink = originalUnlink;
    syncBuiltinESMExports();
  }
  assert.equal(refusedDelete.status, 503, "删除在账号表提交前遇到故障 → 503");
  assert.equal(json(refusedDelete).code, "user_store_unavailable");
  assert.equal(existsSync(sessionFile), false, "会话文件已删除");
  assertStoreUnchanged("{", "故障期间账号表没有被改写");
  writeFileSync(usersPath, beforeDelete);
  assert.ok(userStore.getUser(users.alice.id)!.session_ids.includes(doomed.id), "恢复后账号表仍引用该会话（提交未发生）");
  const retried = await api(`/api/account/sessions/${doomed.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  assert.equal(retried.status, 200, "恢复后重试删除成功（幂等）");
  assert.equal(userStore.getUser(users.alice.id)!.session_ids.includes(doomed.id), false, "重试补上了账号表的移除");

  // ── 零额度拒绝：没有状态变化就不重写账号表（即使账号表此时拒绝写入也应保持 403）──
  assert.ok(userStore.setUserQuota(users.bob.id, 0));
  const bobBefore = userStore.getUser(users.bob.id)!;
  const messagesBefore = (json(await api(`/api/account/sessions/${sessions.b1.id}`, "GET", undefined, { Cookie: users.bob.cookie })).messages as unknown[]).length;
  let refuseWrites = true;
  fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
    if (refuseWrites && String(args[0]).includes("users.json")) throw Object.assign(new Error("EACCES: 模拟账号表拒绝写入"), { code: "EACCES" });
    return (originalWriteFileSync as (...a: unknown[]) => unknown)(...args);
  }) as typeof fs.writeFileSync;
  syncBuiltinESMExports();
  let chat;
  try {
    chat = await api(`/api/account/sessions/${sessions.b1.id}/chat`, "POST", { message: "零额度提问", turn_id: "turn_zero_quota", request_id: "req_zero_quota" }, { Cookie: users.bob.cookie });
  } finally {
    refuseWrites = false;
    fs.writeFileSync = originalWriteFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(chat.status, 403, "零额度拒绝保持既有 403 语义，而不是因写账号表失败变成 500");
  assert.equal(json(chat).remaining, 0);
  const bobAfter = userStore.getUser(users.bob.id)!;
  assert.equal(bobAfter.usage_count, bobBefore.usage_count, "没有扣次");
  assert.equal(bobAfter.usage_limit, 0, "账号表未被重写");
  const b1 = await api(`/api/account/sessions/${sessions.b1.id}`, "GET", undefined, { Cookie: users.bob.cookie });
  assert.equal((json(b1).messages as unknown[]).length, messagesBefore, "没有消息落盘");
  // 收尾：恢复 bob 额度、删除故障测试账号
  assert.ok(userStore.setUserQuota(users.bob.id, 10));
  assert.deepEqual(await userStore.deleteUser(faultUser.id), { deleted: true, sessions_cleaned: 0 });
});

test("会话删除与账号表写入故障防御：归属不一致拒绝删除、文件删不掉保留索引可重试、账号表替换失败与用量读取故障统一 503（复核 P1 / P2）", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalUnlink = fsp.unlink;
  const originalReadFile = fsp.readFile;
  const originalRenameSync = fs.renameSync;
  const usersPath = join(tmp, "data", "users.json");
  const readUsers = () => JSON.parse(readFileSync(usersPath, "utf-8")) as { users: { id: string; session_ids: string[]; shares_epoch?: string; disabled?: boolean }[] };
  const writeUsers = (data: ReturnType<typeof readUsers>) => writeFileSync(usersPath, JSON.stringify(data, null, 2));
  const tmpLeftovers = () => readdirSync(join(tmp, "data")).filter((name) => name.startsWith("users.json") && name.endsWith(".tmp"));
  const sessionFile = (id: string) => join(tmp, "data", "sessions", `${id}.json`);

  // ── P1：账号索引列有该会话，但会话文件明确标记为他人 → 安全拒绝并保留数据 ──
  const foreign = await userStore.createUserSession(users.bob.id, "bob 的会话（被错误登记到 alice）");
  assert.ok(foreign);
  const ledger = readUsers();
  ledger.users.find((u) => u.id === users.alice.id)!.session_ids.push(foreign.id);
  writeUsers(ledger);
  const aliceSessionsBefore = readUsers().users.find((u) => u.id === users.alice.id)!.session_ids;
  const refusedOwner = await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  assert.equal(refusedOwner.status, 404, "归属不一致时拒绝删除（不是 200）");
  assert.equal(existsSync(sessionFile(foreign.id)), true, "他人所有的会话文件未被删除");
  assert.deepEqual(readUsers().users.find((u) => u.id === users.alice.id)!.session_ids, aliceSessionsBefore, "拒绝时账号索引不变");
  const bobStillOwns = await api(`/api/account/sessions/${foreign.id}`, "GET", undefined, { Cookie: users.bob.cookie });
  assert.equal(bobStillOwns.status, 200, "文件真正的主人仍可访问");
  // 收尾：纠正索引，由真正的主人删除
  const fixed = readUsers();
  const alice = fixed.users.find((u) => u.id === users.alice.id)!;
  alice.session_ids = alice.session_ids.filter((sid) => sid !== foreign.id);
  writeUsers(fixed);
  assert.equal((await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.bob.cookie })).status, 200);

  // ── P2：会话文件 unlink 失败（EACCES）→ 明确错误、索引保留、可重试 ──
  const doomed = await userStore.createUserSession(users.alice.id, "文件删不掉的会话");
  assert.ok(doomed);
  await sessionStore.appendChatMessages(doomed.id, reportMessages("toolu_doomed"));
  const doomedShare = shareUrl({ id: doomed.id, toolId: "toolu_doomed" });
  const shareStatus = json(await api(doomedShare, "GET", undefined, { Cookie: users.alice.cookie }));
  const published = await api(doomedShare, "POST", { expected_share_id: null, report_version: shareStatus.report.version }, { Cookie: users.alice.cookie });
  assert.equal(published.status, 200, "前置：为该会话创建分享");
  const token = json(published).token as string;
  let denyUnlink = true;
  fsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
    if (denyUnlink && String(args[0]) === sessionFile(doomed.id)) throw Object.assign(new Error("EACCES: 模拟会话文件删不掉"), { code: "EACCES" });
    return (originalUnlink as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.unlink;
  syncBuiltinESMExports();
  let refusedUnlink;
  try {
    refusedUnlink = await api(`/api/account/sessions/${doomed.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  } finally {
    denyUnlink = false;
    fsp.unlink = originalUnlink;
    syncBuiltinESMExports();
  }
  assert.equal(refusedUnlink.status, 503, "文件删除失败返回明确错误，而不是 200");
  assert.equal(json(refusedUnlink).code, "session_file_unavailable");
  assert.equal(existsSync(sessionFile(doomed.id)), true, "会话文件仍在");
  assert.ok(userStore.getUser(users.alice.id)!.session_ids.includes(doomed.id), "账号索引未移除，保留重试能力");
  assert.equal((await publicRead(token)).status, 200, "分享快照未被清理（删除没有半途提交）");
  const retriedUnlink = await api(`/api/account/sessions/${doomed.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  assert.equal(retriedUnlink.status, 200, "故障移除后重试删除成功");
  assert.equal(existsSync(sessionFile(doomed.id)), false);
  assert.equal(userStore.getUser(users.alice.id)!.session_ids.includes(doomed.id), false, "重试后索引移除");
  assert.equal((await publicRead(token)).status, 404, "重试后分享快照已清理");

  // ── P2：账号表原子替换失败（EIO）→ 503 user_store_unavailable，旧文件字节不变、无临时文件、恢复后可写 ──
  const bytesBefore = readFileSync(usersPath, "utf-8");
  const epochBefore = userStore.getUser(users.alice.id)!.shares_epoch;
  let denyRename = true;
  fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    if (denyRename && String(args[1]).endsWith("users.json")) throw Object.assign(new Error("EIO: 模拟原子替换失败"), { code: "EIO" });
    return (originalRenameSync as (...a: unknown[]) => unknown)(...args);
  }) as typeof fs.renameSync;
  syncBuiltinESMExports();
  let refusedWrite;
  try {
    refusedWrite = await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: true });
    assert.equal(refusedWrite.status, 503, "账号表写入失败映射为 503（不是通用 500）");
    assert.equal(json(refusedWrite).code, "user_store_unavailable");
    assert.equal(readFileSync(usersPath, "utf-8"), bytesBefore, "旧文件字节保持");
    assert.deepEqual(tmpLeftovers(), [], "不留临时文件");
  } finally {
    denyRename = false;
    fs.renameSync = originalRenameSync;
    syncBuiltinESMExports();
  }
  assert.equal(userStore.getUser(users.alice.id)!.disabled, false, "失败的写入没有部分生效");
  const writeAfter = await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: true });
  assert.equal(writeAfter.status, 200, "故障移除后同一修改提交成功");
  assert.equal(userStore.getUser(users.alice.id)!.disabled, true);
  assert.notEqual(userStore.getUser(users.alice.id)!.shares_epoch, epochBefore, "停用同时改写失效代际");
  assert.equal((await api(`/api/admin/users/${users.alice.id}`, "PATCH", { disabled: false })).status, 200);

  // ── P2：聊天提交在鉴权之后、计费预留之前遇到账号表不可读 → 503，未扣次、未落盘、故障文件不被改写 ──
  assert.ok(userStore.setUserQuota(users.bob.id, 10));
  const bobBefore = userStore.getUser(users.bob.id)!;
  const b1File = sessionFile(sessions.b1.id);
  const b1Before = JSON.parse(readFileSync(b1File, "utf-8")) as { messages: unknown[] };
  const usersBackup = readFileSync(usersPath, "utf-8");
  let corruptOnce = true;
  fsp.readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    const result = await (originalReadFile as (...a: unknown[]) => unknown)(...args);
    // 会话文件在 beginChat 里被读取（已过鉴权）、计费预留之前 —— 此刻写坏账号表
    if (corruptOnce && String(args[0]) === b1File) {
      corruptOnce = false;
      writeFileSync(usersPath, "{");
    }
    return result;
  }) as typeof fsp.readFile;
  syncBuiltinESMExports();
  let chat;
  let usersDuringFault = "";
  try {
    chat = await api(`/api/account/sessions/${sessions.b1.id}/chat`, "POST", { message: "账号表故障时的提问", turn_id: "turn_store_fault", request_id: "req_store_fault" }, { Cookie: users.bob.cookie });
    usersDuringFault = readFileSync(usersPath, "utf-8");
  } finally {
    fsp.readFile = originalReadFile;
    syncBuiltinESMExports();
    writeFileSync(usersPath, usersBackup);
  }
  assert.equal(chat.status, 503, "用量读取故障映射为 503（不是 500 保存消息失败）");
  assert.equal(json(chat).code, "user_store_unavailable");
  assert.equal(usersDuringFault, "{", "故障文件没有被改写");
  const bobAfter = userStore.getUser(users.bob.id)!;
  assert.equal(bobAfter.usage_count, bobBefore.usage_count, "未扣次");
  assert.equal(bobAfter.usage_limit, 10, "零额度 / 计费语义不变");
  assert.deepEqual(JSON.parse(readFileSync(b1File, "utf-8")).messages, b1Before.messages, "没有消息落盘");
  assert.deepEqual(tmpLeftovers(), []);
});

test("删除校验区分缺失与故障：会话文件读不到 / 解析不了时安全拒绝并保留文件、索引与分享；只有确认不存在才补提交；admin 删除与级联删除同样区分（复核 P1）", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const originalReadFile = fsp.readFile;
  const originalUnlink = fsp.unlink;
  const usersPath = join(tmp, "data", "users.json");
  const readUsers = () => JSON.parse(readFileSync(usersPath, "utf-8")) as { users: { id: string; session_ids: string[] }[] };
  const writeUsers = (data: ReturnType<typeof readUsers>) => writeFileSync(usersPath, JSON.stringify(data, null, 2));
  const sessionFile = (id: string) => join(tmp, "data", "sessions", `${id}.json`);
  // 同一进程里对 readFile 只打一次补丁（用可变的 unreadable 控制故障目标），结束时在 finally 恢复
  let unreadable: string | null = null;
  fsp.readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    if (unreadable && String(args[0]) === unreadable) throw Object.assign(new Error("EACCES: 模拟会话文件暂不可读"), { code: "EACCES" });
    return (originalReadFile as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.readFile;
  syncBuiltinESMExports();
  const restoreRead = () => { fsp.readFile = originalReadFile; syncBuiltinESMExports(); };
  try {

  // ── 归属不一致 + 文件暂不可读：不能把"读不到"当成"不存在"去跳过归属校验 ──
  const foreign = await userStore.createUserSession(users.bob.id, "bob 的会话（被错误登记到 alice）");
  assert.ok(foreign);
  const ledger = readUsers();
  ledger.users.find((u) => u.id === users.alice.id)!.session_ids.push(foreign.id);
  writeUsers(ledger);
  const aliceIndexBefore = readUsers().users.find((u) => u.id === users.alice.id)!.session_ids;
  unreadable = sessionFile(foreign.id);
  let refusedUnreadable;
  try {
    refusedUnreadable = await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  } finally {
    unreadable = null;
  }
  assert.equal(refusedUnreadable.status, 503, "文件读不到时拒绝删除（可处理的存储错误），而不是 200");
  assert.equal(json(refusedUnreadable).code, "session_file_unavailable");
  assert.equal(existsSync(sessionFile(foreign.id)), true, "他人所有的会话文件未被删除");
  assert.deepEqual(readUsers().users.find((u) => u.id === users.alice.id)!.session_ids, aliceIndexBefore, "账号索引未改动");
  assert.equal((await api(`/api/account/sessions/${foreign.id}`, "GET", undefined, { Cookie: users.bob.cookie })).status, 200, "故障移除后真正的主人仍可访问");
  // 收尾：纠正索引，由真正的主人删除
  const fixed = readUsers();
  const alice = fixed.users.find((u) => u.id === users.alice.id)!;
  alice.session_ids = alice.session_ids.filter((sid) => sid !== foreign.id);
  writeUsers(fixed);
  assert.equal((await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.bob.cookie })).status, 200);

  // ── 本人会话文件暂不可读 / 解析失败：同样安全拒绝，文件、索引与分享都保留；恢复后可删 ──
  const own = await userStore.createUserSession(users.alice.id, "本人但暂不可读的会话");
  assert.ok(own);
  await sessionStore.appendChatMessages(own.id, reportMessages("toolu_unreadable"));
  const ownShare = shareUrl({ id: own.id, toolId: "toolu_unreadable" });
  const ownStatus = json(await api(ownShare, "GET", undefined, { Cookie: users.alice.cookie }));
  const ownToken = json(await api(ownShare, "POST", { expected_share_id: null, report_version: ownStatus.report.version }, { Cookie: users.alice.cookie })).token as string;
  assert.equal((await publicRead(ownToken)).status, 200, "前置：分享有效");
  unreadable = sessionFile(own.id);
  let refusedOwn;
  try {
    refusedOwn = await api(`/api/account/sessions/${own.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  } finally {
    unreadable = null;
  }
  assert.equal(refusedOwn.status, 503, "本人会话文件读不到时也拒绝删除");
  assert.equal(json(refusedOwn).code, "session_file_unavailable");
  assert.equal(existsSync(sessionFile(own.id)), true, "文件保留");
  assert.ok(userStore.getUser(users.alice.id)!.session_ids.includes(own.id), "索引保留");
  assert.equal((await publicRead(ownToken)).status, 200, "分享数据保留");
  // 解析失败：所有者无法可靠核对
  const ownBytes = readFileSync(sessionFile(own.id), "utf-8");
  writeFileSync(sessionFile(own.id), "{");
  let refusedCorrupt;
  try {
    refusedCorrupt = await api(`/api/account/sessions/${own.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  } finally {
    writeFileSync(sessionFile(own.id), ownBytes);
  }
  assert.equal(refusedCorrupt.status, 503, "会话文件解析失败时拒绝删除");
  assert.equal(json(refusedCorrupt).code, "session_file_unavailable");
  assert.ok(userStore.getUser(users.alice.id)!.session_ids.includes(own.id), "解析失败时索引保留");
  const deletedOwn = await api(`/api/account/sessions/${own.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  assert.equal(deletedOwn.status, 200, "恢复后删除成功");
  assert.equal((await publicRead(ownToken)).status, 404);

  // ── 文件确实不存在（ENOENT）：仍允许幂等补提交 ──
  const vanished = await userStore.createUserSession(users.alice.id, "文件已不在的会话");
  assert.ok(vanished);
  rmSync(sessionFile(vanished.id), { force: true });
  const compensated = await api(`/api/account/sessions/${vanished.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
  assert.equal(compensated.status, 200, "确认文件不存在时补交索引移除");
  assert.equal(userStore.getUser(users.alice.id)!.session_ids.includes(vanished.id), false);

  // ── admin DELETE /api/sessions/:id：删不掉 → 503 并保留文件；删掉 → 204；不存在 → 404 ──
  const adminTarget = await userStore.createUserSession(users.alice.id, "admin 删除目标");
  assert.ok(adminTarget);
  let denyAdminUnlink = true;
  fsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
    if (denyAdminUnlink && String(args[0]) === sessionFile(adminTarget.id)) throw Object.assign(new Error("EACCES: 模拟删不掉"), { code: "EACCES" });
    return (originalUnlink as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.unlink;
  syncBuiltinESMExports();
  let adminRefused;
  try {
    adminRefused = await api(`/api/sessions/${adminTarget.id}`, "DELETE");
  } finally {
    denyAdminUnlink = false;
    fsp.unlink = originalUnlink;
    syncBuiltinESMExports();
  }
  assert.equal(adminRefused.status, 503, "admin 删除在文件删不掉时返回明确错误，而不是 204");
  assert.equal(json(adminRefused).code, "session_file_unavailable");
  assert.equal(existsSync(sessionFile(adminTarget.id)), true, "文件保留");
  assert.equal((await api(`/api/sessions/${adminTarget.id}`, "DELETE")).status, 204, "故障移除后 admin 删除成功");
  assert.equal((await api(`/api/sessions/${adminTarget.id}`, "DELETE")).status, 404, "已不存在的会话 admin 删除返回 404");
  // admin 删除只删文件不改编者索引：本人再删走补提交
  assert.equal((await api(`/api/account/sessions/${adminTarget.id}`, "DELETE", undefined, { Cookie: users.alice.cookie })).status, 200);

  // ── 级联删除（删除账号）：明确属于他人的、读不到的文件跳过并保留，只清理确认属于本人的 ──
  const temp = userStore.createUser({ email: "cascade@example.com", password_hash: "x:y", usage_limit: 5 });
  const tempCookie = `${auth.USER_COOKIE_NAME}=${auth.createSessionToken(temp.id)}`;
  const tempFirst = await userStore.createUserSession(temp.id, "临时账号首会话");
  const tempOwn = await userStore.createUserSession(temp.id, "临时账号自己的会话");
  const tempForeign = await userStore.createUserSession(users.bob.id, "bob 的会话（登记到临时账号）");
  assert.ok(tempFirst && tempOwn && tempForeign);
  const cascadeLedger = readUsers();
  cascadeLedger.users.find((u) => u.id === temp.id)!.session_ids.push(tempForeign.id);
  writeUsers(cascadeLedger);
  unreadable = sessionFile(tempFirst.id);
  let cascade;
  try {
    cascade = await api(`/api/admin/users/${temp.id}`, "DELETE");
  } finally {
    unreadable = null;
  }
  assert.equal(cascade.status, 200, "级联删除完成");
  assert.equal(json(cascade).sessions_cleaned, 1, "只把确认属于本人且删掉的文件记为已清理");
  assert.equal(userStore.getUser(temp.id), null, "账号已删除");
  assert.equal(existsSync(sessionFile(tempOwn.id)), false, "本人的会话文件已删除");
  assert.equal(existsSync(sessionFile(tempFirst.id)), true, "读不到的文件保留");
  assert.equal(existsSync(sessionFile(tempForeign.id)), true, "属于他人的文件保留");
  assert.equal((await api(`/api/account/sessions/${tempForeign.id}`, "GET", undefined, { Cookie: users.bob.cookie })).status, 200, "他人仍可访问");
  assert.equal((await api(`/api/account/sessions/${tempForeign.id}`, "DELETE", undefined, { Cookie: users.bob.cookie })).status, 200);
  assert.equal(tempCookie.length > 0, true);
  rmSync(sessionFile(tempFirst.id), { force: true });
  } finally {
    restoreRead();
  }
});

test("删除契约：拒绝删除不取消运行中的调查、合法删除仍终止；记录结构严格校验（有效旧格式兼容、异常数据保留）；级联只计实际移除的文件（复核 P2 / P3）", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalReadFile = fsp.readFile;
  const originalUnlink = fsp.unlink;
  const originalRenameSync = fs.renameSync;
  const usersPath = join(tmp, "data", "users.json");
  const readUsers = () => JSON.parse(readFileSync(usersPath, "utf-8")) as { users: { id: string; session_ids: string[] }[] };
  const writeUsers = (data: ReturnType<typeof readUsers>) => writeFileSync(usersPath, JSON.stringify(data, null, 2));
  const sessionFile = (id: string) => join(tmp, "data", "sessions", `${id}.json`);
  const registerRun = (id: string) => {
    const controller = new AbortController();
    let cancels = 0;
    runs.runningExplorations.set(id, { explorationId: `exp_${id}`, abortController: controller, onCancel: () => { cancels++; } });
    return { controller, cancels: () => cancels };
  };
  let unreadable: string | null = null;
  let denyUnlink: string | null = null;
  fsp.readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    if (unreadable && String(args[0]) === unreadable) throw Object.assign(new Error("EACCES: 模拟会话文件暂不可读"), { code: "EACCES" });
    return (originalReadFile as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.readFile;
  fsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
    if (denyUnlink && String(args[0]) === denyUnlink) throw Object.assign(new Error("EIO: 模拟 unlink 失败"), { code: "EIO" });
    return (originalUnlink as (...a: unknown[]) => unknown)(...args);
  }) as typeof fsp.unlink;
  syncBuiltinESMExports();
  try {
    // ── P2：归属不一致夹具 + B 的会话正在运行 —— A 的删除被拒绝时不得取消 B 的调查 ──
    const foreign = await userStore.createUserSession(users.bob.id, "bob 正在调查的会话");
    assert.ok(foreign);
    const ledger = readUsers();
    ledger.users.find((u) => u.id === users.alice.id)!.session_ids.push(foreign.id);
    writeUsers(ledger);
    const run = registerRun(foreign.id);
    const refusedReadable = await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
    assert.equal(refusedReadable.status, 404, "可读且归属他人：404");
    assert.equal(run.controller.signal.aborted, false, "可读拒绝：未中止运行中的调查");
    assert.equal(run.cancels(), 0, "可读拒绝：取消回调 0 次");
    unreadable = sessionFile(foreign.id);
    const refusedUnreadable = await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
    unreadable = null;
    assert.equal(refusedUnreadable.status, 503, "文件读不到：503");
    assert.equal(run.controller.signal.aborted, false, "读故障拒绝：未中止运行中的调查");
    assert.equal(run.cancels(), 0, "读故障拒绝：取消回调 0 次");
    denyUnlink = sessionFile(foreign.id);
    // 本人合法删除但文件删不掉：归属已确认、用户明确要删 → 仍按既有语义终止调查（与合法删除一致），文件保留可重试
    const bobRefusedUnlink = await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.bob.cookie });
    denyUnlink = null;
    assert.equal(bobRefusedUnlink.status, 503, "本人删除但文件删不掉：503");
    assert.equal(json(bobRefusedUnlink).code, "session_file_unavailable");
    assert.equal(existsSync(sessionFile(foreign.id)), true, "删不掉时文件保留");
    assert.equal(run.controller.signal.aborted, true, "本人合法删除即使文件删不掉也终止调查（用户明确要删）");
    assert.equal(run.cancels(), 1, "取消回调一次");
    assert.equal(runs.runningExplorations.has(foreign.id), false, "运行记录已移除");
    // 合法删除：本人、文件可读可删 → 200
    const legit = await api(`/api/account/sessions/${foreign.id}`, "DELETE", undefined, { Cookie: users.bob.cookie });
    assert.equal(legit.status, 200, "合法删除成功");
    assert.equal(run.cancels(), 1, "重试不再重复取消");
    assert.equal(existsSync(sessionFile(foreign.id)), false);
    const fixed = readUsers();
    const alice = fixed.users.find((u) => u.id === users.alice.id)!;
    alice.session_ids = alice.session_ids.filter((sid) => sid !== foreign.id);
    writeUsers(fixed);

    // ── P2：记录结构严格校验 —— 可解析但异常的数据保留；有效旧格式兼容 ──
    const shapes: [string, string][] = [
      ["数组", "[]"],
      ["空对象", "{}"],
      ["id 指向同账号另一会话", JSON.stringify({ id: sessions.a1.id, title: "冒名", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [], messages: [] })],
      ["owner_id 类型错误", JSON.stringify({ id: "", owner_id: 5, title: "x", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [] })],
      ["messages 类型错误", JSON.stringify({ id: "", title: "x", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [], messages: "none" })],
    ];
    for (const [label, template] of shapes) {
      const target = await userStore.createUserSession(users.alice.id, `异常结构：${label}`);
      assert.ok(target);
      const bytes = template.replace('"id":""', `"id":"${target.id}"`);
      writeFileSync(sessionFile(target.id), bytes);
      const refused = await api(`/api/account/sessions/${target.id}`, "DELETE", undefined, { Cookie: users.alice.cookie });
      assert.equal(refused.status, 503, `${label}：拒绝删除并暴露格式故障，而不是 404 / 200`);
      assert.equal(json(refused).code, "session_file_unavailable");
      assert.equal(readFileSync(sessionFile(target.id), "utf-8"), bytes, `${label}：文件字节保留`);
      assert.ok(userStore.getUser(users.alice.id)!.session_ids.includes(target.id), `${label}：索引保留`);
      // admin 删除同样不放行异常结构
      const adminRefused = await api(`/api/sessions/${target.id}`, "DELETE");
      assert.equal(adminRefused.status, 503, `${label}：admin 删除拒绝`);
      assert.equal(readFileSync(sessionFile(target.id), "utf-8"), bytes, `${label}：admin 拒绝后文件保留`);
      // 收尾：恢复为合法记录后由本人删除
      writeFileSync(sessionFile(target.id), JSON.stringify({ id: target.id, owner_id: users.alice.id, title: "恢复", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [], messages: [] }));
      assert.equal((await api(`/api/account/sessions/${target.id}`, "DELETE", undefined, { Cookie: users.alice.cookie })).status, 200, `${label}：恢复后删除成功`);
    }
    // 有效旧格式：缺 owner_id 与 messages → 读取与删除都兼容
    const legacy = await userStore.createUserSession(users.alice.id, "旧格式会话");
    assert.ok(legacy);
    writeFileSync(sessionFile(legacy.id), JSON.stringify({ id: legacy.id, title: "旧格式", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [] }));
    assert.equal((await api(`/api/account/sessions/${legacy.id}`, "GET", undefined, { Cookie: users.alice.cookie })).status, 200, "旧格式 GET 兼容");
    assert.equal((await api(`/api/account/sessions/${legacy.id}`, "DELETE", undefined, { Cookie: users.alice.cookie })).status, 200, "旧格式 DELETE 兼容");
    // admin 删除：有效旧文件 204、不存在 404、坏语法 503
    const adminLegacy = await userStore.createUserSession(users.alice.id, "admin 删除的旧格式");
    writeFileSync(sessionFile(adminLegacy.id), JSON.stringify({ id: adminLegacy.id, title: "旧格式", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [] }));
    assert.equal((await api(`/api/sessions/${adminLegacy.id}`, "DELETE")).status, 204, "admin 删除有效旧文件 204");
    assert.equal((await api(`/api/sessions/${adminLegacy.id}`, "DELETE")).status, 404, "admin 删除不存在的会话 404");
    const adminCorrupt = await userStore.createUserSession(users.alice.id, "admin 删除的坏语法");
    writeFileSync(sessionFile(adminCorrupt.id), "{");
    const adminCorruptRes = await api(`/api/sessions/${adminCorrupt.id}`, "DELETE");
    assert.equal(adminCorruptRes.status, 503, "admin 删除坏语法文件 503（区分缺失与故障），而不是 404");
    assert.equal(readFileSync(sessionFile(adminCorrupt.id), "utf-8"), "{", "坏语法文件保留");

    // ── P3：级联只把本次实际移除的文件计入 sessions_cleaned；已缺失只清理登记 ──
    const temp = userStore.createUser({ email: "cascade-count@example.com", password_hash: "x:y", usage_limit: 5 });
    const tempOwn = await userStore.createUserSession(temp.id, "本次会删掉的会话");
    const tempMissing = await userStore.createUserSession(temp.id, "文件已缺失的会话");
    assert.ok(tempOwn && tempMissing);
    rmSync(sessionFile(tempMissing.id), { force: true });
    const cascade = await api(`/api/admin/users/${temp.id}`, "DELETE");
    assert.equal(cascade.status, 200);
    assert.equal(json(cascade).sessions_cleaned, 1, "只计实际移除的 1 个文件，已缺失的不计");
    assert.equal(userStore.getUser(temp.id), null);
    assert.equal(existsSync(sessionFile(tempOwn.id)), false);
    // 提交失败后重试：重试那次没有删文件，计数应为 0
    const temp2 = userStore.createUser({ email: "cascade-retry@example.com", password_hash: "x:y", usage_limit: 5 });
    const temp2Own = await userStore.createUserSession(temp2.id, "提交失败前已删的会话");
    assert.ok(temp2Own);
    let denyRename = true;
    fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
      if (denyRename && String(args[1]).endsWith("users.json")) throw Object.assign(new Error("EIO: 模拟账号表提交失败"), { code: "EIO" });
      return (originalRenameSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    let first;
    try {
      first = await api(`/api/admin/users/${temp2.id}`, "DELETE");
    } finally {
      denyRename = false;
      fs.renameSync = originalRenameSync;
      syncBuiltinESMExports();
    }
    assert.equal(first.status, 503, "账号表提交失败 → 503");
    assert.equal(json(first).code, "user_store_unavailable");
    assert.equal(existsSync(sessionFile(temp2Own.id)), false, "会话文件在提交前已删除");
    assert.ok(userStore.getUser(temp2.id), "账号仍在（提交未发生）");
    const retried = await api(`/api/admin/users/${temp2.id}`, "DELETE");
    assert.equal(retried.status, 200, "恢复后重试成功");
    assert.equal(json(retried).sessions_cleaned, 0, "重试那次没有移除文件，计数为 0");
    assert.equal(userStore.getUser(temp2.id), null);
    // 收尾：admin 删除留下的坏语法文件由本人走补提交不行（文件仍在），直接移除文件后补提交
    rmSync(sessionFile(adminCorrupt.id), { force: true });
    assert.equal((await api(`/api/account/sessions/${adminCorrupt.id}`, "DELETE", undefined, { Cookie: users.alice.cookie })).status, 200, "收尾：文件移除后补提交索引");
  } finally {
    fsp.readFile = originalReadFile;
    fsp.unlink = originalUnlink;
    fs.renameSync = originalRenameSync;
    syncBuiltinESMExports();
    runs.runningExplorations.clear();
  }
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
