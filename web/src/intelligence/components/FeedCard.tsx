// 情报卡片 — 顺序：标题 → 关注公司 → 关联依据 → 时间与线索来源 → 同一事件的其余记录 → 操作
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Badge, Button } from "./ui";
import { FeedbackActions } from "./FeedbackActions";
import { SourceLink } from "./SourceLink";
import {
    eventTypeLabel, feedCompaniesLabel, feedHeadline, formatEventRelative, impactPresentation, kindPresentation,
    relationTypeLabel, relatedSummary, sameText, signalLevelPresentation, verificationPresentation,
} from "../format";
import type { FeedItem, FeedRelatedItem, FeedbackPublicState } from "../types";

/**
 * 同一事件的其余记录：默认折叠成一行说明，展开后每条可单独查看证据。
 * 情报流卡片与证据详情页共用，保证两处的归并结果一致
 */
export function RelatedRecords({ related, onOpen }: { related: FeedRelatedItem[] | undefined; onOpen: (id: string) => void }): ReactNode {
    const [open, setOpen] = useState(false);
    if (!related || related.length === 0) return null;
    return (
        <div className="mt-2">
            <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
                className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-blue-700 transition-colors"
            >
                <svg className={`w-3 h-3 transition-transform ${open ? "rotate-90" : ""}`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
                {relatedSummary({ related })}
            </button>
            {open && (
                <ul className="mt-2 space-y-2 border-l border-gray-200 pl-3">
                    {related.map((record) => (
                        <li key={record.id}>
                            <button type="button" onClick={() => onOpen(record.id)} className="text-left text-xs text-gray-700 hover:text-blue-700 leading-relaxed">
                                {record.title}
                            </button>
                            <p className="text-[11px] text-gray-400 mt-0.5">
                                {record.target_entity_name} · KU {record.ku_id}
                                {record.source_name ? ` · ${record.source_name}` : ""}
                            </p>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

export function FeedCard({
  item,
  onOpen,
  onResearch,
  onToggleSave,
  onToggleRead,
  onDismiss,
  researchBusy,
  saveBusy,
  readBusy,
  dismissBusy,
  compact,
}: {
  item: FeedItem;
  onOpen: (id: string) => void;
  onResearch: (item: FeedItem) => void;
  onToggleSave: (item: FeedItem) => void;
  onToggleRead?: (item: FeedItem) => void;
  onDismiss?: (item: FeedItem) => void;
  researchBusy?: boolean;
  saveBusy?: boolean;
  readBusy?: boolean;
  dismissBusy?: boolean;
  compact?: boolean;
}): ReactNode {
  const kind = kindPresentation(item.kind);
  const impact = impactPresentation(item.impact_status);
  const signalLevel = item.signal_level ?? "normal";
  const signal = signalLevelPresentation(signalLevel);
  const unread = item.read_at === null;
  const path = item.paths?.[0];
  // 上游没有独立标题，长摘要的标题会被截断：此时直接显示完整摘要，不再重复一遍
  const headline = feedHeadline(item);
  // 反馈状态以服务端回显为准；提交后本地同步，避免整页刷新
  const [feedback, setFeedback] = useState<FeedbackPublicState[] | undefined>(item.feedback);
  useEffect(() => { setFeedback(item.feedback); }, [item.feedback]);

  const cardSurface = item.kind === "indirect"
    ? signalLevel === "high"
      ? "bg-gradient-to-r from-amber-50/50 to-white border-gray-200 border-l-[3px] border-l-amber-500"
      : "bg-gradient-to-r from-violet-50/40 to-white border-gray-200 border-l-[3px] border-l-violet-500"
    : signalLevel === "high"
      ? "bg-gradient-to-r from-red-50/40 to-white border-gray-200 border-l-[3px] border-l-red-500"
      : signalLevel === "low"
        ? "bg-gray-50/70 border-gray-200/80"
        : `bg-white border-gray-200 ${unread ? "border-l-2 border-l-blue-500" : ""}`;

  return (
    <article className={`border rounded-xl shadow-sm ${compact ? "p-3.5" : "p-4 sm:p-5"} ${cardSurface}`}>
      {/* 收藏入口只保留底部操作栏一处，避免卡片上出现两个收藏按钮 */}
      <div className="flex flex-wrap items-center gap-1.5">
        {signalLevel === "high" && <Badge tone={signal.tone}>{signal.label}</Badge>}
        {signalLevel === "low" && <Badge tone={signal.tone}>{signal.label}</Badge>}
        <Badge tone={kind.tone}>{kind.label}</Badge>
        {item.event.event_type && item.event.event_type !== "unknown" && (
          <Badge tone="gray">{eventTypeLabel(item.event.event_type)}</Badge>
        )}
        <Badge tone={impact.tone}>{impact.label}</Badge>
        {item.is_unwatched && <Badge tone="gray">已取消关注</Badge>}
        {unread && <span className="text-[11px] text-blue-600">未读</span>}
      </div>

      <button type="button" onClick={() => onOpen(item.id)} className="block text-left mt-2 w-full group">
        {/* 短标题加粗便于扫读；上游长摘要按正文字重排，避免一整段加粗压过卡片其余信息 */}
        <h3
          className={`group-hover:text-blue-700 transition-colors ${headline.length > 60
            ? `text-sm sm:text-[15px] font-medium leading-relaxed ${signalLevel === "low" ? "text-gray-700" : "text-gray-900"}`
            : `text-sm sm:text-base font-semibold leading-snug ${signalLevel === "low" ? "text-gray-700" : "text-gray-900"}`}`}
        >
          {headline}
        </h3>
      </button>
      <p className="text-xs text-gray-500 mt-1.5">
        关注公司 <button type="button" onClick={() => onOpen(item.id)} className="font-medium text-gray-700 hover:text-blue-700">{feedCompaniesLabel(item)}</button>
      </p>
      {item.kind === "indirect" && item.alert_meta ? (
        <div className="mt-2.5 rounded-lg bg-violet-50/60 border border-violet-100 px-3 py-2.5 space-y-1.5 text-xs leading-relaxed">
          <p className="text-gray-800">
            <span className="font-semibold text-violet-900">谁出事了：</span>
            {item.alert_meta.who_happened}
          </p>
          <p className="text-gray-700">
            <span className="font-semibold text-violet-900">关联依据：</span>
            {item.alert_meta.relation_basis}
          </p>
          <p className="text-gray-500">
            <span className="font-semibold text-gray-600">影响局限：</span>
            {item.alert_meta.impact_limitation}
          </p>
        </div>
      ) : (
        <>
          {!compact && !sameText(item.summary, headline) && <p className="text-sm text-gray-700 mt-2 leading-relaxed">{item.summary}</p>}
          <p className="text-xs text-gray-500 mt-2 leading-relaxed">
            <span className="text-gray-400">关联依据：</span>
            {item.relevance_reason}
          </p>
        </>
      )}
      {path && (
        <p className="text-xs text-gray-400 mt-1">
          路径 {path.from_entity_name} → [{relationTypeLabel(path.relation_type)} · {verificationPresentation(path.verification_status).label}] → {path.to_entity_name}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2.5 text-[11px] text-gray-400">
        <span>{formatEventRelative(item.event, item.created_at)}</span>
        <span>KU {item.event.ku_id}</span>
        {/* 原文链接经渲染端协议白名单：只有 http/https 绝对地址生成 href，否则仍显示来源文字 */}
        <span>
          {item.event.source_name ? <SourceLink url={item.event.source_url} name={item.event.source_name} /> : <SourceLink url={item.event.source_url} />}
        </span>
      </div>
      <RelatedRecords related={item.related} onOpen={onOpen} />

      <div className="flex flex-wrap items-center gap-2 mt-3 pt-3 border-t border-gray-100">
        <Button size="sm" onClick={() => onOpen(item.id)}>查看证据</Button>
        <Button size="sm" variant="secondary" onClick={() => onResearch(item)} loading={researchBusy} title="生成调查草稿，确认发送后才扣次数">
          深入调查
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onToggleSave(item)} disabled={saveBusy}>
          {item.saved_at ? "已收藏" : "收藏"}
        </Button>
        <FeedbackActions itemId={item.id} feedback={feedback} onStateChange={setFeedback} compact />
        {(onToggleRead || onDismiss) && (
          <div className="sm:ml-auto flex items-center gap-1">
            {onToggleRead && (
              <Button size="sm" variant="ghost" onClick={() => onToggleRead(item)} disabled={readBusy}>
                {unread ? "标为已读" : "标为未读"}
              </Button>
            )}
            {onDismiss && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onDismiss(item)}
                disabled={dismissBusy}
                className="text-gray-500 hover:text-red-600"
              >
                忽略
              </Button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export function SaveStateNotice({ saved, onUndo }: { saved: boolean; onUndo?: () => void }): ReactNode {
  if (!saved) return null;
  return (
    <span className="text-xs text-gray-400">
      已收藏{onUndo && <button type="button" onClick={onUndo} className="ml-1 underline underline-offset-2 hover:text-gray-600">撤销</button>}
    </span>
  );
}
