// 前端按路由拆分的契约（读源码断言，无 DOM）
// 运行: npx tsx tests/unit/web-route-split.test.ts
// 背景: v3.0.0 的 web 是单包 573.80 kB（gzip 165.77 kB），落地页访客与 /app 用户都要下载管理后台、分享页、
//       全部情报页和聊天区（含 react-markdown）。拆分后每个入口只在进入时下载自己的代码，
//       这里的断言防止后续改动把页面改回静态导入而无人察觉。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(path, "utf8");

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** file 必须通过 lazy() 动态导入 modulePath，且不能对它静态导入（type 导入不算） */
function assertLazy(file: string, modulePath: string, label: string): void {
  const src = read(file);
  const spec = escapeRegExp(modulePath);
  assert.match(src, new RegExp(`lazy\\(\\(\\) => import\\("${spec}"\\)`), `${label} 必须通过 lazy() 动态导入`);
  const staticImport = new RegExp(`^import\\s+(?!type\\b)[^;]*?from\\s+"${spec}";?\\s*$`, "m");
  assert.doesNotMatch(src, staticImport, `${label} 不能静态导入`);
}

/** file 中各标记按顺序出现（每个标记在上一个之后查找，用于断言 Suspense / 错误边界的包裹关系） */
function assertOrder(file: string, markers: string[], label: string): void {
  const src = read(file);
  let last = -1;
  for (const marker of markers) {
    const idx = src.indexOf(marker, last + 1);
    assert.ok(idx > last, `${label}：应依次出现 ${JSON.stringify(markers)}，在 ${JSON.stringify(marker)} 处中断`);
    last = idx;
  }
}

test("根路由：各入口页面都是 lazy 分块，并由错误边界 + Suspense 承接", () => {
  const file = "web/src/App.tsx";
  for (const [modulePath, label] of [
    ["./components/Landing", "落地页"],
    ["./components/UserAuthPage", "登录/注册页"],
    ["./components/OnboardingPage", "引导页"],
    ["./components/ShareView", "分享页"],
    ["./workspace/AppShell", "工作台外壳"],
    ["./admin/AdminApp", "管理后台"],
  ] as const) {
    assertLazy(file, modulePath, label);
  }
  // 整屏分块：LazyPage 内 RouteErrorBoundary → Suspense
  assertOrder(file, ["function LazyPage", "<RouteErrorBoundary fullScreen>", "<Suspense fallback={<FullScreenLoading />}>"], "LazyPage 包裹");
  // /app：门禁内的错误边界 → Suspense → 外壳（Suspense 在 UserGate 里面，/me 与分块并行）
  assertOrder(file, ["<UserGate>", "<RouteErrorBoundary fullScreen>", "<Suspense fallback={<FullScreenLoading />}>", "<AppShell />"], "/app 包裹");
});

test("工作台外壳：六个情报页按路由 lazy，页面区有错误边界；聊天区首次进入聊天路由才挂载且之后保持", () => {
  const file = "web/src/workspace/AppShell.tsx";
  for (const [modulePath, label] of [
    ["../intelligence/pages/FeedPage", "情报页"],
    ["../intelligence/pages/WatchlistPage", "关注页"],
    ["../intelligence/pages/CompanyPage", "公司档案页"],
    ["../intelligence/pages/ItemPage", "证据详情页"],
    ["../intelligence/pages/SavedPage", "收藏页"],
    ["../intelligence/pages/SettingsPage", "设置页"],
  ] as const) {
    assertLazy(file, modulePath, label);
  }
  assertOrder(file, ["<Shell", "pathname={pathname}", "<RouteErrorBoundary>", "<Suspense fallback={<PageLoading />}>{page}</Suspense>"], "页面区包裹");
  // T16：聊天容器隐藏而非卸载；#74 起报告路由同样需要常驻 UserApp，首次进入聊天 / 报告路由才挂载且只增不减
  assert.match(read(file), /const \[chatMounted, setChatMounted\] = useState\(isChat \|\| isReport\);/, "chatMounted 初始值取聊天或报告路由");
  assert.match(read(file), /useEffect\(\(\) => \{\s*if \(isChat \|\| isReport\) setChatMounted\(true\);\s*\}, \[isChat, isReport\]\);/, "进入聊天 / 报告路由后置为已挂载，且没有卸载路径");
  assert.match(read(file), /\{chatMounted && \(\s*<div className=\{isChat \? "h-full" : "hidden"\}/, "聊天容器必须隐藏而非卸载");
  assert.match(read(file), /<UserApp\s+ref=\{userAppRef\}\s+active=\{isChat\}/, "必须把 active 传给 UserApp");
  // 空闲预取要带上聊天区分块，从情报页点"深入调查"时不必再等下载
  assert.match(read(file), /void import\("\.\.\/components\/ChatView"\)/, "空闲预取必须包含聊天区分块");
  // #74：聊天 / 报告路由由同一外壳包裹（主导航常驻），报告视图在外壳内容区内呈现
  assert.match(read(file), /fill=\{fill\}/, "聊天 / 报告路由使用填充模式");
  assert.match(read(file), /\{isReport && \(/, "报告路由渲染 ReportView");
  assert.match(read("web/src/workspace/ReportView.tsx"), /lazy\(\(\) => import\("\.\.\/research\/ResearchWorkbench"\)/, "报告视图 lazy 加载工作台");
});

test("UserApp：聊天区 lazy，加载后始终挂载（首次进入聊天路由才由外壳挂载 UserApp）", () => {
  const file = "web/src/components/UserApp.tsx";
  assertLazy(file, "./ChatView", "聊天区");
  assertOrder(file, ["<Suspense fallback={<ChatLoading />}>", "<ChatView"], "聊天区按需挂载");
  assert.match(read(file), /useWorkspace\(\)/, "UserApp 从工作区上下文读取报告入口");
  assert.match(read(file), /onOpenReport=\{\(reportRef: ReportRef\) => \{ if \(reportRef\) openReport\(reportRef\.sessionId, reportRef\.toolUseId\); \}\}/, "带 tool_use_id 的结果卡走报告路由");
});

test("落地页：案例区块与调查工作台都是 lazy，Markdown 依赖不进首屏", () => {
  const file = "web/src/components/Landing.tsx";
  assertLazy(file, "./LandingDemo", "案例区块");
  assertLazy(file, "../research/ResearchWorkbench", "调查工作台");
  assert.doesNotMatch(read(file), /from "\.\/MessageBubble"/, "落地页不能静态导入 MessageBubble");
  assert.match(read("web/src/components/LandingDemo.tsx"), /export function DemoSection\(/, "案例区块需要导出 DemoSection");
});

test("服务端：缺失的 /assets/ 构建产物返回 404，不回 index.html", () => {
  const src = read("src/static-files.ts");
  const guard = 'if (path.startsWith("/assets/")) {';
  const fallback = "// SPA fallback — 所有非文件路径返回 index.html";
  const guardIdx = src.indexOf(guard);
  assert.ok(guardIdx >= 0, "缺少 /assets/ 的 404 守卫");
  assert.ok(guardIdx < src.indexOf(fallback), "/assets/ 守卫必须在 SPA fallback 之前");
  const guardBody = src.slice(guardIdx, src.indexOf(fallback));
  assert.match(guardBody, /res\.writeHead\(404/, "/assets/ 守卫必须返回 404");
});
test("公司档案页：事件卡片的展开内容在标题按钮之外；登录页的返回首页指向落地页", () => {
  const file = "web/src/intelligence/pages/CompanyPage.tsx";
  const src = read(file);
  const open = src.indexOf('<button type="button" className="w-full text-left"');
  assert.ok(open >= 0, "事件卡片标题区应是按钮");
  const close = src.indexOf("</button>", open);
  const head = src.slice(open, close);
  assert.match(head, /\{event\.summary \|\|/, "摘要属于标题按钮");
  assert.doesNotMatch(head, /<Button\b|<a\b|\{isOpen && \(/, "标题按钮内不能嵌套 Button、链接或展开内容");
  const after = src.slice(close);
  const openIdx = after.indexOf("{isOpen && (");
  const draftIdx = after.indexOf("就此事件生成调查草稿");
  assert.ok(openIdx >= 0 && draftIdx > openIdx, "展开内容与草稿按钮应在标题按钮之后");
  assert.match(read("web/src/components/UserAuthPage.tsx"), /<a href="\/"[^>]*>返回首页<\/a>/, "登录页的返回首页应指向 /，未登录不再在登录页打转");
});
