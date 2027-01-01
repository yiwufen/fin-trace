import type { SendFailure } from "../chat-send";
import { useCallback, useMemo, useRef, useEffect, useState } from "react";
import type { ChatMessage, TurnSegment, ToolSegment, ExplorationSummary, ReportRef } from "../types";
import { MessageBubble, ExplorationResultInline } from "./MessageBubble";
import { MarketCard } from "./MarketCard";
import { ChatInput } from "./ChatInput";
import { StreamingText } from "./StreamingText";
import { StepProgress } from "./StepProgress";
import { TurnProgress } from "./TurnProgress";
import { deriveTurnProgress, type TurnOutcome } from "../turn-progress";
import { ResearchWorkbench } from "../research/ResearchWorkbench";
import { buildChatSuggestions, type ChatSuggestion } from "./chatSuggestions";

interface Props {
  sessionId: string;
  messages: ChatMessage[];
  isProcessing: boolean;
  segments: TurnSegment[];
  failure?: SendFailure;
  onSend: (text: string, retryId?: string) => void;
  onStop: () => void;
  /** 处理中但实际是断线重连状态（非活跃任务） */
  reconnecting?: boolean;
  /** 外部（情报页）回填的调查草稿，只预填不发送 */
  draft?: string;
  onDraftConsumed?: () => void;
  /** 用户已关注的公司名（由 UserApp 读取关注列表传入），用于生成空态场景卡片 */
  watchedCompanies?: string[];
  /** 已持久化研报：切到工作区内的报告路由（可分享）；缺省时只能打开只读弹层 */
  onOpenReport?: (ref: ReportRef) => void;
  /** 本轮计时（起点 / 终态），由 UserApp 维护 */
  turnTiming?: { startedAt: number | null; finishedAt: number | null };
  /** 只读锁（归档会话）：禁止输入与发送，给出恢复入口 */
  locked?: { message: string; actionLabel?: string; onAction?: () => void | Promise<void> };
  /** 本轮结局：完成后显示冻结耗时的终态行（见 classifyTurnOutcome） */
  outcome?: TurnOutcome | null;
}

export function ChatView({
  sessionId,
  messages,
  isProcessing,
  segments,
  failure,
  onSend,
  onStop,
  reconnecting,
  draft,
  onDraftConsumed,
  watchedCompanies,
  onOpenReport,
  turnTiming,
  locked,
  outcome,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 流式结果（尚未落盘）的只读弹层：可阅读、复制、打印，不能分享
  const [researchSummary, setResearchSummary] = useState<ExplorationSummary | null>(null);
  const [researchDraft, setResearchDraft] = useState("");
  // 每点一次场景卡片都递增，保证连续点同一张卡片也能重新填入输入框
  const [draftSeq, setDraftSeq] = useState(0);
  const effectiveDraft = researchDraft || draft || "";
  const suggestions = useMemo<ChatSuggestion[]>(() => buildChatSuggestions(watchedCompanies ?? []), [watchedCompanies]);
  const personalized = useMemo(() => (watchedCompanies ?? []).some((name) => name.trim().length > 0), [watchedCompanies]);
  // 阶段进度：只读取已落到 segments 的结果；重连中用不定进度
  const progress = useMemo(() => deriveTurnProgress(segments, { processing: isProcessing, reconnecting }), [segments, isProcessing, reconnecting]);
  const pickSuggestion = useCallback((prompt: string) => {
    setResearchSummary(null);
    setResearchDraft(prompt);
    setDraftSeq((n) => n + 1);
  }, []);
  const consumeResearchDraft = useCallback(() => {
    if (researchDraft) setResearchDraft("");
    onDraftConsumed?.();
  }, [researchDraft, onDraftConsumed]);
  // 新的外部草稿（情报页"深入调查"）到达时，覆盖未发送的追问草稿并关闭工作台，避免旧草稿在之后浮出
  useEffect(() => {
    if (!draft) return;
    setResearchDraft("");
    setResearchSummary(null);
  }, [draft]);
  // 历史消息里的结果卡：带 tool_use_id 的一律走报告路由（可分享）；流式段只能开只读弹层
  const openPersisted = useCallback((summary: ExplorationSummary, toolUseId?: string) => {
    if (toolUseId && onOpenReport) { onOpenReport({ sessionId, toolUseId }); return; }
    setResearchSummary(summary);
  }, [onOpenReport, sessionId]);

  // 自动滚到底部
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, segments.length]);

  const hasMessages = messages.length > 0;

  // 归档会话的恢复入口放在消息区顶部：深链打开长会话时停在历史开头，放在输入区会落到首屏之外
  const [restoring, setRestoring] = useState(false);
  const handleLockedAction = async () => {
    if (!locked?.onAction) return;
    setRestoring(true);
    try { await locked.onAction(); } finally { setRestoring(false); }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {locked && (
        <div role="status" data-testid="chat-locked" className="max-w-3xl w-full mx-auto mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 shadow-sm">
          <span className="flex-1 min-w-0">{locked.message}</span>
          {locked.actionLabel && locked.onAction && (
            <button
              type="button"
              onClick={() => void handleLockedAction()}
              disabled={restoring}
              className="min-h-9 rounded-lg border border-amber-300 bg-white px-3 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60 shrink-0"
            >
              {restoring ? "正在恢复…" : locked.actionLabel}
            </button>
          )}
        </div>
      )}
      <div ref={scrollRef} className="flex-1 overflow-y-auto overscroll-contain scrollbar-none">
        {!hasMessages && !isProcessing ? (
          <EmptyState suggestions={suggestions} personalized={personalized} onPick={pickSuggestion} />
        ) : (
          <div className="max-w-3xl mx-auto px-4 py-4 space-y-4">
            {/* 历史消息 */}
            {messages.map((msg, i) => (
              <MessageBubble key={i} message={msg} onOpenResearch={openPersisted} />
            ))}

            {/* 实时流式 segments */}
            {isProcessing && segments.length > 0 && (
              <div className="space-y-3">
                {segments.map((seg, i) => {
                  if (seg.type === "text") {
                    return (
                      <div key={i} className="flex justify-start">
                        <div className="bg-gray-100 px-4 py-2.5 rounded-2xl rounded-bl-md max-w-[85%] text-sm leading-relaxed text-gray-800">
                          <StreamingText text={seg.text} streaming={seg.streaming} />
                        </div>
                      </div>
                    );
                  }
                  // tool segment
                  return <ExplorationBlock key={seg.tool_use_id} segment={seg} onOpenResearch={openPersisted} />;
                })}
              </div>
            )}

            {/* 思考中指示器 — 等待首个 SSE 事件 */}
            {isProcessing && segments.length === 0 && (
              <div className="flex justify-start">
                <div className="bg-gray-100 px-4 py-2.5 rounded-2xl rounded-bl-md text-sm text-gray-500 flex items-center gap-2">
                  <span className="inline-flex gap-1">
                    <span className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: "0ms" }} />
                    <span className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: "150ms" }} />
                    <span className="w-1.5 h-1.5 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: "300ms" }} />
                  </span>
                  <span>思考中</span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <TurnProgress progress={progress} startedAt={turnTiming?.startedAt ?? null} finishedAt={turnTiming?.finishedAt ?? null} processing={isProcessing} outcome={outcome ?? null} />
      <ChatInput failure={failure} onSend={onSend} isProcessing={isProcessing} reconnecting={reconnecting} onStop={onStop} draft={effectiveDraft} draftKey={draftSeq} onDraftConsumed={consumeResearchDraft} locked={locked} />
      {researchSummary && (
        <ResearchWorkbench
          summary={researchSummary}
          reportRef={null}
          shareEnabled={false}
          backLabel="关闭"
          onBack={() => setResearchSummary(null)}
          onFollowUp={(prompt) => { setResearchDraft(prompt); setResearchSummary(null); }}
        />
      )}
    </div>
  );
}

function EmptyState({ suggestions, personalized, onPick }: {
  suggestions: ChatSuggestion[];
  personalized: boolean;
  onPick: (prompt: string) => void;
}) {
  return (
    <div className="min-h-full flex flex-col items-center justify-center px-4 py-6 sm:py-10">
      <div className="w-full max-w-xl text-center space-y-2.5">
        <div className="flex justify-center">
          <svg className="w-12 h-12" viewBox="0 0 48 48" fill="none" aria-hidden="true">
            <rect width="48" height="48" rx="10" fill="#863bff" />
            <path d="M27 10L14 27h7l-2 11 13-17h-7l2-11z" fill="#fff" />
          </svg>
        </div>
        <h2 className="text-lg font-semibold text-gray-700">FinTrace</h2>
        <p className="text-sm text-gray-400 max-w-md mx-auto">
          描述你想探索的问题，Agent 会在金融知识图谱上进行多跳推理
        </p>
      </div>

      <div className="w-full max-w-xl mt-5">
        <p className="mb-2 text-center text-xs text-gray-400">
          {personalized
            ? "根据你关注的公司生成 · 点击卡片自动填入输入框，可修改后发送"
            : "试试这些研究场景 · 点击卡片自动填入输入框，可修改后发送"}
        </p>
        <div className="grid gap-2 sm:grid-cols-3" aria-label="示例场景">
          {suggestions.map((card) => (
            <button
              key={card.id}
              type="button"
              onClick={() => onPick(card.prompt)}
              data-testid="chat-suggestion"
              className="group flex w-full min-w-0 flex-col items-start gap-1 rounded-xl border border-gray-200 bg-white p-3 text-left shadow-sm transition hover:border-blue-300 hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              <span className="inline-flex items-center rounded-md bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700">
                {card.badge}
              </span>
              <span className="w-full break-words text-sm font-medium leading-snug text-gray-800 group-hover:text-blue-700">
                {card.title}
              </span>
              <span className="text-xs leading-relaxed text-gray-400">{card.description}</span>
              <span className="mt-auto pt-1 text-[11px] font-medium text-blue-600">点击填入 →</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── 实时探索块 — 单次 graph_explore 调用的完整生命周期 ───

function ExplorationBlock({ segment, onOpenResearch }: { segment: ToolSegment; onOpenResearch: (summary: ExplorationSummary, toolUseId?: string) => void }) {
  const isRunning = segment.status === "running";
  if (segment.result && "kind" in segment.result) return <MarketCard result={segment.result} />;
  if (segment.tool_name !== "graph_explore") {
    return <p className="text-sm text-gray-500">{isRunning ? "正在查询行情…" : segment.error}</p>;
  }
  const hasAnalysisSteps = segment.steps.some(
    (s) => s.type === "analyzing_events" || s.type === "extracting_findings" || s.type === "building_threads" || s.type === "validating"
  );

  return (
    <div className="ml-4 border-l-2 border-blue-200 pl-3 py-1 space-y-1.5">
      {/* 头部 */}
      <div className="flex items-center gap-2">
        <span className="text-xs text-gray-500 font-medium">
          {hasAnalysisSteps ? "探索 & 分析" : "探索中"}
        </span>
        {isRunning && <span className="text-xs text-blue-600 animate-pulse">进行中</span>}
        {segment.status === "completed" && (
          <span className="text-xs text-green-600">已完成</span>
        )}
        {segment.status === "error" && (
          <span className="text-xs text-red-600">{segment.error ?? "失败"}</span>
        )}
      </div>

      {/* 步骤气泡 */}
      {segment.steps.map((step, i) => (
        <StepProgress key={i} step={step} />
      ))}

      {/* 结果内联展示 */}
      {segment.result && (
        <div className="mt-2">
          <ExplorationResultInline summary={segment.result} onOpenResearch={onOpenResearch} />
        </div>
      )}
    </div>
  );
}
