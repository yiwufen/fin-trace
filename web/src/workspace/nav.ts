// 常驻外壳的导航模型（纯函数，供 Shell 与测试共用）：可用入口按情报模块开关显示，路径 → 高亮项
export type RouteName = "feed" | "watchlist" | "company" | "item" | "saved" | "settings" | "chat";
export type NavKey = Exclude<RouteName, "company" | "item">;

export const NAV_KEYS: NavKey[] = ["feed", "watchlist", "saved", "chat", "settings"];

export const NAV_PATHS: Record<NavKey, string> = {
  feed: "/app",
  watchlist: "/app/watchlist",
  saved: "/app/saved",
  chat: "/app/research",
  settings: "/app/settings",
};

export const NAV_LABELS: Record<NavKey, string> = {
  feed: "情报",
  watchlist: "关注",
  saved: "收藏",
  chat: "调查",
  settings: "设置",
};

/** 情报模块关闭时只保留调查入口：其余页面在关闭状态下没有路由，不能显示不可用的导航项 */
export function visibleNavKeys(intelligenceEnabled: boolean): NavKey[] {
  return intelligenceEnabled ? NAV_KEYS : ["chat"];
}

/** 根据路径推断高亮的导航项（公司/详情页归属到情报或关注）；情报关闭时只有调查一项 */
export function navKeyForPath(pathname: string, intelligenceEnabled = true): RouteName {
  if (!intelligenceEnabled) return "chat";
  if (pathname.startsWith("/app/watchlist")) return "watchlist";
  if (pathname.startsWith("/app/company")) return "watchlist";
  if (pathname.startsWith("/app/saved")) return "saved";
  if (pathname.startsWith("/app/settings")) return "settings";
  if (pathname.startsWith("/app/research")) return "chat";
  return "feed";
}
