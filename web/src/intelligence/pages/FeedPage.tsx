// 情报首页 — 覆盖状态、筛选、分页；卡片操作复用工作空间动作
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { FeedItem, FeedResponse, IntelligenceKind } from "../types";
import { buildResearchDraft, coverageLine, syncStatusPresentation } from "../format";
import { useMe, useWorkspace } from "../../workspace/context";
import { currentPath, notifyUnreadChanged, useInterval } from "../hooks";
import { itemPath, withFrom } from "../../workspace/back";
import { FeedCard } from "../components/FeedCard";
import { Button, EmptyState, ErrorState, Loading, Badge } from "../components/ui";

type KindFilter = "all" | IntelligenceKind;

export function FeedPage(): ReactNode {
  const { navigate, startResearch, researchBusy } = useWorkspace();
  const me = useMe();
  const indirectOn = me.intelligence_indirect !== false;
  const [kind, setKind] = useState<KindFilter>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [data, setData] = useState<FeedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [researchId, setResearchId] = useState<string | null>(null);
  const [saveBusyId, setSaveBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await intelligenceApi.feed({ kind: kind === "all" ? null : kind, unread: unreadOnly, limit: 20 });
      setData(result);
    } catch (err) {
      setError(errorMessage(err, "情报加载失败"));
    } finally {
      setLoading(false);
    }
  }, [kind, unreadOnly]);

  useEffect(() => { void load(); }, [load, reloadKey]);

  useEffect(() => {
    if (!indirectOn && kind === "indirect") setKind("all");
  }, [indirectOn, kind]);

  const loadMore = useCallback(async () => {
    if (!data?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await intelligenceApi.feed({ kind: kind === "all" ? null : kind, unread: unreadOnly, cursor: data.next_cursor, limit: 20 });
      setData((prev) => prev ? { ...prev, items: [...prev.items, ...next.items], next_cursor: next.next_cursor, coverage: next.coverage } : next);
    } catch (err) {
      setError(errorMessage(err, "加载更多失败"));
    } finally {
      setLoadingMore(false);
    }
  }, [data, kind, unreadOnly, loadingMore]);

  // 定时静默刷新第一页（用户未翻页时）
  useInterval(() => {
    if (loading || loadingMore) return;
    void (async () => {
      try {
        const result = await intelligenceApi.feed({ kind: kind === "all" ? null : kind, unread: unreadOnly, limit: 20 });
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

  // 全部已读：服务端处理当前关注范围内的全部未读（含还没加载的页）。只看未读时列表会清空，改为重新加载；
  // 否则就地更新，保持用户的阅读位置
  const hasUnread = data?.items.some((item) => item.read_at === null) ?? false;
  const markAll = useCallback(async () => {
    setMarkingAll(true);
    try {
      await intelligenceApi.markAllRead();
      if (unreadOnly) {
        void load();
      } else {
        const markedAt = Date.now();
        setData((prev) => prev ? { ...prev, items: prev.items.map((item) => ({ ...item, read_at: item.read_at ?? markedAt })) } : prev);
      }
      notifyUnreadChanged();
    } catch (err) {
      setError(errorMessage(err, "标记已读失败"));
    } finally {
      setMarkingAll(false);
    }
  }, [unreadOnly, load]);

  const coverage = data?.coverage;
  const hasWatchlist = (coverage?.watchlist_count ?? 0) > 0;
  const initializing = coverage?.initializing_count ?? 0;
  const nothingReady = hasWatchlist && (coverage?.ready_count ?? 0) === 0;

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

      {/* 筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        {([
          ["all", "全部"], ["direct", "直接相关"], ["indirect", "间接线索"],
        ] as [KindFilter, string][]).filter(([value]) => value !== "indirect" || indirectOn).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setKind(value)}
            className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
              kind === value ? "bg-blue-600 border-blue-600 text-white" : "bg-white border-gray-300 text-gray-600 hover:bg-gray-50"
            }`}
          >
            {label}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer">
            <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} className="rounded border-gray-300" />
            只看未读
          </label>
          {hasUnread && (
            <button
              type="button"
              onClick={() => void markAll()}
              disabled={markingAll}
              title="把所有关注公司的未读情报标为已读"
              className="text-xs text-gray-500 hover:text-blue-700 disabled:opacity-50 whitespace-nowrap"
            >
              {markingAll ? "处理中…" : "全部已读"}
            </button>
          )}
        </div>
      </div>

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
            : (unreadOnly ? "没有未读情报" : "当前筛选下暂无情报")}
          description={nothingReady
            ? (initializing > 0
              ? "首次同步需要几分钟，你可以先去关注页查看进度。"
              : "最近一次同步没有成功，稍后会自动重试；可以到关注页查看各公司的状态。")
            : (unreadOnly ? "所有情报都已读过。" : "未检索到记录不代表没有风险；可以调整筛选或稍后再来看。")}
          action={nothingReady ? <Button variant="secondary" onClick={() => navigate("/app/watchlist")}>查看同步进度</Button> : undefined}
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
                researchBusy={researchBusy && researchId === item.id}
                saveBusy={saveBusyId === item.id}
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
    </div>
  );
}
