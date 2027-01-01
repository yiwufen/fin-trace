// 情报工作空间外壳 — 桌面左侧导航，移动端底部标签栏（#74：单一常驻外壳，聊天与报告路由同样包裹在内）
import { useEffect, type ReactNode } from "react";
import { useUnreadCount } from "../intelligence/hooks";
import { useMe, useWorkspace } from "./context";
import { scrollWorkspaceToTop } from "./scroll";

export type RouteName = "feed" | "watchlist" | "company" | "item" | "saved" | "settings" | "chat";

interface NavItem {
  key: RouteName;
  label: string;
  path: string;
  icon: ReactNode;
}

const ICONS = {
  feed: (
    <svg className="w-[22px] h-[22px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
    </svg>
  ),
  watchlist: (
    <svg className="w-[22px] h-[22px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
    </svg>
  ),
  saved: (
    <svg className="w-[22px] h-[22px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
    </svg>
  ),
  chat: (
    <svg className="w-[22px] h-[22px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 3v-3z" />
    </svg>
  ),
  settings: (
    <svg className="w-[22px] h-[22px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  ),
};

const NAV_ITEMS: NavItem[] = [
  { key: "feed", label: "情报", path: "/app", icon: ICONS.feed },
  { key: "watchlist", label: "关注", path: "/app/watchlist", icon: ICONS.watchlist },
  { key: "saved", label: "收藏", path: "/app/saved", icon: ICONS.saved },
  { key: "chat", label: "调查", path: "/app/research", icon: ICONS.chat },
  { key: "settings", label: "设置", path: "/app/settings", icon: ICONS.settings },
];

/** 根据路径推断高亮的导航项（公司/详情页归属到情报或关注） */
export function navKeyForPath(pathname: string): RouteName {
  if (pathname.startsWith("/app/watchlist")) return "watchlist";
  if (pathname.startsWith("/app/company")) return "watchlist";
  if (pathname.startsWith("/app/saved")) return "saved";
  if (pathname.startsWith("/app/settings")) return "settings";
  if (pathname.startsWith("/app/research")) return "chat";
  return "feed";
}

export const BRAND_MARK = (
  <svg className="w-6 h-6" viewBox="0 0 48 48" fill="none" aria-hidden="true">
    <rect width="48" height="48" rx="10" fill="#863bff" />
    <path d="M27 10L14 27h7l-2 11 13-17h-7l2-11z" fill="#fff" />
  </svg>
);

export function Shell({ children, pathname, title, back, fill = false, headerLead, drawerOpen = false }: {
  children: ReactNode;
  pathname: string;
  title?: string;
  back?: { label: string; path: string };
  /** 填充模式：内容区自行管理滚动与布局（聊天、报告），不为底部标签栏预留内部滚动 */
  fill?: boolean;
  /** 移动端标题前的入口（如聊天会话抽屉按钮），桌面端不显示 */
  headerLead?: ReactNode;
  /** 移动端抽屉打开时隐藏外壳的标题区，避免双标题 */
  drawerOpen?: boolean;
}): ReactNode {
  const me = useMe();
  const { navigate: go, logout } = useWorkspace();
  const unread = useUnreadCount(true);
  const active = navKeyForPath(pathname);

  // 路由变化后把内部滚动容器回到顶部，覆盖导航、返回、以及条目之间切换（填充模式由内容自行处理）
  useEffect(() => {
    if (!fill) scrollWorkspaceToTop();
  }, [pathname, fill]);

  const goWithScroll = (path: string) => {
    go(path);
    if (!fill) scrollWorkspaceToTop();
  };

  const handleLogout = async () => {
    if (!confirm("确认登出？")) return;
    await logout();
  };

  return (
    <div className="h-dvh flex bg-gray-50">
      {/* 桌面侧栏 */}
      <aside className="hidden md:flex w-56 shrink-0 flex-col border-r border-gray-200 bg-white">
        <div className="px-4 py-4 border-b border-gray-100">
          <div className="flex items-center gap-2">
            {BRAND_MARK}
            <div className="min-w-0">
              <p className="text-sm font-semibold text-gray-800 leading-tight">FinTrace</p>
              <p className="text-xs text-gray-500 truncate">{me.user.display_name || me.user.email}</p>
            </div>
          </div>
        </div>
        <nav className="flex-1 px-2 py-3 space-y-0.5" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const isActive = active === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => goWithScroll(item.path)}
                className={`w-full flex items-center gap-3 px-3 py-2 min-h-11 rounded-lg text-sm transition-colors ${
                  isActive ? "bg-blue-50 text-blue-700 font-medium" : "text-gray-600 hover:bg-gray-100"
                }`}
                aria-current={isActive ? "page" : undefined}
              >
                <span className={isActive ? "text-blue-600" : "text-gray-400"}>{item.icon}</span>
                <span className="flex-1 text-left">{item.label}</span>
                {item.key === "feed" && unread > 0 && (
                  <span className="min-w-[1.25rem] h-5 px-1.5 rounded-full bg-red-500 text-white text-xs font-medium flex items-center justify-center">
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
        <div className="px-4 py-3 border-t border-gray-100 text-xs text-gray-500">
          <p>调查剩余 {me.user.remaining} 次</p>
          <p className="mt-0.5">浏览、报告与分享不扣次数</p>
          <button type="button" onClick={() => void handleLogout()} className="mt-2 text-gray-500 hover:text-gray-800 min-h-8 px-0 text-xs underline underline-offset-2">登出</button>
        </div>
      </aside>

      {/* 主内容 */}
      <main className="flex-1 flex flex-col min-w-0">
        <header
          className="sticky top-0 z-10 flex items-center gap-2 px-4 md:px-6 min-h-14 bg-white/95 backdrop-blur border-b border-gray-200 shrink-0"
          style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
          hidden={drawerOpen}
        >
          {back ? (
            // 返回入口在桌面端与移动端都显示（公司档案、证据详情、报告等子页按来源路径回退）
            <button
              type="button"
              onClick={() => goWithScroll(back.path)}
              className="-ml-2 flex shrink-0 items-center gap-1 rounded-lg px-2 py-2 min-h-11 text-sm text-gray-500 hover:bg-gray-100 hover:text-gray-800 transition-colors"
              aria-label={`返回${back.label}`}
            >
              <svg className="w-5 h-5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
              <span className="whitespace-nowrap">返回{back.label}</span>
            </button>
          ) : headerLead ? (
            <span className="md:hidden shrink-0 -ml-2">{headerLead}</span>
          ) : (
            <span className="md:hidden shrink-0">{BRAND_MARK}</span>
          )}
          <h1 className="min-w-0 text-base font-semibold text-gray-800 truncate">{title ?? NAV_ITEMS.find((n) => n.key === active)?.label}</h1>
          {active === "feed" && unread > 0 && <span className="md:hidden shrink-0 text-xs text-gray-500">{unread} 条未读</span>}
          <div className="ml-auto text-xs text-gray-500 hidden sm:block truncate max-w-[40%]">
            {me.user.display_name || me.user.email}
          </div>
        </header>
        {fill ? (
          <div className="flex-1 min-h-0 flex flex-col shell-chat-content">{children}</div>
        ) : (
          <div data-workspace-scroll className="flex-1 min-h-0 overflow-y-auto pb-20 md:pb-8">{children}</div>
        )}
      </main>

      {/* 移动端底部标签栏：标签 ≥ 12px，交互高度 ≥ 44px，含安全区 */}
      <nav
        className="md:hidden fixed bottom-0 inset-x-0 z-20 bg-white border-t border-gray-200 flex"
        style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
        aria-label="主导航"
        hidden={drawerOpen}
      >
        {NAV_ITEMS.map((item) => {
          const isActive = active === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => goWithScroll(item.path)}
              className={`flex-1 flex flex-col items-center justify-center gap-0.5 min-h-14 py-2 text-xs relative ${
                isActive ? "text-blue-600 font-medium" : "text-gray-500"
              }`}
              aria-current={isActive ? "page" : undefined}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.key === "feed" && unread > 0 && (
                <span className="absolute top-1 right-[calc(50%-18px)] min-w-[1rem] h-4 px-1 rounded-full bg-red-500 text-white text-[11px] font-medium flex items-center justify-center">
                  {unread > 99 ? "99+" : unread}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    </div>
  );
}
