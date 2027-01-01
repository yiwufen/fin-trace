import { recoverTurn, watchHandshake, sendTurn, stopTurn, releaseDelivery, type ChatDelivery, type SendFailure } from "../chat-send";
import { lazy, Suspense, useState, useCallback, useRef, useEffect, forwardRef, useImperativeHandle, useMemo } from "react";
import type {
  ChatMessage, ChatContentBlock, TurnSegment,
  StepEvent, ToolStartEvent, ToolResultEvent, ReportRef,
} from "../types";
import {
  getMe,
  listUserSessions, createUserSession, getUserSessionMessages, deleteUserSessionApi, renameUserSession,
  getUserSessionStatus, sendUserChat, cancelUserChat, createUserSSEConnection,
  archiveUserSession, restoreUserSession,
  type AccountUser, type UserSessionSummary,
} from "../api";
import { intelligenceApi } from "../intelligence/api";
import { watchLabel } from "../intelligence/format";
import { useWorkspace } from "../workspace/context";
import { UserSessionList, type SessionListActions } from "./UserSessionList";
import { turnStartedAt, classifyTurnOutcome, shouldNotifyTurn, TurnNotifyLedger, announceTurnComplete, type TurnOutcome } from "../turn-progress";
// 聊天区按需加载：它带 Markdown 渲染与调查工作台，分块约 200 kB。只在聊天路由首次显示时下载，
// 之后保持挂载（外壳隐藏而非卸载），工作台弹层与追问草稿的状态都不丢。
const ChatView = lazy(() => import("./ChatView").then((m) => ({ default: m.ChatView })));

/**
 * 用户会话界面（登录后访问 /app）。
 * #74 起嵌入常驻外壳（Shell）的内容区：不再自带 h-dvh 与移动端顶栏，主导航由外壳常驻提供。
 *   - 用户信息（email、剩余额度）从 getMe 获取
 *   - 会话 CRUD 用 listUserSessions/createUserSession 等
 *   - SSE/chat/status 复用断线恢复逻辑
 *   - 会话列表支持搜索、重命名、归档 / 恢复
 *   - 长调查显示阶段进度与耗时，终态提醒一次
 */
export interface UserAppHandle {
  /** 从情报生成调查草稿（新建会话、预填输入框、不自动发送） */
  startResearch: (draft: string, title?: string) => Promise<void>;
  /** 打开移动端会话抽屉 */
  openSidebar: () => void;
  /** 把追问回填到指定会话的输入框并切到该会话（归档会话先恢复） */
  fillDraft: (sessionId: string, prompt: string) => Promise<void>;
}

interface Props {
  /** 深链 /app/research/:id 指定的会话 */
  requestedSessionId?: string | null;
  /** 活跃会话变化（仅聊天路由下由外壳同步地址栏） */
  /** 活动会话变化；null 表示没有活动会话（最后一个会话被归档 / 删除后不再自动新建） */
  onSessionChange?: (sessionId: string | null) => void;
  /** 情报工作空间开启时，在会话栏提供"返回情报"入口 */
  workspaceBack?: { label: string; onClick: () => void };
  /** 当前是否处于聊天路由。首次为 true 时才加载并挂载聊天区，之后保持挂载 */
  active: boolean;
  /** 抽屉关闭时通知外壳（移动端） */
  onDrawerClose?: () => void;
}

interface SessionData extends ChatDelivery {
  segments: TurnSegment[];
  reconnecting: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  /** 本轮起点 / 终态时间：耗时显示用；重放和切页不重置 */
  startedAt: number | null;
  finishedAt: number | null;
  /** 本轮由本客户端发起（提醒只对跟踪中的调查） */
  tracked: boolean;
  /** 上一轮结局（终态行显示用）：完成 / 部分 / 失败 / 取消 / 无调查；新一轮发送时清空 */
  outcome: TurnOutcome | null;
}

export const UserApp = forwardRef<UserAppHandle, Props>(function UserApp({ requestedSessionId, onSessionChange, workspaceBack, active, onDrawerClose }: Props, ref) {
  const [user, setUser] = useState<AccountUser | null>(null);
  const [sessions, setSessions] = useState<UserSessionSummary[]>([]);
  const [archived, setArchived] = useState<UserSessionSummary[] | null>(null);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [creating, setCreating] = useState(false);

  // 每会话状态 — source of truth
  const sessionsRef = useRef<Map<string, SessionData>>(new Map());
  const activeIdRef = useRef<string | null>(null);
  const notifyLedger = useMemo(() => new TurnNotifyLedger(typeof sessionStorage !== "undefined" ? sessionStorage : null), []);
  const { openReport } = useWorkspace();
  // 供稳定回调读取的最新状态（不进入依赖数组）
  const userRef = useRef<AccountUser | null>(null);
  const sessionsStateRef = useRef<UserSessionSummary[]>([]);
  useEffect(() => { userRef.current = user; }, [user]);
  useEffect(() => { sessionsStateRef.current = sessions; }, [sessions]);

  const [sidebarOpen, setSidebarOpen] = useState(false);

  // 视图状态
  const [viewMessages, setViewMessages] = useState<ChatMessage[]>([]);
  const [viewProcessing, setViewProcessing] = useState(false);
  const [viewSegments, setViewSegments] = useState<TurnSegment[]>([]);
  const [viewTurn, setViewTurn] = useState<{ startedAt: number | null; finishedAt: number | null }>({ startedAt: null, finishedAt: null });
  const [viewOutcome, setViewOutcome] = useState<TurnOutcome | null>(null);
  const [reconnectingBanner, setReconnectingBanner] = useState(false);
  const [failure, setFailure] = useState<SendFailure>();
  // 来自情报页的调查草稿：只预填输入框，确认发送才扣次数
  const [externalDraft, setExternalDraft] = useState("");
  const consumeExternalDraft = useCallback(() => setExternalDraft(""), []);
  // 已关注公司名：进入聊天路由时刷新，用于生成聊天空态的场景卡片（未开启情报模块或失败时保留兜底示例）
  const [watchedCompanies, setWatchedCompanies] = useState<string[]>([]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    intelligenceApi.watchlist()
      .then((result) => {
        if (cancelled) return;
        setWatchedCompanies(result.items.map((entry) => watchLabel(entry)));
      })
      .catch(() => { /* 情报模块未开启或请求失败：使用通用示例 */ });
    return () => { cancelled = true; };
  }, [active]);

  function createSessionData(): SessionData {
    return { messages: [], isProcessing: false, segments: [], es: null, reconnecting: false, reconnectTimer: null, startedAt: null, finishedAt: null, tracked: false, outcome: null };
  }

  const syncView = useCallback((sessionId: string) => {
    if (activeIdRef.current !== sessionId) return;
    const data = sessionsRef.current.get(sessionId);
    if (!data) return;
    setFailure(data.failure);
    setViewMessages([...data.messages]);
    setViewProcessing(data.isProcessing);
    setViewSegments([...data.segments]);
    setViewTurn({ startedAt: data.startedAt, finishedAt: data.finishedAt });
    setViewOutcome(data.outcome);
    setReconnectingBanner(!!data.reconnecting);
  }, []);

  const refreshUser = useCallback(async () => {
    const me = await getMe();
    if (me) {
      setUser(me.user);
      setSessions(me.sessions);
    }
  }, []);

  const loadArchived = useCallback(async () => {
    setArchivedLoading(true);
    try {
      setArchived(await listUserSessions(true));
    } catch {
      setArchived([]);
    } finally {
      setArchivedLoading(false);
    }
  }, []);

  // ─── 完成 turn ───
  // 依赖必须保持稳定：finishTurn → connectSSE → 初次加载 effect，若依赖 user / sessions 状态，
  // 初始化期间的 setUser / setSessions 会取消并重跑加载，聊天路由永远停在「加载中」。
  const finishTurn = useCallback((sessionId: string) => {
    const d = sessionsRef.current.get(sessionId);
    if (!d) return;
    // releaseDelivery 会清掉 turnId / tracked：先记下本轮标识，结局判定与提醒去重都要用
    const turnId = d.turnId;
    const tracked = d.tracked;
    releaseDelivery(d);
    if (d.reconnectTimer) { clearTimeout(d.reconnectTimer); d.reconnectTimer = null; }
    d.isProcessing = false;
    d.reconnecting = false;
    d.segments = [];
    if (d.startedAt !== null && d.finishedAt === null) d.finishedAt = Date.now();
    // 结局按持久化结果判定，供终态行（冻结耗时）与提醒共用
    d.outcome = turnId ? classifyTurnOutcome(d.messages, turnId) : null;
    syncView(sessionId);
    // 终态提醒：只对本次跟踪、成功或部分完成的调查；按用户 / 会话 / 轮次去重
    if (tracked && turnId && d.outcome) {
      const outcome = d.outcome;
      if (shouldNotifyTurn(outcome, tracked) && notifyLedger.claim(TurnNotifyLedger.key(userRef.current?.id ?? null, sessionId, turnId))) {
        announceTurnComplete({ sessionId, turnId, outcome, title: sessionsStateRef.current.find((s) => s.id === sessionId)?.title ?? "调查" });
      }
    }
    d.tracked = false;
    if (d.failure) return;
    refreshUser();
    listUserSessions().then(setSessions).catch(() => {});
  }, [syncView, refreshUser, notifyLedger]);

  // ─── 从 segments 构建最终 ChatMessage[]（兜底：后端权威 payload 缺失时）───
  const buildFinalMessage = useCallback((sessionId: string) => {
    const d = sessionsRef.current.get(sessionId);
    if (!d || !d.isProcessing) return;

    const segs = d.segments;
    if (segs.length === 0) return;

    const assistantBlocks: ChatContentBlock[] = [];
    const toolResultBlocks: { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }[] = [];

    for (const seg of segs) {
      if (seg.type === "text") {
        if (seg.text) assistantBlocks.push({ type: "text", text: seg.text });
      } else {
        assistantBlocks.push({ type: "tool_use", id: seg.tool_use_id, name: seg.tool_name, input: seg.args });
        if (seg.result) {
          toolResultBlocks.push({ type: "tool_result", tool_use_id: seg.tool_use_id, content: JSON.stringify(seg.result) });
        } else if (seg.status === "error") {
          toolResultBlocks.push({ type: "tool_result", tool_use_id: seg.tool_use_id, content: seg.error ?? "探索失败", is_error: true });
        }
      }
    }

    if (assistantBlocks.length > 0) {
      d.messages.push({ role: "assistant", content: assistantBlocks, created_at: new Date().toISOString() });
    }
    if (toolResultBlocks.length > 0) {
      d.messages.push({ role: "user", content: toolResultBlocks, created_at: new Date().toISOString() });
    }
  }, []);

  // ─── SSE 连接工厂 ───
  const finishStopped = useCallback((sessionId: string) => {
    const d = sessionsRef.current.get(sessionId);
    if (!d?.isProcessing) return;
    d.segments = d.segments.map((s) =>
      s.type === "tool" && s.status === "running" ? { ...s, status: "error", error: "已停止调查" } : s
    );
    buildFinalMessage(sessionId);
    d.messages.push({ role: "assistant", content: "已停止调查", created_at: new Date().toISOString() });
    finishTurn(sessionId);
  }, [buildFinalMessage, finishTurn]);

  const connectSSE = useCallback((sessionId: string, sending?: string): EventSource => {
    const target = sending ?? sessionsRef.current.get(sessionId)?.turnId;
    if (!target) throw new Error("缺少调查轮次");
    // 把 step / finalize 事件追加到对应调查工具的步骤列表（找不到工具时忽略）
    const appendStep = (sid: string, ev: StepEvent) => {
      const d = sessionsRef.current.get(sid);
      const tid = ev.tool_use_id;
      if (!d || !tid) return;
      d.segments = d.segments.map((s) => {
        if (s.type === "tool" && s.tool_use_id === tid) {
          return { ...s, steps: [...s.steps, ev] };
        }
        return s;
      });
      syncView(sid);
    };
    const es = createUserSSEConnection(sessionId, {
      onTextDelta: (t) => {
        const d = sessionsRef.current.get(sessionId);
        if (!d) return;
        const segs = d.segments;
        const last = segs[segs.length - 1];
        if (last && last.type === "text") {
          last.text += t;
        } else {
          segs.push({ type: "text", text: t, streaming: true });
        }
        syncView(sessionId);
      },
      onToolStart: (e) => {
        const d = sessionsRef.current.get(sessionId);
        if (!d) return;
        const segs = d.segments;
        const last = segs[segs.length - 1];
        if (last && last.type === "text") last.streaming = false;
        const ev = e as ToolStartEvent;
        segs.push({ type: "tool", tool_use_id: ev.tool_use_id, tool_name: ev.tool_name, args: ev.args, steps: [], result: null, status: "running" });
        syncView(sessionId);
      },
      onToolResult: (e) => {
        const d = sessionsRef.current.get(sessionId);
        if (!d) return;
        const ev = e as ToolResultEvent;
        const tid = ev.tool_use_id;
        if (!tid) return;
        d.segments = d.segments.map((s) => {
          if (s.type === "tool" && s.tool_use_id === tid) {
            if (ev.result) return { ...s, result: ev.result, status: "completed" as const };
            if (ev.is_error) return { ...s, status: "error" as const, error: ev.error };
          }
          return s;
        });
        syncView(sessionId);
      },
      onStep: (e) => appendStep(sessionId, e as StepEvent),
      // finalize 与 step 同形（带 tool_use_id / phase）：也落到对应工具的 steps，进度条才能进入"整理与校验"
      onFinalize: (e) => appendStep(sessionId, e as StepEvent),
      onCancelled: () => finishStopped(sessionId),
      onMessageComplete: (payload) => {
        const d = sessionsRef.current.get(sessionId);
        if (d) {
          // 后端权威：优先采用 payload.messages，避免 segments 重建在
          // text_delta 丢失（DeepSeek 空响应 / SSE 断线 buffer 截断）时为空
          if (payload?.messages && payload.messages.length > 0) {
            d.messages.push(...payload.messages);
          } else {
            buildFinalMessage(sessionId);
          }
        }
        finishTurn(sessionId);
      },
      onError: (error, kind) => {
        const d = sessionsRef.current.get(sessionId);
        if (!d) return;
        // LLM 故障：展示「当前模型不可用 + 可读原因」，不拼接原始 SDK 报错
        const text = kind
          ? `当前模型不可用：${error.replace(/^当前模型不可用：/, "")}`
          : `处理出错：${error}`;
        const errMsg: ChatMessage = { role: "assistant", content: text, created_at: new Date().toISOString() };
        buildFinalMessage(sessionId);
        d.messages.push(errMsg);
        // turn 结束：清除处理中状态，恢复输入框
        finishTurn(sessionId);
        syncView(sessionId);
        refreshUser();
      },
      onConnectionLost: () => {
        const d = sessionsRef.current.get(sessionId);
        if (!d || !d.isProcessing) return;
        if (d.send && !d.send.pending) return; // 建连失败由 prepareSend 回填草稿
        if (d.es) { d.es.close(); d.es = null; }
        d.reconnecting = true;
        syncView(sessionId);
        const scheduleRecover = (attempt: number) => {
          if (attempt >= 3) {
            recoverRef.current?.(sessionId);
            return;
          }
          const delay = 5000 * Math.pow(2, attempt);
          d.reconnectTimer = setTimeout(() => {
            const cur = sessionsRef.current.get(sessionId);
            if (!cur || !cur.isProcessing) return;
            recoverRef.current?.(sessionId);
          }, delay);
        };
        scheduleRecover(0);
      },
    }, target);
    watchHandshake(es, sending, () => sessionsRef.current.get(sessionId), () => recoverRef.current?.(sessionId));
    return es;
  }, [syncView, refreshUser, buildFinalMessage, finishTurn, finishStopped]);

  // ─── 断线恢复 ───
  const recoverRef = useRef<((sessionId: string) => void) | null>(null);

  const attemptRecover = useCallback(async (sessionId: string) => {
    const d = sessionsRef.current.get(sessionId);
    if (!d || !d.isProcessing) return;
    await recoverTurn(d,
      () => getUserSessionStatus(sessionId),
      async () => (await getUserSessionMessages(sessionId))?.messages ?? [],
      () => {
        d.reconnecting = true;
        if (d.reconnectTimer) { clearTimeout(d.reconnectTimer); d.reconnectTimer = null; }
        d.segments = [];
        d.es = connectSSE(sessionId);
        syncView(sessionId);
      },
      () => finishTurn(sessionId),
    );
  }, [connectSSE, syncView, finishTurn]);

  useEffect(() => { recoverRef.current = attemptRecover; }, [attemptRecover]);

  // visibilitychange 恢复
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const id = activeIdRef.current;
      if (!id) return;
      const d = sessionsRef.current.get(id);
      if (!d || !d.isProcessing) return;
      if (d.es && d.es.readyState !== EventSource.CLOSED) return;
      attemptRecover(id);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [attemptRecover]);

  // ─── 初次加载 ───
  // 只跑一次：初始化本身会写 user / sessions 状态，若把这些状态（或依赖它们的回调）放进依赖，
  // 清理函数会在加载完成前取消本次初始化并重跑，聊天路由永远停在「加载中」。
  const connectSSERef = useRef(connectSSE);
  useEffect(() => { connectSSERef.current = connectSSE; }, [connectSSE]);
  const loadedRef = useRef(false);
  // 初始化完成前收到的「用此公司发起调查」：先记下草稿，初始化后再建会话并回填，避免被初始化覆盖
  const pendingResearchRef = useRef<{ draft: string; title?: string } | null>(null);
  const runStartResearchRef = useRef<(draft: string, title?: string) => Promise<void>>(async () => {});
  useEffect(() => {
    let cancelled = false;
    async function init() {
      const me = await getMe();
      if (cancelled) return;
      if (!me) { window.location.href = "/login"; return; }
      setUser(me.user);

      // 活动会话为空就是空态：不再自动新建会话，由用户点击「新会话」或从情报页发起调查时创建
      const list = me.sessions;
      if (cancelled) return;
      setSessions(list);

      await Promise.all(list.map(async (s) => {
        try {
          const res = await getUserSessionMessages(s.id);
          const data = createSessionData();
          data.messages = res.messages;
          sessionsRef.current.set(s.id, data);
          if (res.processing && res.turn_id) {
            data.turnId = res.turn_id;
            data.isProcessing = true;
            // 耗时从本轮已落盘的提问开始连续计算，刷新不重置
            data.startedAt = turnStartedAt(res.messages, res.turn_id);
            data.es = connectSSERef.current(s.id);
          }
        } catch {
          sessionsRef.current.set(s.id, createSessionData());
        }
      }));
      if (cancelled) return;
      const firstId = list[0]?.id ?? null;
      activeIdRef.current = firstId;
      setActiveSessionId(firstId);
      if (firstId) syncView(firstId);
      setLoaded(true);
      loadedRef.current = true;
      const pending = pendingResearchRef.current;
      pendingResearchRef.current = null;
      if (pending) await runStartResearchRef.current(pending.draft, pending.title);
    }
    void init();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时初始化一次（见上）
  }, [syncView]);

  // ─── 发送消息 ───
  const handleSend = useCallback((text: string, retryId?: string) => {
    const sessionId = activeIdRef.current;
    if (!sessionId) return;
    let data = sessionsRef.current.get(sessionId);
    if (!data) {
      data = createSessionData();
      sessionsRef.current.set(sessionId, data);
    }
    if (data.isProcessing) return;

    data.isProcessing = true;
    data.reconnecting = false;
    data.segments = [];
    data.tracked = true;
    data.startedAt = Date.now();
    data.finishedAt = null;
    data.outcome = null;

    sendTurn(data, text,
      (turn) => connectSSE(sessionId, turn),
      (turn, signal, requestId) => sendUserChat(sessionId, text.trim(), turn, signal, requestId),
      () => finishTurn(sessionId),
      (turn) => cancelUserChat(sessionId, turn),
      retryId,
    );
    syncView(sessionId);
  }, [connectSSE, syncView, finishTurn]);

  const handleStop = useCallback(() => {
    const sessionId = activeIdRef.current;
    if (!sessionId) return;
    const data = sessionsRef.current.get(sessionId);
    if (!data) return;
    void stopTurn(data,
      (turn) => cancelUserChat(sessionId, turn),
      () => finishStopped(sessionId),
      () => syncView(sessionId),
    );
  }, [finishStopped, syncView]);

  // ─── 会话切换 ───
  const switchToSession = useCallback(async (sessionId: string) => {
    activeIdRef.current = sessionId;
    setActiveSessionId(sessionId);
    setSidebarOpen(false);
    onDrawerClose?.();
    onSessionChange?.(sessionId);

    let data = sessionsRef.current.get(sessionId);
    if (!data) {
      data = createSessionData();
      sessionsRef.current.set(sessionId, data);
      try {
        const res = await getUserSessionMessages(sessionId);
        data.messages = res.messages;
        if (res.processing && res.turn_id && !data.isProcessing) {
          data.turnId = res.turn_id;
          data.isProcessing = true;
          data.startedAt = turnStartedAt(res.messages, res.turn_id);
          data.es = connectSSE(sessionId);
        }
      } catch { /* ignore */ }
    } else {
      const sseBroken = !data.es || data.es.readyState === EventSource.CLOSED;
      if (sseBroken && data.isProcessing) {
        void attemptRecover(sessionId);
      } else if (sseBroken) {
        try {
          const generation = data.generation;
          const status = await getUserSessionStatus(sessionId);
          if (generation !== data.generation) return;
          if (status.running && status.turn_id && !data.isProcessing) {
            data.turnId = status.turn_id;
            data.isProcessing = true;
            data.segments = [];
            data.startedAt = turnStartedAt(data.messages, status.turn_id);
            data.es = connectSSE(sessionId);
          }
        } catch { /* ignore */ }
      }
    }
    syncView(sessionId);
  }, [connectSSE, syncView, attemptRecover, onSessionChange, onDrawerClose]);

  // ─── 会话操作 ───
  const handleCreateSession = useCallback(async () => {
    setCreating(true);
    try {
      const s = await createUserSession();
      sessionsRef.current.set(s.id, createSessionData());
      setSessions((prev) => [...prev, {
        id: s.id, title: s.title, created_at: s.created_at, updated_at: s.created_at, message_count: 0,
      }]);
      await switchToSession(s.id);
    } catch (err) {
      console.error("[user] create session:", err);
    } finally {
      setCreating(false);
    }
  }, [switchToSession]);

  const handleRename = useCallback(async (sessionId: string, title: string): Promise<boolean> => {
    try {
      await renameUserSession(sessionId, title);
      setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, title } : s)));
      setArchived((prev) => prev?.map((s) => (s.id === sessionId ? { ...s, title } : s)) ?? prev);
      return true;
    } catch {
      return false;
    }
  }, []);

  /** 没有活动会话时的显式空态：不自动新建，等用户点「新会话」或从情报页发起调查 */
  const clearActiveSession = useCallback(async () => {
    activeIdRef.current = null;
    setActiveSessionId(null);
    setFailure(undefined);
    setViewMessages([]);
    setViewProcessing(false);
    setViewSegments([]);
    setViewTurn({ startedAt: null, finishedAt: null });
    setViewOutcome(null);
    setReconnectingBanner(false);
    onSessionChange?.(null);
  }, [onSessionChange]);

  const handleArchive = useCallback(async (sessionId: string) => {
    await archiveUserSession(sessionId);
    setArchived(null); // 归档列表下次打开时重新读取
    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);
    if (activeIdRef.current === sessionId) {
      // 归档当前会话：切到下一个活动会话；没有则停在空态，不再自动新建
      if (remaining.length > 0) await switchToSession(remaining[0].id);
      else await clearActiveSession();
    }
  }, [sessions, switchToSession, clearActiveSession]);

  const handleRestore = useCallback(async (sessionId: string) => {
    await restoreUserSession(sessionId);
    setArchived((prev) => prev?.filter((s) => s.id !== sessionId) ?? prev);
    const list = await listUserSessions();
    setSessions(list);
  }, []);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    if (!confirm("确认删除此会话？对话记录将无法恢复，已分享的链接也会失效。")) return;
    try {
      const d = sessionsRef.current.get(sessionId);
      if (d) releaseDelivery(d);
      if (d?.reconnectTimer) clearTimeout(d.reconnectTimer);
      sessionsRef.current.delete(sessionId);
      await deleteUserSessionApi(sessionId);
      const remaining = sessions.filter((s) => s.id !== sessionId);
      setSessions(remaining);
      if (activeIdRef.current === sessionId) {
        if (remaining.length > 0) await switchToSession(remaining[0].id);
        else await clearActiveSession();
      }
    } catch (err) {
      console.error("[user] delete session:", err);
    }
  }, [sessions, switchToSession, clearActiveSession]);

  const listActions = useMemo<SessionListActions>(() => ({
    onSelect: (id) => { if (id !== activeSessionId) void switchToSession(id); },
    onCreate: () => void handleCreateSession(),
    onRename: handleRename,
    onArchive: handleArchive,
    onRestore: handleRestore,
    onDelete: handleDeleteSession,
  }), [activeSessionId, switchToSession, handleCreateSession, handleRename, handleArchive, handleRestore, handleDeleteSession]);

  // ─── 情报 → 调查草稿（T14：新建会话、只预填、不自动发送、不扣次） ───
  const runStartResearch = useCallback(async (draft: string, title?: string) => {
    // 当前会话仍为空且未在运行时复用它（改标题、换草稿），避免连续点"深入调查"堆出一串空会话
    const currentId = activeIdRef.current;
    const current = currentId ? sessionsRef.current.get(currentId) : undefined;
    // 只信 sessionsRef（init/switch 时由服务端加载）：这里若读 sessions state 会拿到挂载时的空数组（闭包过期）
    const reusable = !!currentId && !!current && !current.isProcessing && current.messages.length === 0;
    if (currentId && reusable) {
      if (title) {
        try {
          await renameUserSession(currentId, title);
          setSessions((prev) => prev.map((s) => (s.id === currentId ? { ...s, title } : s)));
        } catch { /* 改名失败不影响草稿填充 */ }
      }
      setExternalDraft(draft);
      // 冷启动时地址栏还停在 /app/research（初始化选定首个会话不同步地址）：复用的会话也要能深链
      onSessionChange?.(currentId);
      return;
    }
    const s = await createUserSession(title);
    sessionsRef.current.set(s.id, createSessionData());
    setSessions((prev) => [...prev, {
      id: s.id, title: s.title, created_at: s.created_at, updated_at: s.created_at, message_count: 0,
    }]);
    setExternalDraft(draft);
    await switchToSession(s.id);
  }, [switchToSession, onSessionChange]);
  useEffect(() => { runStartResearchRef.current = runStartResearch; }, [runStartResearch]);

  useImperativeHandle(ref, () => ({
    async startResearch(draft: string, title?: string) {
      // 首次从公司档案进入时聊天区刚挂载、初始化未完成：先排队，初始化后再执行，避免被初始化结果覆盖
      if (!loadedRef.current) {
        pendingResearchRef.current = { draft, title };
        return;
      }
      await runStartResearch(draft, title);
    },
    openSidebar() {
      setSidebarOpen(true);
    },
    // 报告页追问：归档会话先恢复，再切到会话并回填输入框（不自动发送、不扣次）
    async fillDraft(sessionId: string, prompt: string) {
      if (!sessions.some((s) => s.id === sessionId)) {
        try { await handleRestore(sessionId); } catch { /* 未归档或恢复失败：交由发送时的 409 提示 */ }
      }
      setExternalDraft(prompt);
      await switchToSession(sessionId);
    },
  }), [runStartResearch, sessions, handleRestore, switchToSession]);

  // ─── 深链：/app/research/:id ───
  useEffect(() => {
    if (!loaded || !requestedSessionId) return;
    if (activeIdRef.current === requestedSessionId) return;
    void switchToSession(requestedSessionId);
  }, [loaded, requestedSessionId, switchToSession]);

  // 清理
  useEffect(() => {
    return () => {
      sessionsRef.current.forEach((d) => {
        if (d.reconnectTimer) clearTimeout(d.reconnectTimer);
        releaseDelivery(d);
      });
    };
  }, []);

  // ─── 渲染 ───
  if (!loaded) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <p className="text-gray-400 text-sm">加载中...</p>
      </div>
    );
  }

  const runningIds = new Set<string>();
  sessionsRef.current.forEach((d, id) => { if (d.isProcessing) runningIds.add(id); });

  const remaining = user?.remaining ?? 0;
  const exhausted = user !== null && remaining === 0;
  const lowQuota = !exhausted && remaining > 0 && remaining <= 3;
  // 活动会话不在活动列表里 = 归档会话（深链 / 报告页追问直达）：只读展示，恢复后才能继续对话
  const activeArchived = activeSessionId !== null && !sessions.some((s) => s.id === activeSessionId);
  const noActiveSession = activeSessionId === null;

  return (
    <div className="flex-1 min-h-0 flex">
      {sidebarOpen && (
        <div className="fixed inset-0 z-30 bg-black/30 md:hidden" onClick={() => { setSidebarOpen(false); onDrawerClose?.(); }} aria-hidden="true" />
      )}
      <UserSessionList
        sessions={sessions}
        activeId={activeSessionId}
        runningIds={runningIds}
        creating={creating}
        archived={archived}
        archivedLoading={archivedLoading}
        onLoadArchived={() => void loadArchived()}
        actions={listActions}
        open={sidebarOpen}
        onClose={() => { setSidebarOpen(false); onDrawerClose?.(); }}
        headerExtra={workspaceBack ? (
          <button
            type="button"
            onClick={workspaceBack.onClick}
            className="flex items-center gap-1 min-h-9 text-xs text-gray-500 hover:text-blue-700 transition-colors"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
            {workspaceBack.label}
          </button>
        ) : undefined}
      />

      {/* 右侧聊天区域 */}
      <main className="flex-1 flex flex-col min-w-0 min-h-0">
        {noActiveSession ? (
          <div className="flex-1 flex items-center justify-center px-6" data-testid="no-active-session" role="status">
            <div className="text-center space-y-3 max-w-sm">
              <p className="text-base font-medium text-gray-700">还没有进行中的调查</p>
              <p className="text-sm text-gray-500">点击「新会话」开始调查；已归档的会话可在会话列表的「归档」标签中恢复。</p>
              <button
                type="button"
                onClick={() => void handleCreateSession()}
                disabled={creating}
                className="inline-flex min-h-11 items-center rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
              >
                {creating ? "正在新建…" : "新会话"}
              </button>
            </div>
          </div>
        ) : (
        <Suspense fallback={<ChatLoading />}>
          <ChatView
            // 按会话重挂载：输入框草稿、工作台弹层不跨会话残留
            key={activeSessionId ?? "none"}
            sessionId={activeSessionId ?? ""}
            messages={viewMessages}
            isProcessing={viewProcessing}
            segments={viewSegments}
            onSend={handleSend}
            onStop={handleStop}
            failure={failure}
            reconnecting={reconnectingBanner}
            draft={externalDraft}
            onDraftConsumed={consumeExternalDraft}
            watchedCompanies={watchedCompanies}
            turnTiming={viewTurn}
            outcome={viewOutcome}
            locked={activeArchived && activeSessionId ? {
              message: "该会话已归档，只能阅读历史记录；恢复后可以继续对话。",
              actionLabel: "恢复会话",
              onAction: () => handleRestore(activeSessionId),
            } : undefined}
            onOpenReport={(reportRef: ReportRef) => { if (reportRef) openReport(reportRef.sessionId, reportRef.toolUseId); }}
          />
        </Suspense>
        )}
        {exhausted && (
          <div className="border-t border-gray-200 bg-white p-4 shrink-0">
            <div className="max-w-3xl mx-auto text-center space-y-2">
              <p className="text-sm text-gray-400">使用次数已用完</p>
              <p className="text-xs text-gray-300">如需继续使用，请联系管理员增加额度</p>
            </div>
          </div>
        )}
        {lowQuota && (
          <div className="border-t border-amber-200 bg-amber-50 px-4 py-2 shrink-0">
            <div className="max-w-3xl mx-auto text-xs text-amber-700 text-center">
              额度即将用完（剩余 {remaining} 次），用完后请联系管理员增加
            </div>
          </div>
        )}
      </main>
    </div>
  );
});

/** 聊天区分块加载期间的占位 */
function ChatLoading() {
  return (
    <div className="flex-1 flex items-center justify-center text-sm text-gray-400">
      加载中...
    </div>
  );
}
