// 情报详情 — 事实、关联依据、影响判断与限制分区呈现；打开即标记已读
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IntelligenceApiError, intelligenceApi, errorMessage } from "../api";
import type { EvidenceResponse, FeedItem } from "../types";
import {
  buildResearchDraft, feedCompaniesLabel, feedHeadline, formatDateTime, impactPresentation, kindPresentation,
  relationCategoryLabel, relationCategoryTone, relationTypeLabel,
  eventTimeLabel, eventTypeLabel, participantRoleLabel, sameText, signalLevelPresentation, verificationPresentation,
} from "../format";
import { currentPath, notifyUnreadChanged } from "../hooks";
import { useWorkspace } from "../../workspace/context";
import { companyPath, itemPath, withFrom } from "../../workspace/back";
import { scrollWorkspaceToTop } from "../../workspace/scroll";
import { RelatedRecords } from "../components/FeedCard";
import { Badge, Button, ErrorState, Loading, SectionTitle } from "../components/ui";

/** 时间精度说明：上游按上下文推断时明确告知，避免用户把推断日期当精确时间 */
function timePrecisionNote(event: EvidenceResponse["event"]): string | null {
  if (!event.event_time || !event.time_resolution || event.time_resolution === "exact") return null;
  const grains: Record<string, string> = { day: "天", hour: "小时", minute: "分钟", month: "月", year: "年" };
  return `上游按上下文推断${event.time_grain ? `，精度到${grains[event.time_grain] ?? event.time_grain}` : ""}`;
}

function EventLink({ url, name }: { url: string | null; name: string | null }): ReactNode {
  if (url) {
    return (
      <a href={url} target="_blank" rel="noreferrer" className="text-blue-600 underline underline-offset-2 hover:text-blue-800 break-all">
        {name || "查看原文"}
      </a>
    );
  }
  return <span className="text-gray-500">{name || "上游未提供"}<span className="text-gray-400">（无原文链接）</span></span>;
}

export function ItemPage({ itemId, back }: { itemId: string; back?: { label: string; path: string } }): ReactNode {
  const { navigate, startResearch, researchBusy } = useWorkspace();
  const [evidence, setEvidence] = useState<EvidenceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; status?: number } | null>(null);
  const [saved, setSaved] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [readBusy, setReadBusy] = useState(false);
  const [undismissBusy, setUndismissBusy] = useState(false);
  const [readMarked, setReadMarked] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await intelligenceApi.evidence(itemId);
      setEvidence(result);
      setSaved(result.item.saved_at !== null);
      if (result.item.read_at === null && !readMarked) {
        try {
          const marked = await intelligenceApi.markRead(itemId);
          setReadMarked(true);
          setEvidence((prev) => prev ? {
            ...prev,
            item: { ...prev.item, read_at: marked.read_at ?? Date.now() },
          } : prev);
          notifyUnreadChanged();
        } catch { /* 已读标记失败不影响阅读 */ }
      }
    } catch (err) {
      setError({
        message: errorMessage(err, "证据加载失败"),
        status: err instanceof IntelligenceApiError ? err.status : undefined,
      });
    } finally {
      setLoading(false);
    }
  }, [itemId, readMarked]);

  useEffect(() => {
    setReadMarked(false);
    void load();
    scrollWorkspaceToTop();
  }, [itemId]); // 仅在切换情报时加载；readMarked 变化不重新拉取

  const toggleSave = useCallback(async () => {
    setSaveBusy(true);
    try {
      const next = !saved;
      await intelligenceApi.setSaved(itemId, next);
      setSaved(next);
    } catch (err) {
      setError({ message: errorMessage(err, "收藏操作失败") });
    } finally {
      setSaveBusy(false);
    }
  }, [itemId, saved]);

  const toggleRead = useCallback(async () => {
    if (!evidence) return;
    setReadBusy(true);
    try {
      if (evidence.item.read_at === null) {
        const res = await intelligenceApi.markRead(itemId);
        setEvidence((prev) => prev ? { ...prev, item: { ...prev.item, read_at: res.read_at ?? Date.now() } } : prev);
      } else {
        await intelligenceApi.markUnread(itemId);
        setEvidence((prev) => prev ? { ...prev, item: { ...prev.item, read_at: null } } : prev);
      }
      notifyUnreadChanged();
    } catch (err) {
      setError({ message: errorMessage(err, "更新已读状态失败") });
    } finally {
      setReadBusy(false);
    }
  }, [evidence, itemId]);

  const handleUndismiss = useCallback(async () => {
    setUndismissBusy(true);
    try {
      await intelligenceApi.undismissItem(itemId);
      setEvidence((prev) => prev ? {
        ...prev,
        item: { ...prev.item, dismissed_at: null, dismiss_reason: null },
      } : prev);
      notifyUnreadChanged();
    } catch (err) {
      setError({ message: errorMessage(err, "撤销忽略失败") });
    } finally {
      setUndismissBusy(false);
    }
  }, [itemId]);

  const research = useCallback(async () => {
    if (!evidence) return;
    const item: FeedItem = { ...evidence.item, event: evidence.event };
    await startResearch(buildResearchDraft(item), `调查：${evidence.target_name}`);
  }, [evidence, startResearch]);

  if (loading && !evidence) return <Loading label="正在核对证据…" />;
  if (error && !evidence) {
    const fallbackBack = back ?? { label: "情报", path: "/app" };
    return (
      <div className="max-w-3xl mx-auto px-4 py-6">
        <ErrorState message={error.status === 404 ? "这条情报不存在，或当前账号无权查看。" : error.message} onRetry={() => void load()} />
        <div className="text-center mt-6"><Button variant="secondary" onClick={() => navigate(fallbackBack.path)}>返回{fallbackBack.label}</Button></div>
      </div>
    );
  }
  if (!evidence) return null;

  const { item, event, target, relation, limitations } = evidence;
  const kind = kindPresentation(item.kind);
  const impact = impactPresentation(item.impact_status);
  const signalLevel = item.signal_level ?? "normal";
  const signal = signalLevelPresentation(signalLevel);
  const isDismissed = item.dismissed_at !== null && item.dismissed_at !== undefined;
  const path = item.paths?.[0];
  // 标题是被截断的摘要时用完整摘要，避免半句话与下文重复
  const headline = feedHeadline(item);
  const displayRelation = relation ?? (path ? {
    id: path.relation_id ?? "", from_id: path.from_entity_id, from_name: path.from_entity_name, to_id: path.to_entity_id,
    to_name: path.to_entity_name, type: path.relation_type, verification_status: path.verification_status as NonNullable<typeof relation>["verification_status"],
    valid_from: null, valid_to: null, reviewed_at: null, evidence_ku_ids: path.evidence_ku_ids, updated_at: item.created_at, last_sync_at: null,
  } : null);

  // 移动端底部留白：末尾的操作栏是 sticky，留白不够时最后一张卡片滚到底仍会被它盖住
  // 返回入口统一由工作台外壳标题栏提供（桌面与移动端都有，按来源路径回到收藏 / 情报 / 公司档案等）
  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 pt-4 pb-24 md:py-6 space-y-5">
      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <div className="flex flex-wrap items-center gap-1.5">
          {signalLevel === "high" && <Badge tone={signal.tone}>{signal.label}</Badge>}
          {signalLevel === "low" && <Badge tone={signal.tone}>{signal.label}</Badge>}
          <Badge tone={kind.tone}>{kind.label}</Badge>
          <Badge tone={impact.tone}>{impact.label}</Badge>
          {isDismissed && <Badge tone="gray">已忽略</Badge>}
          {item.is_unwatched && <Badge tone="gray">已取消关注</Badge>}
        </div>
        <h2 className="text-base sm:text-lg font-semibold text-gray-900 leading-snug mt-2">{headline}</h2>
        <p className="text-sm text-gray-500 mt-1.5">
          关注公司{" "}
          <button type="button" onClick={() => navigate(withFrom(companyPath(target.id), currentPath()))} className="font-medium text-gray-800 hover:text-blue-700">
            {feedCompaniesLabel(item)}
          </button>
        </p>
        <p className="text-xs text-gray-400 mt-2">
          {formatDateTime(item.created_at)} 进入情报 · KU {event.ku_id}
          {event.source_doc_id && <span> · 上游文档 {event.source_doc_id}</span>}
        </p>
        <RelatedRecords related={item.related} onOpen={(id) => navigate(withFrom(itemPath(id), currentPath()))} />
      </section>

      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle>发生了什么</SectionTitle>
        {event.summary && !sameText(event.summary, headline) && (
          <p className="text-sm text-gray-800 leading-relaxed">{event.summary}</p>
        )}
        {event.description && !sameText(event.description, event.summary) && !sameText(event.description, headline) && (
          <p className="text-sm text-gray-600 leading-relaxed whitespace-pre-wrap mt-2">{event.description}</p>
        )}
        {!event.summary && !event.description && (
          <p className="text-sm text-gray-500 leading-relaxed">（缺少摘要）</p>
        )}
        {event.evidence_texts.length > 0 && (
          <div className="mt-3">
            <p className="text-[11px] font-medium text-gray-500 mb-1.5">原文依据（上游抽取的来源句子）</p>
            <blockquote className="border-l-2 border-gray-300 pl-3 space-y-1.5">
              {event.evidence_texts.map((text, i) => (
                <p key={`${event.ku_id}-ev-${i}`} className="text-sm text-gray-700 leading-relaxed">{text}</p>
              ))}
            </blockquote>
          </div>
        )}
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 mt-4 text-sm">
          <div className="flex gap-2">
            <dt className="text-gray-400 shrink-0">事件时间</dt>
            <dd className="text-gray-800">
              {event.event_time ? eventTimeLabel(event) : "缺失（按首次观测时间排序）"}
              {timePrecisionNote(event) && <span className="block text-[11px] text-gray-400">{timePrecisionNote(event)}</span>}
            </dd>
          </div>
          {event.published_at && <div className="flex gap-2"><dt className="text-gray-400 shrink-0">发布时间</dt><dd className="text-gray-800">{formatDateTime(event.published_at)}</dd></div>}
          <div className="flex gap-2"><dt className="text-gray-400 shrink-0">事件类型</dt><dd className="text-gray-800">{eventTypeLabel(event.event_type)}</dd></div>
          <div className="flex gap-2"><dt className="text-gray-400 shrink-0">来源</dt><dd><EventLink url={event.source_url} name={event.source_name} /></dd></div>
        </dl>
        <div className="mt-3 text-xs">
          <span className="text-gray-400">参与方：</span>
          {event.participants.length === 0
            ? <span className="text-gray-400">上游未提供</span>
            : event.participants.map((p, i) => (
              <span key={`${p.mention}-${i}`} className="inline-flex items-center gap-1 mr-2 text-gray-700">
{p.mention}{participantRoleLabel(p.role) && <span className="text-gray-400">（{participantRoleLabel(p.role)}）</span>}
              </span>
            ))}
        </div>
      </section>

      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle>为什么与你有关</SectionTitle>
        {item.kind === "indirect" && item.alert_meta ? (
          <div className="rounded-lg bg-violet-50/70 border border-violet-100 p-3.5 space-y-2 text-sm leading-relaxed">
            <p className="text-gray-900">
              <span className="font-semibold text-violet-900">1. 谁出事了：</span>
              {item.alert_meta.who_happened}
            </p>
            <p className="text-gray-800">
              <span className="font-semibold text-violet-900">2. 关系与 KU 依据：</span>
              {item.alert_meta.relation_basis}
            </p>
            <p className="text-xs text-gray-600">
              <span className="font-semibold text-gray-700">3. 影响局限：</span>
              {item.alert_meta.impact_limitation}
            </p>
          </div>
        ) : (
          <p className="text-sm text-gray-700 leading-relaxed">{item.relevance_reason}</p>
        )}
        {displayRelation && (
          <div className="mt-3 rounded-lg bg-gray-50 border border-gray-100 p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium text-gray-800">{displayRelation.from_name}</span>
              <svg className="w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" /></svg>
              <span className="font-medium text-gray-800">{displayRelation.to_name}</span>
              {displayRelation.relation_category ? (
                <Badge tone={relationCategoryTone(displayRelation.relation_category)}>
                  {relationCategoryLabel(displayRelation.relation_category)}
                  {displayRelation.subtype ? `·${displayRelation.subtype}` : ""}
                </Badge>
              ) : (
                <Badge tone="blue">{relationTypeLabel(displayRelation.type)}</Badge>
              )}
              <Badge tone={verificationPresentation(displayRelation.verification_status).tone}>{verificationPresentation(displayRelation.verification_status).label}</Badge>
              {displayRelation.source === "neo4j_sync" && <Badge tone="gray">Neo4j 直连边</Badge>}
            </div>
            <p className="text-[11px] text-gray-400 mt-1.5">
              {typeof displayRelation.confidence === "number" ? `置信度 ${Math.round(displayRelation.confidence * 100)}%` : ""}
              {displayRelation.first_seen ? ` · 首次发现 ${displayRelation.first_seen.slice(0, 10)}` : (displayRelation.valid_from ? ` · 自 ${displayRelation.valid_from.slice(0, 10)}` : "")}
              {displayRelation.last_seen ? ` · 最近发现 ${displayRelation.last_seen.slice(0, 10)}` : (displayRelation.valid_to ? ` 至 ${displayRelation.valid_to.slice(0, 10)}` : "")}
              {displayRelation.evidence_ku_ids.length ? ` · 关系依据 ${displayRelation.evidence_ku_ids.join("、")}` : " · 关系缺少 KU 依据"}
            </p>
          </div>
        )}
        {item.kind === "indirect" && !item.alert_meta && (
          <p className="mt-3 text-xs text-violet-700 bg-violet-50 rounded-lg px-3 py-2">
            事件本身未提及「{evidence.target_name}」。这是沿已核验关系得到的线索，值得核查，但尚未证实实际影响。
          </p>
        )}
      </section>

      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle extra={<Badge tone={impact.tone}>{impact.label}</Badge>}>影响判断</SectionTitle>
        <p className="text-sm text-gray-600 leading-relaxed">
          {item.impact_status === "confirmed" && "该事件对关注公司的影响已有明确依据。"}
          {item.impact_status === "potential" && "存在可能的影响路径，目前只是线索，尚未证实实际影响。"}
          {item.impact_status === "unknown" && "系统尚未判断该事件的实际影响，请结合证据或发起调查核验。"}
        </p>
      </section>

      {limitations.length > 0 && (
        <section className="border border-amber-200 bg-amber-50 rounded-xl p-4">
          <h3 className="text-xs font-semibold text-amber-800 mb-1.5">证据限制</h3>
          <ul className="text-xs text-amber-700 space-y-1 list-disc pl-4">
            {limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </section>
      )}

      <div className="sticky bottom-16 md:static bg-white border border-gray-200 rounded-xl p-3 shadow-sm flex flex-wrap items-center gap-2">
        <Button variant="primary" loading={researchBusy} onClick={() => void research()} title="生成调查草稿，确认发送后才扣次数">深入调查</Button>
        <Button variant="secondary" loading={saveBusy} onClick={() => void toggleSave()}>{saved ? "已收藏" : "收藏"}</Button>
        <Button variant="ghost" loading={readBusy} onClick={() => void toggleRead()}>
          {item.read_at === null ? "标为已读" : "标为未读"}
        </Button>
        {isDismissed && (
          <Button variant="secondary" loading={undismissBusy} onClick={() => void handleUndismiss()}>
            撤销忽略
          </Button>
        )}
        <Button variant="ghost" onClick={() => navigate(withFrom(companyPath(target.id), currentPath()))}>公司档案</Button>
        <span className="text-[11px] text-gray-400 ml-auto">深入调查只预填草稿，确认发送才扣次数</span>
      </div>
    </div>
  );
}
