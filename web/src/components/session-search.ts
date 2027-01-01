// 会话搜索过滤（纯函数）：去首尾空白、大小写不敏感的子串匹配；空查询返回原列表
import type { UserSessionSummary } from "../api";

export const SESSION_SEARCH_MIN = 1;

export function normalizeSessionQuery(query: string): string {
  return (query ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function filterSessions(sessions: readonly UserSessionSummary[], query: string): UserSessionSummary[] {
  const key = normalizeSessionQuery(query);
  if (!key) return [...sessions];
  return sessions.filter((session) => (session.title ?? "").toLowerCase().includes(key));
}

/** 空态：没有会话与搜索无结果区分提示 */
export function sessionEmptyMessage(count: number, query: string): string {
  const key = normalizeSessionQuery(query);
  if (count === 0) return "还没有会话，点击「新会话」开始第一次调查";
  if (key) return `没有标题包含「${key}」的会话`;
  return "";
}
