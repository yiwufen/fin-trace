// 账号工作空间路由 — /app 下的情报页面与调查（聊天）共用一个常驻 UserApp
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getMe } from "../api";
import { UserApp, type UserAppHandle } from "../components/UserApp";
import { navigate, useBrowserPath } from "../intelligence/hooks";
import { FeedPage } from "../intelligence/pages/FeedPage";
import { WatchlistPage } from "../intelligence/pages/WatchlistPage";
import { CompanyPage } from "../intelligence/pages/CompanyPage";
import { ItemPage } from "../intelligence/pages/ItemPage";
import { SavedPage } from "../intelligence/pages/SavedPage";
import { SettingsPage } from "../intelligence/pages/SettingsPage";
import { Shell } from "./Shell";
import { MeContext, WorkspaceContext, useMe, type MeResponse, type WorkspaceActions } from "./context";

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
    case "company": page = <CompanyPage entityId={route.id} />; title = "公司档案"; back = { label: "关注", path: "/app/watchlist" }; break;
    case "item": page = <ItemPage itemId={route.id} />; title = "证据详情"; back = { label: "情报", path: "/app" }; break;
    case "saved": page = <SavedPage />; break;
    case "settings": page = <SettingsPage />; break;
    default: break;
  }
  if (!title) title = TITLES[route.name as keyof typeof TITLES];

  return (
    <MeContext.Provider value={me}>
      <WorkspaceContext.Provider value={actions}>
        <div className="h-dvh">
          {/* 常驻聊天：隐藏而非卸载，保证 SSE 与调查继续（T16） */}
          <div className={showChat ? "h-full" : "hidden"} aria-hidden={!showChat}>
            <UserApp
              ref={userAppRef}
              requestedSessionId={requestedSessionId}
              onSessionChange={onSessionChange}
              workspaceBack={intelligenceOn ? { label: "返回情报", onClick: () => navigate("/app") } : undefined}
            />
          </div>
          {!showChat && (
            <Shell pathname={pathname} title={title} back={back}>
              {page}
            </Shell>
          )}
        </div>
      </WorkspaceContext.Provider>
    </MeContext.Provider>
  );
}
