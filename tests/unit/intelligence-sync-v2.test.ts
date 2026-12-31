// fin-trace#69 确定性 Sync API 同步客户端与游标断点续传单测
// 运行: npx tsx tests/unit/intelligence-sync-v2.test.ts

import { strict as assert } from "node:assert";
import { openIntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  ensureEntity, getSyncCursor, getSyncState, listEventsForEntity,
} from "../../src/intelligence/db/repositories.js";
import { deriveSyncApiBaseUrl, resolveIntelligenceConfig } from "../../src/intelligence/config.js";
import {
  IntelligenceSyncClient, SyncClientError, type SyncApiClientLike,
  type SyncEntityEventsResponse, type SyncEventsFeedResponse, type SyncEntityRelationsResponse,
} from "../../src/intelligence/kg/sync-client.js";
import type { KgGatewayLike } from "../../src/intelligence/kg/gateway.js";
import { syncDirectEntity, syncWatchedBatchViaFeed } from "../../src/intelligence/services/event-sync.js";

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

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
