import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ExplorationSummary } from "../../web/src/types.ts";
import {
  buildEvidenceIndex,
  buildResearchPaths,
  composeSuggestedFollowUp,
  createFindingFollowUpPrompt,
  createRelationFollowUpPrompt,
  defaultPathSelection,
  findPathEdge,
  findPathNode,
  getInvestigationStatus,
  suggestFindingQuestions,
  suggestOverviewQuestions,
  suggestRelationQuestions,
  type ResearchPath,
} from "../../web/src/research/model.ts";

const historical = JSON.parse(readFileSync(new URL("../e2e/output/scenario-3-multi-hop.json", import.meta.url), "utf8"));
const rawOutput = historical.result as ExplorationOutputShape;
const sample: ExplorationSummary = {
  goal: historical.goal as string,
  seed_entities: historical.seed_entities as string[],
  findings: rawOutput.findings,
  event_threads: rawOutput.event_threads,
  reliability_note: rawOutput.exploration_meta.reliability_note,
  stats: { ...rawOutput.exploration_meta.stats, completion_reason: rawOutput.exploration_meta.completion_reason },
};
interface ExplorationOutputShape {
  findings: ExplorationSummary["findings"];
  event_threads: ExplorationSummary["event_threads"];
  exploration_meta: { completion_reason: string; reliability_note: string | null; stats: Omit<ExplorationSummary["stats"], "completion_reason"> };
}

function legacySummary(): ExplorationSummary {
  return {
    goal: "核验甲公司与乙公司的关系",
    seed_entities: ["甲公司"],
    findings: [],
    event_threads: [{
      id: "thread-legacy",
      title: "旧事件脉络",
      summary: "旧摘要",
      narrative: "旧叙事",
      confidence: "medium",
      time_span: undefined as unknown as { earliest: string; latest: string },
      source_finding_ids: undefined as unknown as string[],
      thread_events: [
        { ku_id: "ku-b", entity: "乙公司", event_type: "announcement", timestamp: "2026-02-01", description: "乙公司公告" },
        { ku_id: "ku-a", entity: "甲公司", event_type: "announcement", timestamp: "2026-01-01", description: "甲公司公告" },
      ],
      relationships: [
        { from_idx: 1, to_idx: 0, type: "temporal", reasoning: "甲公司公告在先" },
        { from_idx: 0, to_idx: 8, type: "causal", reasoning: "无效边" },
        { from_idx: -1, to_idx: 0, type: "causal", reasoning: "无效边" },
      ],
    }],
    stats: { steps: 3, entities_visited: 2, findings_count: 0, events_buffered: 2, completion_reason: "sufficient" },
  };
}

test("真实历史样例生成事件路径并保留强制终止局限", () => {
  const paths = buildResearchPaths(sample);
  assert.equal(paths.length, sample.event_threads.length);
  assert.equal(paths[0].nodes.length, 4);
  assert.equal(paths[0].edges.length, 3);
  assert.equal(paths[0].edges[0].from_idx, 0);
  assert.equal(paths[0].edges[0].to_idx, 1);
  const status = getInvestigationStatus(sample);
  assert.equal(status.tone, "limited");
  assert.ok(status.limitations.some((item) => item.includes("强制终止")));
  // 受限状态下不得同时宣称"调查已收敛"
  assert.doesNotMatch(status.description, /收敛/);
  assert.equal(status.title, "结果可用，但调查存在局限");
});

test("旧摘要过滤无效边、补时间范围且不创造业务关系", () => {
  const paths = buildResearchPaths(legacySummary());
  assert.equal(paths[0].edges.length, 1);
  assert.equal(paths[0].edges[0].from_idx, 1);
  assert.equal(paths[0].edges[0].to_idx, 0);
  assert.deepEqual(paths[0].source_finding_ids, []);
  assert.equal(paths[0].time_span.earliest, "2026-01-01");
  assert.equal(paths[0].time_span.latest, "2026-02-01");
});

test("证据索引优先归档记录，缺失证据保持缺失", () => {
  const summary = legacySummary();
  summary.evidence_records = [{ ku_id: "ku-a", entity: "甲公司归档", event_type: "filing", timestamp: "2026-01-01", description: "归档正文", source_step: 2, event_data_type: "structural_fact" }];
  const index = buildEvidenceIndex(summary);
  assert.equal(index.get("ku-a")?.entity, "甲公司归档");
  assert.equal(index.get("ku-a")?.source_step, 2);
  assert.equal(index.get("ku-b")?.description, "乙公司公告");
  assert.equal(index.get("ku-b")?.event_data_type, undefined);
  assert.equal(index.has("ku-missing"), false);
});

test("截断与旧版可靠性缺失都有明确局限", () => {
  const summary = legacySummary();
  summary.stats.findings_count = 20;
  summary.findings = Array.from({ length: 15 }, (_, i) => ({
    id: `f-${i}`, category: "chain" as const, statement: `发现 ${i}`, confidence: "medium" as const,
    evidence: ["ku-a"], entities_involved: ["甲公司"], relation_to_goal: "直接", discovered_at_step: 1,
  }));
  const status = getInvestigationStatus(summary);
  assert.ok(status.limitations.some((item) => item.includes("5 条未纳入摘要")));
  assert.ok(status.limitations.some((item) => item.includes("旧会话未保存调查可靠性备注")));
  assert.ok(status.limitations.some((item) => item.includes("旧版摘要")));
});

test("取消状态不会被备注关键词降级为存在局限", () => {
  const summary = legacySummary();
  summary.stats.completion_reason = "cancelled";
  summary.reliability_note = "用户取消探索";
  const status = getInvestigationStatus(summary);
  assert.equal(status.tone, "cancelled");
  assert.equal(status.title, "调查已取消");
  assert.doesNotMatch(status.description, /存在局限/);
});

test("剔除 null 事件后重排节点与边下标，边保留原始 index", () => {
  const summary = legacySummary();
  const thread = summary.event_threads[0];
  thread.thread_events = [
    thread.thread_events[0],
    null as unknown as (typeof thread.thread_events)[number],
    thread.thread_events[1],
  ];
  thread.relationships = [{ from_idx: 0, to_idx: 2, type: "temporal", reasoning: "旧下标 0→2" }];
  const path = buildResearchPaths(summary)[0];
  assert.equal(path.nodes.length, 2);
  assert.equal(path.nodes[1].event.ku_id, "ku-a");
  assert.equal(path.edges.length, 1);
  assert.equal(path.edges[0].from_idx, 0);
  assert.equal(path.edges[0].to_idx, 1);
  // index 是原始 relationship 下标，过滤后可能不连续，消费方必须按 index 查找
  assert.equal(path.edges[0].index, 0);
  assert.ok(path.edges.find((item) => item.index === 0));
});

test("按 index 查找边与节点：下标不连续时不错位、不越界", () => {
  // 回归背景：证据面板曾按数组位置取边，边下标不连续时选中后整块空白
  const summary = legacySummary();
  summary.event_threads[0].relationships = [
    { from_idx: 0, to_idx: 99, type: "temporal", reasoning: "越界，会被过滤" },
    { from_idx: 1, to_idx: 0, type: "temporal", reasoning: "保留，原始 index 为 1" },
  ];
  const path = buildResearchPaths(summary)[0];
  assert.equal(path.edges.length, 1);
  assert.equal(path.edges[0].index, 1);
  // 数组位置 0 上放的是 index 1 的边，按位置取会错位
  assert.equal(findPathEdge(path, 1)?.reasoning, "保留，原始 index 为 1");
  assert.equal(findPathEdge(path, 0), undefined);
  assert.equal(findPathEdge(path, 1), path.edges[0]);
  assert.equal(findPathEdge(undefined, 0), undefined);
  assert.equal(findPathNode(path, 0)?.event.ku_id, "ku-b");
  assert.equal(findPathNode(path, 1)?.event.ku_id, "ku-a");
  assert.equal(findPathNode(path, 999), undefined);
  assert.equal(findPathNode(undefined, 0), undefined);
});

test("完整状态下说明不与标题重复", () => {
  // 回归背景：complete 的说明曾直接复用结束原因标签，标题与说明都是“调查已收敛”
  const summary = legacySummary();
  summary.reliability_note = "";
  summary.evidence_records = [];
  summary.stats.completion_reason = "sufficient";
  const status = getInvestigationStatus(summary);
  assert.equal(status.tone, "complete");
  assert.equal(status.title, "调查已收敛");
  assert.notEqual(status.description, status.title);
  assert.match(status.description, /正常结束/);
});
test("畸形摘要不抛错：非字符串可靠性备注、null 事件", () => {
  const summary = legacySummary();
  (summary as unknown as Record<string, unknown>).reliability_note = 123;
  const status = getInvestigationStatus(summary);
  assert.ok(status.title.length > 0);

  const broken = legacySummary();
  broken.event_threads[0].thread_events = [
    null as unknown as (typeof broken.event_threads[0]["thread_events"])[number],
  ];
  const path = buildResearchPaths(broken)[0];
  assert.equal(path.nodes.length, 0);
  assert.equal(path.edges.length, 0);
});

test("time_span 回退按真实时间排序季度与月份", () => {
  const summary = legacySummary();
  const thread = summary.event_threads[0];
  thread.thread_events = [
    { ku_id: "ku-q", entity: "A", event_type: "e", timestamp: "2026-Q2", description: "季度" },
    { ku_id: "ku-m", entity: "B", event_type: "e", timestamp: "2026-01", description: "月份" },
  ];
  thread.relationships = [];
  const path = buildResearchPaths(summary)[0];
  assert.equal(path.time_span.earliest, "2026-01");
  assert.equal(path.time_span.latest, "2026-Q2");
});

test("关系追问包含两端 KU、关系理由及事实与预测核验要求", () => {
  const path = buildResearchPaths(sample)[0] as ResearchPath;
  const edge = path.edges[0];
  assert.ok(edge);
  const prompt = createRelationFollowUpPrompt(sample, path, edge);
  assert.match(prompt, /ku_9a9707b9fb9476c2/);
  assert.match(prompt, /ku_557d3f3fb89691c1/);
  assert.match(prompt, /时序关系/);
  assert.match(prompt, /因果推断与预测/);
  assert.match(prompt, /不要把选中关系视为已确认事实/);
  assert.doesNotMatch(prompt, /https?:\/\//);
});

test("每条发现推荐追问都保留发现与全部证据 KU，不覆盖成裸问题", () => {
  const summary = legacySummary();
  const finding: ExplorationSummary["findings"][number] = {
    id: "finding-context",
    category: "chain",
    statement: "甲公司对乙公司的供应关系可能受到影响",
    confidence: "medium",
    evidence: ["ku-a", "ku-b"],
    entities_involved: ["甲公司", "乙公司"],
    relation_to_goal: "回答本次供应链风险问题",
    discovered_at_step: 2,
  };
  const context = createFindingFollowUpPrompt(summary, finding);
  for (const suggestion of suggestFindingQuestions()) {
    const question = composeSuggestedFollowUp(context, suggestion);
    assert.ok(question.endsWith(suggestion), "推荐问题本身仍在末尾");
    assert.ok(question.includes(finding.statement), "保留当前选中的发现");
    assert.ok(question.includes("ku-a") && question.includes("ku-b"), "保留发现的全部 KU ID");
  }
  for (const suggestion of suggestOverviewQuestions()) {
    assert.equal(composeSuggestedFollowUp("", suggestion), suggestion, "没有发现或关系上下文时保持原问题");
  }
});

test("每条关系推荐追问都保留关系路径、关系理由与两端 KU", () => {
  const path = buildResearchPaths(sample)[0] as ResearchPath;
  const edge = path.edges[0];
  assert.ok(edge);
  const context = createRelationFollowUpPrompt(sample, path, edge);
  for (const suggestion of suggestRelationQuestions(path, edge)) {
    const question = composeSuggestedFollowUp(context, suggestion);
    assert.equal(question, `${context}\n\n${suggestion}`);
    assert.ok(question.includes(path.nodes.find((node) => node.index === edge.from_idx)!.event.ku_id));
    assert.ok(question.includes(path.nodes.find((node) => node.index === edge.to_idx)!.event.ku_id));
    assert.ok(question.includes(edge.reasoning), "保留模型关系理由");
    assert.ok(!question.endsWith(context), "推荐问题没有被上下文覆盖");
  }
  assert.equal(composeSuggestedFollowUp(context, context), context, "点击带上下文按钮时不重复拼接");
});

test("路径默认选中第一条有效边的真实 index，而不是过滤后仍写死 0", () => {
  const summary = legacySummary();
  summary.event_threads[0].relationships = [
    { from_idx: 0, to_idx: 99, type: "temporal", reasoning: "首条无效，会被过滤" },
    { from_idx: 1, to_idx: 0, type: "temporal", reasoning: "有效边保留原始 index 1" },
  ];
  const path = buildResearchPaths(summary)[0];
  assert.equal(path.edges.length, 1);
  assert.equal(path.edges[0].index, 1);
  const edgeSelection = defaultPathSelection(0, path);
  assert.deepEqual(edgeSelection, { type: "edge", pathIndex: 0, edgeIndex: 1 });
  assert.equal(edgeSelection?.type === "edge" ? edgeSelection.edgeIndex : -1, 1);
  assert.equal(findPathEdge(path, edgeSelection?.type === "edge" ? edgeSelection.edgeIndex : -1)?.reasoning, "有效边保留原始 index 1");

  const nodeOnly = { ...path, edges: [] };
  assert.deepEqual(defaultPathSelection(2, nodeOnly), { type: "node", pathIndex: 2, nodeIndex: nodeOnly.nodes[0].index });
  assert.equal(defaultPathSelection(0, undefined), null);
});

test("证据面板只暴露一个追问动作，无回填回调时复制按钮不重复", () => {
  const source = readFileSync(new URL("../../web/src/research/ResearchEvidencePanel.tsx", import.meta.url), "utf8");
  assert.match(source, /setQuestion\(composeSuggestedFollowUp\(prompt, value\)\)/);
  assert.match(source, /suggested\.map\(\(item\) =>[\s\S]*?onClick=\{\(\) => applySuggested\(item\)\}/);
  const actionClassAt = source.lastIndexOf('className="research-button"');
  const actions = source.slice(source.lastIndexOf("<button", actionClassAt));
  assert.equal((actions.match(/<button\b/g) ?? []).length, 1, "主追问区只能渲染一个动作按钮");
  assert.doesNotMatch(source, /复制问题/);
  assert.match(source, /onFollowUp \? "回填到原会话" : copied \? "已复制" : "复制追问内容"/);
});
