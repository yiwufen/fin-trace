// 情报模块前端纯函数测试 — 时间展示与调查草稿（验收清单 T04、T14、T17），不依赖浏览器
// 运行: npx tsx tests/unit/intelligence-web.test.ts

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  buildCompanyDraft, buildEventDraft, buildResearchDraft, coverageLine, eventTimeLabel, feedCompaniesLabel, feedHeadline,
  formatDateTime, formatEventRelative, limitsWithoutStatusLine, relatedSummary, sameText, syncBadgePresentation, titleIsSummaryPrefix, watchLabel,
} from "../../web/src/intelligence/format.ts";
import type { EventParticipant, EventRecord, FeedCoverage, FeedItem, IntelligencePathRecord, SyncStatus } from "../../web/src/intelligence/types.ts";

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

const DAY = 86_400_000;
const isoDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function participant(mention: string): EventParticipant {
  return { mention, entity_id: null, kg_entity_id: null, entity_type: null, role: "unknown", resolved: true };
}

/** 线上常见形状：摘要与标题一字不差，细节只在描述里；时间是上游按上下文推断的天级时间 */
function event(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    ku_id: "ku_draft_1", event_type: "executive_change",
    summary: "隆基绿能多名高管辞职", description: "隆基绿能副总裁张某某辞去职务",
    event_time: "2026-11-26", published_at: null, first_seen_at: Date.now() - 1000, cluster_id: null,
    source_name: "公司公告", source_url: null, source_doc_id: "doc_1",
    evidence_texts: ["张某某因个人原因辞去副总裁职务"],
    time_resolution: "contextual", time_grain: "day", confidence: null,
    participants: [participant("隆基绿能")],
    ...overrides,
  };
}

function feedItem(overrides: Partial<FeedItem> = {}, eventOverrides: Partial<EventRecord> = {}): FeedItem {
  return {
    id: "item_draft_1", target_entity_id: "ent_1", target_entity_name: "隆基绿能", event_id: "ku_draft_1",
    kind: "direct", title: "隆基绿能多名高管辞职", summary: "隆基绿能多名高管辞职",
    relevance_reason: "事件参与方包含「隆基绿能」", impact_status: "unknown",
    created_at: Date.now() - 1000, read_at: null, saved_at: null, is_unwatched: false, paths: [],
    event: event(eventOverrides),
    ...overrides,
  };
}

// ─── T04：发生时间与发现时间分开，历史补录不显示成刚刚 ───

await test("历史补录的事件按发生时间显示，不冒充今天的新事件", () => {
  const discoveredAt = Date.now() - 5_000; // 刚刚入库
  const monthAgo = isoDate(Date.now() - 30 * DAY);
  assert.equal(formatEventRelative({ event_time: monthAgo, time_grain: "day" }, discoveredAt), monthAgo, "一个月前的天级事件只显示日期");
  const threeWeeksAgo = new Date(Date.now() - 20 * DAY).toISOString();
  const shown = formatEventRelative({ event_time: threeWeeksAgo, time_grain: "minute" }, discoveredAt);
  assert.equal(shown, formatDateTime(threeWeeksAgo), "带时刻的旧事件显示具体日期时间");
  assert.ok(!/刚刚|分钟前|小时前/.test(shown), "旧事件不得显示成刚发生");
});

await test("近期事件显示相对时间；上游未提供时间时才退回发现时间", () => {
  const discoveredAt = Date.now() - 5_000;
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  assert.match(formatEventRelative({ event_time: twoHoursAgo, time_grain: "second" }, discoveredAt), /^\d+ 小时前$/);
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  assert.equal(formatEventRelative({ event_time: fiveMinutesAgo, time_grain: "second" }, discoveredAt), "5 分钟前");
  assert.equal(formatEventRelative({ event_time: null, time_grain: null }, discoveredAt), "刚刚", "缺少事件时间时才用发现时间");
});

await test("天级及更粗精度只显示日期，不把 00:00Z 换算成精确时刻", () => {
  assert.equal(eventTimeLabel({ event_time: "2026-12-17T00:00:00Z", time_grain: "day" }), "2026-12-17");
  assert.equal(eventTimeLabel({ event_time: "2026-12", time_grain: "month" }), "2026-12");
  assert.equal(eventTimeLabel({ event_time: "2026-11-26T00:23:25Z", time_grain: "second" }), formatDateTime("2026-11-26T00:23:25Z"));
  assert.equal(eventTimeLabel({ event_time: null, time_grain: null }), "缺失");
});

const syncStatus = (overrides: Partial<SyncStatus> = {}): SyncStatus => ({
  entity_id: "ent_1", status: "ready", last_attempt_at: 1, last_success_at: 1,
  coverage_from: "2026-11-24", coverage_to: "2026-12-24", limits: [], next_run_at: null, message: "", ...overrides,
});

await test("同步进行中时徽标显示「同步中」并给出预期时长；结束后回到原状态，显式 false 与缺省一致", () => {
  const during = syncBadgePresentation(syncStatus({ syncing: true }));
  assert.equal(during.label, "同步中");
  assert.equal(during.tone, "blue");
  assert.match(during.hint, /十几秒/);
  assert.match(during.hint, /几分钟/, "首次建档更久要说明");
  assert.equal(syncBadgePresentation(syncStatus({ syncing: true, status: "failed" })).label, "同步中", "重试进行中也显示同步中");
  assert.equal(syncBadgePresentation(syncStatus({ syncing: false })).label, "已更新");
  assert.equal(syncBadgePresentation(syncStatus()).label, "已更新");
  assert.equal(syncBadgePresentation(syncStatus({ status: "initializing" })).label, "建立档案中");
  assert.equal(syncBadgePresentation(null).label, "尚未同步");
});

// ─── T14：调查草稿只预填线索，不下结论 ───

await test("情报草稿写明公司、事件、KU 与时间精度，并要求反向证据", () => {
  const draft = buildResearchDraft(feedItem());
  assert.ok(draft.includes("「隆基绿能」"), "草稿应点名关注的公司");
  assert.ok(draft.includes("【新事件】隆基绿能多名高管辞职"));
  assert.ok(draft.includes("KU：ku_draft_1"));
  assert.ok(draft.includes("事件时间：2026-11-26（上游按上下文推断）"), "推断的时间要带说明");
  assert.ok(draft.includes("【影响状态】影响待判断"), "影响未知时不得写成已确认");
  assert.ok(!draft.includes("已确认影响"));
  assert.ok(draft.includes("目前只是线索，尚未证实影响"));
  assert.ok(draft.includes("反向证据"));
  assert.ok(draft.includes("信息缺口"));
  assert.ok(draft.includes("参与方：隆基绿能"), "未标注的角色不向用户展示");
  assert.ok(!draft.includes("unknown"));
});

await test("摘要与标题重复时草稿改用事件描述；摘要不同则用摘要；标题已是全部内容则不重复", () => {
  const duplicated = buildResearchDraft(feedItem());
  assert.ok(duplicated.includes("隆基绿能副总裁张某某辞去职务"), "细节只在描述里时，描述应进入草稿");
  assert.equal(duplicated.split("隆基绿能多名高管辞职").length, 2, "标题只在【新事件】出现一次");
  const rich = buildResearchDraft(feedItem({}, { summary: "副总裁张某某辞职，分管业务已交接" }));
  assert.ok(rich.includes("副总裁张某某辞职，分管业务已交接"), "摘要与标题不同时用摘要");
  assert.ok(!rich.includes("隆基绿能副总裁张某某辞去职务"), "同一段内容只出现一次");
  const bare = buildResearchDraft(feedItem({}, { summary: "隆基绿能多名高管辞职", description: "" }));
  assert.ok(!bare.includes("（事件缺少描述）"), "标题已是全部内容时不再提示缺少描述");
  assert.equal(bare.split("隆基绿能多名高管辞职").length, 2);
  const empty = buildResearchDraft(feedItem({ title: "", summary: "" }, { summary: "", description: "" }));
  assert.ok(empty.includes("【新事件】\n（事件缺少描述）"), "事件行没有任何内容时如实说明");
});

await test("标题是摘要的前 90 个字时，卡片与草稿用完整摘要，只显示一次", () => {
  const summary = "根据11月26日18只主动ETF披露的申赎清单（PCF）整理，主动ETF十大重仓股依次为贵州茅台、美的集团、中际旭创、药明康德、招商银行、宁德时代、长江电力、中信证券、中国石油、中国平安，重仓股名单较上期未变，其中中际旭创升至第3。";
  const truncated = summary.slice(0, 90);
  assert.ok(summary.length > 90 && !truncated.includes("中国平安"), "前置条件：标题在句子中间被截断");
  const item = feedItem({ title: truncated, summary }, { summary, description: "" });
  assert.equal(titleIsSummaryPrefix(truncated, summary), true);
  assert.equal(feedHeadline(item), summary, "被截断的标题由完整摘要代替");
  const draft = buildResearchDraft(item);
  assert.ok(draft.includes("【新事件】" + summary), "事件行是完整摘要");
  assert.equal(draft.split("重仓股名单较上期未变").length, 2, "同一段文字只出现一次");
  assert.ok(!draft.includes("（事件缺少描述）"), "已有完整内容时不再提示缺少描述");
  // 独立标题保持原样，摘要另起一行；标题与摘要完全相同时只显示一次
  const titled = feedItem({ title: "宁德时代进入主动ETF前十大重仓股", summary }, { summary, description: "" });
  assert.equal(feedHeadline(titled), "宁德时代进入主动ETF前十大重仓股");
  assert.ok(buildResearchDraft(titled).includes("【新事件】宁德时代进入主动ETF前十大重仓股\n" + summary));
  assert.equal(feedHeadline(feedItem()), "隆基绿能多名高管辞职");
});

await test("间接线索的草稿带关联路径、核验状态与依据 KU；缺失依据时明说", () => {
  const path: IntelligencePathRecord = {
    relation_id: "rel_1", from_entity_id: "ent_peer", from_entity_name: "海达股份",
    to_entity_id: "ent_1", to_entity_name: "隆基绿能", relation_type: "supplier",
    verification_status: "inferred", evidence_ku_ids: [],
  };
  const draft = buildResearchDraft(feedItem({ kind: "indirect", title: "海达股份签订光伏卡扣长期采购协议", paths: [path] }));
  assert.ok(draft.includes("【线索类型】间接线索"));
  assert.ok(draft.includes("关联路径：海达股份 —[供应商]→ 隆基绿能（推断；依据 KU：缺失）"));
  const verified = buildResearchDraft(feedItem({ kind: "indirect", paths: [{ ...path, verification_status: "explicit", evidence_ku_ids: ["ku_rel_1"] }] }));
  assert.ok(verified.includes("（已核验；依据 KU：ku_rel_1）"));
  const direct = buildResearchDraft(feedItem());
  assert.ok(!direct.includes("关联路径"), "直接情报没有路径时不编造");
});

await test("锚点草稿保留交易日、北京时间、时间精度和 KU", () => {
  const timed = buildEventDraft("隆基绿能", event({event_time:"2026-12-28T16:10:00Z", time_grain:null}), "2026-12-29");
  assert.ok(timed.includes("交易日：2026-12-29；事件时间：2026-12-29 00:10 北京时间（上游按上下文推断）；KU：ku_draft_1"));
  const recent = buildEventDraft("隆基绿能", event({event_time:"2026-12-28T16:10:00Z", time_grain:null}));
  assert.ok(recent.includes("事件时间：2026-12-29 00:10 北京时间"));
  assert.ok(!recent.includes("交易日："));
  const daily = buildEventDraft("隆基绿能", event(), "2026-11-26");
  assert.ok(daily.includes("事件时间：2026-11-26（上游按上下文推断）"));
  assert.ok(!daily.includes("00:00"));
});

await test("公司档案页的事件草稿与公司草稿同样只给线索", () => {
  const eventDraft = buildEventDraft("隆基绿能", event());
  assert.ok(eventDraft.includes("「隆基绿能」"));
  assert.ok(eventDraft.includes("【事件】隆基绿能多名高管辞职"));
  assert.ok(eventDraft.includes("KU：ku_draft_1"));
  assert.ok(eventDraft.includes("目前只是线索，尚未证实影响"));
  const companyDraft = buildCompanyDraft("宁德时代", "【补充】关注海外产能");
  assert.ok(companyDraft.includes("「宁德时代」"));
  assert.ok(companyDraft.includes("【补充】关注海外产能"));
  assert.ok(companyDraft.includes("反向证据"));
});

// ─── 同一事件的归并展示：公司名、其余记录、覆盖说明 ───

await test("卡片与详情页的公司名、关联记录说明：多家公司全部列出，没有其余记录时不显示", () => {
  assert.equal(feedCompaniesLabel(feedItem()), "隆基绿能");
  const merged = feedItem({
    target_entity_names: ["隆基绿能", "通威股份"],
    related: [{
      id: "item_rel_1", ku_id: "ku_rel_1", target_entity_id: "ent_2", target_entity_name: "通威股份",
      kind: "direct", title: "通威股份公告", source_name: "公司公告", event_time: "2026-11-26",
    }],
  });
  assert.equal(feedCompaniesLabel(merged), "隆基绿能、通威股份");
  assert.equal(relatedSummary(merged), "同一事件另有 1 条记录");
  assert.equal(relatedSummary(feedItem()), "", "没有其余记录时不显示折叠按钮");
  assert.equal(relatedSummary(feedItem({ related: [] })), "");
  assert.equal(relatedSummary(feedItem({ related: [merged.related![0], merged.related![0]] })), "同一事件另有 2 条记录");
});

await test("情报首页的覆盖说明：已更新数含覆盖不完整的公司，只在有公司建档中时提示", () => {
  const base: FeedCoverage = { watchlist_count: 3, ready_count: 2, initializing_count: 0, last_success_at: Date.now() - 5 * 60_000, limits: [] };
  const line = coverageLine(base);
  assert.equal(line, "关注 3 家 · 已更新 2 家 · 最近更新 5 分钟前");
  assert.equal(
    coverageLine({ ...base, ready_count: 1, initializing_count: 1 }),
    "关注 3 家 · 已更新 1 家 · 1 家建立档案中 · 最近更新 5 分钟前",
  );
  assert.equal(
    coverageLine({ ...base, ready_count: 0, initializing_count: 3, last_success_at: null }),
    "关注 3 家 · 已更新 0 家 · 3 家建立档案中 · 尚未完成首次同步",
  );
  assert.equal(
    coverageLine({ ...base, ready_count: 0, initializing_count: 0, last_success_at: null }),
    "关注 3 家 · 已更新 0 家 · 尚未完成首次同步",
    "全部同步失败时不写成建档中",
  );
});

// ─── T17：上游没有原文链接时不生成链接 ───

await test("上游没有原文链接时草稿只写来源名，不拼出链接", () => {
  const draft = buildResearchDraft(feedItem());
  assert.ok(draft.includes("来源：公司公告"));
  assert.ok(!draft.includes("原文："), "没有链接就不应有「原文」一项");
  assert.ok(!/https?:\/\//.test(draft));
  const noSource = buildResearchDraft(feedItem({}, { source_name: null }));
  assert.ok(noSource.includes("来源：上游未提供"));
  assert.ok(!/https?:\/\//.test(noSource));
  const linked = buildResearchDraft(feedItem({}, { source_url: "https://example.com/announcement" }));
  assert.ok(linked.includes("原文：https://example.com/announcement"), "上游给了链接才带上");
});

// ─── T14 的结构保证：草稿与展示函数只能生成文本，无法自行发送或扣次 ───

await test("关注公司的显示名：有搜索命中的名称时用它，空白或缺失时回退档案名", () => {
  assert.equal(watchLabel({ display_name: "特斯拉", canonical_name: "特斯拉汽车销售服务（雄安）有限公司" }), "特斯拉");
  assert.equal(watchLabel({ display_name: "   ", canonical_name: "贵州茅台" }), "贵州茅台");
  assert.equal(watchLabel({ display_name: null, canonical_name: "贵州茅台" }), "贵州茅台");
  assert.equal(watchLabel({ canonical_name: "宁德时代" }), "宁德时代");
});

await test("档案页的限制徽标不重复状态句里已写明的限制；状态句没写的限制照常显示", () => {
  const budget = "还有部分日期的事件没查完，稍后自动继续补查";
  const partial = syncStatus({
    status: "partial", coverage_to: "2026-12-09", message: budget,
    limits: [budget, "单日 2026-12-09 结果达到上限，可能存在未覆盖记录"],
  });
  assert.deepEqual(limitsWithoutStatusLine(partial, { lastSuccess: false }), ["单日 2026-12-09 结果达到上限，可能存在未覆盖记录"], "与状态句相同的那条只出现一次");
  const stale = syncStatus({ status: "stale", message: "数据可能过期", limits: ["停机时间较长，只补回了近 30 天的事件"] });
  assert.deepEqual(limitsWithoutStatusLine(stale), ["停机时间较长，只补回了近 30 天的事件"], "状态句未写明的限制保留");
  assert.deepEqual(limitsWithoutStatusLine(null), []);
  assert.deepEqual(limitsWithoutStatusLine(syncStatus()), []);
});

await test("format 模块没有运行时依赖，不调用网络", () => {
  const source = readFileSync(new URL("../../web/src/intelligence/format.ts", import.meta.url), "utf8");
  const runtimeImports = source.match(/^\s*import\s(?!type\b)[^;]+;/gm) ?? [];
  assert.deepEqual(runtimeImports, [], "新增运行时依赖前先确认它不会发送请求或消耗额度");
  assert.ok(!/\bfetch\s*\(/.test(source));
});

await test("标题与摘要的重复判断忽略空白与句末标点", () => {
  assert.equal(sameText("隆基绿能多名高管 辞职。", "隆基绿能多名高管辞职"), true);
  assert.equal(sameText("隆基绿能多名高管辞职", "隆基绿能副总裁辞职"), false);
  assert.equal(sameText("", ""), false, "两段都为空不算同一内容");
  assert.equal(sameText(null, ""), false);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
