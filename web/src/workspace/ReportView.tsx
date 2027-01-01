// 报告路由视图 — /app/research/:id?report=<toolUseId>
// 在常驻外壳内容区内嵌入工作台：读取本人会话 → 定位已持久化研报 → 可复制、打印、分享。
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { AccountApiError, getUserSessionDetail } from "../api";
import { findMessageReport } from "../research/report-model";
import { RouteErrorBoundary } from "../components/RouteErrorBoundary";

const ResearchWorkbench = lazy(() => import("../research/ResearchWorkbench").then((m) => ({ default: m.ResearchWorkbench })));

export type ReportViewState =
  | { kind: "loading" }
  | { kind: "ready"; summary: import("../types").ExplorationSummary; reportRef: import("../types").ReportRef; archived: boolean }
  | { kind: "forbidden" }
  | { kind: "missing-report" }
  | { kind: "error"; message: string };

export function ReportView({ sessionId, reportId, onBack, onFollowUp }: {
  sessionId: string;
  reportId: string | null;
  onBack: () => void;
  onFollowUp: (prompt: string) => void;
}): ReactNode {
  const [state, setState] = useState<ReportViewState>({ kind: "loading" });
  const [retrySeq, setRetrySeq] = useState(0);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    try {
      // 404 同时覆盖不存在与无权访问
      const session = await getUserSessionDetail(sessionId);
      const report = reportId ? findMessageReport(session.messages ?? [], reportId) : null;
      if (!report) { setState({ kind: "missing-report" }); return; }
      // 归档会话只读：报告仍可阅读、复制与分享，追问前需先恢复
      setState({ kind: "ready", summary: report.summary, reportRef: { sessionId, toolUseId: report.toolUseId }, archived: session.archived === true });
    } catch (err) {
      if (err instanceof AccountApiError && err.status === 404) { setState({ kind: "forbidden" }); return; }
      setState({ kind: "error", message: err instanceof Error ? err.message : "读取报告失败" });
    }
  }, [sessionId, reportId]);

  useEffect(() => { void load(); }, [load, retrySeq]);

  if (state.kind === "loading") return <div className="py-16 text-center text-sm text-gray-400">正在读取报告…</div>;
  if (state.kind === "forbidden" || state.kind === "missing-report") {
    return (
      <div className="max-w-lg mx-auto px-4 py-16 text-center" role="status">
        <h2 className="text-lg font-semibold text-gray-800">{state.kind === "forbidden" ? "会话不存在或无权访问" : "报告不存在或已删除"}</h2>
        <p className="mt-2 text-sm text-gray-500">
          {state.kind === "forbidden" ? "链接可能已失效，或不属于当前账号。" : "这份调查结果可能已被删除，或链接中的报告编号不正确。"}
        </p>
        <button type="button" onClick={onBack} className="mt-6 inline-flex min-h-11 items-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50">返回调查</button>
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="max-w-lg mx-auto px-4 py-16 text-center" role="alert">
        <h2 className="text-lg font-semibold text-gray-800">报告读取失败</h2>
        <p className="mt-2 text-sm text-gray-500">{state.message}</p>
        <button type="button" onClick={() => setRetrySeq((n) => n + 1)} className="mt-6 inline-flex min-h-11 items-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50">重试</button>
      </div>
    );
  }

  return (
    <RouteErrorBoundary fullScreen={false}>
      <Suspense fallback={<div className="py-16 text-center text-sm text-gray-400">正在加载工作台…</div>}>
        {state.archived && (
          <p className="text-xs text-amber-700 bg-amber-50 border-b border-amber-200 px-4 py-1.5 shrink-0">该会话已归档：报告仍可阅读、复制与分享；追问时会自动恢复该会话。</p>
        )}
        <div className={state.archived ? "flex-1 min-h-0" : "contents"}>
          <ResearchWorkbench
            embedded
            summary={state.summary}
            reportRef={state.reportRef}
            shareEnabled
            backLabel="返回对话"
            onBack={onBack}
            onFollowUp={onFollowUp}
          />
        </div>
      </Suspense>
    </RouteErrorBoundary>
  );
}
