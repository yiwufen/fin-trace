// 研报定位、版本与快照投影回归（fin-trace #74 阶段 1）
// 运行: npx tsx tests/unit/research-report.test.ts
// 覆盖: 旧混合消息 / 新拆分消息两种形状、重复与缺失编号、行情与错误结果、快照白名单与规模上限、内容版本、读取校验
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ChatMessage } from "../../src/chat/types.js";
import {
  checkShareable, findSessionReport, listSessionReports, projectReportSnapshot, reportVersion,
  snapshotBytes, validateReportSnapshot, SNAPSHOT_LIMITS, type ResearchReportSnapshot,
} from "../../src/research-report.ts";

// 复用真实历史结果（含 findings 与 event_threads）作为 tool_result 内容
const historical = JSON.parse(readFileSync(new URL("../e2e/output/scenario-3-multi-hop.json", import.meta.url), "utf8"));
function summaryJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    goal: historical.goal,
    seed_entities: historical.seed_entities,
    findings: historical.result.findings,
    event_threads: historical.result.event_threads,
    reliability_note: historical.result.exploration_meta.reliability_note,
    stats: { ...historical.result.exploration_meta.stats, completion_reason: historical.result.exploration_meta.completion_reason },
    ...overrides,
  });
}
const resultWithContent = summaryJson();
const at = "2026-06-24T00:00:00Z";

/** 旧混合消息：一条助手消息里混合 text + tool_use + tool_result */
function mixedMessage(toolResult: string, id = "toolu_1", turnId = "turn_1", isError = false): ChatMessage {
  return {
    role: "assistant", turn_id: turnId, created_at: at,
    content: [
      { type: "text", text: "先探索核心事件脉络。" },
      { type: "tool_use", id, name: "graph_explore", input: { goal: historical.goal } },
      { type: "tool_result", tool_use_id: id, content: toolResult, ...(isError ? { is_error: true } : {}) },
    ],
  };
}
/** 新拆分消息：tool_use 在助手消息，tool_result 在紧随的 user 消息 */
function splitMessages(toolResult: string, id = "toolu_2", turnId = "turn_2"): ChatMessage[] {
  return [
    { role: "user", turn_id: turnId, created_at: at, content: "问题" },
    { role: "assistant", turn_id: turnId, created_at: at, content: [{ type: "tool_use", id, name: "graph_explore", input: { goal: "x" } }] },
    { role: "user", created_at: at, content: [{ type: "tool_result", tool_use_id: id, content: toolResult }] },
    { role: "assistant", created_at: at, content: "总结" },
  ];
}

test("两种持久化形状都能按 tool_use_id 定位研报，且携带轮次与位置", () => {
  const messages = [mixedMessage(resultWithContent), ...splitMessages(resultWithContent)];
  const reports = listSessionReports(messages);
  assert.equal(reports.length, 2, "混合 + 拆分各一份");
  assert.deepEqual(reports.map((r) => r.toolUseId), ["toolu_1", "toolu_2"], "按 tool_use 出现顺序");
  assert.equal(reports[0].turnId, "turn_1");
  assert.equal(reports[0].isError, false);
  assert.deepEqual(reports[0].toolUse, { messageIndex: 0, blockIndex: 1 });
  assert.deepEqual(reports[0].toolResult, { messageIndex: 0, blockIndex: 2 });
  assert.equal(reports[1].turnId, "turn_2", "拆分消息的轮次取 tool_result 所在轮次");
  assert.deepEqual(reports[1].toolResult, { messageIndex: 3, blockIndex: 0 }, "拆分消息的 tool_result 在紧随的 user 消息里（下标随混合消息之后 +1）");
  assert.ok(findSessionReport(messages, "toolu_2"));
  assert.equal(findSessionReport(messages, "toolu_missing"), null);
  assert.equal(findSessionReport(messages, ""), null);
});

test("行情结果、错误文本与非 JSON 不是研报；is_error 的结果可定位但标记为不可分享", () => {
  const messages: ChatMessage[] = [
    { role: "user", created_at: at, content: "行情" },
    { role: "assistant", created_at: at, content: [{ type: "tool_use", id: "m1", name: "get_stock_quote", input: {} }] },
    { role: "user", created_at: at, content: [{ type: "tool_result", tool_use_id: "m1", content: JSON.stringify({ kind: "market", quotes: [] }) }] },
    mixedMessage("Exploration failed: timeout", "e0", "turn_1", true),
    mixedMessage(resultWithContent, "e1", "turn_1", true),
    mixedMessage("not json at all", "e2"),
    mixedMessage(JSON.stringify({ goal: "只有目标没有结果" }), "e3"),
  ];
  // 行情 / 非 JSON（含停止时的纯文本错误）/ 缺字段都不是可定位的研报；带 JSON 摘要的错误结果可定位
  assert.deepEqual(listSessionReports(messages).map((r) => r.toolUseId), ["e1"]);
  assert.equal(findSessionReport(messages, "e0"), null, "纯文本错误结果无法定位");
  const errored = findSessionReport(messages, "e1");
  assert.equal(errored?.isError, true);
  const check = checkShareable(errored);
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.reason, /未正常完成/);
});

test("同一 tool_use_id 重复出现时无法确定配对，不定位（禁用分享的依据）", () => {
  const messages = [mixedMessage(resultWithContent, "dup"), mixedMessage(resultWithContent, "dup")];
  assert.equal(listSessionReports(messages).length, 0, "重复编号一律排除");
  const orphan: ChatMessage = { role: "user", created_at: at, content: [{ type: "tool_result", tool_use_id: "orphan", content: resultWithContent }] };
  assert.equal(listSessionReports([orphan]).length, 0, "只有 tool_result 没有 tool_use 时不配对");
  const noResult: ChatMessage = { role: "assistant", created_at: at, content: [{ type: "tool_use", id: "pending", name: "graph_explore", input: {} }] };
  assert.equal(findSessionReport([noResult], "pending"), null, "结果尚未落盘（流式中）不可定位");
});

test("取消、图谱不可用、空结果的报告不可分享并给出可读原因", () => {
  const cancelled = summaryJson({ stats: { ...historical.result.exploration_meta.stats, completion_reason: "cancelled" } });
  const unavailable = summaryJson({ stats: { ...historical.result.exploration_meta.stats, completion_reason: "mcp_unavailable" } });
  const empty = summaryJson({ findings: [], event_threads: [] });
  for (const [content, pattern] of [[cancelled, /取消/], [unavailable, /知识图谱/], [empty, /没有可用的发现或事件证据/]] as const) {
    const report = findSessionReport([mixedMessage(content)], "toolu_1");
    const check = checkShareable(report);
    assert.equal(check.ok, false, pattern.source);
    if (!check.ok) assert.match(check.reason, pattern);
  }
  assert.equal(checkShareable(null).ok, false, "缺失报告不可分享");
  assert.equal(checkShareable(findSessionReport([mixedMessage(resultWithContent)], "toolu_1")).ok, true);
});

test("内容版本：同一内容稳定，字段顺序规范化，内容变化即变化", () => {
  const a = findSessionReport([mixedMessage(resultWithContent)], "toolu_1")!.summary;
  const b = findSessionReport([mixedMessage(resultWithContent)], "toolu_1")!.summary;
  assert.equal(reportVersion(a), reportVersion(b));
  assert.match(reportVersion(a), /^[0-9a-f]{16}$/);
  const reordered = { ...a, stats: { ...a.stats }, findings: [...a.findings] };
  assert.equal(reportVersion(reordered), reportVersion(a), "相同内容不同对象 → 同一版本");
  assert.notEqual(reportVersion({ ...a, goal: a.goal + "！" }), reportVersion(a));
});

test("快照逐字段白名单：剔除未声明字段与内部引用，保留展示所需内容", () => {
  const summary = findSessionReport([mixedMessage(resultWithContent)], "toolu_1")!.summary;
  const dirty = JSON.parse(JSON.stringify(summary)) as Record<string, unknown>;
  dirty.internal_run_id = "run_secret";
  dirty.exploration_log = [{ step: 1 }];
  dirty.stats = { ...summary.stats, tokens_used: 123, private_note: "x" };
  (dirty.findings[0] as Record<string, unknown>).prompt = "system prompt";
  (dirty.findings[0] as Record<string, unknown>).raw_tool_results = [];
  (dirty.event_threads[0] as Record<string, unknown>).debug = true;
  (dirty.event_threads[0].thread_events[0] as Record<string, unknown>).source_step_meta = "y";
  dirty.evidence_records = [{ ku_id: summary.findings[0].evidence[0], entity: "联发科", event_type: "other", timestamp: "2026-05-28", description: "d", secret: "s" }];

  const snapshot = projectReportSnapshot(dirty as never, "2026-07-01T00:00:00Z");
  const json = JSON.stringify(snapshot);
  for (const forbidden of ["internal_run_id", "exploration_log", "tokens_used", "private_note", "\"prompt\"", "raw_tool_results", "debug", "source_step_meta", "\"secret\"", "run_secret", "system prompt"]) {
    assert.ok(!json.includes(forbidden), `快照不得包含 ${forbidden}`);
  }
  assert.deepEqual(Object.keys(snapshot).sort(), ["event_threads", "evidence_records", "findings", "generated_at", "goal", "notes", "reliability_note", "seed_entities", "stats", "version"]);
  assert.deepEqual(Object.keys(snapshot.stats).sort(), ["completion_reason", "entities_visited", "events_buffered", "findings_count", "steps"]);
  assert.equal(snapshot.generated_at, "2026-07-01T00:00:00Z");
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.evidence_records[0].ku_id, summary.findings[0].evidence[0]);
  assert.equal(snapshot.findings.length, summary.findings.length);
  assert.equal(snapshot.event_threads[0].thread_events.length, summary.event_threads[0].thread_events.length);
  assert.ok(validateReportSnapshot(snapshot), "投影结果必须通过读取校验");
});

test("快照规模上限：长文本截断、超量记录截断并在 notes 说明", () => {
  const base = findSessionReport([mixedMessage(resultWithContent)], "toolu_1")!.summary;
  const many = {
    ...base,
    goal: "很".repeat(2000),
    findings: Array.from({ length: 40 }, (_, i) => ({ ...base.findings[0], id: `f_${i}`, statement: "s".repeat(3000), entities_involved: Array.from({ length: 20 }, (_, j) => `实体${j}`), evidence: Array.from({ length: 12 }, (_, j) => `fku_${i}_${j}`) })),
    event_threads: Array.from({ length: 25 }, (_, i) => ({
      ...base.event_threads[0], id: `t_${i}`,
      thread_events: Array.from({ length: 20 }, (_, j) => ({ ku_id: `ku_${i}_${j}`, entity: "e", event_type: "x", timestamp: "2026-01-01", description: "d".repeat(500) })),
      relationships: Array.from({ length: 50 }, (_, j) => ({ from_idx: 0, to_idx: Math.min(11, j % 12), type: "causal", reasoning: "r" })),
    })),
    // 被剪裁后保留的发现引用 30 × 12 = 360 条证据，超过 150 上限；ev_* 未被任何发现或脉络引用
    evidence_records: [
      ...Array.from({ length: 480 }, (_, i) => ({ ku_id: `fku_${Math.floor(i / 12)}_${i % 12}`, entity: "e", event_type: "x", timestamp: "2026-01-01", description: "d" })),
      ...Array.from({ length: 300 }, (_, i) => ({ ku_id: `ev_${i}`, entity: "e", event_type: "x", timestamp: "2026-01-01", description: "d" })),
    ],
  };
  const snapshot = projectReportSnapshot(many);
  assert.equal(snapshot.goal.length, SNAPSHOT_LIMITS.goal);
  assert.equal(snapshot.findings.length, SNAPSHOT_LIMITS.findings);
  assert.equal(snapshot.findings[0].statement.length, SNAPSHOT_LIMITS.text);
  assert.equal(snapshot.findings[0].entities_involved.length, SNAPSHOT_LIMITS.entitiesPerFinding);
  assert.equal(snapshot.event_threads.length, SNAPSHOT_LIMITS.threads);
  assert.equal(snapshot.event_threads[0].thread_events.length, SNAPSHOT_LIMITS.eventsPerThread);
  assert.equal(snapshot.event_threads[0].relationships.length, SNAPSHOT_LIMITS.relationsPerThread);
  assert.ok(snapshot.event_threads[0].relationships.every((r) => r.to_idx < SNAPSHOT_LIMITS.eventsPerThread), "引用已截断事件的关系不再成立");
  assert.equal(snapshot.evidence_records.length, SNAPSHOT_LIMITS.evidence, "被引用的证据超过上限时截断");
  assert.ok(snapshot.evidence_records.every((r) => r.ku_id.startsWith("fku_")), "未被引用的证据记录不随快照分享");
  assert.ok(snapshot.notes.some((note) => /证据记录过多/.test(note)), "证据截断有说明");
  for (const note of snapshot.notes) assert.match(note, /分享时只保留前若干/);
  assert.ok(snapshot.notes.length >= 4, "各类截断都有说明");
  assert.ok(snapshotBytes(snapshot) <= SNAPSHOT_LIMITS.bytes, "截断后的快照总体积在上限内");
  assert.ok(validateReportSnapshot(snapshot), "截断后的快照通过读取校验");

  // 极端报告：即便逐项截断仍超过总字节上限 → 不可分享并说明原因（创建端不会写出超限快照）
  const huge = { ...many, event_threads: many.event_threads.map((t: (typeof many.event_threads)[number], i: number) => ({ ...t, narrative: "n".repeat(4000), id: `h_${i}` })) };
  const hugeReport = { toolUseId: "x", turnId: null, toolUse: { messageIndex: 0, blockIndex: 0 }, toolResult: { messageIndex: 0, blockIndex: 0 }, summary: huge, isError: false };
  const hugeCheck = checkShareable(hugeReport);
  if (hugeCheck.ok) {
    assert.ok(snapshotBytes(projectReportSnapshot(huge)) <= SNAPSHOT_LIMITS.bytes);
  } else {
    assert.match(hugeCheck.reason, /过大/);
  }
});

test("旧报告缺 reliability_note / evidence_records 或含 null 事件时沿用回退，关系下标重映射", () => {
  const legacy = JSON.parse(summaryJson({ reliability_note: undefined, evidence_records: undefined }));
  const report = findSessionReport([mixedMessage(JSON.stringify(legacy))], "toolu_1")!;
  const snapshot = projectReportSnapshot(report.summary);
  assert.equal(snapshot.reliability_note, null);
  assert.equal(snapshot.evidence_records.length, 0, "没有 evidence_records 时为空，不补造");
  assert.ok(checkShareable(report).ok);

  const base = report.summary.event_threads[0];
  const withNull = {
    ...report.summary,
    event_threads: [{
      ...base,
      thread_events: [null, base.thread_events[0], null, base.thread_events[1]],
      relationships: [{ from_idx: 1, to_idx: 3, type: "causal", reasoning: "r" }, { from_idx: 0, to_idx: 2, type: "temporal", reasoning: "x" }],
    }],
  };
  const remapped = projectReportSnapshot(withNull);
  assert.equal(remapped.event_threads[0].thread_events.length, 2, "null 事件被剔除");
  assert.deepEqual(remapped.event_threads[0].relationships, [{ from_idx: 0, to_idx: 1, type: "causal", reasoning: "r" }], "关系按新下标重排，引用被剔除事件的关系丢弃");
  assert.ok(validateReportSnapshot(remapped));
});

test("证据引用校验：只收录发现与脉络实际引用的证据；证据不是字符串 KU 的发现按坏数据剔除，无可用内容时不可分享（阶段 2 审查 P2）", () => {
  const base = findSessionReport([mixedMessage(resultWithContent)], "toolu_1")!.summary;
  const firstKu = base.findings[0].evidence[0];

  // 摘要里未被引用的证据记录不进入快照（预览与公开页都看不到）
  const withExtra = {
    ...base,
    evidence_records: [
      { ku_id: firstKu, entity: "x", event_type: "other", timestamp: "2026-05-28", description: "被引用" },
      { ku_id: "ku_unreferenced", entity: "y", event_type: "other", timestamp: "2026-05-28", description: "未被引用" },
    ],
  };
  const referenced = projectReportSnapshot(withExtra);
  assert.deepEqual(referenced.evidence_records.map((r) => r.ku_id), [firstKu]);
  assert.ok(validateReportSnapshot(referenced));

  // 证据数组含数值 / null：只保留字符串 KU
  const mixedKu = { ...base, findings: [{ ...base.findings[0], evidence: [firstKu, 123, null, ""] }] };
  assert.deepEqual(projectReportSnapshot(mixedKu).findings[0].evidence, [firstKu]);

  // 证据全是数值的发现是坏数据：剔除后没有可用内容 → 预览与创建端一致判定不可分享，而不是"创建成功"后读取 404
  const invalid = { ...base, findings: [{ ...base.findings[0], evidence: [123] }], event_threads: [] };
  const invalidReport = { toolUseId: "x", turnId: null, toolUse: { messageIndex: 0, blockIndex: 0 }, toolResult: { messageIndex: 0, blockIndex: 0 }, summary: invalid, isError: false };
  const check = checkShareable(invalidReport as never);
  assert.equal(check.ok, false);
  assert.match(check.reason!, /没有可用的发现或事件证据/);
  const projected = projectReportSnapshot(invalid);
  assert.deepEqual(projected.findings, []);
  assert.deepEqual(projected.evidence_records, []);
  assert.equal(projected.notes.some((note) => /未纳入分享/.test(note)), true, "剔除有说明");
});

test("读取校验拒绝：版本不符、未声明根键 / 嵌套键、规模超限", () => {
  const good = projectReportSnapshot(findSessionReport([mixedMessage(resultWithContent)], "toolu_1")!.summary);
  assert.ok(validateReportSnapshot(good));
  assert.equal(validateReportSnapshot(null), null);
  assert.equal(validateReportSnapshot({ ...good, version: 2 }), null, "未知版本关闭读取");
  assert.equal(validateReportSnapshot({ ...good, extra: 1 }), null, "未声明根键");
  assert.equal(validateReportSnapshot({ ...good, findings: [{ ...good.findings[0], junk: 1 }] }), null, "未声明嵌套键");
  assert.equal(validateReportSnapshot({ ...good, event_threads: [{ ...good.event_threads[0], relationships: [{ from_idx: 0, to_idx: 1, type: "causal", reasoning: "r", x: 1 }] }] }), null, "未声明关系键");
  assert.equal(validateReportSnapshot({ ...good, stats: { ...good.stats, tokens_used: 1 } }), null, "stats 不接受额外字段");
  assert.equal(validateReportSnapshot({ ...good, reliability_note: 5 }), null);
  assert.equal(validateReportSnapshot({ ...good, findings: Array(31).fill(good.findings[0]) }), null, "超过发现上限");
  assert.equal(validateReportSnapshot({ ...good, goal: "x".repeat(600_000) }), null, "超过字节上限");
  const tampered: ResearchReportSnapshot = JSON.parse(JSON.stringify(good));
  tampered.findings[0].evidence = [];
  assert.equal(validateReportSnapshot(tampered), null, "无证据的发现不是有效发现");
});
