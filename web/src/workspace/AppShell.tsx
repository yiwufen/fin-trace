// 账号工作空间路由 — /app 下的情报页面与调查（聊天）共用一个常驻 UserApp
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getMe } from "../api";
import { UserApp, type UserAppHandle } from "../components/UserApp";
import { navigate, useBrowserPath } from "../intelligence/hooks";
import { resolveBackTarget } from "./back";
import { Shell } from "./Shell";
import { MeContext, WorkspaceContext, useMe, type MeResponse, type WorkspaceActions } from "./context";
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

export type Route =
  | { name: "feed" }
  | { name: "watchlist" }
  | { name: "company"; id: string }
  | { name: "item"; id: string }
  | { name: "saved" }
  | { name: "settings" }
  | { name: "chat"; sessionId: string | null };

export function parseRoute(path: string, intelligenceOn: boolean): Route {
  const pathname = (path.split("?")[0].replace(/\/+$/, "") || "/app");
  const fallback: Route = intelligenceOn ? { name: "feed" } : { name: "chat", sessionId: null };
  let match: RegExpMatchArray | null;

  if (pathname === "/app/research" || pathname.startsWith("/app/research/")) {
    const id = pathname.startsWith("/app/research/") ? decodeURIComponent(pathname.slice("/app/research/".length)) : null;
    return { name: "chat", sessionId: id || null };
  }
  if (!intelligenceOn) return pathname === "/app" ? { name: "chat", sessionId: null } : fallback;

  if ((match = pathname.match(/^\/app\/company\/([^/]+)$/))) return { name: "company", id: decodeURIComponent(match[1]) };
  if ((match = pathname.match(/^\/app\/intelligence\/([^/]+)$/))) return { name: "item", id: decodeURIComponent(match[1]) };
  if (pathname === "/app/watchlist") return { name: "watchlist" };
  if (pathname === "/app/saved") return { name: "saved" };
  if (pathname === "/app/settings") return { name: "settings" };
  if (pathname === "/app") return { name: "feed" };
  return fallback;
}

const TITLES: Record<Exclude<Route["name"], "chat" | "company" | "item">, string> = {
  feed: "情报", watchlist: "关注", saved: "收藏", settings: "设置",
};

export function AppShell(): ReactNode {
  const initial = useMe();
  const path = useBrowserPath();
  const intelligenceOn = initial.intelligence_enabled === true;
  const route = useMemo(() => parseRoute(path, intelligenceOn), [path, intelligenceOn]);
  const pathname = path.split("?")[0];

  const [me, setMe] = useState<MeResponse>(initial);
  const [researchBusy, setResearchBusy] = useState(false);
  const userAppRef = useRef<UserAppHandle>(null);

  const refreshMe = useCallback(async () => {
    const next = await getMe();
    if (next) setMe(next);
  }, []);

  // 未知 /app 子路径回到默认页（情报开启 → 情报首页；关闭 → 原聊天），保持地址栏干净
  useEffect(() => {
    const known = intelligenceOn
      ? pathname === "/app" || /^\/app\/(watchlist|saved|settings|research(\/|$)|company\/[^/]+|intelligence\/[^/]+)$/.test(pathname)
      : pathname === "/app" || pathname.startsWith("/app/research");
    if (!known) navigate("/app", { replace: true });
  }, [pathname, intelligenceOn]);

  const startResearch = useCallback(async (draft: string, title?: string) => {
    setResearchBusy(true);
    try {
      await userAppRef.current?.startResearch(draft, title);
      navigate("/app/research");
    } finally {
      setResearchBusy(false);
    }
  }, []);

  const onSessionChange = useCallback((sessionId: string) => {
    // 仅在聊天路由下同步地址栏，避免从情报页发起调查时污染历史记录
    if (window.location.pathname.startsWith("/app/research")) {
      navigate(`/app/research/${encodeURIComponent(sessionId)}`, { replace: true });
    }
  }, []);

  // 空闲时预取其余情报页的分块（模块关闭时不显示这些页面，不预取）
  useEffect(() => {
    if (intelligenceOn) prefetchIntelligencePages();
  }, [intelligenceOn]);

  const actions = useMemo<WorkspaceActions>(() => ({
    navigate, startResearch, researchBusy, refreshMe,
  }), [startResearch, researchBusy, refreshMe]);

  const showChat = route.name === "chat";
  const requestedSessionId = route.name === "chat" ? route.sessionId : null;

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
    default: break;
  }
  if (!title) title = TITLES[route.name as keyof typeof TITLES];

  return (
    <MeContext.Provider value={me}>
      <WorkspaceContext.Provider value={actions}>
        <div className="h-dvh">
          {/* 常驻聊天：隐藏而非卸载，保证 SSE 与调查继续（T16）；聊天区代码在首次进入聊天路由时才加载 */}
          <div className={showChat ? "h-full" : "hidden"} aria-hidden={!showChat}>
            <UserApp
              ref={userAppRef}
              active={showChat}
              requestedSessionId={requestedSessionId}
              onSessionChange={onSessionChange}
              workspaceBack={intelligenceOn ? { label: "返回情报", onClick: () => navigate("/app") } : undefined}
            />
          </div>
          {!showChat && (
            <Shell pathname={pathname} title={title} back={back}>
              <RouteErrorBoundary>
                <Suspense fallback={<PageLoading />}>{page}</Suspense>
              </RouteErrorBoundary>
            </Shell>
          )}
        </div>
      </WorkspaceContext.Provider>
    </MeContext.Provider>
  );
}
