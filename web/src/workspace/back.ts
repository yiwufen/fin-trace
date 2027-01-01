// 返回路径解析 — 站内跳转可带 ?from=<来源路径>，返回时优先回到来源，缺失或非法时回退到兜底页
// 纯函数，无 DOM / 网络依赖，便于单元测试

export interface BackTarget {
  label: string;
  path: string;
}

/** 只接受站内 /app 路径（可带查询串），拒绝外链、协议相对路径与 .. 穿越 */
export function isAppPath(value: string | null | undefined): value is string {
  if (!value || typeof value !== "string") return false;
  if (!value.startsWith("/app") || value.length > 2048) return false;
  const rest = value.slice(4);
  if (rest !== "" && !rest.startsWith("/") && !rest.startsWith("?")) return false;
  if (value.includes("//") || value.includes("\\") || /[\r\n\t]/.test(value)) return false;
  if (/\/\.\.(\/|\?|$)/.test(value)) return false;
  return true;
}

/** 从当前路径的 ?from= 取出合法的来源路径；否则返回 fallback */
export function sourcePathOf(path: string, fallback: string): string {
  const queryIndex = path.indexOf("?");
  if (queryIndex >= 0) {
    const from = new URLSearchParams(path.slice(queryIndex + 1)).get("from");
    if (from && isAppPath(from)) return from;
  }
  return fallback;
}

/** 来源路径对应的返回按钮文案 */
export function backLabelForPath(path: string): string {
  const pathname = path.split("?")[0].replace(/\/+$/, "") || "/app";
  if (pathname.startsWith("/app/saved")) return "收藏";
  if (pathname.startsWith("/app/watchlist")) return "关注";
  if (pathname.startsWith("/app/company")) return "公司档案";
  if (pathname.startsWith("/app/intelligence")) return "情报详情";
  if (pathname.startsWith("/app/settings")) return "设置";
  if (pathname.startsWith("/app/research") && /(?:^|[?&])report=/.test(path)) return "调查报告";
  if (pathname.startsWith("/app/research")) return "调查";
  return "情报";
}

/** 详情页 / 档案页的返回目标：优先 ?from= 来源路径，非法或指向自身时用 fallback */
export function resolveBackTarget(path: string, fallback: string): BackTarget {
  const currentPathname = path.split("?")[0].replace(/\/+$/, "") || "/app";
  const from = sourcePathOf(path, "");
  let target = from || fallback;
  const targetPathname = target.split("?")[0].replace(/\/+$/, "") || "/app";
  // 来源就是当前页时回退，避免点返回原地打转
  if (from && targetPathname === currentPathname) target = fallback;
  return { label: backLabelForPath(target), path: target };
}

/** 给站内路径附加来源路径（来源非法或是同一路径时不附加） */
export function withFrom(path: string, from?: string | null): string {
  if (!from || !isAppPath(from) || from === path) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}from=${encodeURIComponent(from)}`;
}

export function itemPath(id: string): string {
  return `/app/intelligence/${encodeURIComponent(id)}`;
}

export function companyPath(id: string): string {
  return `/app/company/${encodeURIComponent(id)}`;
}

/** 已持久化研报的工作区地址：/app/research/:sessionId?report=<toolUseId> */
export function reportPath(sessionId: string, reportId: string | null | undefined): string {
  const base = `/app/research/${encodeURIComponent(sessionId)}`;
  return reportId ? `${base}?report=${encodeURIComponent(reportId)}` : base;
}

/** 允许作为 ?report= 的 toolUseId：非空、无控制字符、长度上限 */
export function isReportId(value: string | null | undefined): value is string {
  return !!value && value.length <= 200 && !/[\s\u0000-\u001f\u007f]/.test(value);
}

/** 从 /app/research/:id?report=… 路径取报告 ID；非法时返回 null */
export function reportIdOf(path: string): string | null {
  const queryIndex = path.indexOf("?");
  if (queryIndex < 0) return null;
  const value = new URLSearchParams(path.slice(queryIndex + 1)).get("report");
  return isReportId(value) ? value : null;
}
