import { useState, useRef, useCallback, useEffect } from "react";

interface Props {
  onSend: (text: string) => void;
  isProcessing?: boolean;
  /** 处理中但实际是断线重连状态（非活跃任务） */
  reconnecting?: boolean;
  onStop?: () => void;
  /** 外部回填的追问草稿，只填入输入框，不自动发送 */
  draft?: string;
  /** 草稿序号：重复点击同一场景卡片 / 同一草稿时递增，确保输入框被重新填充 */
  draftKey?: number;
  onDraftConsumed?: () => void;
}

export function ChatInput({ onSend, isProcessing, reconnecting, onStop, draft, draftKey, onDraftConsumed }: Props) {
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!draft) return;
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
    if (!trimmed || isProcessing) return;
    onSend(trimmed);
    setText("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [text, isProcessing, onSend]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isProcessing) return;
      handleSend();
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    const el = e.target;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  };

  return (
    <div className="px-4 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom,0px))]">
      <div className="max-w-3xl mx-auto flex gap-2 items-end bg-white border border-gray-200 rounded-2xl shadow-sm p-2">
        <textarea
          ref={textareaRef}
          value={isProcessing ? "" : text}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          placeholder={isProcessing ? (reconnecting ? "正在恢复连接…" : "思考中...") : "输入消息，如：分析宁德时代供应链风险"}
          disabled={isProcessing}
          rows={1}
          className="flex-1 px-4 py-2 rounded-xl bg-gray-50 text-sm focus:bg-white focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:text-gray-400 resize-none"
        />
        {isProcessing ? (
          // 重连期间：灰色弱化的"取消重连"，区别于活跃任务的红色"停止"
          // 用户仍可放弃重连，但视觉上明确这不是"取消正在跑的探索"
          reconnecting ? (
            <button
              onClick={onStop}
              className="px-4 py-2.5 bg-gray-200 text-gray-600 text-sm rounded-xl hover:bg-gray-300 transition-colors font-medium shrink-0"
            >
              取消重连
            </button>
          ) : (
            <button
              onClick={onStop}
              className="px-5 py-2.5 bg-red-600 text-white text-sm rounded-xl hover:bg-red-700 transition-colors font-medium shrink-0"
            >
              停止
            </button>
          )
        ) : (
          <button
            onClick={handleSend}
            disabled={!text.trim()}
            className="px-5 py-2.5 bg-blue-600 text-white text-sm rounded-xl hover:bg-blue-700 disabled:bg-gray-300 transition-colors font-medium shrink-0"
          >
            发送
          </button>
        )}
      </div>
    </div>
  );
}
