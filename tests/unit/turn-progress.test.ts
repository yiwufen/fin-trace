// 长调查进度 / 耗时 / 完成提醒模型回归（fin-trace #74 阶段 1）
// 运行: npx tsx tests/unit/turn-progress.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage, TurnSegment, ToolSegment, StepEvent } from "../../web/src/types";
import {
  TURN_STAGES, classifyTurnOutcome, deriveTurnProgress, elapsedMs, formatElapsed, shouldNotifyTurn,
  turnMessages, turnStartedAt, TurnNotifyLedger, TURN_NOTIFIED_KEY,
} from "../../web/src/turn-progress";

const step = (toolUseId: string, type: string, phase?: "EXPLORING" | "FINALIZE"): StepEvent =>
  ({ tool_use_id: toolUseId, type, phase, timestamp: "2026-06-24T00:00:00Z" }) as StepEvent;
const tool = (id: string, status: ToolSegment["status"], steps: StepEvent[] = [], name = "graph_explore"): ToolSegment =>
  ({ type: "tool", tool_use_id: id, tool_name: name, args: {}, steps, result: null, status });

test("阶段：无工具 → 准备（不定）；探索中 → 图谱探索；进入整理 → 整理与校验；结果已到 → 生成报告", () => {
  assert.deepEqual([...TURN_STAGES], ["准备", "图谱探索", "整理与校验", "生成报告", "完成"]);
  const idle = deriveTurnProgress([], { processing: true });
  assert.equal(idle.stage, 0);
  assert.equal(idle.indeterminate, true);
  assert.match(idle.label, /理解问题/);

  const started = deriveTurnProgress([tool("t1", "running")], { processing: true });
  assert.equal(started.stage, 1);
  assert.equal(started.indeterminate, true, "首步未到：不给伪进度");
  assert.match(started.label, /探索关系/);

  const exploring = deriveTurnProgress([tool("t1", "running", [step("t1", "lookup"), step("t1", "trace")])], { processing: true });
  assert.equal(exploring.stage, 1);
  assert.equal(exploring.indeterminate, false);
  assert.equal(exploring.steps, 2);

  const finalizing = deriveTurnProgress([tool("t1", "running", [step("t1", "lookup"), step("t1", "extracting_findings", "FINALIZE")])], { processing: true });
  assert.equal(finalizing.stage, 2);
  assert.match(finalizing.label, /整理事件/);

  const done = deriveTurnProgress([tool("t1", "completed", [step("t1", "lookup")])], { processing: true });
  assert.equal(done.stage, 3, "结果已到、外层回复仍在生成");
  assert.match(done.label, /生成报告/);

  const finished = deriveTurnProgress([tool("t1", "completed")], { processing: false });
  assert.equal(finished.stage, 4);
  assert.equal(finished.label, "调查已结束");
  assert.equal(deriveTurnProgress([], { processing: false }).label, "", "普通回答不显示");
});

test("并行工具与重连：先完成的工具不拉低阶段；重连中用不定进度；行情快查不算调查", () => {
  const parallel = deriveTurnProgress([
    tool("fast", "completed", [step("fast", "lookup")]),
    tool("slow", "running", [step("slow", "lookup"), step("slow", "validating", "FINALIZE")]),
  ], { processing: true });
  assert.equal(parallel.stage, 2, "取最靠后阶段");
  assert.equal(parallel.runningTools, 1);
  assert.equal(parallel.completedTools, 1);
  assert.equal(parallel.steps, 3);
  assert.match(parallel.label, /整理事件/, "只剩一个在跑时按它的阶段描述");

  const twoRunning = deriveTurnProgress([tool("a", "running", [step("a", "lookup")]), tool("b", "running", [step("b", "lookup")])], { processing: true });
  assert.match(twoRunning.label, /2 项调查并行/);

  const reconnecting = deriveTurnProgress([tool("a", "running", [step("a", "lookup")])], { processing: true, reconnecting: true });
  assert.equal(reconnecting.indeterminate, true);
  assert.equal(reconnecting.stage, 1);
  assert.match(reconnecting.label, /正在恢复/);

  const market = deriveTurnProgress([tool("q", "running", [], "get_stock_quote")], { processing: true });
  assert.equal(market.stage, 0);
  assert.match(market.label, /行情/);
});

test("耗时：格式化边界、终态冻结、起点取本轮用户消息或最后一条用户消息", () => {
  assert.equal(formatElapsed(0), "00:00");
  assert.equal(formatElapsed(999), "00:00");
  assert.equal(formatElapsed(61_000), "01:01");
  assert.equal(formatElapsed(3_600_000), "1:00:00");
  assert.equal(formatElapsed(3_661_000), "1:01:01");
  assert.equal(formatElapsed(-5), "00:00");
  assert.equal(formatElapsed(Number.NaN), "00:00");
  assert.equal(formatElapsed(Number.POSITIVE_INFINITY), "00:00");

  assert.equal(elapsedMs(null, null, 1000), null, "没有起点不显示");
  assert.equal(elapsedMs(1000, null, 4000), 3000);
  assert.equal(elapsedMs(1000, 2500, 9000), 1500, "终态冻结，不随 now 增长");
  assert.equal(elapsedMs(5000, 2500, 9000), 0, "时钟回拨不出现负数");

  const messages: ChatMessage[] = [
    { role: "user", turn_id: "t1", content: "一", created_at: "2026-06-24T00:00:00Z" },
    { role: "assistant", turn_id: "t1", content: "答", created_at: "2026-06-24T00:00:05Z" },
    { role: "user", turn_id: "t2", content: "二", created_at: "2026-06-24T00:10:00Z" },
  ];
  assert.equal(turnStartedAt(messages, "t2"), Date.parse("2026-06-24T00:10:00Z"));
  assert.equal(turnStartedAt(messages, "t1"), Date.parse("2026-06-24T00:00:00Z"));
  assert.equal(turnStartedAt(messages), Date.parse("2026-06-24T00:10:00Z"), "发送中尚无轮次：取最后一条用户消息");
  assert.equal(turnStartedAt([{ role: "assistant", content: "答", created_at: "2026-06-24T00:00:05Z" }]), null);
  assert.equal(turnStartedAt([{ role: "user", content: "x", created_at: "bad" }]), null);
  // tool_result 所在的 user 消息没有字符串正文，不应被当作起点
  const split: ChatMessage[] = [
    { role: "user", turn_id: "t9", content: "问", created_at: "2026-06-24T00:00:00Z" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "{}" }], created_at: "2026-06-24T00:05:00Z" },
  ];
  assert.equal(turnStartedAt(split, "t9"), Date.parse("2026-06-24T00:00:00Z"));
});

const summary = JSON.stringify({ goal: "g", seed_entities: ["a"], findings: [{ id: "f1", statement: "s", category: "chain", confidence: "high", evidence: ["ku_1"], entities_involved: [] }], event_threads: [] });
const resultMsg = (turn: string, content: string, isError = false): ChatMessage => ({
  role: "user", created_at: "2026-06-24T00:00:02Z",
  content: [{ type: "tool_result", tool_use_id: `tool_${turn}`, content, ...(isError ? { is_error: true } : {}) }],
});
const useMsg = (turn: string, name = "graph_explore"): ChatMessage => ({
  role: "assistant", turn_id: turn, created_at: "2026-06-24T00:00:01Z",
  content: [{ type: "tool_use", id: `tool_${turn}`, name, input: {} }],
});
const userMsg = (turn: string): ChatMessage => ({ role: "user", turn_id: turn, content: "问", created_at: "2026-06-24T00:00:00Z" });

test("结局判定：完成 / 部分完成 / 取消 / 失败 / 无调查，且只看本轮与 graph_explore 结果", () => {
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), resultMsg("a", summary)], "a"), "completed");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), resultMsg("a", summary), { role: "assistant", content: "已停止调查", created_at: "" }], "a"), "partial", "有结果后被打断算部分完成");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), { role: "assistant", content: "已停止调查", created_at: "" }], "a"), "cancelled");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), resultMsg("a", "探索失败", true)], "a"), "failed");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), { role: "assistant", content: "当前模型不可用：超时", created_at: "" }], "a"), "failed");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), resultMsg("a", summary.replace('"findings":[', '"findings":[').replace(/"event_threads":\[\]/, '"event_threads":[]'))], "a"), "completed");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), resultMsg("a", JSON.stringify({ goal: "g", findings: [], event_threads: [] }))], "a"), "none", "空结果不算完成");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a", "get_stock_quote"), resultMsg("a", JSON.stringify({ kind: "market" }))], "a"), "none", "行情快查不算调查");
  assert.equal(classifyTurnOutcome([userMsg("a"), { role: "assistant", content: "普通回答", created_at: "" }], "a"), "none");
  assert.deepEqual(turnMessages([userMsg("a"), useMsg("a"), userMsg("b"), useMsg("b")], "a").length, 2, "只取本轮切片");
  assert.equal(classifyTurnOutcome([userMsg("a"), useMsg("a"), userMsg("b"), resultMsg("a", summary)], "b"), "none", "另一轮的结果不算本轮");
});

test("提醒：只对跟踪中的完成 / 部分完成提醒一次，按用户 / 会话 / 轮次去重并写入 sessionStorage", () => {
  assert.equal(shouldNotifyTurn("completed", true), true);
  assert.equal(shouldNotifyTurn("partial", true), true);
  for (const outcome of ["cancelled", "failed", "none"] as const) assert.equal(shouldNotifyTurn(outcome, true), false, outcome);
  assert.equal(shouldNotifyTurn("completed", false), false, "重放 / 切页看到的历史结果不提醒");

  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  const ledger = new TurnNotifyLedger(storage);
  const key = TurnNotifyLedger.key("u1", "s1", "t1");
  assert.equal(key, "u1:s1:t1");
  assert.equal(ledger.claim(key), true);
  assert.equal(ledger.claim(key), false, "同一轮只提醒一次");
  assert.equal(ledger.claim(TurnNotifyLedger.key("u2", "s1", "t1")), true, "不同用户互不影响");
  assert.deepEqual(JSON.parse(store.get(TURN_NOTIFIED_KEY)!), ["u1:s1:t1", "u2:s1:t1"]);
  const reloaded = new TurnNotifyLedger(storage);
  assert.equal(reloaded.claim(key), false, "刷新后不重复提醒");
  const broken = new TurnNotifyLedger({ getItem: () => "{bad", setItem: () => {} });
  assert.equal(broken.claim("x"), true, "损坏的存储按空处理");
  const disabled = new TurnNotifyLedger({ getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } });
  assert.equal(disabled.claim("y"), true);
  assert.equal(disabled.claim("y"), false, "存储不可用时仍在内存中去重");
  assert.equal(new TurnNotifyLedger(null).claim("z"), true, "无存储（非浏览器）也可用");
});
