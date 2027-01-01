// 调查完成提醒 — 挂在常驻外壳：切到关注 / 另一会话 / 后台回来时仍能看到，点击回到该会话
import { useEffect, useRef, useState } from "react";
import { TURN_COMPLETE_EVENT, type TurnCompleteDetail } from "../turn-progress";

const OUTCOME_TEXT: Record<TurnCompleteDetail["outcome"], string> = {
  completed: "调查完成",
  partial: "调查部分完成",
  failed: "调查失败",
  cancelled: "调查已停止",
  none: "",
};

type ToastItem = TurnCompleteDetail & { key: string };

export function TurnCompletionToast({ onOpen }: { onOpen: (sessionId: string) => void }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const openRef = useRef(onOpen);
  useEffect(() => { openRef.current = onOpen; }, [onOpen]);

  useEffect(() => {
    const timers: number[] = [];
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<TurnCompleteDetail>).detail;
      if (!detail || !OUTCOME_TEXT[detail.outcome]) return;
      setItems((prev) => [...prev.slice(-2), { ...detail, key: `${detail.sessionId}:${detail.turnId ?? Date.now()}` }]);
      timers.push(window.setTimeout(() => setItems((prev) => prev.filter((item) => item.sessionId !== detail.sessionId || item.turnId !== detail.turnId)), 12_000));
      // 页面在后台且用户已授权系统通知时补一条系统通知；不主动申请权限
      if (typeof document !== "undefined" && document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
        try {
          const notification = new Notification(`${OUTCOME_TEXT[detail.outcome]} · FinTrace`, { body: detail.title, tag: `fin-trace:${detail.sessionId}` });
          notification.onclick = () => { window.focus(); openRef.current(detail.sessionId); };
        } catch { /* 系统通知失败不影响应用内提醒 */ }
      }
    };
    window.addEventListener(TURN_COMPLETE_EVENT, handler);
    return () => {
      window.removeEventListener(TURN_COMPLETE_EVENT, handler);
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, []);

  if (items.length === 0) return null;
  return (
    <div className="turn-toast-stack" aria-live="polite" aria-label="调查完成提醒">
      {items.map((item) => (
        <div className="turn-toast" key={item.key} role="status">
          <span className="turn-toast-icon" aria-hidden="true">{item.outcome === "completed" ? "✓" : "!"}</span>
          <div className="turn-toast-body">
            <strong>{OUTCOME_TEXT[item.outcome]}</strong>
            <span className="turn-toast-title">{item.title}</span>
          </div>
          <button type="button" className="turn-toast-open" onClick={() => { openRef.current(item.sessionId); setItems((prev) => prev.filter((i) => i !== item)); }}>
            查看
          </button>
          <button type="button" className="turn-toast-close" onClick={() => setItems((prev) => prev.filter((i) => i !== item))} aria-label="关闭提醒">关闭</button>
        </div>
      ))}
    </div>
  );
}
