// 工作区路由表（纯函数，无 JSX）：/app/* 路径 → 路由对象
// 与 AppShell 分离，便于在根目录测试里直接导入。
import { reportIdOf } from "./back";

export type Route =
  | { name: "feed" }
  | { name: "watchlist" }
  | { name: "company"; id: string }
  | { name: "item"; id: string }
  | { name: "saved" }
  | { name: "settings" }
  | { name: "chat"; sessionId: string | null }
  /** 已持久化研报：/app/research/:id?report=<toolUseId> */
  | { name: "report"; sessionId: string; reportId: string | null };

export function parseRoute(path: string, intelligenceOn: boolean): Route {
  const pathname = (path.split("?")[0].replace(/\/+$/, "") || "/app");
  const fallback: Route = intelligenceOn ? { name: "feed" } : { name: "chat", sessionId: null };
  let match: RegExpMatchArray | null;

  if (pathname === "/app/research" || pathname.startsWith("/app/research/")) {
    const id = pathname.startsWith("/app/research/") ? decodeURIComponent(pathname.slice("/app/research/".length)) : null;
    const reportId = reportIdOf(path);
    if (id && reportId) return { name: "report", sessionId: id, reportId };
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

export const TITLES: Record<Exclude<Route["name"], "chat" | "company" | "item" | "report">, string> = {
  feed: "情报", watchlist: "关注", saved: "收藏", settings: "设置",
};

/**
 * 是否为工作区已知路径（不带查询串）。未知子路径回到默认页，保持地址栏干净。
 * /app/research/:id（会话与报告深链）必须被识别，否则刷新 / 直达会被重定向回首页。
 */
export function isKnownAppPath(pathname: string, intelligenceOn: boolean): boolean {
  const path = pathname.replace(/\/+$/, "") || "/app";
  if (path === "/app" || /^\/app\/research(\/[^/]+)?$/.test(path)) return true;
  if (!intelligenceOn) return false;
  return /^\/app\/(watchlist|saved|settings|company\/[^/]+|intelligence\/[^/]+)$/.test(path);
}
