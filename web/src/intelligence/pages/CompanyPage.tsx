// 公司档案 — 身份、同步范围、近期事件、已核验关联；事件可直接生成调查草稿
import { MarketPanel } from "../components/MarketPanel";
import { useCallback, useEffect, useState, useRef } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { Anchor, EntityDetail, EntityEventItem, FeedTopic, RelationRecord } from "../types";
import {
  buildCompanyDraft, buildEventDraft, coverageRange, entityTypeLabel, FEED_TOPICS, formatDate,
  formatRelative, limitsWithoutStatusLine, relationCategoryLabel, relationCategoryTone,
  relationDirectionLabel, relationTypeLabel, resolutionPresentation,
  signalLevelPresentation, syncStatusLine, companyEventTime, eventTypeLabel, participantLabel, syncBadgePresentation,
} from "../format";
import { useInterval } from "../hooks";
import { useWorkspace } from "../../workspace/context";
import { Badge, Button, Card, EmptyState, ErrorState, Loading, SectionTitle, Toggle } from "../components/ui";

const SYNC_NOTICE = "正在同步，完成后自动更新状态";
const WATCH_NOTICE = "已关注，正在建立档案";

type CompanyProps = { entityId: string; back?: { label: string; path: string } };

export function CompanyPage(props: CompanyProps): ReactNode {
  // 路由在两家公司间切换时隔离旧请求、行情校准和已选 KU。
  return <CompanyProfile key={props.entityId} {...props} />;
}

function CompanyProfile({ entityId, back }: CompanyProps): ReactNode {
  const { navigate, startResearch, researchBusy } = useWorkspace();
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [events, setEvents] = useState<EntityEventItem[]>([]);
  const [eventsTotal, setEventsTotal] = useState(0);
  const [eventsCursor, setEventsCursor] = useState<string | null>(null);
  const [availableEventTypes, setAvailableEventTypes] = useState<string[]>([]);
  const [eventTopic, setEventTopic] = useState<FeedTopic | null>(null);
  const [eventTypeFilter, setEventTypeFilter] = useState<string>("");
  const [eventsLoading, setEventsLoading] = useState(false);
  const [loadingMoreEvents, setLoadingMoreEvents] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [relations, setRelations] = useState<RelationRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"watch" | "sync" | null>(null);
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const [day, setDay] = useState<string | null>(null);
  const selected = anchors.filter(a => a.date === day);
  const [revision, setRevision] = useState(0);
  const [eventsReloadKey, setEventsReloadKey] = useState(0);
  const sequence = useRef(0);
  const eventsSeq = useRef(0);
  const [expanded, setExpanded] = useState<string | null>(null);

  const activeKu = expanded && selected.length && !selected.some(a => a.event.ku_id === expanded)
    ? selected[0].event.ku_id : expanded;

  const loadEvents = useCallback(async (opts: {
    topic: FeedTopic | null;
    eventType: string;
    cursor: string | null;
    append: boolean;
  }) => {
    const seq = ++eventsSeq.current;
    if (opts.append) setLoadingMoreEvents(true);
    else setEventsLoading(true);
    setEventsError(null);
    try {
      const res = await intelligenceApi.entityEvents(entityId, {
        limit: 20,
        cursor: opts.cursor,
        topic: opts.topic,
        event_type: opts.eventType || null,
      });
      if (seq !== eventsSeq.current) return;
      setEvents((prev) => opts.append ? [...prev, ...res.items] : res.items);
      setEventsCursor(res.next_cursor ?? null);
      setEventsTotal(res.total_count ?? res.items.length);
      if (res.available_event_types) setAvailableEventTypes(res.available_event_types);
    } catch (err) {
      if (seq === eventsSeq.current) setEventsError(errorMessage(err, "事件加载失败"));
    } finally {
      if (seq === eventsSeq.current) {
        setEventsLoading(false);
        setLoadingMoreEvents(false);
      }
    }
  }, [entityId]);

  const load = useCallback(async () => {
    const request = ++sequence.current;
    setError(null);
    try {
      const [d, rel] = await Promise.all([
        intelligenceApi.entity(entityId),
        intelligenceApi.entityRelations(entityId),
      ]);
      if (request !== sequence.current) return;
      setRevision(v => v + 1);
      if (request > 1) setEventsReloadKey(v => v + 1);
      setDetail(d);
      setRelations(rel.items);
    } catch (err) {
      if (request === sequence.current) setError(errorMessage(err, "公司档案加载失败"));
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  }, [entityId]);

  useEffect(() => {
    setLoading(true);
    setDetail(null);
    setEvents([]);
    setEventsTotal(0);
    setEventsCursor(null);
    setAvailableEventTypes([]);
    setEventTopic(null);
    setEventTypeFilter("");
    setRelations([]);
    setExpanded(null);
    void load();
  }, [load]);

  useEffect(() => {
    void loadEvents({ topic: eventTopic, eventType: eventTypeFilter, cursor: null, append: false });
  }, [loadEvents, eventTopic, eventTypeFilter, eventsReloadKey]);

  const loadMoreEvents = useCallback(() => {
    if (!eventsCursor || loadingMoreEvents) return;
    void loadEvents({ topic: eventTopic, eventType: eventTypeFilter, cursor: eventsCursor, append: true });
  }, [eventsCursor, loadingMoreEvents, loadEvents, eventTopic, eventTypeFilter]);

  const initializing = !detail?.sync_status || detail.sync_status.status === "initializing";
  const syncing = !!detail?.sync_status?.syncing;
  // 建档中每 8 秒、同步中每 5 秒查一次状态；结束后整页刷新，带出新事件与覆盖区间
  useInterval(async () => {
    if (!initializing && !syncing) return;
    try {
      const request = sequence.current;
      const status = await intelligenceApi.entityStatus(entityId);
      if (request !== sequence.current) return;
      setDetail((prev) => prev ? { ...prev, sync_status: status.status } : prev);
      const settled = !!status.status && status.status.status !== "initializing" && !status.status.syncing;
      if (settled) {
        // 进行中的提示随状态一起收尾，避免「正在同步」与「已更新」并存
        setNotice((prev) => (prev === SYNC_NOTICE || prev === WATCH_NOTICE ? null : prev));
        void load();
      }
    } catch { /* 静默 */ }
  }, syncing ? 5_000 : initializing ? 8_000 : null);

  const toggleWatch = useCallback(async () => {
    if (!detail) return;
    setBusy("watch");
    setNotice(null);
    try {
      if (detail.watching) {
        if (!window.confirm(`取消关注「${detail.display_name?.trim() || detail.entity.canonical_name}」？`)) return;
        await intelligenceApi.unwatch(entityId);
        setNotice("已取消关注");
      } else {
        await intelligenceApi.watch(entityId);
        setNotice(WATCH_NOTICE);
      }
      await load();
    } catch (err) {
      setNotice(errorMessage(err, "操作失败"));
    } finally {
      setBusy(null);
    }
  }, [detail, entityId, load]);

  const syncNow = useCallback(async () => {
    setBusy("sync");
    try {
      await intelligenceApi.requestSync(entityId);
      setNotice(SYNC_NOTICE);
      // 服务端在返回前已领取任务，刷新后徽标即为「同步中」；轮询跟进到完成后整页更新
      await load();
    } catch (err) {
      setNotice(errorMessage(err, "同步请求失败"));
    } finally {
      setBusy(null);
    }
  }, [entityId, load]);

  const toggleRelationWatch = useCallback(async (relation: RelationRecord, enabled: boolean) => {
    const previous = relation.watch_enabled ?? true;
    setRelations((prev) => prev.map((r) => (r.id === relation.id ? { ...r, watch_enabled: enabled } : r)));
    try {
      await intelligenceApi.toggleEntityRelationWatch(entityId, relation.id, enabled);
    } catch (err) {
      setRelations((prev) => prev.map((r) => (r.id === relation.id ? { ...r, watch_enabled: previous } : r)));
      setNotice(errorMessage(err, "关系监控开关更新失败"));
    }
  }, [entityId]);

  if (loading && !detail) return <Loading label="正在加载公司档案…" />;
  if (error && !detail) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-6">
        <ErrorState message={error} onRetry={() => void load()} />
        <div className="text-center mt-6"><Button variant="secondary" onClick={() => navigate(back?.path ?? "/app/watchlist")}>返回{back?.label ?? "关注列表"}</Button></div>
      </div>
    );
  }
  if (!detail) return null;

  const entity = detail.entity;
  // 关注时搜索命中的名称优先（合并节点的档案名可能很长或不是用户熟悉的叫法），档案名仍显示在名称下方
  const companyLabel = detail.display_name?.trim() || entity.canonical_name;
  const status = detail.sync_status;
  const presentation = syncBadgePresentation(status);
  const resolution = resolutionPresentation(entity.resolution_status);
  const verifiedRelations = relations.filter((r) => r.verification_status === "explicit");
  const unverifiedRelations = relations.filter((r) => r.verification_status !== "explicit");
  // 关系卡片里，本公司用用户看到的名称，其他公司用档案名
  const relationName = (relation: RelationRecord, side: "from" | "to") =>
    (side === "from" ? relation.from_id : relation.to_id) === entity.id ? companyLabel : side === "from" ? relation.from_name : relation.to_name;
  const statusLine = syncStatusLine(status, { lastSuccess: false });
  const limits = limitsWithoutStatusLine(status, { lastSuccess: false });

  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-5">
      {/* 身份 */}
      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="break-all text-lg font-semibold text-gray-900">{companyLabel}</h2>
              <Badge tone={resolution.tone}>{resolution.label}</Badge>
              <span className="text-xs text-gray-400">{entityTypeLabel(entity.entity_type)}</span>
            </div>
            {companyLabel !== entity.canonical_name && (
              <p className="text-xs text-gray-500 mt-0.5 w-full break-all">档案名：{entity.canonical_name}</p>
            )}
            {detail.aliases.length > 0 && (
              <p className="text-xs text-gray-400 mt-1">别名：{detail.aliases.join("、")}</p>
            )}
            {entity.kg_entity_id && <p className="text-[11px] text-gray-300 mt-1 font-mono">图谱 ID {entity.kg_entity_id}</p>}
          </div>
          <div className="flex items-center gap-2">
            <Button variant={detail.watching ? "secondary" : "primary"} loading={busy === "watch"} onClick={toggleWatch}>
              {detail.watching ? "取消关注" : "关注此公司"}
            </Button>
            {detail.watching && (
              <Button variant="secondary" loading={busy === "sync"} disabled={!!status?.syncing} onClick={syncNow}>
                {status?.syncing ? "同步中…" : "立即同步"}
              </Button>
            )}
          </div>
        </div>
        {notice && <p className="text-xs text-gray-500 mt-3">{notice}</p>}
      </section>

      <MarketPanel id={entityId} watching={detail.watching} revision={revision} coverage={coverageRange(status)} onAnchors={setAnchors} onPick={(date) => {
        setDay(date);
        setExpanded(anchors.find(a => a.date === date)?.event.ku_id ?? null);
        if (!date) return;
        requestAnimationFrame(() => document.getElementById("company-events")?.scrollIntoView({ block: "start" }));
      }} />

      {/* 数据范围 */}
      <section className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
        <SectionTitle extra={<Badge tone={presentation.tone}>{presentation.label}</Badge>}>数据范围</SectionTitle>
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-sm">
          <div><dt className="text-xs text-gray-400">最近成功</dt><dd className="text-gray-800">{status?.last_success_at ? formatRelative(status.last_success_at) : "尚未完成首次同步"}</dd></div>
          <div><dt className="text-xs text-gray-400">覆盖区间</dt><dd className="text-gray-800 text-balance">{coverageRange(status) || "—"}</dd></div>
          <div><dt className="text-xs text-gray-400">已缓存事件</dt><dd className="text-gray-800">{detail.event_count} 条</dd></div>
        </dl>
        {statusLine && <p className="text-xs text-gray-500 mt-3 leading-relaxed">{statusLine}</p>}
        {limits.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2">{limits.map((l) => <Badge key={l} tone="amber">{l}</Badge>)}</div>
        )}
        {presentation.hint && <p className="text-xs text-gray-400 mt-2">{presentation.hint}</p>}
        <div className="mt-4 pt-3 border-t border-gray-100">
          <Button variant="secondary" size="sm" loading={researchBusy} onClick={() => void startResearch(buildCompanyDraft(companyLabel, verifiedRelations.length ? `已知已核验关系：${verifiedRelations.slice(0, 5).map((r) => `${relationName(r, "from")} → ${relationTypeLabel(r.type)} → ${relationName(r, "to")}`).join("；")}` : undefined), `调查：${companyLabel}`)}>
            用此公司发起调查
          </Button>
        </div>
      </section>

      {/* 关联：已核验的关系用箭头表示方向；未核验的只说明出现在同一事件，不给方向，也不用于间接提醒 */}
      <section>
        <SectionTitle extra={verifiedRelations.length > 0 ? <span className="text-xs text-gray-400">仅展示有明确依据的关系</span> : undefined}>已核验关联 <span className="text-gray-400 font-normal">({verifiedRelations.length})</span></SectionTitle>
        {verifiedRelations.length === 0 ? (
          <Card className="p-4 text-xs text-gray-400 leading-relaxed">暂无可核验的关联关系。同场参会、共同出现不会生成关系；需要明确角色或合作语义才会记录。</Card>
        ) : (
          <div className="space-y-2">
            {verifiedRelations.map((relation) => {
              const expired = relation.valid_to !== null && relation.valid_to < new Date().toISOString().slice(0, 10);
              const watchEnabled = relation.watch_enabled ?? true;
              const evidenceCount = Math.max(relation.evidence_count ?? 0, relation.evidence_ku_ids.length);
              return (
                <Card key={relation.id} className="p-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-sm">
                        <span className="text-gray-800 font-medium">{relationName(relation, "from")}</span>
                        <svg className="w-4 h-4 text-gray-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" /></svg>
                        <span className="text-gray-800 font-medium">{relationName(relation, "to")}</span>
                        {relation.relation_category && (
                          <Badge tone={relationCategoryTone(relation.relation_category)}>
                            {relationCategoryLabel(relation.relation_category)}
                            {relation.subtype ? `·${relation.subtype}` : ""}
                          </Badge>
                        )}
                        {!relation.relation_category && <Badge tone="blue">{relationTypeLabel(relation.type)}</Badge>}
                        <Badge tone="green">已核验</Badge>
                        {expired && <Badge tone="gray">已于 {formatDate(relation.valid_to)} 到期</Badge>}
                      </div>
                      <p className="text-[11px] text-gray-400 mt-1.5">
                        {relationDirectionLabel(relation, entity.id)}
                        {typeof relation.confidence === "number" ? ` · 置信度 ${Math.round(relation.confidence * 100)}%` : ""}
                        {relation.valid_from ? ` · 自 ${formatDate(relation.valid_from)}` : ""}
                        {evidenceCount > 0 ? ` · 依据 ${evidenceCount} 条 KU` : " · 缺少 KU 依据"}
                      </p>
                    </div>
                    {detail.watching && (
                      <label className="shrink-0 flex items-center gap-2 min-h-[44px] pl-1 text-xs text-gray-600 cursor-pointer">
                        <span className="hidden sm:inline text-[11px] text-gray-400">{watchEnabled ? "监控中" : "已暂停"}</span>
                        <Toggle
                          checked={watchEnabled}
                          onChange={(v) => void toggleRelationWatch(relation, v)}
                          label={`监控与 ${relationName(relation, relation.from_id === entity.id ? "to" : "from")} 的关联预警`}
                        />
                      </label>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
        {unverifiedRelations.length > 0 && (
          <div className="mt-3">
            <p className="text-xs text-gray-400 mb-2">另有 {unverifiedRelations.length} 条关系与这家公司出现在同一事件里，角色或方向未经核验，不用于间接提醒</p>
            <div className="space-y-2">
              {unverifiedRelations.map((relation) => (
                <Card key={relation.id} className="p-3.5">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-gray-700 font-medium">{relationName(relation, "from")}</span>
                    <span className="text-gray-300">·</span>
                    <span className="text-gray-700 font-medium">{relationName(relation, "to")}</span>
                    <Badge tone="blue">{relationTypeLabel(relation.type)}</Badge>
                    <Badge tone="gray">未核验</Badge>
                  </div>
                  <p className="text-[11px] text-gray-400 mt-1.5">
                    {relation.valid_from ? `自 ${formatDate(relation.valid_from)}` : "时间未知"}
                    {relation.evidence_ku_ids.length ? ` · 依据 ${relation.evidence_ku_ids.length} 条 KU` : " · 缺少 KU 依据"}
                  </p>
                </Card>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* 事件 */}
      <section id="company-events" className="scroll-mt-20 [overflow-wrap:anywhere]">
        {selected.length > 0 ? (
          <SectionTitle extra={<Button size="sm" onClick={() => { setDay(null); setExpanded(null); }}>返回近期事件</Button>}>
            当日事件 ({selected.length})
          </SectionTitle>
        ) : (
          <SectionTitle
            extra={
              <span className="text-xs text-gray-400">
                {events.length < eventsTotal ? `已展示 ${events.length} / ${eventsTotal} 条` : "按事件时间排序"}
              </span>
            }
          >
            近期事件 <span className="text-gray-400 font-normal">({eventsTotal})</span>
          </SectionTitle>
        )}

        {/* 主题与类型筛选栏（非交易日锚点模式） */}
        {!selected.length && (eventsTotal > 0 || eventTopic !== null || eventTypeFilter !== "" || availableEventTypes.length > 0) && (
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 min-w-0">
              <button
                type="button"
                onClick={() => setEventTopic(null)}
                className={`px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap shrink-0 transition-colors ${
                  eventTopic === null
                    ? "bg-blue-600 border-blue-600 text-white"
                    : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
                }`}
              >
                全部
              </button>
              {FEED_TOPICS.map((topic) => {
                const active = eventTopic === topic.value;
                return (
                  <button
                    key={topic.value}
                    type="button"
                    onClick={() => setEventTopic(active ? null : topic.value)}
                    className={`px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap shrink-0 transition-colors ${
                      active
                        ? "bg-blue-600 border-blue-600 text-white"
                        : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
                    }`}
                  >
                    {topic.label}
                  </button>
                );
              })}
            </div>
            {availableEventTypes.length > 0 && (
              <select
                value={eventTypeFilter}
                onChange={(e) => setEventTypeFilter(e.target.value)}
                aria-label="按事件类型筛选"
                className="ml-auto rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-700 focus:border-blue-500 focus:outline-none"
              >
                <option value="">全部类型</option>
                {availableEventTypes.map((type) => (
                  <option key={type} value={type}>{eventTypeLabel(type)}</option>
                ))}
              </select>
            )}
          </div>
        )}

        {eventsError && <ErrorState message={eventsError} onRetry={() => void loadEvents({ topic: eventTopic, eventType: eventTypeFilter, cursor: null, append: false })} />}

        {!selected.length && eventsLoading && events.length === 0 ? (
          <Loading label="正在加载事件…" />
        ) : !selected.length && events.length === 0 ? (
          <EmptyState
            title={eventTopic || eventTypeFilter
              ? "当前筛选下暂无事件"
              : (initializing ? "正在建立事件档案" : "暂无缓存事件")}
            description={eventTopic || eventTypeFilter
              ? "可以切换主题或重置事件类型查看全部缓存事件。"
              : (initializing ? "首次同步会回查近 30 天，通常需要几分钟。" : "当前成功查询的范围内没有匹配事件，不代表没有风险。")}
            action={(eventTopic || eventTypeFilter)
              ? <Button variant="secondary" onClick={() => { setEventTopic(null); setEventTypeFilter(""); }}>重置筛选</Button>
              : undefined}
          />
        ) : (
          <>
            <div className="space-y-2">
              {(selected.length ? selected.map(a => a.event as EntityEventItem) : events).map((event, index) => {
                const anchor = selected[index];
                const isOpen = activeKu === event.ku_id;
                const isHigh = event.signal_level === "high";
                return (
                  <Card key={event.ku_id} className={`p-3.5 ${isHigh ? "border-l-[3px] border-l-red-500" : ""}`}>
                    {/* 只有标题区是按钮：展开内容放在按钮外，避免 <button> 内嵌 <button> 与 <a> */}
                    <button type="button" className="w-full text-left" onClick={() => setExpanded(isOpen ? null : event.ku_id)}>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-400">
                        {isHigh && <Badge tone={signalLevelPresentation("high").tone}>{signalLevelPresentation("high").label}</Badge>}
                        {anchor && <Badge tone={anchor.risk ? "amber" : "blue"}>{anchor.risk ? "风险" : "常规"}</Badge>}
                        <span>{event.event_time ? companyEventTime(event, anchor?.date) : "时间缺失"}</span>
                        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">{eventTypeLabel(event.event_type)}</span>
                        <span className="font-mono">KU {event.ku_id}</span>
                      </div>
                      <p className="text-sm text-gray-800 mt-1.5 leading-6">{event.summary || "（缺少摘要）"}</p>
                    </button>
                    {isOpen && (
                      <div className="mt-3 space-y-2">
                        {event.description && event.description !== event.summary && (
                          <p className="text-sm text-gray-600 leading-relaxed whitespace-pre-wrap">{event.description}</p>
                        )}
                        {event.evidence_texts?.map((text, i) => (
                          <blockquote key={i} className="border-l-2 border-blue-200 pl-3 text-sm text-gray-700">{text}</blockquote>
                        ))}
                        {event.participants.length > 0 && (
                          <p className="text-xs text-gray-500">参与方：{event.participants.map(participantLabel).join("、")}</p>
                        )}
                        <p className="text-xs text-gray-400">
                          来源：{event.source_name ?? "上游未提供"}
                          {event.source_url && <a href={event.source_url} target="_blank" rel="noreferrer" className="ml-2 text-blue-600 underline underline-offset-2">原文链接</a>}
                          {!event.source_url && <span className="ml-1">（仅能核对图谱记录）</span>}
                        </p>
                        <div className="pt-1">
                          <Button size="sm" variant="secondary" loading={researchBusy} onClick={() => void startResearch(buildEventDraft(companyLabel, event, anchor?.date), `调查：${companyLabel}`)}>
                            就此事件生成调查草稿
                          </Button>
                        </div>
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
            {!selected.length && eventsCursor && (
              <div className="flex justify-center pt-3">
                <Button variant="secondary" onClick={loadMoreEvents} loading={loadingMoreEvents}>加载更多</Button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
