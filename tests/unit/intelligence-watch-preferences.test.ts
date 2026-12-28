// 单公司提醒开关与历史收藏回归测试
import test from "node:test";
import assert from "node:assert/strict";
import { openIntelligenceDatabase, type IntelligenceDatabase } from "../../src/intelligence/db/database.js";
import {
  addRelationEvidence, attachPath, claimJob, countUnread, ensureEntity, ensureJob, getItemVisibleToUser,
  listUnreadItemIds, markAllItemsRead, queryFeed, querySaved, upsertEvent, upsertEventParticipant,
  upsertIntelligenceItem, upsertRelation,
} from "../../src/intelligence/db/repositories.js";
import { DEFAULT_INTELLIGENCE_CONFIG } from "../../src/intelligence/config.js";
import { KgBudget, type KgCallOutcome, type KgGatewayLike } from "../../src/intelligence/kg/gateway.js";
import { IntelligenceScheduler, scheduleAfterSyncResult } from "../../src/intelligence/jobs/scheduler.js";
import { runSyncJob } from "../../src/intelligence/jobs/sync-job.js";
import { syncDirectEntity } from "../../src/intelligence/services/event-sync.js";
import { getEvidence, getSaved, setSaved } from "../../src/intelligence/services/feed.js";
import { syncRelations } from "../../src/intelligence/services/relation.js";
import { addWatch, patchWatchSettings, removeWatch } from "../../src/intelligence/services/watchlist.js";
import type { McpToolName } from "../../src/agent/state.js";
import type { ToolInput } from "../../src/agent/tools.js";

const NOW = Date.UTC(2026, 11, 24, 8, 0, 0);

async function withDb(run: (db: IntelligenceDatabase) => Promise<void> | void): Promise<void> {
  const db = await openIntelligenceDatabase(":memory:");
  try {
    await run(db);
  } finally {
    db.close();
  }
}

function insertItem(
  db: IntelligenceDatabase,
  entityId: string,
  kuId: string,
  kind: "direct" | "indirect",
  createdAt: number,
) {
  const summary = `${kuId} 的事件摘要`;
  upsertEvent(db, {
    ku_id: kuId,
    event_type: "sanction",
    summary,
    description: `${kuId} 的完整事件描述`,
    event_time: "2026-12-23",
    published_at: "2026-12-24",
    cluster_id: null,
    source_name: "测试公告",
    source_url: `https://example.com/${kuId}`,
    payload: null,
  }, createdAt);
  upsertEventParticipant(db, kuId, { mention: "测试公司", entity_id: entityId, role: "subject", resolved: true });
  return upsertIntelligenceItem(db, {
    target_entity_id: entityId,
    event_id: kuId,
    kind,
    title: summary,
    summary,
    relevance_reason: `${kind} 命中`,
    impact_status: kind === "indirect" ? "potential" : "unknown",
  }, createdAt);
}

function feedRows(db: IntelligenceDatabase, userId: string, kind: "direct" | "indirect" | null = null) {
  return queryFeed(db, { userId, kind, unreadOnly: false, limit: 50, cursor: null });
}

class CountingGateway implements KgGatewayLike {
  calls = 0;

  async call(tool: McpToolName, args: ToolInput, _timeout: number): Promise<KgCallOutcome> {
    this.calls += 1;
    return {
      result: {
        tool_name: tool,
        args: args as unknown as Record<string, unknown>,
        success: true,
        data: { knowledge_units: [] },
        total_count: 0,
      },
      attempts: 1,
      durationMs: 1,
      timedOut: false,
    };
  }

  async close(): Promise<void> {}
}

test("直接与间接提醒分别控制情报流、未读数、未读 ID 和全部已读", async () => {
  await withDb((db) => {
    const a = ensureEntity(db, { kg_entity_id: "kg_pref_a", canonical_name: "偏好甲公司" }, NOW);
    const b = ensureEntity(db, { kg_entity_id: "kg_pref_b", canonical_name: "偏好乙公司" }, NOW);
    const user = "user_preferences";
    assert.equal(addWatch(db, user, a.id, DEFAULT_INTELLIGENCE_CONFIG, NOW).ok, true);
    assert.equal(addWatch(db, user, b.id, DEFAULT_INTELLIGENCE_CONFIG, NOW).ok, true);
    const aDirect = insertItem(db, a.id, "ku_pref_a_direct", "direct", NOW + 1);
    const aIndirect = insertItem(db, a.id, "ku_pref_a_indirect", "indirect", NOW + 2);
    const bDirect = insertItem(db, b.id, "ku_pref_b_direct", "direct", NOW + 3);
    const bIndirect = insertItem(db, b.id, "ku_pref_b_indirect", "indirect", NOW + 4);

    // 甲只收直接提醒，乙只收间接提醒。
    assert.equal(patchWatchSettings(db, user, a.id, { notify_direct: true, notify_indirect: false }).ok, true);
    assert.equal(patchWatchSettings(db, user, b.id, { notify_direct: false, notify_indirect: true }).ok, true);
    assert.deepEqual(
      feedRows(db, user).map((row) => row.id).sort(),
      [aDirect.id, bIndirect.id].sort(),
      "情报流只展示各自开关允许的类型",
    );
    assert.deepEqual(feedRows(db, user, "direct").map((row) => row.id), [aDirect.id]);
    assert.deepEqual(feedRows(db, user, "indirect").map((row) => row.id), [bIndirect.id]);
    assert.equal(countUnread(db, user), 2);
    assert.deepEqual(listUnreadItemIds(db, user).sort(), [aDirect.id, bIndirect.id].sort());

    assert.equal(markAllItemsRead(db, user, NOW + 10), 2, "全部已读只处理当前可见的两条");
    assert.equal(countUnread(db, user), 0);
    assert.deepEqual(listUnreadItemIds(db, user), []);
    const hiddenStates = db.all<{ item_id: string }>(
      "SELECT item_id FROM user_item_states WHERE user_id = ? AND item_id IN (?, ?)",
      user, aIndirect.id, bDirect.id,
    );
    assert.deepEqual(hiddenStates, [], "关闭提醒的记录不应被全部已读顺手写入状态");

    // 重新开启原本关闭的两项后，此前隐藏的记录仍作为未读重新出现。
    assert.equal(patchWatchSettings(db, user, a.id, { notify_indirect: true }).ok, true);
    assert.equal(patchWatchSettings(db, user, b.id, { notify_direct: true }).ok, true);
    assert.equal(countUnread(db, user), 2);
    assert.deepEqual(listUnreadItemIds(db, user).sort(), [aIndirect.id, bDirect.id].sort());
    assert.equal(feedRows(db, user).length, 4);

    // 全部关闭后无可见记录、未读或可标记项。
    assert.equal(patchWatchSettings(db, user, a.id, { notify_direct: false, notify_indirect: false }).ok, true);
    assert.equal(patchWatchSettings(db, user, b.id, { notify_direct: false, notify_indirect: false }).ok, true);
    assert.deepEqual(feedRows(db, user), []);
    assert.equal(countUnread(db, user), 0);
    assert.deepEqual(listUnreadItemIds(db, user), []);
    assert.equal(markAllItemsRead(db, user, NOW + 20), 0);
  });
});

test("关注设置缺失、空值或损坏时默认开启，显式 false 仍关闭对应类型", async () => {
  await withDb((db) => {
    const entity = ensureEntity(db, { kg_entity_id: "kg_defaults", canonical_name: "默认设置公司" }, NOW);
    const user = "user_defaults";
    assert.equal(addWatch(db, user, entity.id, DEFAULT_INTELLIGENCE_CONFIG, NOW).ok, true);
    const direct = insertItem(db, entity.id, "ku_default_direct", "direct", NOW + 1);
    const indirect = insertItem(db, entity.id, "ku_default_indirect", "indirect", NOW + 2);

    for (const raw of ["{}", "", "{bad json", "null"]) {
      db.run("UPDATE watchlists SET settings = ? WHERE user_id = ? AND entity_id = ?", raw, user, entity.id);
      assert.deepEqual(feedRows(db, user).map((row) => row.id).sort(), [direct.id, indirect.id].sort(), raw);
      assert.equal(countUnread(db, user), 2, raw);
    }

    db.run("UPDATE watchlists SET settings = ? WHERE user_id = ? AND entity_id = ?", '{"notify_direct":false}', user, entity.id);
    assert.deepEqual(feedRows(db, user).map((row) => row.id), [indirect.id], "缺少的间接字段默认开启");
    db.run("UPDATE watchlists SET settings = ? WHERE user_id = ? AND entity_id = ?", '{"notify_indirect":false}', user, entity.id);
    assert.deepEqual(feedRows(db, user).map((row) => row.id), [direct.id], "缺少的直接字段默认开启");
  });
});

test("取消关注后历史收藏仍返回完整情报与证据，并标注已取消关注", async () => {
  await withDb((db) => {
    const target = ensureEntity(db, { kg_entity_id: "kg_saved_target", canonical_name: "收藏目标公司" }, NOW);
    const supplier = ensureEntity(db, { kg_entity_id: "kg_saved_supplier", canonical_name: "收藏供应公司" }, NOW);
    const user = "user_saved";
    assert.equal(addWatch(db, user, target.id, DEFAULT_INTELLIGENCE_CONFIG, NOW).ok, true);
    const item = insertItem(db, target.id, "ku_saved_full", "indirect", NOW + 1);
    const relationId = upsertRelation(db, {
      from_id: supplier.id,
      to_id: target.id,
      type: "supplier",
      verification_status: "explicit",
      valid_from: "2026-01-01",
    }, NOW);
    addRelationEvidence(db, relationId, ["ku_saved_full"], NOW);
    attachPath(db, item.id, relationId, 0);
    assert.equal(setSaved(db, user, item.id, true, NOW + 2), true);

    assert.equal(removeWatch(db, user, target.id), true);
    assert.deepEqual(feedRows(db, user), [], "取消关注后不再出现在情报流");
    const rows = querySaved(db, user, 20, null);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, item.id);
    assert.equal(rows[0].is_unwatched, 1);
    assert.equal(rows[0].saved_at, NOW + 2);
    assert.equal(rows[0].event_description, "ku_saved_full 的完整事件描述");
    assert.equal(getItemVisibleToUser(db, user, item.id)?.is_unwatched, 1);

    const saved = getSaved(db, user, null, 20);
    assert.ok(!("error" in saved));
    assert.equal(saved.items[0]?.id, item.id);
    assert.equal(saved.items[0]?.is_unwatched, true);
    assert.equal(saved.items[0]?.event.ku_id, "ku_saved_full");
    assert.equal(saved.items[0]?.paths.length, 1);

    const evidence = getEvidence(db, user, item.id, DEFAULT_INTELLIGENCE_CONFIG);
    assert.ok("evidence" in evidence);
    assert.equal(evidence.evidence.item.id, item.id);
    assert.equal(evidence.evidence.target_name, "收藏目标公司");
    assert.equal(evidence.evidence.event.description, "ku_saved_full 的完整事件描述");
    assert.equal(evidence.evidence.relation?.id, relationId);
    assert.equal(evidence.evidence.item.paths[0]?.evidence_ku_ids[0], "ku_saved_full");
    assert.ok(evidence.evidence.limitations.some((line) => line.includes("已取消关注")));

    // 重新关注后收藏仍然存在，但不再属于“已取消关注”。
    assert.equal(addWatch(db, user, target.id, DEFAULT_INTELLIGENCE_CONFIG, NOW + 3).ok, true);
    const followedSaved = getSaved(db, user, null, 20);
    assert.ok(!("error" in followedSaved));
    assert.equal(followedSaved.items[0]?.is_unwatched, false);
  });
});

test("调度器与同步服务按直接/间接提醒开关取消、恢复并跳过投递", async () => {
  await withDb(async (db) => {
    const entity = ensureEntity(db, { kg_entity_id: "kg_delivery", canonical_name: "投递测试公司" }, NOW);
    const related = ensureEntity(db, { kg_entity_id: "kg_delivery_related", canonical_name: "投递关联公司" }, NOW);
    const user = "user_delivery";
    assert.equal(addWatch(db, user, entity.id, DEFAULT_INTELLIGENCE_CONFIG, NOW).ok, true);
    const scheduler = new IntelligenceScheduler(db, DEFAULT_INTELLIGENCE_CONFIG, {
      listActiveUserIds: () => new Set([user]),
    });
    const activeTypes = () => db.all<{ type: string }>(
      "SELECT type FROM sync_jobs WHERE entity_id = ? AND status IN ('pending', 'running') ORDER BY type",
      entity.id,
    ).map((row) => row.type);

    scheduler.reconcile();
    assert.deepEqual(activeTypes(), ["direct", "relation"], "默认两项均开启");
    assert.equal(patchWatchSettings(db, user, entity.id, { notify_direct: false, notify_indirect: false }).ok, true);
    scheduler.reconcile();
    assert.deepEqual(activeTypes(), [], "两项均关闭后不再排队同步");

    ensureJob(db, entity.id, "direct", NOW + 1, NOW + 1);
    const claimed = claimJob(db, NOW + 1, 60_000, "preference_worker");
    assert.ok(claimed);
    const idle = await runSyncJob(
      db, claimed!, DEFAULT_INTELLIGENCE_CONFIG, new KgBudget(600), NOW + 1,
    );
    assert.equal(idle.idle, true, "排队后关闭提醒，领取时也不消耗 KG");
    scheduleAfterSyncResult(db, claimed!, idle, DEFAULT_INTELLIGENCE_CONFIG, NOW + 2);
    assert.deepEqual(activeTypes(), [], "跳过投递的任务结束后不续排");

    assert.equal(patchWatchSettings(db, user, entity.id, { notify_direct: false, notify_indirect: true }).ok, true);
    scheduler.reconcile();
    assert.deepEqual(activeTypes(), ["direct", "relation"], "间接提醒开启时仍需直接同步缓存事件");
    assert.equal(patchWatchSettings(db, user, entity.id, { notify_direct: true, notify_indirect: false }).ok, true);
    scheduler.reconcile();
    assert.deepEqual(activeTypes(), ["direct"], "仅直接提醒开启时不运行关系同步");

    // 绕过调度器直接调用服务时同样不投递。
    assert.equal(patchWatchSettings(db, user, entity.id, { notify_direct: false, notify_indirect: false }).ok, true);
    const directGateway = new CountingGateway();
    const direct = await syncDirectEntity({
      db, gateway: directGateway, config: DEFAULT_INTELLIGENCE_CONFIG, now: () => NOW + 10,
    }, entity, { initial: true });
    assert.equal(direct.skippedByPreference, true);
    assert.equal(direct.calls, 0);
    assert.equal(directGateway.calls, 0);
    assert.equal(db.get("SELECT entity_id FROM sync_states WHERE entity_id = ?", entity.id), undefined);

    const relationGateway = new CountingGateway();
    const relationSkip = await syncRelations({
      db, gateway: relationGateway, config: DEFAULT_INTELLIGENCE_CONFIG, now: () => NOW + 10,
    }, entity, NOW + 10);
    assert.equal(relationSkip.calls, 0);
    assert.equal(relationGateway.calls, 0);
    assert.equal(relationSkip.newItems, 0);
    assert.ok(relationSkip.limitations.length > 0);

    // 开启直接提醒后服务恢复调用；关闭直接、开启间接时仍执行事件同步。
    assert.equal(patchWatchSettings(db, user, entity.id, { notify_direct: true, notify_indirect: false }).ok, true);
    const enabledGateway = new CountingGateway();
    const enabled = await syncDirectEntity({
      db, gateway: enabledGateway, config: DEFAULT_INTELLIGENCE_CONFIG, now: () => NOW + 20,
    }, entity, { initial: true });
    assert.equal(enabled.skippedByPreference, undefined);
    assert.ok(enabledGateway.calls > 0);

    assert.equal(patchWatchSettings(db, user, entity.id, { notify_direct: false, notify_indirect: true }).ok, true);
    const indirectGateway = new CountingGateway();
    const indirect = await syncDirectEntity({
      db, gateway: indirectGateway, config: DEFAULT_INTELLIGENCE_CONFIG, now: () => NOW + 30,
    }, entity, { initial: false });
    assert.equal(indirect.skippedByPreference, undefined);
    assert.ok(indirectGateway.calls > 0, "间接提醒依赖直接同步，不能误跳过");

    // 关联公司只做内部事件缓存，不受本公司的直接提醒开关影响。
    upsertEvent(db, {
      ku_id: "ku_delivery_cooccur",
      event_type: "meeting",
      summary: "两家公司参加同一会议",
      description: "两家公司参加同一会议",
      event_time: "2026-12-23",
      published_at: null,
      cluster_id: null,
      source_name: null,
      source_url: null,
      payload: null,
    }, NOW + 35);
    upsertEventParticipant(db, "ku_delivery_cooccur", { mention: related.canonical_name, entity_id: related.id, resolved: true });
    upsertEventParticipant(db, "ku_delivery_cooccur", { mention: entity.canonical_name, entity_id: entity.id, resolved: true });
    const relationGatewayAfterDisable = new CountingGateway();
    const relation = await syncRelations({
      db, gateway: relationGatewayAfterDisable, config: DEFAULT_INTELLIGENCE_CONFIG, now: () => NOW + 40,
    }, entity, NOW + 40);
    assert.ok(relation.calls > 0);
    assert.ok(relationGatewayAfterDisable.calls > 0);
  });
});
