// 站内「今日重点速览」可折叠卡片 — 与站外定时日报 100% 同口径；独立请求、失败隔离不阻塞情报流
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { DigestEntry, DigestQuoteSnapshot, DigestResult } from "../types";
import { eventTypeLabel, formatRelative } from "../format";
import { SourceLink } from "./SourceLink";
import { Badge, Spinner } from "./ui";

const STORAGE_KEY = "fin-trace:digest-collapsed";

function readStoredCollapsed(): boolean | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeStoredCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function quoteColorClass(changePct: number | null): string {
  if (changePct === null) return "text-gray-600";
  if (changePct > 0) return "text-red-600";
  if (changePct < 0) return "text-emerald-600";
  return "text-gray-600";
}

function formatPct(changePct: number | null): string {
  if (changePct === null) return "";
  return `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`;
}

function QuotePill({
  quote,
  onOpenCompany,
}: {
  quote: DigestQuoteSnapshot;
  onOpenCompany: (entityId: string) => void;
}): ReactNode {
  return (
    <button
      type="button"
      onClick={() => onOpenCompany(quote.entity_id)}
      className="inline-flex items-center gap-1.5 shrink-0 rounded-lg border border-gray-200 bg-gray-50 hover:bg-gray-100 px-2.5 py-1 text-xs transition-colors cursor-pointer"
    >
      <span className="font-medium text-gray-800">{quote.entity_name}</span>
      {quote.price !== null && (
        <span className={`font-semibold tabular-nums ${quoteColorClass(quote.change_pct)}`}>
          {quote.price.toFixed(2)}
        </span>
      )}
      {quote.change_pct !== null && (
        <span className={`tabular-nums ${quoteColorClass(quote.change_pct)}`}>
          {formatPct(quote.change_pct)}
        </span>
      )}
      {quote.stale && (
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400" title="行情快照可能非实时" />
      )}
    </button>
  );
}

function DigestEntryRow({
  entry,
  borderClass,
  onOpenItem,
}: {
  entry: DigestEntry;
  borderClass: string;
  onOpenItem: (itemId: string) => void;
}): ReactNode {
  const companies = entry.target_entity_names.length > 1
    ? entry.target_entity_names.join(" / ")
    : entry.target_entity_name;

  // 外层为非交互容器：打开详情的按钮与原文锚点是相互独立的兄弟节点，避免 <button> 内嵌 <a>
  return (
    <div
      className={`w-full text-left rounded-lg border border-gray-100 border-l-4 ${borderClass} bg-gray-50/60 hover:bg-gray-50 px-3 py-2.5 transition-colors`}
    >
      <button
        type="button"
        onClick={() => onOpenItem(entry.item_id)}
        className="w-full text-left cursor-pointer"
        data-testid="digest-entry-open"
      >
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="font-semibold text-gray-900">{companies}</span>
        {entry.quote && entry.quote.change_pct !== null && (
          <span className={`font-medium tabular-nums ${quoteColorClass(entry.quote.change_pct)}`}>
            {formatPct(entry.quote.change_pct)}
          </span>
        )}
        {entry.kind === "indirect" && entry.alert_meta?.actor_entity_name && (
          <span className="text-violet-700 font-medium">← {entry.alert_meta.actor_entity_name}</span>
        )}
        <Badge tone={entry.kind === "indirect" ? "violet" : entry.signal_level === "high" ? "red" : "blue"}>
          {eventTypeLabel(entry.event_type)}
        </Badge>
        {entry.kind === "indirect" && <Badge tone="amber">潜在影响</Badge>}
        {entry.quiet_deferred && <Badge tone="amber">夜间静默并入</Badge>}
      </div>
      {entry.kind === "indirect" && entry.alert_meta ? (
        <div className="mt-1 space-y-0.5 text-xs leading-relaxed">
          <p className="text-gray-800 line-clamp-2">{entry.alert_meta.who_happened}</p>
          <p className="text-[11px] text-violet-700 line-clamp-1">{entry.alert_meta.relation_basis}</p>
        </div>
      ) : (
        <>
          <p className="text-xs text-gray-700 mt-1 line-clamp-2 leading-relaxed">{entry.summary}</p>
          {entry.kind === "indirect" && entry.relevance_reason && (
            <p className="text-[11px] text-violet-700 mt-1 line-clamp-1">{entry.relevance_reason}</p>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 text-[11px] text-gray-400">
        <span>
          {entry.event_time
            ? `${entry.event_time.slice(0, 16).replace("T", " ")}${entry.time_resolution && entry.time_resolution !== "exact" ? "（推断）" : ""}`
            : formatRelative(entry.sort_at)}
        </span>
        {entry.related_count > 0 && <span>· 已合并 {entry.related_count + 1} 条报道</span>}
      </div>
      </button>
      {/* 原文锚点：与打开详情的按钮互为兄弟；只有 http/https 绝对地址才生成 href */}
      <div className="mt-1 text-[11px] text-gray-400">
        <SourceLink url={entry.source_url} name={entry.source_name} />
      </div>
    </div>
  );
}

export interface TodayDigestCardProps {
  syncVersion: number;
  onOpenItem: (itemId: string) => void;
  onOpenCompany: (entityId: string) => void;
  onOpenSettings: () => void;
  onFilterHighOnly: () => void;
}

export function TodayDigestCard({
  syncVersion,
  onOpenItem,
  onOpenCompany,
  onOpenSettings,
  onFilterHighOnly,
}: TodayDigestCardProps): ReactNode {
  const [digest, setDigest] = useState<DigestResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(() => readStoredCollapsed() ?? false);
  const [userToggled, setUserToggled] = useState<boolean>(() => readStoredCollapsed() !== null);
  const [routineExpanded, setRoutineExpanded] = useState(false);

  const load = useCallback(async (options?: { silent?: boolean }) => {
    if (options?.silent) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await intelligenceApi.digest(24);
      setDigest(res);
      if (!userToggled) {
        setCollapsed(!res.has_effective_updates);
      }
    } catch (err) {
      setError(errorMessage(err, "今日速览加载失败"));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [userToggled]);

  useEffect(() => {
    void load({ silent: digest !== null });
  }, [syncVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleCollapse = useCallback(() => {
    setUserToggled(true);
    setCollapsed((prev) => {
      const next = !prev;
      writeStoredCollapsed(next);
      return next;
    });
  }, []);

  if (loading && !digest && !error) {
    return (
      <section className="bg-white border border-gray-200 rounded-xl px-4 py-3 shadow-sm flex items-center gap-2 text-xs text-gray-400">
        <Spinner className="w-3.5 h-3.5" />
        <span>正在汇总近 24 小时重点速览…</span>
      </section>
    );
  }

  if (error && !digest) {
    return (
      <section className="bg-white border border-amber-200 rounded-xl px-4 py-2.5 shadow-sm flex items-center justify-between gap-2 text-xs text-amber-800">
        <span>今日重点速览暂时不可用（{error}）</span>
        <button
          type="button"
          onClick={() => void load()}
          className="text-blue-600 hover:text-blue-800 font-medium whitespace-nowrap cursor-pointer"
        >
          重试
        </button>
      </section>
    );
  }

  if (!digest) return null;

  const { stats, highlights, indirect_clues: indirectClues, routine, quotes } = digest;
  const shownHighlights = highlights.slice(0, 5);
  const shownRoutine = highlights.length === 0 ? routine.slice(0, 3) : (routineExpanded ? routine.slice(0, 5) : []);

  return (
    <section className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
      {/* 顶栏 */}
      <div className="flex items-start sm:items-center justify-between gap-2 px-4 py-3">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={toggleCollapse}
          className="flex flex-wrap items-center gap-2 text-left min-w-0 flex-1 cursor-pointer"
        >
          <span className="text-sm font-semibold text-gray-900">今日重点速览</span>
          <span className="text-xs text-gray-400">近 {digest.window_hours} 小时</span>
          {digest.has_effective_updates ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {stats.high_count > 0 && <Badge tone="red">重点异动 {stats.high_count}</Badge>}
              {stats.indirect_count > 0 && <Badge tone="violet">间接线索 {stats.indirect_count}</Badge>}
              {stats.routine_count > 0 && <Badge tone="blue">常规动态 {stats.routine_count}</Badge>}
            </div>
          ) : (
            <Badge tone="gray">暂无新增有效情报</Badge>
          )}
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void load({ silent: true })}
            disabled={refreshing}
            title="刷新今日速览"
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 disabled:opacity-50 cursor-pointer"
          >
            {refreshing ? (
              <Spinner className="w-3.5 h-3.5" />
            ) : (
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            )}
          </button>
          <button
            type="button"
            aria-label={collapsed ? "展开今日重点速览" : "收起今日重点速览"}
            onClick={toggleCollapse}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 cursor-pointer"
          >
            <svg
              className={`w-4 h-4 transition-transform ${collapsed ? "" : "rotate-180"}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="border-t border-gray-100 px-4 py-3 space-y-3">
          {error && (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs text-amber-800">
              <span>刷新失败：{error}</span>
              <button type="button" onClick={() => void load({ silent: true })} className="underline cursor-pointer">
                重试
              </button>
            </div>
          )}

          {/* 关注股行情速览条 */}
          {quotes.length > 0 && (
            <div className="flex items-center gap-2 overflow-x-auto sm:flex-wrap pb-1 sm:pb-0">
              {quotes.map((q) => (
                <QuotePill key={q.entity_id} quote={q} onOpenCompany={onOpenCompany} />
              ))}
            </div>
          )}

          {!digest.has_effective_updates ? (
            <p className="text-xs text-gray-500 py-1">
              近 {digest.window_hours} 小时关注公司暂无新增有效情报
              {stats.filtered_low_count > 0 ? `（已自动过滤 ${stats.filtered_low_count} 条弱相关提及）` : ""}。
            </p>
          ) : (
            <>
              {/* 重点异动 */}
              {shownHighlights.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-red-700">重点异动（{highlights.length}）</h3>
                    {highlights.length > 5 && (
                      <button
                        type="button"
                        onClick={onFilterHighOnly}
                        className="text-xs text-blue-600 hover:text-blue-800 font-medium cursor-pointer"
                      >
                        仅看重点 →
                      </button>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {shownHighlights.map((entry) => (
                      <DigestEntryRow
                        key={entry.group_key}
                        entry={entry}
                        borderClass="border-l-red-500"
                        onOpenItem={onOpenItem}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* 间接关联线索 */}
              {indirectClues.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-violet-700">间接关联线索（{indirectClues.length}）</h3>
                  <div className="space-y-1.5">
                    {indirectClues.slice(0, 4).map((entry) => (
                      <DigestEntryRow
                        key={entry.group_key}
                        entry={entry}
                        borderClass="border-l-violet-500"
                        onOpenItem={onOpenItem}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* 常规动态简报 */}
              {routine.length > 0 && (
                <div className="space-y-1.5">
                  {highlights.length > 0 ? (
                    <div className="flex items-center justify-between gap-2 text-xs text-gray-600">
                      <span>另有 {routine.length} 条常规动态</span>
                      <button
                        type="button"
                        onClick={() => setRoutineExpanded((v) => !v)}
                        className="text-blue-600 hover:text-blue-800 font-medium cursor-pointer"
                      >
                        {routineExpanded ? "收起" : "展开简报"}
                      </button>
                    </div>
                  ) : (
                    <h3 className="text-xs font-semibold text-blue-700">常规动态（{routine.length}）</h3>
                  )}
                  {shownRoutine.length > 0 && (
                    <div className="space-y-1.5">
                      {shownRoutine.map((entry) => (
                        <DigestEntryRow
                          key={entry.group_key}
                          entry={entry}
                          borderClass="border-l-blue-400"
                          onOpenItem={onOpenItem}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {/* 底栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-gray-100 text-xs text-gray-400">
            <span>
              {stats.filtered_low_count > 0
                ? `已过滤 ${stats.filtered_low_count} 条弱相关提及`
                : digest.quotes_degraded
                  ? "部分行情暂不可用，不影响情报汇总"
                  : "与站外日报同一聚合与去重口径"}
            </span>
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-blue-600 hover:text-blue-800 font-medium whitespace-nowrap cursor-pointer"
            >
              配置日报推送 →
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
