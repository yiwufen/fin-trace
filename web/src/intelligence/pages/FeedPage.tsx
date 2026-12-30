// 情报首页 — 覆盖状态、多维分诊筛选、乐观分诊与分页；卡片操作复用工作空间动作
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { DismissReason, FeedItem, FeedQuery, FeedResponse, WatchlistEntry } from "../types";
import {
  buildResearchDraft, coverageLine, DISMISS_REASONS, parseFeedFilterParams,
  serializeFeedFilterParams, syncStatusPresentation, type FeedFilterState,
} from "../format";
import { useMe, useWorkspace } from "../../workspace/context";
import { currentPath, notifyUnreadChanged, useDebouncedValue, useInterval } from "../hooks";
import { itemPath, withFrom } from "../../workspace/back";
import { FeedCard } from "../components/FeedCard";
import { FeedFilterBar } from "../components/FeedFilterBar";
import { Button, EmptyState, ErrorState, Loading, Badge } from "../components/ui";

interface DismissToastState {
  item: FeedItem;
  index: number;
  reason: DismissReason | null;
  undoing: boolean;
}

function buildFeedQuery(filters: FeedFilterState, debouncedQ: string, cursor?: string | null): FeedQuery {
  return {
    entity_id: filters.entityId,
    kind: filters.kind === "all" ? null : filters.kind,
    signal_level: filters.highOnly ? "high" : null,
    hide_low: filters.highOnly ? undefined : filters.hideLow,
    topic: filters.topic,
    unread: filters.unreadOnly,
    q: debouncedQ || null,
    cursor: cursor ?? null,
    limit: 20,
  };
}

export function FeedPage(): ReactNode {
  const { navigate, startResearch, researchBusy } = useWorkspace();
  const me = useMe();
  const indirectOn = me.intelligence_indirect !== false;

  const [filters, setFilters] = useState<FeedFilterState>(() => parseFeedFilterParams(window.location.search));
  const debouncedQ = useDebouncedValue(filters.q.trim(), 300);

  const [watchlist, setWatchlist] = useState<WatchlistEntry[]>([]);
  const [data, setData] = useState<FeedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [researchId, setResearchId] = useState<string | null>(null);
  const [saveBusyId, setSaveBusyId] = useState<string | null>(null);
  const [readBusyId, setReadBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [dismissToast, setDismissToast] = useState<DismissToastState | null>(null);

  const requestSeq = useRef(0);
  const pendingMutations = useRef(0);
  const toastTimerRef = useRef<number | null>(null);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const scheduleToastDismiss = useCallback((ms: number) => {
    clearToastTimer();
    toastTimerRef.current = window.setTimeout(() => {
      setDismissToast(null);
      toastTimerRef.current = null;
    }, ms);
  }, [clearToastTimer]);

  useEffect(() => () => clearToastTimer(), [clearToastTimer]);

  // 同步筛选状态到 URL Query（replaceState，天然兼容 ?from= 返回保留筛选）
  useEffect(() => {
    const query = serializeFeedFilterParams(filters);
    const nextUrl = query ? `${window.location.pathname}?${query}` : window.location.pathname;
    if (window.location.pathname + window.location.search !== nextUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [filters]);

  useEffect(() => {
    if (!indirectOn && filters.kind === "indirect") {
      setFilters((prev) => (prev.kind === "indirect" ? { ...prev, kind: "all" } : prev));
    }
  }, [indirectOn, filters.kind]);

  const loadWatchlist = useCallback(async () => {
    try {
      const res = await intelligenceApi.watchlist();
      setWatchlist(res.items);
    } catch { /* 关注公司标签条加载失败不阻断情报流 */ }
  }, []);

  useEffect(() => { void loadWatchlist(); }, [loadWatchlist]);

  const load = useCallback(async (options?: { silent?: boolean }) => {
    const seq = ++requestSeq.current;
    if (!options?.silent) setLoading(true);
    setError(null);
    try {
      const result = await intelligenceApi.feed(buildFeedQuery(filters, debouncedQ));
      if (seq !== requestSeq.current) return;
      setData(result);
    } catch (err) {
      if (seq === requestSeq.current) setError(errorMessage(err, "情报加载失败"));
    } finally {
      if (seq === requestSeq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [
    filters.entityId,
    filters.kind,
    filters.highOnly,
    filters.hideLow,
    filters.topic,
    filters.unreadOnly,
    debouncedQ,
  ]);

  useEffect(() => { void load(); }, [load, reloadKey]);

  const handleManualRefresh = useCallback(() => {
    setRefreshing(true);
    void loadWatchlist();
    notifyUnreadChanged();
    void load({ silent: data !== null });
  }, [load, loadWatchlist, data]);

  const loadMore = useCallback(async () => {
    if (!data?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await intelligenceApi.feed(buildFeedQuery(filters, debouncedQ, data.next_cursor));
      setData((prev) => prev ? {
        ...prev,
        items: [...prev.items, ...next.items],
        next_cursor: next.next_cursor,
        hidden_low_count: next.hidden_low_count,
        coverage: next.coverage,
      } : next);
    } catch (err) {
      setError(errorMessage(err, "加载更多失败"));
    } finally {
      setLoadingMore(false);
    }
  }, [data, filters, debouncedQ, loadingMore]);

  // 定时静默刷新第一页（仅在无进行中乐观变更且未翻页时）
  useInterval(() => {
    if (loading || loadingMore || refreshing || pendingMutations.current > 0) return;
    void (async () => {
      const seq = requestSeq.current;
      try {
        const result = await intelligenceApi.feed(buildFeedQuery(filters, debouncedQ));
        if (seq !== requestSeq.current || pendingMutations.current > 0) return;
        setData((prev) => {
          if (!prev || prev.items.length > 20) return prev;
          return { ...result, coverage: result.coverage };
        });
      } catch { /* 静默 */ }
    })();
  }, 60_000);

  const openItem = useCallback((id: string) => navigate(withFrom(itemPath(id), currentPath())), [navigate]);

  const research = useCallback(async (item: FeedItem) => {
    setResearchId(item.id);
    try {
      await startResearch(buildResearchDraft(item), `调查：${item.target_entity_name}`);
    } finally {
      setResearchId(null);
    }
  }, [startResearch]);

  const toggleSave = useCallback(async (item: FeedItem) => {
    setSaveBusyId(item.id);
    try {
      const next = !item.saved_at;
      await intelligenceApi.setSaved(item.id, next);
      setData((prev) => prev ? {
        ...prev,
        items: prev.items.map((x) => x.id === item.id ? { ...x, saved_at: next ? Date.now() : null } : x),
      } : prev);
    } catch (err) {
      setError(errorMessage(err, "收藏操作失败"));
    } finally {
      setSaveBusyId(null);
    }
  }, []);

  const toggleRead = useCallback(async (item: FeedItem) => {
    const prevSnapshot = data;
    const markAsRead = item.read_at === null;
    setReadBusyId(item.id);
    pendingMutations.current += 1;

    setData((prev) => {
      if (!prev) return prev;
      if (markAsRead && filters.unreadOnly) {
        return { ...prev, items: prev.items.filter((x) => x.id !== item.id) };
      }
      const nextReadAt = markAsRead ? Date.now() : null;
      return {
        ...prev,
        items: prev.items.map((x) => x.id === item.id ? { ...x, read_at: nextReadAt } : x),
      };
    });

    try {
      if (markAsRead) {
        await intelligenceApi.markRead(item.id);
      } else {
        await intelligenceApi.markUnread(item.id);
      }
      notifyUnreadChanged();
      void loadWatchlist();
    } catch (err) {
      if (prevSnapshot) setData(prevSnapshot);
      setError(errorMessage(err, markAsRead ? "标记已读失败" : "标为未读失败"));
    } finally {
      pendingMutations.current = Math.max(0, pendingMutations.current - 1);
      setReadBusyId(null);
    }
  }, [data, filters.unreadOnly, loadWatchlist]);

  const dismissCard = useCallback(async (item: FeedItem) => {
    if (!data) return;
    const index = data.items.findIndex((x) => x.id === item.id);
    if (index < 0) return;
    const prevSnapshot = data;

    pendingMutations.current += 1;
    setData((prev) => prev ? { ...prev, items: prev.items.filter((x) => x.id !== item.id) } : prev);
    setDismissToast({ item, index, reason: null, undoing: false });
    scheduleToastDismiss(8_000);

    try {
      await intelligenceApi.dismissItem(item.id);
      notifyUnreadChanged();
      void loadWatchlist();
    } catch (err) {
      setData(prevSnapshot);
      clearToastTimer();
      setDismissToast(null);
      setError(errorMessage(err, "忽略操作失败"));
    } finally {
      pendingMutations.current = Math.max(0, pendingMutations.current - 1);
    }
  }, [data, scheduleToastDismiss, clearToastTimer, loadWatchlist]);

  const selectDismissReason = useCallback(async (reason: DismissReason) => {
    if (!dismissToast) return;
    const targetId = dismissToast.item.id;
    setDismissToast((prev) => prev && prev.item.id === targetId ? { ...prev, reason } : prev);
    scheduleToastDismiss(4_000);
    try {
      await intelligenceApi.dismissItem(targetId, reason);
    } catch (err) {
      setError(errorMessage(err, "提交反馈原因失败"));
    }
  }, [dismissToast, scheduleToastDismiss]);

  const undoDismiss = useCallback(async () => {
    if (!dismissToast || dismissToast.undoing) return;
    const { item, index } = dismissToast;
    setDismissToast((prev) => prev ? { ...prev, undoing: true } : prev);
    clearToastTimer();
    pendingMutations.current += 1;
    try {
      await intelligenceApi.undismissItem(item.id);
      setData((prev) => {
        if (!prev) return prev;
        if (prev.items.some((x) => x.id === item.id)) return prev;
        const nextItems = [...prev.items];
        const insertAt = Math.min(Math.max(index, 0), nextItems.length);
        nextItems.splice(insertAt, 0, item);
        return { ...prev, items: nextItems };
      });
      setDismissToast(null);
      notifyUnreadChanged();
      void loadWatchlist();
    } catch (err) {
      setDismissToast((prev) => prev ? { ...prev, undoing: false } : prev);
      scheduleToastDismiss(6_000);
      setError(errorMessage(err, "撤销忽略失败"));
    } finally {
      pendingMutations.current = Math.max(0, pendingMutations.current - 1);
    }
  }, [dismissToast, clearToastTimer, scheduleToastDismiss, loadWatchlist]);

  // 全部已读：服务端处理当前关注范围（或当前筛选公司）的全部未读
  const hasUnread = data?.items.some((item) => item.read_at === null) ?? false;
  const markAll = useCallback(async () => {
    setMarkingAll(true);
    try {
      await intelligenceApi.markAllRead(filters.entityId);
      if (filters.unreadOnly) {
        void load();
      } else {
        const markedAt = Date.now();
        setData((prev) => prev ? { ...prev, items: prev.items.map((item) => ({ ...item, read_at: item.read_at ?? markedAt })) } : prev);
      }
      notifyUnreadChanged();
      void loadWatchlist();
    } catch (err) {
      setError(errorMessage(err, "标记已读失败"));
    } finally {
      setMarkingAll(false);
    }
  }, [filters.entityId, filters.unreadOnly, load, loadWatchlist]);

  const coverage = data?.coverage;
  const hasWatchlist = (coverage?.watchlist_count ?? 0) > 0;
  const initializing = coverage?.initializing_count ?? 0;
  const nothingReady = hasWatchlist && (coverage?.ready_count ?? 0) === 0;
  const hiddenLowCount = data?.hidden_low_count ?? 0;

  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-4">
      {/* 覆盖状态 */}
      {coverage && (
        <section className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
          <p className="text-sm text-gray-700 leading-relaxed">{coverageLine(coverage)}</p>
          {coverage.limits.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {coverage.limits.map((limit) => <Badge key={limit} tone="amber">{limit}</Badge>)}
            </div>
          )}
          {initializing > 0 && (
            <p className="text-xs text-gray-500 mt-2 leading-relaxed">
              {syncStatusPresentation("initializing").hint}，完成后新事件会出现在这里。
            </p>
          )}
        </section>
      )}

      {/* 多维分诊筛选栏 */}
      <FeedFilterBar
        filters={filters}
        onChange={setFilters}
        watchlist={watchlist}
        indirectOn={indirectOn}
        hasUnread={hasUnread}
        markingAll={markingAll}
        refreshing={refreshing}
        onRefresh={handleManualRefresh}
        onMarkAllRead={() => void markAll()}
      />

      {/* 折叠弱提及提示条 */}
      {filters.hideLow && !filters.highOnly && hiddenLowCount > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3.5 py-2 text-xs text-gray-600">
          <span>已隐藏 {hiddenLowCount} 条弱相关提及</span>
          <button
            type="button"
            onClick={() => setFilters((prev) => ({ ...prev, hideLow: false, highOnly: false }))}
            className="text-blue-600 hover:text-blue-800 font-medium whitespace-nowrap"
          >
            展开查看
          </button>
        </div>
      )}

      {error && <ErrorState message={error} onRetry={() => setReloadKey((k) => k + 1)} />}

      {loading ? <Loading /> : !hasWatchlist ? (
        <EmptyState
          icon={<svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>}
          title="关注第一家公司，开始接收情报"
          description="系统会定期同步事件，并把与你关注公司直接相关或沿已核验关系可能相关的线索放在这里。"
          action={<Button variant="primary" onClick={() => navigate("/app/watchlist")}>去关注公司</Button>}
        />
      ) : data && data.items.length === 0 ? (
        <EmptyState
          title={nothingReady
            ? (initializing > 0 ? "正在建立公司档案" : "暂时拿不到公司档案")
            : (filters.unreadOnly ? "没有未读情报" : "当前筛选下暂无情报")}
          description={nothingReady
            ? (initializing > 0
              ? "首次同步需要几分钟，你可以先去关注页查看进度。"
              : "最近一次同步没有成功，稍后会自动重试；可以到关注页查看各公司的状态。")
            : (filters.unreadOnly ? "当前筛选下没有未读情报。" : "未检索到记录不代表没有风险；可以调整筛选或展开弱提及查看。")}
          action={nothingReady
            ? <Button variant="secondary" onClick={() => navigate("/app/watchlist")}>查看同步进度</Button>
            : (filters.hideLow && !filters.highOnly && hiddenLowCount > 0
              ? <Button variant="secondary" onClick={() => setFilters((prev) => ({ ...prev, hideLow: false, highOnly: false }))}>展开 {hiddenLowCount} 条弱相关提及</Button>
              : undefined)}
        />
      ) : data ? (
        <>
          <div className="space-y-3">
            {data.items.map((item) => (
              <FeedCard
                key={item.id}
                item={item}
                onOpen={openItem}
                onResearch={research}
                onToggleSave={toggleSave}
                onToggleRead={(target) => void toggleRead(target)}
                onDismiss={(target) => void dismissCard(target)}
                researchBusy={researchBusy && researchId === item.id}
                saveBusy={saveBusyId === item.id}
                readBusy={readBusyId === item.id}
              />
            ))}
          </div>
          {data.next_cursor && (
            <div className="flex justify-center pt-2">
              <Button variant="secondary" onClick={loadMore} loading={loadingMore}>加载更多</Button>
            </div>
          )}
          {!indirectOn && <p className="text-xs text-gray-400">间接线索入口已关闭，仅显示历史记录。</p>}
        </>
      ) : null}

      {/* 忽略撤销 + 可选原因 Toast */}
      {dismissToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed left-4 right-4 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] md:bottom-6 z-40 sm:min-w-[340px] max-w-md rounded-xl bg-gray-900 text-white shadow-lg px-4 py-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium">已忽略该条情报</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void undoDismiss()}
                disabled={dismissToast.undoing}
                className="text-xs font-semibold text-blue-300 hover:text-blue-200 disabled:opacity-50"
              >
                {dismissToast.undoing ? "撤销中…" : "撤销"}
              </button>
              <button
                type="button"
                onClick={() => { clearToastTimer(); setDismissToast(null); }}
                aria-label="关闭提示"
                className="text-gray-400 hover:text-white text-sm leading-none px-1"
              >
                ×
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-gray-400">原因（可选）：</span>
            {DISMISS_REASONS.map((opt) => {
              const selected = dismissToast.reason === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => void selectDismissReason(opt.value)}
                  className={`px-2 py-0.5 rounded-full border transition-colors ${
                    selected
                      ? "bg-blue-500/20 border-blue-400 text-blue-200"
                      : "border-gray-700 text-gray-300 hover:border-gray-500 hover:text-white"
                  }`}
                >
                  {selected ? `已反馈：${opt.label}` : opt.label}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
