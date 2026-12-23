import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ExplorationSummary } from "../types";
import {
  buildEvidenceIndex,
  buildResearchPaths,
  createFindingFollowUpPrompt,
  formatEventDate,
  getInvestigationStatus,
  CATEGORY_LABELS,
  CONFIDENCE_LABELS,
  type ResearchPath,
} from "./model";
import { RelationshipPath } from "./RelationshipPath";
import { ResearchEvidencePanel, type ResearchSelection } from "./ResearchEvidencePanel";
import "./ResearchWorkbench.css";

interface Props {
  summary: ExplorationSummary;
  onClose: () => void;
  onFollowUp?: (prompt: string) => void;
}

const STATUS_ICONS: Record<string, string> = { complete: "✓", limited: "!", unavailable: "×", cancelled: "−" };

export function ResearchWorkbench({ summary, onClose, onFollowUp }: Props) {
  const findings = Array.isArray(summary?.findings) ? summary.findings : [];
  const seedEntities = Array.isArray(summary?.seed_entities) ? summary.seed_entities : [];
  const stats = summary?.stats;
  const goal = summary?.goal ?? "未命名调查";
  const [tab, setTab] = useState<"report" | "paths">("report");
  const [activePathIndex, setActivePathIndex] = useState(0);
  const [selection, setSelection] = useState<ResearchSelection | null>(() =>
    findings[0] ? { type: "finding", findingId: findings[0].id } : null,
  );
  const dialogRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const paths = useMemo(() => buildResearchPaths(summary), [summary]);
  const evidenceIndex = useMemo(() => buildEvidenceIndex(summary), [summary]);
  const status = getInvestigationStatus(summary);
  const activePath = paths[activePathIndex];

  // 单栏布局（≤980px）下证据面板在整份报告之后，选中后必须主动滚到面板。
  // 挂载时的默认选中不算用户操作，否则手机上一打开就停在页面底部。
  const previousSelectionRef = useRef(selection);
  useEffect(() => {
    const changed = previousSelectionRef.current !== selection;
    previousSelectionRef.current = selection;
    if (!changed || !selection) return;
    if (typeof window === "undefined" || window.innerWidth > 980) return;
    const timer = window.setTimeout(() => {
      inspectorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [selection]);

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

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function openPath(index: number) {
    const path = paths[index];
    if (!path) return;
    setActivePathIndex(index);
    setTab("paths");
    if (path.edges[0]) {
      setSelection({ type: "edge", pathIndex: index, edgeIndex: 0 });
    } else if (path.nodes[0]) {
      setSelection({ type: "node", pathIndex: index, nodeIndex: 0 });
    }
  }

  function changePath(index: number) {
    const path = paths[index];
    setActivePathIndex(index);
    if (path?.edges[0]) setSelection({ type: "edge", pathIndex: index, edgeIndex: 0 });
    else if (path?.nodes[0]) setSelection({ type: "node", pathIndex: index, nodeIndex: 0 });
  }

  function followFinding(findingId: string) {
    const finding = findings.find((item) => item.id === findingId);
    if (finding && onFollowUp) onFollowUp(createFindingFollowUpPrompt(summary, finding));
  }

  return createPortal(
    <div className="research-workbench" ref={dialogRef} role="dialog" aria-modal="true" aria-label="调查工作台" tabIndex={-1} onKeyDown={onKeyDown}>
      <header className="research-header">
        <div className="research-brand">
          <span className="research-brand-symbol" aria-hidden="true">研</span>
          <div><strong>调查工作台</strong><span>GRAPH EXPLORER · V2.0</span></div>
        </div>
        <div className="research-header-goal" title={goal}>{goal}</div>
        <button className="research-close" onClick={onClose} aria-label="关闭工作台并返回对话">返回对话 <span aria-hidden="true">×</span></button>
      </header>

      <div className="research-layout">
        <nav className="research-sidebar" aria-label="调查导航">
          <div className="research-sidebar-section">
            <span className="research-nav-label">调查导航</span>
            <button className={tab === "report" ? "active" : ""} onClick={() => setTab("report")}>
              <span className="research-nav-icon" aria-hidden="true">▤</span><span>研究简报</span>
            </button>
            <button className={tab === "paths" ? "active" : ""} onClick={() => paths[0] && openPath(activePathIndex)} disabled={!paths.length}>
              <span className="research-nav-icon" aria-hidden="true">↗</span><span>事件关系路径</span><small>{paths.length}</small>
            </button>
          </div>

          <div className="research-sidebar-section research-nav-findings">
            <span className="research-nav-label">关键发现 <small>{findings.length}</small></span>
            <div className="research-nav-scroll">
              {findings.map((finding, index) => (
                <button
                  key={finding.id}
                  className={selection?.type === "finding" && selection.findingId === finding.id && tab === "report" ? "active finding" : "finding"}
                  onClick={() => { setTab("report"); setSelection({ type: "finding", findingId: finding.id }); }}
                >
                  <span className="research-finding-index">{String(index + 1).padStart(2, "0")}</span>
                  <span>{finding.statement}</span>
                  <small>{CATEGORY_LABELS[finding.category]} · {CONFIDENCE_LABELS[finding.confidence]}</small>
                </button>
              ))}
              {!findings.length && <p className="research-nav-empty">暂无可用发现</p>}
            </div>
          </div>

          <div className="research-sidebar-section research-nav-threads">
            <span className="research-nav-label">事件脉络 <small>{paths.length}</small></span>
            {paths.map((path, index) => (
              <button key={path.id} className={tab === "paths" && activePathIndex === index ? "active thread" : "thread"} onClick={() => openPath(index)}>
                <span>{path.title}</span>
                <small>{path.nodes.length} 个事件 · {path.edges.length} 条关系</small>
              </button>
            ))}
            {!paths.length && <p className="research-nav-empty">暂无事件脉络</p>}
          </div>

          <div className="research-sidebar-foot">
            <span>证据可回溯</span>
            <p>结论需结合证据、关系理由与调查边界阅读。</p>
          </div>
        </nav>

        <main className="research-main">
          <section className={`research-status status-${status.tone}`} aria-label="调查可信度与局限">
            <span className="research-status-icon" aria-hidden="true">{STATUS_ICONS[status.tone]}</span>
            <div>
              <div className="research-status-title"><strong>{status.title}</strong><span>{status.description}</span></div>
              <p>模型置信度不是事实正确概率。未发现信号不等于关系在现实中不存在。</p>
              {status.limitations.length > 0 && (
                <ul>{status.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
              )}
            </div>
          </section>

          {tab === "report" ? (
            <div className="research-report">
              <section className="research-report-hero">
                <span className="research-eyebrow">结构化调查报告</span>
                <h1>{goal}</h1>
                <p>
                  围绕该问题，本次形成 {findings.length} 条可用发现和 {paths.length} 组事件脉络。
                  先读结论，再沿关系路径回到证据；不要将模型叙事直接视为事实。
                </p>
                <div className="research-report-metrics">
                  <div><strong>{stats?.steps ?? 0}</strong><span>调查步骤</span></div>
                  <div><strong>{stats?.entities_visited ?? 0}</strong><span>访问实体</span></div>
                  <div><strong>{stats?.events_buffered ?? 0}</strong><span>缓冲事件</span></div>
                  <div><strong>{seedEntities.length}</strong><span>初始实体</span></div>
                </div>
                {seedEntities.length > 0 && (
                  <div className="research-seeds"><span>调查范围</span>{seedEntities.map((entity) => <code key={entity}>{entity}</code>)}</div>
                )}
              </section>

              <section className="research-report-section" aria-labelledby="research-findings-title">
                <div className="research-section-heading"><div><span>CONCLUSIONS</span><h2 id="research-findings-title">关键发现</h2></div><small>全部摘要发现 · {findings.length}</small></div>
                {findings.map((finding, index) => {
                  const selected = selection?.type === "finding" && selection.findingId === finding.id;
                  return (
                    <article key={finding.id} className={`research-finding-card ${selected ? "selected" : ""}`} id={`finding-${finding.id}`}>
                      <div className="research-finding-meta">
                        <span className={`research-category category-${finding.category}`}>{CATEGORY_LABELS[finding.category]}</span>
                        <span className={`research-confidence confidence-${finding.confidence}`}>置信度{CONFIDENCE_LABELS[finding.confidence]}</span>
                        <span className="research-finding-number">发现 {String(index + 1).padStart(2, "0")}</span>
                      </div>
                      <h3>{finding.statement}</h3>
                      <p className="research-finding-relevance">{finding.relation_to_goal}</p>
                      {finding.conflict_with && <p className="research-conflict">与其他发现存在矛盾：{finding.conflict_with}</p>}
                      <div className="research-card-actions">
                        <button onClick={() => setSelection({ type: "finding", findingId: finding.id })}>查看 {(finding.evidence ?? []).length} 条证据</button>
                        {onFollowUp && <button className="secondary" onClick={() => followFinding(finding.id)}>带着发现追问</button>}
                      </div>
                    </article>
                  );
                })}
                {!findings.length && <div className="research-empty"><h3>没有可用发现</h3><p>请查看调查局限，或回到对话调整问题与实体范围。</p></div>}
              </section>

              <section className="research-report-section" aria-labelledby="research-threads-title">
                <div className="research-section-heading"><div><span>EVIDENCE PATHS</span><h2 id="research-threads-title">从结论回到事件</h2></div><small>选择脉络查看路径</small></div>
                {paths.map((path, index) => (
                  <button key={path.id} className="research-thread-preview" onClick={() => openPath(index)}>
                    <div><span>{path.nodes.length} 个事件 · {path.edges.length} 条关系</span><small>{path.time_span.earliest ? `${formatEventDate(path.time_span.earliest)} — ${formatEventDate(path.time_span.latest)}` : "时间未提供"}</small></div>
                    <h3>{path.title}</h3><p>{path.summary}</p>
                    <span className="research-text-link">打开可交互路径 →</span>
                  </button>
                ))}
                {!paths.length && <div className="research-empty"><h3>没有可绘制的事件脉络</h3><p>现有 Finding 仍可逐条核验证据。</p></div>}
              </section>
            </div>
          ) : activePath ? (
            <div className="research-path-view">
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
              <section className="research-narrative">
                <span className="research-eyebrow">模型叙事 · 不作为独立证据</span>
                <h2>{activePath.title}</h2>
                <p>{activePath.narrative}</p>
              </section>
            </div>
          ) : (
            <div className="research-empty"><h2>没有可显示的路径</h2><p>当前摘要没有事件脉络。</p></div>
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
        />
      </div>
    </div>,
    document.body,
  );
}

export type { ResearchPath };
