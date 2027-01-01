// 调查工作台 — 可嵌入的报告视图（#74）
//
// 两种承载方式，同一实现：
//   - 嵌入（embedded）：登录工作区路由 /app/research/:id?report=<toolUseId>，在常驻外壳的内容区内呈现，主导航常驻
//   - portal（缺省）：落地页 demo 与流式结果的全屏弹层（焦点陷阱 + 滚动锁）
// 正文复用 ReportContent；侧栏导航 / 证据面板 / 关系路径按内容区可用宽度在容器查询下切换单双三栏。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ExplorationSummary } from "../types";
import {
  buildEvidenceIndex, buildResearchPaths, defaultPathSelection,
  CATEGORY_LABELS, CONFIDENCE_LABELS, type ResearchPath,
} from "./model";
import { RelationshipPath } from "./RelationshipPath";
import { ResearchEvidencePanel, type ResearchSelection } from "./ResearchEvidencePanel";
import { ReportContent } from "./ReportContent";
import { ReportToolbar, PRINT_HINT, type ReportRef } from "./ReportToolbar";
import { usePrintReport, PrintDocument } from "./PrintDocument";
import { useEscapeToClose } from "./useEscapeClose";
import "./ResearchWorkbench.css";

interface Props {
  summary: ExplorationSummary;
  /** 已持久化研报引用；流式结果为 null */
  reportRef: ReportRef;
  /** 快照投影说明（公开快照） */
  notes?: string[];
  /** 返回对话 / 关闭 */
  onBack: () => void;
  backLabel?: string;
  onFollowUp?: (prompt: string) => void;
  /** 所在环境是否提供分享管理 */
  shareEnabled?: boolean;
  shareDisabledReason?: string;
  /** 嵌入外壳内容区（无 portal） */
  embedded?: boolean;
}

export function ResearchWorkbench(props: Props) {
  if (props.embedded) return <WorkbenchBody {...props} />;
  return <WorkbenchPortal onBack={props.onBack}><WorkbenchBody {...props} /></WorkbenchPortal>;
}

function WorkbenchPortal({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // Escape 在 document 上监听：弹层内任何重渲染都可能让焦点落回 body
  useEscapeToClose(onBack);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = window.setTimeout(() => dialogRef.current?.focus(), 30);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = previousOverflow;
      previous?.focus();
    };
  }, []);
  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  return createPortal(
    <div className="research-workbench-portal" ref={dialogRef} role="dialog" aria-modal="true" aria-label="调查工作台" tabIndex={-1} onKeyDown={onKeyDown}>
      {children}
    </div>,
    document.body,
  );
}

function WorkbenchBody({ summary, reportRef, notes, onBack, backLabel = "返回对话", onFollowUp, shareEnabled = false, shareDisabledReason, embedded }: Props) {
  const findings = Array.isArray(summary?.findings) ? summary.findings : [];
  const goal = summary?.goal ?? "未命名调查";
  const [tab, setTab] = useState<"report" | "paths">("report");
  const [activePathIndex, setActivePathIndex] = useState(0);
  const [selection, setSelection] = useState<ResearchSelection | null>(() =>
    findings[0] ? { type: "finding", findingId: findings[0].id } : null,
  );
  const mainRef = useRef<HTMLElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const returnScroll = useRef<number | null>(null);
  const paths = useMemo(() => buildResearchPaths(summary), [summary]);
  const evidenceIndex = useMemo(() => buildEvidenceIndex(summary), [summary]);
  const { print, printing } = usePrintReport();
  const activePath = paths[activePathIndex];

  // 单栏布局下证据面板在整份报告之后：用户选中后滚到面板，并记住原阅读位置以便返回。
  const previousSelectionRef = useRef(selection);
  useEffect(() => {
    const changed = previousSelectionRef.current !== selection;
    previousSelectionRef.current = selection;
    if (!changed || !selection) return;
    const inspector = inspectorRef.current;
    const main = mainRef.current;
    if (!inspector || !main) return;
    // 面板位于主区下方即为堆叠布局（不依赖窗口宽度，嵌入与 portal 都适用）
    const stacked = inspector.getBoundingClientRect().top >= main.getBoundingClientRect().bottom - 1;
    if (!stacked) return;
    returnScroll.current = embedded ? main.scrollTop : window.scrollY;
    const timer = window.setTimeout(() => {
      inspector.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [selection, embedded]);

  function backToReadingPosition() {
    const main = mainRef.current;
    if (!main) return;
    if (embedded) {
      main.scrollTop = returnScroll.current ?? 0;
    } else {
      window.scrollTo({ top: returnScroll.current ?? 0, behavior: "smooth" });
    }
    const card = selection?.type === "finding" ? document.getElementById(`finding-${selection.findingId}`) : null;
    (card?.querySelector<HTMLElement>("h3, h4, button") ?? card)?.focus?.();
  }

  function openPath(index: number) {
    const path = paths[index];
    if (!path) return;
    setActivePathIndex(index);
    setTab("paths");
    const nextSelection = defaultPathSelection(index, path);
    if (nextSelection) setSelection(nextSelection);
  }

  function changePath(index: number) {
    setActivePathIndex(index);
    const nextSelection = defaultPathSelection(index, paths[index]);
    if (nextSelection) setSelection(nextSelection);
  }

  return (
    <div className={`report-workbench${embedded ? " embedded" : ""}`} data-testid="research-workbench">
      <header className="rw-header">
        <div className="rw-brand">
          <span className="rw-brand-symbol" aria-hidden="true">研</span>
          <div><strong>调查报告</strong><span>FinTrace · RESEARCH</span></div>
        </div>
        <div className="rw-goal" title={goal}>{goal}</div>
        <ReportToolbar
          summary={summary}
          notes={notes}
          reportRef={reportRef}
          shareEnabled={shareEnabled}
          shareDisabledReason={shareDisabledReason}
          onPrint={() => print(summary, notes)}
        />
        <button type="button" className="rw-back" onClick={onBack} aria-label={`${backLabel}并关闭报告`}>{backLabel} <span aria-hidden="true">×</span></button>
      </header>
      <p className="rw-print-hint">{PRINT_HINT}</p>

      <div className="rw-layout">
        <nav className="rw-nav" aria-label="调查导航">
          <div className="rw-nav-section rw-nav-tabs">
            <button type="button" className={tab === "report" ? "active" : ""} onClick={() => setTab("report")}>
              <span className="rw-nav-icon" aria-hidden="true">▤</span><span>研究简报</span>
            </button>
            <button type="button" className={tab === "paths" ? "active" : ""} onClick={() => paths[0] && openPath(activePathIndex)} disabled={!paths.length}>
              <span className="rw-nav-icon" aria-hidden="true">↗</span><span>事件关系路径</span><small>{paths.length}</small>
            </button>
          </div>

          <div className="rw-nav-section rw-nav-findings">
            <span className="rw-nav-label">关键发现 <small>{findings.length}</small></span>
            <div className="rw-nav-scroll">
              {findings.map((finding, index) => (
                <button
                  key={finding.id}
                  type="button"
                  className={selection?.type === "finding" && selection.findingId === finding.id && tab === "report" ? "active finding" : "finding"}
                  onClick={() => { setTab("report"); setSelection({ type: "finding", findingId: finding.id }); }}
                >
                  <span className="rw-finding-index">{String(index + 1).padStart(2, "0")}</span>
                  <span>{finding.statement}</span>
                  <small>{CATEGORY_LABELS[finding.category]} · {CONFIDENCE_LABELS[finding.confidence]}</small>
                </button>
              ))}
              {!findings.length && <p className="rw-nav-empty">暂无可用发现</p>}
            </div>
          </div>

          <div className="rw-nav-section rw-nav-threads">
            <span className="rw-nav-label">事件脉络 <small>{paths.length}</small></span>
            {paths.map((path, index) => (
              <button key={path.id} type="button" className={tab === "paths" && activePathIndex === index ? "active thread" : "thread"} onClick={() => openPath(index)}>
                <span>{path.title}</span>
                <small>{path.nodes.length} 个事件 · {path.edges.length} 条关系</small>
              </button>
            ))}
            {!paths.length && <p className="rw-nav-empty">暂无事件脉络</p>}
          </div>

          <div className="rw-nav-foot">
            <span>证据可回溯</span>
            <p>结论需结合证据、关系理由与调查边界阅读。</p>
          </div>
        </nav>

        <main className="rw-main" ref={mainRef} tabIndex={-1}>
          {tab === "report" || !activePath ? (
            <ReportContent
              summary={summary}
              notes={notes}
              mode="workbench"
              selection={selection}
              onSelectionChange={setSelection}
              onFollowUp={onFollowUp}
              onOpenPath={openPath}
            />
          ) : (
            <div className="rw-path-view">
              <RelationshipPath
                path={activePath}
                paths={paths}
                activePathIndex={activePathIndex}
                selectedEdgeIndex={selection?.type === "edge" && selection.pathIndex === activePathIndex ? selection.edgeIndex : null}
                selectedNodeIndex={selection?.type === "node" && selection.pathIndex === activePathIndex ? selection.nodeIndex : null}
                onPathChange={changePath}
                onEdgeSelect={(edgeIndex) => setSelection({ type: "edge", pathIndex: activePathIndex, edgeIndex })}
                onNodeSelect={(nodeIndex) => setSelection({ type: "node", pathIndex: activePathIndex, nodeIndex })}
              />
              <section className="rw-narrative">
                <span className="rc-eyebrow">模型叙事 · 不作为独立证据</span>
                <h2>{activePath.title}</h2>
                <p>{activePath.narrative}</p>
              </section>
            </div>
          )}
        </main>

        <ResearchEvidencePanel
          summary={summary}
          paths={paths}
          evidenceIndex={evidenceIndex}
          selection={selection}
          onSelectionChange={setSelection}
          onFollowUp={onFollowUp}
          scrollRef={inspectorRef}
          onBackToReport={backToReadingPosition}
        />
      </div>
      {printing && <PrintDocument job={{ summary, notes: notes ?? [] }} />}
    </div>
  );
}

export type { ResearchPath };
