// 阶段 0：跨项目 KG 契约锁定单测
// 校验 fin-trace 代码与上游 news/contracts/v1/kg-contract.json（同步副本 contracts/kg-contract.json）严格一致
// 运行: npx tsx tests/unit/kg-contract.test.ts

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EDGE_ROLES, EDGE_SCOPES, EVENT_TYPES, mapToMcpCall } from "../../src/agent/tools.js";
import { extractErrorPayload } from "../../src/agent/mcp-client.js";

interface KgContract {
  schema_version: string;
  event_types: string[];
  intents: string[];
  edge_roles: string[];
  edge_scopes: string[];
  direct_edge_types: string[];
  mcp_tools: {
    knowledge: string[];
    marketdata: string[];
  };
  limits: {
    hops_min: number;
    hops_max: number;
    top_k_min: number;
    top_k_max: number;
    time_range_format: string;
  };
  sync_api?: {
    base_path: string;
    cursor_format: string;
    endpoints: string[];
    page_limit_max: number;
    feed_entity_ids_max: number;
    relations_limit_max: number;
  };
  error_payload: {
    transport_is_error: boolean;
    field: string;
  };
}

const root = resolve(import.meta.dirname, "../..");
const contract: KgContract = JSON.parse(
  readFileSync(resolve(root, "contracts/kg-contract.json"), "utf-8"),
);
const exampleConfig = JSON.parse(
  readFileSync(resolve(root, "config.example.json"), "utf-8"),
) as { intelligence: { sync: { feed_event_types: string[]; top_k: number } } };

const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

await test("EVENT_TYPES 与契约 event_types 32 类闭集完全一致", () => {
  const localSet = new Set<string>(EVENT_TYPES);
  const contractSet = new Set<string>(contract.event_types);
  assert.equal(EVENT_TYPES.length, contract.event_types.length);
  assert.equal(localSet.size, 32);
  assert.deepEqual([...localSet].sort(), [...contractSet].sort());
});

await test("config.example.json 的 feed_event_types 属于契约 event_types（允许本地兜底 unknown）", () => {
  const contractSet = new Set<string>(contract.event_types);
  const feedTypes = exampleConfig.intelligence.sync.feed_event_types;
  assert.ok(feedTypes.length > 0);
  for (const t of feedTypes) {
    if (t === "unknown") continue;
    assert.ok(contractSet.has(t), `未知 feed_event_type: ${t}`);
  }
  const topK = exampleConfig.intelligence.sync.top_k;
  assert.ok(topK >= contract.limits.top_k_min && topK <= contract.limits.top_k_max);
});

await test("mapToMcpCall 仅输出契约声明的 MCP 方法与 intent", () => {
  const allowedMethods = new Set(contract.mcp_tools.knowledge);
  const allowedIntents = new Set(contract.intents);

  const calls = [
    mapToMcpCall("lookup", { entities: ["宁德时代"] }),
    mapToMcpCall("lookup", { entities: ["宁德时代", "比亚迪"], intent: "COMPARATIVE_ANALYSIS" }),
    mapToMcpCall("trace", { entity_a: "宁德时代", entity_b: "比亚迪" }),
    mapToMcpCall("timeline", { entity: "宁德时代" }),
    mapToMcpCall("expand", { cluster_ids: ["c1"] }),
    mapToMcpCall("scan", { entities: ["宁德时代"] }),
    mapToMcpCall("scan", { entities: ["固态电池"], intent: "TOPIC_RESEARCH" }),
  ];

  for (const c of calls) {
    assert.ok(allowedMethods.has(c.method), `未声明的 MCP 方法: ${c.method}`);
    if (c.method === "search_knowledge") {
      assert.ok(allowedIntents.has(c.params.intent), `未声明的 intent: ${c.params.intent}`);
    }
  }
});

await test("extractErrorPayload 匹配契约 error_payload 字段", () => {
  const field = contract.error_payload.field;
  assert.equal(extractErrorPayload({ [field]: "bad param" }), "bad param");
  assert.equal(extractErrorPayload({ ok: true }), null);
});

await test("EDGE_ROLES / EDGE_SCOPES / sync_api 与契约一致", () => {
  assert.deepEqual([...EDGE_ROLES].sort(), [...contract.edge_roles].sort());
  assert.deepEqual([...EDGE_SCOPES].sort(), [...contract.edge_scopes].sort());
  assert.ok(contract.sync_api);
  assert.equal(contract.sync_api.base_path, "/api/sync/v1");
  assert.equal(contract.sync_api.feed_entity_ids_max, 100);
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
