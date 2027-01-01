// fin-trace #74 阶段 1 前端回归：品牌、常驻导航外壳、报告路由、会话搜索、实体下钻、公开页凭据解析、
// 公开快照渲染与打印路径的源码契约。
// 运行: npx tsx tests/unit/sprint4b-web.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf-8");

type ReportContentModule = { ReportContent: (props: Record<string, unknown>) => unknown };
let reportContentLoader: Promise<ReportContentModule> | null = null;
function loadReportContent(): Promise<ReportContentModule> {
  reportContentLoader ??= (async () => {
    const outDir = resolve("node_modules/.cache/fin-trace-tests");
    mkdirSync(outDir, { recursive: true });
    const result = await build({
      entryPoints: ["web/src/research/ReportContent.tsx"],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      logLevel: "silent",
      loader: { ".css": "empty" },
      plugins: [{
        name: "externalize-bare-imports",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, (args) => ({ path: args.path, external: true }));
        },
      }],
    });
    const outFile = resolve(outDir, "report-content.mjs");
    writeFileSync(outFile, result.outputFiles[0].text, "utf8");
    return (await import(pathToFileURL(outFile).href)) as ReportContentModule;
  })();
  return reportContentLoader;
}

// ─── 纯函数 ───
const { parseRoute, isKnownAppPath } = await import("../../web/src/workspace/route.ts");
const { backLabelForPath, reportPath, reportIdOf, isReportId } = await import("../../web/src/workspace/back.ts");
const { filterSessions, normalizeSessionQuery, sessionEmptyMessage } = await import("../../web/src/components/session-search.ts");
const { resolveEntitySearch, matchesClickedName, EntitySearchCache, ENTITY_MIN_LENGTH } = await import("../../web/src/research/entity-resolver.ts");
const { reportTokenFromHash } = await import("../../web/src/research/public-token.ts");
const { snapshotToSummary, reportStatus, findMessageReport, parseSummaryContent } = await import("../../web/src/research/report-model.ts");
const { buildReportShareLink } = await import("../../web/src/api.ts");
const historical = JSON.parse(readFileSync(new URL("../e2e/output/scenario-3-multi-hop.json", import.meta.url), "utf8"));

test("品牌：Web / PWA 用户可见文案统一为 FinTrace，不再出现 Graph Explorer", () => {
  for (const file of [
    "web/index.html", "web/public/manifest.webmanifest", "web/public/sw.js",
    "web/src/components/Landing.tsx", "web/src/components/UserAuthPage.tsx", "web/src/components/ShareView.tsx",
    "web/src/admin/AdminApp.tsx", "web/src/components/ChatView.tsx", "web/src/components/UserApp.tsx", "web/src/workspace/Shell.tsx",
  ]) {
    assert.ok(!/Graph Explorer/i.test(read(file)), `${file} 不应再出现 Graph Explorer`);
  }
  const html = read("web/index.html");
  assert.match(html, /<title>FinTrace · 金融知识图谱调查<\/title>/);
  assert.match(html, /apple-mobile-web-app-title" content="FinTrace"/);
  assert.match(html, /<meta name="theme-color"/);
  const manifest = JSON.parse(read("web/public/manifest.webmanifest")) as { name: string; short_name: string; start_url: string; display: string };
  assert.equal(manifest.name, "FinTrace");
  assert.equal(manifest.short_name, "FinTrace");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.match(read("web/src/workspace/Shell.tsx"), /FinTrace/);
  // 工作区包名与 Service Worker 缓存键是部署契约，保持不变
  assert.equal(JSON.parse(read("web/package.json")).name, "graph-explorer");
  assert.match(read("web/public/sw.js"), /graph-explorer-\$\{CACHE_VERSION\}/);
});

test("路由：/app/research/:id?report= 解析为报告路由，非法 report 退回聊天；返回文案标注调查报告", () => {
  assert.deepEqual(parseRoute("/app/research/s1?report=toolu_1", false), { name: "report", sessionId: "s1", reportId: "toolu_1" });
  assert.deepEqual(parseRoute("/app/research/s1", true), { name: "chat", sessionId: "s1" });
  assert.deepEqual(parseRoute("/app/research/s1?report=", true), { name: "chat", sessionId: "s1" }, "空 report 不是报告路由");
  assert.deepEqual(parseRoute("/app/research/s1?report=has%20space", true), { name: "chat", sessionId: "s1" }, "含空白的 report 非法");
  assert.deepEqual(parseRoute("/app/research/a%2Fb?report=t", true), { name: "report", sessionId: "a/b", reportId: "t" }, "会话 ID 解码");
  assert.deepEqual(parseRoute("/app/research", true), { name: "chat", sessionId: null });

  assert.equal(reportPath("s1", "toolu_1"), "/app/research/s1?report=toolu_1");
  assert.equal(reportPath("s/1", null), "/app/research/s%2F1");
  assert.equal(reportIdOf("/app/research/s1?report=toolu_1"), "toolu_1");
  assert.equal(reportIdOf("/app/research/s1?report=a%20b"), null);
  assert.equal(reportIdOf("/app/research/s1"), null);
  assert.equal(isReportId("x".repeat(201)), false);
  assert.equal(isReportId(""), false);
  assert.equal(isReportId(null), false);
  assert.equal(isReportId("toolu_abc"), true);
  assert.equal(backLabelForPath("/app/research/s1?report=t"), "调查报告");
  assert.equal(backLabelForPath("/app/research/s1"), "调查");
  assert.equal(backLabelForPath("/app/research/s1?from=/app/company/x"), "调查", "只有 report 参数才算报告来源");
  assert.equal(backLabelForPath("/app/watchlist"), "关注");
  assert.equal(backLabelForPath("/nope"), "情报");
});

test("已知路径守卫：会话 / 报告深链 /app/research/:id 不会被重定向回首页（基线回归：原正则只放行 /app/research 本身）", () => {
  for (const on of [true, false]) {
    assert.equal(isKnownAppPath("/app/research/s1", on), true, `research/:id (intelligence=${on})`);
    assert.equal(isKnownAppPath("/app/research/", on), true, "尾斜杠归一化");
    assert.equal(isKnownAppPath("/app/research", on), true);
    assert.equal(isKnownAppPath("/app/research/a/b", on), false, "多余层级视为未知");
    assert.equal(isKnownAppPath("/app", on), true);
    assert.equal(isKnownAppPath("/app/unknown", on), false);
    assert.equal(isKnownAppPath("/app/company/x", on), on, "情报页只在模块开启时已知");
    assert.equal(isKnownAppPath("/app/watchlist", on), on);
  }
  // 外壳的守卫必须走这个函数，而不是内联正则
  assert.match(read("web/src/workspace/AppShell.tsx"), /isKnownAppPath\(pathname, intelligenceOn\)/);
  assert.ok(!/research\(\\\/\|\$\)/.test(read("web/src/workspace/AppShell.tsx")), "旧的内联正则已移除");
});

test("会话搜索：去首尾空白、大小写不敏感子串匹配、空查询返回原列表；空态区分无会话与无结果", () => {
  const sessions = [
    { id: "1", title: "英伟达供应链", created_at: "", updated_at: "", message_count: 0 },
    { id: "2", title: "Tesla 财报", created_at: "", updated_at: "", message_count: 0 },
    { id: "3", title: "", created_at: "", updated_at: "", message_count: 0 },
  ];
  assert.equal(normalizeSessionQuery("  Tesla   财报 "), "tesla 财报");
  assert.deepEqual(filterSessions(sessions, "供应链").map((s) => s.id), ["1"]);
  assert.deepEqual(filterSessions(sessions, "TESLA").map((s) => s.id), ["2"]);
  assert.deepEqual(filterSessions(sessions, "   ").map((s) => s.id), ["1", "2", "3"]);
  assert.deepEqual(filterSessions(sessions, "不存在"), []);
  assert.notEqual(filterSessions(sessions, ""), sessions, "返回新数组");
  assert.equal(sessionEmptyMessage(0, ""), "还没有会话，点击「新会话」开始第一次调查");
  assert.equal(sessionEmptyMessage(3, "abc"), "没有标题包含「abc」的会话");
  assert.equal(sessionEmptyMessage(3, ""), "");
});

function candidate(overrides: Record<string, unknown>) {
  return {
    id: "e1", name: "京东方A", entity_type: "company", aliases: ["BOE"], resolution_status: "resolved", kg_entity_id: "kg_1", subscribable: true,
    ...overrides,
  } as never;
}
const response = (candidates: unknown[], extra: Record<string, unknown> = {}) =>
  ({ query: "q", candidates, ambiguous: candidates.length > 1, source: "kg", degraded: false, message: "", ...extra }) as never;

test("实体下钻：唯一且核验的精确匹配直达；多个候选 / 非精确展示候选列表；未命中与停用给出说明", () => {
  assert.equal(ENTITY_MIN_LENGTH, 2);
  assert.equal(resolveEntitySearch(response([candidate({})]), "京东方A").kind, "unique");
  assert.equal(resolveEntitySearch(response([candidate({ name: "京东方科技集团股份有限公司", short_name: "京东方A", kg_entity_id: null })], { source: "sync" }), "京东方A").kind, "unique", "简称精确命中且可关注");
  assert.equal(resolveEntitySearch(response([candidate({})]), "BOE").kind, "unique", "别名精确命中");
  assert.equal(resolveEntitySearch(response([candidate({})]), " boe ").kind, "unique", "忽略大小写与空白");

  const two = resolveEntitySearch(response([candidate({ id: "a" }), candidate({ id: "b", name: "京东方B" })]), "京东方");
  assert.equal(two.kind, "candidates");
  if (two.kind === "candidates") {
    assert.equal(two.candidates.length, 2);
    assert.equal(two.ambiguous, true);
    assert.match(two.message, /2 个/);
  }
  const blocked = resolveEntitySearch(response([candidate({ subscribable: false })]), "京东方A");
  assert.equal(blocked.kind, "candidates");
  if (blocked.kind === "candidates") assert.match(blocked.message, /未核验|不支持/);
  const fuzzy = resolveEntitySearch(response([candidate({ name: "京东方科技集团" })]), "京东方");
  assert.equal(fuzzy.kind, "candidates", "非精确命中不直达");
  assert.equal(resolveEntitySearch(response([]), "京东方").kind, "none");
  assert.equal(resolveEntitySearch(null, "京东方").kind, "none");
  assert.equal(resolveEntitySearch(response([candidate({})]), "京").kind, "unavailable", "名称过短");
  assert.equal(resolveEntitySearch(response([candidate({})]), "").kind, "unavailable");
  assert.equal(matchesClickedName(candidate({ display_name: "京东方" }), "京东方"), true);
  assert.equal(matchesClickedName(candidate({ aliases: ["ＢＯＥ"] }), "boe"), true, "全角归一化");
  assert.equal(matchesClickedName(candidate({}), ""), false);
});

test("实体下钻缓存：同名词并发合并、TTL 内复用、过期重新请求、失败不缓存、清空后丢弃", async () => {
  const cache = new EntitySearchCache(50);
  let calls = 0;
  const fetcher = async () => { calls++; return response([candidate({})]); };
  const [a, b] = await Promise.all([cache.lookup("京东方", fetcher), cache.lookup(" 京东方 ", fetcher)]);
  assert.equal(calls, 1, "并发请求合并");
  assert.equal(a, b);
  assert.equal(await cache.lookup("京东方", fetcher), a, "TTL 内复用同一结果");
  assert.equal(calls, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await cache.lookup("京东方", fetcher);
  assert.equal(calls, 2, "过期后重新请求");
  let failingCalls = 0;
  const failing = async () => { failingCalls++; throw new Error("网络错误"); };
  await assert.rejects(cache.lookup("失败", failing));
  await assert.rejects(cache.lookup("失败", failing));
  assert.equal(failingCalls, 2, "失败结果不缓存，允许重试");
  cache.clear();
  await cache.lookup("京东方", fetcher);
  assert.equal(calls, 3, "清空后重新请求");
});

test("公开页凭据：只接受 URL 片段中的 base64url 串，长度 16–128；分享链接不把凭据放进查询串或路径", () => {
  const token = "A".repeat(43);
  assert.equal(reportTokenFromHash(`#${token}`), token);
  assert.equal(reportTokenFromHash(token), token);
  assert.equal(reportTokenFromHash("#  short  "), null, "过短");
  assert.equal(reportTokenFromHash("#has+slash/and=equals"), null);
  assert.equal(reportTokenFromHash(""), null);
  assert.equal(reportTokenFromHash("#" + "A".repeat(129)), null);
  // buildReportShareLink 读 window.location.origin（浏览器内使用；这里提供最小 mock）
  const winDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: { location: { origin: "https://fin.example" } }, configurable: true, writable: true });
  try {
    const link = new URL(buildReportShareLink(token), "https://fin.example");
    assert.equal(link.pathname, "/report");
    assert.equal(link.search, "", "凭据不进查询串（不会出现在服务器日志 / Referer）");
    assert.equal(link.hash, `#${token}`);
  } finally {
    if (winDescriptor) Object.defineProperty(globalThis, "window", winDescriptor); else delete (globalThis as Record<string, unknown>).window;
  }
});

test("公开快照 → 摘要：notes 单独返回并并入局限；缺省字段回退；凭据页不出现追问与工具栏", async () => {
  const summary = {
    goal: historical.goal, seed_entities: historical.seed_entities, findings: historical.result.findings, event_threads: historical.result.event_threads,
    reliability_note: historical.result.exploration_meta.reliability_note,
    stats: { ...historical.result.exploration_meta.stats, completion_reason: historical.result.exploration_meta.completion_reason },
  };
  const snapshot = { version: 1, generated_at: "2026-07-01T00:00:00Z", notes: ["分享时只保留前 30 条发现", "", 5], evidence_records: undefined, ...summary } as never;
  const { summary: restored, notes } = snapshotToSummary(snapshot);
  assert.equal(restored.goal, historical.goal);
  assert.deepEqual(restored.seed_entities, historical.seed_entities);
  assert.equal(restored.evidence_records, undefined, "没有证据记录时不补造");
  assert.deepEqual(notes, ["分享时只保留前 30 条发现"], "空串与非字符串被过滤");
  const status = reportStatus(restored, notes);
  assert.ok(status.limitations.includes("分享时只保留前 30 条发现"));
  assert.equal(reportStatus(restored, [...notes, ...notes]).limitations.filter((item) => item === notes[0]).length, 1, "去重");

  const content = JSON.stringify(summary);
  assert.equal(parseSummaryContent(content)?.goal, historical.goal);
  assert.equal(parseSummaryContent("not json"), null);
  assert.equal(parseSummaryContent(JSON.stringify({ goal: "g", findings: [], event_threads: "x" })), null, "event_threads 非数组不是摘要");
  const mixed = [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "graph_explore", input: {} }, { type: "tool_result", tool_use_id: "t1", content }] }];
  const located = findMessageReport(mixed as never, "t1");
  assert.equal(located?.summary.goal, historical.goal);
  assert.equal(located?.hasToolUse, true);
  assert.equal(findMessageReport(mixed as never, "t2"), null);
  assert.equal(findMessageReport(mixed as never, ""), null);

  // 公开模式渲染：标题、发现、脉络、局限与页脚；没有追问 / 分享 / 工具栏 / 实体链接
  // 根目录测试没有 web 的 jsx 配置：用 esbuild 把组件打成 ESM 临时文件，bare import 全部 external 以复用同一个 React
  const { ReportContent } = await loadReportContent();
  const html = renderToStaticMarkup(createElement(ReportContent as never, { summary: restored, notes, mode: "public", generatedAt: "2026-07-01T00:00:00Z" }));
  assert.match(html, /class="rc-section"/);
  assert.match(html, /<h1[^>]*>英伟达和特斯拉之间通过哪些中间实体产生关联<\/h1>/, "调查目标作为标题");
  assert.match(html, /rc-limitations/, "公开页渲染局限章节");
  assert.ok(html.includes("探索被强制终止"), "模型局限保留");
  assert.ok(html.includes("分享时只保留前 30 条发现"), "投影说明渲染在公开页");
  assert.match(html, /快照生成于 2026\/07\/01/, "快照生成时间");
  assert.ok(!html.includes("追问"), "公开页没有追问");
  assert.ok(!html.includes("复制 Markdown"), "公开页没有复制工具栏");
  assert.ok(!html.includes("entity-link"), "公开页不渲染实体下钻");
  // 工作台模式：带追问入口（操作栏与容器外壳由 ResearchWorkbench 提供）
  const workbench = renderToStaticMarkup(createElement(ReportContent as never, { summary: restored, notes, mode: "workbench", onFollowUp: () => {} }));
  assert.ok(workbench.includes("带着发现追问"), "工作台模式渲染追问入口");
  assert.ok(!workbench.includes("快照生成于"), "工作台模式不显示快照时间");
});

test("源码契约：公开页与分享弹层的鉴权 / 缓存 / 外链策略", () => {
  const api = read("web/src/api.ts");
  assert.match(api, /credentials: "omit"/, "公开快照请求不带 Cookie");
  assert.match(api, /cache: "no-store"/);
  assert.match(api, /Authorization: `Bearer \$\{token\}`/, "凭据只走 Authorization 头");
  const page = read("web/src/ResearchReportPage.tsx");
  assert.match(page, /hashchange/);
  assert.match(page, /visibilitychange/);
  assert.match(page, /pageshow/);
  assert.match(page, /kind: "missing"/);
  assert.match(page, /kind: "error"/);
  assert.ok(!page.includes("/api/account/"), "公开页不调用账号接口");
  const app = read("web/src/App.tsx");
  assert.match(app, /lazy\(\(\) => import\("\.\/ResearchReportPage"\)/);
  assert.match(app, /path === "\/report"/);
  const dialog = read("web/src/research/ShareDialog.tsx");
  assert.match(dialog, /createPortal\(.*document\.body/s, "弹层传送到 body，避开工作台容器查询的 containment");
  assert.match(dialog, /expected_share_id/);
  assert.match(dialog, /report_version/);
  assert.match(dialog, /reloadable: true/, "创建 / 撤销冲突（409）与服务端错误都提供重新加载");
  assert.match(dialog, /重新加载/);
  const sw = read("web/public/sw.js");
  assert.match(sw, /"\/report"/, "/report 不进 Service Worker 缓存");
  const staticFiles = read("src/static-files.ts");
  assert.match(staticFiles, /PUBLIC_PAGE_HEADERS/);
  assert.match(staticFiles, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(staticFiles, /path\.startsWith\("\/assets\/"\)/, "/assets/ 缺失分块返回 404，不回 index.html");
  assert.match(staticFiles, /path === "\/report" \|\| path\.startsWith\("\/report\/"\)/, "/report 壳走公开头");
  const assetsAt = staticFiles.indexOf('path.startsWith("/assets/")');
  const reportAt = staticFiles.indexOf('path.startsWith("/report/")');
  assert.ok(assetsAt < reportAt, "/assets/ 守卫先于 /report 壳");
});

test("源码契约：常驻外壳、字号基线、打印根节点与容器查询布局", () => {
  const shell = read("web/src/workspace/Shell.tsx");
  assert.match(shell, /FinTrace/);
  assert.match(shell, /text-\[15px\]|text-\[16px\]|text-sm/, "桌面侧栏字号基线");
  assert.match(shell, /min-h-14/, "移动底栏触控高度");
  assert.match(shell, /safe-area-inset-bottom/);
  assert.match(shell, /登出/);
  assert.match(shell, /headerLead/, "聊天路由用汉堡按钮打开会话抽屉");
  const appShell = read("web/src/workspace/AppShell.tsx");
  assert.match(appShell, /<TurnCompletionToast/, "完成提醒挂在外壳内");
  assert.match(appShell, /onDrawerClose/, "抽屉开关交给外壳");
  const css = read("web/src/index.css");
  assert.match(css, /\.shell-chat-content/);
  const workbenchCss = read("web/src/research/ResearchWorkbench.css");
  assert.match(workbenchCss, /container-type: inline-size/);
  assert.match(workbenchCss, /font-size: 1(?:5|6)px|font-size: 15px|font-size: 16px/, "工作台正文 15–16px");
  const reportCss = read("web/src/research/ReportContent.css");
  assert.match(reportCss, /@media print/);
  assert.match(reportCss, /\.rc-print-root/);
  assert.match(reportCss, /@page/);
  const print = read("web/src/research/PrintDocument.tsx");
  assert.match(print, /createPortal/);
  assert.match(print, /rc-print-root/);
  const toolbar = read("web/src/research/ReportToolbar.tsx");
  assert.match(toolbar, /复制 Markdown/);
  assert.match(toolbar, /导出 PDF|打印/);
  const entity = read("web/src/research/EntityLink.tsx");
  assert.match(entity, /createPortal/);
  assert.match(entity, /resolveEntitySearch/);
  const userApp = read("web/src/components/UserApp.tsx");
  assert.match(userApp, /archiveUserSession/);
  assert.match(userApp, /restoreUserSession/);
  assert.match(userApp, /renameUserSession/);
  assert.match(userApp, /announceTurnComplete/);
  assert.match(userApp, /fillDraft/, "报告页追问回填到会话输入框");
  const chatView = read("web/src/components/ChatView.tsx");
  assert.match(chatView, /<TurnProgress/);
  const bubble = read("web/src/components/MessageBubble.tsx");
  assert.match(bubble, /onOpenResearch\(s, block\.tool_use_id\)/, "持久化结果卡携带 tool_use_id 走报告路由");
});

test("服务端：归档守卫位于重放之后、预留之前（不影响计费），公开端与 /report 壳的响应头", () => {
  const store = read("src/session-store.ts");
  const begin = store.slice(store.indexOf("export function beginChat"));
  const replay = begin.indexOf("request_id");
  const archived = begin.indexOf('return "archived"');
  const reserve = begin.indexOf("reserve?.()");
  assert.ok(replay >= 0 && archived > replay, "先处理 request_id 重放");
  assert.ok(reserve > archived, "归档检查在预留次数之前");
  const api = read("src/api.ts");
  assert.match(api, /code: "session_archived"/);
  const handler = read("src/research-share-handler.ts");
  assert.match(handler, /"X-Robots-Tag": "noindex, nofollow"/);
  assert.match(handler, /"Referrer-Policy": "no-referrer"/);
  assert.match(handler, /Vary: "Authorization"/);
  assert.match(handler, /send\(res, 405,/, "公开端非 GET 返回 405");
});
