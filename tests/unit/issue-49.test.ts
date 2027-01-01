import assert from "node:assert/strict";
import test from "node:test";
import { Completions } from "openai/resources/chat/completions";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { EventEmitter, once } from "node:events";
import { pathToFileURL } from "node:url";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatInput, shouldSubmitEnter } from "../../web/src/components/ChatInput.tsx";
import { recoverTurn, historyThroughTurn, matchesTurn, watchHandshake, sendTurn, stopTurn, releaseDelivery, type ChatDelivery } from "../../web/src/chat-send.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

Object.assign(globalThis, { React });

test("IME 选词回车与普通回车", () => {
  const enter = { isComposing: false, keyCode: 13 };
  assert.equal(shouldSubmitEnter({ ...enter, isComposing: true }, false, 100), false);
  assert.equal(shouldSubmitEnter({ ...enter, keyCode: 229 }, false, 100), false);
  assert.equal(shouldSubmitEnter(enter, true, 100), false);
  assert.equal(shouldSubmitEnter(enter, false, 1), false);
  assert.equal(shouldSubmitEnter(enter, false, 100), true);
});

for (const kind of ["SSE", "HTTP 403", "网络异常"]) {
  test(kind + " 失败显示提示、原文和重试入口", async () => {
    const es = new EventTarget() as EventSource;
    let calls = 0;
    const data: ChatDelivery = { messages: [], isProcessing: true, es: null };
    sendTurn(data, "原始问题", () => es, async () => { calls++; throw new Error(kind); }, () => {
      data.isProcessing = false;
    });
    if (kind === "SSE") es.dispatchEvent(new Event("error"));
    es.dispatchEvent(new Event("connected"));
    await data.send?.pending;
    assert.equal(calls, kind === "SSE" ? 0 : 1);
    assert.deepEqual(data.messages, []);
    assert.equal(data.isProcessing, false);
    assert.ok(data.failure);
    assert.match(data.failure.reason, /失败/);
    const html = renderToStaticMarkup(React.createElement(ChatInput, {
      failure: data.failure, isProcessing: false, onSend() {},
    }));
    assert.match(html, /role="alert"/);
    assert.match(html, /原始问题<\/textarea>/);
    assert.match(html, /重试<\/button>/);
  });
}

test("建连中停止不发 POST，旧取消响应不结束新轮次", async () => {
  const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
  const data: ChatDelivery = { messages: [], isProcessing: true, es: null };
  let calls = 0;
  const request = async () => { calls++; };
  const stopped = () => releaseDelivery(data);
  sendTurn(data, "问题", () => es, request, stopped);
  await stopTurn(data, request, stopped, () => {});
  es.dispatchEvent(new Event("connected"));
  assert.equal(calls, 0);
  data.turnId = "A";
  const pending = stopTurn(data, request, stopped, () => {});
  releaseDelivery(data);
  const generation = data.generation;
  await pending;
  assert.equal(calls, 1);
  assert.equal(data.generation, generation);
});

test("恢复握手落后于结束事件时重读历史，首次发送前空闲握手仍正常派发", async () => {
  const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
  const data: ChatDelivery = { messages: [], isProcessing: true, es, turnId: "A" };
  let recovered = 0;
  watchHandshake(es, "A", () => data, () => recovered++);
  const handshake = () => es.dispatchEvent(new MessageEvent("connected", { data: '{"turn_id":null}' }));
  handshake();
  assert.equal(recovered, 0);
  data.send = { dispose() {}, pending: Promise.resolve() };
  handshake();
  assert.equal(recovered, 1);
  assert.equal(data.es, null);
});

test("恢复握手不能把 A 的停止目标改成 B", async () => {
  const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
  const data: ChatDelivery = { messages: [], isProcessing: true, es, turnId: "A" };
  assert.ok(!matchesTurn(data, { running: true, turn_id: "B" }));
  assert.ok(matchesTurn(data, { running: true, turn_id: "A" }));
  let recovered = false;
  watchHandshake(es, undefined, () => data, () => { recovered = true; });
  es.dispatchEvent(new MessageEvent("connected", { data: '{"turn_id":"B"}' }));
  assert.ok(recovered);
  assert.equal(data.es, null);
  let cancelled = "";
  await stopTurn(data, async (turn) => { cancelled = turn; }, () => {}, () => {});
  assert.equal(cancelled, "A");
});

// 用可控的原请求模拟网络延迟，先读到 B 的快照，再放行 A。
for (const outcome of ["延迟成功", "延迟完成", "延迟失败", "超时", "已切换新轮"]) {
  test("恢复时仅有 B 历史，A " + outcome, async () => {
    const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
    const data: ChatDelivery = { messages: [], isProcessing: true, es: null };
    const other = [{ role: "user" as const, content: "另一标签", turn_id: "B", created_at: "" }];
    assert.equal(historyThroughTurn(other, "A"), undefined);
    let accept!: () => void;
    let reject!: (error: Error) => void;
    const post = new Promise<void>((ok, fail) => { accept = ok; reject = fail; });
    let observed!: () => void;
    const firstRead = new Promise<void>((resolve) => { observed = resolve; });
    const cancelled: string[] = [];
    let sends = 0, finishes = 0, reconnects = 0, reads = 0;
    function finish() {
      finishes++;
      releaseDelivery(data);
      data.isProcessing = false;
    }
    sendTurn(data, "  原始草稿  ", () => es, () => { sends++; return post; }, finish,
      async (turn) => { cancelled.push(turn); });
    es.dispatchEvent(new Event("connected"));
    const turn = data.turnId!;
    const pending = data.send!.pending;
    data.es = null;
    const recovery = () => recoverTurn(data,
      async () => ({ running: true, turn_id: reads && outcome === "延迟成功" ? turn : "B" }),
      async () => {
        if (++reads === 1) { observed(); return other; }
        if (outcome === "超时") return other;
        return [
          { role: "user", turn_id: turn, content: "原始草稿", created_at: "" },
          { role: "assistant", content: "本轮结果", created_at: "" },
          ...other,
        ];
      },
      () => { reconnects++; }, finish, outcome === "超时" ? 0 : 10000,
    );
    const recovering = recovery();
    await firstRead;
    await recovery(); // 重复恢复不能另开一次查询
    assert.equal(finishes, 0);
    assert.equal(data.request?.signal.aborted, false);
    assert.equal(data.messages[0].content, "原始草稿");
    if (outcome === "超时") {
      await recovering;
      accept();
    } else if (outcome === "已切换新轮") {
      releaseDelivery(data);
      data.turnId = "C";
      data.messages = [{ role: "user", content: "新输入", created_at: "" }];
      reject(new Error("旧轮失败"));
    } else if (outcome === "延迟失败") reject(new Error("409"));
    else accept();
    await Promise.all([pending, recovering]);
    assert.equal(sends, 1);
    assert.ok(!data.messages.some((m) => m.turn_id === "B"));
    assert.equal(reconnects, outcome === "延迟成功" ? 1 : 0);
    if (outcome === "延迟失败" || outcome === "超时") {
      assert.deepEqual(cancelled, [turn]);
      assert.equal(finishes, 1);
      assert.equal(data.failure?.text, "  原始草稿  ");
      assert.match(data.failure!.reason, /重试/);
      assert.deepEqual(data.messages, []);
    } else {
      assert.deepEqual(cancelled, []);
      assert.equal(data.failure, undefined);
      if (outcome === "延迟完成") assert.equal(data.messages.at(-1)?.content, "本轮结果");
      if (outcome === "已切换新轮") assert.equal(data.messages[0].content, "新输入");
    }
  });
}

test("POST 响应丢失也按原轮补发取消并保留草稿", async () => {
  const es = new EventTarget() as EventSource;
  const data: ChatDelivery = { messages: [], isProcessing: true, es };
  let cancel = "";
  sendTurn(data, "草稿", () => es, async () => { throw new Error("断开"); },
    () => {}, async (turn) => { cancel = turn; });
  es.dispatchEvent(new Event("connected"));
  await data.send?.pending;
  assert.equal(cancel, data.turnId);
  assert.equal(data.failure?.text, "草稿");
});

test("POST 悬挂与拒绝不阻塞同轮取消", async () => {
  const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
  const data: ChatDelivery = { messages: [], isProcessing: true, es: null };
  let reject!: (reason: unknown) => void;
  let sent = "";
  sendTurn(data, "消息", () => es, (turn) => {
    sent = turn;
    return new Promise((_, fail) => { reject = fail; });
  }, () => assert.fail("停止时不得回填为失败"));
  es.dispatchEvent(new Event("connected"));
  let cancelled = "";
  const stopping = stopTurn(data, async (turn) => { cancelled = turn; }, () => releaseDelivery(data), () => {});
  assert.ok(sent && cancelled === sent);
  reject(new Error("网络断开"));
  await stopping;
  assert.equal(data.failure, undefined);
});

test("legacy SSE 未返回 endpoint 时 abort 仍能结算", { timeout: 3000 }, async (t) => {
  const { KgMcpClient } = await import("../../src/agent/mcp-client.js");
  const server = createServer((_, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": waiting\\n\\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const kg = new KgMcpClient({ transport: "sse", url: "http://127.0.0.1:" + address.port });
  const controller = new AbortController();
  const connected = once(server, "request");
  const connecting = kg.connect(controller.signal);
  await connected;
  const start = performance.now();
  controller.abort();
  await assert.rejects(connecting, { name: "AbortError" });
  assert.ok(performance.now() - start < 2000);
});

// 预算放宽到 30s：本用例的实际耗时主要来自 tsx 惰性加载 src/api.js 的整张导入图（Windows 下可达 6s 以上），而非场景本身。
test("账户、分享、A2A 与 MCP 的真实路由中止同一个内层信号", { timeout: 30000 }, async (t) => {
  const cwd = process.cwd();
  // tsx 只在首次遇到未缓存的转译时才启动 esbuild 子进程；若那发生在下面的 chdir 之后，
  // esbuild 会以临时目录为 cwd，Windows 下 rmSync 会因目录被占用而失败（EPERM）。
  // 先导入一个内容唯一的临时 .ts 文件，确保 esbuild 在 chdir 之前已经启动。
  const warmupPath = join(tmpdir(), `fin-trace-49-warmup-${process.pid}-${Date.now()}.ts`);
  writeFileSync(warmupPath, `export const warm = ${Date.now()};\n`);
  await import(pathToFileURL(warmupPath).href);
  rmSync(warmupPath, { force: true });
  const dir = mkdtempSync(join(tmpdir(), "fin-trace-49-"));
  process.chdir(dir);
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  // 服务模块有常驻清理定时器，测试结束时统一清理。
  const timers: NodeJS.Timeout[] = [];
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (...args: Parameters<typeof interval>) => {
    const timer = interval(...args);
    timers.push(timer);
    return timer;
  });
  t.after(() => timers.forEach(clearInterval));

  const input = { goal: "调查", seed_entities: ["甲"] };
  const outer: AbortSignal[] = [];
  const inner: AbortSignal[] = [];
  const releases: (() => void)[] = [];
  writeFileSync("config.json", JSON.stringify({
    llm: { provider: "openai", model: "mock", max_tokens: 32000, base_url: "http://127.0.0.1:1" },
    mcp: { servers: { knowledge_graph: { url: "http://127.0.0.1:1" } } },
  }));
  let replyOnly = false;
  let failStream = false;
  let failTool = false;
  const calls = new EventEmitter();
  t.mock.method(Completions.prototype, "stream", async function* (_, { signal }) {
    outer.push(signal);
    if (replyOnly) {
      yield { choices: [{ delta: { content: "原始回答" } }] };
      return;
    }
    if (failStream) throw new Error("ECONNRESET");
    yield { choices: [{ delta: { content: "阶段内容", tool_calls: [
      { index: 0, id: "tool", function: { name: "graph_explore", arguments: JSON.stringify(input) } },
    ] } }] };
  });
  t.mock.method(Completions.prototype, "create", (_, { signal }) => {
    if (failTool) throw Object.assign(new Error("mock"), { status: 401 });
    inner.push(signal);
    calls.emit("inner");
    return new Promise((_, reject) => releases.push(() => reject(new Error("迟到的请求"))));
  });
  const { KgMcpClient } = await import("../../src/agent/mcp-client.js");
  const connections: AbortSignal[] = [];
  t.mock.method(KgMcpClient.prototype, "connect", async (signal: AbortSignal) => { connections.push(signal); });
  t.mock.method(KgMcpClient.prototype, "close", async () => {
    if (failTool) {
      failTool = false;
      failStream = true;
      throw new Error("工具请求失败");
    }
  });
  const { handleApiRequest, handleChat, isExplorationRunning } = await import("../../src/api.js");
  const { handleA2ARequest } = await import("../../src/a2a/handler.js");
  const { createUser, createUserSession, getUser } = await import("../../src/user-store.js");
  const { createToken, createTokenSession, getToken } = await import("../../src/share-store.js");
  const { createSessionToken, USER_COOKIE_NAME } = await import("../../src/auth/session.js");
  const user = createUser({ email: "test@example.com", password_hash: "unused", usage_limit: 10 });
  const cookie = USER_COOKIE_NAME + "=" + createSessionToken(user.id);
  const { token } = createToken({ label: "test", usage_limit: 10 });
  const server = createServer(async (req, res) => {
    if (req.headers["x-paused"]) req.on("newListener", (name) => {
      if (name === "data") calls.emit("reading");
    });
    if (!await handleA2ARequest(req, res)) await handleApiRequest(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const request = (path: string, body?: unknown, method = "POST") =>
    fetch(base + path, { method, headers: { cookie }, body: JSON.stringify(body) });

  for (const shared of [false, true]) {
    const create = () => shared ? createTokenSession(token) : createUserSession(user.id);
    await create();
    const session = await create();
    assert.ok(session);
    const id = session.id;
    const root = shared ? "/api/public/token/" + token : "/api/account";
    const path = root + "/sessions/" + id;
    const stream = await request(shared ? root + "/stream?session=" + id : path + "/stream", undefined, "GET");
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value!, /connected/);
    const chat = (turn_id: string) => request((shared ? root : path) + "/chat", { session_id: id, message: "测试", turn_id });
    const cancel = (turn: string) => fetch(base + path + "/cancel", { method: "POST", headers: { cookie, "X-Turn-Id": turn } });
    await cancel("early");
    assert.equal((await (await chat("early")).json()).status, "cancelled");
    assert.equal(isExplorationRunning(id), false);
    const firstCall = once(calls, "inner");
    assert.equal((await chat("A")).status, 202);
    await firstCall;
    const signal = inner.at(-1)!;
    assert.ok(signal && !signal.aborted);
    assert.equal(signal, outer.at(-1));
    assert.equal(signal, connections.at(-1));
    const live = await request(path + "/status", undefined, "GET");
    assert.deepEqual(await live.json(), { running: true, turn_id: "A" });
    const started = performance.now();
    assert.equal((await cancel("A")).status, 200);
    assert.ok(signal.aborted);
    assert.equal(isExplorationRunning(id), false);
    assert.equal((await cancel("A")).status, 200);
    const late = await request(shared ? root + "/stream?session=" + id : path + "/stream", undefined, "GET");
    const lateReader = late.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await lateReader.read()).value!, /"turn_id":null/);
    await lateReader.cancel();
    const history = await (await request(shared ? path : path + "/messages", undefined, "GET")).json();
    assert.equal(history.messages[0].turn_id, "A");
    // 同一轮的回复与工具结果带上与提问相同的 turn_id（#74 阶段 2 P3：三处切片以"下一轮"为界）
    for (const message of history.messages) assert.equal(message.turn_id, "A", "同轮回复落盘时带 turn_id");
    assert.equal(history.messages[1].content, "阶段内容");
    assert.equal(history.messages[2].content[0].type, "tool_use");
    assert.equal(history.messages[3].content[0].is_error, true);
    assert.equal(history.messages[4].content, "已停止调查");
    const secondCall = once(calls, "inner");
    assert.equal((await chat("B")).status, 202);
    await secondCall;
    assert.deepEqual(await (await request(path + "/status", undefined, "GET")).json(), { running: true, turn_id: "B" });
    const stale = await request(shared ? root + "/stream?session=" + id + "&turn_id=A" : path + "/stream?turn_id=A", undefined, "GET");
    const staleReader = stale.body!.pipeThrough(new TextDecoderStream()).getReader();
    const greeting = (await staleReader.read()).value!;
    assert.match(greeting, /"turn_id":"B"/);
    assert.doesNotMatch(greeting, /tool_start|text_delta/);
    await staleReader.cancel();
    const updated = await (await request(shared ? path : path + "/messages", undefined, "GET")).json();
    assert.deepEqual(historyThroughTurn(updated.messages, "A"), history.messages);
    await cancel("A");
    assert.ok(performance.now() - started < 2000);
    releases.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(isExplorationRunning(id));
    const next = inner.at(-1)!;
    assert.ok(!next.aborted);
    assert.equal((await request(path, undefined, "DELETE")).status, 200);
    assert.ok(next.aborted);
    releases.shift()!();
    let events = "";
    while ((events.match(/event: cancelled/g) ?? []).length < 2) events += (await reader.read()).value;
    assert.doesNotMatch(events, /event: error|event: message_complete/);
    await reader.cancel();
  }

  const store = await import("../../src/session-store.js");
  // 先查到空历史，再让请求实际接单，直到终态落盘仍扣住 HTTP 确认。
  replyOnly = true;
  const one = createUser({ email: "retry@example.com", password_hash: "unused", usage_limit: 1 });
  const oneCookie = USER_COOKIE_NAME + "=" + createSessionToken(one.id);
  const sharedToken = createToken({ label: "retry", usage_limit: 1 }).token;
  for (const route of ["admin", "account", "public"]) {
    const session = route === "admin" ? await store.createSession()
      : route === "account" ? await createUserSession(one.id) : await createTokenSession(sharedToken);
    const id = session!.id;
    const url = route === "public" ? "/api/public/token/" + sharedToken + "/chat"
      : (route === "account" ? "/api/account" : "/api") + "/sessions/" + id + "/chat";
    const post = async (turn_id: string, request_id: string, message = "相同内容") => {
      const response = await fetch(base + url, {
        method: "POST", headers: { cookie: oneCookie },
        body: JSON.stringify({ turn_id, request_id, message, session_id: id }),
      });
      if (!response.ok) throw new Error(String(response.status));
      return response.json();
    };
    const history = async () => (await store.getSession(id))!.messages;
    const done = await request("/api/sessions/" + id + "/stream", undefined, "GET");
    const observer = done.body!.pipeThrough(new TextDecoderStream()).getReader();
    const beforeCalls = outer.length;
    const data: ChatDelivery = { messages: [], es: null, isProcessing: true };
    const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
    const finish = () => { releaseDelivery(data); data.isProcessing = false; };
    let submit!: () => void;
    let confirm!: () => void;
    const ready = new Promise<void>((resolve) => { submit = resolve; });
    const held = new Promise<void>((resolve) => { confirm = resolve; });
    sendTurn(data, "相同内容", () => es, async (turn, _, key) => {
      await ready;
      const result = await post(turn, key);
      await held;
      return result;
    }, finish);
    es.dispatchEvent(new Event("connected"));
    const original = data.send!.pending!;
    const key = data.turnId!;
    data.es = null;
    let snapshots = 0;
    await recoverTurn(data, async () => ({ running: false }), async () => {
      const snapshot = await history();
      if (++snapshots === 1) {
        assert.equal(snapshot.length, 0);
        submit();
        let events = "";
        while (!events.includes("event: message_complete")) events += (await observer.read()).value;
      }
      // 分享和登录路径同时模拟最终复查也拿到了旧快照。
      return route === "admin" ? snapshot : [];
    }, () => assert.fail("已结束的轮次不重连"), finish, 0);
    await observer.cancel();
    if (route === "admin") {
      assert.equal(data.failure, undefined);
    } else {
      assert.equal(data.failure?.requestId, key);
      data.isProcessing = true;
      sendTurn(data, "相同内容", () => es, (turn, _, requestId) => post(turn, requestId),
        finish, undefined, data.failure!.requestId);
      es.dispatchEvent(new Event("connected"));
      await data.send!.pending;
    }
    confirm();
    await original;
    assert.equal(data.isProcessing, false);
    assert.deepEqual(data.messages, await history());
    assert.equal(data.messages.length, 2);
    assert.match(JSON.stringify(data.messages[1]), /原始回答/);
    assert.equal((await post("retry", key)).status, "replayed");
    await assert.rejects(post("changed", key, "不同内容"), /409/);
    assert.equal(outer.length - beforeCalls, 1);
    assert.equal((await history()).length, 2);
    if (route === "account") assert.equal(getUser(one.id)!.usage_count, 1);
    if (route === "public") assert.equal(getToken(sharedToken)!.usage_count, 1);
    if (route === "admin") {
      // 上一次未接单的请求可重试，主动再次发送相同文字仍是新的逻辑请求。
      await assert.rejects(post("bad", "another", " "), /400/);
      const results = await Promise.allSettled([post("new", "another"), post("race", "another")]);
      assert.ok(results.some((r) => r.status === "fulfilled" && r.value.status === "accepted"));
      while (isExplorationRunning(id)) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(outer.length - beforeCalls, 2);
      assert.equal((await history()).length, 4);
    }
  }
  replyOnly = false;

  // 同一调用栈中发起删除，确保它恰好落在聊天首次异步读取期间。
  const deleting = await store.createSession();
  const before = outer.length;
  const opening = handleChat(deleting.id,
    { _preReadBody: JSON.stringify({ message: "删除" }) } as unknown as import("node:http").IncomingMessage,
    { writeHead() {}, end() {} } as unknown as import("node:http").ServerResponse,
  );
  assert.ok(isExplorationRunning(deleting.id));
  await Promise.all([opening, store.deleteSession(deleting.id)]);
  assert.equal(outer.length, before);
  assert.equal(await store.getSession(deleting.id), null);
  assert.equal(isExplorationRunning(deleting.id), false);

  const { cancelSession } = await import("../../src/session-runs.js");
  const immediate = await store.createSession();
  const pending = handleChat(immediate.id,
    { _preReadBody: JSON.stringify({ message: "马上停止", turn_id: "early" }) } as unknown as import("node:http").IncomingMessage,
    { writeHead() {}, end() {} } as unknown as import("node:http").ServerResponse,
  );
  cancelSession(immediate.id, "early");
  await pending;
  assert.deepEqual((await store.getSession(immediate.id))!.messages.map((m) => m.content), ["马上停止", "已停止调查"]);

  const limited = createUser({ email: "limited@example.com", password_hash: "unused", usage_limit: 1 });
  const a = (await createUserSession(limited.id))!;
  const b = (await createUserSession(limited.id))!;
  const limitedCookie = USER_COOKIE_NAME + "=" + createSessionToken(limited.id);
  const account = base + "/api/account/sessions/";
  const reading = once(calls, "reading");
  const slow = httpRequest(account + a.id + "/chat", { method: "POST", headers: { cookie: limitedCookie, "X-Paused": "1" } });
  const response = once(slow, "response");
  slow.write('{"message":');
  await reading;
  const accepted = once(calls, "inner");
  const fast = await fetch(account + b.id + "/chat", {
    method: "POST", headers: { cookie: limitedCookie }, body: JSON.stringify({ message: "先接单" }),
  });
  assert.equal(fast.status, 202);
  await accepted;
  slow.end('"后到"}');
  const [rejected] = await response;
  rejected.resume();
  assert.equal(rejected.statusCode, 403);
  assert.equal(getUser(limited.id)!.usage_count, 1);
  assert.equal((await store.getSession(a.id))!.messages.length, 0);
  assert.ok(!isExplorationRunning(a.id));
  cancelSession(b.id);
  releases.shift()!();

  const failed = await store.createSession();
  failTool = true;
  const errorPath = "/api/sessions/" + failed.id;
  const errorStream = await request(errorPath + "/stream?turn_id=error", undefined, "GET");
  const errors = errorStream.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal((await request(errorPath + "/chat", { message: "错误", turn_id: "error" })).status, 202);
  let events = "";
  while (!events.includes("event: error")) events += (await errors.read()).value;
  await errors.cancel();
  failStream = false;
  const failedMessages = (await store.getSession(failed.id))!.messages;
  assert.match(JSON.stringify(failedMessages), /工具请求失败/);
  assert.match(String(failedMessages.at(-1)!.content), /当前模型不可用|处理出错/);

  const admin = await store.createSession();
  const adminPath = "/api/sessions/" + admin.id;
  for (const action of ["explore", "followup"]) {
    if (action === "followup") {
      for (const extra_seeds of [{}, 42, ["甲", null]]) {
        assert.equal((await request(adminPath + "/followup", { ...input, extra_seeds })).status, 400);
        assert.ok(!isExplorationRunning(admin.id));
      }
    }
    const start = () => request(adminPath + "/" + action, input);
    const responses = await Promise.all([start(), start()]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [202, 409]);
    const turn = (await (await request(adminPath + "/status", undefined, "GET")).json()).turn_id;
    assert.ok(turn);
    await fetch(base + adminPath + "/cancel", { method: "POST", headers: { "X-Turn-Id": "stale" } });
    assert.ok(isExplorationRunning(admin.id));
    await fetch(base + adminPath + "/cancel", { method: "POST", headers: { "X-Turn-Id": turn } });
    assert.ok(inner.at(-1)!.aborted);
    releases.shift()!();
    assert.equal((await store.getSession(admin.id))!.explorations.at(-1)!.status, "cancelled");
  }
  const append = (content: string) => store.appendChatMessages(admin.id, [{ role: "user", content, created_at: "" }]);
  await Promise.all([append("A"), append("B")]);
  assert.deepEqual((await store.getSession(admin.id))!.messages.map((m) => m.content), ["A", "B"]);
  await Promise.all([append("C"), store.deleteSession(admin.id), append("D")]);
  assert.equal(await store.getSession(admin.id), null);

  const rpc = async (method: string, params: unknown) =>
    (await (await request("/a2a", { jsonrpc: "2.0", id: 1, method, params })).json()).result;
  const { taskId } = await rpc("tasks/send", { message: { parts: [{ type: "data", data: input }] } });
  const a2a = inner.at(-1)!;
  assert.ok(!a2a.aborted);
  assert.equal((await rpc("tasks/cancel", { taskId })).status, "canceled");
  assert.ok(a2a.aborted);
  releases.shift()!();

  assert.equal((await rpc("tasks/get", { taskId })).status, "canceled");
  const subscription = await request("/a2a", {
    jsonrpc: "2.0", id: 2, method: "tasks/sendSubscribe",
    params: { message: { parts: [{ type: "data", data: input }] } },
  });
  const stream = subscription.body!.pipeThrough(new TextDecoderStream()).getReader();
  const first = (await stream.read()).value!;
  const subscribed = JSON.parse(first.split("data: ")[1]).taskId;
  const subscribedSignal = inner.at(-1)!;
  assert.ok(!subscribedSignal.aborted);
  assert.equal((await rpc("tasks/cancel", { taskId: subscribed })).status, "canceled");
  assert.ok(subscribedSignal.aborted);
  releases.shift()!();
  await stream.cancel();
  assert.equal((await rpc("tasks/get", { taskId: subscribed })).status, "canceled");

  const { getMcpServer } = await import("../../src/mcp-server.js");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await getMcpServer().connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await getMcpServer().close(); });
  const result = await client.callTool({ name: "graph_explore_start", arguments: input });
  const { task_id } = JSON.parse((result.content as { text: string }[])[0].text);
  const mcp = inner.at(-1)!;
  assert.ok(!mcp.aborted);
  await client.callTool({ name: "graph_explore_cancel", arguments: { task_id } });
  assert.ok(mcp.aborted);
  releases.shift()!();
});
