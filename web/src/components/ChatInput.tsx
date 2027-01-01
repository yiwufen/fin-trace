import type { SendFailure } from "../chat-send";
import { useState, useRef, useCallback, useEffect } from "react";

interface Props {
  failure?: SendFailure;
  onSend: (text: string, retryId?: string) => void;
  isProcessing?: boolean;
  /** 处理中但实际是断线重连状态（非活跃任务） */
  reconnecting?: boolean;
  onStop?: () => void;
  /** 外部回填的追问草稿，只填入输入框，不自动发送 */
  draft?: string;
  /** 草稿序号：重复点击同一场景卡片 / 同一草稿时递增，确保输入框被重新填充 */
  draftKey?: number;
  onDraftConsumed?: () => void;
  /** 只读锁：归档会话等场景下禁止输入与发送（说明横幅与恢复入口由 ChatView 置顶显示） */
  locked?: { message: string; actionLabel?: string; onAction?: () => void | Promise<void> };
}

export function shouldSubmitEnter(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
  composing: boolean,
  sinceCompositionEnd: number,
): boolean {
  // Safari 有时先发 compositionend，再发确认候选词的 Enter。
  return !composing && !event.isComposing && event.keyCode !== 229 && sinceCompositionEnd >= 50;
}

export function ChatInput({ failure, onSend, isProcessing, reconnecting, onStop, draft, draftKey, onDraftConsumed, locked }: Props) {
  const [text, setText] = useState(failure?.text ?? "");
  // 编辑过的输入属于新提问，即使后来又改回相同文字。
  const [edited, setEdited] = useState<SendFailure>();
  const retryId = failure && edited !== failure && text === failure.text ? failure.requestId : undefined;
  const composing = useRef(false);
  const endedAt = useRef(-Infinity);
  useEffect(() => {
    if (failure) setText((current) => current || failure.text);
  }, [failure]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!draft) return;
    setEdited(failure);
    setText(draft);
    // 先聚焦与自适应高度，再通知父组件清空 draft：同步消费会触发本 effect 的 cleanup 清掉定时器
    const timer = window.setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.style.height = "auto";
        el.style.height = Math.min(el.scrollHeight, 200) + "px";
      }
      onDraftConsumed?.();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [draft, draftKey, onDraftConsumed]);

  const handleSend = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed || isProcessing || locked) return;
    onSend(text, retryId);
    setText("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [text, isProcessing, locked, onSend, retryId]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      const elapsed = performance.now() - endedAt.current;
      if (!shouldSubmitEnter(e.nativeEvent, composing.current, elapsed)) {
        if (!composing.current && !e.nativeEvent.isComposing && elapsed < 50) e.preventDefault();
        return;
      }
      e.preventDefault();
      if (isProcessing || locked) return;
      handleSend();
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setEdited(failure);
    setText(e.target.value);
    const el = e.target;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  };

  const disabled = isProcessing || !!locked;

  return (
    <div className="px-4 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom,0px))]">
      {failure && <p role="alert" className="max-w-3xl mx-auto mb-2 text-sm text-red-700">{failure.reason}</p>}
      <div className="max-w-3xl mx-auto flex gap-2 items-end bg-white border border-gray-200 rounded-2xl shadow-sm p-2">
        <textarea
          ref={textareaRef}
          value={isProcessing ? "" : text}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; endedAt.current = performance.now(); }}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          placeholder={locked ? "会话已归档，恢复后可继续对话" : isProcessing ? (reconnecting ? "正在恢复连接…" : "思考中...") : "输入消息，如分析供应链风险"}
          disabled={disabled}
          aria-disabled={disabled}
          rows={1}
          className="flex-1 px-4 py-2 rounded-xl bg-gray-50 text-sm focus:bg-white focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-400 resize-none"
        />
        {isProcessing ? (
          <button
            onClick={onStop}
            className="px-5 py-2.5 bg-red-600 text-white text-sm rounded-xl hover:bg-red-700 transition-colors font-medium shrink-0"
          >
            停止
          </button>
        ) : (
          <button
            onClick={handleSend}
            disabled={!!locked || !text.trim()}
            aria-disabled={!!locked || !text.trim()}
            className="px-5 py-2.5 bg-blue-600 text-white text-sm rounded-xl hover:bg-blue-700 disabled:bg-gray-300 transition-colors font-medium shrink-0"
          >
            {retryId ? "重试" : "发送"}
          </button>
        )}
      </div>
    </div>
  );
}
