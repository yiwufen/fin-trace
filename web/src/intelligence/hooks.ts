// 轻量客户端路由与通用钩子 — 不引入路由库，配合 history.pushState 与 popstate
import { useCallback, useEffect, useRef, useState } from "react";
import { intelligenceApi } from "./api";

const NAVIGATE_EVENT = "fin-trace:navigate";

export function currentPath(): string {
  return window.location.pathname + window.location.search;
}

/** 客户端跳转：不整页刷新，保持 UserApp 的 SSE 与会话 Map */
export function navigate(path: string, options?: { replace?: boolean }): void {
  if (options?.replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

/** 当前路径（pathname + search）；pushState 与前进后退都会触发重渲染 */
export function useBrowserPath(): string {
  const [path, setPath] = useState<string>(() => currentPath());
  useEffect(() => {
    const update = () => setPath(currentPath());
    window.addEventListener("popstate", update);
    window.addEventListener(NAVIGATE_EVENT, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(NAVIGATE_EVENT, update);
    };
  }, []);
  return path;
}

/** 防抖：用于搜索输入，避免每个按键都请求图谱 */
export function useDebouncedValue<T>(value: T, delayMs = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** 固定间隔轮询；intervalMs 为 null 时停止 */
export function useInterval(callback: () => void, intervalMs: number | null): void {
  const saved = useRef(callback);
  useEffect(() => { saved.current = callback; }, [callback]);
  useEffect(() => {
    if (intervalMs === null) return;
    const id = window.setInterval(() => saved.current(), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
}

/** 组件卸载后忽略异步结果 */
export function useMounted(): () => boolean {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(() => mounted.current, []);
}

/** 未读数：详情页标记已读后通过事件立即刷新 */
const UNREAD_EVENT = "fin-trace:unread-changed";
export function notifyUnreadChanged(): void {
  window.dispatchEvent(new Event(UNREAD_EVENT));
}

export function useUnreadCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  const refresh = useCallback(async () => {
    try {
      const result = await intelligenceApi.unreadCount();
      setCount(result.count);
    } catch {
      // 未登录或模块不可用：保持旧值
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    window.addEventListener(UNREAD_EVENT, refresh);
    return () => window.removeEventListener(UNREAD_EVENT, refresh);
  }, [enabled, refresh]);
  useInterval(() => void refresh(), enabled ? 60_000 : null);
  return count;
}
