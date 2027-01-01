import type { ChatMessage, ChatContentBlock, ExplorationSummary } from "../types";
import { StreamingText } from "./StreamingText";
import { MarketCard } from "./MarketCard";
import { FindingCard } from "./FindingCard";
import { ThreadTimeline } from "./ThreadTimeline";
import { getInvestigationStatus } from "../research/model";

/** 打开工作台：toolUseId 存在表示结果已落盘（可走报告路由、可分享）；缺省为流式临时结果 */
export type OpenResearchHandler = (summary: ExplorationSummary, toolUseId?: string) => void;

interface Props {
  message: ChatMessage;
  onOpenResearch?: OpenResearchHandler;
}

export function MessageBubble({ message, onOpenResearch }: Props) {
  const isUser = message.role === "user";

  if (isUser) {
    // user 消息里如果只有 tool_result，渲染为探索结果而非聊天气泡
    if (Array.isArray(message.content) && message.content.every((b) => b.type === "tool_result")) {
      return (
        <div className="space-y-3 max-w-[90%]">
          {message.content.map((block, i) => (
            <ContentBlockView key={i} block={block} onOpenResearch={onOpenResearch} />
          ))}
        </div>
      );
    }

    return (
      <div className="flex justify-end">
        <div className="bg-blue-600 text-white px-4 py-2.5 rounded-2xl rounded-br-md max-w-[80%] text-sm leading-relaxed">
          {typeof message.content === "string" ? message.content : renderTextBlocks(message.content)}
        </div>
      </div>
    );
  }

  // 助手消息：可能包含 text + tool_use（tool_result 已拆分到 user 消息）
  if (typeof message.content === "string") {
    return (
      <div className="flex justify-start">
        <div className="bg-gray-100 px-4 py-2.5 rounded-2xl rounded-bl-md max-w-[85%] text-sm leading-relaxed text-gray-800">
          <StreamingText text={message.content} />
        </div>
      </div>
    );
  }

  // 混合内容块（历史会话里助手消息常把 text + tool_use + tool_result 放在同一条里，
  // 必须透传 onOpenResearch，否则结果卡片没有「打开调查工作台」入口）
  return (
    <div className="flex justify-start">
      <div className="max-w-[90%] space-y-3 has-[section[aria-label=证券行情]]:w-full">
        {message.content.map((block, i) => (
          <ContentBlockView key={i} block={block} onOpenResearch={onOpenResearch} />
        ))}
      </div>
    </div>
  );
}

function ContentBlockView({ block, onOpenResearch }: { block: ChatContentBlock; onOpenResearch?: OpenResearchHandler }) {
  switch (block.type) {
    case "text":
      return (
        <div className="bg-gray-100 px-4 py-2.5 rounded-2xl rounded-bl-md text-sm leading-relaxed text-gray-800">
          <StreamingText text={block.text} />
        </div>
      );

    case "tool_use":
      if (block.name !== "graph_explore") return null;
      return (
        <div className="ml-4 border-l-2 border-blue-200 pl-3 py-1">
          <span className="text-xs text-gray-500 font-medium">
            图谱探索
          </span>
          {block.input.goal != null && (
            <p className="text-xs text-gray-400 mt-0.5">
              目标：{String(block.input.goal)}
            </p>
          )}
        </div>
      );

    case "tool_result": {
      if (block.is_error) {
        return (
          <div className="bg-red-50 border border-red-200 px-4 py-2.5 rounded-2xl text-sm text-red-700">
            {block.content}
          </div>
        );
      }

      let summary: ExplorationSummary | null = null;
      try {
        const parsed: unknown = JSON.parse(block.content);
        if (parsed && typeof parsed === "object" && "kind" in parsed && parsed.kind === "market") {
          return <MarketCard result={parsed as import("../types").MarketResult} />;
        }
        // JSON.parse("null") / "1" 不抛错，但不是可用摘要
        summary = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as ExplorationSummary)
          : null;
      } catch {
        return null;
      }
      if (!summary) return null;

      // 两种持久化形状（旧混合消息 / 新拆分消息）都带 tool_use_id：结果已落盘，可定位分享
      return <ExplorationResultInline summary={summary} onOpenResearch={onOpenResearch ? (s) => onOpenResearch(s, block.tool_use_id) : undefined} />;
    }

    default:
      return null;
  }
}

function renderTextBlocks(blocks: ChatContentBlock[]): string {
  return blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}

// ─── 内联探索结果 ───

export function ExplorationResultInline({ summary, onOpenResearch }: { summary: ExplorationSummary; onOpenResearch?: (summary: ExplorationSummary) => void }) {
  const findings = Array.isArray(summary.findings) ? summary.findings : [];
  const threads = Array.isArray(summary.event_threads) ? summary.event_threads : [];
  const hasFindings = findings.length > 0;
  const hasThreads = threads.length > 0;
  const isMcpUnavailable = summary.stats?.completion_reason === "mcp_unavailable";
  const status = getInvestigationStatus(summary);
  const hasContent = hasFindings || hasThreads;

  return (
    <div className="bg-white border border-gray-200 rounded-2xl rounded-bl-md p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 min-w-0">
          <span className="font-medium text-gray-700">{status.title}</span>
          <span>深度 {summary.stats?.steps ?? 0} 步</span>
          <span>·</span>
          <span>{summary.stats?.entities_visited ?? 0} 实体</span>
          <span>·</span>
          <span>{summary.stats?.findings_count ?? findings.length} 发现</span>
        </div>
        {onOpenResearch && hasContent && (
          <button
            type="button"
            onClick={() => onOpenResearch(summary)}
            className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
          >
            打开调查工作台 <span aria-hidden="true">↗</span>
          </button>
        )}
      </div>

      {hasFindings && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-gray-500 uppercase tracking-wide">
            Findings ({findings.length})
          </h4>
          {findings.slice(0, 10).map((f) => (
            <FindingCard key={f.id} finding={f} />
          ))}
          {findings.length > 10 && (
            <p className="text-xs text-gray-400">
              ... 还有 {findings.length - 10} 条 finding
            </p>
          )}
        </div>
      )}

      {hasThreads && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-gray-500 uppercase tracking-wide">
            事件脉络 ({threads.length})
          </h4>
          {threads.map((t) => (
            <ThreadTimeline key={t.id} thread={t} />
          ))}
        </div>
      )}

      {summary.reliability_note && (
        <p className="text-xs text-amber-700">{summary.reliability_note}</p>
      )}

      {!hasContent && isMcpUnavailable && (
        <p className="text-sm text-amber-600">
          知识图谱服务暂不可用，未能执行探索。请稍后重试。
        </p>
      )}

      {!hasContent && !isMcpUnavailable && (
        <p className="text-sm text-gray-400">未发现相关线索</p>
      )}

      {onOpenResearch && hasContent && (
        <button
          type="button"
          onClick={() => onOpenResearch(summary)}
          className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs font-medium text-gray-700 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          查看关系路径、证据与调查局限 <span aria-hidden="true">→</span>
        </button>
      )}
    </div>
  );
}
