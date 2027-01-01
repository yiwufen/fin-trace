// fin-trace#69 确定性 Sync API 同步客户端与游标断点续传单测
// 运行: npx tsx tests/unit/intelligence-sync-v2.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  ensureEntity, getItemRow, getParticipantSnapshotAt, getSyncCursor, getSyncState, insertWatch, listEventEntities,
  listEventsForEntity, upsertIntelligenceItem, isExplicitNoMappingTriple, isSupportedListedTriple,
} from "../../src/intelligence/db/repositories.js";
import { deriveSyncApiBaseUrl, resolveIntelligenceConfig, DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";
import { getFeed } from "../../src/intelligence/services/feed.js";
import { clearEntitySearchCache, searchEntities, type EntitySearchContext } from "../../src/intelligence/kg/entity-resolver.js";
import {
  IntelligenceSyncClient, SyncClientError, type SyncApiClientLike,
  type SyncEntityEventsResponse, type SyncEventsFeedResponse, type SyncEntityRelationsResponse,
} from "../../src/intelligence/kg/sync-client.js";
import type { KgGatewayLike } from "../../src/intelligence/kg/gateway.js";
import { normalizeSyncEventItem, type NormalizedUnit } from "../../src/intelligence/kg/normalize.js";
import { persistUnits, syncDirectEntity, syncWatchedBatchViaFeed } from "../../src/intelligence/services/event-sync.js";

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

function makeFakeGateway(events: Array<{ ku_id: string; summary: string; mention: string; kgId: string }> = []): {
  gateway: KgGatewayLike;
  calls: number;
} {
  const tracker = {
    calls: 0,
    gateway: {
      async call() {
        tracker.calls += 1;
        return {
          result: {
            tool_name: "timeline" as const,
            args: {},
            success: true,
            data: {
              knowledge_units: events.map((e) => ({
                ku_id: e.ku_id,
                unit_type: "financial_performance",
                summary: e.summary,
                time: { event_time: "2026-12-29T10:00:00Z", event_time_resolution: "exact", time_grain: "day" },
                entities: [{ mention: e.mention, entity_id: e.kgId, entity_type: "Company", role: "subject" }],
              })),
            },
            total_count: events.length,
          },
          durationMs: 1,
        };
      },
      async close() {},
    } satisfies KgGatewayLike,
  };
  return tracker;
}

function makeJsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

// 1. Base URL 自动推导与显式覆盖
await test("deriveSyncApiBaseUrl 支持环境变量、显式配置与 MCP URL 自动推导", () => {
  assert.equal(
    deriveSyncApiBaseUrl("", "https://kg.yiyiyiwufeng.cn/mcp", undefined),
    "https://kg.yiyiyiwufeng.cn/api/sync/v1",
  );
  assert.equal(
    deriveSyncApiBaseUrl("", "http://knowledge-mcp:8000/mcp/", undefined),
    "http://knowledge-mcp:8000/api/sync/v1",
  );
  assert.equal(
    deriveSyncApiBaseUrl("https://custom.sync.host/api/sync/v1/", "https://kg.example.com/mcp", undefined),
    "https://custom.sync.host/api/sync/v1",
  );
  assert.equal(
    deriveSyncApiBaseUrl("https://custom.sync.host/api/sync/v1", "https://kg.example.com/mcp", "https://env.sync.host/api/sync/v1/"),
    "https://env.sync.host/api/sync/v1",
  );
});

// 2. Bearer Token 与 X-Caller-Id 透传
await test("IntelligenceSyncClient 携带 Bearer Token 与 X-Caller-Id 请求头", async () => {
  let capturedHeaders: Record<string, string> = {};
  let capturedUrl = "";
  const client = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "https://kg.test.local/api/sync/v1",
    apiKey: "secret-key-123",
    fetchFn: async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return makeJsonResponse(200, {
        items: [],
        count: 0,
        has_more: false,
        next_cursor: null,
        sync_cursor: "cur_1",
        corpus_version: 42,
      });
    },
  });

  const res = await client.getEntityEvents("ent_catl", { limit: 100 });
  assert.equal(res.sync_cursor, "cur_1");
  assert.ok(capturedUrl.includes("/entities/ent_catl/events?limit=100"));
  assert.equal(capturedHeaders.Authorization, "Bearer secret-key-123");
  assert.equal(capturedHeaders["X-Caller-Id"], "fin-trace-intelligence");
});

// 3. 多页翻页与第 2 页 503 中断后游标断点续传
await test("单实体同步多页翻页与第 2 页 503 中断后断点续传（不丢不重、不切 31 次旧 MCP）", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({ sync: { sync_api_page_limit: 2, sync_api_max_pages: 5 } });
  const entity = ensureEntity(db, { kg_entity_id: "kg_catl", canonical_name: "宁德时代", entity_type: "Company" });
  const fakeGw = makeFakeGateway();
  let attemptCount = 0;

  const client: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents(_id, params) {
      attemptCount += 1;
      if (!params?.cursor) {
        return {
          items: [
            {
              ku_id: "ku_p1_1",
              unit_type: "financial_performance",
              summary: "宁德时代发布一季报",
              ingested_at: "2026-12-28T01:00:00Z",
              time: { event_time: "2026-12-28T00:00:00Z" },
              entities: [{ mention: "宁德时代", entity_id: "kg_catl", entity_type: "Company", role: "subject" }],
            },
          ],
          count: 1,
          has_more: true,
          next_cursor: "cur_page_1",
          sync_cursor: "cur_page_1",
          corpus_version: 10,
        };
      }
      if (params.cursor === "cur_page_1" && attemptCount === 2) {
        throw new SyncClientError("Lane overloaded", { status: 503, code: "LANE_OVERLOADED", retryable: true, retryAfterMs: 2000 });
      }
      return {
        items: [
          {
            ku_id: "ku_p2_1",
            unit_type: "investment",
            summary: "宁德时代扩产锂电池产线",
            ingested_at: "2026-12-29T01:00:00Z",
            time: { event_time: "2026-12-29T00:00:00Z" },
            entities: [{ mention: "宁德时代", entity_id: "kg_catl", entity_type: "Company", role: "subject" }],
          },
        ],
        count: 1,
        has_more: false,
        next_cursor: null,
        sync_cursor: "cur_page_2",
        corpus_version: 10,
      };
    },
    async getEventsFeed() { throw new Error("unused"); },
    async getEntityRelations() { throw new Error("unused"); },
  };

  const now = Date.parse("2026-12-30T10:00:00Z");
  // 第 1 次运行：第 1 页落盘，第 2 页 503 中断
  const first = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: client, now: () => now }, entity);
  assert.equal(first.status, "partial");
  assert.equal(first.newEvents, 1);
  assert.equal(fakeGw.calls, 0, "503 不得降级切回旧 MCP 压垮上游");
  assert.equal(getSyncCursor(db, `entity:${entity.id}`)?.cursor, "cur_page_1");

  // 第 2 次重试：从 cur_page_1 断点续传，拉回第 2 页
  const second = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: client, now: () => now + 60_000 }, entity);
  assert.equal(second.status, "ready");
  assert.equal(second.newEvents, 1);
  assert.equal(getSyncCursor(db, `entity:${entity.id}`)?.cursor, "cur_page_2");
  assert.equal(listEventsForEntity(db, entity.id, 10).length, 2);
  db.close();
});

// 4. INVALID_CURSOR (400) 自动清游标自愈
await test("INVALID_CURSOR (400) 自动清除损坏游标并无游标重试 1 次自愈", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const entity = ensureEntity(db, { kg_entity_id: "kg_byd", canonical_name: "比亚迪", entity_type: "Company" });
  const fakeGw = makeFakeGateway();

  // 预先写入一个过期游标
  db.run(
    "INSERT INTO sync_cursors (scope_key, endpoint, cursor, last_sync_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    `entity:${entity.id}`, "/entities/kg_byd/events", "bad_cursor_xyz", 1000, 1000,
  );

  const seenCursors: Array<string | null | undefined> = [];
  const client: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents(_id, params) {
      seenCursors.push(params?.cursor);
      if (params?.cursor === "bad_cursor_xyz") {
        throw new SyncClientError("Invalid cursor", { status: 400, code: "INVALID_CURSOR", retryable: false });
      }
      return {
        items: [{
          ku_id: "ku_byd_1",
          unit_type: "product_launch",
          summary: "比亚迪发布新款车型",
          time: { event_time: "2026-12-29T08:00:00Z" },
          entities: [{ mention: "比亚迪", entity_id: "kg_byd", entity_type: "Company", role: "subject" }],
        }],
        count: 1,
        has_more: false,
        next_cursor: null,
        sync_cursor: "cur_fresh_1",
        corpus_version: 5,
      };
    },
    async getEventsFeed() { throw new Error("unused"); },
    async getEntityRelations() { throw new Error("unused"); },
  };

  const out = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: client, now: () => Date.parse("2026-12-30T10:00:00Z") }, entity);
  assert.equal(out.status, "ready");
  assert.deepEqual(seenCursors, ["bad_cursor_xyz", undefined]);
  assert.equal(getSyncCursor(db, `entity:${entity.id}`)?.cursor, "cur_fresh_1");
  db.close();
});

// 5. 404 路由缺失触发全局熔断降级，404 ENTITY_NOT_FOUND 仅单实体降级不熔断全局
await test("404 路由缺失触发全局冷却熔断并安全降级回旧 MCP；ENTITY_NOT_FOUND 不熔断全局", async () => {
  let clock = 1_700_000_000_000;
  const clientNotFound = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "https://kg.test.local/api/sync/v1",
    fallbackCooldownMs: 600_000,
    now: () => clock,
    fetchFn: async () => makeJsonResponse(404, { code: "ENTITY_NOT_FOUND", message: "missing" }),
  });

  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({ sync: { initial_lookback_days: 1, lookback_days: 1 } });
  const ent1 = ensureEntity(db, { kg_entity_id: "kg_missing", canonical_name: "缺失公司", entity_type: "Company" });
  const gw1 = makeFakeGateway([{ ku_id: "ku_mcp_1", summary: "旧链路返回事件", mention: "缺失公司", kgId: "kg_missing" }]);

  const out1 = await syncDirectEntity({ db, gateway: gw1.gateway, config, syncClient: clientNotFound, now: () => clock }, ent1);
  assert.equal(out1.status, "ready");
  assert.ok(gw1.calls > 0, "ENTITY_NOT_FOUND 应降级旧 MCP");
  assert.equal(clientNotFound.isAvailable(clock), true, "ENTITY_NOT_FOUND 不得触发全局冷却熔断");

  const clientRouteMissing = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "https://kg.test.local/api/sync/v1",
    fallbackCooldownMs: 600_000,
    now: () => clock,
    fetchFn: async () => makeJsonResponse(404, { detail: "Not Found" }),
  });
  const ent2 = ensureEntity(db, { kg_entity_id: "kg_route", canonical_name: "路由缺失公司", entity_type: "Company" });
  const gw2 = makeFakeGateway([{ ku_id: "ku_mcp_2", summary: "降级旧链路成功", mention: "路由缺失公司", kgId: "kg_route" }]);

  const out2 = await syncDirectEntity({ db, gateway: gw2.gateway, config, syncClient: clientRouteMissing, now: () => clock }, ent2);
  assert.equal(out2.status, "ready");
  assert.ok(gw2.calls > 0);
  assert.equal(clientRouteMissing.isAvailable(clock), false, "404 路由缺失应触发全局冷却熔断");
  assert.equal(clientRouteMissing.isAvailable(clock + 600_001), true, "冷却到期后应自动半开恢复");
  db.close();
});

// 6. 401 不重试，429/503 尊重 Retry-After 退避重试
await test("401 不重试；429/503 尊重 Retry-After 退避重试最多 2 次", async () => {
  let calls401 = 0;
  const c401 = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "https://kg.test.local/api/sync/v1",
    sleep: async () => {},
    fetchFn: async () => {
      calls401 += 1;
      return makeJsonResponse(401, { code: "UNAUTHORIZED", message: "bad key" });
    },
  });
  await assert.rejects(() => c401.getEntityEvents("kg_1"), (err: unknown) => err instanceof SyncClientError && err.code === "UNAUTHORIZED");
  assert.equal(calls401, 1, "401 不得重试");

  let calls503 = 0;
  const delays: number[] = [];
  const c503 = new IntelligenceSyncClient({
    enabled: true,
    baseUrl: "https://kg.test.local/api/sync/v1",
    sleep: async (ms) => { delays.push(ms); },
    fetchFn: async () => {
      calls503 += 1;
      if (calls503 < 3) {
        return makeJsonResponse(503, { code: "LANE_OVERLOADED", message: "busy" }, { "Retry-After": "2" });
      }
      return makeJsonResponse(200, { items: [], count: 0, has_more: false, next_cursor: null, sync_cursor: "cur_ok" });
    },
  });
  const ok = await c503.getEntityEvents("kg_1");
  assert.equal(ok.sync_cursor, "cur_ok");
  assert.equal(calls503, 3);
  assert.deepEqual(delays, [2000, 2000]);
});

// 6b. #72 实体搜索：URLSearchParams 编码、limit / offset 钳制、market=0 与 null 保留、单次请求与 800ms 预算、响应规范化
await test("searchEntities：查询串编码与钳制、单次请求 ≤800ms 且 redirect:error、去重与 match_reason 白名单、空结果与无效响应", async () => {
  const captured: Array<{ url: string; init: RequestInit }> = [];
  const item = (overrides: Record<string, unknown>) => ({
    entity_id: "kg_x", canonical_name: "X", short_name: null, display_name: "", secid: null, symbol: null, market: null,
    entity_type: "Company", aliases: [], identifiers: {}, is_listed: false, ku_count: 0, match_reason: "canonical_exact", score: 1, ...overrides,
  });
  const client = new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1/", apiKey: "k", timeoutMs: 15_000, sleep: async () => {},
    fetchFn: async (input, init) => {
      captured.push({ url: String(input), init: init ?? {} });
      return makeJsonResponse(200, {
        query: "宁德时代", count: 4, total: 4, limit: 50, offset: 500, has_more: false, corpus_version: 7,
        items: [
          item({ entity_id: "kg_a", canonical_name: "宁德时代新能源科技股份有限公司", short_name: "宁德时代", secid: "0.000725", symbol: "000725", market: 0, is_listed: true, match_reason: "secid_exact", aliases: [" CATL", "", 3], identifiers: { ticker: "300750", n: 1 } }),
          item({ entity_id: "kg_a", canonical_name: "重复项应被去重" }),
          item({ entity_id: "kg_b", canonical_name: "特斯拉", match_reason: "made_up_reason", market: "0" }),
          item({ entity_id: "", canonical_name: "无 ID 项剔除" }),
          item({ entity_id: "kg_c", canonical_name: "" }),
        ],
      });
    },
  });

  const res = await client.searchEntities({ q: "  宁德时代 & 特斯拉=1#2 ", limit: 80, offset: 900, listed_only: false });
  assert.equal(captured.length, 1, "搜索为单次请求");
  const url = new URL(captured[0].url);
  assert.equal(url.origin + url.pathname, "https://kg.test.local/api/sync/v1/entities/search");
  assert.equal(url.searchParams.get("q"), "宁德时代 & 特斯拉=1#2", "去首尾空白并按 URLSearchParams 编码");
  assert.equal(url.searchParams.get("limit"), "50", "limit 钳制到契约上限 50");
  assert.equal(url.searchParams.get("offset"), "500", "offset 钳制到契约上限 500");
  assert.equal(url.searchParams.get("listed_only"), "false");
  assert.equal(url.searchParams.has("entity_type"), false, "未指定类型不传参数");
  assert.equal(captured[0].init.method, "GET");
  assert.equal(captured[0].init.redirect, "error", "搜索禁止跟随重定向");
  assert.ok(captured[0].init.signal instanceof AbortSignal);
  assert.equal((captured[0].init.headers as Record<string, string>).Authorization, "Bearer k");
  assert.deepEqual(res.items.map((i) => i.entity_id), ["kg_a", "kg_b"], "按 entity_id 去重保留首项，剔除无 ID / 无名称项");
  assert.equal(res.items[0]?.market, 0, "market=0 是有效值不得当作缺失");
  assert.equal(res.items[0]?.secid, "0.000725");
  assert.equal(res.items[0]?.symbol, "000725");
  assert.equal(res.items[0]?.is_listed, true);
  assert.deepEqual(res.items[0]?.aliases, ["CATL"]);
  assert.deepEqual(res.items[0]?.identifiers, { ticker: "300750" }, "identifiers 只保留字符串值");
  assert.equal(res.items[1]?.match_reason, null, "白名单外的 match_reason 置 null");
  assert.equal(res.items[1]?.market, undefined, "非整数 market 属类型非法：undefined（未知），不得与显式 null 混同");
  assert.equal(res.items[1]?.is_listed, false, "显式布尔原值保留");
  assert.equal(res.limit, 50);
  assert.equal(res.offset, 500);
  assert.equal(res.corpus_version, 7);

  // 空结果有效；items 缺失 / 全部不可识别 → INVALID_RESPONSE
  const empty = new IntelligenceSyncClient({ enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", fetchFn: async () => makeJsonResponse(200, { items: [], count: 0 }) });
  assert.deepEqual((await empty.searchEntities({ q: "x" })).items, []);
  const noItems = new IntelligenceSyncClient({ enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", fetchFn: async () => makeJsonResponse(200, { count: 0 }) });
  await assert.rejects(() => noItems.searchEntities({ q: "x" }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_RESPONSE" && !err.retryable);
  const allBad = new IntelligenceSyncClient({ enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", fetchFn: async () => makeJsonResponse(200, { items: [{ entity_id: "" }] }) });
  await assert.rejects(() => allBad.searchEntities({ q: "x" }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_RESPONSE");

  // 本地校验不发请求：空 / 过长 q、非法 entity_type
  let localCalls = 0;
  const local = new IntelligenceSyncClient({ enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", fetchFn: async () => { localCalls += 1; return makeJsonResponse(200, { items: [] }); } });
  await assert.rejects(() => local.searchEntities({ q: "   " }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_QUERY");
  await assert.rejects(() => local.searchEntities({ q: "字".repeat(101) }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_QUERY");
  await assert.rejects(() => local.searchEntities({ q: "ok", entity_type: "Index" as never }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_ENTITY_TYPE");
  assert.equal(localCalls, 0);

  // 超时：fetch 挂起直到 AbortSignal 触发 → NETWORK_ERROR，且只发一次请求（不套用 1s/3s 重试）
  // AbortSignal.timeout 的定时器不维持事件循环，用一个保活定时器保证测试进程不提前退出
  const keepAlive = setTimeout(() => {}, 5_000);
  const t0 = Date.now();
  let hangCalls = 0;
  try {
    const hanging = new IntelligenceSyncClient({
      enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", timeoutMs: 30, sleep: async () => { throw new Error("搜索不得进入重试退避"); },
      fetchFn: (_input, init) => new Promise<Response>((_, reject) => {
        hangCalls += 1;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "TimeoutError")));
      }),
    });
    await assert.rejects(() => hanging.searchEntities({ q: "hang" }), (err: unknown) => err instanceof SyncClientError && err.code === "NETWORK_ERROR" && err.status === 0);
    assert.equal(hangCalls, 1);
    assert.ok(Date.now() - t0 < 2_000, "超时由 AbortSignal 控制，不进入重试等待");
  } finally {
    clearTimeout(keepAlive);
  }
});

// 6b'. P2-2 修复：不完整的搜索结果不得被当作"明确无映射"而清掉已有行情绑定
await test("P2-2 修复：缺失 / 非布尔 is_listed 与类型非法的代码字段属未知，不清除非权威绑定、不置 master_no_market；显式 false + null 仍按无映射处理", async () => {
  // 纯函数层面
  assert.equal(isSupportedListedTriple({ is_listed: true, secid: "0.000725", symbol: "000725", market: 0 }), true);
  assert.equal(isSupportedListedTriple({ is_listed: "true" as never, secid: "0.000725", symbol: "000725", market: 0 }), false);
  assert.equal(isExplicitNoMappingTriple({ is_listed: false, secid: null, symbol: null, market: null }), true, "显式 false + 三字段显式 null");
  assert.equal(isExplicitNoMappingTriple({ is_listed: false, secid: "2.600519", symbol: "600519", market: 2 }), true, "自洽的非 0/1/116 三元组");
  assert.equal(isExplicitNoMappingTriple({ is_listed: null, secid: null, symbol: null, market: null }), false, "is_listed 缺失属未知");
  assert.equal(isExplicitNoMappingTriple({ is_listed: false, secid: undefined, symbol: null, market: null }), false, "代码字段缺失属未知");
  assert.equal(isExplicitNoMappingTriple({ is_listed: false, secid: 123 as never, symbol: null, market: null }), false, "代码字段类型非法属未知");
  assert.equal(isExplicitNoMappingTriple({ is_listed: false, secid: null, symbol: null, market: 0 }), false, "is_listed=false 却带 market 自相矛盾");

  // 写入层：已有非权威猜测绑定的实体，遇到不完整主数据时保留原值
  const cases: Array<{ name: string; item: Record<string, unknown>; cleared: boolean }> = [
    { name: "缺失 is_listed + 类型非法 secid", item: { secid: 123, symbol: null, market: null }, cleared: false },
    { name: "非布尔 is_listed", item: { secid: null, symbol: null, market: null, is_listed: "false" }, cleared: false },
    { name: "is_listed=false 但代码字段缺失", item: { is_listed: false }, cleared: false },
    { name: "is_listed=false + 三字段显式 null（对照）", item: { secid: null, symbol: null, market: null, is_listed: false }, cleared: true },
  ];
  for (const c of cases) {
    clearEntitySearchCache();
    const db = await openIntelligenceDatabase(":memory:");
    const now = Date.parse("2026-12-30T10:00:00Z");
    const boe = ensureEntity(db, { kg_entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", entity_type: "Company", aliases: ["京东方A"] }, now);
    // 旧链路留下的非权威猜测绑定
    db.run(
      "UPDATE entities SET market_secid = ?, market_symbol = ?, market_name = ?, market_authoritative = 0, market_match_state = 'matched' WHERE id = ?",
      "0.000725", "000725", "京东方A", boe.id,
    );
    let calls = 0;
    const client = new IntelligenceSyncClient({
      enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", apiKey: "k", timeoutMs: 15_000, sleep: async () => {},
      fetchFn: async () => {
        calls += 1;
        return makeJsonResponse(200, {
          query: "京东方", count: 1, total: 1, limit: 8, offset: 0, has_more: false, corpus_version: 1,
          items: [{ entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", short_name: "京东方A", display_name: "", entity_type: "Company", aliases: [], identifiers: {}, ku_count: 1, match_reason: "canonical_exact", score: 100, ...c.item }],
        });
      },
    });
    const ctx: EntitySearchContext = { db, gateway: null, kgTimeoutMs: 800, maxCandidates: 8, minQueryLength: 2, cacheTtlMs: 60_000, syncClient: client };
    const result = await searchEntities(ctx, "京东方", now);
    assert.equal(calls, 1, c.name);
    assert.equal(result.source, "sync", c.name);
    const row = db.get<{ market_secid: string | null; market_symbol: string | null; market_match_state: string | null; master_no_market: number; market_authoritative: number }>(
      "SELECT market_secid, market_symbol, market_match_state, master_no_market, market_authoritative FROM entities WHERE id = ?", boe.id,
    )!;
    if (c.cleared) {
      assert.equal(row.market_secid, null, `${c.name}：显式无映射清除非权威猜测`);
      assert.equal(row.market_match_state, "unsupported", c.name);
      assert.equal(row.master_no_market, 1, c.name);
    } else {
      assert.equal(row.market_secid, "0.000725", `${c.name}：不完整响应保留已有绑定`);
      assert.equal(row.market_symbol, "000725", c.name);
      assert.equal(row.market_match_state, "matched", c.name);
      assert.equal(row.master_no_market, 0, `${c.name}：不完整响应不置 no_market`);
    }
    db.close();
  }
});

// 6c. #72 反馈：POST JSON 与 201 回执校验、幂等回放、非 201 / 回执不一致记 INVALID_RESPONSE 且不自动重试、本地校验
await test("submitFeedback：POST 体与请求头、201 与 deduplicated 回放、回执校验、无自动重试、本地校验", async () => {
  const captured: Array<{ url: string; init: RequestInit; body: unknown }> = [];
  let next: () => Response = () => makeJsonResponse(201, { feedback_id: "fb_1", ku_id: "ku_9", label: "useful", status: "pending", deduplicated: false, created_at: "2026-01-01T00:00:00Z" }, { Location: "/api/sync/v1/feedback/fb_1" });
  const client = new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", apiKey: "k", timeoutMs: 15_000, sleep: async () => { throw new Error("反馈不得自动重试"); },
    fetchFn: async (input, init) => { captured.push({ url: String(input), init: init ?? {}, body: JSON.parse(String(init?.body)) }); return next(); },
  });
  const payload = { ku_id: "ku_9", label: "useful" as const, external_id: "ft:v1:u:abc", entity_id: "kg_direct", submitted_at: "2026-01-01T00:00:00.000Z", source_context: { client: "fin-trace", kind: "direct" } };
  const first = await client.submitFeedback(payload);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "https://kg.test.local/api/sync/v1/feedback");
  assert.equal(captured[0].init.method, "POST");
  assert.equal(captured[0].init.redirect, "error");
  assert.equal(captured[0].init.body, JSON.stringify(payload), "请求体严格为服务端组装的 JSON");
  assert.deepEqual(captured[0].body, payload);
  const headers = captured[0].init.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/json");
  assert.equal(headers.Authorization, "Bearer k");
  assert.equal(headers["X-Caller-Id"], "fin-trace-intelligence");
  assert.deepEqual(first, { feedback_id: "fb_1", ku_id: "ku_9", entity_id: null, cluster_id: null, label: "useful", status: "pending", deduplicated: false, created_at: "2026-01-01T00:00:00Z" });

  // 幂等回放：201 + deduplicated:true
  next = () => makeJsonResponse(201, { feedback_id: "fb_1", ku_id: "ku_9", label: "useful", status: "reviewed", deduplicated: true, created_at: "2026-01-01T00:00:00Z" });
  const replay = await client.submitFeedback(payload);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.feedback_id, "fb_1");

  // 200 而非 201 → INVALID_RESPONSE（可重试标记），且不自动重试
  next = () => makeJsonResponse(200, { feedback_id: "fb_1", ku_id: "ku_9", label: "useful" });
  await assert.rejects(() => client.submitFeedback(payload), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_RESPONSE" && err.retryable);
  // 回执 ku_id / label 与请求不一致 → 不假装成功
  next = () => makeJsonResponse(201, { feedback_id: "fb_2", ku_id: "ku_other", label: "useful" });
  await assert.rejects(() => client.submitFeedback(payload), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_RESPONSE");
  next = () => makeJsonResponse(201, { feedback_id: "fb_3", ku_id: "ku_9", label: "noise" });
  await assert.rejects(() => client.submitFeedback(payload), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_RESPONSE");
  next = () => makeJsonResponse(201, { ku_id: "ku_9", label: "useful" });
  await assert.rejects(() => client.submitFeedback(payload), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_RESPONSE");
  // 500 → 不可重试业务错误（无自动重试）；422 带 envelope code 原样透出
  next = () => makeJsonResponse(500, { detail: "boom" });
  await assert.rejects(() => client.submitFeedback(payload), (err: unknown) => err instanceof SyncClientError && err.status === 500 && !err.retryable && err.code === "HTTP_500");
  next = () => makeJsonResponse(422, { detail: { code: "INVALID_FEEDBACK", message: "external_id 冲突" } });
  await assert.rejects(() => client.submitFeedback(payload), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_FEEDBACK" && err.message === "external_id 冲突" && err.status === 422);
  assert.equal(captured.length, 8, "每次调用只发一次请求（首提、回放、200、三处回执不一致、500、422）");

  // 本地校验：缺 ku_id / external_id、非法 label、entity_id 过长
  await assert.rejects(() => client.submitFeedback({ ...payload, ku_id: "" }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_FEEDBACK");
  await assert.rejects(() => client.submitFeedback({ ...payload, external_id: "" }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_FEEDBACK");
  await assert.rejects(() => client.submitFeedback({ ...payload, label: "great" as never }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_FEEDBACK_LABEL");
  await assert.rejects(() => client.submitFeedback({ ...payload, entity_id: "x".repeat(65) }), (err: unknown) => err instanceof SyncClientError && err.code === "INVALID_FEEDBACK");
  assert.equal(captured.length, 8, "本地校验不发请求");
});

// 6d. #72 冷却分组隔离：search / feedback / 旧 GET 组互不污染；路由缺失（无业务码 404 / 405 / 501）与业务 404 分流
await test("冷却分组隔离：搜索 404 只冷却搜索组，反馈 404 KU_NOT_FOUND 为业务错误不冷却；405/501 冷却对应组；到期半开恢复", async () => {
  let clock = 1_700_000_000_000;
  const make = (respond: () => Response) => new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", fallbackCooldownMs: 600_000, now: () => clock, sleep: async () => {},
    fetchFn: async () => respond(),
  });
  const legacyOk = () => makeJsonResponse(200, { items: [], count: 0, has_more: false, next_cursor: null, sync_cursor: "c" });

  // 搜索 404（无业务码）→ 搜索组冷却；旧 GET 与反馈不受影响
  let mode: "search404" | "feedback404" | "ok" = "search404";
  const client = make(() => {
    if (mode === "search404") return makeJsonResponse(404, { detail: "Not Found" });
    if (mode === "feedback404") return makeJsonResponse(404, { detail: { code: "KU_NOT_FOUND", message: "ku 不存在" } });
    return legacyOk();
  });
  await assert.rejects(() => client.searchEntities({ q: "x" }), (err: unknown) => err instanceof SyncClientError && err.isRouteMissing === true && err.code === "HTTP_404");
  assert.equal(client.isEntitySearchAvailable(clock), false, "搜索 404 冷却搜索组");
  assert.equal(client.getEntitySearchFallbackUntil(), clock + 600_000);
  assert.equal(client.isAvailable(clock), true, "旧 GET 组不受搜索冷却影响");
  assert.equal(client.isFeedbackSubmitAvailable(clock), true, "反馈组不受搜索冷却影响");
  // 冷却中不再发请求（由上层判定），到期后半开恢复
  assert.equal(client.isEntitySearchAvailable(clock + 600_000), true);
  clock += 600_000;

  // 反馈 404 带业务码 KU_NOT_FOUND → 业务错误，不冷却任何组
  mode = "feedback404";
  await assert.rejects(() => client.submitFeedback({ ku_id: "ku_x", label: "noise", external_id: "ft:v1:u:x" }), (err: unknown) => err instanceof SyncClientError && err.code === "KU_NOT_FOUND" && err.isRouteMissing === false && err.message === "ku 不存在");
  assert.equal(client.isFeedbackSubmitAvailable(clock), true, "业务 404 不冷却反馈组");
  assert.equal(client.isEntitySearchAvailable(clock), true);

  // 反馈 404 无业务码 → 仅反馈组冷却
  const feedbackRouteMissing = make(() => makeJsonResponse(404, { detail: "Not Found" }));
  await assert.rejects(() => feedbackRouteMissing.submitFeedback({ ku_id: "ku_x", label: "noise", external_id: "ft:v1:u:x" }), (err: unknown) => err instanceof SyncClientError && err.isRouteMissing === true);
  assert.equal(feedbackRouteMissing.isFeedbackSubmitAvailable(clock), false);
  assert.equal(feedbackRouteMissing.getFeedbackSubmitFallbackUntil(), clock + 600_000);
  assert.equal(feedbackRouteMissing.isAvailable(clock), true);
  assert.equal(feedbackRouteMissing.isEntitySearchAvailable(clock), true);
  assert.equal(feedbackRouteMissing.isFeedbackSubmitAvailable(clock + 600_001), true);

  // 405 / 501：对应组冷却
  for (const status of [405, 501]) {
    const c405 = make(() => makeJsonResponse(status, { detail: "Method Not Allowed" }));
    await assert.rejects(() => c405.searchEntities({ q: "x" }), (err: unknown) => err instanceof SyncClientError && err.isRouteMissing === true && err.status === status);
    assert.equal(c405.isEntitySearchAvailable(clock), false, String(status));
    assert.equal(c405.isAvailable(clock), true);
  }
  const c501 = make(() => new Response("Not Implemented", { status: 501 }));
  await assert.rejects(() => c501.submitFeedback({ ku_id: "ku_x", label: "noise", external_id: "ft:v1:u:x" }), (err: unknown) => err instanceof SyncClientError && err.isRouteMissing === true && err.status === 501 && err.code === "HTTP_501");
  assert.equal(c501.isFeedbackSubmitAvailable(clock), false);

  // 旧 GET 组 404 无业务码 → 旧组冷却（#69 语义保留），搜索 / 反馈不受影响
  const legacyMissing = make(() => makeJsonResponse(404, { detail: "Not Found" }));
  await assert.rejects(() => legacyMissing.getEntityEvents("kg_1"), (err: unknown) => err instanceof SyncClientError && err.isRouteMissing === true);
  assert.equal(legacyMissing.isAvailable(clock), false);
  assert.equal(legacyMissing.isEntitySearchAvailable(clock), true);
  assert.equal(legacyMissing.isFeedbackSubmitAvailable(clock), true);
  // 旧 GET 组 ENTITY_NOT_FOUND 仍不冷却
  const notFound = make(() => makeJsonResponse(404, { code: "ENTITY_NOT_FOUND", message: "missing" }));
  await assert.rejects(() => notFound.getEntityEvents("kg_1"), (err: unknown) => err instanceof SyncClientError && err.code === "ENTITY_NOT_FOUND" && !err.isRouteMissing);
  assert.equal(notFound.isAvailable(clock), true);

  // 429：Retry-After 头优先于 body retry_after（秒），搜索不重试但透出 retryAfterMs
  const limited = make(() => makeJsonResponse(429, { code: "RATE_LIMITED", message: "slow down", retry_after: 100 }, { "Retry-After": "2" }));
  await assert.rejects(() => limited.searchEntities({ q: "x" }), (err: unknown) => err instanceof SyncClientError && err.code === "RATE_LIMITED" && err.retryAfterMs === 2_000);
  const limitedBody = make(() => makeJsonResponse(429, { detail: "slow down", retry_after: 2.5 }));
  await assert.rejects(() => limitedBody.searchEntities({ q: "x" }), (err: unknown) => err instanceof SyncClientError && err.code === "HTTP_429" && err.message === "slow down" && err.retryAfterMs === 2_500);
  assert.equal(limited.isEntitySearchAvailable(clock), true, "429 不进入路由缺失冷却");
});

// 6e. 请求飞行期间同组其他请求新设的冷却窗口，不被本次成功清除
await test("飞行中的成功不清除新设冷却：搜索 A 挂起 → 搜索 B 404 设冷却 → A 返回 200 后搜索组仍冷却；到期后成功解封", async () => {
  let clock = 1_700_000_000_000;
  let release!: (res: Response) => void;
  let started!: () => void;
  const startedP = new Promise<void>((r) => { started = r; });
  let calls = 0;
  const client = new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", fallbackCooldownMs: 600_000, now: () => clock,
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) { started(); return new Promise<Response>((r) => { release = r; }); }
      if (calls === 2) return makeJsonResponse(404, { detail: "Not Found" });
      return makeJsonResponse(200, { items: [], count: 0 });
    },
  });
  const inflight = client.searchEntities({ q: "a" });
  await startedP;
  await assert.rejects(() => client.searchEntities({ q: "b" }), (err: unknown) => err instanceof SyncClientError && err.isRouteMissing === true);
  assert.equal(client.isEntitySearchAvailable(clock), false);
  release(makeJsonResponse(200, { items: [], count: 0 }));
  assert.deepEqual((await inflight).items, []);
  assert.equal(client.isEntitySearchAvailable(clock), false, "飞行期间新设的冷却不被更早发出的成功清除");
  // 到期后的探测成功解封
  clock += 600_001;
  assert.equal(client.isEntitySearchAvailable(clock), true);
  await client.searchEntities({ q: "c" });
  assert.equal(client.getEntitySearchFallbackUntil(), 0, "到期后成功解封");
});

// 7. /events/feed 批量拉取精确归属与 unknown_entity_ids 处理
await test("syncWatchedBatchViaFeed 批量拉取精确分发多实体并汇报 unknown_entity_ids", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const e1 = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "公司甲", entity_type: "Company" });
  const e2 = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "公司乙", entity_type: "Company" });

  const client: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents(): Promise<SyncEntityEventsResponse> { throw new Error("unused"); },
    async getEntityRelations(): Promise<SyncEntityRelationsResponse> { throw new Error("unused"); },
    async getEventsFeed(): Promise<SyncEventsFeedResponse> {
      return {
        items: [
          {
            ku_id: "ku_feed_1",
            unit_type: "debt_default",
            summary: "公司甲发生债务违约",
            entity_ids: ["kg_a"],
            ingested_at: "2026-12-30T01:00:00Z",
            time: { event_time: "2026-12-30T00:00:00Z" },
            entities: [{ mention: "公司甲", entity_id: "kg_a", entity_type: "Company", role: "subject" }],
          },
        ],
        count: 1,
        has_more: false,
        next_cursor: null,
        sync_cursor: "feed_cur_1",
        corpus_version: 9,
        unknown_entity_ids: ["kg_b"],
      };
    },
  };

  const now = Date.parse("2026-12-30T02:00:00Z");
  const res = await syncWatchedBatchViaFeed({ db, config, syncClient: client, now: () => now }, [e1, e2], now);
  assert.equal(res.calls, 1);
  assert.equal(res.newEvents, 1);
  assert.equal(res.createdItemIds.length, 1);
  assert.deepEqual(res.unknownEntityIds, ["kg_b"]);
  assert.equal(getSyncCursor(db, "feed:watched")?.cursor, "feed_cur_1");
  assert.equal(getSyncState(db, e1.id)?.status, "ready");
  db.close();
});

// 7b. 复核 P1（3709a7e）：被版本拒绝的旧快照不得经真实 Sync 入口（批量 / 单实体）派生误归属情报或改变 hidden_low_count
await test("复核 P1：syncWatchedBatchViaFeed 与 syncDirectEntity 重放严格较旧快照——不新增情报、不更新错误主体覆盖状态、hidden_low_count 稳定、游标照常推进", async () => {
  const now = Date.parse("2026-12-30T02:00:00Z");
  const mkItem = (ku: string, type: string, summary: string, updated: string, ents: Array<[string, string]>, entityIds: string[]) => ({
    ku_id: ku, unit_type: type, summary, description: summary, entity_ids: entityIds, ingested_at: updated, updated_at: updated,
    time: { event_time: "2026-12-29T00:00:00Z" },
    entities: ents.map(([mention, id]) => ({ mention, entity_id: id, entity_type: "Company", role: "actor" })),
  });
  const feedOf = (db: ReturnType<typeof openIntelligenceDatabase> extends Promise<infer T> ? T : never, user: string) =>
    getFeed(db, user, DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 }).response;
  const feedClient = (v2: ReturnType<typeof mkItem>, v1: ReturnType<typeof mkItem>): SyncApiClientLike => ({
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents(): Promise<SyncEntityEventsResponse> { throw new Error("unused"); },
    async getEntityRelations(): Promise<SyncEntityRelationsResponse> { throw new Error("unused"); },
    // 首轮拉到新版页（游标 → cur_v2）；下一轮带游标拉到严格较旧的版本页
    async getEventsFeed(params): Promise<SyncEventsFeedResponse> {
      return params?.cursor === "cur_v2"
        ? { items: [v1], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_v1", corpus_version: 2 }
        : { items: [v2], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_v2", corpus_version: 2 };
    },
  });

  // A. 误归属：新版把事件归到 A，重放仍归到 B 的旧版
  {
    const db = await openIntelligenceDatabase(":memory:");
    const config = resolveIntelligenceConfig({});
    const a = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "公司甲", entity_type: "Company" }, now);
    const b = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "公司乙", entity_type: "Company" }, now);
    insertWatch(db, "u_b", b.id, { notify_direct: true, notify_indirect: false }, now);
    const deps = { db, config, syncClient: feedClient(
      mkItem("ku_x", "debt_default", "新版：公司甲违约", "2026-12-29T03:00:00Z", [["公司甲", "kg_a"]], ["kg_a"]),
      mkItem("ku_x", "debt_default", "旧版：公司乙违约", "2026-12-29T02:00:00Z", [["公司乙", "kg_b"]], ["kg_b"]),
    ), now: () => now };
    const first = await syncWatchedBatchViaFeed(deps, [a, b], now);
    assert.equal(first.newEvents, 1);
    assert.equal(first.createdItemIds.length, 1, "新版为 A 创建条目");
    let feed = feedOf(db, "u_b");
    assert.equal(feed.items.length, 0);
    assert.equal(feed.hidden_low_count, 0);
    // 重放严格较旧的版本（下一页 / 下一次拉取）
    const replay = await syncWatchedBatchViaFeed(deps, [a, b], now + 60_000);
    assert.equal(replay.calls, 1);
    assert.equal(replay.newEvents, 0);
    assert.equal(replay.createdItemIds.length, 0, "旧快照不派生情报");
    const ev = db.get<{ event_type: string; summary: string }>("SELECT event_type, summary FROM events WHERE ku_id = ?", "ku_x")!;
    assert.equal(ev.event_type, "debt_default");
    assert.equal(ev.summary, "新版：公司甲违约", "事件主记录保持新版");
    assert.deepEqual(listEventsForEntity(db, b.id, 10).map((e) => e.ku_id), [], "B 不是参与方");
    assert.deepEqual(listEventsForEntity(db, a.id, 10).map((e) => e.ku_id), ["ku_x"]);
    const items = db.all<{ target_entity_id: string; title: string }>("SELECT target_entity_id, title FROM intelligence_items WHERE event_id = ?", "ku_x");
    assert.deepEqual(items.map((i) => [i.target_entity_id, i.title]), [[a.id, "新版：公司甲违约"]], "只有 A 的条目，标题取自新版");
    assert.equal(getSyncState(db, b.id), null, "旧参与关系不更新错误主体的覆盖状态");
    feed = feedOf(db, "u_b");
    assert.equal(feed.items.length, 0, "跟踪 B 的用户不收到旧版情报");
    assert.equal(feed.hidden_low_count, 0);
    assert.equal(getSyncCursor(db, "feed:watched")?.cursor, "cur_v1", "旧页仍推进游标");
    db.close();
  }

  // B. 隐藏计数：推送类型配置为 debt_default；新版更正为 meeting 且只归 A，重放归 B 的旧版 debt_default
  {
    const db = await openIntelligenceDatabase(":memory:");
    const config = resolveIntelligenceConfig({ sync: { feed_event_types: ["debt_default"] } });
    const a = ensureEntity(db, { kg_entity_id: "kg_a2", canonical_name: "公司甲", entity_type: "Company" }, now);
    const b = ensureEntity(db, { kg_entity_id: "kg_b2", canonical_name: "公司乙", entity_type: "Company" }, now);
    insertWatch(db, "u_b2", b.id, { notify_direct: true, notify_indirect: false }, now);
    insertWatch(db, "u_a2", a.id, { notify_direct: true, notify_indirect: false }, now);
    const deps = { db, config, syncClient: feedClient(
      mkItem("ku_y", "meeting", "更正为业绩说明会", "2026-12-29T03:00:00Z", [["公司甲", "kg_a2"]], ["kg_a2"]),
      mkItem("ku_y", "debt_default", "旧版：债务违约", "2026-12-29T02:00:00Z", [["公司乙", "kg_b2"]], ["kg_b2"]),
    ), now: () => now };
    const first = await syncWatchedBatchViaFeed(deps, [a, b], now);
    assert.equal(first.newEvents, 1);
    assert.equal(first.createdItemIds.length, 0, "meeting 不在推送类型内");
    assert.deepEqual([feedOf(db, "u_b2").items.length, feedOf(db, "u_b2").hidden_low_count], [0, 0]);
    const replay = await syncWatchedBatchViaFeed(deps, [a, b], now + 60_000);
    assert.equal(replay.newEvents, 0);
    assert.equal(replay.createdItemIds.length, 0, "旧版 debt_default 不为 B 创建条目");
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE event_id = ?", "ku_y")!.n, 0);
    for (const user of ["u_b2", "u_a2"]) {
      const feed = feedOf(db, user);
      assert.equal(feed.items.length, 0, user);
      assert.equal(feed.hidden_low_count, 0, `${user}：hidden_low_count 不因旧快照改变`);
    }
    assert.equal(getSyncState(db, b.id), null);
    db.close();
  }

  // C. 单实体入口：同一 KU 新旧版本交替返回，旧摘要不得覆盖条目
  {
    const db = await openIntelligenceDatabase(":memory:");
    const config = resolveIntelligenceConfig({});
    const fakeGw = makeFakeGateway();
    const s = ensureEntity(db, { kg_entity_id: "kg_s", canonical_name: "公司丙", entity_type: "Company" }, now);
    insertWatch(db, "u_s", s.id, { notify_direct: true, notify_indirect: false }, now);
    const client: SyncApiClientLike = {
      isConfigured: () => true,
      isAvailable: () => true,
      // 首轮拉到新版页（游标 → cur_s2）；下一轮带游标拉到严格较旧的版本页
      async getEntityEvents(_id, params): Promise<SyncEntityEventsResponse> {
        return params?.cursor === "cur_s2"
          ? { items: [mkItem("ku_z", "regulatory_action", "旧版：监管问询", "2026-12-29T02:00:00Z", [["公司丙", "kg_s"]], ["kg_s"])], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_s1", corpus_version: 3 }
          : { items: [mkItem("ku_z", "regulatory_action", "新版：监管处罚", "2026-12-29T03:00:00Z", [["公司丙", "kg_s"]], ["kg_s"])], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_s2", corpus_version: 3 };
      },
      async getEventsFeed() { throw new Error("unused"); },
      async getEntityRelations(): Promise<SyncEntityRelationsResponse> { throw new Error("unused"); },
    };
    const first = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: client, now: () => now }, s);
    assert.equal(first.createdItemIds.length, 1, "新版为 S 创建条目");
    const replay = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: client, now: () => now + 60_000 }, s);
    assert.equal(replay.createdItemIds.length, 0, "旧快照不派生情报");
    assert.deepEqual(
      db.all<{ title: string }>("SELECT title FROM intelligence_items WHERE event_id = ?", "ku_z").map((r) => r.title),
      ["新版：监管处罚"],
      "条目标题保持新版摘要",
    );
    assert.equal(getSyncCursor(db, `entity:${s.id}`)?.cursor, "cur_s1", "旧页仍推进游标");
    const feed = feedOf(db, "u_s");
    assert.equal(feed.items.length, 1);
    assert.equal(feed.hidden_low_count, 0);
    db.close();
  }
});

// 7c. 复核 P2（73d45ea）：直接同步的业务状态只看有效单元——仅含被拒绝旧快照的页等价于空响应，游标仍推进
await test("复核 P2：syncDirectEntity 首次同步只收到被拒绝的旧快照 → empty（不是 ready）、零事件零情报、游标推进；空页对照、正常有效页 ready、混合页与中断后的状态", async () => {
  const now = Date.parse("2026-12-30T02:00:00Z");
  const mk = (ku: string, type: string, summary: string, updated: string, kgId: string) => ({
    ku_id: ku, unit_type: type, summary, description: summary, entity_ids: [kgId], ingested_at: updated, updated_at: updated,
    time: { event_time: "2026-12-29T00:00:00Z" },
    entities: [{ mention: "公司", entity_id: kgId, entity_type: "Company", role: "actor" }],
  });
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const fakeGw = makeFakeGateway();
  const a = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "公司甲", entity_type: "Company" }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "公司乙", entity_type: "Company" }, now);
  const c = ensureEntity(db, { kg_entity_id: "kg_c", canonical_name: "公司丙", entity_type: "Company" }, now);
  const d = ensureEntity(db, { kg_entity_id: "kg_d", canonical_name: "公司丁", entity_type: "Company" }, now);
  for (const e of [a, b, c, d]) insertWatch(db, `u_${e.kg_entity_id}`, e.id, { notify_direct: true, notify_indirect: false }, now);
  const v2 = mk("ku_x", "debt_default", "新版：归甲", "2026-12-29T03:00:00Z", "kg_a");
  const v1 = mk("ku_x", "debt_default", "旧版：归乙", "2026-12-29T02:00:00Z", "kg_b");
  const client: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEventsFeed() { throw new Error("unused"); },
    async getEntityRelations(): Promise<SyncEntityRelationsResponse> { throw new Error("unused"); },
    async getEntityEvents(id, params): Promise<SyncEntityEventsResponse> {
      const tail = (items: unknown[], cursor: string, more = false): SyncEntityEventsResponse =>
        ({ items, count: items.length, has_more: more, next_cursor: more ? `${cursor}_next` : null, sync_cursor: cursor, corpus_version: 1 });
      if (id === "kg_b" && !params?.cursor) return tail([v1], "cur_b_stale");
      if (id === "kg_b") return tail([v1, mk("ku_b_new", "investment", "乙的新事件", "2026-12-29T04:00:00Z", "kg_b")], "cur_b_mixed");
      if (id === "kg_c") return tail([], "cur_c_empty");
      if (id === "kg_d") return tail([mk("ku_d_new", "investment", "丁的新事件", "2026-12-29T04:00:00Z", "kg_d")], "cur_d");
      return tail([v2], "cur_a");
    },
  };
  const deps = { db, gateway: fakeGw.gateway, config, syncClient: client, now: () => now };

  // 正常有效页：A ready，1 个事件、1 条情报
  const ra = await syncDirectEntity(deps, a);
  assert.equal(ra.status, "ready");
  assert.equal(ra.newEvents, 1);
  assert.equal(ra.createdItemIds.length, 1);
  assert.equal(getSyncCursor(db, `entity:${a.id}`)?.cursor, "cur_a");
  assert.equal(getSyncState(db, a.id)?.status, "ready");

  // 首次同步只收到严格较旧、已被拒绝的快照：B 等价于空响应 → empty，不是 ready
  const rb = await syncDirectEntity(deps, b);
  assert.equal(rb.status, "empty", "仅含被拒绝快照的页不得标记 ready");
  assert.equal(rb.newEvents, 0);
  assert.equal(rb.createdItemIds.length, 0);
  assert.equal(listEventsForEntity(db, b.id, 10).length, 0);
  assert.equal(getSyncState(db, b.id)?.status, "empty");
  assert.equal(getSyncState(db, b.id)?.message, "当前查询范围暂无新增记录");
  assert.equal(getSyncCursor(db, `entity:${b.id}`)?.cursor, "cur_b_stale", "游标照常推进");
  assert.equal(getSyncState(db, a.id)?.status, "ready", "A 的状态不受影响");

  // 对照：真正的空响应同样是 empty
  const rc = await syncDirectEntity(deps, c);
  assert.equal(rc.status, "empty");
  assert.equal(getSyncCursor(db, `entity:${c.id}`)?.cursor, "cur_c_empty");

  // 正常有效页的首次同步：D ready
  const rd = await syncDirectEntity(deps, d);
  assert.equal(rd.status, "ready");
  assert.equal(rd.newEvents, 1);
  assert.equal(getSyncCursor(db, `entity:${d.id}`)?.cursor, "cur_d");

  // 混合页：一条被拒绝的旧快照 + 一条新事件 → ready，只计 1 个新事件
  const rb2 = await syncDirectEntity(deps, b);
  assert.equal(rb2.status, "ready");
  assert.equal(rb2.newEvents, 1);
  assert.equal(rb2.createdItemIds.length, 1);
  assert.deepEqual(listEventsForEntity(db, b.id, 10).map((e) => e.ku_id), ["ku_b_new"]);
  assert.equal(getSyncCursor(db, `entity:${b.id}`)?.cursor, "cur_b_mixed");
  db.close();

  // 旧快照页之后中断：没有有效事件 → failed（不是 partial），已读页的游标仍保存
  {
    const db2 = await openIntelligenceDatabase(":memory:");
    const a2 = ensureEntity(db2, { kg_entity_id: "kg_a", canonical_name: "公司甲", entity_type: "Company" }, now);
    const b2 = ensureEntity(db2, { kg_entity_id: "kg_b", canonical_name: "公司乙", entity_type: "Company" }, now);
    const client2: SyncApiClientLike = {
      ...client,
      async getEntityEvents(id, params): Promise<SyncEntityEventsResponse> {
        if (id === "kg_a") return { items: [v2], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_a", corpus_version: 1 };
        if (!params?.cursor) return { items: [v1], count: 1, has_more: true, next_cursor: "cur_b_p2", sync_cursor: "cur_b_tail", corpus_version: 1 };
        throw new SyncClientError("overloaded", { status: 503, code: "LANE_OVERLOADED", retryable: true });
      },
    };
    await syncDirectEntity({ db: db2, gateway: fakeGw.gateway, config, syncClient: client2, now: () => now }, a2);
    const r = await syncDirectEntity({ db: db2, gateway: fakeGw.gateway, config, syncClient: client2, now: () => now }, b2);
    assert.equal(r.status, "failed", "只读到被拒绝快照后中断：没有有效进展，不是 partial");
    assert.equal(getSyncState(db2, b2.id)?.message, "更新失败，保留上次数据");
    assert.equal(getSyncCursor(db2, `entity:${b2.id}`)?.cursor, "cur_b_p2", "已读页的游标仍保存，下次断点续传");
    db2.close();
  }
});

// 7d. 复核 P2（b5f9bf2）：页级事务回滚后不得把未提交的事件 / 情报计为已保存进展
await test("复核 P2：首个有效页写游标失败并回滚 → failed 且不计未提交事件 / 情报（库中无事件、情报、游标）；已有成功页后再回滚 → partial 只按已提交页统计；批量入口同样不计回滚页", async () => {
  const now = Date.parse("2026-12-30T02:00:00Z");
  const mk = (ku: string, summary: string, kgId: string) => ({
    ku_id: ku, unit_type: "investment", summary, description: summary, entity_ids: [kgId], ingested_at: "2026-12-29T04:00:00Z",
    time: { event_time: "2026-12-29T00:00:00Z" },
    entities: [{ mention: "公司", entity_id: kgId, entity_type: "Company", role: "actor" }],
  });
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({});
  const fakeGw = makeFakeGateway();
  const a = ensureEntity(db, { kg_entity_id: "kg_a", canonical_name: "公司甲", entity_type: "Company" }, now);
  const b = ensureEntity(db, { kg_entity_id: "kg_b", canonical_name: "公司乙", entity_type: "Company" }, now);
  for (const e of [a, b]) insertWatch(db, `u_${e.kg_entity_id}`, e.id, { notify_direct: true, notify_indirect: false }, now);
  const client: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEventsFeed(): Promise<SyncEventsFeedResponse> {
      return { items: [mk("ku_feed_rollback", "批量回滚页", "kg_b")], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_feed", corpus_version: 1 };
    },
    async getEntityRelations(): Promise<SyncEntityRelationsResponse> { throw new Error("unused"); },
    async getEntityEvents(_id, params): Promise<SyncEntityEventsResponse> {
      return params?.cursor === "cur_a_p2"
        ? { items: [mk("ku_a2", "甲 2", "kg_a")], count: 1, has_more: false, next_cursor: null, sync_cursor: "cur_a_tail", corpus_version: 1 }
        : { items: [mk("ku_a1", "甲 1", "kg_a")], count: 1, has_more: true, next_cursor: "cur_a_p2", sync_cursor: "cur_a_tail", corpus_version: 1 };
    },
  };
  const deps = { db, gateway: fakeGw.gateway, config, syncClient: client, now: () => now };
  const scopeA = `entity:${a.id}`;
  const itemsFor = (ku: string) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE event_id = ?", ku)!.n;

  // 1. 首个有效页：游标 INSERT 失败 → 页事务回滚 → failed，返回与库中都没有该页的事件 / 情报 / 游标
  db.exec("CREATE TRIGGER fail_cursor_insert BEFORE INSERT ON sync_cursors BEGIN SELECT RAISE(ABORT, 'cursor write failed'); END;");
  const r1 = await syncDirectEntity(deps, a);
  assert.equal(r1.status, "failed", "首个有效页回滚后不得记为 partial");
  assert.equal(r1.newEvents, 0);
  assert.equal(r1.newItems, 0);
  assert.deepEqual(r1.createdItemIds, []);
  assert.equal(listEventsForEntity(db, a.id, 10).length, 0);
  assert.equal(itemsFor("ku_a1"), 0);
  assert.equal(getSyncCursor(db, scopeA), null, "游标未写入");
  assert.equal(getSyncState(db, a.id)?.status, "failed");
  assert.match(r1.error ?? "", /cursor write failed/);
  assert.equal(getSyncState(db, a.id)?.last_success_at, null);

  // 2. 首页恢复提交，第二页游标 UPDATE 失败 → partial，只按已提交的首页统计
  db.exec("DROP TRIGGER fail_cursor_insert");
  db.exec(`CREATE TRIGGER fail_cursor_update BEFORE UPDATE ON sync_cursors WHEN NEW.scope_key = '${scopeA}' BEGIN SELECT RAISE(ABORT, 'cursor update failed'); END;`);
  const r2 = await syncDirectEntity(deps, a);
  assert.equal(r2.status, "partial", "已有成功页后失败才是 partial");
  assert.equal(r2.newEvents, 1, "只计已提交页的事件");
  assert.equal(r2.createdItemIds.length, 1, "只计已提交页的情报");
  assert.deepEqual(listEventsForEntity(db, a.id, 10).map((e) => e.ku_id), ["ku_a1"], "回滚页的事件不在库中");
  assert.equal(itemsFor("ku_a2"), 0);
  assert.equal(getSyncCursor(db, scopeA)?.cursor, "cur_a_p2", "保留已完成页的下一页游标");

  // 3. 故障解除后断点续传：第二页提交 → ready，补齐 1 个事件
  db.exec("DROP TRIGGER fail_cursor_update");
  const r3 = await syncDirectEntity(deps, a);
  assert.equal(r3.status, "ready");
  assert.equal(r3.newEvents, 1);
  assert.deepEqual(listEventsForEntity(db, a.id, 10).map((e) => e.ku_id).sort(), ["ku_a1", "ku_a2"]);
  assert.equal(getSyncCursor(db, scopeA)?.cursor, "cur_a_tail");

  // 4. 批量入口：游标写入失败 → 回滚页不计入返回值，库中无事件 / 情报 / 游标
  db.exec("CREATE TRIGGER fail_feed_cursor BEFORE INSERT ON sync_cursors WHEN NEW.scope_key = 'feed:watched' BEGIN SELECT RAISE(ABORT, 'feed cursor write failed'); END;");
  const res = await syncWatchedBatchViaFeed({ db, config, syncClient: client, now: () => now }, [a, b], now);
  assert.equal(res.newEvents, 0);
  assert.deepEqual(res.createdItemIds, []);
  assert.equal(listEventsForEntity(db, b.id, 10).length, 0);
  assert.equal(itemsFor("ku_feed_rollback"), 0);
  assert.equal(getSyncCursor(db, "feed:watched"), null);
  assert.equal(getSyncState(db, b.id), null, "回滚页不更新主体覆盖状态");
  db.exec("DROP TRIGGER fail_feed_cursor");
  const res2 = await syncWatchedBatchViaFeed({ db, config, syncClient: client, now: () => now }, [a, b], now);
  assert.equal(res2.newEvents, 1);
  assert.equal(res2.createdItemIds.length, 1);
  assert.equal(getSyncCursor(db, "feed:watched")?.cursor, "cur_feed");
  db.close();
});

// 8. P1-1: 中间页同时返回 next_cursor 与 sync_cursor 时中断恢复必须持久化 next_cursor 而非 sync_cursor
await test("P1-1: 中间页中断持久化 next_cursor 而非尾部 sync_cursor，且 next_cursor 停滞立即停止不死循环", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const config = resolveIntelligenceConfig({ sync: { sync_api_page_limit: 2, sync_api_max_pages: 5 } });
  const entity = ensureEntity(db, { kg_entity_id: "kg_p1", canonical_name: "分页测试公司", entity_type: "Company" });
  const fakeGw = makeFakeGateway();

  let callIdx = 0;
  const clientInterrupt: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents(_id, params) {
      callIdx += 1;
      if (!params?.cursor) {
        return {
          items: [{
            ku_id: "ku_mid_1",
            unit_type: "financial_performance",
            summary: "第 1 页事件",
            ingested_at: "2026-12-28T01:00:00Z",
            time: { event_time: "2026-12-28T00:00:00Z" },
            entities: [{ mention: "分页测试公司", entity_id: "kg_p1", entity_type: "Company", role: "subject" }],
          }],
          count: 1,
          has_more: true,
          next_cursor: "cur_p2",
          sync_cursor: "cur_tail",
          corpus_version: 20,
        };
      }
      if (params.cursor === "cur_p2" && callIdx === 2) {
        throw new SyncClientError("overloaded", { status: 503, code: "LANE_OVERLOADED", retryable: true });
      }
      assert.equal(params.cursor, "cur_p2", "续传必须携带 cur_p2 而非 cur_tail");
      return {
        items: [{
          ku_id: "ku_mid_2",
          unit_type: "investment",
          summary: "第 2 页事件",
          ingested_at: "2026-12-29T01:00:00Z",
          time: { event_time: "2026-12-29T00:00:00Z" },
          entities: [{ mention: "分页测试公司", entity_id: "kg_p1", entity_type: "Company", role: "subject" }],
        }],
        count: 1,
        has_more: false,
        next_cursor: null,
        sync_cursor: "cur_tail",
        corpus_version: 20,
      };
    },
    async getEventsFeed() { throw new Error("unused"); },
    async getEntityRelations() { throw new Error("unused"); },
  };

  const now = Date.parse("2026-12-30T10:00:00Z");
  const first = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: clientInterrupt, now: () => now }, entity);
  assert.equal(first.status, "partial");
  assert.equal(getSyncCursor(db, `entity:${entity.id}`)?.cursor, "cur_p2", "中间页中断必须持久化 next_cursor=cur_p2");

  const second = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: clientInterrupt, now: () => now + 60_000 }, entity);
  assert.equal(second.status, "ready");
  assert.equal(getSyncCursor(db, `entity:${entity.id}`)?.cursor, "cur_tail", "末页完成应持久化 sync_cursor=cur_tail");
  assert.equal(listEventsForEntity(db, entity.id, 10).length, 2);

  // 游标停滞（next_cursor === cursor）防空转死循环
  const stuckEntity = ensureEntity(db, { kg_entity_id: "kg_stuck", canonical_name: "停滞测试公司", entity_type: "Company" });
  db.run(
    "INSERT INTO sync_cursors (scope_key, endpoint, cursor, last_sync_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    `entity:${stuckEntity.id}`, "/entities/kg_stuck/events", "cur_same", now, now,
  );
  let stuckCalls = 0;
  const clientStuck: SyncApiClientLike = {
    isConfigured: () => true,
    isAvailable: () => true,
    async getEntityEvents() {
      stuckCalls += 1;
      return {
        items: [],
        count: 0,
        has_more: true,
        next_cursor: "cur_same",
        sync_cursor: "cur_same",
      };
    },
    async getEventsFeed() { throw new Error("unused"); },
    async getEntityRelations() { throw new Error("unused"); },
  };
  const stuckOut = await syncDirectEntity({ db, gateway: fakeGw.gateway, config, syncClient: clientStuck, now: () => now }, stuckEntity);
  assert.equal(stuckCalls, 1, "next_cursor 与当前 cursor 相同时应立即终止，不得重复请求 maxPages 次");
  assert.equal(stuckOut.status, "partial");
  assert.ok(stuckOut.limitations.some((l) => l.includes("游标未推进")));
  db.close();
});

// 9. #72 参与方权威快照：新快照整份替换并重算 signal；旧快照 / MCP 增量不覆盖角色；重放不重复 KU 与实体
await test("参与方权威快照：actor → mentioned_only 的新快照替换并降级；旧快照与 MCP 增量不覆盖角色；重放不重复；快照时间解析边界", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const now = Date.parse("2026-12-30T10:00:00Z");
  const boe = ensureEntity(db, { kg_entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", aliases: ["京东方A"], entity_type: "Company" }, now);
  insertWatch(db, "u_snap", boe.id, { notify_direct: true, notify_indirect: true }, now);
  const base = {
    ku_id: "ku_snap", unit_type: "debt_default", summary: "债务违约", description: "债务违约",
    ingested_at: "2026-12-29T01:00:00Z",
    time: { event_time: "2026-12-29T00:00:00Z", event_time_resolution: "exact", time_grain: "day" },
  };
  const crowd = () => [1, 2, 3, 4].map((i) => ({ mention: `陪跑${i}`, entity_id: `kg_p${i}`, entity_type: "Company", role: "unknown" }));

  // 快照时间解析：取 updated_at（否则 ingested_at）；字符串列表 / 缺 role / 非闭集角色 → null（走旧增量）
  const v1 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T02:00:00Z", entities: [{ mention: "京东方A", entity_id: "kg_boe", entity_type: "Company", role: "actor" }, ...crowd()] })!;
  assert.equal(v1.participant_snapshot_at, Date.parse("2026-12-29T02:00:00Z"));
  assert.equal(v1.participants[0]?.role, "actor");
  const ingestedOnly = normalizeSyncEventItem({ ...base, entities: [{ mention: "京东方A", entity_id: "kg_boe", role: null }] })!;
  assert.equal(ingestedOnly.participant_snapshot_at, Date.parse("2026-12-29T01:00:00Z"), "无 updated_at 时取 ingested_at；role=null 视为合法闭集空值");
  assert.equal(ingestedOnly.participants[0]?.role, "unknown");
  assert.equal(normalizeSyncEventItem({ ...base, entities: ["京东方A"] })?.participant_snapshot_at, null, "字符串列表不是权威快照");
  assert.equal(normalizeSyncEventItem({ ...base, entities: [{ mention: "京东方A" }] })?.participant_snapshot_at, null, "缺 role 不算完整闭集");
  assert.equal(normalizeSyncEventItem({ ...base, entities: [{ mention: "京东方A", role: "subject" }] })?.participant_snapshot_at, null, "非闭集角色（旧 MCP 写法）不算权威快照");
  assert.equal(normalizeSyncEventItem({ ...base, entities: null })?.participant_snapshot_at, null, "非数组不算权威快照");
  assert.equal(normalizeSyncEventItem({ ...base })?.participant_snapshot_at, null, "缺 entities 字段不算权威快照");
  assert.equal(normalizeSyncEventItem({ ...base, entities: [] })?.participant_snapshot_at, Date.parse("2026-12-29T01:00:00Z"), "显式空数组配合有效时间是权威清空快照");

  // v1 落库：5 个参与方，目标 actor → 条目 high
  assert.equal(persistUnits(db, [v1], now), 1);
  assert.equal(getParticipantSnapshotAt(db, "ku_snap"), v1.participant_snapshot_at ?? null);
  const item = upsertIntelligenceItem(db, { target_entity_id: boe.id, event_id: "ku_snap", kind: "direct", title: "违约", summary: "违约", relevance_reason: "直连" }, now);
  assert.equal(getItemRow(db, item.id)?.signal_level, "high");
  assert.equal(listEventEntities(db, "ku_snap").length, 5);

  // v2（更新）快照：目标角色改为 mentioned_only → 整份替换、条目重算为 low
  const v2 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T03:00:00Z", entities: [
    { mention: "京东方A", entity_id: "kg_boe", entity_type: "Company", role: "mentioned_only" }, ...crowd(),
    { mention: "京东方A", entity_id: "kg_boe", entity_type: "Company", role: "mentioned_only" }, // 确切重复折叠
  ] })!;
  assert.equal(persistUnits(db, [v2], now + 1_000), 0, "已有 KU 不计新事件");
  assert.equal(getParticipantSnapshotAt(db, "ku_snap"), v2.participant_snapshot_at ?? null);
  const afterV2 = listEventEntities(db, "ku_snap");
  assert.equal(afterV2.length, 5, "重复项折叠，不产生多余行");
  assert.equal(afterV2.find((r) => r.mention === "京东方A")?.role, "mentioned_only");
  assert.equal(getItemRow(db, item.id)?.signal_level, "low", "替换后自动重算 signal");

  // 重放 v2：无变化、无重复
  persistUnits(db, [v2], now + 2_000);
  assert.equal(listEventEntities(db, "ku_snap").length, 5);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE ku_id = ?", "ku_snap")?.n, 1);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM intelligence_items WHERE event_id = ?", "ku_snap")?.n, 1);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM entities WHERE kg_entity_id = ?", "kg_boe")?.n, 1, "同一 KG ID 不重复建实体");

  // 更旧快照（v0）带着 actor 回来：不得覆盖当前角色
  const v0 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T01:30:00Z", entities: [{ mention: "京东方A", entity_id: "kg_boe", role: "actor" }, ...crowd()] })!;
  persistUnits(db, [v0], now + 3_000);
  assert.equal(listEventEntities(db, "ku_snap").find((r) => r.mention === "京东方A")?.role, "mentioned_only", "旧快照不覆盖角色");
  assert.equal(getParticipantSnapshotAt(db, "ku_snap"), v2.participant_snapshot_at ?? null);
  assert.equal(getItemRow(db, item.id)?.signal_level, "low");

  // 旧 MCP 增量（无快照）：已知 mention 的角色不动，只补充新 mention
  const mcp: NormalizedUnit = {
    ...v2, participant_snapshot_at: null, participants: [
      { mention: "京东方A", entity_id: "kg_boe", entity_type: "Company", role: "主体" },
      { mention: "新提及公司", entity_id: "kg_new", entity_type: "Company", role: "合作方" },
    ],
  };
  persistUnits(db, [mcp], now + 4_000);
  const afterMcp = listEventEntities(db, "ku_snap");
  assert.equal(afterMcp.find((r) => r.mention === "京东方A")?.role, "mentioned_only", "MCP 增量不覆盖权威角色");
  assert.equal(afterMcp.find((r) => r.mention === "新提及公司")?.role, "合作方");
  assert.equal(afterMcp.length, 6);
  assert.equal(getParticipantSnapshotAt(db, "ku_snap"), v2.participant_snapshot_at ?? null, "增量不改快照时间");

  // 同 PK（mention + role）指向两个不同 KG id：不适合快照替换，退回增量兼容
  const conflicting = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T05:00:00Z", entities: [
    { mention: "京东方A", entity_id: "kg_other", role: "target" }, { mention: "京东方A", entity_id: "kg_boe", role: "target" },
  ] })!;
  assert.equal(conflicting.participant_snapshot_at, Date.parse("2026-12-29T05:00:00Z"));
  persistUnits(db, [conflicting], now + 5_000);
  assert.equal(getParticipantSnapshotAt(db, "ku_snap"), v2.participant_snapshot_at ?? null, "冲突快照不替换");
  assert.equal(listEventEntities(db, "ku_snap").find((r) => r.mention === "京东方A" && r.role === "mentioned_only")?.role, "mentioned_only");
  db.close();
});

await test("P1-1 修复：同版 / 旧版快照重放不恢复已删除的参与方；显式空数组按有效时间清空；4/5 人阈值下 hidden_low_count 稳定", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const now = Date.parse("2026-12-30T10:00:00Z");
  const boe = ensureEntity(db, { kg_entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", aliases: ["京东方A"], entity_type: "Company" }, now);
  insertWatch(db, "u_replay", boe.id, { notify_direct: true, notify_indirect: true }, now);
  const base = {
    ku_id: "ku_replay", unit_type: "debt_default", summary: "债务违约", description: "债务违约",
    ingested_at: "2026-12-29T01:00:00Z",
    time: { event_time: "2026-12-29T00:00:00Z", event_time_resolution: "exact", time_grain: "day" },
  };
  const crowd = (count: number) => Array.from({ length: count }, (_, i) => ({ mention: `陪跑${i + 1}`, entity_id: `kg_p${i + 1}`, entity_type: "Company", role: "unknown" }));
  const target = { mention: "京东方A", entity_id: "kg_boe", entity_type: "Company", role: "mentioned_only" };
  const feedQuery = () => getFeed(db, "u_replay", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  const rows = () => listEventEntities(db, "ku_replay");

  // v1：目标 mentioned_only + 4 个 unknown = 5 个独立参与方 → low，默认情报流隐藏且 hidden_low_count = 1
  const v1 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T02:00:00Z", entities: [target, ...crowd(4)] })!;
  assert.equal(persistUnits(db, [v1], now), 1);
  const item = upsertIntelligenceItem(db, { target_entity_id: boe.id, event_id: "ku_replay", kind: "direct", title: "违约", summary: "违约", relevance_reason: "直连" }, now);
  assert.equal(getItemRow(db, item.id)?.signal_level, "low");
  assert.equal(rows().length, 5);
  let feed = feedQuery();
  assert.equal(feed.response.items.length, 0, "5 人泛提及默认隐藏");
  assert.equal(feed.response.hidden_low_count, 1);

  // v2（更新）：删除第 5 人 → 4 人低于阈值不再降级；debt_default 为高影响类型 → high，显示 1 条，hidden_low_count = 0
  const v2 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T03:00:00Z", entities: [target, ...crowd(3)] })!;
  persistUnits(db, [v2], now + 1_000);
  assert.equal(rows().length, 4);
  assert.equal(getItemRow(db, item.id)?.signal_level, "high");
  feed = feedQuery();
  assert.equal(feed.response.items.length, 1);
  assert.equal(feed.response.hidden_low_count, 0);

  // 重放旧版 v1（带着已被删除的 陪跑4）：不得当作新 mention 写回，计数与情报流不变
  persistUnits(db, [v1], now + 2_000);
  assert.equal(rows().length, 4, "旧快照重放不恢复已删除参与方");
  assert.equal(rows().some((r) => r.mention === "陪跑4"), false);
  assert.equal(getParticipantSnapshotAt(db, "ku_replay"), v2.participant_snapshot_at ?? null, "旧快照不改版本");
  feed = feedQuery();
  assert.equal(feed.response.items.length, 1);
  assert.equal(feed.response.hidden_low_count, 0);

  // 重放同版 v2：无变化、无重复
  persistUnits(db, [v2], now + 3_000);
  assert.equal(rows().length, 4);
  assert.equal(getParticipantSnapshotAt(db, "ku_replay"), v2.participant_snapshot_at ?? null);

  // v3：显式空数组 + 更新时间 → 清空全部参与方（含目标角色）；debt_default 为高影响类型 → high
  const v3 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T04:00:00Z", entities: [] })!;
  assert.equal(v3.participant_snapshot_at, Date.parse("2026-12-29T04:00:00Z"));
  persistUnits(db, [v3], now + 4_000);
  assert.equal(rows().length, 0, "显式空数组清空参与方");
  assert.equal(getParticipantSnapshotAt(db, "ku_replay"), v3.participant_snapshot_at ?? null);
  assert.equal(getItemRow(db, item.id)?.signal_level, "high");
  // 清空后旧版 v1 再到：仍为空
  persistUnits(db, [v1], now + 5_000);
  assert.equal(rows().length, 0);
  feed = feedQuery();
  assert.equal(feed.response.items.length, 1);
  assert.equal(feed.response.hidden_low_count, 0);
  db.close();
});

await test("P1 复核修复：严格较旧的快照整条跳过——不回滚已更正的 event_type / 摘要，分类、可见性与 hidden_low_count 稳定；同版重放与无快照 MCP 增量沿用既有语义", async () => {
  const db = await openIntelligenceDatabase(":memory:");
  const now = Date.parse("2026-12-30T10:00:00Z");
  const boe = ensureEntity(db, { kg_entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", aliases: ["京东方A"], entity_type: "Company" }, now);
  insertWatch(db, "u_type", boe.id, { notify_direct: true, notify_indirect: true }, now);
  const base = {
    ku_id: "ku_type", ingested_at: "2026-12-29T01:00:00Z",
    time: { event_time: "2026-12-29T00:00:00Z", event_time_resolution: "exact", time_grain: "day" },
  };
  const actor = { mention: "京东方A", entity_id: "kg_boe", entity_type: "Company", role: "actor" };
  const feedQuery = () => getFeed(db, "u_type", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  const eventRow = () => db.get<{ event_type: string; summary: string; participant_snapshot_at: number | null }>(
    "SELECT event_type, summary, participant_snapshot_at FROM events WHERE ku_id = ?", "ku_type",
  );
  const itemRow = (id: string) => getItemRow(db, id);

  // 旧版：meeting（固有低信号噪音类型）→ low，默认隐藏
  const v1 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T02:00:00Z", unit_type: "meeting", summary: "业绩说明会", description: "业绩说明会", entities: [actor] })!;
  assert.equal(persistUnits(db, [v1], now), 1);
  const item = upsertIntelligenceItem(db, { target_entity_id: boe.id, event_id: "ku_type", kind: "direct", title: "t", summary: "s", relevance_reason: "直连" }, now);
  assert.equal(itemRow(item.id)?.signal_level, "low");
  let feed = feedQuery();
  assert.equal(feed.response.items.length, 0);
  assert.equal(feed.response.hidden_low_count, 1);

  // 新版：上游把同一 KU 更正为 debt_default（摘要也不同）→ high，显示 1 条
  const v2 = normalizeSyncEventItem({ ...base, updated_at: "2026-12-29T03:00:00Z", unit_type: "debt_default", summary: "债务违约", description: "债务违约", entities: [actor] })!;
  assert.equal(persistUnits(db, [v2], now + 1_000), 0);
  assert.equal(eventRow()?.event_type, "debt_default");
  assert.equal(eventRow()?.summary, "债务违约");
  assert.equal(itemRow(item.id)?.signal_level, "high");
  feed = feedQuery();
  assert.equal(feed.response.items.length, 1);
  assert.equal(feed.response.hidden_low_count, 0);

  // 重放旧版 v1（meeting / 旧摘要 / 同样的 actor）：事件字段、参与方、版本、分类与统计全部保持新版
  assert.equal(persistUnits(db, [v1], now + 2_000), 0, "旧快照不产生新事件");
  assert.equal(eventRow()?.event_type, "debt_default", "旧快照不得回滚 event_type");
  assert.equal(eventRow()?.summary, "债务违约", "旧快照不得回滚摘要");
  assert.equal(eventRow()?.participant_snapshot_at, v2.participant_snapshot_at ?? null);
  assert.equal(listEventEntities(db, "ku_type").length, 1);
  assert.equal(listEventEntities(db, "ku_type")[0]?.role, "actor");
  assert.equal(itemRow(item.id)?.signal_level, "high");
  feed = feedQuery();
  assert.equal(feed.response.items.length, 1);
  assert.equal(feed.response.hidden_low_count, 0);

  // 同版重放：内容相同，无变化、无重复
  assert.equal(persistUnits(db, [v2], now + 3_000), 0);
  assert.equal(eventRow()?.event_type, "debt_default");
  assert.equal(listEventEntities(db, "ku_type").length, 1);
  assert.equal(itemRow(item.id)?.signal_level, "high");

  // 无快照版本的 MCP 增量沿用旧语义：事件字段照常 upsert，参与方只补充新 mention、不覆盖权威角色
  const mcp: NormalizedUnit = {
    ...v2, participant_snapshot_at: null, event_type: "regulatory_action", summary: "监管问询",
    participants: [{ ...actor, role: "主体" }, { mention: "新提及公司", entity_id: "kg_new", entity_type: "Company", role: "合作方" }],
  };
  persistUnits(db, [mcp], now + 4_000);
  assert.equal(eventRow()?.event_type, "regulatory_action", "MCP 增量仍按旧语义更新事件字段");
  assert.equal(eventRow()?.participant_snapshot_at, v2.participant_snapshot_at ?? null, "增量不改快照版本");
  assert.equal(listEventEntities(db, "ku_type").find((r) => r.mention === "京东方A")?.role, "actor");
  assert.equal(listEventEntities(db, "ku_type").length, 2);
  db.close();
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
