// 阶段 0：跨项目 KG 契约锁定单测
// 校验 fin-trace 代码与上游 news/contracts/v1/kg-contract.json（同步镜像 contracts/kg-contract.json）严格一致
// #72：镜像对齐 1.3.0（六端点、嵌套 limits、角色闭集、反馈标签 / 状态 / 业务错误码），
// 并同时校验 TypeScript 使用的常量与请求实现，避免只断言 JSON 自身。离线运行，不依赖本机另一个仓库
// 运行: npx tsx tests/unit/kg-contract.test.ts

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EDGE_ROLES, EDGE_SCOPES, EVENT_TYPES, mapToMcpCall } from "../../src/agent/tools.js";
import { extractErrorPayload } from "../../src/agent/mcp-client.js";
import { DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";
import { CORE_ENTITY_ROLES, ENTITY_ROLES, EXTRACTION_ENTITY_ROLES, isEntityRole } from "../../src/intelligence/kg/entity-role.js";
import {
  IntelligenceSyncClient, SYNC_ENTITY_SEARCH_LIMITS, SYNC_ENTITY_SEARCH_MATCH_REASONS, SYNC_ENTITY_SEARCH_TYPES,
  SYNC_FEEDBACK_LABELS, SYNC_FEEDBACK_LIMITS,
} from "../../src/intelligence/kg/sync-client.js";

interface KgContract {
  schema_version: string;
  event_types: string[];
  intents: string[];
  edge_roles: string[];
  edge_scopes: string[];
  direct_edge_types: string[];
  entity_roles: string[];
  core_entity_roles: string[];
  extraction_entity_roles: string[];
  mcp_tools: { knowledge: string[]; marketdata: string[] };
  limits: { hops_min: number; hops_max: number; top_k_min: number; top_k_max: number; time_range_format: string };
  sync_api: {
    base_path: string;
    endpoints: Record<string, string>;
    cursor_format: string;
    cursor_sort_order: string[];
    relation_directions: string[];
    feedback_labels: string[];
    feedback_statuses: string[];
    limits: Record<string, number>;
    error_codes: string[];
  };
  error_payload: { transport_is_error: boolean; field: string };
}

const root = resolve(import.meta.dirname, "../..");
const contract: KgContract = JSON.parse(readFileSync(resolve(root, "contracts/kg-contract.json"), "utf-8"));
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

/** news src/sync_api/schemas.py:25–34 的 EntityMatchReason 八值闭集（上游镜像未声明该字段，固定对照样例） */
const UPSTREAM_ENTITY_MATCH_REASONS = [
  "secid_exact", "identifier_exact", "short_name_exact", "canonical_exact",
  "cross_lingual_exact", "alias_exact", "prefix_match", "contains_match",
];
/** news src/schemas/enums.py EntityRole 七值闭集与派生子集 */
const UPSTREAM_ENTITY_ROLES = ["actor", "target", "counterparty", "regulator", "insider", "mentioned_only", "unknown"];
const UPSTREAM_CORE_ROLES = ["actor", "target", "counterparty", "regulator", "insider"];
const UPSTREAM_EXTRACTION_ROLES = [...UPSTREAM_CORE_ROLES, "mentioned_only"];
/** news src/sync_api/constants.py 中与反馈相关的业务错误码 */
const UPSTREAM_FEEDBACK_BUSINESS_CODES = ["INVALID_FEEDBACK_LABEL", "INVALID_ENTITY_ROLE", "INVALID_FEEDBACK", "KU_NOT_FOUND", "ENTITY_NOT_FOUND"];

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

await test("EDGE_ROLES / EDGE_SCOPES 与契约一致", () => {
  assert.deepEqual([...EDGE_ROLES].sort(), [...contract.edge_roles].sort());
  assert.deepEqual([...EDGE_SCOPES].sort(), [...contract.edge_scopes].sort());
});

await test("镜像 schema_version 为 1.3.0，sync_api.endpoints 为六项「名称 → 方法及完整路径」", () => {
  assert.equal(contract.schema_version, "1.3.0");
  assert.equal(contract.sync_api.base_path, "/api/sync/v1");
  assert.deepEqual(contract.sync_api.endpoints, {
    entity_search: "GET /api/sync/v1/entities/search",
    entity_events: "GET /api/sync/v1/entities/{entity_id}/events",
    events_feed: "GET /api/sync/v1/events/feed",
    entity_relations: "GET /api/sync/v1/entities/{entity_id}/relations",
    feedback_submit: "POST /api/sync/v1/feedback",
    feedback_list: "GET /api/sync/v1/feedback",
  });
  assert.equal(Object.keys(contract.sync_api.endpoints).length, 6);
  for (const [name, spec] of Object.entries(contract.sync_api.endpoints)) {
    const [method, path] = spec.split(" ");
    assert.ok(["GET", "POST"].includes(method), `${name} 方法无效`);
    assert.ok(path.startsWith(contract.sync_api.base_path), `${name} 路径须以 base_path 开头`);
  }
  // fin-trace 调用其中五个；feedback_list 仅保留在镜像供契约追溯
  assert.ok("feedback_list" in contract.sync_api.endpoints);
});

await test("sync_api.limits 为嵌套对象：游标 / 分页 / 搜索 / 反馈上限与代码默认值一致", () => {
  const limits = contract.sync_api.limits;
  assert.equal(typeof limits, "object");
  assert.equal(contract.sync_api.cursor_format, "base64url_json_v1");
  assert.deepEqual(contract.sync_api.cursor_sort_order, ["ingested_at:asc", "ku_id:asc"]);
  assert.deepEqual(contract.sync_api.relation_directions, ["both", "outgoing", "incoming"]);
  assert.equal(limits.events_limit_max, 200);
  assert.equal(limits.feed_max_entity_ids, 100);
  assert.equal(limits.relations_limit_max, 500);
  assert.equal(limits.entity_search_limit_min, 1);
  assert.equal(limits.entity_search_limit_max, 50);
  assert.equal(limits.entity_search_offset_max, 500);
  assert.equal(limits.entity_search_query_max_len, 100);
  assert.equal(limits.feedback_external_id_max_len, 128);
  assert.equal(limits.feedback_comment_max_len, 500);
  assert.equal(limits.feedback_context_max_bytes, 2048);
  // 旧版顶层字段已移除，不得再被读取
  assert.ok(!("page_limit_max" in contract.sync_api));
  assert.ok(!("feed_entity_ids_max" in contract.sync_api));
  // 代码默认分页配置不超过契约上限
  const sync = DEFAULT_INTELLIGENCE_CONFIG.sync;
  assert.ok(sync.sync_api_page_limit <= limits.events_limit_max);
  assert.ok(sync.sync_api_relations_limit <= limits.relations_limit_max);
});

await test("entity_roles / core_entity_roles / extraction_entity_roles 与 entity-role.ts 常量一致", () => {
  assert.deepEqual(contract.entity_roles, UPSTREAM_ENTITY_ROLES);
  assert.deepEqual(contract.core_entity_roles, UPSTREAM_CORE_ROLES);
  assert.deepEqual(contract.extraction_entity_roles, UPSTREAM_EXTRACTION_ROLES);
  assert.deepEqual([...ENTITY_ROLES], contract.entity_roles);
  assert.deepEqual([...CORE_ENTITY_ROLES], contract.core_entity_roles);
  assert.deepEqual([...EXTRACTION_ENTITY_ROLES], contract.extraction_entity_roles);
  for (const role of contract.entity_roles) assert.ok(isEntityRole(role), `闭集成员应通过 isEntityRole: ${role}`);
  assert.ok(!isEntityRole("subject"), "旧别名不是闭集成员");
});

await test("搜索 match_reason 八值与 news schemas.py:25–34 一致；代码常量与搜索 / 反馈上限匹配契约", () => {
  assert.deepEqual([...SYNC_ENTITY_SEARCH_MATCH_REASONS], UPSTREAM_ENTITY_MATCH_REASONS);
  assert.deepEqual([...SYNC_ENTITY_SEARCH_TYPES], ["Company", "Organization", "Person", "Product", "Asset"]);
  assert.deepEqual([...SYNC_FEEDBACK_LABELS], contract.sync_api.feedback_labels);
  assert.deepEqual(contract.sync_api.feedback_statuses, ["pending", "reviewed", "exported", "rejected"]);
  assert.equal(SYNC_ENTITY_SEARCH_LIMITS.limitMax, contract.sync_api.limits.entity_search_limit_max);
  assert.equal(SYNC_ENTITY_SEARCH_LIMITS.queryMaxLen, contract.sync_api.limits.entity_search_query_max_len);
  assert.equal(SYNC_ENTITY_SEARCH_LIMITS.offsetMax, contract.sync_api.limits.entity_search_offset_max);
  assert.equal(SYNC_FEEDBACK_LIMITS.externalIdMaxLen, contract.sync_api.limits.feedback_external_id_max_len);
  assert.ok(SYNC_ENTITY_SEARCH_LIMITS.timeoutMs <= 800);
  assert.ok(SYNC_FEEDBACK_LIMITS.timeoutMs <= 4_000);
});

await test("错误码目录包含 Sprint 3 原有项与反馈业务错误码", () => {
  const codes = new Set(contract.sync_api.error_codes);
  for (const legacy of ["INVALID_CURSOR", "INVALID_TIME_RANGE", "INVALID_EVENT_TYPE", "INVALID_RELATION_TYPE", "TOO_MANY_ENTITIES", "ENTITY_NOT_FOUND", "UNAUTHORIZED", "RATE_LIMITED", "LANE_OVERLOADED", "GRAPH_UNAVAILABLE"]) {
    assert.ok(codes.has(legacy), `缺少 Sprint 3 错误码 ${legacy}`);
  }
  for (const code of UPSTREAM_FEEDBACK_BUSINESS_CODES) {
    assert.ok(codes.has(code), `缺少反馈业务错误码 ${code}`);
  }
  for (const code of ["INVALID_QUERY", "INVALID_ENTITY_TYPE"]) assert.ok(codes.has(code), `缺少搜索错误码 ${code}`);
});

// ─── TypeScript 请求实现：实际发出的方法 / 路径 / 参数须落在契约内 ───

function makeJsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

await test("IntelligenceSyncClient 的 Sync 请求路径全部落在契约六端点内，搜索与反馈为单次请求", async () => {
  const seen: Array<{ method: string; path: string; search: string; init: RequestInit | undefined }> = [];
  const client = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "https://kg.test.local/api/sync/v1",
    apiKey: "k",
    now: () => 1_000,
    sleep: async () => {},
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      seen.push({ method: init?.method ?? "GET", path: url.pathname, search: url.search, init });
      if (url.pathname.endsWith("/entities/search")) {
        return makeJsonResponse(200, { query: "q", items: [], count: 0, total: 0, limit: 8, offset: 0, has_more: false, corpus_version: 1 });
      }
      if (url.pathname.endsWith("/feedback")) {
        return makeJsonResponse(201, { feedback_id: "fb_1", ku_id: "ku_1", label: "useful", status: "pending", deduplicated: false, created_at: "2026-01-01T00:00:00Z" });
      }
      return makeJsonResponse(200, { items: [], count: 0, has_more: false, next_cursor: null, sync_cursor: null });
    },
  });
  const contractPaths = new Set(Object.values(contract.sync_api.endpoints).map((spec) => spec.split(" ")[1]));
  const contractMethods = new Map(Object.entries(contract.sync_api.endpoints).map(([name, spec]) => [name, spec.split(" ")[0]] as const));

  await client.getEntityEvents("e1");
  await client.getEventsFeed({ entity_ids: ["e1", "e2"] });
  await client.getEntityRelations("e1");
  await client.searchEntities({ q: "宁德时代", limit: 8 });
  await client.submitFeedback({ ku_id: "ku_1", label: "useful", external_id: "ft:v1:u:abc", source_context: {} });

  const normalized = (p: string) => p.replace(/\/entities\/[^/]+\/(events|relations)$/, "/entities/{entity_id}/$1");
  assert.deepEqual(seen.map((s) => `${s.method} ${normalized(s.path)}`), [
    "GET /api/sync/v1/entities/{entity_id}/events",
    "GET /api/sync/v1/events/feed",
    "GET /api/sync/v1/entities/{entity_id}/relations",
    "GET /api/sync/v1/entities/search",
    "POST /api/sync/v1/feedback",
  ]);
  for (const s of seen) assert.ok(contractPaths.has(normalized(s.path)), `未在契约内的路径 ${s.path}`);
  assert.equal(contractMethods.get("entity_search"), "GET");
  assert.equal(contractMethods.get("feedback_submit"), "POST");
  // 搜索与反馈不套用旧 GET 重试：各只有一次请求
  assert.equal(seen.filter((s) => s.path.endsWith("/entities/search")).length, 1);
  assert.equal(seen.filter((s) => s.path.endsWith("/feedback")).length, 1);
  // 搜索参数在契约范围内
  const search = seen.find((s) => s.path.endsWith("/entities/search"))!;
  const params = new URLSearchParams(search.search);
  assert.equal(params.get("limit"), "8");
  assert.equal(params.get("offset"), "0");
  assert.equal(params.get("q"), "宁德时代");
  assert.equal(search.init?.redirect, "error");
  assert.equal(seen.find((s) => s.path.endsWith("/feedback"))!.init?.redirect, "error");
  // Bearer 只发往已配置的上游地址
  for (const s of seen) {
    const headers = (s.init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer k");
    assert.ok(s.path.startsWith(contract.sync_api.base_path));
  }
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
