import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { getMe } from "../api";
import { intelligenceApi, errorMessage } from "../intelligence/api";
import type { EntityCandidate, EntitySearchResponse } from "../intelligence/types";
import { useDebouncedValue } from "../intelligence/hooks";
import { resolutionPresentation } from "../intelligence/format";
import { Badge, Button, inputClass } from "../intelligence/components/ui";

/**
 * 新手引导页（注册后首次进入）。
 * 步骤：装到桌面 → 关注第一家公司（可跳过，情报模块开启时才出现）→ 怎么提问 → 额度说明。
 * 引导状态按账号记在 localStorage，避免同一浏览器切换账号时被误判为已看过。
 */
export function OnboardingPage() {
  const [step, setStep] = useState(0);
  const [userId, setUserId] = useState<string | null>(null);
  const [intelligenceOn, setIntelligenceOn] = useState(false);
  // 等 /me 返回后再渲染步骤：intelligenceOn 会改变步骤数量与文案，
  // 慢网络下若先渲染，用户已点"下一步"时当前屏会被替换。
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // /me 长时间不返回时按"模块未开启"继续，不让引导页卡住
    const fallback = window.setTimeout(() => setReady(true), 1500);
    getMe().then((me) => {
      if (!me) return;
      setUserId(me.user.id);
      if (me.intelligence_enabled === true) setIntelligenceOn(true);
    }).catch(() => { /* 未登录直接访问：按无账号处理 */ })
      .finally(() => {
        window.clearTimeout(fallback);
        setReady(true);
      });
    return () => window.clearTimeout(fallback);
  }, []);

  const finish = useCallback(() => {
    try {
      localStorage.setItem(userId ? `fin-trace-onboarded:${userId}` : "fin-trace-onboarded", "1");
    } catch {
      // localStorage 不可用也无妨，直接进 app
    }
    window.location.href = "/app";
  }, [userId]);

  const installStep = {
    icon: (
      <svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
      </svg>
    ),
    title: "装到桌面，像 App 一样用",
    desc: (
      <>
        <p>用 <strong>Chrome</strong> 打开本页面（不要在微信里直接打开）。</p>
        <p className="mt-2">点右上角 <strong>⋮ 菜单</strong> → 选 <strong>"添加到主屏幕"</strong>。</p>
        <p className="mt-2 text-xs text-gray-400">桌面会出现图标，点开即可全屏使用，无需每次输网址。</p>
      </>
    ),
  };

  const askStep = {
    icon: (
      <svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 3v-3z" />
      </svg>
    ),
    title: "怎么提问效果最好",
    desc: (
      <>
        <p>直接用自然语言描述你想了解的问题，例如：</p>
        <ul className="mt-2 space-y-1 text-xs text-gray-500 ml-1">
          <li>· "分析宁德时代的欧洲布局和台积电的关系"</li>
          <li>· "芯片管制对英伟达供应链的影响"</li>
          <li>· "某某公司的上下游集中度风险"</li>
        </ul>
        <p className="mt-2 text-xs text-gray-400">
          Agent 会在金融知识图谱上多跳推理，每一步都有据可查。一次探索通常需要 3-10 分钟。
          {intelligenceOn ? "从情报页点“深入调查”会先预填草稿，确认发送才开始。" : ""}
        </p>
      </>
    ),
  };

  const quotaStep = {
    icon: (
      <svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
    title: "额度说明",
    desc: (
      <>
        <p>每次发送调查消息消耗 <strong>1 次</strong>额度（跨会话累计）。</p>
        {intelligenceOn && <p className="mt-2">浏览情报、查看证据、收藏和生成草稿不扣次数。</p>}
        <p className="mt-2 text-xs text-gray-400">注：探索过程中锁屏或切后台不影响结果——回来会自动恢复进度，不会丢失。</p>
      </>
    ),
  };

  const steps: Array<typeof installStep | "follow"> = intelligenceOn
    ? [installStep, "follow", askStep, quotaStep]
    : [installStep, askStep, quotaStep];

  const current = steps[step];
  const isLast = step === steps.length - 1;
  const isFollow = current === "follow";

  if (!ready) return <div className="h-dvh bg-gray-50" />;

  return (
    <div className="h-dvh flex items-center justify-center bg-gray-50 px-4 py-6">
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 w-full max-w-sm p-6 sm:p-8 text-center">
        {/* 进度指示 */}
        <div className="flex justify-center gap-1.5 mb-6">
          {steps.map((_, i) => (
            <span
              key={i}
              className={`h-1.5 rounded-full transition-all ${i === step ? "w-6 bg-blue-600" : "w-1.5 bg-gray-300"}`}
            />
          ))}
        </div>

        {isFollow ? (
          <FollowStep onDone={() => setStep(step + 1)} onSkip={() => setStep(step + 1)} />
        ) : (
          <>
            <div className="flex justify-center mb-4">
              <div className="w-16 h-16 rounded-2xl bg-blue-50 flex items-center justify-center text-blue-600">
                {current.icon}
              </div>
            </div>
            <h2 className="text-base font-semibold text-gray-800 mb-3">{current.title}</h2>
            <div className="text-sm text-gray-600 text-left space-y-1 mb-6">{current.desc}</div>

            <div className="flex gap-2">
              {step > 0 && (
                <button
                  onClick={() => setStep(step - 1)}
                  className="flex-1 px-4 py-2.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 font-medium"
                >
                  上一步
                </button>
              )}
              {isLast ? (
                <button onClick={finish} className="flex-1 px-4 py-2.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-medium">
                  开始使用
                </button>
              ) : (
                <button onClick={() => setStep(step + 1)} className="flex-1 px-4 py-2.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-medium">
                  下一步
                </button>
              )}
            </div>
            {!isLast && (
              <button onClick={finish} className="mt-3 text-xs text-gray-400 hover:text-gray-600">
                跳过引导
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** 关注第一家公司：搜索 → 确认候选 → 关注；显示初始化状态，可跳过 */
function FollowStep({ onDone, onSkip }: { onDone: () => void; onSkip: () => void }): ReactNode {
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query.trim(), 350);
  const [search, setSearch] = useState<EntitySearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [watched, setWatched] = useState<EntityCandidate[]>([]);

  useEffect(() => {
    if (!debounced) { setSearch(null); setError(null); return; }
    let cancelled = false;
    setSearching(true);
    intelligenceApi.searchEntities(debounced)
      .then((result) => { if (!cancelled) { setSearch(result); setError(null); } })
      .catch((err) => { if (!cancelled) setError(errorMessage(err, "搜索失败")); })
      .finally(() => { if (!cancelled) setSearching(false); });
    return () => { cancelled = true; };
  }, [debounced]);

  const watch = useCallback(async (candidate: EntityCandidate) => {
    if (!candidate.subscribable) return;
    setBusyId(candidate.id);
    setError(null);
    try {
      await intelligenceApi.watch(candidate.id, search?.query);
      setWatched((prev) => prev.some((w) => w.id === candidate.id) ? prev : [...prev, candidate]);
      setQuery("");
      setSearch(null);
    } catch (err) {
      setError(errorMessage(err, "关注失败"));
    } finally {
      setBusyId(null);
    }
  }, [search]);

  return (
    <div className="text-left">
      <div className="flex justify-center mb-3">
        <div className="w-16 h-16 rounded-2xl bg-blue-50 flex items-center justify-center text-blue-600">
          <svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
          </svg>
        </div>
      </div>
      <h2 className="text-base font-semibold text-gray-800 mb-1">关注第一家公司</h2>
      <p className="text-xs text-gray-500 mb-4 leading-relaxed">关注后系统会定期同步事件，直接相关或沿已核验关系可能相关的线索会出现在情报页。首次建立档案需要几分钟，不用等它完成。</p>

      <div className="relative">
        <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
        </svg>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="输入公司全称或简称"
          className={`${inputClass} pl-9`}
          autoComplete="off"
        />
        {searching && <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">搜索中…</span>}
      </div>

      {error && <p className="text-xs text-red-600 mt-2">{error}</p>}

      {watched.length > 0 && (
        <p className="mt-3 rounded-lg bg-emerald-50 text-emerald-700 text-xs px-3 py-2">
          已关注 {watched.map((w) => w.name).join("、")}，正在建立档案。进入后可在「关注」页查看进度。
        </p>
      )}

      {search && !searching && (
        <div className="mt-3 max-h-56 overflow-y-auto space-y-2 pr-1">
          {search.message && (
            <p className={`text-xs rounded-lg px-3 py-2 ${search.ambiguous || search.degraded ? "bg-amber-50 text-amber-700" : "text-gray-500"}`}>{search.message}</p>
          )}
          {search.candidates.length === 0 && <p className="text-xs text-gray-400 px-1">未找到匹配的公司，请尝试全称。</p>}
          {search.candidates.map((candidate) => {
            const resolution = resolutionPresentation(candidate.resolution_status);
            const done = watched.some((w) => w.id === candidate.id);
            return (
              <div key={candidate.id} className="flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-800 truncate">{candidate.name}</p>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <Badge tone={resolution.tone}>{resolution.label}</Badge>
                    {!candidate.subscribable && <span className="text-[11px] text-gray-400">{resolution.hint}</span>}
                  </div>
                </div>
                <Button size="sm" variant={done ? "secondary" : "primary"} disabled={!candidate.subscribable || done} loading={busyId === candidate.id} onClick={() => watch(candidate)}>
                  {done ? "已关注" : "关注"}
                </Button>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex gap-2 mt-5">
        <button onClick={onSkip} className="flex-1 px-4 py-2.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 font-medium">
          跳过
        </button>
        <Button variant="primary" className="flex-1" onClick={onDone}>下一步</Button>
      </div>
    </div>
  );
}
