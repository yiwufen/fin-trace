// 只读分享管理弹层 — 状态 / 预览 / 生成 / 换链 / 撤销（#74）
//
// 创建前用与服务端同一投影做预览，并提示标题、目标与证据内容会被持链接者读取。
// 原始链接只随创建或换链响应返回一次；再次打开可查看状态、撤销或确认换链。
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { ResearchReportSnapshot } from "../types";
import {
  buildReportShareLink, createReportShare, getReportShare, revokeReportShare,
  type ReportShareCreated, type ReportShareStatus,
} from "../api";
import { copyToClipboard } from "./report-export";
import { ReportContent } from "./ReportContent";
import { snapshotToSummary } from "./report-model";
import { useEscapeToClose } from "./useEscapeClose";

interface Props {
  sessionId: string;
  reportId: string;
  onClose: () => void;
}

type Phase =
  | { kind: "loading" }
  | { kind: "ready"; status: ReportShareStatus; preview: ResearchReportSnapshot | null }
  | { kind: "created"; status: ReportShareStatus; created: ReportShareCreated }
  | { kind: "error"; message: string; reloadable: boolean };

export function ShareDialog({ sessionId, reportId, onClose }: Props) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [busy, setBusy] = useState<"create" | "revoke" | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  // Escape 在 document 上监听：生成 / 换链后触发按钮被卸载，焦点会落回 body
  useEscapeToClose(onClose);

  const load = useCallback(async () => {
    setPhase({ kind: "loading" });
    try {
      const status = await getReportShare(sessionId, reportId, true);
      setPhase({ kind: "ready", status, preview: status.preview ?? null });
    } catch (err) {
      setPhase({ kind: "error", message: err instanceof Error ? err.message : "读取分享状态失败", reloadable: true });
    }
  }, [sessionId, reportId]);

  useEffect(() => {
    restoreFocus.current = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    void load();
    const timer = window.setTimeout(() => dialogRef.current?.focus(), 30);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = previousOverflow;
      restoreFocus.current?.focus?.();
    };
  }, [load]);

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  async function create() {
    if (phase.kind !== "ready" && phase.kind !== "created") return;
    const status = phase.status;
    setBusy("create");
    try {
      const created = await createReportShare(sessionId, reportId, {
        expected_share_id: status.share?.id ?? null,
        report_version: status.report.version ?? "",
      });
      setPhase({ kind: "created", status: { ...status, shared: true, share: created.share }, created });
      setCopied("idle");
    } catch (err) {
      setPhase({ kind: "error", message: err instanceof Error ? err.message : "生成链接失败", reloadable: true });
    } finally {
      setBusy(null);
    }
  }

  async function revoke() {
    if (phase.kind !== "ready" && phase.kind !== "created") return;
    const shareId = phase.status.share?.id ?? null;
    setBusy("revoke");
    try {
      await revokeReportShare(sessionId, reportId, shareId);
      await load();
    } catch (err) {
      setPhase({ kind: "error", message: err instanceof Error ? err.message : "撤销失败", reloadable: true });
    } finally {
      setBusy(null);
    }
  }

  async function copyLink(token: string) {
    const result = await copyToClipboard(buildReportShareLink(token));
    setCopied(result === "copied" ? "copied" : "failed");
  }

  const link = phase.kind === "created" ? buildReportShareLink(phase.created.token) : null;
  const summary = phase.kind === "ready" || phase.kind === "created" ? phase.status : null;

  // 经 portal 挂到 body：工作台使用容器查询（含 layout containment），直接内联会让 fixed 遮罩相对工作台定位
  return createPortal(
    <div className="rc-dialog-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="rc-dialog" role="dialog" aria-modal="true" aria-labelledby="rc-share-title" ref={dialogRef} tabIndex={-1} onKeyDown={onKeyDown}>
        <header className="rc-dialog-head">
          <div>
            <h2 id="rc-share-title">只读分享</h2>
            <p>持链接者只能阅读报告与证据，不能追问、保存或修改；已发出的内容无法追回。</p>
          </div>
          <button type="button" className="rc-dialog-close" onClick={onClose} aria-label="关闭分享管理">关闭</button>
        </header>

        {phase.kind === "loading" && <p className="rc-dialog-note">正在读取分享状态…</p>}

        {phase.kind === "error" && (
          <div className="rc-dialog-body">
            <p className="rc-dialog-error" role="alert">{phase.message}</p>
            <button type="button" className="rc-btn" onClick={() => void load()}>重新加载</button>
          </div>
        )}

        {summary && phase.kind === "ready" && (
          <div className="rc-dialog-body">
            <p className="rc-dialog-status">
              {summary.shared
                ? <>链接生效中 · 创建于 {formatTime(summary.share?.created_at ?? "")}。持链接者现在就能读取该快照。</>
                : summary.report.shareable
                  ? "尚未分享。生成链接前请先核对下面的快照内容。"
                  : "这份报告当前不能分享。"}
            </p>
            {!summary.report.shareable && <p className="rc-dialog-error">{summary.report.reason ?? summary.blocked ?? "报告不可分享"}</p>}
            <button type="button" className="rc-link-toggle" onClick={() => setShowPreview((value) => !value)} aria-expanded={showPreview}>
              {showPreview ? "收起快照预览" : "预览将被分享的内容"}
            </button>
            {showPreview && phase.preview && (
              <div className="rc-dialog-preview" data-testid="share-preview">
                <ReportContent summary={snapshotToSummary(phase.preview).summary} notes={phase.preview.notes} mode="public" generatedAt={phase.preview.generated_at} headingLevel={2} />
              </div>
            )}
            <p className="rc-dialog-note">快照只包含标题、目标、发现、事件脉络、证据与局限；不包含对话、追问、私人备注或账号信息。</p>
            <div className="rc-dialog-actions">
              {summary.shared ? (
                <>
                  <button type="button" className="rc-btn rc-btn-danger" disabled={busy !== null} onClick={() => { if (confirm("撤销后链接立即失效，持链接者将无法再打开。确认撤销？")) void revoke(); }}>
                    {busy === "revoke" ? "撤销中…" : "撤销链接"}
                  </button>
                  <button type="button" className="rc-btn rc-btn-secondary" disabled={busy !== null} onClick={() => { if (confirm("换链会让当前链接立即失效并生成新链接。确认换链？")) void create(); }}>
                    {busy === "create" ? "处理中…" : "换一个链接"}
                  </button>
                </>
              ) : (
                <button type="button" className="rc-btn" disabled={busy !== null || !summary.report.shareable} onClick={() => void create()}>
                  {busy === "create" ? "生成中…" : "生成只读链接"}
                </button>
              )}
            </div>
          </div>
        )}

        {phase.kind === "created" && link && (
          <div className="rc-dialog-body">
            <p className="rc-dialog-status" role="status">{phase.created.rotated ? "已换链，旧链接已失效。" : "链接已生成。"}链接只在此弹层中显示，关闭后可重新打开管理弹层查看状态或撤销。</p>
            <label className="rc-dialog-label" htmlFor="rc-share-link">只读链接（含凭据，请只交给预期读者）</label>
            <div className="rc-dialog-link">
              <input id="rc-share-link" readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
              <button type="button" className="rc-btn rc-btn-secondary" onClick={() => void copyLink(phase.created.token)}>
                {copied === "copied" ? "已复制" : "复制链接"}
              </button>
            </div>
            {copied === "failed" && <p className="rc-dialog-note">剪贴板不可用，请选中上方链接手动复制。</p>}
            <div className="rc-dialog-actions">
              <button type="button" className="rc-btn rc-btn-danger" disabled={busy !== null} onClick={() => { if (confirm("撤销后链接立即失效。确认撤销？")) void revoke(); }}>
                {busy === "revoke" ? "撤销中…" : "撤销链接"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

function formatTime(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "刚刚";
  return new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(time);
}
