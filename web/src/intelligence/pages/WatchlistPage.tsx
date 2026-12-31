// 关注页 — 搜索候选、确认身份、连续关注/取消、提醒偏好与同步进度
import { QuoteLabel } from "../components/MarketPanel";
import type { WatchQuote } from "../types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { EntityCandidate, EntitySearchResponse, WatchlistEntry, WatchlistResponse } from "../types";
import {
  candidateCodeLabel, candidateFullName, candidateTitle, entityTypeLabel, formatRelative, rankEntityCandidates,
  rankSyncCandidates, resolutionPresentation, syncBadgePresentation, syncStatusLine, watchLabel,
} from "../format";
import { currentPath, useDebouncedValue, useInterval } from "../hooks";
import { useMe, useWorkspace } from "../../workspace/context";
import { companyPath, withFrom } from "../../workspace/back";
import { Badge, Button, EmptyState, ErrorState, Loading, Toggle, inputClass } from "../components/ui";
import { BatchImportModal } from "../components/BatchImportModal";

/** kind=syncing 的提示在同步结束后自动清除，避免与「已更新」徽标并存 */
type Notice = { tone: "ok" | "error"; text: string; kind?: "syncing" } | null;

/** 关注成功后的轻量 Toast：含直达公司档案入口，数秒后自动消失 */
type WatchToast = {
  id: number;
  tone: "ok" | "error";
  text: string;
  href?: string;
} | null;

type CandidateFilter = "all" | "unwatched" | "watched";

const TOAST_MS = 6000;

export function WatchlistPage(): ReactNode {
  const { navigate } = useWorkspace();
  const me = useMe();
  const indirectOn = me.intelligence_indirect !== false;

  const [watchlist, setWatchlist] = useState<WatchlistResponse | null>(null);
  const [quotes, setQuotes] = useState(new Map<string, WatchQuote>());
  const ids = watchlist?.items.map(w => w.entity_id).join(",");
  useEffect(() => {
    if (!ids) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      let delay = 60_000;
      try {
        const { items } = await intelligenceApi.quotes(signal);
        if (!signal.aborted) setQuotes(new Map(items.map(item => [item.entity_id, item])));
        if (items.some(item => item.pending)) delay = 3_000;
      } catch {
        if (!signal.aborted) setQuotes(new Map());
      }
      if (!signal.aborted) timer = setTimeout(load, delay);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [ids]);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [toast, setToast] = useState<WatchToast>(null);
  const toastSeq = useRef(0);

  // 搜索
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query.trim(), 350);
  const [search, setSearch] = useState<EntitySearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [candidateFilter, setCandidateFilter] = useState<CandidateFilter>("all");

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

  // Toast 自动消失：新 Toast 会重置计时
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => {
      setToast((prev) => (prev && prev.id === toast.id ? null : prev));
    }, TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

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

  const watchedIds = useMemo(
    () => new Set((watchlist?.items ?? []).map((entry) => entry.entity_id)),
    [watchlist],
  );

  const watch = useCallback(async (candidate: EntityCandidate) => {
    if (!candidate.subscribable) return;
    setBusyId(candidate.id);
    setNotice(null);
    try {
      // search.query 是产生这批候选的搜索词：命中别名时服务端把它记为这家公司的显示名
      const result = await intelligenceApi.watch(candidate.id, search?.query);
      const label = result.entry ? watchLabel(result.entry) : candidate.name;
      // 留在关注页继续添加：清掉旧 Toast，弹出带档案入口的新 Toast；搜索词与候选列表保留
      setToast({
        id: ++toastSeq.current,
        tone: "ok",
        text: result.created ? `已关注「${label}」，正在建立档案` : `你已经在关注「${label}」`,
        href: withFrom(companyPath(candidate.id), currentPath()),
      });
      await loadWatchlist();
    } catch (err) {
      setToast({ id: ++toastSeq.current, tone: "error", text: errorMessage(err, "关注失败") });
    } finally {
      setBusyId(null);
    }
  }, [loadWatchlist, search]);

  const clearSearch = useCallback(() => {
    setQuery("");
    setSearch(null);
    setSearchError(null);
    setSearching(false);
    setCandidateFilter("all");
  }, []);

  const unwatch = useCallback(async (entry: WatchlistEntry) => {
    if (!window.confirm(`取消关注「${watchLabel(entry)}」？已收藏的情报会保留，后续不再提醒。`)) return;
    setBusyId(entry.entity_id);
    try {
      await intelligenceApi.unwatch(entry.entity_id);
      setCandidateFilter("all");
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

  const limit = watchlist?.limit ?? 50;
  const count = watchlist?.count ?? 0;
  const remaining = watchlist?.remaining ?? 0;
  const limitReached = !!watchlist && remaining <= 0;
  // 候选排序：可关注优先。Sync 主数据结果保持上游顺序、只按已校验三元组标识上市主体；
  // 旧 local / kg 结果沿用 rankEntityCandidates 的名称启发式规则
  const ranked = useMemo(
    () => (search?.source === "sync"
      ? rankSyncCandidates(search.candidates)
      : rankEntityCandidates(search?.candidates ?? [], search?.query ?? "")),
    [search],
  );
  const watchedCandidateCount = ranked.filter((row) => watchedIds.has(row.candidate.id)).length;
  // 已关注的候选都被取消时自动回到「全部」，避免筛选停在空列表
  const activeFilter: CandidateFilter = watchedCandidateCount === 0 ? "all" : candidateFilter;
  const candidates = ranked.filter((row) => {
    if (activeFilter === "all") return true;
    const watched = watchedIds.has(row.candidate.id);
    return activeFilter === "watched" ? watched : !watched;
  });
  const subscribableCount = ranked.filter((row) => row.candidate.subscribable).length;
  // 候选全部是人物、产品等不支持的类型时直接说明原因，不让用户逐个去试；混合结果只提示一次
  const allBlocked = ranked.length > 0 && subscribableCount === 0;
  const blockedMessage = allBlocked
    ? ""
    : ranked.length > subscribableCount ? `另有 ${ranked.length - subscribableCount} 个候选是人物、产品等类型，暂不支持关注` : "";
  const searchMessage = allBlocked ? "没有找到可关注的公司：目前只支持关注公司与机构" : (search?.message ?? "");
  const openProfile = useCallback((entityId: string) => {
    navigate(withFrom(companyPath(entityId), currentPath()));
  }, [navigate]);

  return (
    <>
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-6">
      <section className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <h2 className="text-sm font-semibold text-gray-800">添加关注</h2>
            <span className="text-xs text-gray-400">{count} / {limit} 家</span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={limitReached}
            title={limitReached ? `关注已达上限（${limit} 家）` : "粘贴多个公司简称或股票代码批量导入"}
            onClick={() => setBatchOpen(true)}
          >
            批量导入
          </Button>
        </div>
        <div className="relative mt-3">
          <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCandidateFilter("all"); }}
            placeholder="输入公司全称或简称"
            className={`${inputClass} pl-9 pr-24 [&::-webkit-search-cancel-button]:appearance-none`}
            autoComplete="off"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {searching && <span className="text-xs text-gray-400">搜索中…</span>}
            {query && (
              <button
                type="button"
                onClick={clearSearch}
                className="rounded-md px-2 py-1 text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-800 transition-colors"
                aria-label="清空搜索"
              >
                清空
              </button>
            )}
          </div>
        </div>
        {limitReached && (
          <p className="mt-2 text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
            关注已达上限（{limit} 家），取消部分关注后可继续添加。
          </p>
        )}
        {searchError && <p className="text-xs text-red-600 mt-2">{searchError}</p>}
        {search && !searching && (
          <div className="mt-3 space-y-2">
            {ranked.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <p className="text-xs text-gray-400">
                  共 {ranked.length} 个候选{watchedCandidateCount > 0 ? `，其中 ${watchedCandidateCount} 个已关注` : ""}
                </p>
                {watchedCandidateCount > 0 && ranked.length > 1 && (
                  <div className="inline-flex rounded-lg bg-gray-100 p-0.5" role="tablist" aria-label="筛选候选">
                    {([["all", "全部"], ["unwatched", "未关注"], ["watched", "已关注"]] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        role="tab"
                        aria-selected={activeFilter === value}
                        onClick={() => setCandidateFilter(value)}
                        className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                          activeFilter === value ? "bg-white text-gray-800 font-medium shadow-sm" : "text-gray-500 hover:text-gray-700"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {searchMessage && (
              <p className={`text-xs ${search.ambiguous || search.degraded || allBlocked ? "text-amber-700 bg-amber-50 rounded-lg px-3 py-2" : "text-gray-500"}`}>{searchMessage}</p>
            )}
            {blockedMessage && (
              <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{blockedMessage}</p>
            )}
            {ranked.length === 0 ? (
              <p className="text-xs text-gray-400 px-1 py-2">未找到匹配的公司，请尝试全称或更准确的简称。</p>
            ) : candidates.length === 0 ? (
              <p className="text-xs text-gray-400 px-1 py-2">
                当前筛选下没有候选。
                <button type="button" onClick={() => setCandidateFilter("all")} className="ml-1 text-blue-600 hover:text-blue-800 underline underline-offset-2">查看全部</button>
              </p>
            ) : candidates.map(({ candidate, listedHighlight }) => {
              const resolution = resolutionPresentation(candidate.resolution_status);
              const watched = watchedIds.has(candidate.id);
              // Sync 候选优先显示上游短名（如"京东方A"），下一行给出档案全称与已校验证券代码
              const title = candidateTitle(candidate);
              const fullName = candidateFullName(candidate);
              const codeLabel = candidateCodeLabel(candidate);
              return (
                <div
                  key={candidate.id}
                  className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 ${watched ? "border-emerald-200 bg-emerald-50/50" : "border-gray-200"}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-gray-800 break-all">{title}</span>
                      {listedHighlight && <Badge tone="violet">上市主体</Badge>}
                      {watched && <Badge tone="green">已关注</Badge>}
                      <Badge tone={resolution.tone}>{resolution.label}</Badge>
                      {candidate.entity_type && <span className="text-xs text-gray-400">{entityTypeLabel(candidate.entity_type)}</span>}
                    </div>
                    {fullName && <p className="text-xs text-gray-600 mt-0.5 break-all">{fullName}</p>}
                    {codeLabel && <p className="text-xs text-gray-500 mt-0.5 font-mono">{codeLabel}</p>}
                    {candidate.aliases.length > 0 && (
                      <p className="text-xs text-gray-400 mt-0.5 truncate">别名：{candidate.aliases.join("、")}</p>
                    )}
                    {!candidate.subscribable && <p className="text-xs text-gray-400 mt-0.5">{candidate.blocked_reason ? "暂不支持关注" : resolution.hint}</p>}
                    {watched && (
                      <button
                        type="button"
                        onClick={() => openProfile(candidate.id)}
                        className="mt-1 text-xs font-medium text-blue-600 hover:text-blue-800"
                      >
                        查看公司档案 →
                      </button>
                    )}
                    {candidate.subscribable && !watched && limitReached && (
                      <p className="text-xs text-amber-600 mt-0.5">关注已达上限，请先取消部分关注</p>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant={watched ? "secondary" : "primary"}
                    disabled={watched || !candidate.subscribable || limitReached}
                    loading={busyId === candidate.id}
                    onClick={() => watch(candidate)}
                  >
                    {watched ? "已关注" : "关注"}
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
              const showLine = !!line || !!status?.syncing || status?.status === "initializing" || status?.status === "empty";
              return (
                <article key={entry.entity_id} className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <button type="button" onClick={() => openProfile(entry.entity_id)} className="text-left max-w-full">
                        <p className="text-sm font-semibold text-gray-900 hover:text-blue-700 truncate">{watchLabel(entry)}</p>
                      </button>
                      <p className="text-xs text-gray-400 mt-0.5">{entityTypeLabel(entry.entity_type)} · 关注于 {formatRelative(entry.created_at)}</p>
                    </div>
                    <div className="shrink-0 text-right space-y-1">
                      <QuoteLabel item={quotes.get(entry.entity_id)} />
                      <div className="flex flex-wrap justify-end items-center gap-2">
                        <span className={entry.unread_count ? "text-xs text-blue-700" : "text-xs text-gray-500"}>{entry.unread_count ?? 0} 未读</span>
                        <Badge tone={presentation.tone}>{presentation.label}</Badge>
                      </div>
                    </div>
                  </div>
                  {showLine && (
                  <p className="text-xs text-gray-500 mt-2 leading-relaxed">
                    {line}
                    {status?.syncing && <span className="block text-gray-400 mt-0.5">{presentation.hint}</span>}
                    {status?.status === "initializing" && !status.syncing && <span className="block text-gray-400 mt-0.5">{presentation.hint}</span>}
                    {status?.status === "empty" && <span className="block text-gray-400 mt-0.5">{presentation.hint}</span>}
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
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                      <Button size="sm" variant="ghost" onClick={() => openProfile(entry.entity_id)}>档案</Button>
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

    <BatchImportModal
      open={batchOpen}
      remainingQuota={remaining}
      limit={limit}
      onClose={() => setBatchOpen(false)}
      onCompleted={() => {
        setNotice({ tone: "ok", kind: "syncing", text: "批量导入完成，正在同步新增公司近期事件" });
        void loadWatchlist();
      }}
    />

    {toast && (
      <div className="fixed inset-x-0 bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] md:bottom-6 z-40 flex justify-center px-4 pointer-events-none">
        <div
          role={toast.tone === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="watch-toast"
          className={`pointer-events-auto flex w-full max-w-md items-start gap-2 rounded-xl px-3.5 py-2.5 text-white shadow-lg border ${
            toast.tone === "ok" ? "bg-gray-900 border-gray-800" : "bg-red-600 border-red-700"
          }`}
        >
          {toast.tone === "ok" ? (
            <svg className="w-4 h-4 mt-0.5 shrink-0 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          ) : (
            <svg className="w-4 h-4 mt-0.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
            </svg>
          )}
          <div className="min-w-0 flex-1 text-xs leading-relaxed">
            <span className="break-words">{toast.text}</span>
            {toast.href && (
              <button
                type="button"
                onClick={() => {
                  const target = toast.href;
                  setToast(null);
                  if (target) navigate(target);
                }}
                className="ml-2 inline font-medium text-blue-300 underline underline-offset-2 hover:text-blue-200 whitespace-nowrap"
              >
                查看公司档案 →
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="关闭提示"
            className="shrink-0 -mr-1 -mt-0.5 rounded px-1 text-base leading-none text-gray-400 hover:text-white"
          >
            ×
          </button>
        </div>
      </div>
    )}
    </>
  );
}
