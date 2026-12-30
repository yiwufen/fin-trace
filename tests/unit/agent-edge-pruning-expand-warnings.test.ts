// fin-trace#69 Agent 工具链 edge_role/edge_scope 剪枝、expand 映射修复与上游 warnings 透传单测
// 运行: npx tsx tests/unit/agent-edge-pruning-expand-warnings.test.ts

import { strict as assert } from "node:assert";
import { mapToMcpCall, validateToolArgs, type EdgeRole, type EdgeScope } from "../../src/agent/tools.js";
import { extractWarningsPayload } from "../../src/agent/mcp-client.js";
import { formatExpandResult, formatToolResultsForLLM } from "../../src/agent/context.js";
import { extractAndAddEntities, extractClusterIds, initState } from "../../src/agent/loop.js";
import { generateReliabilityNote } from "../../src/agent/error-handler.js";
import { deserializeState, serializeState, type ToolResult } from "../../src/agent/state.js";

const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// 1. edge_role / edge_scope 透传、校验与向后兼容
await test("lookup/trace/timeline/scan 透传 edge_role/edge_scope，空数组归一化，不传向后兼容", () => {
  const lookupCall = mapToMcpCall("lookup", {
    entities: ["宁德时代"],
    edge_role: ["subject"],
    edge_scope: ["corporate"],
  });
  assert.equal(lookupCall.method, "search_knowledge");
  assert.deepEqual(lookupCall.params.edge_role, ["subject"]);
  assert.deepEqual(lookupCall.params.edge_scope, ["corporate"]);

  const traceCall = mapToMcpCall("trace", {
    entity_a: "宁德时代",
    entity_b: "特斯拉",
    edge_role: ["subject", "subject"],
    edge_scope: ["corporate"],
  });
  assert.equal(traceCall.method, "search_knowledge");
  assert.equal(traceCall.params.hops, 2);
  assert.deepEqual(traceCall.params.edge_role, ["subject"]);
  assert.deepEqual(traceCall.params.edge_scope, ["corporate"]);

  const timelineCall = mapToMcpCall("timeline", {
    entity: "宁德时代",
    edge_role: [],
    edge_scope: [],
  });
  assert.equal(timelineCall.method, "search_knowledge");
  assert.equal("edge_role" in timelineCall.params, false, "空数组应归一化为不发送");
  assert.equal("edge_scope" in timelineCall.params, false);

  const scanCall = mapToMcpCall("scan", {
    entities: ["宁德时代", "比亚迪"],
    edge_scope: ["environment"],
  });
  assert.equal(scanCall.method, "search_knowledge");
  assert.deepEqual(scanCall.params.edge_scope, ["environment"]);
});

await test("validateToolArgs 拒绝非法 edge_role / edge_scope 值", () => {
  assert.equal(validateToolArgs("lookup", { entities: ["宁德时代"], edge_role: ["subject"], edge_scope: ["corporate"] }), null);
  assert.ok(validateToolArgs("lookup", { entities: ["宁德时代"], edge_role: ["invalid" as EdgeRole] }));
  assert.ok(validateToolArgs("trace", { entity_a: "A", entity_b: "B", edge_scope: ["macro" as EdgeScope] }));
  assert.ok(validateToolArgs("timeline", { entity: "A", edge_role: "subject" as unknown as EdgeRole[] }));
});

// 2. expand 真实上游载荷格式化与实体提取（绝不把 EventCluster 当实体入队）
await test("expand 真实上游 {nodes, edges, paths} 格式化输出非空且正确提取 Entity 与 paths 邻居进 frontier", () => {
  const state = initState({ goal: "调查宁德时代", seed_entities: ["宁德时代"], max_tokens: 32_000 });
  state.visited.set("宁德时代", {
    entity_id: "ent_1",
    name: "宁德时代",
    aliases: [],
    type: "company",
    related_events_count: 1,
    event_types: ["strategic_cooperation"],
    clusters_count: 1,
    discovered_at_step: 0,
  });

  const expandResult: ToolResult = {
    tool_name: "expand",
    args: { cluster_ids: ["cluster_1"] },
    success: true,
    total_count: 1,
    data: {
      enabled: true,
      used: true,
      summary: { start_entities: ["宁德时代"], event_cluster_count: 1, expanded_entity_count: 2, expanded: true },
      nodes: [
        { id: "ent_1", type: "Entity", name: "宁德时代", entity_type: "Company", is_start: true },
        { id: "cluster_1", type: "EventCluster", name: "战略合作协议", cluster_type: "strategic_cooperation", member_ku_ids: ["ku_1", "ku_2"] },
        { id: "ent_2", type: "Entity", name: "福特汽车", entity_type: "Company", is_start: false },
      ],
      edges: [
        { source: "ent_1", target: "cluster_1", type: "INVOLVED_IN", direction: "entity_to_cluster" },
        { source: "ent_2", target: "cluster_1", type: "INVOLVED_IN", direction: "entity_to_cluster" },
      ],
      paths: [
        {
          path_type: "Entity->EventCluster->Entity",
          start_entity_id: "ent_1",
          start_entity_name: "宁德时代",
          cluster_id: "cluster_1",
          cluster_title: "战略合作协议",
          neighbor_entity_id: "ent_2",
          neighbor_entity_name: "福特汽车",
          member_ku_ids: ["ku_1"],
        },
      ],
    },
  };

  const formatted = formatExpandResult(expandResult, state);
  assert.ok(formatted.includes("cluster_1"), "应输出聚类 ID");
  assert.ok(formatted.includes("战略合作协议"), "应输出聚类名称");
  assert.ok(formatted.includes("福特汽车"), "应输出关联实体");
  assert.ok(formatted.includes("宁德时代 → [战略合作协议] → 福特汽车"), "应输出关键路径");

  extractClusterIds(expandResult, state.known_clusters);
  assert.ok(state.known_clusters.has("cluster_1"));

  extractAndAddEntities([expandResult], state);
  const frontierNames = state.frontier.map((f) => f.name);
  assert.ok(frontierNames.includes("福特汽车"), "福特汽车应进入 frontier");
  assert.ok(!frontierNames.includes("战略合作协议"), "EventCluster 节点绝不能当实体塞入 frontier");
  const ford = state.frontier.find((f) => f.name === "福特汽车");
  assert.equal(ford?.entity_id, "ent_2");
  assert.ok(ford?.source_reason.includes("战略合作协议"));

  // P2-1: graph_data.nodes 兼容 type="Company"/"Person" 旧格式节点，同时排除 Cluster/Event
  const legacyGraphResult: ToolResult = {
    tool_name: "lookup",
    args: { entities: ["宁德时代"] },
    success: true,
    total_count: 1,
    data: {
      graph_data: {
        nodes: [
          { id: "ent_legacy_1", type: "Company", name: "松下电器" },
          { id: "cluster_legacy_1", type: "Cluster", name: "旧聚类节点" },
          { id: "event_legacy_1", type: "Event", name: "旧事件节点" },
        ],
      },
    },
  };
  extractAndAddEntities([legacyGraphResult], state);
  const updatedNames = state.frontier.map((f) => f.name);
  assert.ok(updatedNames.includes("松下电器"), "graph_data.nodes 中 type=Company 的旧格式节点应进入 frontier");
  assert.ok(!updatedNames.includes("旧聚类节点"), "Cluster 节点不应进入 frontier");
  assert.ok(!updatedNames.includes("旧事件节点"), "Event 节点不应进入 frontier");
});

// 3. 上游 warnings 提取、LLM 注入、reliability_note 汇总与状态序列化向后兼容
await test("extractWarningsPayload、LLM 注入、reliability_note 与序列化兼容", () => {
  const extracted = extractWarningsPayload({
    warnings: [
      { code: "ENTITY_NOT_FOUND", message: "未找到实体 X" },
      "纯字符串告警",
    ],
    errors: ["Neo4j rerank timeout"],
  });
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].code, "ENTITY_NOT_FOUND");
  assert.equal(extracted[2].code, "UPSTREAM_ERROR");

  const state = initState({ goal: "测试告警", seed_entities: ["实体X"], max_tokens: 32_000 });
  const toolRes: ToolResult = {
    tool_name: "lookup",
    args: { entities: ["实体X"] },
    success: true,
    warnings: extracted,
    data: { entities: [], knowledge_units: [], event_clusters: [] },
    total_count: 1,
  };
  const llmText = formatToolResultsForLLM([toolRes], state);
  assert.ok(llmText.includes("⚠ 上游告警 [ENTITY_NOT_FOUND]: 未找到实体 X"));
  assert.ok(llmText.includes("⚠ 上游告警 [UPSTREAM_ERROR]: Neo4j rerank timeout"));

  state.upstream_warnings = [
    { code: "NO_RESULTS", message: "空结果" },
    { code: "ENTITY_NOT_FOUND", message: "未找到实体 X" },
  ];
  const note = generateReliabilityNote(state);
  assert.ok(note?.includes("ENTITY_NOT_FOUND"));
  assert.ok(!note?.includes("NO_RESULTS"), "NO_RESULTS 不应污染 reliability_note");

  // 序列化与旧快照反序列化兼容
  const serialized = serializeState(state);
  const restored = deserializeState(serialized);
  assert.equal(restored.upstream_warnings?.length, 2);

  const legacySerialized = { ...serialized };
  delete legacySerialized.upstream_warnings;
  const restoredLegacy = deserializeState(legacySerialized);
  assert.deepEqual(restoredLegacy.upstream_warnings, []);
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
