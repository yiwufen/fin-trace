// 批量粘贴导入自选股弹窗 — 两步流（粘贴解析 → 分类预览/歧义点选 → 部分成功反馈）
import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { intelligenceApi, errorMessage } from "../api";
import type { BatchAddResponse, BatchResolveItem, BatchResolveResponse } from "../types";
import { candidateCodeLabel, candidateFullName, candidateTitle, entityTypeLabel } from "../format";
import { Badge, Button } from "./ui";

export interface BatchImportModalProps {
  open: boolean;
  remainingQuota: number;
  limit: number;
  onClose: () => void;
  onCompleted: () => void;
}

type Step = "input" | "preview" | "result";

export function BatchImportModal({
  open,
  remainingQuota,
  limit,
  onClose,
  onCompleted,
}: BatchImportModalProps): ReactNode {
  const [step, setStep] = useState<Step>("input");
  const [rawText, setRawText] = useState("");
  const [resolving, setResolving] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<BatchResolveResponse | null>(null);
  // key: raw index -> entity_id (string) 或 null（不选）
  const [selectedMap, setSelectedMap] = useState<Map<number, { entity_id: string; query: string }>>(new Map());
  const [result, setResult] = useState<BatchAddResponse | null>(null);

  const resetAndClose = useCallback(() => {
    const hadAdded = (result?.added.length ?? 0) > 0;
    setStep("input");
    setRawText("");
    setError(null);
    setResolved(null);
    setSelectedMap(new Map());
    setResult(null);
    onClose();
    if (hadAdded) onCompleted();
  }, [onClose, onCompleted, result]);

  const handleResolve = useCallback(async () => {
    const text = rawText.trim();
    if (!text) {
      setError("请粘贴至少一家公司名称或股票代码");
      return;
    }
    setResolving(true);
    setError(null);
    try {
      const res = await intelligenceApi.batchResolveWatchlist(text);
      setResolved(res);
      const initial = new Map<number, { entity_id: string; query: string }>();
      res.items.forEach((item, idx) => {
        if (item.status === "matched" && item.matched_entity) {
          initial.set(idx, { entity_id: item.matched_entity.id, query: item.raw });
        }
      });
      setSelectedMap(initial);
      setStep("preview");
    } catch (err) {
      setError(errorMessage(err, "批量解析失败，请稍后重试"));
    } finally {
      setResolving(false);
    }
  }, [rawText]);

  const toggleMatched = useCallback((idx: number, item: BatchResolveItem) => {
    if (!item.matched_entity) return;
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(idx)) next.delete(idx);
      else next.set(idx, { entity_id: item.matched_entity!.id, query: item.raw });
      return next;
    });
  }, []);

  const pickAmbiguous = useCallback((idx: number, entityId: string | null, raw: string) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (!entityId) next.delete(idx);
      else next.set(idx, { entity_id: entityId, query: raw });
      return next;
    });
  }, []);

  const selectedItems = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ entity_id: string; query: string }> = [];
    for (const val of selectedMap.values()) {
      if (seen.has(val.entity_id)) continue;
      seen.add(val.entity_id);
      out.push(val);
    }
    return out;
  }, [selectedMap]);

  const effectiveQuota = resolved?.remaining_quota ?? remainingQuota;
  const exceedsQuota = selectedItems.length > effectiveQuota;

  const trimToQuota = useCallback(() => {
    if (effectiveQuota <= 0) {
      setSelectedMap(new Map());
      return;
    }
    setSelectedMap((prev) => {
      const next = new Map<number, { entity_id: string; query: string }>();
      const seen = new Set<string>();
      for (const [k, v] of prev.entries()) {
        if (seen.has(v.entity_id)) continue;
        seen.add(v.entity_id);
        next.set(k, v);
        if (next.size >= effectiveQuota) break;
      }
      return next;
    });
  }, [effectiveQuota]);

  const handleCommit = useCallback(async () => {
    if (selectedItems.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await intelligenceApi.batchAddWatchlist(selectedItems);
      setResult(res);
      setStep("result");
    } catch (err) {
      setError(errorMessage(err, "批量关注失败"));
    } finally {
      setSubmitting(false);
    }
  }, [selectedItems]);

  if (!open) return null;

  const matchedRows = (resolved?.items ?? []).map((item, idx) => ({ item, idx })).filter((x) => x.item.status === "matched");
  const ambiguousRows = (resolved?.items ?? []).map((item, idx) => ({ item, idx })).filter((x) => x.item.status === "ambiguous");
  const watchedRows = (resolved?.items ?? []).map((item, idx) => ({ item, idx })).filter((x) => x.item.status === "already_watched");
  const notFoundRows = (resolved?.items ?? []).map((item, idx) => ({ item, idx })).filter((x) => x.item.status === "not_found");

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="batch-import-title"
    >
      <div className="bg-white w-full sm:max-w-2xl max-h-[90vh] sm:max-h-[85vh] rounded-t-2xl sm:rounded-2xl shadow-xl flex flex-col overflow-hidden">
        {/* 顶栏 */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-gray-100 shrink-0">
          <div>
            <h3 id="batch-import-title" className="text-base font-semibold text-gray-900">批量导入自选股</h3>
            <p className="text-xs text-gray-400 mt-0.5">
              还可关注 {effectiveQuota} 家（上限 {limit} 家）
            </p>
          </div>
          <button
            type="button"
            onClick={resetAndClose}
            aria-label="关闭弹窗"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700 text-lg"
          >
            ×
          </button>
        </div>

        {/* 内容区（可滚动） */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-4">
          {error && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>
          )}

          {step === "input" && (
            <div className="space-y-3">
              <p className="text-xs text-gray-500 leading-relaxed">
                直接粘贴自选股清单，支持换行、逗号、顿号、分号或空格分隔，支持 A/H 股代码（如 600519.SH、00700.HK）或公司简称，单次最多解析 50 家。
              </p>
              <textarea
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                rows={7}
                placeholder={"例如：\n宁德时代, 比亚迪\n600519.SH 00700.HK\n1. 腾讯控股\n2. 贵州茅台"}
                className="w-full rounded-xl border border-gray-300 bg-white px-3.5 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <p className="text-[11px] text-gray-400">
                解析后将展示预览清单，遇到同名或相近候选需您手动点选确认，不会静默猜错。
              </p>
            </div>
          )}

          {step === "preview" && resolved && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600 bg-gray-50 rounded-lg px-3 py-2">
                <span>共解析 <strong>{resolved.total_parsed}</strong> 项</span>
                {resolved.duplicate_count > 0 && <span>· 去重 {resolved.duplicate_count} 项</span>}
                {resolved.truncated_count > 0 && (
                  <span className="text-amber-700">· 超出 50 条已截断 {resolved.truncated_count} 项</span>
                )}
              </div>

              {exceedsQuota && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  <span>已选 {selectedItems.length} 家，超过当前剩余名额（{effectiveQuota} 家）；直接提交将仅成功前 {effectiveQuota} 家。</span>
                  {effectiveQuota > 0 && (
                    <button
                      type="button"
                      onClick={trimToQuota}
                      className="font-medium text-blue-700 underline underline-offset-2 whitespace-nowrap"
                    >
                      只选前 {effectiveQuota} 家
                    </button>
                  )}
                </div>
              )}

              {/* 1. 可直接关注 */}
              {matchedRows.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-emerald-700">可直接关注（{matchedRows.length}）</h4>
                  <div className="space-y-1.5">
                    {matchedRows.map(({ item, idx }) => {
                      const checked = selectedMap.has(idx);
                      const ent = item.matched_entity!;
                      return (
                        <label
                          key={idx}
                          className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
                            checked ? "border-emerald-200 bg-emerald-50/40" : "border-gray-200"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMatched(idx, item)}
                            className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                          <div className="min-w-0 flex-1 text-xs">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {/* 与关注页同一展示规则：Sync 候选优先短名，下一行给全称与已校验证券代码 */}
                              <span className="font-medium text-gray-900">{candidateTitle(ent)}</span>
                              {item.raw !== ent.name && item.raw !== candidateTitle(ent) && (
                                <span className="text-gray-400">（输入：{item.raw}）</span>
                              )}
                              {ent.entity_type && <Badge tone="gray">{entityTypeLabel(ent.entity_type)}</Badge>}
                            </div>
                            {candidateFullName(ent) && <div className="text-gray-600 break-all">{candidateFullName(ent)}</div>}
                            {candidateCodeLabel(ent) && <div className="text-gray-500 font-mono">{candidateCodeLabel(ent)}</div>}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 2. 需手动确认 */}
              {ambiguousRows.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-amber-700">需手动确认（{ambiguousRows.length}）</h4>
                  <div className="space-y-2">
                    {ambiguousRows.map(({ item, idx }) => {
                      const chosenId = selectedMap.get(idx)?.entity_id ?? "";
                      return (
                        <div key={idx} className="rounded-lg border border-amber-200 bg-amber-50/30 p-3 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-medium text-gray-900">输入：「{item.raw}」</span>
                            <span className="text-amber-700">{item.reason ?? "请选择具体公司"}</span>
                          </div>
                          <div className="space-y-1.5">
                            {(item.candidates ?? []).map((cand) => (
                              <label key={cand.id} className="flex items-start gap-2 text-xs cursor-pointer py-0.5">
                                <input
                                  type="radio"
                                  name={`amb-${idx}`}
                                  checked={chosenId === cand.id}
                                  onChange={() => pickAmbiguous(idx, cand.id, item.raw)}
                                  className="mt-0.5 h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500"
                                />
                                <span className="text-gray-800">
                                  {candidateTitle(cand)}
                                  {candidateFullName(cand) && <span className="text-gray-500 ml-1">{candidateFullName(cand)}</span>}
                                  {candidateCodeLabel(cand) && <span className="text-gray-500 font-mono ml-1">{candidateCodeLabel(cand)}</span>}
                                  {cand.aliases.length > 0 && (
                                    <span className="text-gray-400 ml-1">（{cand.aliases.slice(0, 2).join("、")}）</span>
                                  )}
                                </span>
                              </label>
                            ))}
                            <label className="flex items-center gap-2 text-xs text-gray-400 cursor-pointer py-0.5">
                              <input
                                type="radio"
                                name={`amb-${idx}`}
                                checked={chosenId === ""}
                                onChange={() => pickAmbiguous(idx, null, item.raw)}
                                className="h-4 w-4 border-gray-300 text-gray-400"
                              />
                              <span>跳过此项</span>
                            </label>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 3. 已关注跳过 */}
              {watchedRows.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-xs font-semibold text-gray-500">已关注跳过（{watchedRows.length}）</h4>
                  <div className="flex flex-wrap gap-1.5">
                    {watchedRows.map(({ item, idx }) => (
                      <Badge key={idx} tone="green">{item.matched_entity?.name ?? item.raw}</Badge>
                    ))}
                  </div>
                </div>
              )}

              {/* 4. 未找到 */}
              {(notFoundRows.length > 0 || resolved.invalid_inputs.length > 0) && (
                <div className="space-y-1.5">
                  <h4 className="text-xs font-semibold text-gray-500">
                    未找到 / 无效输入（{notFoundRows.length + resolved.invalid_inputs.length}）
                  </h4>
                  <ul className="space-y-1 text-xs text-gray-500">
                    {notFoundRows.map(({ item, idx }) => (
                      <li key={idx}>「{item.raw}」— {item.reason ?? "未找到可关注的公司"}</li>
                    ))}
                    {resolved.invalid_inputs.map((inv, idx) => (
                      <li key={`inv-${idx}`}>「{inv}」— 词条过短或格式无效</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {step === "result" && result && (
            <div className="space-y-3">
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-4 text-sm text-emerald-900">
                <p className="font-semibold">
                  本次成功关注 {result.added.length} 家公司
                  {result.already_watched.length > 0 ? `，跳过已关注 ${result.already_watched.length} 家` : ""}
                  {result.failed.length > 0 ? `，未成功 ${result.failed.length} 家` : ""}
                </p>
                <p className="text-xs text-emerald-700 mt-1">
                  当前已关注 {result.count} / {result.limit} 家，新增公司将自动开启秒级事件同步。
                </p>
              </div>
              {result.added.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {result.added.map((entry) => (
                    <Badge key={entry.entity_id} tone="green">{entry.display_name || entry.canonical_name}</Badge>
                  ))}
                </div>
              )}
              {result.failed.length > 0 && (
                <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 space-y-1 text-xs text-amber-800">
                  <p className="font-medium">以下项目未能关注：</p>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {result.failed.map((f) => (
                      <li key={f.entity_id}>{f.error}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部操作栏（移动端适配安全区） */}
        <div className="px-4 sm:px-5 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] border-t border-gray-100 bg-gray-50/70 flex items-center justify-between gap-2 shrink-0">
          {step === "input" && (
            <>
              <Button variant="ghost" onClick={resetAndClose}>取消</Button>
              <Button variant="primary" loading={resolving} onClick={() => void handleResolve()}>
                解析清单
              </Button>
            </>
          )}
          {step === "preview" && (
            <>
              <Button variant="ghost" onClick={() => { setStep("input"); setError(null); }}>返回编辑</Button>
              <Button
                variant="primary"
                loading={submitting}
                disabled={selectedItems.length === 0}
                onClick={() => void handleCommit()}
              >
                确认关注（{selectedItems.length} 家）
              </Button>
            </>
          )}
          {step === "result" && (
            <>
              <span className="text-xs text-gray-400">可在关注列表查看实时同步进度</span>
              <Button variant="primary" onClick={resetAndClose}>完成</Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
