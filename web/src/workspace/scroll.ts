// 工作空间内部滚动容器 — 切页回顶
// Shell 的主内容区是 overflow-y-auto 的 div，页面滚动发生在容器内而不是 window

export const WORKSPACE_SCROLL_SELECTOR = "[data-workspace-scroll]";

/** 把工作空间内容滚动容器回到顶部；没有容器时（如独立页面）回退到 window */
export function scrollWorkspaceToTop(): void {
  if (typeof document !== "undefined") {
    const container = document.querySelector<HTMLElement>(WORKSPACE_SCROLL_SELECTOR);
    if (container) {
      container.scrollTop = 0;
      return;
    }
  }
  if (typeof window !== "undefined") {
    window.scrollTo({ top: 0 });
  }
}
