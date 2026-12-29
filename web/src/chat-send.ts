import type { ChatMessage } from "./types";

export interface SendFailure {
  text: string;
  reason: string;
}

// 连接确认前不发 POST。停止时撤销尚未发送的消息，或等 POST 获得响应再取消。
function prepareSend(es: EventSource, post: () => Promise<unknown>, fail: (reason: string) => void) {
  let pending: Promise<unknown> | undefined;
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
    pending = post().catch((err) => {
      const detail = err instanceof Error ? err.message : "";
      fail("发送失败，请重试" + (detail ? "（" + detail + "）" : ""));
    });
  }
  es.addEventListener("connected", connected);
  es.addEventListener("error", connectionFailed);
  return { dispose, get pending() { return pending; } };
}

export interface ChatDelivery {
  messages: ChatMessage[];
  es: EventSource | null;
  isProcessing: boolean;
  send?: ReturnType<typeof prepareSend>;
  failure?: SendFailure;
  stopping?: boolean;
  generation?: number;
}

export function releaseDelivery(data: ChatDelivery) {
  data.send?.dispose();
  data.send = undefined;
  data.stopping = false;
  data.generation = (data.generation ?? 0) + 1;
  data.es?.close();
  data.es = null;
}

export function sendTurn(
  data: ChatDelivery,
  text: string,
  connect: () => EventSource,
  post: () => Promise<unknown>,
  finish: () => void,
) {
  const generation = data.generation;
  const message: ChatMessage = { role: "user", content: text.trim(), created_at: new Date().toISOString() };
  data.messages.push(message);
  data.failure = undefined;
  function failed(reason: string) {
    if (!data.isProcessing || generation !== data.generation) return;
    data.messages = data.messages.filter((m) => m !== message);
    data.failure = { text, reason };
    finish();
  }
  try {
    data.es = connect();
    data.send = prepareSend(data.es, post, failed);
  } catch {
    failed("连接失败，请重试");
  }
}

// SSE 终态可能先于 HTTP 响应到达，跨 await 时按轮次校验。
export async function stopTurn(
  data: ChatDelivery,
  cancel: () => Promise<void>,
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
  await data.send?.pending;
  if (generation !== data.generation) return;
  try {
    await cancel();
    if (generation === data.generation) stopped();
  } catch {
    if (generation !== data.generation) return;
    data.stopping = false;
    data.messages.push({ role: "assistant", content: "停止失败，请检查网络后再次点击停止", created_at: new Date().toISOString() });
    sync();
  }
}
