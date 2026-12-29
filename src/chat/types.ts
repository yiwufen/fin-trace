// 聊天消息类型 — v3 外层对话循环
//
// ChatMessage 对应 Anthropic API 的 message 格式，支持多模态 content blocks。
// ExplorationSummary 是探索结果的截断摘要，注入外层对话上下文。
// 其中 reliability_note / evidence_records 只供工作台（SSE / 持久化 tool_result）使用，
// 送外层 LLM 前由 result-formatter.sanitizeToolResultForLlm 剔除（见 loop.ts）。

import type { Finding, EventThread, EventDataType } from "../agent/state.js";

// ─── 对话消息 ───

export interface ChatMessage {
  /** 用户提问标记轮次起点，旧记录可缺省。 */
  turn_id?: string;
  /** 显式重试沿用的逻辑请求 ID，每次尝试仍有独立的 turn_id。 */
  request_id?: string;
  role: "user" | "assistant";
  content: string | ContentBlock[];
  created_at: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

// ─── 探索摘要 — 存在 tool_result 中，注入外层上下文 ───

/**
 * 工作台证据记录：只包含本次结果实际引用的 KU，不是完整事件归档。
 * 字段与 RawEvent 一致；由 thread_events 退回构造时 source_step / event_data_type 缺省。
 */
export interface EvidenceRecord {
  ku_id: string;
  entity: string;
  event_type: string;
  timestamp: string;
  description: string;
  cluster_id?: string;
  source_step?: number;
  event_data_type?: EventDataType;
}

export interface ExplorationSummary {
  goal: string;
  seed_entities: string[];
  findings: Finding[];
  event_threads: EventThread[];
  stats: {
    steps: number;
    entities_visited: number;
    findings_count: number;
    events_buffered: number;
    completion_reason: string;
  };
  /** 调查降级、强制终止与覆盖局限；旧会话可能没有此字段。 */
  reliability_note?: string | null;
  /** 供工作台核验的引用证据；不注入外层 LLM 上下文。 */
  evidence_records?: EvidenceRecord[];
}
