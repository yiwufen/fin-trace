import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** true 时占满整个视口（路由级）；false 时只占内容区（外壳内的页面级） */
  fullScreen?: boolean;
}

interface State {
  failed: boolean;
}

/**
 * 懒加载页面的错误边界。
 * 按路由拆分后，页面代码在进入时才下载。发版后仍开着的旧页面可能请求已被替换的分块，
 * 离线时也可能拿不到尚未缓存的分块，动态 import 都会失败并向上抛错。
 * React 会记住这次失败，原地重试没有意义，所以只给"重新加载"：刷新后取到新的 index.html 与分块。
 */
export class RouteErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[route] 页面资源加载失败", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const size = this.props.fullScreen ? "h-dvh" : "h-full min-h-40";
    return (
      <div className={size + " flex items-center justify-center px-6"}>
        <div className="text-center">
          <p className="text-sm text-gray-700">页面没有加载出来</p>
          <p className="mt-1 text-xs text-gray-400">可能是网络不稳定，或版本刚刚更新。</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-3 px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            重新加载
          </button>
        </div>
      </div>
    );
  }
}
