// 情报模块前端纯函数测试 — 时间展示与调查草稿（验收清单 T04、T14、T17），不依赖浏览器
// #72 追加：原文链接白名单 / Sync 候选展示 / 角色标签 / 反馈文案与 API 客户端 / 四处来源链接的源码契约
// 运行: npx tsx tests/unit/intelligence-web.test.ts

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildCompanyDraft, buildEventDraft, buildResearchDraft, coverageLine, eventTimeLabel, feedCompaniesLabel, feedHeadline,
  formatDateTime, formatEventRelative, limitsWithoutStatusLine, relatedSummary, sameText, syncBadgePresentation, titleIsSummaryPrefix, watchLabel,
  candidateCodeLabel, candidateFullName, candidateTitle, feedbackStateText, FEEDBACK_LABEL_TEXT, FEEDBACK_OPTIONS, isListedSyncCandidate,
  NO_SOURCE_URL_TEXT, participantLabel, participantRoleLabel, rankSyncCandidates, safeSourceUrl,
} from "../../web/src/intelligence/format.ts";
import { IntelligenceApiError, intelligenceApi } from "../../web/src/intelligence/api.ts";
import type { EntityCandidate, EventParticipant, EventRecord, FeedCoverage, FeedItem, FeedbackLabel, FeedbackPublicState, IntelligencePathRecord, SyncStatus } from "../../web/src/intelligence/types.ts";
import { FeedCard } from "../../web/src/intelligence/components/FeedCard.tsx";
import { SourceLink } from "../../web/src/intelligence/components/SourceLink.tsx";
import {
  cooldownTimeFor, effectiveFeedbackState, errorDeadlineFor, feedbackErrorScope, labelBlockedReason, nextFeedbackDeadline,
  type FeedbackErrorState,
} from "../../web/src/intelligence/components/FeedbackActions.tsx";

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

// ─── #72：原文链接白名单、Sync 候选展示、角色标签、反馈文案与 API 客户端 ───
(globalThis as typeof globalThis & { React: typeof React }).React = React;

await test("safeSourceUrl：只放行 http / https 绝对地址，拒绝脚本协议、协议相对、相对路径、反斜杠、控制字符、凭据与畸形地址", () => {
  assert.equal(safeSourceUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(safeSourceUrl("  http://example.com/x  "), "http://example.com/x", "去首尾空白");
  assert.equal(safeSourceUrl("HTTPS://EXAMPLE.COM/Path"), "HTTPS://EXAMPLE.COM/Path", "协议头忽略大小写");
  assert.equal(safeSourceUrl("https://example.com/中文/路径"), "https://example.com/中文/路径");
  assert.equal(safeSourceUrl("https://example.com:8443/p"), "https://example.com:8443/p");
  for (const bad of [
    "javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html;base64,PHNjcmlwdD4=", "vbscript:msgbox(1)",
    "//example.com/x", "/relative/path", "example.com/no-scheme", "ftp://example.com/f", "file:///etc/passwd",
    "java\tscript:alert(1)", "https://exa mple.com", "https://example.com/\\x", "https://user:pw@example.com/",
    "https://@example.com/", "http://", "https://", "https://?", "\u0000https://example.com/", "https://example.com/\u0000", "https://example.com/\u007f",
    "", "   ", null, undefined, 42,
  ]) {
    assert.equal(safeSourceUrl(bad), null, `应拒绝: ${String(bad)}`);
  }
});

await test("SourceLink：有效地址生成新标签页链接并带 noopener noreferrer；无效地址仍显示来源文字且不生成 href", () => {
  const ok = renderToStaticMarkup(React.createElement(SourceLink, { url: "https://example.com/news/1", name: "财联社" }));
  assert.match(ok, /^<a [^>]*href="https:\/\/example\.com\/news\/1"/);
  assert.match(ok, /target="_blank"/);
  assert.match(ok, /rel="noopener noreferrer"/);
  assert.match(ok, />财联社<\/a>/, "有来源名时锚文本为来源名");
  // 无效地址：没有 <a>，显示来源名与统一提示
  for (const bad of ["javascript:alert(1)", "//evil.example/x", "/relative", "", null]) {
    const html = renderToStaticMarkup(React.createElement(SourceLink, { url: bad, name: "财联社" }));
    assert.doesNotMatch(html, /<a\b/, String(bad));
    assert.match(html, /财联社/);
    assert.match(html, new RegExp(NO_SOURCE_URL_TEXT));
  }
  const unnamed = renderToStaticMarkup(React.createElement(SourceLink, { url: null }));
  assert.match(unnamed, /上游未提供/);
  assert.match(unnamed, /无可用原文链接/);
  const custom = renderToStaticMarkup(React.createElement(SourceLink, { url: "data:x", name: "公告", missingText: "无可用原文链接，仅能核对图谱记录" }));
  assert.match(custom, /无可用原文链接，仅能核对图谱记录/);
  assert.doesNotMatch(custom, /<a\b/);
  const noName = renderToStaticMarkup(React.createElement(SourceLink, { url: "https://example.com/" }));
  assert.match(noName, /href="https:\/\/example\.com\/"/);
  assert.match(noName, />查看原文<\/a>/, "无来源名时锚文本为查看原文");
  const customText = renderToStaticMarkup(React.createElement(SourceLink, { url: "https://example.com/", linkText: "原文" }));
  assert.match(customText, />原文<\/a>/);
});

await test("FeedCard：来源行走 SourceLink（坏地址不出 href），操作栏带反馈入口并按回显显示已反馈标签", () => {
  const base = feedItem({}, { source_name: "财联社" });
  const linked = renderToStaticMarkup(React.createElement(FeedCard, { item: { ...base, event: { ...base.event, source_url: "https://example.com/n/1" } }, onOpen: () => {}, onResearch: () => {}, onToggleSave: () => {} }));
  assert.match(linked, /<a [^>]*href="https:\/\/example\.com\/n\/1"[^>]*rel="noopener noreferrer"/);
  assert.match(linked, /data-testid="feedback-actions-item_draft_1"/);
  assert.match(linked, /aria-expanded="false"/);
  assert.match(linked, />反馈</);
  assert.doesNotMatch(linked, /data-testid="feedback-useful-item_draft_1"/, "未展开时不渲染标签按钮");
  const evil = renderToStaticMarkup(React.createElement(FeedCard, { item: { ...base, event: { ...base.event, source_url: "javascript:alert(1)" } }, onOpen: () => {}, onResearch: () => {}, onToggleSave: () => {} }));
  assert.doesNotMatch(evil, /javascript:/, "脚本协议不得进入 DOM");
  assert.doesNotMatch(evil, /<a [^>]*href="(?!https?:)/);
  assert.match(evil, /财联社/);
  assert.match(evil, /无可用原文链接/);
  const none = renderToStaticMarkup(React.createElement(FeedCard, { item: { ...base, event: { ...base.event, source_url: null, source_name: null } }, onOpen: () => {}, onResearch: () => {}, onToggleSave: () => {} }));
  assert.match(none, /上游未提供/);
  assert.match(none, /无可用原文链接/);
  // 回显：已反馈 useful → 入口按钮显示"已反馈·有用"
  const sent = renderToStaticMarkup(React.createElement(FeedCard, {
    item: { ...base, feedback: [{ label: "useful", status: "sent", retry_at: null, code: null }] },
    onOpen: () => {}, onResearch: () => {}, onToggleSave: () => {},
  }));
  assert.match(sent, /已反馈·有用/);
  assert.match(sent, /aria-live="polite"/);
  // 可重试未到期：入口仍是"反馈"（无成功记录）
  const retryable = renderToStaticMarkup(React.createElement(FeedCard, {
    item: { ...base, feedback: [{ label: "noise", status: "retryable", retry_at: Date.now() + 60_000, code: "feedback_unavailable" }] },
    onOpen: () => {}, onResearch: () => {}, onToggleSave: () => {},
  }));
  assert.match(retryable, />反馈</);
  assert.doesNotMatch(retryable, /已反馈/);
});

await test("participantRoleLabel：闭集角色映射中文，mentioned_only 显示仅提及，未知哨兵隐藏，旧自定义角色原样显示", () => {
  assert.equal(participantRoleLabel("mentioned_only"), "仅提及");
  assert.equal(participantRoleLabel("MENTIONED-ONLY"), "仅提及");
  assert.equal(participantRoleLabel("actor"), "主体");
  assert.equal(participantRoleLabel("Target"), "标的方");
  assert.equal(participantRoleLabel("counterparty"), "交易对手");
  assert.equal(participantRoleLabel("regulator"), "监管方");
  assert.equal(participantRoleLabel("insider"), "内部相关方");
  assert.equal(participantRoleLabel("unknown"), "");
  assert.equal(participantRoleLabel("N/A"), "");
  assert.equal(participantRoleLabel("未标注"), "");
  assert.equal(participantRoleLabel(""), "");
  assert.equal(participantRoleLabel(null), "");
  assert.equal(participantRoleLabel(undefined), "");
  assert.equal(participantRoleLabel("债务人"), "债务人");
  assert.equal(participantRoleLabel("被处罚方"), "被处罚方");
  assert.equal(participantLabel({ mention: "京东方A", role: "mentioned_only" }), "京东方A（仅提及）");
  assert.equal(participantLabel({ mention: "京东方A", role: "unknown" }), "京东方A");
});

function syncCandidate(overrides: Partial<EntityCandidate>): EntityCandidate {
  return {
    id: "ent_x", name: "X", entity_type: "Company", aliases: [], resolution_status: "verified", kg_entity_id: "kg_x", subscribable: true, ...overrides,
  };
}

await test("rankSyncCandidates：保持上游顺序、可关注优先、上市标识只看已校验三元组；is_listed=false 不打标", () => {
  const person = syncCandidate({ id: "p", name: "陈吉宁", entity_type: "Person", subscribable: false, blocked_reason: "人物不能关注" });
  const boe = syncCandidate({ id: "boe", name: "京东方科技集团股份有限公司", short_name: "京东方A", secid: "0.000725", symbol: "000725", market: 0, is_listed: true, match_reason: "short_name_exact" });
  const org = syncCandidate({ id: "org", name: "京东方基金会", entity_type: "Organization", match_reason: "prefix_match" });
  const tesla = syncCandidate({ id: "tsla", name: "Tesla, Inc.", short_name: "Tesla", secid: "105.TSLA", symbol: "TSLA", market: 105, is_listed: false, match_reason: "alias_exact" });
  const badTriple = syncCandidate({ id: "bad", name: "矛盾三元组", secid: "1.600519", symbol: "600519", market: 0, is_listed: true });
  const ranked = rankSyncCandidates([person, boe, org, tesla, badTriple]);
  assert.deepEqual(ranked.map((r) => r.candidate.id), ["boe", "org", "tsla", "bad", "p"], "可关注项保持上游相对顺序，不可关注沉底");
  assert.deepEqual(ranked.map((r) => r.listedHighlight), [true, false, false, false, false]);
  assert.equal(ranked[0]?.exactMatch, true);
  assert.equal(ranked[1]?.exactMatch, false);
  // 不可关注但三元组有效的候选不标上市主体
  assert.equal(rankSyncCandidates([{ ...boe, subscribable: false }])[0]?.listedHighlight, false);
  assert.equal(isListedSyncCandidate(boe), true);
  assert.equal(isListedSyncCandidate({ ...boe, market: 1 }), false, "secid 与 market 矛盾");
  assert.equal(isListedSyncCandidate({ ...boe, secid: "0.725" }), false, "丢前导零");
  assert.equal(isListedSyncCandidate({ ...boe, is_listed: false }), false);
  assert.equal(isListedSyncCandidate({ ...boe, secid: undefined }), false);
});

await test("candidateTitle / candidateFullName / candidateCodeLabel：短名优先、全称核对、已校验代码标签", () => {
  const boe = syncCandidate({ name: "京东方科技集团股份有限公司", short_name: "京东方A", display_name: "京东方A", secid: "0.000725", symbol: "000725", market: 0, is_listed: true });
  assert.equal(candidateTitle(boe), "京东方A");
  assert.equal(candidateFullName(boe), "京东方科技集团股份有限公司");
  assert.equal(candidateCodeLabel(boe), "0.000725 · 000725");
  assert.equal(candidateTitle({ ...boe, short_name: null, display_name: "京东方" }), "京东方");
  assert.equal(candidateTitle({ ...boe, short_name: null, display_name: null }), "京东方科技集团股份有限公司");
  assert.equal(candidateFullName({ ...boe, short_name: null, display_name: null }), null, "标题与档案名相同时不重复显示全称");
  assert.equal(candidateCodeLabel({ ...boe, is_listed: false }), null);
  assert.equal(candidateCodeLabel({ name: "旧候选" }), null, "旧 local / kg 候选没有三元组");
  assert.equal(candidateTitle({ name: "旧候选" }), "旧候选");
});

await test("反馈文案：三标签、稳定状态文案（不含时间）", () => {
  assert.deepEqual(FEEDBACK_OPTIONS.map((o) => [o.label, o.text]), [["useful", "有用"], ["noise", "噪音"], ["wrong_attribution", "归因错误"]]);
  assert.equal(FEEDBACK_LABEL_TEXT.wrong_attribution, "归因错误");
  assert.equal(feedbackStateText({ label: "useful", status: "sent", retry_at: null, code: null }), "已反馈");
  assert.equal(feedbackStateText({ label: "useful", status: "sending", retry_at: 1, code: null }), "发送中");
  assert.equal(feedbackStateText({ label: "useful", status: "rejected", retry_at: null, code: "feedback_ku_not_found" }), "记录已不在知识库中，无法反馈");
  assert.equal(feedbackStateText({ label: "useful", status: "rejected", retry_at: null, code: "feedback_rejected" }), "上游未接受该反馈");
  assert.equal(feedbackStateText({ label: "useful", status: "retryable", retry_at: 1, code: "feedback_unavailable" }), "暂未送达，可重试");
  for (const state of ["已反馈", "发送中", "暂未送达，可重试"]) assert.ok(!/\d{2}:\d{2}|秒|分钟/.test(state));
});

await test("API 客户端：submitFeedback 只发 {label} 到 /feed/:id/feedback；错误带 code / retry_at / feedback 投影", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const originalFetch = globalThis.fetch;
  let respond: () => Response = () => new Response(JSON.stringify({ feedback: { label: "useful", status: "sent", retry_at: null, code: null } }), { status: 201, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  try {
    const ok = await intelligenceApi.submitFeedback("item/with space", "useful");
    assert.equal(calls[0]?.url, "/api/account/feed/item%2Fwith%20space/feedback");
    assert.equal(calls[0]?.init.method, "POST");
    assert.equal(calls[0]?.init.body, JSON.stringify({ label: "useful" }), "请求体严格为 {label}");
    assert.deepEqual(ok, { feedback: { label: "useful", status: "sent", retry_at: null, code: null } });
    // 429：错误对象带 code、retryAt 与 feedback 投影
    const state = { label: "noise", status: "retryable", retry_at: 1_797_000_000_000, code: "feedback_upstream_limited" };
    respond = () => new Response(JSON.stringify({ error: "反馈服务限流，请稍后再试", code: "feedback_upstream_limited", retry_at: 1_797_000_000_000, feedback: state }), { status: 429, headers: { "Content-Type": "application/json" } });
    await assert.rejects(() => intelligenceApi.submitFeedback("item_1", "noise"), (err: unknown) => {
      assert.ok(err instanceof IntelligenceApiError);
      assert.equal(err.status, 429);
      assert.equal(err.code, "feedback_upstream_limited");
      assert.equal(err.message, "反馈服务限流，请稍后再试");
      assert.equal(err.retryAt, 1_797_000_000_000);
      assert.deepEqual(err.feedback, state);
      return true;
    });
    // 404 永久拒绝：retryAt 为 null
    respond = () => new Response(JSON.stringify({ error: "该记录已不在知识库中，无法反馈", code: "feedback_ku_not_found", retry_at: null }), { status: 404, headers: { "Content-Type": "application/json" } });
    await assert.rejects(() => intelligenceApi.submitFeedback("item_1", "useful"), (err: unknown) => err instanceof IntelligenceApiError && err.status === 404 && err.code === "feedback_ku_not_found" && err.retryAt === null && err.feedback === undefined);
    // 非 JSON 错误体也能产出带状态码的错误
    respond = () => new Response("Bad Gateway", { status: 502 });
    await assert.rejects(() => intelligenceApi.submitFeedback("item_1", "useful"), (err: unknown) => err instanceof IntelligenceApiError && err.status === 502 && /HTTP 502/.test(err.message));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test("四处来源链接都走 SourceLink：情报卡 / 证据页 / 公司档案 / 今日速览（按钮与锚点为独立兄弟节点）；不残留原始 source_url 的 <a href>", () => {
  const read = (path: string) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), "utf8");
  const sourceLink = read("intelligence/components/SourceLink.tsx");
  assert.match(sourceLink, /safeSourceUrl\(/);
  assert.match(sourceLink, /target="_blank"/);
  assert.match(sourceLink, /rel="noopener noreferrer"/);
  assert.match(sourceLink, /const href = safeSourceUrl\(url\)[\s\S]*?if \(href\) \{[\s\S]*?<a\s+href=\{href\}/, "只有白名单通过才渲染 <a>");

  const feedCard = read("intelligence/components/FeedCard.tsx");
  assert.match(feedCard, /<SourceLink url=\{item\.event\.source_url\}/);
  assert.match(feedCard, /<FeedbackActions itemId=\{item\.id\} feedback=\{feedback\} onStateChange=\{setFeedback\} compact \/>/);

  const itemPage = read("intelligence/pages/ItemPage.tsx");
  assert.match(itemPage, /<SourceLink url=\{event\.source_url\} name=\{event\.source_name\} missingText="无可用原文链接，仅能核对图谱记录" \/>/);
  assert.match(itemPage, /<FeedbackActions itemId=\{itemId\} feedback=\{item\.feedback\}/);
  assert.doesNotMatch(itemPage, /function EventLink|<a href=\{url\}/);

  const companyPage = read("intelligence/pages/CompanyPage.tsx");
  assert.match(companyPage, /<SourceLink url=\{event\.source_url\} name=\{event\.source_name\} missingText="无可用原文链接，仅能核对图谱记录" \/>/);
  assert.doesNotMatch(companyPage, /<a href=\{event\.source_url\}/);

  const digest = read("intelligence/components/TodayDigestCard.tsx");
  // 外层非交互容器 + 内层按钮 + 锚点为按钮的兄弟节点（不在 <button> 内嵌 <a>）
  assert.match(digest, /<div\s+className=\{`w-full text-left rounded-lg border border-gray-100 border-l-4/);
  assert.match(digest, /<button\s+type="button"\s+onClick=\{\(\) => onOpenItem\(entry\.item_id\)\}\s+className="w-full text-left cursor-pointer"\s+data-testid="digest-entry-open"\s*>/);
  assert.match(digest, /<\/button>\s*\{\/\* 原文锚点[\s\S]*?<div className="mt-1 text-\[11px\] text-gray-400">\s*<SourceLink url=\{entry\.source_url\} name=\{entry\.source_name\} \/>\s*<\/div>\s*<\/div>\s*\);/);
  // 打开详情的按钮内部不得出现锚点（按钮与锚点是独立兄弟节点）
  const openButton = digest.match(/<button\s+type="button"\s+onClick=\{\(\) => onOpenItem\(entry\.item_id\)\}[\s\S]*?<\/button>/);
  assert.ok(openButton, "应存在打开详情的按钮");
  assert.doesNotMatch(openButton[0], /<SourceLink|<a\b/);

  // 任何页面都不得直接把 source_url 渲染成 href
  for (const path of ["intelligence/components/FeedCard.tsx", "intelligence/pages/ItemPage.tsx", "intelligence/pages/CompanyPage.tsx", "intelligence/components/TodayDigestCard.tsx"]) {
    assert.doesNotMatch(read(path), /href=\{[^}]*source_url/, path);
  }
  // 新标签页链接一律带 noopener
  for (const path of ["intelligence/components/SourceLink.tsx", "intelligence/components/FeedCard.tsx", "intelligence/pages/ItemPage.tsx", "intelligence/pages/CompanyPage.tsx", "intelligence/components/TodayDigestCard.tsx"]) {
    assert.doesNotMatch(read(path), /target="_blank"(?![^>]*noopener)/, path);
  }
});

await test("关注页与批量导入：Sync 结果用 rankSyncCandidates 与短名 / 全称 / 代码展示，旧结果保留 rankEntityCandidates", () => {
  const read = (path: string) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), "utf8");
  const watchlist = read("intelligence/pages/WatchlistPage.tsx");
  assert.match(watchlist, /search\?\.source === "sync"\s*\?\s*rankSyncCandidates\(search\.candidates\)\s*:\s*rankEntityCandidates\(search\?\.candidates \?\? \[\], search\?\.query \?\? ""\)/);
  assert.match(watchlist, /candidateTitle\(candidate\)/);
  assert.match(watchlist, /candidateFullName\(candidate\)/);
  assert.match(watchlist, /candidateCodeLabel\(candidate\)/);
  assert.match(watchlist, /\{listedHighlight && <Badge tone="violet">上市主体<\/Badge>\}/);
  const batch = read("intelligence/components/BatchImportModal.tsx");
  assert.match(batch, /candidateTitle\(ent\)/);
  assert.match(batch, /candidateFullName\(ent\)/);
  assert.match(batch, /candidateCodeLabel\(ent\)/);
  assert.match(batch, /candidateTitle\(cand\)/);
  // FeedbackActions：409 / 429 / 503 的 retryAt 决定重试提示；提交体只含 label
  const actions = read("intelligence/components/FeedbackActions.tsx");
  assert.match(actions, /apiError\?\.feedback\) onStateChange\?\.\(mergeStates/);
  assert.match(actions, /retryAt: apiError\?\.retryAt \?\? null/);
  assert.match(actions, /labelBlockedReason/);
  assert.match(actions, /aria-live="polite"/);
});

await test("P2-1 修复：反馈按钮随截止到期恢复——到期的 sending 放行重试；只有顶层 retry_at 的 API 错误也禁用所有标签并纳入定时器", () => {
  const t0 = 1_700_000_000_000;
  const sending: FeedbackPublicState = { label: "useful", status: "sending", retry_at: t0 + 10_000, code: null };
  // 挂载态 1：feedback 回显 sending（409 或页面回显），没有错误
  assert.equal(labelBlockedReason(sending, t0, null), "sending", "租约未到期禁用");
  assert.equal(nextFeedbackDeadline([sending], null, t0), t0 + 10_000, "定时器对准租约截止");
  // 同一次挂载内定时器触发、now 推进到截止之后
  assert.equal(labelBlockedReason(sending, t0 + 10_000, null), null, "到期的 sending 放行重试");
  assert.equal(labelBlockedReason(sending, t0 + 20_000, null), null);
  assert.equal(effectiveFeedbackState(sending, t0).status, "sending");
  assert.equal(effectiveFeedbackState(sending, t0 + 10_000).status, "retryable", "到期后文案按可重试显示，不再显示发送中");
  assert.equal(nextFeedbackDeadline([sending], null, t0 + 10_000), null, "到期后不再安排刷新");
  // 没有截止的 sending 无法判断到期：维持禁用
  assert.equal(labelBlockedReason({ ...sending, retry_at: null }, t0 + 100_000, null), "sending");

  // 挂载态 2：首次反馈遇到只有顶层 retry_at 的共享 429 / 防刷 429 / 路由冷却 503（没有反馈记录）
  const errorRetryAt = t0 + 30_000;
  assert.equal(labelBlockedReason(undefined, t0, errorRetryAt), "cooldown", "错误截止未到期：无记录的标签也禁用");
  assert.equal(cooldownTimeFor(undefined, "cooldown", errorRetryAt, t0), errorRetryAt, "悬停提示用错误截止");
  assert.equal(nextFeedbackDeadline([], errorRetryAt, t0), errorRetryAt, "定时器把错误截止纳入");
  assert.equal(labelBlockedReason(undefined, t0 + 30_000, errorRetryAt), null, "错误截止到期后放行");
  assert.equal(nextFeedbackDeadline([], errorRetryAt, t0 + 30_000), null);
  // 其他标签同样受约束（共享 429 / 防刷 / 路由冷却是服务级或用户级，不是单标签）
  const noise: FeedbackPublicState = { label: "noise", status: "retryable", retry_at: null, code: "feedback_unavailable" };
  assert.equal(labelBlockedReason(noise, t0, errorRetryAt), "cooldown");
  // 同一按钮受多重限制：悬停提示显示有效截止的最大值（全局更晚时不再显示较早的标签截止）；定时器取最早到期
  assert.equal(cooldownTimeFor({ ...noise, retry_at: t0 + 5_000 }, "cooldown", errorRetryAt, t0), errorRetryAt, "全局截止更晚 → 显示全局截止");
  assert.equal(cooldownTimeFor({ ...noise, retry_at: t0 + 60_000 }, "cooldown", errorRetryAt, t0), t0 + 60_000, "标签截止更晚 → 显示标签截止");
  assert.equal(nextFeedbackDeadline([{ ...noise, retry_at: t0 + 5_000 }], errorRetryAt, t0), t0 + 5_000, "取最早到期");
  // sent / rejected 不受错误截止影响；到期 sending 叠加未到期错误仍按冷却禁用
  assert.equal(labelBlockedReason({ label: "useful", status: "sent", retry_at: null, code: null }, t0, errorRetryAt), "sent");
  assert.equal(labelBlockedReason({ label: "useful", status: "rejected", retry_at: null, code: "feedback_rejected" }, t0, errorRetryAt), "rejected");
  assert.equal(labelBlockedReason(sending, t0 + 20_000, errorRetryAt), "cooldown");
  assert.equal(cooldownTimeFor(sending, "cooldown", errorRetryAt, t0 + 20_000), errorRetryAt);

  // 源码契约：组件把对本标签生效的错误截止接入禁用判断与定时器；转圈只跟随未到期的 sending；到期 sending 文案按可重试显示；提交结束后重算时刻
  const actions = readFileSync(new URL("../../web/src/intelligence/components/FeedbackActions.tsx", import.meta.url), "utf8");
  assert.match(actions, /const errorDeadline = errorDeadlineFor\(error, label, clock\);/);
  assert.match(actions, /labelBlockedReason\(state, clock, errorDeadline\)/);
  assert.match(actions, /nextFeedbackDeadline\(feedback, errorRetryAt, now\)/);
  assert.match(actions, /const errorRetryAt = error\?\.retryAt \?\? null;/);
  assert.match(actions, /const sending = pending === label \|\| blocked === "sending";/);
  assert.match(actions, /cooldownTimeFor\(state, blocked === "cooldown" \? "cooldown" : null, errorDeadline, clock\)/);
  assert.match(actions, /feedbackStateText\(effectiveFeedbackState\(state, clock\)\)/);
  assert.match(actions, /setPending\(null\);\s*\/\/[^\n]*\n\s*setNow\(Date\.now\(\)\);/);
});

await test("复核 P2：记录级截止（409 租约 / 记录瞬态 503）只约束对应标签，同卡其他标签可独立提交；共享上游 429 / 用户防刷 / 路由冷却才锁全部标签；多重限制显示最大截止", () => {
  const t0 = 1_700_000_000_000;
  // 服务端带 scope：按 scope 判定
  assert.equal(feedbackErrorScope("feedback_sending", "label"), "label");
  assert.equal(feedbackErrorScope("feedback_upstream_limited", "service"), "service");
  assert.equal(feedbackErrorScope("feedback_rate_limited", "user"), "user");
  assert.equal(feedbackErrorScope("feedback_unavailable", "service"), "service", "路由冷却 503");
  assert.equal(feedbackErrorScope("feedback_unavailable", "label"), "label", "记录级瞬态 503");
  // 旧服务端不带 scope：按错误码推断，409 发送中只约束该标签
  assert.equal(feedbackErrorScope("feedback_sending", undefined), "label");
  assert.equal(feedbackErrorScope("feedback_upstream_limited", undefined), "service");
  assert.equal(feedbackErrorScope(undefined, undefined), "service");

  // 同一张卡：useful 取得记录级 409（租约截止 t0+10s），noise / wrong_attribution 没有反馈记录
  const recordError: FeedbackErrorState = { label: "useful", message: "反馈正在发送，请稍候", retryAt: t0 + 10_000, scope: "label" };
  const usefulSending: FeedbackPublicState = { label: "useful", status: "sending", retry_at: t0 + 10_000, code: null };
  const deadlineFor = (label: FeedbackLabel) => errorDeadlineFor(recordError, label, t0);
  assert.equal(deadlineFor("useful"), t0 + 10_000, "出错标签自身仍受截止约束");
  assert.equal(deadlineFor("noise"), null, "记录级截止不作用于其他标签");
  assert.equal(deadlineFor("wrong_attribution"), null);
  assert.equal(labelBlockedReason(usefulSending, t0, deadlineFor("useful")), "sending");
  assert.equal(labelBlockedReason(undefined, t0, deadlineFor("noise")), null, "另一标签可独立提交");
  assert.equal(labelBlockedReason(undefined, t0, deadlineFor("wrong_attribution")), null);
  // 定时器仍对准记录级截止（出错标签到点要恢复）
  assert.equal(nextFeedbackDeadline([usefulSending], recordError.retryAt, t0), t0 + 10_000);
  // 记录级瞬态 503（没有回显记录）：同样只约束出错标签
  const transient: FeedbackErrorState = { label: "wrong_attribution", message: "稍后重试", retryAt: t0 + 2_000, scope: "label" };
  assert.equal(errorDeadlineFor(transient, "noise", t0), null);
  assert.equal(errorDeadlineFor(transient, "wrong_attribution", t0), t0 + 2_000);

  // 共享上游 429 / 路由冷却（service）与用户防刷（user）：全部标签禁用到截止
  for (const scope of ["service", "user"] as const) {
    const shared: FeedbackErrorState = { label: "useful", message: "限流", retryAt: t0 + 30_000, scope };
    for (const label of ["useful", "noise", "wrong_attribution"] as const) {
      assert.equal(errorDeadlineFor(shared, label, t0), t0 + 30_000, `${scope} 作用域约束 ${label}`);
      assert.equal(labelBlockedReason(undefined, t0, errorDeadlineFor(shared, label, t0)), "cooldown");
    }
    // 到期后放行
    assert.equal(errorDeadlineFor(shared, "noise", t0 + 30_000), null);
  }

  // 多重限制取最大截止：标签自身 retry_at（t0+5s）+ 跨标签错误截止（t0+30s）→ 提示 t0+30s
  const noisePending: FeedbackPublicState = { label: "noise", status: "retryable", retry_at: t0 + 5_000, code: "feedback_unavailable" };
  const sharedError: FeedbackErrorState = { label: "useful", message: "限流", retryAt: t0 + 30_000, scope: "service" };
  const noiseDeadline = errorDeadlineFor(sharedError, "noise", t0);
  const blocked = labelBlockedReason(noisePending, t0, noiseDeadline);
  assert.equal(blocked, "cooldown");
  assert.equal(cooldownTimeFor(noisePending, blocked === "cooldown" ? "cooldown" : null, noiseDeadline, t0), t0 + 30_000, "显示有效截止的最大值");
  // 记录级错误只作用于出错标签时，其他标签只按自身截止提示
  assert.equal(cooldownTimeFor(noisePending, labelBlockedReason(noisePending, t0, deadlineFor("noise")) === "cooldown" ? "cooldown" : null, deadlineFor("noise"), t0), t0 + 5_000);

  // 源码契约：api.ts 透传 scope；组件按作用域计算每个标签的截止
  const api = readFileSync(new URL("../../web/src/intelligence/api.ts", import.meta.url), "utf8");
  assert.match(api, /scope\?: FeedbackRetryScope/);
  assert.match(api, /\{ retry_at: body\.retry_at \?\? null, scope: body\.scope, feedback: body\.feedback \}/);
  const actions = readFileSync(new URL("../../web/src/intelligence/components/FeedbackActions.tsx", import.meta.url), "utf8");
  assert.match(actions, /scope: feedbackErrorScope\(apiError\?\.code, apiError\?\.scope\)/);
  assert.match(actions, /return error\.scope === "label" && error\.label !== label \? null : error\.retryAt;/);
  assert.match(actions, /const pending = \[state\?\.retry_at, errorDeadline\]/);
  assert.match(actions, /return pending\.length > 0 \? Math\.max\(\.\.\.pending\) : null;/);
});

await test("复核 P2：两个截止重叠时每个标签的状态——记录退避 25s 与通道冷却 5s：其他标签 5s 后放行、本标签仍等到 25s；租约 10s 与通道冷却 30s：本标签租约到期后仍等到 30s，其他标签受共享截止", () => {
  const t0 = 1_700_000_000_000;
  // 1. 服务端返回 service / 通道截止 5s，噪音标签自己的 25s 退避经投影保留
  const noise: FeedbackPublicState = { label: "noise", status: "retryable", retry_at: t0 + 25_000, code: "feedback_unavailable" };
  const serviceError: FeedbackErrorState = { label: "noise", message: "反馈通道暂时不可用，请稍后重试", retryAt: t0 + 5_000, scope: "service" };
  const stateOf = (state: FeedbackPublicState | undefined, error: FeedbackErrorState, label: FeedbackLabel, now: number) => {
    const deadline = errorDeadlineFor(error, label, now);
    const blocked = labelBlockedReason(state, now, deadline);
    return { blocked, cooldownAt: cooldownTimeFor(state, blocked === "cooldown" ? "cooldown" : null, deadline, now) };
  };
  // 其他标签：只受共享截止 5s 限制，5s 后放行
  assert.deepEqual(stateOf(undefined, serviceError, "useful", t0), { blocked: "cooldown", cooldownAt: t0 + 5_000 });
  assert.deepEqual(stateOf(undefined, serviceError, "useful", t0 + 5_000), { blocked: null, cooldownAt: null }, "冷却结束后其他标签立即可提交");
  // 噪音本身：顶层截止到期后仍按投影里的 25s 记录退避等待，提示 25s
  assert.deepEqual(stateOf(noise, serviceError, "noise", t0), { blocked: "cooldown", cooldownAt: t0 + 25_000 }, "本标签取较晚截止");
  assert.deepEqual(stateOf(noise, serviceError, "noise", t0 + 5_500), { blocked: "cooldown", cooldownAt: t0 + 25_000 }, "通道恢复后仍是记录级退避");
  assert.deepEqual(stateOf(noise, serviceError, "noise", t0 + 25_000), { blocked: null, cooldownAt: null });
  // 定时器：先对准共享截止 5s，再对准噪音的 25s
  assert.equal(nextFeedbackDeadline([noise], serviceError.retryAt, t0), t0 + 5_000);
  assert.equal(nextFeedbackDeadline([noise], serviceError.retryAt, t0 + 5_000), t0 + 25_000);

  // 2. 409（发送中租约 10s）叠加通道冷却 30s：服务端返回 service / 30s，投影保留租约
  const sending: FeedbackPublicState = { label: "useful", status: "sending", retry_at: t0 + 10_000, code: null };
  const leaseError: FeedbackErrorState = { label: "useful", message: "反馈正在发送，请稍候", retryAt: t0 + 30_000, scope: "service" };
  // 其他标签：受共享截止 30s 限制（通道实际仍冷却）
  assert.deepEqual(stateOf(undefined, leaseError, "noise", t0), { blocked: "cooldown", cooldownAt: t0 + 30_000 });
  assert.deepEqual(stateOf(undefined, leaseError, "noise", t0 + 30_000), { blocked: null, cooldownAt: null });
  // 本标签：租约到期前显示发送中；到期后仍冷却到通道截止（较晚者）
  assert.deepEqual(stateOf(sending, leaseError, "useful", t0), { blocked: "sending", cooldownAt: null });
  assert.deepEqual(stateOf(sending, leaseError, "useful", t0 + 10_000), { blocked: "cooldown", cooldownAt: t0 + 30_000 });
  assert.deepEqual(stateOf(sending, leaseError, "useful", t0 + 30_000), { blocked: null, cooldownAt: null });
  // 通道可用时的普通 409：label / 租约截止，其他标签不受影响
  const plainLease: FeedbackErrorState = { label: "useful", message: "反馈正在发送，请稍候", retryAt: t0 + 10_000, scope: "label" };
  assert.equal(errorDeadlineFor(plainLease, "noise", t0), null);
  assert.equal(labelBlockedReason(undefined, t0, errorDeadlineFor(plainLease, "noise", t0)), null);
  assert.equal(labelBlockedReason(sending, t0, errorDeadlineFor(plainLease, "useful", t0)), "sending");
  assert.equal(labelBlockedReason(sending, t0 + 10_000, errorDeadlineFor(plainLease, "useful", t0 + 10_000)), null, "租约到期即可重试");
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
