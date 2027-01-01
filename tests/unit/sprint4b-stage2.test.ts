// fin-trace #74 阶段 2 审查修复的前端 / 切片回归（对应 scratch/stage2-review-4ad2ee3/sprint4b-stage2-review.md）
// 运行: npx tsx tests/unit/sprint4b-stage2.test.ts
//
// 覆盖：
//   P2 SSE 进度如实反映 finalize / 失败终态，cancelled 摘要不算完成（deriveTurnProgress / classifyTurnOutcome / TurnProgress 终态行）
//   P2 情报关闭时只显示可用导航项（navItemsFor / navKeyForPath）
//   P2 归档会话的只读锁（ChatView 顶部横幅 + ChatInput locked）
//   P3 同轮回复带相同 turn_id 时，通知切片 / 断线恢复 / 服务端重放三处切片一致，recoverTurn 能从带 turn_id 的回复收尾
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatMessage, TurnSegment } from "../../web/src/types.ts";
import type { ChatDelivery } from "../../web/src/chat-send.ts";

const { deriveTurnProgress, classifyTurnOutcome, turnMessages, TURN_OUTCOME_LABELS } = await import("../../web/src/turn-progress.ts");
const { historyThroughTurn, recoverTurn } = await import("../../web/src/chat-send.ts");
const { visibleNavKeys, navKeyForPath } = await import("../../web/src/workspace/nav.ts");
const { previousChat } = await import("../../src/session-store.ts");

// 组件经 esbuild 打包后 SSR（根目录 tsx 没有 JSX / CSS 配置）
type Components = { TurnProgress: (props: Record<string, unknown>) => unknown; ChatInput: (props: Record<string, unknown>) => unknown; ChatView: (props: Record<string, unknown>) => unknown };
let loader: Promise<Components> | null = null;
function loadComponents(): Promise<Components> {
  loader ??= (async () => {
    const outDir = resolve("node_modules/.cache/fin-trace-tests");
    mkdirSync(outDir, { recursive: true });
    const result = await build({
      stdin: {
        contents: 'export { TurnProgress } from "./web/src/components/TurnProgress.tsx"; export { ChatInput } from "./web/src/components/ChatInput.tsx"; export { ChatView } from "./web/src/components/ChatView.tsx";',
        resolveDir: resolve("."),
        loader: "ts",
      },
      bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic", logLevel: "silent",
      loader: { ".css": "empty" },
      plugins: [{ name: "externalize-bare-imports", setup(builder) { builder.onResolve({ filter: /^[^./]/ }, (args) => ({ path: args.path, external: true })); } }],
    });
    const outFile = resolve(outDir, "stage2-components.mjs");
    writeFileSync(outFile, result.outputFiles[0].text, "utf8");
    return (await import(pathToFileURL(outFile).href)) as Components;
  })();
  return loader;
}

// ─── P2：SSE 进度 ───

const tool = (overrides: Partial<Extract<TurnSegment, { type: "tool" }>> = {}): TurnSegment => ({
  type: "tool", tool_use_id: "t1", tool_name: "graph_explore", args: { goal: "g" }, steps: [], result: null, status: "running", ...overrides,
});
const finalizeStep = { type: "finalize" as const, step: 3, phase: "FINALIZE" as const, tool_use_id: "t1", total_findings: 0, total_entities: 1, total_events: 0, budget_used: 100, budget_limit: 1000 };

test("进度：finalize 事件落到工具步骤后进入「整理与校验」；出错的 tool_result 显示「调查出错」而不是「调查完成」", () => {
  const exploring = deriveTurnProgress([tool()], { processing: true });
  assert.equal(exploring.stage, 1, "tool_start 后处于图谱探索");

  const finalizing = deriveTurnProgress([tool({ steps: [finalizeStep] })], { processing: true });
  assert.equal(finalizing.stage, 2, "finalize 到达后进入整理与校验");
  assert.equal(finalizing.label, "正在整理事件、抽取发现并校验脉络");

  const errored = deriveTurnProgress([tool({ status: "error", error: "受控失败", steps: [finalizeStep] })], { processing: true });
  assert.equal(errored.stage, 2, "失败的工具不算完成，不进入生成报告");
  assert.match(errored.label, /调查出错/);
  assert.equal(errored.completedTools, 0, "出错工具不计入已完成");

  const completed = deriveTurnProgress([tool({ status: "completed" })], { processing: true });
  assert.equal(completed.stage, 3);
  assert.equal(completed.completedTools, 1);

  // 结束后的标签按是否出错区分
  assert.equal(deriveTurnProgress([tool({ status: "error" })], { processing: false }).label, "调查出错");
  assert.equal(deriveTurnProgress([tool({ status: "completed" })], { processing: false }).label, "调查已结束");
});

function turnHistory(toolResult: unknown, extraMessages: ChatMessage[] = []): ChatMessage[] {
  const summary = typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult);
  return [
    { role: "user", turn_id: "turn-1", created_at: "2026-06-24T00:00:00Z", content: "测试" },
    { role: "assistant", turn_id: "turn-1", created_at: "2026-06-24T00:00:01Z", content: [{ type: "tool_use", id: "c", name: "graph_explore", input: { goal: "g" } }] },
    { role: "user", turn_id: "turn-1", created_at: "2026-06-24T00:00:02Z", content: [{ type: "tool_result", tool_use_id: "c", content: summary, ...(toolResult === "受控失败" ? { is_error: true } : {}) }] },
    ...extraMessages,
  ];
}

test("结局：取消的摘要即使带发现也只是部分完成；发现为空对象 / 图谱不可用不算完成；失败结果不判完成", () => {
  const validFinding = { id: "f1", category: "chain", statement: "发现", confidence: "high", evidence: ["ku_1"], entities_involved: [], relation_to_goal: "", discovered_at_step: 1 };
  const cancelledWithFindings = { goal: "g", stats: { completion_reason: "cancelled" }, findings: [validFinding], event_threads: [] };
  assert.equal(classifyTurnOutcome(turnHistory(cancelledWithFindings), "turn-1"), "partial", "取消 + 有效结果 = 部分完成，不能提醒为完成");

  const cancelledEmpty = { goal: "g", stats: { completion_reason: "cancelled" }, findings: [{}], event_threads: [] };
  assert.equal(classifyTurnOutcome(turnHistory(cancelledEmpty), "turn-1"), "cancelled", "空对象发现不是结果");

  const unavailable = { goal: "g", stats: { completion_reason: "mcp_unavailable" }, findings: [validFinding], event_threads: [] };
  assert.equal(classifyTurnOutcome(turnHistory(unavailable), "turn-1"), "failed", "图谱不可用按失败处理，不提醒");

  assert.equal(classifyTurnOutcome(turnHistory("受控失败"), "turn-1"), "failed", "is_error 的 tool_result 不是完成");

  const complete = { goal: "g", stats: { completion_reason: "goal_answered" }, findings: [validFinding], event_threads: [] };
  assert.equal(classifyTurnOutcome(turnHistory(complete), "turn-1"), "completed");
  const noEvidence = { goal: "g", stats: {}, findings: [{ ...validFinding, evidence: [] }], event_threads: [] };
  assert.equal(classifyTurnOutcome(turnHistory(noEvidence), "turn-1"), "none", "没有证据引用的发现不是有效结果");
});

test("终态行：结束后按结局显示冻结耗时；无计时或无调查时不显示", async () => {
  const { TurnProgress } = await loadComponents();
  const progress = deriveTurnProgress([], { processing: false });
  const startedAt = Date.parse("2026-06-24T00:00:00Z");
  const finishedAt = startedAt + 12_000;
  const failed = renderToStaticMarkup(createElement(TurnProgress, { progress, startedAt, finishedAt, processing: false, outcome: "failed" }));
  assert.match(failed, /turn-terminal-failed/);
  assert.match(failed, /data-outcome="failed"/);
  assert.match(failed, new RegExp(TURN_OUTCOME_LABELS.failed));
  assert.match(failed, /已用时 00:12/);
  const completed = renderToStaticMarkup(createElement(TurnProgress, { progress, startedAt, finishedAt, processing: false, outcome: "completed" }));
  assert.match(completed, /已用时 00:12/);
  assert.equal(renderToStaticMarkup(createElement(TurnProgress, { progress, startedAt: null, finishedAt: null, processing: false, outcome: "failed" })), "", "没有计时不显示");
  assert.equal(renderToStaticMarkup(createElement(TurnProgress, { progress, startedAt, finishedAt, processing: false, outcome: "none" })), "", "普通回答不显示");
  // 处理中仍渲染阶段条
  const running = renderToStaticMarkup(createElement(TurnProgress, { progress: deriveTurnProgress([tool()], { processing: true }), startedAt, finishedAt: null, processing: true }));
  assert.match(running, /turn-stages/);
});

// ─── P2：导航按功能开关 ───

test("导航：情报关闭时只剩「调查」入口，且聊天路径高亮调查；开启时五项齐全", () => {
  const off = visibleNavKeys(false);
  assert.deepEqual(off, ["chat"]);
  assert.equal(navKeyForPath("/app", false), "chat");
  assert.equal(navKeyForPath("/app/research/s1", false), "chat");
  assert.equal(navKeyForPath("/app/watchlist", true), "watchlist");
  assert.equal(navKeyForPath("/app/company/x", true), "watchlist");
  assert.equal(navKeyForPath("/app", true), "feed");
  assert.deepEqual(visibleNavKeys(true), ["feed", "watchlist", "saved", "chat", "settings"]);
  const shell = readFileSync(resolve("web/src/workspace/Shell.tsx"), "utf8");
  assert.match(shell, /useUnreadCount\(intelligenceOn\)/, "情报关闭时不请求未读数");
  assert.doesNotMatch(shell, /NAV_ITEMS\.map/, "两端导航都按开关过滤");
});

// ─── P2：归档会话只读锁 ───

test("只读锁：归档会话在消息区顶部显示说明与恢复入口，输入框禁用", async () => {
  const { ChatInput, ChatView } = await loadComponents();
  let acted = 0;
  const locked = { message: "该会话已归档，只能阅读历史记录；恢复后可以继续对话。", actionLabel: "恢复会话", onAction: () => { acted += 1; } };
  const view = renderToStaticMarkup(createElement(ChatView, {
    sessionId: "s-archived", messages: [{ role: "user", content: "旧提问", created_at: "2026-06-01T00:00:00Z" }], isProcessing: false, segments: [],
    onSend: () => { acted += 1; }, onStop: () => {}, locked,
  }));
  // 深链打开长会话时停在历史开头：横幅必须在消息区之前，不能只在输入区
  assert.ok(view.indexOf('data-testid="chat-locked"') < view.indexOf("旧提问"), "横幅在历史消息之前");
  assert.ok(view.indexOf('data-testid="chat-locked"') < view.indexOf("<textarea"), "横幅在输入框之前");
  assert.match(view, /该会话已归档/);
  assert.match(view, /恢复会话/);
  const html = renderToStaticMarkup(createElement(ChatInput, { onSend: () => { acted += 1; }, locked }));
  assert.doesNotMatch(html, /chat-locked/, "输入区不重复渲染横幅");
  assert.match(html, /<textarea[^>]*disabled=""[^>]*aria-disabled="true"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*aria-disabled="true"[^>]*>发送<\/button>/, "发送按钮禁用");
  assert.equal(acted, 0);
  const open = renderToStaticMarkup(createElement(ChatInput, { onSend: () => {} }));
  assert.doesNotMatch(open, /chat-locked/);
  assert.doesNotMatch(open, /<textarea[^>]*\sdisabled=""/, "未锁定时输入框可用");
});

// ─── P3：同轮切片一致 ───

const tagged: ChatMessage[] = [
  { role: "user", turn_id: "paid-a", request_id: "request-a", created_at: "2026-06-24T00:00:00Z", content: "测试计费" },
  { role: "assistant", turn_id: "paid-a", created_at: "2026-06-24T00:00:01Z", content: [{ type: "text", text: "结论" }] },
  { role: "assistant", turn_id: "paid-a", created_at: "2026-06-24T00:00:02Z", content: [{ type: "tool_use", id: "k", name: "graph_explore", input: {} }] },
  { role: "user", turn_id: "paid-a", created_at: "2026-06-24T00:00:03Z", content: [{ type: "tool_result", tool_use_id: "k", content: "{}" }] },
  { role: "user", turn_id: "next", created_at: "2026-06-24T00:00:10Z", content: "新问题" },
  { role: "assistant", turn_id: "next", created_at: "2026-06-24T00:00:11Z", content: "回答" },
];
const untaggedReplies: ChatMessage[] = tagged.map((message, index) => (index > 0 && index < 4 ? { ...message, turn_id: undefined } : message));

test("切片一致：同轮回复带相同 turn_id 时，通知切片 / 断线恢复 / 服务端重放都只截到下一轮", () => {
  for (const history of [tagged, untaggedReplies]) {
    const notification = turnMessages(history, "paid-a");
    const recovery = historyThroughTurn(history, "paid-a");
    const replay = previousChat(history, "request-a", "测试计费");
    assert.equal(notification.length, 4, "通知切片包含整轮回复");
    assert.deepEqual(recovery, history.slice(0, 4), "恢复切片 = 本轮全部消息（含前缀）");
    assert.ok(replay && typeof replay === "object" && replay.status === "replayed", "重放返回整轮历史而不是 pending");
    if (replay && typeof replay === "object") assert.deepEqual(replay.messages, recovery);
    assert.equal((previousChat(history, "next", "新问题") as { status: string }).status, "replayed");
  }
  // 只有提问、没有回复时仍判定挂起
  assert.equal(previousChat(tagged.slice(0, 1), "request-a", "测试计费"), "pending");
  assert.equal(previousChat(tagged, "request-a", "别的内容"), "conflict");
});

test("断线恢复：历史里已有带 turn_id 的本轮回复时直接收尾，不再报「发送未获确认」", async () => {
  const data: ChatDelivery = { messages: [], es: null, isProcessing: true, turnId: "paid-a", requestId: "request-a", send: { pending: new Promise(() => {}), accepted: false, dispose() {}, fail() {} } } as unknown as ChatDelivery;
  let finished = 0;
  await recoverTurn(data, async () => ({ running: false }), async () => tagged, () => assert.fail("已结束的轮次不重连"), () => { finished += 1; }, 200);
  assert.equal(finished, 1, "从持久化历史收尾");
  assert.deepEqual(data.messages, historyThroughTurn(tagged, "paid-a"));
  assert.equal(data.failure, undefined);
  assert.equal(data.send?.accepted, false);
});

test("发送：乐观提问带 turn_id / request_id，SSE 终态到达后能在内存切片里判定本轮结局与耗时起点", async () => {
  const { sendTurn } = await import("../../web/src/chat-send.ts");
  const { turnStartedAt } = await import("../../web/src/turn-progress.ts");
  const data: ChatDelivery = { messages: [], es: null, isProcessing: true };
  const es = Object.assign(new EventTarget(), { close() {} }) as EventSource;
  sendTurn(data, "测试", () => es, async () => ({ status: "accepted" }), () => {});
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].turn_id, data.turnId, "乐观提问带本轮 turn_id（与服务端落盘同形）");
  assert.equal(data.messages[0].request_id, data.requestId);
  // 失败终态（buildFinalMessage 产出的块不带 turn_id，但仍在同一切片内）
  const now = new Date().toISOString();
  data.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: "x", name: "graph_explore", input: {} }], created_at: now },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "受控失败", is_error: true }], created_at: now },
  );
  assert.equal(classifyTurnOutcome(data.messages, data.turnId), "failed", "不是 none：终态行与提醒都依赖这个判定");
  assert.equal(turnStartedAt(data.messages, data.turnId), Date.parse(data.messages[0].created_at), "耗时从本轮提问开始");
});
