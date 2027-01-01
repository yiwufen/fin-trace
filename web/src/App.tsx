// 根路由 — 按入口拆分代码
//
// 每个入口只在真正进入时才下载自己的代码：访客看落地页时不带管理后台、分享页和工作台，
// 登录用户进 /app 时不带管理后台，进某个情报页时不带其余情报页。
// 分块加载失败（发版后仍开着的旧页面请求已替换的分块、离线且尚未缓存）由 RouteErrorBoundary 兜住，提供重新加载。
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { getMe } from "./api";
import { useBrowserPath } from "./intelligence/hooks";
import { UserGate } from "./components/UserGate";
import { RouteErrorBoundary } from "./components/RouteErrorBoundary";

const Landing = lazy(() => import("./components/Landing").then((m) => ({ default: m.Landing })));
const UserAuthPage = lazy(() => import("./components/UserAuthPage").then((m) => ({ default: m.UserAuthPage })));
const OnboardingPage = lazy(() => import("./components/OnboardingPage").then((m) => ({ default: m.OnboardingPage })));
const ShareView = lazy(() => import("./components/ShareView").then((m) => ({ default: m.ShareView })));
const AppShell = lazy(() => import("./workspace/AppShell").then((m) => ({ default: m.AppShell })));
const AdminApp = lazy(() => import("./admin/AdminApp"));
// 公开只读报告：独立入口，只带报告渲染，不进工作台外壳与账号 API
const ResearchReportPage = lazy(() => import("./ResearchReportPage").then((m) => ({ default: m.ResearchReportPage })));

function FullScreenLoading() {
  return (
    <div className="h-dvh flex items-center justify-center text-gray-400 text-sm">
      加载中...
    </div>
  );
}

/** 整屏分块的加载态与错误边界 */
function LazyPage({ children }: { children: ReactNode }) {
  return (
    <RouteErrorBoundary fullScreen>
      <Suspense fallback={<FullScreenLoading />}>{children}</Suspense>
    </RouteErrorBoundary>
  );
}

// ─── / 路径分流：已登录 → /app；未登录 → 渲染 Landing 落地页 ───
// 过去未登录会被直接跳到 /login，访客还没看到产品价值就撞上表单。
// 现在改为展示 Landing：先传递价值，CTA 引导用户主动去登录/注册。
// admin 移到 /admin，PWA 安装的 start_url=/ 仍天然正确。
function RootRedirect() {
  const [resolved, setResolved] = useState(false);
  useEffect(() => {
    // 落地页分块与 /me 并行下载，未登录时不必再等一轮
    void import("./components/Landing");
    getMe()
      .then((me) => {
        if (me) window.location.replace("/app");
        else setResolved(true); // 未登录 → 渲染 Landing
      })
      .catch(() => setResolved(true)); // 查询失败也展示 Landing，至少有内容
  }, []);
  if (!resolved) {
    return <FullScreenLoading />;
  }
  return <Landing />;
}

// ─── App ───

export default function App() {
  // 路由：客户端导航（pushState / popstate）与首次渲染共用同一路径来源
  const path = useBrowserPath().split("?")[0] || "/";

  // 路由：/s/:token → 访客视图（无需 admin token）
  const shareMatch = path.match(/^\/s\/([^/]+)$/);
  if (shareMatch) {
    return (
      <LazyPage>
        <ShareView token={shareMatch[1]} />
      </LazyPage>
    );
  }

  // 路由：/report → 公开只读研报（凭据在 #片段，页面读取后经 Authorization 头提交）
  if (path === "/report" || path === "/report/") {
    return (
      <LazyPage>
        <ResearchReportPage />
      </LazyPage>
    );
  }

  // 路由：账号体系入口
  if (path === "/login") {
    return (
      <LazyPage>
        <UserAuthPage mode="login" />
      </LazyPage>
    );
  }
  if (path === "/register") {
    return (
      <LazyPage>
        <UserAuthPage mode="register" />
      </LazyPage>
    );
  }
  if (path === "/onboarding") {
    return (
      <LazyPage>
        <OnboardingPage />
      </LazyPage>
    );
  }
  // 账号工作空间：情报页面与调查（聊天）共用常驻 UserApp；模块关闭时外壳自动回退到原聊天
  if (path === "/app" || path.startsWith("/app/")) {
    // Suspense 放在 UserGate 里面：/me 请求与工作台分块并行下载，未登录时门禁照常跳转
    return (
      <UserGate>
        <RouteErrorBoundary fullScreen>
          <Suspense fallback={<FullScreenLoading />}>
            <AppShell />
          </Suspense>
        </RouteErrorBoundary>
      </UserGate>
    );
  }

  // 路由：/ → 未登录展示 Landing 落地页；已登录在 RootRedirect 内 replace 到 /app。
  // 这让 / 的 manifest（start_url=/）安装后：未登录先了解产品，已登录直接进工作台。
  if (path === "/") {
    return (
      <LazyPage>
        <RootRedirect />
      </LazyPage>
    );
  }

  // 其他非 /admin 路径 → 回用户主入口（避免暴露 admin 给误访问者）
  if (!path.startsWith("/admin")) {
    return (
      <LazyPage>
        <RootRedirect />
      </LazyPage>
    );
  }

  return (
    <LazyPage>
      <AdminApp />
    </LazyPage>
  );
}
