// 情报流多维分诊筛选栏 — 搜索、信号分级、公司标签、主题与关联类型
import type { ReactNode } from "react";
import type { FeedTopic, IntelligenceKind, WatchlistEntry } from "../types";
import {
  DEFAULT_FEED_FILTERS, FEED_TOPICS, hasActiveFeedFilters, watchLabel, type FeedFilterState,
} from "../format";

type KindFilter = "all" | IntelligenceKind;

export function FeedFilterBar({
  filters,
  onChange,
  watchlist,
  indirectOn,
  hasUnread,
  markingAll,
  refreshing,
  onRefresh,
  onMarkAllRead,
}: {
  filters: FeedFilterState;
  onChange: (next: FeedFilterState) => void;
  watchlist: WatchlistEntry[];
  indirectOn: boolean;
  hasUnread: boolean;
  markingAll: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onMarkAllRead: () => void;
}): ReactNode {
  const activeFilters = hasActiveFeedFilters(filters);

  const toggleHighOnly = () => {
    const nextHigh = !filters.highOnly;
    onChange({
      ...filters,
      highOnly: nextHigh,
      hideLow: nextHigh ? true : filters.hideLow,
    });
  };

  const toggleHideLow = () => {
    if (filters.highOnly) return;
    onChange({
      ...filters,
      hideLow: !filters.hideLow,
      highOnly: false,
    });
  };

  const setTopic = (topic: FeedTopic | null) => {
    onChange({ ...filters, topic });
  };

  const setKind = (kind: KindFilter) => {
    onChange({ ...filters, kind });
  };

  const setEntity = (entityId: string | null) => {
    onChange({ ...filters, entityId });
  };

  const refreshButton = (
    <button
      type="button"
      onClick={onRefresh}
      disabled={refreshing}
      title="刷新情报列表"
      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50 shrink-0 transition-colors"
    >
      <svg
        className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`}
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
        />
      </svg>
      <span className="hidden sm:inline">{refreshing ? "刷新中" : "刷新"}</span>
    </button>
  );

  return (
    <section className="bg-white border border-gray-200 rounded-xl p-3.5 sm:p-4 shadow-sm space-y-3">
      {/* 第一行：搜索 + 快捷分诊开关 + 手动刷新 */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <div className="relative flex-1 min-w-0 sm:min-w-[200px]">
            <svg
              className="w-4 h-4 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
            </svg>
            <input
              type="text"
              value={filters.q}
              onChange={(e) => onChange({ ...filters, q: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filters.q) {
                  e.preventDefault();
                  onChange({ ...filters, q: "" });
                }
              }}
              placeholder="搜索标题、摘要或公司…"
              aria-label="搜索情报"
              className="w-full rounded-lg border border-gray-300 bg-white pl-8 pr-7 py-1.5 text-xs text-gray-800 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
            {filters.q && (
              <button
                type="button"
                onClick={() => onChange({ ...filters, q: "" })}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-sm leading-none px-0.5"
              >
                ×
              </button>
            )}
          </div>
          <div className="sm:hidden">{refreshButton}</div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={toggleHighOnly}
            aria-pressed={filters.highOnly}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap ${
              filters.highOnly
                ? "bg-red-50 border-red-300 text-red-700"
                : "bg-white border-gray-300 text-gray-600 hover:bg-gray-50"
            }`}
          >
            仅看重点
          </button>
          <button
            type="button"
            onClick={toggleHideLow}
            disabled={filters.highOnly}
            aria-pressed={filters.hideLow}
            title={filters.highOnly ? "仅看重点时已自动隐藏弱提及" : "默认折叠泛泛提及与低噪音动态"}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
              filters.hideLow || filters.highOnly
                ? "bg-blue-50 border-blue-200 text-blue-700"
                : "bg-white border-gray-300 text-gray-600 hover:bg-gray-50"
            }`}
          >
            隐藏弱提及
          </button>
          <button
            type="button"
            onClick={() => onChange({ ...filters, unreadOnly: !filters.unreadOnly })}
            aria-pressed={filters.unreadOnly}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap ${
              filters.unreadOnly
                ? "bg-blue-50 border-blue-200 text-blue-700"
                : "bg-white border-gray-300 text-gray-600 hover:bg-gray-50"
            }`}
          >
            仅看未读
          </button>
          <div className="hidden sm:block">{refreshButton}</div>
        </div>
      </div>

      {/* 第二行：关注公司标签条 */}
      {watchlist.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <button
            type="button"
            onClick={() => setEntity(null)}
            className={`px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap shrink-0 transition-colors ${
              filters.entityId === null
                ? "bg-gray-900 border-gray-900 text-white"
                : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
            }`}
          >
            全部公司
          </button>
          {watchlist.map((entry) => {
            const active = filters.entityId === entry.entity_id;
            const unread = entry.unread_count ?? 0;
            return (
              <button
                key={entry.entity_id}
                type="button"
                onClick={() => setEntity(active ? null : entry.entity_id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? "bg-blue-600 border-blue-600 text-white"
                    : "bg-white border-gray-200 text-gray-700 hover:bg-gray-50"
                }`}
              >
                <span>{watchLabel(entry)}</span>
                {unread > 0 && (
                  <span
                    className={`inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-semibold ${
                      active ? "bg-white/20 text-white" : "bg-blue-100 text-blue-700"
                    }`}
                  >
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* 第三行：主题筛选 + 关联类型 + 批量操作 */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5 border-t border-gray-100">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 min-w-0">
          <button
            type="button"
            onClick={() => setTopic(null)}
            className={`px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap shrink-0 transition-colors ${
              filters.topic === null
                ? "bg-blue-600 border-blue-600 text-white"
                : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
            }`}
          >
            全部主题
          </button>
          {FEED_TOPICS.map((topic) => {
            const active = filters.topic === topic.value;
            return (
              <button
                key={topic.value}
                type="button"
                onClick={() => setTopic(active ? null : topic.value)}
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

        <div className="flex items-center gap-2 ml-auto flex-wrap">
          {indirectOn && (
            <div className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-0.5">
              {([
                ["all", "全部"],
                ["direct", "直接"],
                ["indirect", "间接"],
              ] as [KindFilter, string][]).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setKind(value)}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap ${
                    filters.kind === value
                      ? "bg-white text-gray-900 shadow-sm"
                      : "text-gray-500 hover:text-gray-700"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {hasUnread && (
            <button
              type="button"
              onClick={onMarkAllRead}
              disabled={markingAll}
              title={filters.entityId ? "把当前公司的未读情报标为已读" : "把所有关注公司的未读情报标为已读"}
              className="text-xs text-gray-500 hover:text-blue-700 disabled:opacity-50 whitespace-nowrap"
            >
              {markingAll ? "处理中…" : "全部已读"}
            </button>
          )}

          {activeFilters && (
            <button
              type="button"
              onClick={() => onChange({ ...DEFAULT_FEED_FILTERS })}
              className="text-xs text-blue-600 hover:text-blue-800 whitespace-nowrap"
            >
              重置筛选
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
