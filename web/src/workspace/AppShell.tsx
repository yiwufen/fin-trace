// 账号工作空间路由 — /app 下的情报页面、调查（聊天）与报告共用一个常驻 UserApp，并由同一外壳（Shell）包裹（#74）
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { accountLogout, getMe } from "../api";
import { UserApp, type UserAppHandle } from "../components/UserApp";
import { navigate, useBrowserPath } from "../intelligence/hooks";
import { resolveBackTarget, reportIdOf, reportPath } from "./back";
import { parseRoute, TITLES, isKnownAppPath } from "./route";
import { Shell } from "./Shell";
import { MeContext, WorkspaceContext, useMe, type MeResponse, type WorkspaceActions } from "./context";
import { EntityLinkContext } from "../research/EntityLinkContext";
import { ReportView } from "./ReportView";
import { TurnCompletionToast } from "./TurnCompletionToast";
import { RouteErrorBoundary } from "../components/RouteErrorBoundary";

// 情报页按路由拆分：进入某个页面时才下载它的代码。外壳（导航、标题、返回）先渲染，内容区在分块加载期间显示占位。
const FeedPage = lazy(() => import("../intelligence/pages/FeedPage").then((m) => ({ default: m.FeedPage })));
const WatchlistPage = lazy(() => import("../intelligence/pages/WatchlistPage").then((m) => ({ default: m.WatchlistPage })));
const CompanyPage = lazy(() => import("../intelligence/pages/CompanyPage").then((m) => ({ default: m.CompanyPage })));
const ItemPage = lazy(() => import("../intelligence/pages/ItemPage").then((m) => ({ default: m.ItemPage })));
const SavedPage = lazy(() => import("../intelligence/pages/SavedPage").then((m) => ({ default: m.SavedPage })));
const SettingsPage = lazy(() => import("../intelligence/pages/SettingsPage").then((m) => ({ default: m.SettingsPage })));

function PageLoading() {
  return <div className="py-16 text-center text-sm text-gray-400">加载中...</div>;
}

/**
 * 情报页都不大：首屏渲染完后在空闲时预取其余页面的分块，之后切页即时。
 * 聊天区（带 Markdown 与调查工作台，分块较大）一并预取，从情报页点"深入调查"时不必再等下载。
 * 分块经 Service Worker 缓存，离线也可打开。
 */
function prefetchIntelligencePages(): void {
  const warm = () => {
    void import("../components/ChatView");
    void import("../intelligence/pages/FeedPage");
    void import("../intelligence/pages/WatchlistPage");
    void import("../intelligence/pages/CompanyPage");
    void import("../intelligence/pages/ItemPage");
    void import("../intelligence/pages/SavedPage");
    void import("../intelligence/pages/SettingsPage");
  };
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(warm, { timeout: 3000 });
  } else {
    setTimeout(warm, 1500);
  }
}

export { parseRoute, type Route } from "./route";

export function AppShell(): ReactNode {
  const initial = useMe();
  const path = useBrowserPath();
  const intelligenceOn = initial.intelligence_enabled === true;
  const route = useMemo(() => parseRoute(path, intelligenceOn), [path, intelligenceOn]);
  const pathname = path.split("?")[0];

  const [me, setMe] = useState<MeResponse>(initial);
  const [researchBusy, setResearchBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const userAppRef = useRef<UserAppHandle>(null);
  // 聊天区尚未挂载时收到的调查草稿：等 UserApp 挂载后再交给它（它会在初始化完成后建会话并回填）
  const [pendingResearch, setPendingResearch] = useState<{ draft: string; title?: string } | null>(null);

  const refreshMe = useCallback(async () => {
    const next = await getMe();
    if (next) setMe(next);
  }, []);

  // 未知 /app 子路径回到默认页（情报开启 → 情报首页；关闭 → 原聊天），保持地址栏干净
  useEffect(() => {
    if (!isKnownAppPath(pathname, intelligenceOn)) navigate("/app", { replace: true });
  }, [pathname, intelligenceOn]);

  // 聊天区与报告路由都需要常驻 UserApp：首次进入聊天 / 报告路由才挂载，之后保持挂载（隐藏而非卸载），SSE 与会话状态不丢
  const isChat = route.name === "chat";
  const isReport = route.name === "report";
  const [chatMounted, setChatMounted] = useState(isChat || isReport);
  useEffect(() => {
    if (isChat || isReport) setChatMounted(true);
  }, [isChat, isReport]);

  const startResearch = useCallback(async (draft: string, title?: string) => {
    setResearchBusy(true);
    const handle = userAppRef.current;
    if (handle) {
      try {
        await handle.startResearch(draft, title);
        navigate("/app/research");
      } finally {
        setResearchBusy(false);
      }
      return;
    }
    // 首次从公司档案发起调查：聊天区还没挂载，不能跳过草稿 — 先记下，挂载后冲刷
    setPendingResearch({ draft, title });
    setChatMounted(true);
    navigate("/app/research");
  }, []);

  useEffect(() => {
    const pending = pendingResearch;
    const handle = userAppRef.current;
    if (!pending || !handle) return;
    setPendingResearch(null);
    void handle.startResearch(pending.draft, pending.title).finally(() => setResearchBusy(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- chatMounted 只用于在挂载后触发一次冲刷
  }, [pendingResearch, chatMounted]);

  const fillDraft = useCallback((sessionId: string, prompt: string) => {
    userAppRef.current?.fillDraft(sessionId, prompt);
    navigate(`/app/research/${encodeURIComponent(sessionId)}`);
  }, []);

  const openReport = useCallback((sessionId: string, reportId: string) => {
    navigate(reportPath(sessionId, reportId));
  }, []);

  const logout = useCallback(async () => {
    await accountLogout();
    window.location.replace("/");
  }, []);

  const onSessionChange = useCallback((sessionId: string | null) => {
    // 仅在聊天路由下同步地址栏，避免从情报页发起调查时污染历史记录
    const { pathname, search } = window.location;
    if (!pathname.startsWith("/app/research")) return;
    // 最后一个活动会话被归档 / 删除：回到没有会话的聊天首页（显式空态），不自动新建
    if (sessionId === null) {
      navigate("/app/research", { replace: true });
      return;
    }
    // 报告路由下 UserApp 会把活动会话同步为报告所属会话：同一会话必须保留 ?report=，否则报告页会被切回对话
    if (reportIdOf(pathname + search) && decodeURIComponent(pathname.slice("/app/research/".length)) === sessionId) return;
    navigate(`/app/research/${encodeURIComponent(sessionId)}`, { replace: true });
  }, []);

  // 空闲时预取其余情报页的分块（模块关闭时不显示这些页面，不预取）
  useEffect(() => {
    if (intelligenceOn) prefetchIntelligencePages();
  }, [intelligenceOn]);

  const actions = useMemo<WorkspaceActions>(() => ({
    navigate, startResearch, researchBusy, refreshMe,
    intelligenceEnabled: intelligenceOn, openReport, fillDraft, logout,
  }), [startResearch, researchBusy, refreshMe, intelligenceOn, openReport, fillDraft, logout]);

  const requestedSessionId = isChat ? route.sessionId : (isReport ? route.sessionId : null);
  const fill = isChat || isReport;

  let page: ReactNode = null;
  let title: string | undefined;
  let back: { label: string; path: string } | undefined;
  switch (route.name) {
    case "feed": page = <FeedPage />; break;
    case "watchlist": page = <WatchlistPage />; break;
    case "company":
      // 优先回到来源页（如从证据详情点进来就返回证据详情），没有来源时回到关注页
      back = resolveBackTarget(path, "/app/watchlist");
      page = <CompanyPage entityId={route.id} back={back} />;
      title = "公司档案";
      break;
    case "item":
      // 优先回到来源页（如从收藏页点进来就返回收藏页），没有来源时回到情报首页
      back = resolveBackTarget(path, "/app");
      page = <ItemPage itemId={route.id} back={back} />;
      title = "证据详情";
      break;
    case "saved": page = <SavedPage />; break;
    case "settings": page = <SettingsPage />; break;
    case "report":
      title = "调查报告";
      back = { label: "调查", path: `/app/research/${encodeURIComponent(route.sessionId)}` };
      break;
    default: break;
  }
  if (!title) title = TITLES[route.name as keyof typeof TITLES] ?? (isChat ? "调查" : undefined);

  const headerLead = (
    <button
      type="button"
      onClick={() => { setDrawerOpen(true); userAppRef.current?.openSidebar(); }}
      className="rounded-lg p-2 -mr-1 text-gray-600 hover:bg-gray-100 min-w-11 min-h-11 flex items-center justify-center"
      aria-label="打开会话列表"
      aria-expanded={drawerOpen}
    >
      <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>
  );

  const entityContext = useMemo(() => ({ enabled: intelligenceOn, from: path }), [intelligenceOn, path]);

  return (
    <MeContext.Provider value={me}>
      <WorkspaceContext.Provider value={actions}>
        <EntityLinkContext.Provider value={entityContext}>
        <Shell
          pathname={pathname}
          title={title}
          back={back}
          fill={fill}
          headerLead={fill && !back ? headerLead : undefined}
          drawerOpen={drawerOpen}
        >
          {/* 常驻聊天：隐藏而非卸载，保证 SSE 与调查继续（T16）；聊天区代码在首次进入聊天路由时才加载 */}
          {chatMounted && (
            <div className={isChat ? "h-full" : "hidden"} aria-hidden={!isChat}>
              <UserApp
                ref={userAppRef}
                active={isChat}
                requestedSessionId={requestedSessionId}
                onSessionChange={onSessionChange}
                workspaceBack={intelligenceOn ? { label: "返回情报", onClick: () => navigate("/app") } : undefined}
                onDrawerClose={() => setDrawerOpen(false)}
              />
            </div>
          )}
          {isReport && (
            <RouteErrorBoundary>
              <Suspense fallback={<PageLoading />}>
                <ReportView
                  sessionId={route.sessionId}
                  reportId={route.reportId}
                  onBack={() => navigate(`/app/research/${encodeURIComponent(route.sessionId)}`)}
                  onFollowUp={(prompt) => fillDraft(route.sessionId, prompt)}
                />
              </Suspense>
            </RouteErrorBoundary>
          )}
          {!fill && (
            <RouteErrorBoundary>
              <Suspense fallback={<PageLoading />}>{page}</Suspense>
            </RouteErrorBoundary>
          )}
        </Shell>
        {/* 调查完成提醒挂在外壳之外、常驻显示：切页或后台回来仍可见，点击回到该会话 */}
        <TurnCompletionToast onOpen={(sessionId) => navigate(`/app/research/${encodeURIComponent(sessionId)}`)} />
        </EntityLinkContext.Provider>
      </WorkspaceContext.Provider>
    </MeContext.Provider>
  );
}
