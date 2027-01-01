// 打印树 — 同文档内按文档流布局的专用打印视图，调用 window.print() 由浏览器面板另存 PDF
//
// 打印树解除固定高度、滚动裁切与 portal 布局；@media print 下只保留打印树，外壳、侧栏、操作与弹层全部隐藏。
// 短卡与标题尽量同页，大段内容允许分页（见 ReportContent.css）。
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { ExplorationSummary } from "../types";
import { ReportContent } from "./ReportContent";

interface PrintJob {
  summary: ExplorationSummary;
  notes: string[];
}

export function PrintDocument({ job }: { job: PrintJob }) {
  useEffect(() => {
    document.body.classList.add("rc-printing");
    return () => document.body.classList.remove("rc-printing");
  }, []);
  return createPortal(
    <div className="rc-print-root" aria-hidden="true">
      <ReportContent summary={job.summary} notes={job.notes} mode="print" />
      <footer className="rc-print-footer">FinTrace · 结构化调查报告 · 模型置信度不是事实正确概率</footer>
    </div>,
    document.body,
  );
}

/**
 * 挂载打印树 → 等待样式与字体应用 → window.print()。
 * 浏览器面板由用户决定保存位置或取消；afterprint 或面板返回后卸载打印树。
 */
export function usePrintReport(): { print: (summary: ExplorationSummary, notes?: string[]) => void; printing: boolean } {
  const [job, setJob] = useState<PrintJob | null>(null);
  const print = useCallback((summary: ExplorationSummary, notes: string[] = []) => setJob({ summary, notes }), []);
  useEffect(() => {
    if (!job) return;
    let done = false;
    const finish = () => { if (!done) { done = true; setJob(null); } };
    const timer = window.setTimeout(() => {
      window.addEventListener("afterprint", finish, { once: true });
      try {
        window.print();
      } finally {
        // 非阻塞实现（部分 Safari）下 afterprint 可能不触发，兜底卸载
        window.setTimeout(finish, 1500);
      }
    }, 150);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("afterprint", finish);
    };
  }, [job]);
  return { print, printing: job !== null };
}
