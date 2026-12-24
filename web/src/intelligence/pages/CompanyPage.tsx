// 公司档案 — 身份、同步范围、近期事件、已核验关联；事件可直接生成调查草稿
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { EntityDetail, EventRecord, RelationRecord } from "../types";
import {
  buildCompanyDraft, buildEventDraft, coverageRange, entityTypeLabel, formatDate,
  formatRelative, relationDirectionLabel, relationTypeLabel, resolutionPresentation, syncStatusLine,
      eventTimeLabel, eventTypeLabel, participantLabel, syncBadgePresentation, verificationPresentation,
} from "../format";
import { useInterval } from "../hooks";
import { useWorkspace } from "../../workspace/context";
import { Badge, Button, Card, EmptyState, ErrorState, Loading, SectionTitle } from "../components/ui";

const SYNC_NOTICE = "正在同步，完成后自动更新状态";
const WATCH_NOTICE = "已关注，正在建立档案";

export function CompanyPage({ entityId }: { entityId: string }): ReactNode {
  const { navigate, startResearch, researchBusy } = useWorkspace();
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [relations, setRelations] = useState<RelationRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"watch" | "sync" | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [d, ev, rel] = await Promise.all([
        intelligenceApi.entity(entityId),
        intelligenceApi.entityEvents(entityId, 30),
        intelligenceApi.entityRelations(entityId),
      ]);
      setDetail(d);
      setEvents(ev.items);
      setRelations(rel.items);
    } catch (err) {
      setError(errorMessage(err, "公司档案加载失败"));
    } finally {
      setLoading(false);
    }
  }, [entityId]);

  useEffect(() => {
    setLoading(true);
    setDetail(null);
    setEvents([]);
    setRelations([]);
    setExpanded(null);
    void load();
  }, [load]);

  const initializing = !detail?.sync_status || detail.sync_status.status === "initializing";
  const syncing = !!detail?.sync_status?.syncing;
  // 建档中每 8 秒、同步中每 5 秒查一次状态；结束后整页刷新，带出新事件与覆盖区间
  useInterval(async () => {
    if (!initializing && !syncing) return;
    try {
      const status = await intelligenceApi.entityStatus(entityId);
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
        if (!window.confirm(`取消关注「${detail.entity.canonical_name}」？`)) return;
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

  if (loading && !detail) return <Loading label="正在加载公司档案…" />;
  if (error && !detail) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-6">
        <ErrorState message={error} onRetry={() => void load()} />
        <div className="text-center mt-6"><Button variant="secondary" onClick={() => navigate("/app/watchlist")}>返回关注列表</Button></div>
      </div>
    );
  }
  if (!detail) return null;

  const entity = detail.entity;
  const status = detail.sync_status;
  const presentation = syncBadgePresentation(status);
  const resolution = resolutionPresentation(entity.resolution_status);
  const verifiedRelations = relations.filter((r) => r.verification_status === "explicit");

  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-5">
      {/* 身份 */}
      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-gray-900">{entity.canonical_name}</h2>
              <Badge tone={resolution.tone}>{resolution.label}</Badge>
              <span className="text-xs text-gray-400">{entityTypeLabel(entity.entity_type)}</span>
            </div>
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

      {/* 数据范围 */}
      <section className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
        <SectionTitle extra={<Badge tone={presentation.tone}>{presentation.label}</Badge>}>数据范围</SectionTitle>
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-sm">
          <div><dt className="text-xs text-gray-400">最近成功</dt><dd className="text-gray-800">{status?.last_success_at ? formatRelative(status.last_success_at) : "尚未完成首次同步"}</dd></div>
          <div><dt className="text-xs text-gray-400">覆盖区间</dt><dd className="text-gray-800">{coverageRange(status) || "—"}</dd></div>
          <div><dt className="text-xs text-gray-400">已缓存事件</dt><dd className="text-gray-800">{detail.event_count} 条</dd></div>
        </dl>
        {syncStatusLine(status, { lastSuccess: false }) && <p className="text-xs text-gray-500 mt-3 leading-relaxed">{syncStatusLine(status, { lastSuccess: false })}</p>}
        {status?.limits.length ? (
          <div className="flex flex-wrap gap-1.5 mt-2">{status.limits.map((l) => <Badge key={l} tone="amber">{l}</Badge>)}</div>
        ) : null}
        {presentation.hint && <p className="text-xs text-gray-400 mt-2">{presentation.hint}</p>}
        <div className="mt-4 pt-3 border-t border-gray-100">
          <Button variant="secondary" size="sm" loading={researchBusy} onClick={() => void startResearch(buildCompanyDraft(entity.canonical_name, verifiedRelations.length ? `已知已核验关系：${verifiedRelations.slice(0, 5).map((r) => `${r.from_name} → ${relationTypeLabel(r.type)} → ${r.to_name}`).join("；")}` : undefined), `调查：${entity.canonical_name}`)}>
            用此公司发起调查
          </Button>
        </div>
      </section>

      {/* 关联 */}
      <section>
        <SectionTitle extra={<span className="text-xs text-gray-400">仅展示有明确依据的关系</span>}>已核验关联 <span className="text-gray-400 font-normal">({verifiedRelations.length})</span></SectionTitle>
        {relations.length === 0 ? (
          <Card className="p-4 text-xs text-gray-400 leading-relaxed">暂无可核验的关联关系。同场参会、共同出现不会生成关系；需要明确角色或合作语义才会记录。</Card>
        ) : (
          <div className="space-y-2">
            {relations.map((relation) => {
              const verification = verificationPresentation(relation.verification_status);
              const expired = relation.valid_to !== null && relation.valid_to < new Date().toISOString().slice(0, 10);
              return (
                <Card key={relation.id} className="p-3.5">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-gray-800 font-medium">{relation.from_name}</span>
                    <svg className="w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" /></svg>
                    <span className="text-gray-800 font-medium">{relation.to_name}</span>
                    <Badge tone="blue">{relationTypeLabel(relation.type)}</Badge>
                    <Badge tone={verification.tone}>{verification.label}</Badge>
                    {expired && <Badge tone="gray">已于 {formatDate(relation.valid_to)} 到期</Badge>}
                  </div>
                  <p className="text-[11px] text-gray-400 mt-1.5">
                    {relationDirectionLabel(relation, entity.id)}
                    {relation.valid_from ? ` · 自 ${formatDate(relation.valid_from)}` : ""}
                    {relation.evidence_ku_ids.length ? ` · 依据 ${relation.evidence_ku_ids.length} 条 KU` : " · 缺少 KU 依据"}
                  </p>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      {/* 事件 */}
      <section>
        <SectionTitle extra={<span className="text-xs text-gray-400">按事件时间排序</span>}>近期事件 <span className="text-gray-400 font-normal">({events.length})</span></SectionTitle>
        {events.length === 0 ? (
          <EmptyState title={initializing ? "正在建立事件档案" : "暂无缓存事件"} description={initializing ? "首次同步会回查近 30 天，通常需要几分钟。" : "当前成功查询的范围内没有匹配事件，不代表没有风险。"} />
        ) : (
          <div className="space-y-2">
            {events.map((event) => {
              const isOpen = expanded === event.ku_id;
              return (
                <Card key={event.ku_id} className="p-3.5">
                  <button type="button" className="w-full text-left" onClick={() => setExpanded(isOpen ? null : event.ku_id)}>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-400">
                      <span>{event.event_time ? eventTimeLabel(event) : "时间缺失"}</span>
                      <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">{eventTypeLabel(event.event_type)}</span>
                      <span className="font-mono">KU {event.ku_id}</span>
                    </div>
                    <p className="text-sm text-gray-800 mt-1.5 leading-snug">{event.summary || "（缺少摘要）"}</p>
                    {isOpen && (
                      <div className="mt-3 space-y-2">
                        {event.description && event.description !== event.summary && (
                          <p className="text-sm text-gray-600 leading-relaxed whitespace-pre-wrap">{event.description}</p>
                        )}
                        {event.participants.length > 0 && (
<p className="text-xs text-gray-500">参与方：{event.participants.map(participantLabel).join("、")}</p>
                        )}
                        <p className="text-xs text-gray-400">
                          来源：{event.source_name ?? "上游未提供"}
                          {event.source_url && <a href={event.source_url} target="_blank" rel="noreferrer" className="ml-2 text-blue-600 underline underline-offset-2">原文链接</a>}
                          {!event.source_url && <span className="ml-1">（仅能核对图谱记录）</span>}
                        </p>
                        <div className="pt-1">
                          <Button size="sm" variant="secondary" loading={researchBusy} onClick={() => void startResearch(buildEventDraft(entity.canonical_name, event), `调查：${entity.canonical_name}`)}>
                            就此事件生成调查草稿
                          </Button>
                        </div>
                      </div>
                    )}
                  </button>
                </Card>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
