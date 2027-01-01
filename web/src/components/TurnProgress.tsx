// 长调查进度条 — 阶段、一句话说明与已耗时（#74）
// 只读取 deriveTurnProgress 的结论；阶段不确定或重连中用不定进度而不是伪百分比。
import { useEffect, useState } from "react";
import { TURN_STAGES, elapsedMs, formatElapsed, type TurnProgress as Progress } from "../turn-progress";

interface Props {
  progress: Progress;
  startedAt: number | null;
  finishedAt: number | null;
  processing: boolean;
}

export function TurnProgress({ progress, startedAt, finishedAt, processing }: Props) {
  const [now, setNow] = useState(() => Date.now());
  // 处理中每秒刷新耗时；终态冻结后不再计时
  useEffect(() => {
    if (!processing) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [processing]);
  const elapsed = elapsedMs(startedAt, finishedAt, now);

  if (!processing) return null;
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
