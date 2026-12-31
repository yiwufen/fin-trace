// 情报反馈 — 三标签（有用 / 噪音 / 归因错误），状态以服务端回显为准；情报卡与证据页共用，键盘与触屏走同一入口
// 提交体严格为 {label}；409 发送中 / 429 限流 / 503 不可用按服务端 retry_at 决定重试按钮何时启用
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { IntelligenceApiError, intelligenceApi } from "../api";
import { FEEDBACK_LABEL_TEXT, FEEDBACK_OPTIONS, feedbackStateText } from "../format";
import type { FeedbackLabel, FeedbackPublicState } from "../types";
import { Spinner } from "./ui";

export interface FeedbackActionsProps {
  itemId: string;
  /** 服务端回显的反馈状态（feed / evidence 响应的 feedback 数组） */
  feedback?: FeedbackPublicState[];
  /** 本地状态变化后通知父组件同步 item.feedback */
  onStateChange?: (states: FeedbackPublicState[]) => void;
  /** 紧凑模式（情报卡操作栏） */
  compact?: boolean;
}

function mergeStates(current: FeedbackPublicState[], incoming: FeedbackPublicState): FeedbackPublicState[] {
  const next = current.filter((state) => state.label !== incoming.label);
  next.push(incoming);
  // 按 useful / noise / wrong_attribution 固定顺序回显
  next.sort((a, b) => FEEDBACK_OPTIONS.findIndex((o) => o.label === a.label) - FEEDBACK_OPTIONS.findIndex((o) => o.label === b.label));
  return next;
}

/** 某标签当前是否允许再次提交：已反馈 / 发送中 / 永久拒绝不可点；可重试须等到 retry_at */
export function labelBlockedReason(
  state: FeedbackPublicState | undefined, now: number,
): "sent" | "sending" | "rejected" | "cooldown" | null {
  if (!state) return null;
  if (state.status === "sent") return "sent";
  if (state.status === "sending") return "sending";
  if (state.status === "rejected") return "rejected";
  if (state.status === "retryable" && state.retry_at !== null && state.retry_at > now) return "cooldown";
  return null;
}

export function FeedbackActions({ itemId, feedback, onStateChange, compact }: FeedbackActionsProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<FeedbackLabel | null>(null);
  const [error, setError] = useState<{ label: FeedbackLabel; message: string; retryAt: number | null } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // 切换情报时清空本地临时状态
  useEffect(() => {
    setExpanded(false);
    setPending(null);
    setError(null);
  }, [itemId]);

  // 有未到期的重试截止时，到点后刷新一次以启用重试按钮
  const nextRetryAt = useMemo(() => {
    let earliest: number | null = null;
    for (const state of feedback ?? []) {
      if (state.retry_at !== null && state.retry_at > now && (earliest === null || state.retry_at < earliest)) earliest = state.retry_at;
    }
    return earliest;
  }, [feedback, now]);
  useEffect(() => {
    if (nextRetryAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(50, nextRetryAt - Date.now() + 50));
    return () => clearTimeout(timer);
  }, [nextRetryAt]);

  const byLabel = new Map((feedback ?? []).map((state) => [state.label, state] as const));

  const submit = async (label: FeedbackLabel): Promise<void> => {
    setPending(label);
    setError(null);
    try {
      const res = await intelligenceApi.submitFeedback(itemId, label);
      onStateChange?.(mergeStates(feedback ?? [], res.feedback));
    } catch (err) {
      const apiError = err instanceof IntelligenceApiError ? err : null;
      if (apiError?.feedback) onStateChange?.(mergeStates(feedback ?? [], apiError.feedback));
      setError({
        label,
        message: apiError?.message ?? "反馈提交失败，请稍后重试",
        retryAt: apiError?.retryAt ?? null,
      });
    } finally {
      setPending(null);
    }
  };

  const clock = Math.max(now, Date.now());
  const summary = (feedback ?? []).find((state) => state.status === "sent");

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5" data-testid={`feedback-actions-${itemId}`}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={`feedback-panel-${itemId}`}
        onClick={() => setExpanded((v) => !v)}
        className={`text-xs rounded-lg px-2.5 py-1 transition-colors cursor-pointer ${expanded ? "bg-blue-50 text-blue-700" : "text-gray-600 hover:bg-gray-100"}`}
      >
        {summary ? `已反馈·${FEEDBACK_LABEL_TEXT[summary.label]}` : "反馈"}
      </button>
      {expanded && (
        <div id={`feedback-panel-${itemId}`} className={`flex flex-wrap items-center gap-1.5 ${compact ? "" : "ml-1"}`} role="group" aria-label="情报反馈">
          {FEEDBACK_OPTIONS.map(({ label, text }) => {
            const state = byLabel.get(label);
            const blocked = labelBlockedReason(state, clock);
            const sending = pending === label || state?.status === "sending";
            const labelError = error?.label === label ? error : null;
            // 可重试但尚未到 retry_at：按钮禁用，悬停提示可重试时间
            const cooldownAt = state?.status === "retryable" && blocked === "cooldown" ? state.retry_at : null;
            return (
              <span key={label} className="inline-flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  data-testid={`feedback-${label}-${itemId}`}
                  aria-pressed={state?.status === "sent"}
                  disabled={pending !== null || !!blocked}
                  onClick={() => void submit(label)}
                  className={`text-xs rounded-lg border px-2.5 py-1 transition-colors cursor-pointer disabled:cursor-not-allowed ${
                    state?.status === "sent"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                      : state?.status === "rejected"
                        ? "border-gray-200 bg-gray-50 text-gray-400"
                        : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
                  }`}
                  title={cooldownAt !== null ? `可于 ${new Date(cooldownAt).toLocaleTimeString()} 后重试` : undefined}
                >
                  {text}
                  {sending && <Spinner className="w-3 h-3" />}
                  {state && !sending && <span className="ml-1 text-[11px] text-gray-400">{feedbackStateText(state)}</span>}
                </button>
                {labelError && (
                  <span role="alert" className="text-[11px] text-red-600">
                    {labelError.message}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      )}
      <span aria-live="polite" className="sr-only">
        {pending !== null ? `正在提交${FEEDBACK_LABEL_TEXT[pending]}反馈` : summary ? `已反馈：${FEEDBACK_LABEL_TEXT[summary.label]}` : ""}
      </span>
    </div>
  );
}
