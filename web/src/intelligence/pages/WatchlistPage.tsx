// 关注页 — 搜索候选、确认身份、关注/取消、提醒偏好与同步进度
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { EntityCandidate, EntitySearchResponse, WatchlistEntry, WatchlistResponse } from "../types";
import {
  entityTypeLabel, formatRelative, resolutionPresentation, syncBadgePresentation, syncStatusLine, watchLabel,
} from "../format";
import { useDebouncedValue, useInterval } from "../hooks";
import { useMe, useWorkspace } from "../../workspace/context";
import { Badge, Button, EmptyState, ErrorState, Loading, Toggle, inputClass } from "../components/ui";

/** kind=syncing 的提示在同步结束后自动清除，避免与「已更新」徽标并存 */
type Notice = { tone: "ok" | "error"; text: string; kind?: "syncing" } | null;

export function WatchlistPage(): ReactNode {
  const { navigate } = useWorkspace();
  const me = useMe();
  const indirectOn = me.intelligence_indirect !== false;

  const [watchlist, setWatchlist] = useState<WatchlistResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // 搜索
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query.trim(), 350);
  const [search, setSearch] = useState<EntitySearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const loadWatchlist = useCallback(async () => {
    try {
      const result = await intelligenceApi.watchlist();
      setWatchlist(result);
      setListError(null);
      if (!result.items.some((w) => w.sync_status?.syncing)) {
        setNotice((prev) => (prev?.kind === "syncing" ? null : prev));
      }
      return result;
    } catch (err) {
      setListError(errorMessage(err, "关注列表加载失败"));
      return null;
    }
  }, []);

  useEffect(() => { void loadWatchlist(); }, [loadWatchlist]);

  const hasInitializing = !!watchlist?.items.some((w) => !w.sync_status || w.sync_status.status === "initializing");
  // 同步进行中（用户点过「立即同步」或例行同步正在跑）加密轮询，完成后状态自动切回
  const hasSyncing = !!watchlist?.items.some((w) => w.sync_status?.syncing);
  useInterval(() => void loadWatchlist(), hasSyncing ? 5_000 : hasInitializing ? 10_000 : 60_000);

  useEffect(() => {
    if (!debounced) { setSearch(null); setSearchError(null); return; }
    let cancelled = false;
    setSearching(true);
    intelligenceApi.searchEntities(debounced)
      .then((result) => { if (!cancelled) { setSearch(result); setSearchError(null); } })
      .catch((err) => { if (!cancelled) setSearchError(errorMessage(err, "搜索失败")); })
      .finally(() => { if (!cancelled) setSearching(false); });
    return () => { cancelled = true; };
  }, [debounced]);

  const watch = useCallback(async (candidate: EntityCandidate) => {
    if (!candidate.subscribable) return;
    setBusyId(candidate.id);
    setNotice(null);
    try {
      // search.query 是产生这批候选的搜索词：命中别名时服务端把它记为这家公司的显示名
      const result = await intelligenceApi.watch(candidate.id, search?.query);
      const label = result.entry ? watchLabel(result.entry) : candidate.name;
      setNotice({ tone: "ok", text: result.created ? `已关注「${label}」，正在建立档案` : `你已经在关注「${label}」` });
      setQuery("");
      setSearch(null);
      await loadWatchlist();
      void navigate(`/app/company/${encodeURIComponent(candidate.id)}`);
    } catch (err) {
      setNotice({ tone: "error", text: errorMessage(err, "关注失败") });
    } finally {
      setBusyId(null);
    }
  }, [loadWatchlist, navigate, search]);

  const unwatch = useCallback(async (entry: WatchlistEntry) => {
    if (!window.confirm(`取消关注「${watchLabel(entry)}」？已收藏的情报会保留，后续不再提醒。`)) return;
    setBusyId(entry.entity_id);
    try {
      await intelligenceApi.unwatch(entry.entity_id);
      await loadWatchlist();
    } catch (err) {
      setNotice({ tone: "error", text: errorMessage(err, "取消关注失败") });
    } finally {
      setBusyId(null);
    }
  }, [loadWatchlist]);

  const syncNow = useCallback(async (entry: WatchlistEntry) => {
    setBusyId(entry.entity_id);
    try {
      await intelligenceApi.requestSync(entry.entity_id);
      setNotice({ tone: "ok", kind: "syncing", text: `正在同步「${watchLabel(entry)}」，完成后自动更新状态` });
      // 服务端在返回前已领取任务，立即刷新即可看到「同步中」；之后由轮询跟进到完成
      await loadWatchlist();
    } catch (err) {
      setNotice({ tone: "error", text: errorMessage(err, "同步请求失败") });
    } finally {
      setBusyId(null);
    }
  }, [loadWatchlist]);

  const patchSettings = useCallback(async (entry: WatchlistEntry, patch: Partial<typeof entry.settings>) => {
    const previous = entry.settings;
    setWatchlist((prev) => prev ? {
      ...prev,
      items: prev.items.map((w) => w.entity_id === entry.entity_id ? { ...w, settings: { ...w.settings, ...patch } } : w),
    } : prev);
    try {
      await intelligenceApi.patchWatch(entry.entity_id, patch);
    } catch (err) {
      setWatchlist((prev) => prev ? {
        ...prev,
        items: prev.items.map((w) => w.entity_id === entry.entity_id ? { ...w, settings: previous } : w),
      } : prev);
      setNotice({ tone: "error", text: errorMessage(err, "偏好保存失败") });
    }
  }, []);

  const limit = watchlist?.limit ?? 10;
  const count = watchlist?.count ?? 0;
  // 可关注的候选排前面，人物、产品等不支持的类型不占第一眼的位置（稳定排序，组内保持上游顺序）
  const candidates = search ? [...search.candidates].sort((a, b) => Number(!!b.subscribable) - Number(!!a.subscribable)) : [];
  const subscribableCount = candidates.filter((candidate) => candidate.subscribable).length;
  // 候选全部是人物、产品等不支持的类型时直接说明原因，不让用户逐个去试；混合结果只提示一次
  const allBlocked = candidates.length > 0 && subscribableCount === 0;
  const blockedMessage = allBlocked
    ? ""
    : candidates.length > subscribableCount ? `另有 ${candidates.length - subscribableCount} 个候选是人物、产品等类型，暂不支持关注` : "";
  const searchMessage = allBlocked ? "没有找到可关注的公司：目前只支持关注公司与机构" : (search?.message ?? "");

  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-6">
      <section className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold text-gray-800">添加关注</h2>
          <span className="text-xs text-gray-400">{count} / {limit} 家</span>
        </div>
        <div className="relative mt-3">
          <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入公司全称或简称，例如：宁德时代"
            className={`${inputClass} pl-9`}
            autoComplete="off"
          />
          {searching && <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">搜索中…</span>}
        </div>
        {searchError && <p className="text-xs text-red-600 mt-2">{searchError}</p>}
        {search && !searching && (
          <div className="mt-3 space-y-2">
            {searchMessage && (
              <p className={`text-xs ${search.ambiguous || search.degraded || allBlocked ? "text-amber-700 bg-amber-50 rounded-lg px-3 py-2" : "text-gray-500"}`}>{searchMessage}</p>
            )}
            {blockedMessage && (
              <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{blockedMessage}</p>
            )}
            {candidates.length === 0 ? (
              <p className="text-xs text-gray-400 px-1 py-2">未找到匹配的公司，请尝试全称或更准确的简称。</p>
            ) : candidates.map((candidate) => {
              const resolution = resolutionPresentation(candidate.resolution_status);
              return (
                <div key={candidate.id} className="flex items-start gap-3 rounded-lg border border-gray-200 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-gray-800">{candidate.name}</span>
                      <Badge tone={resolution.tone}>{resolution.label}</Badge>
                      {candidate.entity_type && <span className="text-xs text-gray-400">{entityTypeLabel(candidate.entity_type)}</span>}
                    </div>
                    {candidate.aliases.length > 0 && (
                      <p className="text-xs text-gray-400 mt-0.5 truncate">别名：{candidate.aliases.join("、")}</p>
                    )}
                    {!candidate.subscribable && <p className="text-xs text-gray-400 mt-0.5">{candidate.blocked_reason ? "暂不支持关注" : resolution.hint}</p>}
                  </div>
                  <Button size="sm" variant="primary" disabled={!candidate.subscribable} loading={busyId === candidate.id} onClick={() => watch(candidate)}>
                    关注
                  </Button>
                </div>
              );
            })}
          </div>
        )}
        {notice && (
          <p className={`mt-3 text-xs rounded-lg px-3 py-2 ${notice.tone === "ok" ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>{notice.text}</p>
        )}
      </section>

      <section>
        <div className="flex items-baseline justify-between gap-3 mb-3">
          <h2 className="text-sm font-semibold text-gray-800">我的关注</h2>
          {watchlist && <span className="text-xs text-gray-400">还可关注 {watchlist.remaining} 家</span>}
        </div>
        {listError && <ErrorState message={listError} onRetry={() => void loadWatchlist()} />}
        {!watchlist && !listError && <Loading />}
        {watchlist && watchlist.items.length === 0 && (
          <EmptyState title="还没有关注公司" description="在上方搜索并确认公司身份后点击关注，首次同步会回查近 30 天事件。" />
        )}
        {watchlist && watchlist.items.length > 0 && (
          <div className="space-y-3">
            {watchlist.items.map((entry) => {
              const status = entry.sync_status;
              const presentation = syncBadgePresentation(status);
              const isBusy = busyId === entry.entity_id;
              const line = syncStatusLine(status);
              const showLine = !!line || !!status?.syncing || status?.status === "initializing" || status?.status === "empty" || (status?.status === "failed" && !!status.message);
              return (
                <article key={entry.entity_id} className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <button type="button" onClick={() => navigate(`/app/company/${encodeURIComponent(entry.entity_id)}`)} className="text-left">
                        <p className="text-sm font-semibold text-gray-900 hover:text-blue-700 truncate">{watchLabel(entry)}</p>
                      </button>
                      <p className="text-xs text-gray-400 mt-0.5">{entityTypeLabel(entry.entity_type)} · 关注于 {formatRelative(entry.created_at)}</p>
                    </div>
                    <Badge tone={presentation.tone}>{presentation.label}</Badge>
                  </div>
                  {showLine && (
                  <p className="text-xs text-gray-500 mt-2 leading-relaxed">
                    {line}
                    {status?.syncing && <span className="block text-gray-400 mt-0.5">{presentation.hint}</span>}
                    {status?.status === "initializing" && !status.syncing && <span className="block text-gray-400 mt-0.5">{presentation.hint}</span>}
                    {status?.status === "empty" && <span className="block text-gray-400 mt-0.5">{presentation.hint}</span>}
                    {status?.status === "failed" && status.message && <span className="block text-red-600 mt-0.5">{status.message}</span>}
                  </p>
                  )}
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mt-3 pt-3 border-t border-gray-100">
                    <label className="flex items-center gap-2 text-xs text-gray-600">
                      <Toggle checked={entry.settings.notify_direct} onChange={(v) => void patchSettings(entry, { notify_direct: v })} label="直接提醒" />
                      直接提醒
                    </label>
                    <label className={`flex items-center gap-2 text-xs ${indirectOn ? "text-gray-600" : "text-gray-300"}`}>
                      <Toggle checked={entry.settings.notify_indirect && indirectOn} disabled={!indirectOn} onChange={(v) => void patchSettings(entry, { notify_indirect: v })} label="间接提醒" />
                      间接提醒
                      {!indirectOn && <span className="text-gray-400">（暂未开放）</span>}
                    </label>
                    <div className="ml-auto flex items-center gap-1.5">
                      <Button size="sm" variant="ghost" onClick={() => navigate(`/app/company/${encodeURIComponent(entry.entity_id)}`)}>档案</Button>
                      <Button size="sm" variant="ghost" loading={isBusy} disabled={!!status?.syncing} onClick={() => syncNow(entry)}>
                        {status?.syncing ? "同步中…" : "立即同步"}
                      </Button>
                      <Button size="sm" variant="danger" disabled={isBusy} onClick={() => unwatch(entry)}>取消关注</Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
