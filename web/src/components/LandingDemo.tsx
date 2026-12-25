// 落地页的真实案例区块（单独分块）
//
// 复用聊天区的 MessageBubble（Markdown 渲染），它连带的依赖约 200 kB；
// 从 Landing 拆出后，落地页首屏只带 Hero、能力卡片、插件说明与 CTA，本区块在首屏渲染后按需加载。
// 有管理员配置的真实会话就展示，否则降级为静态示例问题。
import type { Session, ExplorationSummary } from "../types";
import { MessageBubble } from "./MessageBubble";

export function DemoSection({
  demo,
  loading,
  expanded,
  onToggle,
  onOpenResearch,
}: {
  demo: Session | null;
  loading: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpenResearch: (summary: ExplorationSummary) => void;
}) {
  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-400">
        正在加载案例…
      </div>
    );
  }

  // 管理员未配置 demo_session_id → 降级为静态示例问题
  if (!demo) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm">
        <h2 className="text-base font-semibold text-gray-800 mb-1">可以这样提问</h2>
        <p className="text-xs text-gray-500 mb-4">这些都是 Agent 擅长的多跳关系问题</p>
        <ul className="space-y-2">
          {SAMPLE_QUESTIONS.map((q) => (
            <li
              key={q}
              className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2 border border-gray-100"
            >
              “{q}”
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const messages = demo.messages ?? [];
  const findingsCount = demo.explorations.reduce(
    (sum, e) => sum + (e.output?.findings.length ?? 0),
    0
  );
  const goal = demo.explorations[0]?.goal ?? demo.title;

  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
      {/* 案例头部 */}
      <div className="p-5 border-b border-gray-100">
        <div className="flex items-center gap-2 text-xs text-blue-600 mb-1.5">
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <span>真实案例</span>
        </div>
        <h2 className="text-base font-semibold text-gray-800 line-clamp-2">{demo.title || goal}</h2>
        <div className="mt-2 flex flex-wrap gap-3 text-xs text-gray-400">
          <span>问题：{goal}</span>
          {findingsCount > 0 && <span>· 发现 {findingsCount} 条线索</span>}
          <span>· {messages.length} 条对话</span>
        </div>
      </div>

      {/* 展开/折叠控制 */}
      <div className="px-5 py-3">
        <button
          onClick={onToggle}
          className="text-sm text-blue-600 hover:text-blue-700 font-medium flex items-center gap-1"
        >
          {expanded ? "收起推理过程" : "展开推理过程"}
          <svg
            className={`w-4 h-4 transition-transform ${expanded ? "rotate-180" : ""}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
      </div>

      {/* 推理对话流（只读，复用 MessageBubble） */}
      {expanded && (
        <div className="px-5 pb-5 max-h-[60vh] overflow-y-auto border-t border-gray-100">
          {messages.length > 0 ? (
            <div className="pt-4 space-y-4">
              {messages.map((msg, i) => (
                <MessageBubble key={i} message={msg} onOpenResearch={onOpenResearch} />
              ))}
            </div>
          ) : (
            <div className="py-6 text-center text-sm text-gray-400">
              该案例暂无可展示的对话内容
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const SAMPLE_QUESTIONS = [
  "分析宁德时代的欧洲布局和台积电的关系",
  "芯片管制对英伟达供应链的影响",
  "某某公司的上下游集中度风险",
];
