// fin-trace#72 情报反馈回流 — 用户隔离、幂等 external_id、单次上游尝试、429 / 路由缺失降级与公开投影单测
// 运行: npx tsx tests/unit/intelligence-feedback.test.ts

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openIntelligenceDatabase, type IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  claimFeedback, completeFeedback, countRecentFeedbackAttempts, FEEDBACK_LABELS, FEEDBACK_LEASE_MS, FEEDBACK_RATE_MAX_ATTEMPTS,
  FEEDBACK_RATE_WINDOW_MS, getFeedback, getFeedbackUpstreamRetryUntil, isFeedbackLabel, listFeedbackForKus,
  releaseFeedbackLease, setFeedbackUpstreamRetryUntil, toPublicFeedbackState,
} from "../../src/intelligence/db/feedback-repository.js";
import {
  attachPath, ensureEntity, insertWatch, upsertEvent, upsertEventParticipant, upsertIntelligenceItem, upsertRelation,
} from "../../src/intelligence/db/repositories.js";
import { removeWatch } from "../../src/intelligence/services/watchlist.js";
import { DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";
import { feedbackForKus, submitFeedback, type FeedbackClientLike } from "../../src/intelligence/services/feedback.js";
import { getEvidence, getFeed, getSaved, setSaved } from "../../src/intelligence/services/feed.js";
import {
  IntelligenceSyncClient, SyncClientError, type SyncFeedbackSubmitPayload, type SyncFeedbackSubmitResponse,
} from "../../src/intelligence/kg/sync-client.js";
import type { IntelligenceModule } from "../../src/intelligence/index.js";
import { handleIntelligenceRequest } from "../../src/intelligence/handler.js";

const failures: string[] = [];
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

const now = Date.UTC(2026, 11, 30, 8, 0, 0);
const externalIdOf = (userId: string, kuId: string, label: string) =>
  `ft:v1:${userId}:${createHash("sha256").update(JSON.stringify([kuId, label])).digest("hex")}`;

interface Scenario {
  db: IntelligenceDatabase;
  boe: ReturnType<typeof ensureEntity>;
  actor: ReturnType<typeof ensureEntity>;
  itemDirect: string;
  /** 同一事件的间接条目：与直连条目共享 ku_id */
  itemIndirect: string;
  /** 同主体的另一事件 */
  itemSibling: string;
}

async function scenario(): Promise<Scenario> {
  const db = await openIntelligenceDatabase(":memory:");
  const boe = ensureEntity(db, { kg_entity_id: "kg_boe", canonical_name: "京东方科技集团股份有限公司", entity_type: "Company", aliases: ["京东方A"] }, now);
  const actor = ensureEntity(db, { kg_entity_id: "kg_actor", canonical_name: "出事方公司", entity_type: "Company" }, now);
  for (const user of ["alice", "bob"]) insertWatch(db, user, boe.id, { notify_direct: true, notify_indirect: true }, now);
  upsertEvent(db, {
    ku_id: "ku_dir", event_type: "debt_default", summary: "债券违约", description: "京东方A 债券违约",
    event_time: "2026-12-29T00:00:00Z", published_at: null, cluster_id: null, source_name: "财联社", source_url: "https://example.com/a", payload: null,
  }, now);
  upsertEventParticipant(db, "ku_dir", { mention: "京东方A", entity_id: boe.id, role: "actor", resolved: true });
  upsertEventParticipant(db, "ku_dir", { mention: "出事方公司", entity_id: actor.id, role: "counterparty", resolved: true });
  upsertEvent(db, {
    ku_id: "ku_sib", event_type: "regulatory_action", summary: "监管问询", description: "问询函",
    event_time: "2026-12-28T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_sib", { mention: "京东方A", entity_id: boe.id, role: "target", resolved: true });
  const itemDirect = upsertIntelligenceItem(db, { target_entity_id: boe.id, event_id: "ku_dir", kind: "direct", title: "债券违约", summary: "违约", relevance_reason: "直连" }, now).id;
  // 间接条目：关联方（出事方公司）出事，经 supplier 关系传导到被关注的京东方；与直连条目共享 ku_id
  const relationId = upsertRelation(db, { from_id: actor.id, to_id: boe.id, type: "supplier", verification_status: "explicit", relation_category: "supplier" } as never, now);
  const itemIndirect = upsertIntelligenceItem(db, {
    target_entity_id: boe.id, event_id: "ku_dir", kind: "indirect", title: "间接", summary: "间接", relevance_reason: "供应商", actor_entity_id: actor.id,
  }, now).id;
  attachPath(db, itemIndirect, relationId, 0);
  const itemSibling = upsertIntelligenceItem(db, { target_entity_id: boe.id, event_id: "ku_sib", kind: "direct", title: "监管问询", summary: "问询", relevance_reason: "直连" }, now).id;
  return { db, boe, actor, itemDirect, itemIndirect, itemSibling };
}

type Responder = (payload: SyncFeedbackSubmitPayload, call: number) => Response | Promise<Response>;

const ok201 = (deduplicated = false): Response => new Response(JSON.stringify({
  feedback_id: "fb_upstream_1", ku_id: "ku_dir", label: "useful", status: "pending", deduplicated, created_at: "2026-12-30T08:00:00Z",
}), { status: 201, headers: { "Content-Type": "application/json" } });

/** 只实现反馈能力的 Sync 桩：按响应或抛出的 SyncClientError 模拟上游，并记录请求体 */
function stub(options: { respond?: Responder; error?: (payload: SyncFeedbackSubmitPayload, call: number) => SyncClientError; coolingUntil?: number } = {}) {
  const s = {
    calls: [] as SyncFeedbackSubmitPayload[],
    coolingUntil: options.coolingUntil ?? 0,
    client: {
      isConfigured: () => true,
      isFeedbackSubmitAvailable: (t = now) => t >= s.coolingUntil,
      getFeedbackSubmitFallbackUntil: () => s.coolingUntil,
      async submitFeedback(payload: SyncFeedbackSubmitPayload): Promise<SyncFeedbackSubmitResponse> {
        s.calls.push(payload);
        const call = s.calls.length;
        if (options.error) throw options.error(payload, call);
        const res = options.respond ? await options.respond(payload, call) : ok201();
        const data = await res.json() as Record<string, unknown>;
        if (res.status !== 201 || typeof data.feedback_id !== "string") {
          throw new SyncClientError("bad", { status: res.status, code: `HTTP_${res.status}`, retryable: false });
        }
        return {
          feedback_id: data.feedback_id, ku_id: payload.ku_id, entity_id: null, cluster_id: null, label: payload.label,
          status: "pending", deduplicated: data.deduplicated === true, created_at: "2026-12-30T08:00:00Z",
        };
      },
    },
  };
  return s;
}

const err = (status: number, code: string, extra: Partial<{ retryable: boolean; isRouteMissing: boolean; retryAfterMs: number | null; message: string }> = {}) =>
  new SyncClientError(extra.message ?? code, { status, code, retryable: extra.retryable ?? false, isRouteMissing: extra.isRouteMissing, retryAfterMs: extra.retryAfterMs ?? null });

// ─── 1. 正常路径：payload、external_id、落库与响应投影 ───

await test("首次提交：201，payload 只含 ku_id / label / external_id / 直连 entity_id / submitted_at / source_context；external_id = ft:v1:<userId>:<sha256([ku,label])>", async () => {
  const { db, itemDirect, itemIndirect } = await scenario();
  const s = stub();
  const result = await submitFeedback({ db, syncClient: s.client, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(result.status, 201);
  if (result.status !== 201) return;
  assert.deepEqual(result.body, { feedback: { label: "useful", status: "sent", retry_at: null, code: null } });
  assert.equal(result.retryAfterSec, null);
  assert.equal(s.calls.length, 1);
  const payload = s.calls[0];
  const expectedExternal = externalIdOf("alice", "ku_dir", "useful");
  assert.equal(payload.external_id, expectedExternal);
  assert.ok(payload.external_id.length <= 128, "external_id 不超过上游 128 字符上限");
  assert.deepEqual(Object.keys(payload).sort(), ["entity_id", "external_id", "ku_id", "label", "source_context", "submitted_at"]);
  assert.equal(payload.ku_id, "ku_dir");
  assert.equal(payload.label, "useful");
  assert.equal(payload.entity_id, "kg_boe", "直连条目附带目标 KG ID");
  assert.equal(payload.submitted_at, new Date(now).toISOString());
  assert.deepEqual(payload.source_context, { client: "fin-trace", kind: "direct" });
  const row = getFeedback(db, "alice", "ku_dir", "useful");
  assert.ok(row);
  assert.equal(row.state, "sent");
  assert.equal(row.external_id, expectedExternal);
  assert.equal(row.upstream_feedback_id, "fb_upstream_1");
  assert.equal(row.lease_token, null);
  // 不同用户 / 不同标签的 external_id 互不相同
  assert.notEqual(externalIdOf("bob", "ku_dir", "useful"), expectedExternal);
  assert.notEqual(externalIdOf("alice", "ku_dir", "noise"), expectedExternal);
  assert.equal(externalIdOf("alice", "ku_dir", "useful"), expectedExternal, "确定性");
  // 其他用户独立提交：间接条目不带 entity_id，source_context.kind 为 indirect
  const s2 = stub();
  const bobRes = await submitFeedback({ db, syncClient: s2.client, now: () => now }, "bob", itemDirect, "useful");
  assert.equal(bobRes.status, 201);
  assert.equal(s2.calls[0]?.entity_id, "kg_boe");
  assert.equal(s2.calls[0]?.external_id, externalIdOf("bob", "ku_dir", "useful"));
  const indirectRes = await submitFeedback({ db, syncClient: s2.client, now: () => now }, "alice", itemIndirect, "noise");
  assert.equal(indirectRes.status, 201);
  assert.equal(s2.calls[1] && "entity_id" in s2.calls[1], false, "间接条目不带 entity_id");
  assert.deepEqual(s2.calls[1]?.source_context, { client: "fin-trace", kind: "indirect" });
  assert.equal(getFeedback(db, "bob", "ku_dir", "useful")?.state, "sent", "他人记录独立落库");
  db.close();
});

await test("三个标签各自独立记录；同一事件的不同条目共享 ku_id，同标签只产生一条记录且上游只调用一次（回放 200）", async () => {
  const { db, itemDirect, itemIndirect } = await scenario();
  const s = stub();
  const deps = { db, syncClient: s.client, now: () => now };
  for (const label of FEEDBACK_LABELS) {
    const r = await submitFeedback(deps, "alice", itemDirect, label);
    assert.equal(r.status, 201, label);
  }
  assert.equal(s.calls.length, 3);
  assert.deepEqual(new Set(s.calls.map((p) => p.external_id)).size, 3);
  // 同一事件的另一条目（间接）再提交同标签 → 回放 200，状态一致，不再访问上游
  const replay = await submitFeedback(deps, "alice", itemIndirect, "useful");
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { feedback: { label: "useful", status: "sent", retry_at: null, code: null } });
  assert.equal(s.calls.length, 3, "幂等回放不访问上游");
  const rows = listFeedbackForKus(db, "alice", ["ku_dir"]);
  assert.equal(rows.length, 3, "同一 KU 每标签只有一条记录");
  // 回显：按 KU 聚合三标签
  const echo = feedbackForKus(db, "alice", ["ku_dir"]);
  assert.deepEqual(echo.get("ku_dir")?.map((f) => [f.label, f.status]).sort(), [["noise", "sent"], ["useful", "sent"], ["wrong_attribution", "sent"]]);
  assert.equal(feedbackForKus(db, "bob", ["ku_dir"]).size, 0, "反馈严格按用户隔离");
  db.close();
});

await test("可见性：未关注且未收藏的用户一律 404 且不访问上游；取消关注后已收藏的条目仍可反馈；他人看到的回显为空", async () => {
  const { db, boe, itemSibling } = await scenario();
  const s = stub();
  const deps = { db, syncClient: s.client, now: () => now };
  const stranger = await submitFeedback(deps, "carol", itemSibling, "useful");
  assert.equal(stranger.status, 404);
  assert.deepEqual(stranger.body, { error: "情报不存在或无权查看", code: "not_found", retry_at: null });
  assert.equal(s.calls.length, 0);
  assert.equal(getFeedback(db, "carol", "ku_sib", "useful"), null);
  // alice 收藏后取消关注 → 仍可反馈
  setSaved(db, "alice", itemSibling, true, now);
  removeWatch(db, "alice", boe.id);
  const afterUnwatch = await submitFeedback(deps, "alice", itemSibling, "noise");
  assert.equal(afterUnwatch.status, 201);
  assert.equal(s.calls.length, 1);
  // 收藏页回显
  const saved = getSaved(db, "alice", null, 10);
  assert.ok(!("error" in saved));
  assert.deepEqual(("items" in saved ? saved.items : []).find((i) => i.id === itemSibling)?.feedback?.map((f) => f.label), ["noise"]);
  db.close();
});

// ─── 2. 并发、租约与 CAS ───

await test("双击只发一次上游请求：并发第二次得到 409 feedback_sending（带 retry_at = 租约截止）", async () => {
  const { db, itemDirect } = await scenario();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const s = stub({ respond: async () => { await gate; return ok201(); } });
  const deps = { db, syncClient: s.client, now: () => now };
  const first = submitFeedback(deps, "alice", itemDirect, "useful");
  // 让首个请求完成占位后再发第二个
  await new Promise((r) => setImmediate(r));
  const second = await submitFeedback(deps, "alice", itemDirect, "useful");
  assert.equal(second.status, 409);
  if (second.status === 409) {
    assert.equal(second.body.code, "feedback_sending");
    assert.equal(second.body.retry_at, now + FEEDBACK_LEASE_MS);
    assert.equal(second.retryAfterSec, 10);
    assert.deepEqual(second.body.feedback, { label: "useful", status: "sending", retry_at: now + FEEDBACK_LEASE_MS, code: null });
  }
  assert.equal(s.calls.length, 1, "第二次点击不得再访问上游");
  release();
  const done = await first;
  assert.equal(done.status, 201);
  assert.equal(getFeedback(db, "alice", "ku_dir", "useful")?.state, "sent");
  db.close();
});

await test("租约过期的 sending 可被重新占用并以同一 external_id 重试；CAS：旧租约的晚到完成不得覆盖新持有者", async () => {
  const { db, itemDirect } = await scenario();
  const s = stub();
  let clock = now;
  const deps = { db, syncClient: s.client, now: () => clock };
  // 首次尝试在飞行中卡住：占位后模拟进程崩溃（行停留在 sending，租约随后过期）
  const claim = claimFeedback(db, { userId: "alice", kuId: "ku_dir", label: "useful", externalId: externalIdOf("alice", "ku_dir", "useful"), payload: JSON.stringify({ ku_id: "ku_dir", label: "useful", external_id: externalIdOf("alice", "ku_dir", "useful") }) }, clock);
  assert.equal(claim.kind, "claimed");
  clock += FEEDBACK_LEASE_MS + 1;
  // 过期后公开投影读作 retryable；再次提交可重新占用并成功
  const stale = getFeedback(db, "alice", "ku_dir", "useful")!;
  assert.equal(toPublicFeedbackState(stale, clock, null).status, "retryable");
  const retried = await submitFeedback(deps, "alice", itemDirect, "useful");
  assert.equal(retried.status, 201);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]?.external_id, stale.external_id, "重试沿用首次登记的 external_id");
  assert.equal(getFeedback(db, "alice", "ku_dir", "useful")?.state, "sent");
  // 旧租约持有者晚到完成：CAS 未命中，不覆盖 sent 记录
  if (claim.kind !== "claimed") throw new Error("unreachable");
  const late = completeFeedback(db, { userId: "alice", kuId: "ku_dir", label: "useful", leaseToken: claim.row.lease_token ?? "" }, { kind: "retryable", code: "feedback_unavailable", nextAttemptAt: clock + 1 }, clock);
  assert.equal(late, false);
  const row = getFeedback(db, "alice", "ku_dir", "useful")!;
  assert.equal(row.state, "sent");
  assert.equal(row.last_code, null);
  assert.equal(releaseFeedbackLease(db, { userId: "alice", kuId: "ku_dir", label: "useful", leaseToken: claim.row.lease_token ?? "" }, clock), false);
  db.close();
});

// ─── 3. 上游错误分类 ───

await test("上游 404 KU_NOT_FOUND / ENTITY_NOT_FOUND → 404 永久拒绝，再点回放不再访问上游；400 / 422 → 422 feedback_rejected", async () => {
  const { db, itemDirect } = await scenario();
  const kuMissing = stub({ error: () => err(404, "KU_NOT_FOUND") });
  const r1 = await submitFeedback({ db, syncClient: kuMissing.client, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(r1.status, 404);
  if (r1.status === 404) {
    assert.equal(r1.body.code, "feedback_ku_not_found");
    assert.equal(r1.body.retry_at, null);
    assert.equal(r1.body.feedback?.status, "rejected");
  }
  assert.equal(getFeedback(db, "alice", "ku_dir", "useful")?.state, "rejected");
  const replay = await submitFeedback({ db, syncClient: kuMissing.client, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(replay.status, 404);
  if (replay.status === 404) assert.equal(replay.body.code, "feedback_ku_not_found");
  assert.equal(kuMissing.calls.length, 1, "永久拒绝后回放不访问上游");

  const entityMissing = stub({ error: () => err(404, "ENTITY_NOT_FOUND") });
  const r2 = await submitFeedback({ db, syncClient: entityMissing.client, now: () => now }, "bob", itemDirect, "noise");
  assert.equal(r2.status, 404);
  if (r2.status === 404) assert.equal(r2.body.code, "feedback_entity_not_found");

  for (const e of [err(400, "INVALID_FEEDBACK"), err(422, "INVALID_FEEDBACK", { message: "external_id 冲突" }), err(400, "INVALID_FEEDBACK_LABEL"), err(422, "INVALID_ENTITY_ROLE")]) {
    const s = stub({ error: () => e });
    const r = await submitFeedback({ db, syncClient: s.client, now: () => now }, "alice", itemDirect, "noise");
    assert.equal(r.status, 422, e.code);
    if (r.status === 422) {
      assert.equal(r.body.code, "feedback_rejected");
      assert.equal(r.body.retry_at, null);
      // 上游原始错误文案不透出
      assert.equal(r.body.error, "上游未接受该反馈");
    }
  }
  assert.equal(getFeedback(db, "alice", "ku_dir", "noise")?.state, "rejected");
  db.close();
});

await test("429：Retry-After 头 / body retry_after / HTTP-date / 缺省 10s 决定 retry_at，服务级共享退避让其他用户不再访问上游，MAX 合并不缩短窗口", async () => {
  const { db, itemDirect, itemSibling } = await scenario();
  let clock = now;
  const cases: Array<{ headers: (t: number) => Record<string, string>; body: unknown; expectedMs: (t: number) => number }> = [
    { headers: () => ({ "Retry-After": "3" }), body: { code: "RATE_LIMITED" }, expectedMs: () => 3_000 },
    { headers: () => ({}), body: { detail: "slow", retry_after: 7 }, expectedMs: () => 7_000 },
    { headers: (t) => ({ "Retry-After": new Date(t + 20_000).toUTCString() }), body: {}, expectedMs: (t) => Date.parse(new Date(t + 20_000).toUTCString()) - t },
    { headers: () => ({}), body: { detail: "slow" }, expectedMs: () => 10_000 },
  ];
  for (const [i, c] of cases.entries()) {
    const client = new IntelligenceSyncClient({
      enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", apiKey: "secret-token", now: () => clock,
      fetchFn: async () => new Response(JSON.stringify(c.body), { status: 429, headers: { "Content-Type": "application/json", ...c.headers(clock) } }),
    });
    const r = await submitFeedback({ db, syncClient: client, now: () => clock }, "alice", i % 2 === 0 ? itemDirect : itemSibling, i < 2 ? "useful" : "noise");
    assert.equal(r.status, 429, `case ${i}`);
    if (r.status !== 429) continue;
    assert.equal(r.body.code, "feedback_upstream_limited");
    assert.equal(r.body.scope, "service", `case ${i}：上游 429 为服务级共享退避`);
    assert.equal(r.body.retry_at, clock + c.expectedMs(clock), `case ${i}`);
    assert.equal(r.retryAfterSec, Math.max(1, Math.ceil((r.body.retry_at! - clock) / 1000)));
    assert.equal(getFeedbackUpstreamRetryUntil(db), r.body.retry_at);
    // 同一窗口内：其他用户、其他 KU 的反馈直接 429，不访问上游
    const bypass = stub();
    const other = await submitFeedback({ db, syncClient: bypass.client, now: () => clock + 1 }, "bob", itemSibling, "wrong_attribution");
    assert.equal(other.status, 429);
    if (other.status === 429) {
      assert.equal(other.body.code, "feedback_upstream_limited");
      assert.equal(other.body.retry_at, r.body.retry_at);
    }
    assert.equal(bypass.calls.length, 0, "共享退避期内不访问上游");
    // MAX 合并：更短的截止不缩短窗口
    setFeedbackUpstreamRetryUntil(db, clock + 1_000);
    assert.equal(getFeedbackUpstreamRetryUntil(db), r.body.retry_at);
    // 窗口过后恢复
    clock = r.body.retry_at! + 1;
    assert.equal(getFeedbackUpstreamRetryUntil(db)! <= clock, true);
  }
  const recovered = stub();
  const ok = await submitFeedback({ db, syncClient: recovered.client, now: () => clock }, "bob", itemSibling, "wrong_attribution");
  assert.equal(ok.status, 201);
  assert.equal(recovered.calls.length, 1);
  db.close();
});

await test("P1-3 修复：429 / 瞬态截止按响应时刻计算（网络等待不扣减退避）；延迟 429 后其他账号仍受共享窗口约束；抢占事务内复核共享截止与 next_attempt_at", async () => {
  // A. 请求在途 1.5s 后收到要求等待 1s 的 429：持久化截止 = 发起 + 1.5s + 1s，而非发起 + 1s
  {
    const { db, itemDirect, itemSibling } = await scenario();
    let clock = now;
    const s = stub({ error: () => err(429, "RATE_LIMITED", { retryable: true, retryAfterMs: 1_000 }) });
    const slow = {
      ...s.client,
      async submitFeedback(payload: SyncFeedbackSubmitPayload) {
        clock += 1_500;
        return s.client.submitFeedback(payload);
      },
    };
    const r = await submitFeedback({ db, syncClient: slow, now: () => clock }, "alice", itemDirect, "useful");
    assert.equal(r.status, 429);
    if (r.status === 429) {
      assert.equal(r.body.retry_at, now + 2_500, "退避从响应时刻起算，不扣除请求在途时间");
      assert.equal(r.retryAfterSec, 1);
      assert.equal(r.body.feedback?.status, "retryable");
    }
    assert.equal(getFeedbackUpstreamRetryUntil(db), now + 2_500);
    // 发起 + 2s：按旧算法截止（+1s）已过，但真实窗口仍在 → 另一账号直接 429，不发生第二次上游调用
    clock = now + 2_000;
    const bypass = stub();
    const other = await submitFeedback({ db, syncClient: bypass.client, now: () => clock }, "bob", itemSibling, "noise");
    assert.equal(other.status, 429);
    if (other.status === 429) {
      assert.equal(other.body.code, "feedback_upstream_limited");
      assert.equal(other.body.retry_at, now + 2_500);
    }
    assert.equal(bypass.calls.length, 0, "共享窗口内不访问上游");
    // 窗口过后恢复
    clock = now + 2_501;
    const ok = await submitFeedback({ db, syncClient: bypass.client, now: () => clock }, "bob", itemSibling, "noise");
    assert.equal(ok.status, 201);
    assert.equal(bypass.calls.length, 1);
    db.close();
  }
  // B. 瞬态 503（无 Retry-After → 默认 2s）同样按响应时刻计算
  {
    const { db, itemDirect } = await scenario();
    let clock = now;
    const s = stub({ error: () => err(503, "GRAPH_UNAVAILABLE", { retryable: true }) });
    const slow = { ...s.client, async submitFeedback(payload: SyncFeedbackSubmitPayload) { clock += 1_500; return s.client.submitFeedback(payload); } };
    const r = await submitFeedback({ db, syncClient: slow, now: () => clock }, "alice", itemDirect, "useful");
    assert.equal(r.status, 503);
    if (r.status === 503) assert.equal(r.body.retry_at, now + 3_500);
    assert.equal(getFeedback(db, "alice", "ku_dir", "useful")?.next_attempt_at, now + 3_500);
    clock = now + 3_000;
    const early = await submitFeedback({ db, syncClient: s.client, now: () => clock }, "alice", itemDirect, "useful");
    assert.equal(early.status, 503);
    assert.equal(s.calls.length, 1, "按发起时刻会误判已到期；按响应时刻仍未到期，不访问上游");
    db.close();
  }
  // C. 抢占事务复核：预读到占位之间其他进程写入共享截止 → 占位被拒，429 回放且不访问上游
  {
    const { db, itemDirect } = await scenario();
    const s = stub();
    const racing = {
      ...s.client,
      isFeedbackSubmitAvailable: (t = now) => {
        setFeedbackUpstreamRetryUntil(db, t + 30_000);
        return true;
      },
    };
    const r = await submitFeedback({ db, syncClient: racing, now: () => now }, "alice", itemDirect, "useful");
    assert.equal(r.status, 429);
    if (r.status === 429) {
      assert.equal(r.body.code, "feedback_upstream_limited");
      assert.equal(r.body.retry_at, now + 30_000);
    }
    assert.equal(s.calls.length, 0, "占位被拒，不访问上游");
    assert.equal(getFeedback(db, "alice", "ku_dir", "useful"), null, "未创建记录");
    assert.equal(countRecentFeedbackAttempts(db, "alice", now).count, 0, "未登记尝试，不占用防刷配额");
    db.close();
  }
  // D. 抢占事务复核记录的 next_attempt_at：未到期不得再次占用，到期后可占用
  {
    const { db, itemDirect } = await scenario();
    const externalId = externalIdOf("alice", "ku_dir", "useful");
    const input = { userId: "alice", kuId: "ku_dir", label: "useful" as const, externalId, payload: "{}" };
    const first = claimFeedback(db, input, now);
    assert.equal(first.kind, "claimed");
    assert.equal(completeFeedback(db, { ...input, leaseToken: first.row.lease_token ?? "" }, { kind: "retryable", code: "feedback_unavailable", nextAttemptAt: now + 5_000 }, now), true);
    const pending = claimFeedback(db, input, now + 1_000);
    assert.equal(pending.kind, "state", "next_attempt_at 未到期：事务内拒绝再次占用");
    if (pending.kind === "state") assert.equal(pending.row.next_attempt_at, now + 5_000);
    assert.equal(countRecentFeedbackAttempts(db, "alice", now + 1_000).count, 1, "未登记新尝试");
    const after = claimFeedback(db, input, now + 5_001);
    assert.equal(after.kind, "claimed", "到期后可重新占用");
    assert.equal(countRecentFeedbackAttempts(db, "alice", now + 5_001).count, 2);
    db.close();
  }
});

await test("401 / 503 / 超时 / 无效 201 回执 → 503 feedback_unavailable（可重试），到期后重试沿用同一 external_id；路由缺失 → 503 retry_at = 冷却截止且不影响实体搜索", async () => {
  const { db, itemDirect } = await scenario();
  let clock = now;
  const transient: Array<[string, SyncClientError]> = [
    ["401", err(401, "UNAUTHORIZED")],
    ["503", err(503, "GRAPH_UNAVAILABLE", { retryable: true })],
    ["timeout", new SyncClientError("Sync API 网络异常: timeout", { status: 0, code: "NETWORK_ERROR", retryable: true })],
    ["invalid_201", new SyncClientError("Sync API 反馈响应无效", { status: 201, code: "INVALID_RESPONSE", retryable: true })],
  ];
  for (const [name, e] of transient) {
    const s = stub({ error: () => e });
    const r = await submitFeedback({ db, syncClient: s.client, now: () => clock }, "alice", itemDirect, "useful");
    assert.equal(r.status, 503, name);
    if (r.status === 503) {
      assert.equal(r.body.code, "feedback_unavailable", name);
      assert.equal(r.body.retry_at, clock + 2_000, `${name}: 默认 2s 后可重试`);
      assert.equal(r.body.feedback?.status, "retryable");
    }
    const row = getFeedback(db, "alice", "ku_dir", "useful")!;
    assert.equal(row.state, "retryable", name);
    assert.equal(row.lease_token, null, "租约已释放");
    // 未到期 → 503 回放且不访问上游；通道可用时这是真实的记录级退避 → 只约束本标签（label）
    const early = await submitFeedback({ db, syncClient: s.client, now: () => clock + 500 }, "alice", itemDirect, "useful");
    assert.equal(early.status, 503, name);
    if (early.status === 503) {
      assert.equal(early.body.scope, "label", `${name}: 记录级退避回放为 label`);
      assert.equal(early.body.retry_at, clock + 2_000);
    }
    assert.equal(s.calls.length, 1, `${name}: 未到期不访问上游`);
    // 到期后重试成功，external_id 不变
    const recovered = stub();
    clock += 2_001;
    const ok = await submitFeedback({ db, syncClient: recovered.client, now: () => clock }, "alice", itemDirect, "useful");
    assert.equal(ok.status, 201, name);
    assert.equal(recovered.calls[0]?.external_id, row.external_id, `${name}: 重试沿用同一 external_id`);
    // 为下一个用例清理：删除记录并重置时钟
    db.run("DELETE FROM user_item_feedback WHERE user_id = ?", "alice");
    db.run("DELETE FROM feedback_attempts WHERE user_id = ?", "alice");
    clock = now;
  }
  // 路由缺失：Sync 反馈组冷却，retry_at = 冷却截止；实体搜索组不受影响
  const coolingUntil = now + 600_000;
  const routeMissing = new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", now: () => now, fallbackCooldownMs: 600_000,
    fetchFn: async (input) => {
      const url = String(input);
      if (url.endsWith("/feedback")) return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ query: "q", items: [], count: 0, total: 0, limit: 8, offset: 0, has_more: false, corpus_version: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const r = await submitFeedback({ db, syncClient: routeMissing, now: () => now }, "alice", itemDirect, "noise");
  assert.equal(r.status, 503);
  if (r.status === 503) {
    assert.equal(r.body.code, "feedback_unavailable");
    assert.equal(r.body.retry_at, coolingUntil);
    assert.equal(r.body.scope, "service", "路由冷却：首次返回服务级作用域");
  }
  assert.equal(routeMissing.isFeedbackSubmitAvailable(now), false);
  assert.equal(routeMissing.isEntitySearchAvailable(now), true, "反馈路由缺失不影响实体搜索");
  await routeMissing.searchEntities({ q: "京东方" });
  assert.equal(routeMissing.isEntitySearchAvailable(now), true);
  // 冷却中再次提交（同标签、已有记录）：直接 503 且 retry_at 为冷却截止，不访问上游；
  // 作用域必须与首次一致为 service——通道在整个窗口内对所有标签都拒绝，不能因回落记录级回放而误标为 label
  const again = await submitFeedback({ db, syncClient: routeMissing, now: () => now + 1 }, "alice", itemDirect, "noise");
  assert.equal(again.status, 503);
  if (again.status === 503) {
    assert.equal(again.body.retry_at, coolingUntil);
    assert.equal(again.body.scope, "service", "同标签重放仍为服务级作用域");
    assert.equal(again.body.feedback?.status, "retryable");
  }
  const otherLabel = await submitFeedback({ db, syncClient: routeMissing, now: () => now + 2 }, "alice", itemDirect, "useful");
  assert.equal(otherLabel.status, 503);
  if (otherLabel.status === 503) {
    assert.equal(otherLabel.body.scope, "service");
    assert.equal(otherLabel.body.retry_at, coolingUntil, "三次截止完全相同");
  }
  db.close();
});

await test("非 Sync 错误（意外异常）→ 503 且租约释放为 retryable，不泄露细节", async () => {
  const { db, itemDirect } = await scenario();
  const s = stub();
  s.client.submitFeedback = async () => { throw new Error("ECONNRESET secret-internal-host"); };
  const r = await submitFeedback({ db, syncClient: s.client, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(r.status, 503);
  if (r.status === 503) {
    assert.equal(r.body.code, "feedback_unavailable");
    assert.equal(r.body.retry_at, now + 2_000);
    assert.ok(!JSON.stringify(r.body).includes("secret-internal-host"));
  }
  const row = getFeedback(db, "alice", "ku_dir", "useful")!;
  assert.equal(row.state, "retryable");
  assert.equal(row.lease_token, null);
  db.close();
});

// ─── 4. 防刷与存储 ───

await test("防刷：每用户任意 60 秒内最多 10 次真实上游尝试，第 11 次 429 feedback_rate_limited 且 retry_at = 最早一次 + 60s；他人不受影响；窗口滑动后恢复", async () => {
  const { db, boe, itemDirect, itemSibling } = await scenario();
  let clock = now;
  // 第三个可见 KU，供服务层触发第 11 次
  upsertEvent(db, {
    ku_id: "ku_third", event_type: "investment", summary: "对外投资", description: "投资",
    event_time: "2026-12-27T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
  }, now);
  upsertEventParticipant(db, "ku_third", { mention: "京东方A", entity_id: boe.id, role: "actor", resolved: true });
  const itemThird = upsertIntelligenceItem(db, { target_entity_id: boe.id, event_id: "ku_third", kind: "direct", title: "投资", summary: "投资", relevance_reason: "直连" }, now).id;
  const s = stub();
  const deps = { db, syncClient: s.client, now: () => clock };
  // 服务层 7 次（ku_dir / ku_sib 各 3 标签 + ku_third/noise），仓储层 3 次 → 共 10 次
  for (const itemId of [itemDirect, itemSibling]) {
    for (const label of FEEDBACK_LABELS) {
      const r = await submitFeedback(deps, "alice", itemId, label);
      assert.equal(r.status, 201, `${itemId}/${label}`);
      clock += 1_000;
    }
  }
  assert.equal((await submitFeedback(deps, "alice", itemThird, "noise")).status, 201);
  clock += 1_000;
  // 其余尝试直接经仓储占位（ku_id 外键要求事件存在）
  for (const ku of ["ku_x1", "ku_x2", "ku_x3", "ku_x9"]) {
    upsertEvent(db, {
      ku_id: ku, event_type: "investment", summary: "占位事件", description: "占位",
      event_time: "2026-12-26T00:00:00Z", published_at: null, cluster_id: null, source_name: null, source_url: null, payload: null,
    }, now);
  }
  for (const ku of ["ku_x1", "ku_x2", "ku_x3"]) {
    const c = claimFeedback(db, { userId: "alice", kuId: ku, label: "useful", externalId: externalIdOf("alice", ku, "useful"), payload: "{}" }, clock);
    assert.equal(c.kind, "claimed");
    clock += 1_000;
  }
  assert.equal(countRecentFeedbackAttempts(db, "alice", clock).count, FEEDBACK_RATE_MAX_ATTEMPTS);
  const upstreamCalls = s.calls.length;
  // 第 11 次：服务层 429 feedback_rate_limited，retry_at = 最早一次 + 60s，不访问上游、不占位
  const eleventh = await submitFeedback(deps, "alice", itemThird, "useful");
  assert.equal(eleventh.status, 429);
  if (eleventh.status === 429) {
    assert.equal(eleventh.body.code, "feedback_rate_limited");
    assert.equal(eleventh.body.scope, "user", "用户级防刷：作用域 user，跨标签生效");
    assert.equal(eleventh.body.retry_at, now + FEEDBACK_RATE_WINDOW_MS);
    assert.equal(eleventh.retryAfterSec, Math.ceil((now + FEEDBACK_RATE_WINDOW_MS - clock) / 1000));
  }
  assert.equal(s.calls.length, upstreamCalls, "限流不访问上游");
  assert.equal(getFeedback(db, "alice", "ku_third", "useful"), null, "限流不占位");
  // 已成功记录按回放返回，不受限流影响
  const replay = await submitFeedback(deps, "alice", itemDirect, "useful");
  assert.equal(replay.status, 200);
  // 其他用户不受影响
  const bobOk = await submitFeedback(deps, "bob", itemDirect, "useful");
  assert.equal(bobOk.status, 201);
  // 最早几次滑出窗口后恢复（此时窗口内只剩 9 次，可再占一次）
  clock = now + FEEDBACK_RATE_WINDOW_MS + 1;
  assert.equal(countRecentFeedbackAttempts(db, "alice", clock).count, FEEDBACK_RATE_MAX_ATTEMPTS - 1);
  const afterWindow = claimFeedback(db, { userId: "alice", kuId: "ku_x9", label: "noise", externalId: externalIdOf("alice", "ku_x9", "noise"), payload: "{}" }, clock);
  assert.equal(afterWindow.kind, "claimed");
  db.close();
});

await test("存储异常 → 503 feedback_storage_error；用户标识格式异常 → 503 不访问上游；未配置 Sync → 503 feedback_unavailable", async () => {
  const { db, boe, itemDirect } = await scenario();
  const s = stub();
  // 可见性通过（有关注记录），但会话用户 ID 不符合安全格式 → 本地拒绝，不访问上游、不占位
  const weirdId = "bad user id with spaces and 中文";
  insertWatch(db, weirdId, boe.id, { notify_direct: true, notify_indirect: true }, now);
  const weird = await submitFeedback({ db, syncClient: s.client, now: () => now }, weirdId, itemDirect, "useful");
  assert.equal(weird.status, 503);
  if (weird.status === 503) assert.equal(weird.body.code, "feedback_unavailable");
  assert.equal(s.calls.length, 0);
  assert.equal(getFeedback(db, weirdId, "ku_dir", "useful"), null, "身份格式异常不占位");
  const unconfigured = await submitFeedback({ db, syncClient: null, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(unconfigured.status, 503);
  if (unconfigured.status === 503) {
    assert.equal(unconfigured.body.code, "feedback_unavailable");
    assert.equal(unconfigured.body.retry_at, null);
  }
  const disabled = await submitFeedback({ db, syncClient: { isConfigured: () => false }, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(disabled.status, 503);
  assert.equal(getFeedback(db, "alice", "ku_dir", "useful"), null, "未配置时不占位");
  // 数据库不可用 → storage_error
  db.close();
  const broken = await submitFeedback({ db, syncClient: s.client, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(broken.status, 503);
  if (broken.status === 503) assert.equal(broken.body.code, "feedback_storage_error");
  assert.equal(feedbackForKus(db, "alice", ["ku_dir"]).size, 0, "回显读失败按无记录处理");
});

// ─── 5. 回显与 HTTP 契约 ───

// ─── 复核 P2：可重试错误体的作用域 ───

await test("P2 复核修复：错误体 scope——409 租约与记录级瞬态 503 为 label（同卡其他标签仍可独立提交）；路由冷却为 service；无截止错误不带 scope", async () => {
  const { db, itemDirect } = await scenario();
  const alice = (s: ReturnType<typeof stub>, clock = now) => ({ db, syncClient: s.client, now: () => clock });

  // 409 发送中：租约只属于本用户该 KU 该标签 → label；同卡其他标签不受影响
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = stub({ respond: async (_p, call) => { if (call === 1) await gate; return ok201(); } });
  const first = submitFeedback(alice(slow), "alice", itemDirect, "useful");
  await new Promise((r) => setImmediate(r));
  const sending = await submitFeedback(alice(slow), "alice", itemDirect, "useful");
  assert.equal(sending.status, 409);
  if (sending.status === 409) {
    assert.equal(sending.body.code, "feedback_sending");
    assert.equal(sending.body.scope, "label");
    assert.equal(sending.body.retry_at, now + FEEDBACK_LEASE_MS);
  }
  const noiseWhileSending = await submitFeedback(alice(slow), "alice", itemDirect, "noise");
  assert.equal(noiseWhileSending.status, 201, "另一标签可独立提交");
  release();
  assert.equal((await first).status, 201);
  assert.equal(slow.calls.length, 2);

  // 记录级瞬态 503（上游 503，桩抛 SyncClientError）：只约束本条记录 → label；同卡另一标签、另一用户同标签都不受影响
  const transient = stub({ respond: async (_p, call) => (call === 1 ? new Response("{}", { status: 503, headers: { "Content-Type": "application/json" } }) : ok201()) });
  const outdated = await submitFeedback(alice(transient), "alice", itemDirect, "wrong_attribution");
  assert.equal(outdated.status, 503);
  if (outdated.status === 503) {
    assert.equal(outdated.body.code, "feedback_unavailable");
    assert.equal(outdated.body.scope, "label");
    assert.equal(outdated.body.retry_at, now + 2_000, "缺省瞬态退避 2s");
  }
  const outdatedReplay = await submitFeedback(alice(transient), "alice", itemDirect, "wrong_attribution");
  assert.equal(outdatedReplay.status, 503, "记录未到期回放 503");
  if (outdatedReplay.status === 503) assert.equal(outdatedReplay.body.scope, "label", "记录级回放仍是 label 作用域");
  assert.equal(transient.calls.length, 1, "回放不访问上游");
  const bobWrong = await submitFeedback(alice(transient), "bob", itemDirect, "wrong_attribution");
  assert.equal(bobWrong.status, 201, "另一用户同标签不受记录级截止约束");
  assert.equal(transient.calls.length, 2);
  // 记录级退避期间通道进入路由冷却：同标签回放的有效截止是服务级冷却 → service，且 retry_at 取较晚者，不访问上游
  transient.coolingUntil = now + 45_000;
  const coolingReplay = await submitFeedback(alice(transient), "alice", itemDirect, "wrong_attribution");
  assert.equal(coolingReplay.status, 503);
  if (coolingReplay.status === 503) {
    assert.equal(coolingReplay.body.code, "feedback_unavailable");
    assert.equal(coolingReplay.body.scope, "service", "通道冷却中回放记录级退避 → 服务级作用域");
    assert.equal(coolingReplay.body.retry_at, now + 45_000, "截止取记录退避与通道冷却的较晚者");
  }
  assert.equal(transient.calls.length, 2, "冷却回放不访问上游");
  // 冷却结束后同标签回放回到记录级语义（记录退避也已到期 → 重新占位并成功）
  transient.coolingUntil = 0;
  const afterCooling = await submitFeedback({ db, syncClient: transient.client, now: () => now + 60_000 }, "alice", itemDirect, "wrong_attribution");
  assert.equal(afterCooling.status, 201);
  assert.equal(transient.calls.length, 3);

  // 路由冷却：反馈通道级 → service
  const cooling = stub({ coolingUntil: now + 45_000 });
  const cooled = await submitFeedback(alice(cooling), "bob", itemDirect, "noise");
  assert.equal(cooled.status, 503);
  if (cooled.status === 503) {
    assert.equal(cooled.body.code, "feedback_unavailable");
    assert.equal(cooled.body.scope, "service");
    assert.equal(cooled.body.retry_at, now + 45_000);
  }
  assert.equal(cooling.calls.length, 0);

  // 无截止的错误不带 scope：未配置（retry_at null，bob/noise 刚才在冷却阶段未占位）、不可见条目 404、存储异常 503
  const unconfigured = await submitFeedback({ db, syncClient: null, now: () => now }, "bob", itemDirect, "noise");
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.body.retry_at, null);
  assert.equal("scope" in unconfigured.body, false);
  const invisible = await submitFeedback(alice(stub()), "carol", itemDirect, "useful");
  assert.equal(invisible.status, 404);
  assert.equal("scope" in invisible.body, false);
  const { db: broken } = await scenario();
  broken.close();
  const storage = await submitFeedback({ db: broken, syncClient: null, now: () => now }, "alice", itemDirect, "useful");
  assert.equal(storage.status, 503);
  assert.equal(storage.body.code, "feedback_storage_error");
  assert.equal("scope" in storage.body, false);
  db.close();
});

// ─── 复核 P2（73d45ea）：记录退避 / 租约与路由冷却重叠时的作用域与截止 ───

/** 路由缺失一次后冷却 fallbackMs 的真实 Sync 客户端；冷却结束后 /feedback 恢复 201，其余路由返回空搜索结果 */
function routeMissingClient(clock: () => number, fallbackMs: number): { client: IntelligenceSyncClient; feedbackCalls: () => number } {
  let coolingUntil = 0;
  let calls = 0;
  const client = new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", apiKey: "k", now: clock, fallbackCooldownMs: fallbackMs,
    fetchFn: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/feedback")) {
        calls += 1;
        if (coolingUntil === 0) {
          coolingUntil = clock() + fallbackMs;
          return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } });
        }
        const sent = JSON.parse(String(init?.body ?? "{}")) as { ku_id: string; label: string };
        return new Response(JSON.stringify({ feedback_id: "fb_ok", ku_id: sent.ku_id, label: sent.label, status: "pending", deduplicated: false, created_at: "2026-12-30T08:00:00Z" }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ query: "q", items: [], count: 0, total: 0, limit: 8, offset: 0, has_more: false, corpus_version: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  return { client, feedbackCalls: () => calls };
}

await test("复核 P2：记录退避 25s 与路由冷却 5s 重叠——噪音重放为 service / 通道截止 5s 且投影保留 25s；冷却结束后其他标签可提交、噪音仍是 label / 25s；租约 10s 与路由冷却 30s 重叠 → 409 service 带通道截止，租约过期后恢复 503 service，在途请求仍结算 201", async () => {
  const { db, itemDirect } = await scenario();
  let clock = now;

  // 1. 噪音标签先遇到普通 503 → 记录级 25s 退避（label）
  const transient = stub({ error: () => err(503, "UPSTREAM_UNAVAILABLE", { retryable: true, retryAfterMs: 25_000 }) });
  const noiseFirst = await submitFeedback({ db, syncClient: transient.client, now: () => clock }, "alice", itemDirect, "noise");
  assert.equal(noiseFirst.status, 503);
  if (noiseFirst.status === 503) {
    assert.equal(noiseFirst.body.scope, "label");
    assert.equal(noiseFirst.body.retry_at, now + 25_000);
  }
  // 2. 另一标签随后遇到路由缺失 → 通道冷却 5s（service）
  const route = routeMissingClient(() => clock, 5_000);
  const coolUntil = now + 5_000;
  const routeHit = await submitFeedback({ db, syncClient: route.client, now: () => clock }, "alice", itemDirect, "wrong_attribution");
  assert.equal(routeHit.status, 503);
  if (routeHit.status === 503) {
    assert.equal(routeHit.body.scope, "service");
    assert.equal(routeHit.body.retry_at, coolUntil);
  }
  const callsAfterHit = route.feedbackCalls();
  // 3. 重叠期：噪音重放 → 顶层只表述通道窗口（service / 5s），记录自己的 25s 退避通过投影保留
  clock = now + 1_000;
  const replayNoise = await submitFeedback({ db, syncClient: route.client, now: () => clock }, "alice", itemDirect, "noise");
  assert.equal(replayNoise.status, 503);
  if (replayNoise.status === 503) {
    assert.equal(replayNoise.body.scope, "service", "通道冷却中重放：共享窗口约束所有标签");
    assert.equal(replayNoise.body.retry_at, coolUntil, "顶层截止只表述通道窗口，不得把 25s 记录退避当作服务级截止");
    assert.equal(replayNoise.retryAfterSec, 4);
    assert.deepEqual(replayNoise.body.feedback, { label: "noise", status: "retryable", retry_at: now + 25_000, code: "feedback_unavailable" }, "记录退避经投影保留");
  }
  const otherPending = await submitFeedback({ db, syncClient: route.client, now: () => clock }, "alice", itemDirect, "useful");
  assert.equal(otherPending.status, 503);
  if (otherPending.status === 503) {
    assert.equal(otherPending.body.scope, "service");
    assert.equal(otherPending.body.retry_at, coolUntil, "其他标签只受共享截止限制");
  }
  assert.equal(route.feedbackCalls(), callsAfterHit, "冷却期内的回放不访问上游");
  // 4. 通道冷却结束（5.5s）：另一标签已可成功提交，早于噪音的 25s 退避
  clock = now + 5_500;
  const otherOk = await submitFeedback({ db, syncClient: route.client, now: () => clock }, "alice", itemDirect, "useful");
  assert.equal(otherOk.status, 201, "冷却结束后其他标签立即可提交");
  assert.equal(route.feedbackCalls(), callsAfterHit + 1);
  // 噪音仍是真正的记录级退避：label / 25s，不访问上游
  const noiseStillPending = await submitFeedback({ db, syncClient: route.client, now: () => clock }, "alice", itemDirect, "noise");
  assert.equal(noiseStillPending.status, 503);
  if (noiseStillPending.status === 503) {
    assert.equal(noiseStillPending.body.scope, "label", "通道可用后恢复记录级作用域");
    assert.equal(noiseStillPending.body.retry_at, now + 25_000);
  }
  assert.equal(route.feedbackCalls(), callsAfterHit + 1, "记录退避未到期不访问上游");
  // 25s 后噪音重试成功
  clock = now + 25_500;
  const noiseOk = await submitFeedback({ db, syncClient: route.client, now: () => clock }, "alice", itemDirect, "noise");
  assert.equal(noiseOk.status, 201);
  assert.equal(route.feedbackCalls(), callsAfterHit + 2);

  // 5. 发送租约（10s）与路由冷却（30s）重叠：另一标签确认通道仍冷却 30s
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = stub({ respond: async () => { await gate; return ok201(); } });
  const inflight = submitFeedback({ db, syncClient: slow.client, now: () => now }, "bob", itemDirect, "useful");
  await new Promise((r) => setImmediate(r));
  const route30 = routeMissingClient(() => now, 30_000);
  const cool30 = now + 30_000;
  const hit30 = await submitFeedback({ db, syncClient: route30.client, now: () => now + 100 }, "bob", itemDirect, "wrong_attribution");
  assert.equal(hit30.status, 503);
  if (hit30.status === 503) {
    assert.equal(hit30.body.scope, "service");
    assert.equal(hit30.body.retry_at, cool30);
  }
  // 重放发送中的标签：409 仍表示现有租约，但顶层截止为通道窗口（service / 30s），投影保留租约截止
  const replaySending = await submitFeedback({ db, syncClient: route30.client, now: () => now + 200 }, "bob", itemDirect, "useful");
  assert.equal(replaySending.status, 409);
  if (replaySending.status === 409) {
    assert.equal(replaySending.body.code, "feedback_sending");
    assert.equal(replaySending.body.scope, "service", "通道冷却中：其他标签同样受共享截止限制");
    assert.equal(replaySending.body.retry_at, cool30, "传递实际的通道截止");
    assert.deepEqual(replaySending.body.feedback, { label: "useful", status: "sending", retry_at: now + FEEDBACK_LEASE_MS, code: null }, "投影保留发送中租约");
  }
  assert.equal(slow.calls.length, 1, "重放期间没有额外上游提交");
  // 租约过期后（冷却仍在）再提交 → 503 service / 冷却截止
  const afterLease = await submitFeedback({ db, syncClient: route30.client, now: () => now + FEEDBACK_LEASE_MS + 500 }, "bob", itemDirect, "useful");
  assert.equal(afterLease.status, 503);
  if (afterLease.status === 503) {
    assert.equal(afterLease.body.scope, "service");
    assert.equal(afterLease.body.retry_at, cool30);
  }
  // 原在途请求仍可正常结算为 201
  release();
  assert.equal((await inflight).status, 201);
  assert.equal(getFeedback(db, "bob", "ku_dir", "useful")?.state, "sent");
  db.close();
});

// ─── 复核 P2（b5f9bf2）：上游 429 共享退避与通道路由冷却重叠时的顶层截止 ───

/**
 * 同一真实 Sync 客户端：第 1 次 /feedback 在闸门 A 放开后返回上游 429（Retry-After），第 2 次在闸门 B 放开后返回路由 404
 * （进入 fallbackMs 冷却），之后 201。两次请求同时在途，模拟"先 429 再 404"的并发时序
 */
function overlapClient(clock: () => number, fallbackMs: number, retryAfterMs: number): {
  client: IntelligenceSyncClient; calls: () => number; releaseA: () => void; releaseB: () => void;
} {
  let calls = 0;
  let releaseA!: () => void;
  let releaseB!: () => void;
  const gateA = new Promise<void>((r) => { releaseA = r; });
  const gateB = new Promise<void>((r) => { releaseB = r; });
  const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const client = new IntelligenceSyncClient({
    enabled: true, baseUrl: "https://kg.test.local/api/sync/v1", apiKey: "k", now: clock, fallbackCooldownMs: fallbackMs,
    fetchFn: async (input, init) => {
      if (!String(input).endsWith("/feedback")) return json({ query: "q", items: [], count: 0, total: 0, limit: 8, offset: 0, has_more: false, corpus_version: 1 }, 200);
      calls += 1;
      if (calls === 1) {
        await gateA;
        return json({ code: "RATE_LIMITED" }, 429, { "Retry-After": String(Math.round(retryAfterMs / 1000)) });
      }
      if (calls === 2) {
        await gateB;
        return json({ detail: "Not Found" }, 404);
      }
      const sent = JSON.parse(String(init?.body ?? "{}")) as { ku_id: string; label: string };
      return json({ feedback_id: "fb_ok", ku_id: sent.ku_id, label: sent.label, status: "pending", deduplicated: false, created_at: "2026-12-30T08:00:00Z" }, 201);
    },
  });
  return { client, calls: () => calls, releaseA, releaseB };
}

await test("复核 P2：上游 429 与通道路由冷却重叠——两种先后顺序下，429 记录回放、无记录标签与即时路由 503 的顶层截止都取两者较晚者；较短一方到期后仍按较晚一方拒绝；记录投影保留自身退避", async () => {
  // 顺序 A：先 429（2s）后路由 404（冷却 10s）；顺序 B：先 429（10s）后路由 404（冷却 2s）
  for (const c of [
    { name: "429 2s → 冷却 10s", retryMs: 2_000, coolingMs: 10_000, shortMs: 2_000 },
    { name: "429 10s → 冷却 2s", retryMs: 10_000, coolingMs: 2_000, shortMs: 2_000 },
  ] as const) {
    const { db, itemDirect } = await scenario();
    let clock = now;
    const sync = overlapClient(() => clock, c.coolingMs, c.retryMs);
    const deps = { db, syncClient: sync.client, now: () => clock };
    const later = now + Math.max(c.retryMs, c.coolingMs);

    // 1+2. 两个不同标签的反馈同时在途：先结算上游 429，再结算路由 404（进入通道冷却）
    const inFlightLimited = submitFeedback(deps, "alice", itemDirect, "useful");
    const inFlightRouted = submitFeedback(deps, "alice", itemDirect, "wrong_attribution");
    for (let i = 0; i < 50 && sync.calls() < 2; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(sync.calls(), 2, `${c.name}：两条请求都已到达模拟上游（第二条未被本地共享 429 拦截）`);
    sync.releaseA();
    const limited = await inFlightLimited;
    assert.equal(limited.status, 429, c.name);
    if (limited.status === 429) {
      assert.equal(limited.body.code, "feedback_upstream_limited");
      assert.equal(limited.body.scope, "service");
      assert.equal(limited.body.retry_at, now + c.retryMs, `${c.name}：首次 429 的截止（此刻还没有通道冷却）`);
      assert.equal(limited.body.feedback?.status, "retryable");
    }
    // 即时路由失败：503 service，顶层截止 = max(429 窗口, 冷却)（之前只告知冷却）
    sync.releaseB();
    const routed = await inFlightRouted;
    assert.equal(routed.status, 503, c.name);
    if (routed.status === 503) {
      assert.equal(routed.body.code, "feedback_unavailable");
      assert.equal(routed.body.scope, "service");
      assert.equal(routed.body.retry_at, later, `${c.name}：即时路由失败须反映仍在生效的上游 429`);
    }
    assert.equal(sync.calls(), 2, "两次模拟上游请求");
    const row = getFeedback(db, "alice", "ku_dir", "wrong_attribution")!;
    assert.equal(row.state, "retryable");

    // 3. 第 1 毫秒：回放 429 记录（已存在记录的标签）→ 顶层截止为较晚者，投影保留记录自身截止
    clock = now + 1;
    const replayLimited = await submitFeedback(deps, "alice", itemDirect, "useful");
    assert.equal(replayLimited.status, 429, c.name);
    if (replayLimited.status === 429) {
      assert.equal(replayLimited.body.scope, "service");
      assert.equal(replayLimited.body.retry_at, later, `${c.name}：429 记录回放不得只给 429 窗口`);
      assert.equal(replayLimited.body.feedback?.status, "retryable");
      assert.equal(replayLimited.body.feedback?.retry_at, now + c.retryMs, `${c.name}：投影保留记录自身的退避（不含通道冷却）`);
    }
    // 4. 回放路由失败记录（顺序 B 下 429 窗口更长）→ 同样取较晚者
    const replayRouted = await submitFeedback(deps, "alice", itemDirect, "wrong_attribution");
    assert.equal(replayRouted.status, 503, c.name);
    if (replayRouted.status === 503) {
      assert.equal(replayRouted.body.scope, "service");
      assert.equal(replayRouted.body.retry_at, later, `${c.name}：记录级瞬态回放在 429 窗口内须反映服务级限制`);
    }
    // 5. 没有反馈记录的标签 → 429 service / 较晚者
    const noRecord = await submitFeedback(deps, "alice", itemDirect, "noise");
    assert.equal(noRecord.status, 429, c.name);
    if (noRecord.status === 429) {
      assert.equal(noRecord.body.code, "feedback_upstream_limited");
      assert.equal(noRecord.body.scope, "service");
      assert.equal(noRecord.body.retry_at, later, `${c.name}：公共 429 检查不得先于路由冷却返回过早截止`);
    }
    assert.equal(sync.calls(), 2, "回放与本地拒绝都不访问上游");

    // 6. 较短一方到期后（2.5s）：所有标签仍按较晚一方的截止被拒绝，不会提前放行后二次失败
    clock = now + c.shortMs + 500;
    for (const label of ["useful", "wrong_attribution", "noise"] as const) {
      const still = await submitFeedback(deps, "alice", itemDirect, label);
      assert.equal(still.status === 429 || still.status === 503, true, `${c.name}：${label} 在 ${c.shortMs + 500}ms 仍被拒绝`);
      assert.equal(still.body.scope, "service", `${c.name}：${label}`);
      assert.equal(still.body.retry_at, later, `${c.name}：${label} 截止仍为较晚者`);
    }
    assert.equal(sync.calls(), 2);

    // 7. 较晚一方到期后：有用标签重试成功
    clock = later + 500;
    const recovered = await submitFeedback(deps, "alice", itemDirect, "useful");
    assert.equal(recovered.status, 201, c.name);
    assert.equal(sync.calls(), 3);
    db.close();
  }
});

// ─── 复核 P2（87a80ce）：省略可选冷却查询方法的前反馈客户端在普通上游错误时不得抛异常 ───

await test("复核 P2：只实现 isConfigured + submitFeedback 的最小客户端——上游 429 / 普通 503 / 404 KU_NOT_FOUND / 路由缺失都返回结构化响应（按无通道路由冷却处理）；带冷却查询方法的客户端仍遵循服务截止", async () => {
  const { db, itemDirect } = await scenario();
  let clock = now;
  /** 入口公开依赖类型允许的最小客户端：没有 isFeedbackSubmitAvailable / getFeedbackSubmitFallbackUntil */
  const minimalClient = (error: () => SyncClientError): FeedbackClientLike => ({
    isConfigured: () => true,
    async submitFeedback() { throw error(); },
  });
  const depsFor = (client: FeedbackClientLike) => ({ db, syncClient: client, now: () => clock });

  // 上游 429 → 429 service（服务级共享退避，retry_at 按响应时刻 + retryAfterMs）
  const limited = await submitFeedback(depsFor(minimalClient(() => err(429, "RATE_LIMITED", { retryable: true, retryAfterMs: 3_000 }))), "alice", itemDirect, "useful");
  assert.equal(limited.status, 429);
  if (limited.status === 429) {
    assert.equal(limited.body.code, "feedback_upstream_limited");
    assert.equal(limited.body.scope, "service");
    assert.equal(limited.body.retry_at, now + 3_000);
    assert.equal(limited.body.feedback?.status, "retryable");
  }
  assert.equal(getFeedbackUpstreamRetryUntil(db), now + 3_000, "最小客户端的 429 同样写入服务级共享退避");
  // 共享窗口内其他标签：本地 429，不访问最小客户端
  const shared = await submitFeedback(depsFor(minimalClient(() => { throw new Error("共享退避期内不得访问上游"); })), "bob", itemDirect, "noise");
  assert.equal(shared.status, 429);
  if (shared.status === 429) {
    assert.equal(shared.body.code, "feedback_upstream_limited");
    assert.equal(shared.body.retry_at, now + 3_000);
  }

  // 普通 503（共享窗口已过）→ 503 label，记录级 2s 退避
  clock = now + 3_500;
  const transient = await submitFeedback(depsFor(minimalClient(() => err(503, "UPSTREAM_UNAVAILABLE", { retryable: true }))), "alice", itemDirect, "noise");
  assert.equal(transient.status, 503);
  if (transient.status === 503) {
    assert.equal(transient.body.code, "feedback_unavailable");
    assert.equal(transient.body.scope, "label", "没有服务级限制时只约束本标签");
    assert.equal(transient.body.retry_at, clock + 2_000);
  }
  // 同卡其他标签不受这条记录级退避约束（走另一条最小客户端，直接成功）
  const otherOk = await submitFeedback(
    depsFor({ isConfigured: () => true, async submitFeedback() { return { feedback_id: "fb_min", ku_id: "ku_dir", entity_id: null, cluster_id: null, label: "useful", status: "pending", deduplicated: false, created_at: "2026-12-30T08:00:00Z" }; } }),
    "bob", itemDirect, "useful",
  );
  assert.equal(otherOk.status, 201);

  // 业务 404 KU_NOT_FOUND → 404 feedback_ku_not_found（永久拒绝，无截止）
  const kuNotFound = await submitFeedback(depsFor(minimalClient(() => err(404, "KU_NOT_FOUND"))), "alice", itemDirect, "wrong_attribution");
  assert.equal(kuNotFound.status, 404);
  if (kuNotFound.status === 404) {
    assert.equal(kuNotFound.body.code, "feedback_ku_not_found");
    assert.equal(kuNotFound.body.retry_at, null);
    assert.equal("scope" in kuNotFound.body, false);
  }
  // 再点回放：不再访问客户端
  const kuReplay = await submitFeedback(depsFor(minimalClient(() => { throw new Error("永久拒绝回放不得访问上游"); })), "alice", itemDirect, "wrong_attribution");
  assert.equal(kuReplay.status, 404);
  if (kuReplay.status === 404) assert.equal(kuReplay.body.code, "feedback_ku_not_found");

  // 路由缺失：最小客户端没有冷却查询方法 → 按无通道路由冷却处理，返回无截止的 503，不抛异常
  const routeMissing = await submitFeedback(depsFor(minimalClient(() => err(404, "NOT_FOUND", { isRouteMissing: true }))), "bob", itemDirect, "wrong_attribution");
  assert.equal(routeMissing.status, 503);
  if (routeMissing.status === 503) {
    assert.equal(routeMissing.body.code, "feedback_unavailable");
    assert.equal(routeMissing.body.retry_at, null, "无法得知冷却截止时不编造截止");
    assert.equal("scope" in routeMissing.body, false);
  }

  // 对照：同时带可用性与冷却查询方法的客户端（与真实 Sync 客户端一致），路由缺失仍按冷却截止返回 service（服务截止与标签隔离行为不变）
  clock = now + 10_000; // 共享 429 窗口（3s）与噪音的记录退避（5.5s）都已到期
  const coolUntil = clock + 60_000;
  let coolingCalls = 0;
  let channelCooling = false; // 路由缺失后通道进入冷却，与真实客户端的状态翻转一致
  const withCooling: FeedbackClientLike = {
    isConfigured: () => true,
    isFeedbackSubmitAvailable: () => !channelCooling,
    getFeedbackSubmitFallbackUntil: () => (channelCooling ? coolUntil : 0),
    async submitFeedback() { coolingCalls += 1; channelCooling = true; throw err(404, "NOT_FOUND", { isRouteMissing: true }); },
  };
  const routed = await submitFeedback(depsFor(withCooling), "alice", itemDirect, "noise");
  assert.equal(routed.status, 503);
  if (routed.status === 503) {
    assert.equal(routed.body.scope, "service");
    assert.equal(routed.body.retry_at, coolUntil);
  }
  // 冷却期内同标签回放与其他标签都按服务截止拒绝，且不再访问客户端
  clock = now + 10_001;
  const routedReplay = await submitFeedback(depsFor(withCooling), "alice", itemDirect, "noise");
  assert.equal(routedReplay.status, 503);
  if (routedReplay.status === 503) {
    assert.equal(routedReplay.body.scope, "service");
    assert.equal(routedReplay.body.retry_at, coolUntil);
  }
  const otherCooling = await submitFeedback(depsFor(withCooling), "alice", itemDirect, "useful");
  assert.equal(otherCooling.status, 503);
  if (otherCooling.status === 503) {
    assert.equal(otherCooling.body.scope, "service");
    assert.equal(otherCooling.body.retry_at, coolUntil);
  }
  assert.equal(coolingCalls, 1);
  db.close();
});

await test("情报流 / 证据回显当前用户反馈；他人不可见；无效标签判定", async () => {
  const { db, itemDirect } = await scenario();
  const s = stub();
  await submitFeedback({ db, syncClient: s.client, now: () => now }, "alice", itemDirect, "wrong_attribution");
  const feed = getFeed(db, "alice", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in feed);
  assert.deepEqual(feed.response.items.find((i) => i.id === itemDirect)?.feedback, [{ label: "wrong_attribution", status: "sent", retry_at: null, code: null }]);
  const bobFeed = getFeed(db, "bob", DEFAULT_INTELLIGENCE_CONFIG, { kind: null, unreadOnly: false, cursor: null, limit: 20 });
  assert.ok("response" in bobFeed);
  assert.deepEqual(bobFeed.response.items.find((i) => i.id === itemDirect)?.feedback, []);
  const evidence = getEvidence(db, "alice", itemDirect, DEFAULT_INTELLIGENCE_CONFIG);
  assert.ok("evidence" in evidence);
  assert.deepEqual(evidence.evidence.item.feedback?.map((f) => f.label), ["wrong_attribution"]);
  assert.deepEqual(isFeedbackLabel("useful"), true);
  assert.deepEqual(isFeedbackLabel("great"), false);
  assert.deepEqual(isFeedbackLabel(null), false);
  db.close();
});

function mockReq(method: string, url: string, body?: string | Buffer, contentType = "application/json"): IncomingMessage {
  const stream = Readable.from(body ? [Buffer.isBuffer(body) ? body : Buffer.from(body)] : []);
  return Object.assign(stream, { method, url, headers: contentType ? { "content-type": contentType } : {} }) as unknown as IncomingMessage;
}

function mockRes() {
  let code = 0;
  let body = "";
  let headers: Record<string, string> = {};
  const res = {
    writeHead(s: number, h?: Record<string, string>) { code = s; headers = h ?? {}; return this; },
    end(chunk?: string | Buffer) { if (chunk) body += String(chunk); },
  } as unknown as ServerResponse;
  return { res, status: () => code, json: () => JSON.parse(body || "{}") as Record<string, unknown>, headers: () => headers, text: () => body };
}

await test("HTTP：POST /api/account/feed/:id/feedback — 415 / 413 / 400 校验、Retry-After 头、成功 201 与回放 200、无计费字段", async () => {
  const { db, itemDirect } = await scenario();
  const s = stub();
  const mod: IntelligenceModule = {
    enabled: true, available: true, config: DEFAULT_INTELLIGENCE_CONFIG, db, gateway: null, scheduler: null, message: "",
    syncClient: s.client as unknown as IntelligenceModule["syncClient"],
  };
  const call = async (method: string, url: string, body?: string | Buffer, contentType?: string, userId = "alice") => {
    const r = mockRes();
    const handled = await handleIntelligenceRequest(mockReq(method, url, body, contentType), r.res, userId, mod);
    return { handled, status: r.status(), json: r.json(), headers: r.headers(), text: r.text() };
  };
  const url = `/api/account/feed/${encodeURIComponent(itemDirect)}/feedback`;
  // 校验：不访问上游
  assert.deepEqual([(await call("POST", url, JSON.stringify({ label: "useful" }), "text/plain")).status, s.calls.length], [415, 0]);
  assert.equal((await call("POST", url, JSON.stringify({ label: "useful", pad: "x".repeat(300) }))).status, 413);
  for (const bad of ["", "{}", "[]", "null", "{bad json", JSON.stringify({ label: "great" }), JSON.stringify({ label: "useful", extra: 1 }), JSON.stringify({ label: 7 }), JSON.stringify({ other: "useful" })]) {
    const r = await call("POST", url, bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.code, "invalid_label");
  }
  assert.equal((await call("POST", "/api/account/feed/%E0%A4%A/feedback", JSON.stringify({ label: "useful" }))).status, 400, "无效 ID 编码");
  assert.equal((await call("POST", "/api/account/feed/%E0%A4%A/feedback", JSON.stringify({ label: "useful" }))).json.code, "invalid_item_id");
  assert.equal((await call("GET", url)).handled, false, "只接受 POST（其他方法不由 intelligence 路由处理）");
  assert.equal(s.calls.length, 0, "校验阶段不访问上游");
  // 他人：404
  const stranger = await call("POST", url, JSON.stringify({ label: "useful" }), undefined, "carol");
  assert.equal(stranger.status, 404);
  assert.equal(stranger.json.code, "not_found");
  // 成功 201：无 Retry-After；响应不含 external_id / 上游 ID / 凭据
  const ok = await call("POST", url, JSON.stringify({ label: "useful" }));
  assert.equal(ok.status, 201);
  assert.equal(ok.headers["Retry-After"], undefined);
  assert.deepEqual(ok.json, { feedback: { label: "useful", status: "sent", retry_at: null, code: null } });
  for (const secret of ["external_id", "ft:v1:", "fb_upstream_1", "Bearer", "secret"]) assert.ok(!ok.text.includes(secret), `响应不得包含 ${secret}`);
  // 回放 200
  const replay = await call("POST", url, JSON.stringify({ label: "useful" }));
  assert.equal(replay.status, 200);
  assert.equal(s.calls.length, 1);
  // 503 带 Retry-After 头（上游瞬态失败）
  const failing = stub({ error: () => err(503, "GRAPH_UNAVAILABLE", { retryable: true }) });
  mod.syncClient = failing.client as unknown as IntelligenceModule["syncClient"];
  const transient = await call("POST", url, JSON.stringify({ label: "noise" }));
  assert.equal(transient.status, 503);
  assert.equal(transient.headers["Retry-After"], "2");
  assert.equal(transient.json.code, "feedback_unavailable");
  // handler 路径使用真实时钟：retry_at 为未来约 2 秒，Retry-After 头与其一致
  assert.equal(typeof transient.json.retry_at, "number");
  assert.ok((transient.json.retry_at as number) > Date.now() + 1_000);
  // 同一记录未到期：其他标签 / 重放均 503 并带 Retry-After 头
  const limited = await call("POST", url, JSON.stringify({ label: "wrong_attribution" }));
  assert.equal(limited.status, 503);
  assert.equal(limited.headers["Retry-After"], "2");
  // 无计费字段
  for (const r of [ok, replay, transient, limited]) {
    for (const key of ["quota", "credits", "usage", "remaining", "billed"]) assert.ok(!(key in r.json), `不得出现 ${key}`);
  }
  db.close();
});

await test("源码契约：日志不记 external_id / payload / 凭据；响应体只含公开投影", () => {
  const src = readFileSync(new URL("../../src/intelligence/services/feedback.ts", import.meta.url), "utf8");
  const logCalls = src.match(/log\.(?:warn|info|error)\(\{[^}]*\}/g) ?? [];
  assert.ok(logCalls.length >= 3);
  for (const call of logCalls) {
    assert.ok(!/external_id|payload|lease_token|apiKey|api_key|Authorization/.test(call), `日志参数不得包含敏感字段: ${call}`);
  }
  const handler = readFileSync(new URL("../../src/intelligence/handler.ts", import.meta.url), "utf8");
  assert.ok(handler.includes("FEEDBACK_BODY_MAX_BYTES = 256"));
  assert.ok(!/feedback[^\n]*quota|quota[^\n]*feedback/i.test(handler), "反馈路由不得触及计费");
});

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 个测试失败:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✓ 全部 ${passed} 个测试通过`);
