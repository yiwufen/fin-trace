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
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(process.cwd());
const root = mkdtempSync(join(tmpdir(), "fin-trace-store-fault-"));
mkdirSync(join(root, "data"));
writeFileSync(join(root, "config.json"), JSON.stringify({
  llm: { provider: "openai", model: "fake", base_url: "http://127.0.0.1:1", max_tokens: 32000, api_key: "" },
  mcp: { servers: { "knowledge-graph": { url: "http://127.0.0.1:1/mcp", transport: "streamable-http", api_key: "" } } },
  intelligence: { enabled: false },
}));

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
  child = spawn(process.execPath, [join(repo, "node_modules", "tsx", "dist", "cli.mjs"), join(repo, "src", "index.ts")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), BASE_URL: base, HEADLESS: "true" },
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
  const secondSessionId = String((created.data as { id: string }).id);
  const adminToken = String(JSON.parse(readFileSync(join(root, "data", "settings.json"), "utf-8")).web?.admin_token ?? "");
  assert.ok(adminToken, "前置：服务已生成管理令牌");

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
