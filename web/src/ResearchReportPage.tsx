// 公开只读报告页 — /report#<token>
//
// 凭据只在 URL 片段：页面读取片段后用专用请求以 Authorization: Bearer 提交，同源、credentials: "omit"、no-store。
// 每次打开、刷新、片段切换或从往返缓存恢复都重新校验；重新鉴权前不显示旧数据，撤销后下一次读取立即失败。
// 页面只加载报告渲染与按内容浏览证据：没有追问、输入框、会话、关注、保存、反馈等操作，也不向账号接口发送任何上下文。
import { useCallback, useEffect, useState } from "react";
import type { ResearchReportSnapshot } from "./types";
import { fetchPublicResearchReport, PublicReportError } from "./api";
import { ReportContent } from "./research/ReportContent";
import { snapshotToSummary } from "./research/report-model";
import { reportTokenFromHash } from "./research/public-token";

export { reportTokenFromHash };

type State =
  | { kind: "missing" }
  | { kind: "loading" }
  | { kind: "ready"; snapshot: ResearchReportSnapshot }
  | { kind: "error"; message: string };

export function ResearchReportPage() {
  const [state, setState] = useState<State>({ kind: "loading" });

  const reload = useCallback(() => {
    const token = reportTokenFromHash(window.location.hash);
    if (!token) { setState({ kind: "missing" }); return; }
    // 重新鉴权前清掉旧快照，避免把已撤销的内容留在页面上
    setState({ kind: "loading" });
    let cancelled = false;
    fetchPublicResearchReport(token)
      .then((snapshot) => { if (!cancelled) setState({ kind: "ready", snapshot }); })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({ kind: "error", message: err instanceof PublicReportError ? err.message : "读取失败，请稍后重试" });
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    document.title = "调查报告 · FinTrace";
    let cancel: (() => void) | undefined;
    const run = () => { cancel?.(); cancel = reload(); };
    run();
    // 片段切换、回到前台、往返缓存恢复：都重新校验链接
    window.addEventListener("hashchange", run);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", run);
    function onVisible() { if (document.visibilityState === "visible") run(); }
    return () => {
      cancel?.();
      window.removeEventListener("hashchange", run);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", run);
    };
  }, [reload]);

  return (
    <div className="public-report" data-testid="public-report" data-state={state.kind}>
      <header className="public-report-header">
        <div className="public-report-brand">
          <svg className="public-report-logo" viewBox="0 0 48 48" fill="none" aria-hidden="true">
            <rect width="48" height="48" rx="10" fill="#863bff" />
            <path d="M27 10L14 27h7l-2 11 13-17h-7l2-11z" fill="#fff" />
          </svg>
          <div>
            <strong>FinTrace</strong>
            <span>只读调查报告</span>
          </div>
        </div>
        <p className="public-report-note">这是一份只读快照，只能阅读报告与证据，不能追问、保存或修改。要使用档案与个人数据，请登录 FinTrace 进入自己的工作空间。</p>
      </header>

      <main className="public-report-main">
        {state.kind === "loading" && <p className="public-report-state">正在读取分享的报告…</p>}
        {state.kind === "missing" && (
          <div className="public-report-invalid" role="alert">
            <h1>链接不完整</h1>
            <p>这个地址缺少分享凭据。请向分享者索取完整的 /report#… 链接。</p>
          </div>
        )}
        {state.kind === "error" && (
          <div className="public-report-invalid" role="alert" data-testid="public-report-invalid">
            <h1>{state.message}</h1>
            <p>链接可能已被分享者撤销，或来源报告、账号已不可用。请向分享者确认后重新获取链接。</p>
            <button type="button" className="public-report-retry" onClick={() => window.location.reload()}>重新读取</button>
          </div>
        )}
        {state.kind === "ready" && (
          <ReportContent
            summary={snapshotToSummary(state.snapshot).summary}
            notes={state.snapshot.notes}
            mode="public"
            generatedAt={state.snapshot.generated_at}
          />
        )}
      </main>
    </div>
  );
}
