// issue #51 前端体验回归（纯函数 + 源码契约，无 DOM）
// 运行: npx tsx tests/unit/issue-51-ux.test.ts
// 覆盖: 来源感知返回、关注页连续关注/候选排序、聊天空态场景卡片、情报卡单一收藏入口

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  backLabelForPath, companyPath, isAppPath, itemPath, resolveBackTarget, sourcePathOf, withFrom,
} from "../../web/src/workspace/back.ts";
import { isExactEntityMatch, listedEntityScore, rankEntityCandidates } from "../../web/src/intelligence/format.ts";
import type { EntityCandidate } from "../../web/src/intelligence/types.ts";
import { buildChatSuggestions } from "../../web/src/components/chatSuggestions.ts";

const read = (path: string): string => readFileSync(path, "utf8");

function candidate(overrides: Partial<EntityCandidate> & { id: string; name: string }): EntityCandidate {
  return {
    entity_type: "Company",
    aliases: [overrides.name],
    resolution_status: "verified",
    kg_entity_id: `ent_${overrides.id}`,
    subscribable: true,
    ...overrides,
  };
}

// ─── 返回路径解析 ───

test("isAppPath 只接受站内 /app 路径，拒绝外链、协议相对、穿越与空白控制字符", () => {
  assert.equal(isAppPath("/app"), true);
  assert.equal(isAppPath("/app/watchlist?filter=all"), true);
  assert.equal(isAppPath("/app/intelligence/abc?from=%2Fapp%2Fsaved"), true);
  for (const bad of [
    "", null, undefined, "https://evil.example/app", "//evil.example/app", "/application",
    "/app/../admin", "/app/x/../y", "/app\\watchlist", "/app//x", "/app\n/x", "/other",
  ]) {
    assert.equal(isAppPath(bad as string | null | undefined), false, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test("resolveBackTarget 按来源路径返回并生成对应文案", () => {
  assert.deepEqual(resolveBackTarget("/app/intelligence/i1?from=%2Fapp%2Fsaved", "/app"), { label: "收藏", path: "/app/saved" });
  assert.deepEqual(resolveBackTarget("/app/company/c1", "/app/watchlist"), { label: "关注", path: "/app/watchlist" });
  assert.deepEqual(resolveBackTarget("/app/intelligence/i1", "/app"), { label: "情报", path: "/app" });
  assert.deepEqual(resolveBackTarget("/app/company/c1?from=%2Fapp%2Fwatchlist", "/app/watchlist"), { label: "关注", path: "/app/watchlist" });

  // 嵌套来源：情报详情 → 公司档案，返回到带自己来源的详情页
  const nested = resolveBackTarget("/app/company/c1?from=%2Fapp%2Fintelligence%2Fi1%3Ffrom%3D%252Fapp", "/app/watchlist");
  assert.deepEqual(nested, { label: "情报详情", path: "/app/intelligence/i1?from=%2Fapp" });
  // 再解析一次即可回到最初的情报首页
  assert.deepEqual(resolveBackTarget(nested.path, "/app"), { label: "情报", path: "/app" });
});

test("resolveBackTarget 对非法来源或指向自身的来源回退到兜底页", () => {
  assert.deepEqual(resolveBackTarget("/app/company/c1?from=https%3A%2F%2Fevil.example", "/app/watchlist"), { label: "关注", path: "/app/watchlist" });
  assert.deepEqual(resolveBackTarget("/app/company/c1?from=%2Fapp%2Fcompany%2Fc1", "/app/watchlist"), { label: "关注", path: "/app/watchlist" });
  assert.deepEqual(resolveBackTarget("/app/intelligence/i1?from=%2Fapp%2Fintelligence%2Fi1%3Ffrom%3D%252Fapp", "/app"), { label: "情报", path: "/app" });
  assert.equal(sourcePathOf("/app/intelligence/i1", "/app"), "/app");
  assert.equal(sourcePathOf("/app/intelligence/i1?from=%2Fapp%2Fsaved", "/app"), "/app/saved");
});

test("backLabelForPath 与 withFrom / path 构造", () => {
  assert.equal(backLabelForPath("/app/company/x"), "公司档案");
  assert.equal(backLabelForPath("/app/research/s1"), "调查");
  assert.equal(backLabelForPath("/app/settings"), "设置");
  assert.equal(backLabelForPath("/app"), "情报");

  assert.equal(withFrom("/app/company/c1", "/app/saved?x=1"), "/app/company/c1?from=%2Fapp%2Fsaved%3Fx%3D1");
  assert.equal(withFrom("/app/company/c1?tab=events", "/app"), "/app/company/c1?tab=events&from=%2Fapp");
  assert.equal(withFrom("/app/company/c1", "/app/company/c1"), "/app/company/c1", "来源是自身时不追加");
  assert.equal(withFrom("/app/company/c1", "https://evil.example"), "/app/company/c1", "非法来源不追加");
  assert.equal(withFrom("/app/company/c1", null), "/app/company/c1");
  assert.equal(itemPath("a/b"), "/app/intelligence/a%2Fb");
  assert.equal(companyPath("c 1"), "/app/company/c%201");
});

// ─── 候选排序 / 上市主体标识 ───

// 形状取自线上验证数据 docs/intelligence/kg-validation-data.json 的「京东方」候选
const jdCandidates: EntityCandidate[] = [
  candidate({ id: "c1", name: "北京京东方聚晟科技有限公司", aliases: ["北京京东方聚晟科技有限公司", "京东方聚晟"] }),
  candidate({ id: "c2", name: "京东方能源科技股份有限公司", aliases: ["京东方能源科技股份有限公司", "京东方能源", "京东方"] }),
  candidate({ id: "c3", name: "美国国防部", entity_type: "Organization", aliases: ["美国国防部", "五角大楼", "国防部", "DOD"], subscribable: false, blocked_reason: "非公司主体" }),
  candidate({ id: "c4", name: "京东方A", aliases: ["京东方A", "京东方", "BOE"] }),
];

test("rankEntityCandidates：同名候选中上市主体排前并唯一标识，不可关注候选沉底", () => {
  const ranked = rankEntityCandidates(jdCandidates, "京东方");
  assert.deepEqual(ranked.map((row) => row.candidate.name), [
    "京东方A", "京东方能源科技股份有限公司", "北京京东方聚晟科技有限公司", "美国国防部",
  ]);
  assert.equal(ranked.at(-1)?.candidate.subscribable, false, "不可关注候选必须排在最后");
  assert.equal(ranked[0].listedHighlight, true, "京东方A 应被标识为上市主体");
  assert.equal(ranked.filter((row) => row.listedHighlight).length, 1, "同名组只标识得分最高且严格领先的一个");
  assert.equal(ranked[1].listedHighlight, false);
  assert.ok(listedEntityScore(jdCandidates[3]) > listedEntityScore(jdCandidates[1]));
  assert.ok(listedEntityScore(jdCandidates[1]) > listedEntityScore(jdCandidates[0]));
});

test("rankEntityCandidates：无同名歧义或得分并列时不打上市主体标", () => {
  // 单个候选（如「特斯拉」）没有可比较对象，不打标
  const single = rankEntityCandidates([candidate({ id: "t1", name: "特斯拉", aliases: ["特斯拉", "TSLA"] })], "特斯拉");
  assert.equal(single.length, 1);
  assert.equal(single[0].listedHighlight, false);

  // 同名并列：两家都有 A 股简称标记、同分，不厚此薄彼
  const tied = rankEntityCandidates([
    candidate({ id: "d1", name: "京东方A", aliases: ["京东方A", "京东方"] }),
    candidate({ id: "d2", name: "京东方A", aliases: ["京东方A", "京东方"] }),
  ], "京东方");
  assert.deepEqual(tied.map((row) => row.listedHighlight), [false, false]);

  // 同名的两个候选：带证券代码别名的领先者被标识
  const coded = rankEntityCandidates([
    candidate({ id: "n1", name: "宁德时代", aliases: ["宁德时代"] }),
    candidate({ id: "n2", name: "宁德时代", aliases: ["宁德时代", "300750.SZ"] }),
  ], "宁德时代");
  assert.equal(coded.find((row) => row.candidate.id === "n2")?.listedHighlight, true);
  assert.equal(coded.find((row) => row.candidate.id === "n1")?.listedHighlight, false);

  // 人物 / 产品等非公司主体不参与上市主体加分
  assert.equal(listedEntityScore(candidate({ id: "p1", name: "京东方A", aliases: [], entity_type: "Person" })), 0);
  assert.equal(listedEntityScore(candidate({ id: "p2", name: "京东方A", aliases: [], entity_type: "Product" })), 0);
});

test("isExactEntityMatch 忽略大小写、全半角与空白，并检查别名", () => {
  assert.equal(isExactEntityMatch({ name: "京东方A", aliases: ["BOE"] }, " 京东方Ａ "), true);
  assert.equal(isExactEntityMatch({ name: "京东方A", aliases: ["BOE"] }, "boe"), true);
  assert.equal(isExactEntityMatch({ name: "京东方A", aliases: ["BOE"] }, "京东方"), false);
  assert.equal(isExactEntityMatch({ name: "京东方A", aliases: ["BOE"] }, "   "), false);
});

// ─── 聊天空态场景卡片 ───

test("buildChatSuggestions：无关注时返回 3 张通用兜底卡片", () => {
  const cards = buildChatSuggestions([]);
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map((c) => c.id), ["fallback-supply-chain", "fallback-overseas", "fallback-compare"]);
  for (const card of cards) {
    assert.ok(card.badge && card.title && card.description && card.prompt);
  }
  // 空白名称视为无关注；兜底卡片每次返回新对象
  const blank = buildChatSuggestions(["", "   "]);
  assert.deepEqual(blank.map((c) => c.id), cards.map((c) => c.id));
  blank[0].title = "被修改";
  assert.notEqual(buildChatSuggestions([])[0].title, "被修改");
});

test("buildChatSuggestions：1 家公司生成风险排查 / 上下游关系 / 事件追踪", () => {
  const cards = buildChatSuggestions(["宁德时代"]);
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map((c) => c.badge), ["风险排查", "上下游关系", "事件追踪"]);
  assert.equal(new Set(cards.map((c) => c.id)).size, 3);
  assert.equal(new Set(cards.map((c) => c.title)).size, 3);
  for (const card of cards) {
    assert.ok(card.prompt.includes("宁德时代"), `${card.id} 提示词应包含关注公司名`);
  }
});

test("buildChatSuggestions：2 家公司生成对比与多跳推理，包含两家公司名", () => {
  const cards = buildChatSuggestions(["宁德时代", "比亚迪"]);
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map((c) => c.badge), ["风险排查", "公司对比", "多跳推理"]);
  const compare = cards.find((c) => c.id === "compare");
  assert.ok(compare?.prompt.includes("宁德时代") && compare.prompt.includes("比亚迪"));
  assert.ok(compare?.title.includes("宁德时代") && compare.title.includes("比亚迪"));
});

test("buildChatSuggestions：≥3 家去重、去空白后取前 3 家生成组合扫描", () => {
  const cards = buildChatSuggestions([" 宁德时代 ", "宁德时代", "比亚迪", "", "   ", "比亚迪", "隆基绿能", "贵州茅台"]);
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map((c) => c.badge), ["风险排查", "公司对比", "组合扫描"]);
  const scan = cards.find((c) => c.id === "portfolio");
  assert.ok(scan);
  for (const name of ["宁德时代", "比亚迪", "隆基绿能"]) assert.ok(scan.prompt.includes(name));
  assert.ok(!scan.prompt.includes("贵州茅台"), "只取前 3 家，避免提示词过长");
  assert.equal(scan.title.match(/「[^」]+」/g)?.length, 3);
});

// ─── 源码契约 ───

test("源码契约：FeedCard 仅保留底部一处收藏按钮，ItemPage 移除重复桌面返回按钮", () => {
  const feedCard = read("web/src/intelligence/components/FeedCard.tsx");
  assert.equal(feedCard.match(/onToggleSave\(item\)/g)?.length, 1, "情报卡只应有一个收藏入口");
  assert.ok(!feedCard.includes('aria-label={item.saved_at ? "取消收藏" : "收藏"}'), "旧的右上角收藏图标应移除");
  assert.ok(feedCard.includes('{item.saved_at ? "已收藏" : "收藏"}'));

  const itemPage = read("web/src/intelligence/pages/ItemPage.tsx");
  assert.ok(!itemPage.includes("返回情报"), "证据详情页不再有独立的桌面返回按钮");
  assert.ok(!itemPage.includes("hidden md:inline-flex"), "不应保留旧的桌面专用返回按钮");
  assert.ok(itemPage.includes("withFrom(companyPath(target.id), currentPath())"));
});

test("源码契约：Shell 返回入口桌面与移动端都显示并按来源文案标注", () => {
  const shell = read("web/src/workspace/Shell.tsx");
  assert.ok(shell.includes("aria-label={`返回${back.label}`}"));
  assert.ok(shell.includes("返回{back.label}"));
  const start = shell.indexOf("{back ? (");
  // #74 起返回分支后还有 headerLead 分支（移动端抽屉入口）：只检查返回按钮本身
  const buttonStart = shell.indexOf("<button", start);
  const end = shell.indexOf("</button>", buttonStart);
  assert.ok(start >= 0 && buttonStart > start && end > buttonStart);
  assert.ok(!shell.slice(buttonStart, end).includes("md:hidden"), "返回按钮不能只在移动端显示");

  const appShell = read("web/src/workspace/AppShell.tsx");
  assert.ok(appShell.includes('resolveBackTarget(path, "/app/watchlist")'));
  assert.ok(appShell.includes('resolveBackTarget(path, "/app")'));
  assert.ok(appShell.includes("<CompanyPage entityId={route.id} back={back} />"), "公司档案接收来源感知返回目标");
  assert.ok(appShell.includes("<ItemPage itemId={route.id} back={back} />"), "证据详情接收来源感知返回目标");
});

test("源码契约：所有进入详情/档案的入口都携带 from，关注页保留搜索并给出已关注状态与 Toast", () => {
  assert.ok(read("web/src/intelligence/pages/FeedPage.tsx").includes("withFrom(itemPath(id), currentPath())"));
  assert.ok(read("web/src/intelligence/pages/SavedPage.tsx").includes("withFrom(itemPath(id), currentPath())"));

  const watchlist = read("web/src/intelligence/pages/WatchlistPage.tsx");
  assert.ok(watchlist.includes("rankEntityCandidates("), "关注页使用候选排序与上市主体标识");
  assert.ok(watchlist.includes('data-testid="watch-toast"'));
  assert.ok(watchlist.includes("查看公司档案"));
  assert.ok(watchlist.includes("已关注"));
  assert.ok(watchlist.includes('aria-label="清空搜索"'));
  assert.ok(watchlist.includes("withFrom(companyPath(candidate.id), currentPath())"));
  // 关注成功后不 navigate、不清空搜索词：入口函数只负责跳转公司档案
  assert.ok(!/const watch = useCallback[\s\S]*?navigate\(/.test(watchlist.slice(watchlist.indexOf("const watch = useCallback"), watchlist.indexOf("const clearSearch"))));
});

test("源码契约：聊天空态卡片可点击填入，聊天页接入了已关注公司", () => {
  const chatView = read("web/src/components/ChatView.tsx");
  assert.ok(chatView.includes("buildChatSuggestions("));
  assert.ok(chatView.includes('data-testid="chat-suggestion"'));
  assert.ok(chatView.includes("draftKey={draftSeq}"));
  assert.ok(chatView.includes("onClick={() => onPick(card.prompt)}"));

  const userApp = read("web/src/components/UserApp.tsx");
  assert.ok(userApp.includes("intelligenceApi.watchlist()"));
  assert.ok(userApp.includes("watchedCompanies={watchedCompanies}"));
  assert.ok(!read("web/src/components/chatSuggestions.ts").includes("import "), "场景卡片生成器应保持无依赖");
});
