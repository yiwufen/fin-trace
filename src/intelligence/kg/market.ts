// 行情请求独享连接和截止时间，绝不占用同步或聊天的重试预算。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { readConfig } from "../../agent/config.js";

type Payload = Record<string, unknown>;
export type MarketCall = (
  name: "search_knowledge" | "search_stocks" | "get_stock_quotes" | "get_stock_history",
  args: Payload,
  signal: AbortSignal,
) => Promise<unknown>;

const request: MarketCall = async (name, args, signal) => {
  const kg = readConfig().mcp.servers.knowledge_graph;
  const headers: Record<string, string> = { "X-Caller-Id": "fin-trace-market" };
  if (kg.api_key) headers.Authorization = "Bearer " + kg.api_key;
  const Transport = kg.transport === "sse" ? SSEClientTransport : StreamableHTTPClientTransport;
  const transport = new Transport(new URL(kg.url), { requestInit: { headers } });
  const client = new Client({ name: "fin-trace-market", version: "1.0.0" });
  const close = () => {
    void transport.close().catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    await client.connect(transport, { signal });
    signal.throwIfAborted();
    const result = await client.callTool({ name, arguments: args }, undefined, { signal });
    if (result.isError) return null;
    if (result.structuredContent) return result.structuredContent;
    const content = result.content;
    if (Array.isArray(content) && content[0]?.type === "text") return JSON.parse(content[0].text);
    return null;
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
};

export function marketGateway(call: MarketCall = request, timeoutMs?: number, signal?: AbortSignal) {
  return async (name: Parameters<MarketCall>[0], args: Payload): Promise<Payload | null> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
          controller.abort();
        // 两路供应商各有一次 5 秒请求和一次重试，给备源、旧快照和握手留出时间。
        }, timeoutMs ?? (name === "search_stocks" ? 7000 : 25000));
      });
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      combined.throwIfAborted();
      const value = await Promise.race([call(name, args, combined), timeout]);
      // 日线接口以业务错误返回歧义和未覆盖标的，保留候选，避免泄露底层错误详情。
      if (name === "get_stock_history" && isObject(value) && typeof value.error === "string") {
        if (Array.isArray(value.candidates)) return { candidates: value.candidates };
        if (value.error.startsWith("Unknown symbol:")) return { candidates: [] };
      }
      return isObject(value) && !("error" in value) ? value : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
export function isObject(value: unknown): value is Payload {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
