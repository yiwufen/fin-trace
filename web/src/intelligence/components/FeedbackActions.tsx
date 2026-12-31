// 情报反馈 — 三标签（有用 / 噪音 / 归因错误），状态以服务端回显为准；情报卡与证据页共用，键盘与触屏走同一入口
// 提交体严格为 {label}；409 发送中 / 429 限流 / 503 不可用按服务端 retry_at 决定重试按钮何时启用
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { IntelligenceApiError, intelligenceApi } from "../api";
import { FEEDBACK_LABEL_TEXT, FEEDBACK_OPTIONS, feedbackStateText } from "../format";
import type { FeedbackLabel, FeedbackPublicState, FeedbackRetryScope } from "../types";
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

/** 一次失败的提交留下的本地错误：标签、文案、服务端截止及其作用域 */
export interface FeedbackErrorState {
  label: FeedbackLabel;
  message: string;
  retryAt: number | null;
  scope: FeedbackRetryScope;
}

function mergeStates(current: FeedbackPublicState[], incoming: FeedbackPublicState): FeedbackPublicState[] {
  const next = current.filter((state) => state.label !== incoming.label);
  next.push(incoming);
  // 按 useful / noise / wrong_attribution 固定顺序回显
  next.sort((a, b) => FEEDBACK_OPTIONS.findIndex((o) => o.label === a.label) - FEEDBACK_OPTIONS.findIndex((o) => o.label === b.label));
  return next;
}

/** 服务端未带 scope（旧版本）时按错误码推断：发送中租约只属于该标签，限流 / 通道不可用按跨标签处理 */
export function feedbackErrorScope(code: string | undefined, scope: FeedbackRetryScope | undefined): FeedbackRetryScope {
  if (scope === "label" || scope === "user" || scope === "service") return scope;
  return code === "feedback_sending" ? "label" : "service";
}

/**
 * 某次 API 错误的截止对指定标签是否生效、到何时：label 作用域（409 租约、记录级瞬态 503）只约束出错的那个标签，
 * user / service 作用域（防刷 429、上游共享 429、通道路由冷却 503）约束同卡所有标签；已到期或没有截止返回 null
 */
export function errorDeadlineFor(error: FeedbackErrorState | null, label: FeedbackLabel, now: number): number | null {
  if (!error || error.retryAt === null || error.retryAt <= now) return null;
  return error.scope === "label" && error.label !== label ? null : error.retryAt;
}

/**
 * 某标签当前是否允许再次提交：已反馈 / 发送中 / 永久拒绝不可点；可重试须等到 retry_at。
 * - sending 带 retry_at（租约截止）：到期后服务端允许重新占用同一记录，UI 进入可重试，不再无限禁用
 * - errorDeadline（对本标签生效的 API 错误截止，见 errorDeadlineFor）：未到期时禁用，与服务端拦截一致，用户不能靠连续点击绕过
 */
export function labelBlockedReason(
  state: FeedbackPublicState | undefined, now: number, errorDeadline: number | null = null,
): "sent" | "sending" | "rejected" | "cooldown" | null {
  const errorPending = errorDeadline !== null && errorDeadline > now;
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

/**
 * 按钮悬停提示用的可重试时间：同一按钮受多重限制（标签自身截止 + 对本标签生效的 API 错误截止）时显示有效截止的最大值
 */
export function cooldownTimeFor(
  state: FeedbackPublicState | undefined, blocked: "cooldown" | null, errorDeadline: number | null, now: number,
): number | null {
  if (blocked !== "cooldown") return null;
  const pending = [state?.retry_at, errorDeadline].filter((v): v is number => typeof v === "number" && v > now);
  return pending.length > 0 ? Math.max(...pending) : null;
}

/** 展示用状态：租约已到期的 sending 读作 retryable（与服务端 toPublicFeedbackState 的读法一致），不再显示"发送中" */
export function effectiveFeedbackState(state: FeedbackPublicState, now: number): FeedbackPublicState {
  if (state.status === "sending" && state.retry_at !== null && state.retry_at <= now) return { ...state, status: "retryable" };
  return state;
}

export function FeedbackActions({ itemId, feedback, onStateChange, compact }: FeedbackActionsProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<FeedbackLabel | null>(null);
  const [error, setError] = useState<FeedbackErrorState | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // 切换情报时清空本地临时状态
  useEffect(() => {
    setExpanded(false);
    setPending(null);
    setError(null);
  }, [itemId]);

  const errorRetryAt = error?.retryAt ?? null;

  // 有未到期的重试截止（标签自身的或 API 错误的，无论作用域）时，到点后刷新一次以启用重试按钮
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
        scope: feedbackErrorScope(apiError?.code, apiError?.scope),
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
            // 记录级截止（409 租约 / 记录瞬态 503）只约束出错的标签；user / service 作用域才跨标签生效
            const errorDeadline = errorDeadlineFor(error, label, clock);
            const blocked = labelBlockedReason(state, clock, errorDeadline);
            // 转圈只跟随真正仍在发送（未到期的租约）的标签；租约到期的 sending 不再显示发送中
            const sending = pending === label || blocked === "sending";
            const labelError = error?.label === label ? error : null;
            // 可重试但尚未到 retry_at（标签自身或 API 错误的截止）：按钮禁用，悬停提示可重试时间（多重限制取最晚）
            const cooldownAt = cooldownTimeFor(state, blocked === "cooldown" ? "cooldown" : null, errorDeadline, clock);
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
