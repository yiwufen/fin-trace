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

/**
 * 某标签当前是否允许再次提交：已反馈 / 发送中 / 永久拒绝不可点；可重试须等到 retry_at。
 * - sending 带 retry_at（租约截止）：到期后服务端允许重新占用同一记录，UI 进入可重试，不再无限禁用
 * - errorRetryAt（API 错误顶层 retry_at，如首次反馈遇到的共享 429 / 防刷 429 / 路由冷却 503，此时没有反馈记录）：
 *   未到期时所有标签都禁用，与服务端拦截一致，用户不能靠连续点击绕过
 */
export function labelBlockedReason(
  state: FeedbackPublicState | undefined, now: number, errorRetryAt: number | null = null,
): "sent" | "sending" | "rejected" | "cooldown" | null {
  const errorPending = errorRetryAt !== null && errorRetryAt > now;
  if (!state) return errorPending ? "cooldown" : null;
  if (state.status === "sent") return "sent";
  if (state.status === "rejected") return "rejected";
  if (state.status === "sending") {
    // 没有截止的 sending 无法判断到期，维持禁用；带截止的以到期为准
    return state.retry_at !== null && state.retry_at <= now ? (errorPending ? "cooldown" : null) : "sending";
  }
  if (state.retry_at !== null && state.retry_at > now) return "cooldown";
  if (errorPending) return "cooldown";
  return null;
}

/** 下一次需要刷新按钮状态的时刻：各标签未到期的 retry_at 与 API 错误 retry_at 中最早的一个；都已到期或没有截止时为 null */
export function nextFeedbackDeadline(
  feedback: FeedbackPublicState[] | undefined, errorRetryAt: number | null, now: number,
): number | null {
  let earliest: number | null = null;
  const consider = (value: number | null | undefined): void => {
    if (typeof value === "number" && value > now && (earliest === null || value < earliest)) earliest = value;
  };
  for (const state of feedback ?? []) consider(state.retry_at);
  consider(errorRetryAt);
  return earliest;
}

/** 按钮悬停提示用的可重试时间：标签自身的截止优先，其次才是 API 错误的截止 */
export function cooldownTimeFor(
  state: FeedbackPublicState | undefined, blocked: "cooldown" | null, errorRetryAt: number | null, now: number,
): number | null {
  if (blocked !== "cooldown") return null;
  if (state?.retry_at != null && state.retry_at > now) return state.retry_at;
  return errorRetryAt != null && errorRetryAt > now ? errorRetryAt : null;
}

/** 展示用状态：租约已到期的 sending 读作 retryable（与服务端 toPublicFeedbackState 的读法一致），不再显示"发送中" */
export function effectiveFeedbackState(state: FeedbackPublicState, now: number): FeedbackPublicState {
  if (state.status === "sending" && state.retry_at !== null && state.retry_at <= now) return { ...state, status: "retryable" };
  return state;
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

  const errorRetryAt = error?.retryAt ?? null;

  // 有未到期的重试截止（标签自身的或 API 错误的）时，到点后刷新一次以启用重试按钮
  const nextRetryAt = useMemo(() => nextFeedbackDeadline(feedback, errorRetryAt, now), [feedback, errorRetryAt, now]);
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
      // 提交结束后以当前时刻重算：到期的 sending / 冷却立即放行，未到期的按新截止重新计时
      setNow(Date.now());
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
            const blocked = labelBlockedReason(state, clock, errorRetryAt);
            // 转圈只跟随真正仍在发送（未到期的租约）的标签；租约到期的 sending 不再显示发送中
            const sending = pending === label || blocked === "sending";
            const labelError = error?.label === label ? error : null;
            // 可重试但尚未到 retry_at（标签自身或 API 错误的截止）：按钮禁用，悬停提示可重试时间
            const cooldownAt = cooldownTimeFor(state, blocked === "cooldown" ? "cooldown" : null, errorRetryAt, clock);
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
                  {state && !sending && <span className="ml-1 text-[11px] text-gray-400">{feedbackStateText(effectiveFeedbackState(state, clock))}</span>}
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
