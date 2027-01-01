import type { ChatMessage } from "./types";

export interface SendFailure {
  requestId: string;
  text: string;
  reason: string;
}

// 连接确认前不发 POST。发送和取消共享轮次 ID，停止不依赖 POST 的返回顺序。
function prepareSend(es: EventSource, post: () => Promise<unknown>, fail: (reason: string) => void) {
  let pending: Promise<unknown> | undefined;
  let accepted = false;
  const timeout = setTimeout(connectionFailed, 10000);
  function dispose() {
    clearTimeout(timeout);
    es.removeEventListener("connected", connected);
    es.removeEventListener("error", connectionFailed);
  }
  function connectionFailed() {
    dispose();
    fail("连接失败，请检查网络后重试");
  }
  function connected() {
    dispose();
    pending = post().then(() => { accepted = true; }).catch((err) => {
      const detail = err instanceof Error ? err.message : "";
      fail("发送失败，请重试" + (detail ? "（" + detail + "）" : ""));
    });
  }
  es.addEventListener("connected", connected);
  es.addEventListener("error", connectionFailed);
  return { dispose, fail, get accepted() { return accepted; }, get pending() { return pending; } };
}

export interface ChatDelivery {
  messages: ChatMessage[];
  es: EventSource | null;
  isProcessing: boolean;
  turnId?: string;
  requestId?: string;
  request?: AbortController;
  send?: ReturnType<typeof prepareSend>;
  failure?: SendFailure;
  stopping?: boolean;
  failedWhileStopping?: () => void;
  generation?: number;
  recovery?: AbortController;
}

// 重读会话时，另一标签页可能已发出下一轮，当前视图只补回原轮终态。
// 与 turnMessages / previousChat 同一规则：同一轮的回复带相同 turn_id，结束点是下一轮（不同 turn_id）的首条消息。
export function historyThroughTurn(messages: ChatMessage[], turn?: string): ChatMessage[] | undefined {
  if (!turn) return undefined;
  const start = messages.findIndex((message) => message.turn_id === turn);
  if (start < 0) return undefined;
  const end = messages.findIndex((message, index) => index > start && !!message.turn_id && message.turn_id !== turn);
  return end < 0 ? messages : messages.slice(0, end);
}

export function matchesTurn(data: ChatDelivery, status: { running: boolean; turn_id?: string }): boolean {
  return status.running && !!data.turnId && data.turnId === status.turn_id;
}

/**
 * 本轮提问之后是否已有回复落盘。提问按 turn_id（或 request_id）定位，回复到下一轮（不同 turn_id）为止，
 * 回复带不带 turn_id 都算。只看本轮切片：前缀里可能只有上一轮的问答，不能据此判定本轮已回复。
 */
export function turnReplied(messages: ChatMessage[], turn?: string, requestId?: string): boolean {
  if (!turn) return false;
  const start = messages.findIndex((message) => message.turn_id === turn || (!!requestId && message.request_id === requestId));
  if (start < 0) return false;
  const end = messages.findIndex((message, index) => index > start && !!message.turn_id && message.turn_id !== turn);
  return (end < 0 ? messages.length : end) - start > 1;
}

// 另一标签的历史不能证明当前 POST 已结束。只等原请求，不重发；
// 接单后重新读取状态，避免用接单前的快照收尾。
export async function recoverTurn(
  data: ChatDelivery,
  status: () => Promise<{ running: boolean; turn_id?: string }>,
  history: () => Promise<ChatMessage[]>,
  reconnect: () => void,
  finish: () => void,
  timeoutMs = 10_000,
) {
  if (!data.isProcessing || data.recovery || (data.send && !data.send.pending)) return;
  const recovery = new AbortController();
  data.recovery = recovery;
  const turn = data.turnId;
  const current = () => data.recovery === recovery && data.turnId === turn && data.isProcessing;
  // HTTP 确认可能晚于落盘。等待结束后预留一次有时限的终态复查。
  const deadline = setTimeout(() => recovery.abort(), timeoutMs + 1500);
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const retryLookup = new Promise<void>((resolve) => { waitTimer = setTimeout(resolve, timeoutMs); });
  const expired = new Promise<void>((resolve) => {
    recovery.signal.addEventListener("abort", () => resolve(), { once: true });
  });

  async function check() {
    for (let pass = 0; pass < 2; pass++) {
      const state = await status().catch(() => ({ running: false }));
      if (!current()) return;
      if (matchesTurn(data, state)) {
        try { reconnect(); } catch { recovery.abort(); }
        return;
      }
      const snapshot = await history().catch(() => []);
      const original = data.requestId && snapshot.find((m) => m.request_id === data.requestId)?.turn_id;
      const messages = historyThroughTurn(snapshot, original || turn);
      if (!current()) return;
      // 提问尚未接单，或接单刚好发生在两次查询之间：只有本轮提问之后确有回复才算已落盘，
      // 前缀里只有上一轮问答时不能收尾，要复查状态并在运行中时重连
      if (messages && turnReplied(messages, original || turn, data.requestId)) {
        data.messages = messages;
        finish();
        return;
      }
      if (pass || !data.send?.pending) break;
      await Promise.race([data.send.pending, retryLookup, expired]);
      if (!current()) return;
    }
    recovery.abort();
  }

  try {
    await Promise.race([check(), expired]);
    if (!current() || !recovery.signal.aborted) return;
    if (data.send && !data.send.accepted) {
      data.send.fail("发送未获确认，请检查网络后重试");
    } else {
      data.messages.push({ role: "assistant", content: "暂时无法恢复本轮调查，请刷新查看结果", created_at: new Date().toISOString() });
      finish();
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(waitTimer);
    if (data.recovery === recovery) data.recovery = undefined;
  }
}

// 浏览器自动重连时仍会收到 connected。后端已结束时从持久化历史恢复，
// 仅首次发送前允许空闲握手，不能把它误判为本轮已经结束。
export function watchHandshake(
  es: EventSource,
  sending: string | undefined,
  current: () => ChatDelivery | undefined,
  recover: () => void,
) {
  es.addEventListener("connected", (event) => {
    const data = current();
    if (!data || data.es !== es || !data.isProcessing) return;
    const { turn_id } = JSON.parse((event as MessageEvent).data);
    if (sending && !data.send?.pending) return;
    if (!turn_id || turn_id !== (data.turnId ?? sending)) {
      es.close();
      data.es = null;
      recover();
    }
  });
}

export function releaseDelivery(data: ChatDelivery) {
  data.recovery?.abort();
  data.recovery = undefined;
  data.request?.abort();
  data.request = undefined;
  data.turnId = undefined;
  data.requestId = undefined;
  data.send?.dispose();
  data.send = undefined;
  data.stopping = false;
  data.failedWhileStopping = undefined;
  data.generation = (data.generation ?? 0) + 1;
  data.es?.close();
  data.es = null;
}

export function sendTurn(
  data: ChatDelivery,
  text: string,
  connect: (turn: string) => EventSource,
  post: (turn: string, signal: AbortSignal, requestId: string) => Promise<unknown>,
  finish: () => void,
  cancel?: (turn: string) => Promise<void>,
  retryId?: string,
) {
  const generation = data.generation;
  const turn = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");
  // 一次重试沿用逻辑请求 ID，但独立的轮次 ID 可隔离迟到的取消。
  const requestId = retryId ?? turn;
  data.requestId = requestId;
  data.turnId = turn;
  const request = data.request = new AbortController();
  // 与服务端落盘的提问同形（turn_id / request_id）：结局判定、耗时起点与恢复切片都按 turn_id 找本轮
  const message: ChatMessage = { role: "user", content: text.trim(), created_at: new Date().toISOString(), turn_id: turn, request_id: requestId };
  data.messages.push(message);
  data.failure = undefined;
  function failed(reason: string) {
    if (!data.isProcessing || generation !== data.generation) return;
    if (data.stopping) {
      data.failedWhileStopping = () => failed(reason);
      return;
    }
    // 连接中断不代表服务端没有接单，补发只针对本轮的取消。
    if (data.send?.pending) void cancel?.(turn).catch(() => {});
    data.messages = data.messages.filter((m) => m !== message);
    data.failure = { text, reason, requestId };
    finish();
  }
  try {
    data.es = connect(turn);
    data.send = prepareSend(data.es, async () => {
      const result = await post(turn, request.signal, requestId) as { status?: string; messages?: ChatMessage[] } | undefined;
      if (generation !== data.generation || data.turnId !== turn) return;
      if (result?.status === "replayed" && result.messages) {
        data.messages = result.messages;
        finish();
      }
    }, failed);
  } catch {
    failed("连接失败，请重试");
  }
}

// SSE 终态可能先于 HTTP 响应到达，跨 await 时按轮次校验。
export async function stopTurn(
  data: ChatDelivery,
  cancel: (turn: string) => Promise<void>,
  stopped: () => void,
  sync: () => void,
) {
  if (!data.isProcessing || data.stopping) return;
  data.stopping = true;
  const generation = data.generation;
  if (data.send && !data.send.pending) {
    stopped();
    return;
  }
  if (!data.turnId) {
    // 恢复连接尚未确认轮次，不允许无条件取消其他标签页的任务。
    data.stopping = false;
    data.messages.push({ role: "assistant", content: "正在确认调查状态，请稍后再停止", created_at: new Date().toISOString() });
    sync();
    return;
  }
  try {
    await cancel(data.turnId);
    if (generation === data.generation) stopped();
  } catch {
    if (generation !== data.generation) return;
    data.stopping = false;
    if (data.failedWhileStopping) return data.failedWhileStopping();
    data.messages.push({ role: "assistant", content: "停止失败，请检查网络后再次点击停止", created_at: new Date().toISOString() });
    sync();
  }
}
