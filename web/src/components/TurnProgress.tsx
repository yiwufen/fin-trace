// 长调查进度条 — 阶段、一句话说明与已耗时（#74）
// 只读取 deriveTurnProgress 的结论；阶段不确定或重连中用不定进度而不是伪百分比。
// 本轮结束后按持久化结局显示终态行与冻结耗时（直到下一次发送）。
import { useEffect, useState } from "react";
import { TURN_STAGES, TURN_OUTCOME_LABELS, elapsedMs, formatElapsed, type TurnProgress as Progress, type TurnOutcome } from "../turn-progress";

interface Props {
  progress: Progress;
  startedAt: number | null;
  finishedAt: number | null;
  processing: boolean;
  outcome?: TurnOutcome | null;
}

export function TurnProgress({ progress, startedAt, finishedAt, processing, outcome }: Props) {
  const [now, setNow] = useState(() => Date.now());
  // 处理中每秒刷新耗时；终态冻结后不再计时
  useEffect(() => {
    if (!processing) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [processing]);
  const elapsed = elapsedMs(startedAt, finishedAt, now);

  if (!processing) {
    // 终态行：只对真正跑过的调查显示（普通回答 / 无计时不显示）
    if (!outcome || outcome === "none" || startedAt === null || finishedAt === null) return null;
    const label = TURN_OUTCOME_LABELS[outcome];
    return (
      <div className={`turn-terminal turn-terminal-${outcome}`} role="status" data-outcome={outcome}>
        <span className="turn-terminal-dot" aria-hidden="true">{outcome === "completed" ? "✓" : outcome === "partial" ? "◐" : outcome === "failed" ? "!" : "■"}</span>
        <span className="turn-terminal-label">{label}</span>
        <span className="turn-progress-elapsed" title="从本轮提问到结束的总耗时">已用时 {formatElapsed(finishedAt - startedAt)}</span>
      </div>
    );
  }
  const stage = progress.indeterminate && progress.stage === 0 ? 0 : progress.stage;
  return (
    <div className="turn-progress" role="status" aria-live="polite" data-stage={stage} data-indeterminate={progress.indeterminate}>
      <ol className="turn-stages" aria-label="调查阶段">
        {TURN_STAGES.map((label, index) => (
          <li
            key={label}
            className={`turn-stage ${index < stage ? "done" : index === stage ? "current" : ""} ${index === stage && progress.indeterminate ? "indeterminate" : ""}`}
            aria-current={index === stage ? "step" : undefined}
          >
            <span className="turn-stage-dot" aria-hidden="true">{index < stage ? "✓" : index + 1}</span>
            <span className="turn-stage-label">{label}</span>
          </li>
        ))}
      </ol>
      <div className="turn-progress-meta">
        <span className="turn-progress-label">{progress.label}</span>
        {elapsed !== null && (
          <span className="turn-progress-elapsed" title="从本轮提问开始计时">
            {progress.indeterminate ? "已用时 " : "已耗时 "}{formatElapsed(elapsed)}
            {progress.steps > 0 && <span className="turn-progress-steps"> · {progress.steps} 步</span>}
          </span>
        )}
      </div>
    </div>
  );
}
