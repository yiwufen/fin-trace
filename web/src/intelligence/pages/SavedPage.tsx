// 收藏页 — 个人收藏分页；取消收藏即时移出列表
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { FeedItem, SavedResponse } from "../types";
import { buildResearchDraft } from "../format";
import { currentPath } from "../hooks";
import { useWorkspace } from "../../workspace/context";
import { itemPath, withFrom } from "../../workspace/back";
import { FeedCard } from "../components/FeedCard";
import { Button, EmptyState, ErrorState, Loading } from "../components/ui";

export function SavedPage(): ReactNode {
  const { navigate, startResearch, researchBusy } = useWorkspace();
  const [data, setData] = useState<SavedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [researchId, setResearchId] = useState<string | null>(null);
  const [saveBusyId, setSaveBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await intelligenceApi.saved(null, 20));
    } catch (err) {
      setError(errorMessage(err, "收藏加载失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const loadMore = useCallback(async () => {
    if (!data?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await intelligenceApi.saved(data.next_cursor, 20);
      setData((prev) => prev ? { items: [...prev.items, ...next.items], next_cursor: next.next_cursor } : next);
    } catch (err) {
      setError(errorMessage(err, "加载更多失败"));
    } finally {
      setLoadingMore(false);
    }
  }, [data, loadingMore]);

  const removeSave = useCallback(async (item: FeedItem) => {
    setSaveBusyId(item.id);
    try {
      await intelligenceApi.setSaved(item.id, false);
      setData((prev) => prev ? { ...prev, items: prev.items.filter((x) => x.id !== item.id) } : prev);
    } catch (err) {
      setError(errorMessage(err, "取消收藏失败"));
    } finally {
      setSaveBusyId(null);
    }
  }, []);

  const research = useCallback(async (item: FeedItem) => {
    setResearchId(item.id);
    try {
      await startResearch(buildResearchDraft(item), `调查：${item.target_entity_name}`);
    } finally {
      setResearchId(null);
    }
  }, [startResearch]);

  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-4">
      {error && <ErrorState message={error} onRetry={() => void load()} />}
      {loading ? <Loading /> : data && data.items.length === 0 ? (
        <EmptyState
          icon={<svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" /></svg>}
          title="还没有收藏"
          description="在情报卡片或证据页点收藏，重要的线索会留在这里。"
          action={<Button variant="primary" onClick={() => navigate("/app")}>去情报首页</Button>}
        />
      ) : data ? (
        <>
          <div className="space-y-3">
            {data.items.map((item) => (
              <FeedCard
                key={item.id}
                item={item}
                compact
                onOpen={(id) => navigate(withFrom(itemPath(id), currentPath()))}
                onResearch={research}
                onToggleSave={removeSave}
                researchBusy={researchBusy && researchId === item.id}
                saveBusy={saveBusyId === item.id}
              />
            ))}
          </div>
          {data.next_cursor && (
            <div className="flex justify-center pt-2"><Button variant="secondary" onClick={loadMore} loading={loadingMore}>加载更多</Button></div>
          )}
        </>
      ) : null}
    </div>
  );
}
