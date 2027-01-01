// fin-trace #74 阶段 2 第三轮复核：账号存储故障在生产入口上的行为
// 运行: npx tsx tests/unit/account-store-server.test.ts
//
// 用真实的 src/index.ts 子进程接收回环请求，验证账号表（users.json）暂不能解析时：
//   - 正常注册 / 管理删除 / 新建会话返回结构化 503 user_store_unavailable，而不是连接重置
//   - 服务继续运行（健康检查 200、进程不退出），故障文件不被改写为空表
//   - 文件恢复后同一入口立即可用，既有账号状态保留
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = resolve(process.cwd());
const root = mkdtempSync(join(tmpdir(), "fin-trace-store-fault-"));
mkdirSync(join(root, "data"));
writeFileSync(join(root, "config.json"), JSON.stringify({
  llm: { provider: "openai", model: "fake", base_url: "http://127.0.0.1:1", max_tokens: 32000, api_key: "" },
  mcp: { servers: { "knowledge-graph": { url: "http://127.0.0.1:1/mcp", transport: "streamable-http", api_key: "" } } },
  intelligence: { enabled: false },
}));
// 预载钩子：按标记文件注入文件系统故障（与审查探针同一手法），不依赖操作系统权限语义
//   deny-session-unlink（内容为会话 id）→ 该会话文件 unlink 抛 EACCES
//   deny-session-read （内容为会话 id）→ 该会话文件 readFile 抛 EACCES
//   deny-users-rename                 → users.json 的原子替换 rename 抛 EIO
const preload = join(root, "storage-faults.mjs");
writeFileSync(preload, [
  "import fsSync from 'node:fs';",
  "import fsAsync from 'node:fs/promises';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "const marker = (name) => { try { return fsSync.readFileSync(name, 'utf-8').trim(); } catch { return null; } };",
  "const originalUnlink = fsAsync.unlink;",
  "fsAsync.unlink = async (path, ...args) => {",
  "  const denied = marker('deny-session-unlink');",
  "  if (denied && String(path).endsWith(denied + '.json')) throw Object.assign(new Error('synthetic unlink denied'), { code: 'EACCES' });",
  "  return originalUnlink(path, ...args);",
  "};",
  "const originalReadFile = fsAsync.readFile;",
  "fsAsync.readFile = async (path, ...args) => {",
  "  const denied = marker('deny-session-read');",
  "  if (denied && String(path).endsWith(denied + '.json')) throw Object.assign(new Error('synthetic read denied'), { code: 'EACCES' });",
  "  return originalReadFile(path, ...args);",
  "};",
  "const originalRename = fsSync.renameSync;",
  "fsSync.renameSync = (from, to, ...args) => {",
  "  if (marker('deny-users-rename') && String(to).endsWith('users.json')) throw Object.assign(new Error('synthetic rename failed'), { code: 'EIO' });",
  "  return originalRename(from, to, ...args);",
  "};",
  "syncBuiltinESMExports();",
].join("\n"));

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolvePort(port));
    });
  });
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const usersPath = join(root, "data", "users.json");

let child: ChildProcess | null = null;
const exits: (number | null)[] = [];

async function call(path: string, init: { method?: string; body?: unknown; cookie?: string; admin?: string } = {}) {
  const response = await fetch(base + path, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.cookie ? { Cookie: init.cookie } : {}),
      ...(init.admin ? { "X-Admin-Token": init.admin } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON */ }
  return { status: response.status, data, headers: response.headers, text };
}

async function waitForHealth(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child?.exitCode !== null) throw new Error(`服务进程提前退出，退出码 ${child?.exitCode}`);
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch { /* 尚未监听 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("服务未在时限内就绪");
}

test("账号存储故障：生产入口返回结构化 503、服务存活、旧文件不被改写、恢复后立即可用", async (t) => {
  // tsx 的 CLI 会再拉起一个 node 子进程，命令行 --import 不会传下去；用 NODE_OPTIONS 让预载钩子进入真正的服务进程
  child = spawn(process.execPath, [join(repo, "node_modules", "tsx", "dist", "cli.mjs"), join(repo, "src", "index.ts")], {
    cwd: root,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`.trim(),
      PORT: String(port), BASE_URL: base, HEADLESS: "true",
    },
    stdio: "ignore",
    windowsHide: true,
  });
  child.once("exit", (code) => { exits.push(code); });
  t.after(() => {
    child?.kill();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Windows 句柄占用：只告警 */ }
  });
  await waitForHealth();

  // 正常路径：注册 A 并建两个会话（首个不可删，第二个用于删除）
  const registered = await call("/api/account/register", { method: "POST", body: { email: "alive@example.test", password: "ProbePass123!" } });
  assert.equal(registered.status, 201, "前置：注册成功");
  const cookie = (registered.headers.getSetCookie()[0] ?? "").split(";")[0];
  assert.match(cookie, /^fin-trace-user=/, "前置：拿到账号 Cookie");
  const userId = String((registered.data.user as { id: string }).id);
  const first = await call("/api/account/sessions", { method: "POST", body: { title: "首个会话" }, cookie });
  assert.equal(first.status, 201, "前置：新建首个会话");
  const created = await call("/api/account/sessions", { method: "POST", body: { title: "可删除会话" }, cookie });
  assert.equal(created.status, 201, "前置：新建第二个会话");
  let secondSessionId = String((created.data as { id: string }).id);
  const adminToken = String(JSON.parse(readFileSync(join(root, "data", "settings.json"), "utf-8")).web?.admin_token ?? "");
  assert.ok(adminToken, "前置：服务已生成管理令牌");

  // ── 归属不一致：A 的索引里登记了 B 的会话文件 → 拒绝删除、文件与索引都保留 ──
  const otherRegistered = await call("/api/account/register", { method: "POST", body: { email: "other@example.test", password: "ProbePass123!" } });
  assert.equal(otherRegistered.status, 201, "前置：第二个账号注册成功");
  const otherCookie = (otherRegistered.headers.getSetCookie()[0] ?? "").split(";")[0];
  const otherId = String((otherRegistered.data.user as { id: string }).id);
  const otherFirst = await call("/api/account/sessions", { method: "POST", body: { title: "B 的首会话" }, cookie: otherCookie });
  assert.equal(otherFirst.status, 201, "前置：B 的首会话（不可删）");
  const otherCreated = await call("/api/account/sessions", { method: "POST", body: { title: "B 的会话" }, cookie: otherCookie });
  const otherSessionId = String((otherCreated.data as { id: string }).id);
  const otherSessionFile = join(root, "data", "sessions", `${otherSessionId}.json`);
  const ledger = JSON.parse(readFileSync(usersPath, "utf-8")) as { users: { id: string; session_ids: string[] }[] };
  ledger.users.find((u) => u.id === userId)!.session_ids.push(otherSessionId);
  writeFileSync(usersPath, JSON.stringify(ledger, null, 2));
  const crossOwnerDelete = await call(`/api/account/sessions/${otherSessionId}`, { method: "DELETE", cookie });
  assert.equal(crossOwnerDelete.status, 404, "索引不一致时拒绝删除他人的会话文件");
  assert.equal(existsSync(otherSessionFile), true, "他人的会话文件仍在");
  assert.ok(JSON.parse(readFileSync(usersPath, "utf-8")).users.find((u: { id: string }) => u.id === userId).session_ids.includes(otherSessionId), "拒绝时索引未改动");
  assert.equal((await call(`/api/account/sessions/${otherSessionId}`, { cookie: otherCookie })).status, 200, "文件真正的主人仍可访问");
  // 同一夹具 + 文件暂不可读（readFile EACCES）：不能把"读不到"当成"不存在"跳过归属校验
  writeFileSync(join(root, "deny-session-read"), otherSessionId);
  let refusedUnreadable;
  try {
    refusedUnreadable = await call(`/api/account/sessions/${otherSessionId}`, { method: "DELETE", cookie });
  } finally {
    rmSync(join(root, "deny-session-read"), { force: true });
  }
  assert.equal(refusedUnreadable.status, 503, "文件读不到时拒绝删除（可处理的存储错误），而不是 200");
  assert.equal(refusedUnreadable.data.code, "session_file_unavailable");
  assert.equal(existsSync(otherSessionFile), true, "他人的会话文件未被删除");
  assert.ok(JSON.parse(readFileSync(usersPath, "utf-8")).users.find((u: { id: string }) => u.id === userId).session_ids.includes(otherSessionId), "账号索引未改动");
  assert.equal((await call(`/api/account/sessions/${otherSessionId}`, { cookie: otherCookie })).status, 200, "故障移除后真正的主人仍可访问");
  assert.equal((await fetch(`${base}/api/health`)).status, 200, "故障期间健康检查 200");
  assert.equal(child?.exitCode, null, "服务进程仍在运行");
  // 收尾：纠正索引（由 A 的索引里移除 B 的会话），B 自行删除
  const corrected = JSON.parse(readFileSync(usersPath, "utf-8")) as { users: { id: string; session_ids: string[] }[] };
  corrected.users.find((u) => u.id === userId)!.session_ids = corrected.users.find((u) => u.id === userId)!.session_ids.filter((sid) => sid !== otherSessionId);
  writeFileSync(usersPath, JSON.stringify(corrected, null, 2));
  assert.equal((await call(`/api/account/sessions/${otherSessionId}`, { method: "DELETE", cookie: otherCookie })).status, 200, "收尾：B 删除自己的会话");

  // ── 记录结构异常（可解析但不是会话对象）：普通删除与 admin 删除都拒绝并保留文件 ──
  const shaped = await call("/api/account/sessions", { method: "POST", body: { title: "结构异常的会话" }, cookie });
  const shapedId = String((shaped.data as { id: string }).id);
  const shapedFile = join(root, "data", "sessions", `${shapedId}.json`);
  writeFileSync(shapedFile, "[]");
  const shapedDelete = await call(`/api/account/sessions/${shapedId}`, { method: "DELETE", cookie });
  assert.equal(shapedDelete.status, 503, "数组内容：拒绝删除并暴露格式故障，而不是 404 / 200");
  assert.equal(shapedDelete.data.code, "session_file_unavailable");
  assert.equal(readFileSync(shapedFile, "utf-8"), "[]", "异常文件保留");
  const shapedAdmin = await call(`/api/sessions/${shapedId}`, { method: "DELETE", admin: adminToken });
  assert.equal(shapedAdmin.status, 503, "admin 删除同样拒绝结构异常的文件");
  assert.equal(readFileSync(shapedFile, "utf-8"), "[]", "admin 拒绝后异常文件保留");
  writeFileSync(shapedFile, JSON.stringify({ id: shapedId, owner_id: userId, title: "恢复", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", explorations: [], messages: [] }));
  assert.equal((await call(`/api/account/sessions/${shapedId}`, { method: "DELETE", cookie })).status, 200, "恢复为有效记录后删除成功");

  // ── 级联只计本次实际移除的文件：已缺失的文件只清理登记 ──
  const cascadeRegistered = await call("/api/account/register", { method: "POST", body: { email: "cascade@example.test", password: "ProbePass123!" } });
  const cascadeId = String((cascadeRegistered.data.user as { id: string }).id);
  const cascadeCookie = (cascadeRegistered.headers.getSetCookie()[0] ?? "").split(";")[0];
  const cascadeFirst = await call("/api/account/sessions", { method: "POST", body: { title: "级联首会话" }, cookie: cascadeCookie });
  const cascadeSecond = await call("/api/account/sessions", { method: "POST", body: { title: "级联第二个会话（文件将缺失）" }, cookie: cascadeCookie });
  const cascadeSecondId = String((cascadeSecond.data as { id: string }).id);
  rmSync(join(root, "data", "sessions", `${cascadeSecondId}.json`), { force: true });
  assert.ok(cascadeFirst.status === 201 && cascadeSecond.status === 201);
  const cascadeDelete = await call(`/api/admin/users/${cascadeId}`, { method: "DELETE", admin: adminToken });
  assert.equal(cascadeDelete.status, 200, "级联删除完成");
  assert.equal(cascadeDelete.data.sessions_cleaned, 1, "只计实际移除的 1 个文件，已缺失的不计");

  {
    // ── 会话文件删不掉（unlink EACCES，由预载钩子按标记文件注入）：明确错误、索引保留、可重试 ──
    const secondFile = join(root, "data", "sessions", `${secondSessionId}.json`);
    assert.equal(existsSync(secondFile), true, "前置：第二个会话文件已落盘");
    writeFileSync(join(root, "deny-session-unlink"), secondSessionId);
    let refusedUnlink;
    try {
      refusedUnlink = await call(`/api/account/sessions/${secondSessionId}`, { method: "DELETE", cookie });
    } finally {
      rmSync(join(root, "deny-session-unlink"), { force: true });
    }
    assert.equal(refusedUnlink.status, 503, "会话文件删除失败返回 503，而不是 200");
    assert.equal(refusedUnlink.data.code, "session_file_unavailable");
    assert.equal(existsSync(secondFile), true, "会话文件仍在");
    const meAfterRefusal = await call("/api/account/me", { cookie });
    assert.equal((meAfterRefusal.data.sessions as { id: string }[]).some((s) => s.id === secondSessionId), true, "账号索引保留，可重试");
    const retriedDelete = await call(`/api/account/sessions/${secondSessionId}`, { method: "DELETE", cookie });
    assert.equal(retriedDelete.status, 200, "故障移除后重试删除成功");
    assert.equal(existsSync(secondFile), false);
    // 重建第二个会话，供后面的故障场景使用
    const recreated = await call("/api/account/sessions", { method: "POST", body: { title: "重建的可删除会话" }, cookie });
    assert.equal(recreated.status, 201);
    secondSessionId = String((recreated.data as { id: string }).id);

    // ── 账号表原子替换失败（rename EIO）：503 user_store_unavailable、旧字节不变、无临时文件 ──
    const bytesBefore = readFileSync(usersPath, "utf-8");
    writeFileSync(join(root, "deny-users-rename"), "1");
    let refusedWrite;
    try {
      refusedWrite = await call(`/api/admin/users/${userId}`, { method: "PATCH", body: { disabled: true }, admin: adminToken });
    } finally {
      rmSync(join(root, "deny-users-rename"), { force: true });
    }
    assert.equal(refusedWrite.status, 503, "账号表写入失败映射为 503，而不是通用 500");
    assert.equal(refusedWrite.data.code, "user_store_unavailable");
    assert.equal(readFileSync(usersPath, "utf-8"), bytesBefore, "旧账号表字节保持");
    assert.deepEqual(readdirSync(join(root, "data")).filter((name) => name.startsWith("users.json") && name.endsWith(".tmp")), [], "不留临时文件");
    assert.equal((await fetch(`${base}/api/health`)).status, 200, "写入故障期间健康检查 200");
    assert.equal(child?.exitCode, null, "服务进程仍在运行");
    const disabledAfter = await call(`/api/admin/users/${userId}`, { method: "PATCH", body: { disabled: true }, admin: adminToken });
    assert.equal(disabledAfter.status, 200, "故障移除后同一修改提交成功");
    assert.equal((await call("/api/account/me", { cookie })).status, 401, "停用已生效");
    const enabledAfter = await call(`/api/admin/users/${userId}`, { method: "PATCH", body: { disabled: false }, admin: adminToken });
    assert.equal(enabledAfter.status, 200, "收尾：重新启用");
  }

  // ── 故障：账号表暂不能解析 ──
  const backup = readFileSync(usersPath, "utf-8");
  writeFileSync(usersPath, "{");
  const healthBefore = (await fetch(`${base}/api/health`)).status;

  const registerDuringFault = await call("/api/account/register", { method: "POST", body: { email: "blocked@example.test", password: "ProbePass123!" } });
  assert.equal(registerDuringFault.status, 503, "注册在账号表故障时返回 503，而不是连接重置");
  assert.equal(registerDuringFault.data.code, "user_store_unavailable");

  const createDuringFault = await call("/api/account/sessions", { method: "POST", body: { title: "故障中新建" }, cookie });
  assert.equal(createDuringFault.status, 503, "新建会话在账号表故障时返回 503（鉴权按存储故障暴露，而不是 401 让客户端登出）");
  assert.equal(createDuringFault.data.code, "user_store_unavailable");

  const meDuringFault = await call("/api/account/me", { cookie });
  assert.equal(meDuringFault.status, 503, "已登录账号的读入口在账号表故障时返回 503，而不是 401");
  const loginDuringFault = await call("/api/account/login", { method: "POST", body: { email: "alive@example.test", password: "ProbePass123!" } });
  assert.equal(loginDuringFault.status, 503, "登录在账号表故障时返回 503，而不是报密码错误");

  const deleteDuringFault = await call(`/api/account/sessions/${secondSessionId}`, { method: "DELETE", cookie });
  assert.equal(deleteDuringFault.status, 503, "删除会话在账号表故障时返回 503，会话文件与账号表都未改动");
  assert.equal(existsSync(join(root, "data", "sessions", `${secondSessionId}.json`)), true, "故障期间删除会话不删文件");

  const adminDeleteDuringFault = await call(`/api/admin/users/${userId}`, { method: "DELETE", admin: adminToken });
  assert.equal(adminDeleteDuringFault.status, 503, "管理删除在账号表故障时返回 503，而不是 404");

  assert.equal(healthBefore, 200);
  assert.equal((await fetch(`${base}/api/health`)).status, 200, "故障期间健康检查仍为 200");
  assert.equal(child?.exitCode, null, "服务进程仍在运行");
  assert.equal(readFileSync(usersPath, "utf-8"), "{", "故障文件没有被改写（既不是空表也不是半写）");
  assert.equal(existsSync(join(root, "data", "sessions", `${secondSessionId}.json`)), true, "既有会话文件不受影响");

  // ── 恢复：同一入口立即可用，既有账号状态保留 ──
  writeFileSync(usersPath, backup);
  const me = await call("/api/account/me", { cookie });
  assert.equal(me.status, 200, "恢复后既有账号仍可登录");
  const sessions = me.data.sessions as { id: string }[];
  assert.equal(sessions.length, 2, "既有会话保留");
  const deleted = await call(`/api/account/sessions/${secondSessionId}`, { method: "DELETE", cookie });
  assert.equal(deleted.status, 200, "恢复后删除会话正常");
  const registerAfter = await call("/api/account/register", { method: "POST", body: { email: "after@example.test", password: "ProbePass123!" } });
  assert.equal(registerAfter.status, 201, "恢复后注册正常");
  assert.equal((await fetch(`${base}/api/health`)).status, 200, "恢复后健康检查 200");
  assert.equal(child?.exitCode, null, "服务进程全程未退出");
  assert.deepEqual(exits, [], "没有任何异常退出");
});
