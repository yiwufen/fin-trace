// V2.0 工作台数据契约单测 — 最小证据透传 + 外层 LLM 隔离
// 运行: npx tsx tests/unit/research-summary.test.ts
//
// 覆盖：
// 1. evidence_records 只含摘要实际引用的 KU 且去重，优先取 raw archive 完整记录，不导出完整 archive
// 2. 无 archive 时退回 thread_events 构造缺省记录（不补造 source_step / event_data_type），无法构造的 KU 跳过
// 3. reliability_note 保留（含 null）
// 4. findings > 30 截断到 top 15 的行为不变，且被截断 finding 的证据不进入 evidence_records
// 5. LLM 历史净化：剔除两个新增字段、其他字段不变、非法 JSON / 无字段内容原样保留
// 6. LLM 当前 tool_result（loop.ts 用同一净化函数处理 summaryJson）不含新增字段，与旧形状逐字节一致

import { strict as assert } from "node:assert";
import { formatExplorationResult, sanitizeToolResultForLlm } from "../../src/chat/result-formatter.js";
import { determineCompletionReason } from "../../src/agent/error-handler.js";
import type { EventThread, ExplorationOutput, ExplorationState, Finding, RawEvent } from "../../src/agent/state.js";

// ─── 夹具 ───

function makeFinding(id: string, evidence: string[], confidence: Finding["confidence"] = "high"): Finding {
  return {
    id,
    category: "chain",
    statement: `发现 ${id}`,
    confidence,
    evidence,
    entities_involved: ["实体A"],
    relation_to_goal: "直接相关",
    discovered_at_step: 1,
  };
}

function makeRawEvent(kuId: string, overrides: Partial<RawEvent> = {}): RawEvent {
  return {
    ku_id: kuId,
    entity: `归档实体-${kuId}`,
    event_type: "sanction",
    timestamp: "2025-01-01",
    description: `归档事件-${kuId}`,
    source_step: 2,
    event_data_type: "structural_fact",
    ...overrides,
  };
}

function makeThread(id: string, kuIds: string[]): EventThread {
  return {
    id,
    title: `脉络 ${id}`,
    summary: "",
    narrative: "",
    thread_events: kuIds.map((ku_id) => ({
      ku_id,
      entity: `线程实体-${ku_id}`,
      event_type: "investment",
      timestamp: "2025-02-02",
      description: `线程事件-${ku_id}`,
    })),
    relationships: [],
    time_span: { earliest: "2025-02-02", latest: "2025-02-02" },
    confidence: "medium",
    source_finding_ids: [],
  };
}

function makeOutput(
  findings: Finding[],
  eventThreads: EventThread[],
  reliabilityNote: string | null = null,
): ExplorationOutput {
  return {
    findings,
    event_threads: eventThreads,
    exploration_meta: {
      completion_reason: "sufficient",
      stats: {
        steps: 3,
        entities_visited: 5,
        findings_count: findings.length,
        events_buffered: 10,
        tokens_used: 100,
      },
      exploration_log: [],
      reliability_note: reliabilityNote,
    },
  };
}

// ─── 1. 只含引用 KU 且去重；优先 raw archive；不导出完整 archive ───

{
  const archive = [
    makeRawEvent("KU-1", { cluster_id: "C1" }),
    makeRawEvent("KU-2"),
    makeRawEvent("KU-3"),
    makeRawEvent("KU-UNUSED"), // archive 中存在但未被引用
  ];
  const findings = [makeFinding("f1", ["KU-1", "KU-2"]), makeFinding("f2", ["KU-2", "KU-3"])]; // KU-2 重复引用
  const threads = [makeThread("t1", ["KU-3", "KU-4"])]; // KU-3 同时被 finding 与 thread 引用；KU-4 只被 thread 引用

  const summary = formatExplorationResult(makeOutput(findings, threads, "降级说明"), "目标", ["实体A"], archive);

  const kuIds = summary.evidence_records?.map((r) => r.ku_id);
  assert.deepEqual(kuIds, ["KU-1", "KU-2", "KU-3", "KU-4"], "按引用顺序去重输出");
  assert.ok(!kuIds?.includes("KU-UNUSED"), "未被引用的 archive 记录不得导出");

  assert.deepEqual(
    summary.evidence_records?.[0],
    {
      ku_id: "KU-1",
      entity: "归档实体-KU-1",
      event_type: "sanction",
      timestamp: "2025-01-01",
      description: "归档事件-KU-1",
      cluster_id: "C1",
      source_step: 2,
      event_data_type: "structural_fact",
    },
    "raw archive 记录保留完整字段",
  );
  assert.ok(!("cluster_id" in summary.evidence_records![1]), "原记录没有的可选字段不补造");

  // 不导出完整 archive：顶层没有 archive 字段
  assert.ok(!("raw_event_archive" in summary));

  // reliability_note 与原有字段保持
  assert.equal(summary.reliability_note, "降级说明");
  assert.equal(summary.goal, "目标");
  assert.deepEqual(summary.seed_entities, ["实体A"]);
  assert.deepEqual(summary.findings, findings);
  assert.deepEqual(summary.event_threads, threads);
  assert.deepEqual(summary.stats, {
    steps: 3,
    entities_visited: 5,
    findings_count: 2,
    events_buffered: 10,
    completion_reason: "sufficient",
  });
}

// ─── 2. 无 archive：thread fallback 构造缺省记录；无法构造的 KU 跳过 ───

{
  const findings = [makeFinding("f1", ["KU-9", "KU-404"])]; // KU-404 两处都没有
  const threads = [makeThread("t1", ["KU-9", "KU-10"])];

  const summary = formatExplorationResult(makeOutput(findings, threads), "目标", [], []);

  assert.deepEqual(summary.evidence_records, [
    {
      ku_id: "KU-9",
      entity: "线程实体-KU-9",
      event_type: "investment",
      timestamp: "2025-02-02",
      description: "线程事件-KU-9",
    },
    {
      ku_id: "KU-10",
      entity: "线程实体-KU-10",
      event_type: "investment",
      timestamp: "2025-02-02",
      description: "线程事件-KU-10",
    },
  ]);
  assert.ok(!("source_step" in summary.evidence_records![0]), "不补造 source_step");
  assert.ok(!("event_data_type" in summary.evidence_records![0]), "不补造 event_data_type");
  assert.ok(!("cluster_id" in summary.evidence_records![0]), "不补造 cluster_id");
}

// ─── 3. reliability_note：null 也保留为显式 null ───

{
  const summary = formatExplorationResult(makeOutput([makeFinding("f1", [])], [], null), "目标", [], []);
  assert.ok("reliability_note" in summary);
  assert.equal(summary.reliability_note, null);
  assert.deepEqual(summary.evidence_records, []);
}

// ─── 4. findings > 30 截断行为不变；被截断 finding 的证据不进入 evidence_records ───

{
  const confidenceAt = (i: number): Finding["confidence"] => (i < 10 ? "high" : i < 25 ? "medium" : "low");
  const findings = Array.from({ length: 40 }, (_, i) => makeFinding(`f${i}`, [`KU-${i}`], confidenceAt(i)));
  const archive = findings.map((f) => makeRawEvent(f.evidence[0]));

  const summary = formatExplorationResult(makeOutput(findings, [], "截断测试"), "目标", [], archive);

  assert.equal(summary.findings.length, 15, "40 条截断到 top 15");
  assert.equal(summary.findings.filter((f) => f.confidence === "high").length, 10, "high 优先保留");
  assert.equal(summary.findings.filter((f) => f.confidence === "medium").length, 5, "剩余名额给 medium");
  assert.equal(summary.findings.filter((f) => f.confidence === "low").length, 0, "low 被截断");
  assert.equal(summary.stats.findings_count, 40, "stats.findings_count 仍为截断前的原始数量");
  assert.equal(summary.evidence_records?.length, 15, "只含截断后保留的 findings 引用的 KU");
  assert.deepEqual(
    new Set(summary.evidence_records?.map((r) => r.ku_id)),
    new Set(summary.findings.map((f) => f.evidence[0])),
    "evidence_records 与保留的 findings 引用集合一致",
  );

  // 恰好 30 条不截断（原行为）
  const thirty = formatExplorationResult(makeOutput(findings.slice(0, 30), []), "目标", [], archive);
  assert.equal(thirty.findings.length, 30);
  assert.equal(thirty.evidence_records?.length, 30);
}

// ─── 5/6. 外层 LLM 隔离 ───
//
// loop.ts 中：持久化 / 广播 = JSON.stringify(summary)；
// 当前 turn 的 apiToolResults.content 与历史 turn 的 tool_result.content 都 = sanitizeToolResultForLlm(...)。

const archive = [makeRawEvent("KU-1", { cluster_id: "C1" }), makeRawEvent("KU-UNUSED")];
const findings = [makeFinding("f1", ["KU-1"])];
const threads = [makeThread("t1", ["KU-1"])];
const summary = formatExplorationResult(makeOutput(findings, threads, "调查降级说明"), "目标", ["实体A"], archive);
const persisted = JSON.stringify(summary); // 持久化 / 广播的 tool_result 内容

assert.ok(persisted.includes('"evidence_records"'), "持久化内容含 evidence_records");
assert.ok(persisted.includes('"reliability_note"'), "持久化内容含 reliability_note");

const llmContent = sanitizeToolResultForLlm(persisted);

// 6. 当前 tool_result：不含新增字段，且与引入前的旧形状逐字节一致
assert.equal(
  llmContent,
  JSON.stringify({
    goal: "目标",
    seed_entities: ["实体A"],
    findings,
    event_threads: threads,
    stats: summary.stats,
  }),
  "送 LLM 的内容与旧形状逐字节一致",
);
assert.ok(!llmContent.includes("调查降级说明"), "reliability_note 不进 LLM");
assert.ok(!llmContent.includes("归档事件-KU-1"), "evidence_records 的归档描述不进 LLM");
assert.ok(!llmContent.includes("KU-UNUSED"), "未被引用的 KU 不进 LLM");
assert.ok(llmContent.includes("线程事件-KU-1"), "旧形状中已有的 thread_events 保持不变");

// 持久化内容本身未被改写
assert.equal(JSON.stringify(summary), persisted);

// 5. 历史净化：其他字段不变（含嵌套结构）
const parsed = JSON.parse(llmContent);
assert.deepEqual(Object.keys(parsed), ["goal", "seed_entities", "findings", "event_threads", "stats"]);
assert.deepEqual(parsed, {
  goal: "目标",
  seed_entities: ["实体A"],
  findings,
  event_threads: threads,
  stats: summary.stats,
});

// 本身不含新增字段的历史内容：字节级原样返回
const legacy = JSON.stringify({ goal: "g", seed_entities: [], findings: [], event_threads: [], stats: { steps: 1 } });
assert.equal(sanitizeToolResultForLlm(legacy), legacy);

// 只含其中一个字段（过渡版本持久化）：只删该字段
assert.equal(
  sanitizeToolResultForLlm('{"goal":"g","reliability_note":"x","stats":{"steps":2}}'),
  '{"goal":"g","stats":{"steps":2}}',
);

// 非法 JSON / 错误文本 / 非对象顶层：原样保留
for (const raw of ["探索失败: MCP 超时", "not json {{", "[1,2,3]", "null", "42", '"text"', ""]) {
  assert.equal(sanitizeToolResultForLlm(raw), raw, `应原样保留: ${JSON.stringify(raw)}`);
}

// ─── 7. 取消状态优先于其他 completion_reason 判定 ───
// 回归背景：取消分支曾只写 finalize 事件，未写 state，assembleOutput 重新判定后
// 把“用户取消”报成“调查已收敛”，工作台看不到取消状态。

function baseState(overrides: Record<string, unknown>): ExplorationState {
  return {
    mcp_degraded: false,
    step_count: 0,
    last_n_decisions: [] as string[],
    budget: { used_tokens: 0, exploring_limit: 1000, total: 1000 },
    frontier: [] as unknown[],
    ...overrides,
  } as unknown as ExplorationState;
}

assert.equal(determineCompletionReason(baseState({ cancelled: true })), "cancelled");
// 取消优先于图谱不可用
assert.equal(
  determineCompletionReason(baseState({ cancelled: true, mcp_degraded: true })),
  "cancelled",
);
// 未取消时保持原判定
assert.equal(determineCompletionReason(baseState({ mcp_degraded: true })), "mcp_unavailable");
assert.equal(determineCompletionReason(baseState({ step_count: 25 })), "depth_exhausted");

console.log("research-summary.test.ts: all assertions passed");
