// 情报模块的 KG 网关 — 复用 KgMcpClient 与五工具契约，不新增工具
// 每个同步批次建立独立连接并在结束时关闭，避免后台任务的降级状态影响聊天

import { KgMcpClient } from "../../agent/mcp-client.js";
import type { McpServerConfig } from "../../agent/config.js";
import type { McpToolName, ToolResult } from "../../agent/state.js";
import type { ToolInput } from "../../agent/tools.js";

export interface KgCallOutcome {
  result: ToolResult;
  attempts: number;
  durationMs: number;
  timedOut: boolean;
}

/** 简单滚动窗口预算；按最坏重试数预留，实际值由客户端内部决定 */
export class KgBudget {
  private windowStart = Date.now();
  private used = 0;

  constructor(private readonly limitPerHour: number) {}

  private roll(now: number): void {
    if (now - this.windowStart >= 3_600_000) {
      this.windowStart = now;
      this.used = 0;
    }
  }

  remaining(now = Date.now()): number {
    this.roll(now);
    return Math.max(0, this.limitPerHour - this.used);
  }

  consume(attempts: number, now = Date.now()): void {
    this.roll(now);
    this.used += attempts;
  }
}

export class IntelligenceKgGateway {
  private client: KgMcpClient | null = null;
  private connecting: Promise<void> | null = null;
  readonly budget: KgBudget;

  /** clientConfig 用于脚本覆盖地址（如 --url）；运行时不传，沿用 config.json */
  constructor(budgetPerHour?: number, sharedBudget?: KgBudget, private readonly clientConfig?: McpServerConfig) {
    this.budget = sharedBudget ?? new KgBudget(budgetPerHour ?? 120);
  }

  private async ensureConnected(): Promise<KgMcpClient> {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const client = new KgMcpClient(this.clientConfig, "fin-trace-intelligence");
        await client.connect();
        this.client = client;
      })().finally(() => {
        this.connecting = null;
      });
    }
    await this.connecting;
    return this.client!;
  }

  /** 调用单个 KG 工具。超时后关闭连接，避免后台请求长期占用资源 */
  async call(tool: McpToolName, args: ToolInput, timeoutMs: number): Promise<KgCallOutcome> {
    const started = Date.now();
    let timedOut = false;
    let timeoutHandle: NodeJS.Timeout | null = null;

    try {
      const client = await this.ensureConnected();
      const timeoutPromise = new Promise<ToolResult>((resolve) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          resolve({
            tool_name: tool,
            args: args as unknown as Record<string, unknown>,
            success: false,
            data: null,
            error: `KG 请求超过 ${timeoutMs}ms 未返回`,
            total_count: 0,
          });
        }, timeoutMs);
        timeoutHandle.unref();
      });

      const result = await Promise.race([client.callTool(tool, args), timeoutPromise]);
      const attempts = result.success ? 1 : 3;
      this.budget.consume(attempts, started);
      return { result, attempts, durationMs: Date.now() - started, timedOut };
    } catch (err) {
      this.budget.consume(3, started);
      const message = err instanceof Error ? err.message : String(err);
      return {
        result: {
          tool_name: tool,
          args: args as unknown as Record<string, unknown>,
          success: false,
          data: null,
          error: message,
          total_count: 0,
        },
        attempts: 3,
        durationMs: Date.now() - started,
        timedOut,
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (timedOut) await this.close();
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // 连接已断开
      }
    }
  }
}

/** 便于测试注入的网关接口 */
export interface KgGatewayLike {
  call(tool: McpToolName, args: ToolInput, timeoutMs: number): Promise<KgCallOutcome>;
  close(): Promise<void>;
}
