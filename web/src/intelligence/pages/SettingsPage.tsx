// 设置页 — 模块状态、提醒偏好、额度与账号
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import { accountLogout } from "../../api";
import type { IntelligenceStatus, WatchlistEntry, WatchlistResponse } from "../types";
import { watchLabel } from "../format";
import { Badge, Button, ErrorState, Loading, SectionTitle, Toggle } from "../components/ui";
import { useMe, useWorkspace } from "../../workspace/context";

export function SettingsPage(): ReactNode {
  const me = useMe();
  const { refreshMe } = useWorkspace();
  const [status, setStatus] = useState<IntelligenceStatus | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    intelligenceApi.status().then(setStatus).catch((err) => setError(errorMessage(err, "状态读取失败")));
    intelligenceApi.watchlist().then(setWatchlist).catch((err) => setError(errorMessage(err, "关注列表读取失败")));
  }, []);

  useEffect(() => { void refreshMe(); }, [refreshMe]);

  const patchSettings = useCallback(async (entry: WatchlistEntry, patch: Partial<WatchlistEntry["settings"]>) => {
    const previous = entry.settings;
    setWatchlist((prev) => prev ? { ...prev, items: prev.items.map((w) => w.entity_id === entry.entity_id ? { ...w, settings: { ...w.settings, ...patch } } : w) } : prev);
    try {
      await intelligenceApi.patchWatch(entry.entity_id, patch);
    } catch (err) {
      setWatchlist((prev) => prev ? { ...prev, items: prev.items.map((w) => w.entity_id === entry.entity_id ? { ...w, settings: previous } : w) } : prev);
      setError(errorMessage(err, "偏好保存失败"));
    }
  }, []);

  const logout = useCallback(async () => {
    if (!window.confirm("确认登出？")) return;
    setLoggingOut(true);
    try {
      await accountLogout();
      window.location.href = "/login";
    } finally {
      setLoggingOut(false);
    }
  }, []);

  const user = me.user;
  const indirectOn = status ? status.indirect_enabled : me.intelligence_indirect !== false;

  return (
    <div className="max-w-3xl mx-auto px-4 md:px-6 py-4 md:py-6 space-y-5">
      {error && <ErrorState message={error} onRetry={() => window.location.reload()} />}

      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle>账号与额度</SectionTitle>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div><dt className="text-xs text-gray-400">邮箱</dt><dd className="text-gray-800 break-all">{user.email}</dd></div>
          <div><dt className="text-xs text-gray-400">昵称</dt><dd className="text-gray-800">{user.display_name || "—"}</dd></div>
          <div><dt className="text-xs text-gray-400">调查额度</dt><dd className="text-gray-800">剩余 {user.remaining} 次 / 共 {user.usage_limit} 次</dd></div>
          <div><dt className="text-xs text-gray-400">已用</dt><dd className="text-gray-800">{user.usage_count} 次</dd></div>
        </dl>
        <p className="text-xs text-gray-400 mt-3">浏览情报、查看证据、收藏和生成调查草稿都不扣次数；确认发送调查后才计 1 次。</p>
        <div className="mt-4 pt-3 border-t border-gray-100 flex justify-end">
          <Button variant="danger" loading={loggingOut} onClick={() => void logout()}>登出</Button>
        </div>
      </section>

      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle extra={status ? <Badge tone={status.available ? "green" : "gray"}>{status.available ? "运行中" : "不可用"}</Badge> : undefined}>情报模块</SectionTitle>
        {!status ? <Loading /> : (
          <div className="text-sm space-y-2">
            <p className="text-gray-600">
              直接事件同步周期 {status.sync?.direct_interval_hours ?? "—"} 小时；关联公司 {status.sync?.indirect_interval_hours ?? "—"} 小时；
              每人最多关注 {status.limits?.watchlist_per_user ?? "—"} 家。
            </p>
            <p className="text-gray-600">
              间接关联提醒：<Badge tone={indirectOn ? "green" : "gray"}>{indirectOn ? "已开启" : "未开启"}</Badge>
              <span className="text-gray-400 ml-1">只沿已核验的一层关系生成线索，并明确标注尚未证实影响</span>
            </p>
            {status.message && <p className="text-gray-500">{status.message}</p>}
            <p className="text-xs text-gray-400">数据来自知识图谱缓存；上游未提供原文链接时只能核对图谱记录，不能视为完整覆盖。</p>
          </div>
        )}
      </section>

      <section className="bg-white border border-gray-200 rounded-xl p-4 sm:p-5 shadow-sm">
        <SectionTitle>提醒偏好</SectionTitle>
        {!watchlist ? <Loading /> : watchlist.items.length === 0 ? (
          <p className="text-xs text-gray-400">还没有关注公司。</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {watchlist.items.map((entry) => (
              <li key={entry.entity_id} className="flex flex-wrap items-center gap-4 py-2.5">
                <span className="text-sm text-gray-800 flex-1 min-w-0 truncate">{watchLabel(entry)}</span>
                <label className="flex items-center gap-2 text-xs text-gray-600">
                  <Toggle checked={entry.settings.notify_direct} onChange={(v) => void patchSettings(entry, { notify_direct: v })} label="直接提醒" />
                  直接
                </label>
                <label className={`flex items-center gap-2 text-xs ${indirectOn ? "text-gray-600" : "text-gray-300"}`}>
                  <Toggle checked={entry.settings.notify_indirect && indirectOn} disabled={!indirectOn} onChange={(v) => void patchSettings(entry, { notify_indirect: v })} label="间接提醒" />
                  间接
                </label>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
