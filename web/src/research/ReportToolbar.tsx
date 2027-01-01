// 报告操作栏 — 复制 Markdown、导出 PDF（打印）、只读分享
import { useEffect, useRef, useState } from "react";
import type { ExplorationSummary } from "../types";
import { copyToClipboard, reportToMarkdown } from "./report-export";
import { ShareDialog } from "./ShareDialog";

export type ReportRef = { sessionId: string; toolUseId: string } | null;

interface Props {
  summary: ExplorationSummary;
  notes?: string[];
  /** 已持久化研报的引用；流式结果为 null 时禁用分享并说明原因 */
  reportRef: ReportRef;
  /** 所在环境是否提供分享管理（登录工作区为 true；落地页 demo / 流式为 false） */
  shareEnabled: boolean;
  /** 额外禁用原因（如报告已删除、版本不明） */
  shareDisabledReason?: string;
  onPrint: () => void;
}

type CopyState = { status: "idle" } | { status: "copied" } | { status: "failed"; text: string };

export function ReportToolbar({ summary, notes, reportRef, shareEnabled, shareDisabledReason, onPrint }: Props) {
  const [copy, setCopy] = useState<CopyState>({ status: "idle" });
  const [shareOpen, setShareOpen] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  const shareBlocked = !shareEnabled
    ? "登录后即可生成只读分享链接"
    : !reportRef
      ? "调查完成并保存后才能分享"
      : shareDisabledReason ?? "";

  async function handleCopy() {
    const text = reportToMarkdown(summary, { notes });
    const result = await copyToClipboard(text);
    if (result === "copied") {
      setCopy({ status: "copied" });
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopy({ status: "idle" }), 1800);
      return;
    }
    // 剪贴板被禁用或失败：显示可选中的完整文本供手动复制
    setCopy({ status: "failed", text });
  }

  return (
    <div className="rc-toolbar" role="toolbar" aria-label="报告操作">
      <button type="button" className="rc-tool" onClick={() => void handleCopy()}>
        {copy.status === "copied" ? "已复制 Markdown" : "复制 Markdown"}
      </button>
      <button type="button" className="rc-tool" onClick={onPrint} title="在打印面板中选择“另存为 PDF”">
        导出 PDF
      </button>
      <button
        type="button"
        className="rc-tool"
        disabled={!!shareBlocked}
        title={shareBlocked || "生成可撤销的只读链接"}
        aria-describedby={shareBlocked ? "rc-share-hint" : undefined}
        onClick={() => setShareOpen(true)}
      >
        分享只读链接
      </button>
      {shareBlocked && <span id="rc-share-hint" className="rc-tool-hint">{shareBlocked}</span>}
      {copy.status === "failed" && (
        <div className="rc-copy-fallback" role="region" aria-label="手动复制">
          <p>剪贴板不可用，请在下方文本框中全选并手动复制：</p>
          <textarea readOnly value={copy.text} rows={8} onFocus={(event) => event.currentTarget.select()} aria-label="报告 Markdown 全文" />
          <button type="button" className="rc-tool" onClick={() => setCopy({ status: "idle" })}>收起</button>
        </div>
      )}
      {shareOpen && reportRef && (
        <ShareDialog sessionId={reportRef.sessionId} reportId={reportRef.toolUseId} onClose={() => setShareOpen(false)} />
      )}
    </div>
  );
}

/** 一行保存说明（导出 PDF 的操作提示） */
export const PRINT_HINT = "在打印面板中选择“另存为 PDF”，版面为 A4 单栏；可在浏览器面板中取消。";
