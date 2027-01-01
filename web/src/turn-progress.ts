// 长调查进度模型 — 阶段映射、耗时与完成提醒判定（纯函数，#74）
//
// 只读取现有 SSE 事件（tool_start / step / finalize / tool_result / message_complete）已落到 segments 的结果，
// 不改共享事件订阅协议。并行工具完成顺序不会重置其他任务的阶段。
import type { ChatMessage, TurnSegment, ToolSegment, ExplorationSummary } from "./types";

/** 五个阶段：准备 → 图谱探索 → 整理与校验 → 生成报告 → 完成 */
export const TURN_STAGES = ["准备", "图谱探索", "整理与校验", "生成报告", "完成"] as const;
export type TurnStage = 0 | 1 | 2 | 3 | 4;

export interface TurnProgress {
  stage: TurnStage;
  /** 阶段不确定或正在重连：用文字与不定进度，不给伪百分比 */
  indeterminate: boolean;
  runningTools: number;
  completedTools: number;
  /** 当前阶段的一句话说明 */
  label: string;
  /** 已完成步骤数（全部 graph_explore 工具） */
  steps: number;
}

const FINALIZE_TYPES = new Set(["analyzing_events", "extracting_findings", "building_threads", "validating", "finalize"]);

function isExploreTool(segment: TurnSegment): segment is ToolSegment {
  return segment.type === "tool" && segment.tool_name === "graph_explore";
}

/** 单个调查工具的阶段：已到整理/校验为 2，否则为 1 */
function toolStage(tool: ToolSegment): TurnStage {
  const reachedFinalize = tool.steps.some((step) => step.phase === "FINALIZE" || FINALIZE_TYPES.has(step.type));
  return reachedFinalize ? 2 : 1;
}

/** 图谱不可用的调查以摘要返回而不是 is_error：进度上按出错计，与结局判定（全部不可用才失败）一致 */
function isUnavailable(tool: ToolSegment): boolean {
  const result = tool.result as { stats?: { completion_reason?: string } } | null;
  return !!result && result.stats?.completion_reason === "mcp_unavailable";
}

export function deriveTurnProgress(segments: TurnSegment[], state: { processing: boolean; reconnecting?: boolean }): TurnProgress {
  const tools = segments.filter(isExploreTool);
  const running = tools.filter((tool) => tool.status === "running");
  // 出错的工具不算"已完成"：否则失败的 tool_result 会被显示成"调查完成，正在生成报告"
  const failed = tools.filter((tool) => tool.status === "error" || (tool.status === "completed" && isUnavailable(tool)));
  const completed = tools.filter((tool) => tool.status === "completed" && !isUnavailable(tool));
  const steps = tools.reduce((total, tool) => total + tool.steps.length, 0);

  if (!state.processing) {
    const label = failed.length > 0
      ? completed.length > 0 ? "部分调查出错" : "调查出错"
      : completed.length > 0 ? "调查已结束" : "";
    return { stage: completed.length > 0 ? 4 : 0, indeterminate: false, runningTools: 0, completedTools: completed.length, label, steps };
  }
  if (state.reconnecting) {
    return { stage: 1, indeterminate: true, runningTools: 0, completedTools: completed.length, label: "连接中断，正在恢复调查进度…", steps };
  }
  if (running.length > 0) {
    // 多个并行工具取最靠后的阶段；先完成的工具不拉低其他工具的阶段
    const stage = running.reduce<TurnStage>((max, tool) => Math.max(max, toolStage(tool)) as TurnStage, 1);
    const waiting = running.every((tool) => tool.steps.length === 0);
    const label = running.length > 1
      ? `${running.length} 项调查并行进行中`
      : stage >= 2 ? "正在整理事件、抽取发现并校验脉络" : "正在知识图谱上探索关系";
    return { stage, indeterminate: waiting, runningTools: running.length, completedTools: completed.length, label, steps };
  }
  if (failed.length > 0 && completed.length === 0) {
    // 工具已出错、外层回复还在生成失败说明
    return { stage: 2, indeterminate: true, runningTools: 0, completedTools: 0, label: "调查出错，正在整理失败说明", steps };
  }
  if (completed.length > 0) {
    // 工具结果已到、外层回复仍在生成；并行调查里另有不可用的子调查时如实说明，但不压过有效结果
    const label = failed.length > 0 ? "部分调查出错，正在生成报告" : "调查完成，正在生成报告";
    return { stage: 3, indeterminate: true, runningTools: 0, completedTools: completed.length, label, steps };
  }
  // 尚无调查工具：普通回答或首字未到
  const hasMarket = segments.some((segment) => segment.type === "tool" && segment.tool_name !== "graph_explore");
  return { stage: 0, indeterminate: true, runningTools: 0, completedTools: 0, label: hasMarket ? "正在查询行情" : "正在理解问题", steps };
}

/** 耗时格式：不足 1 小时 mm:ss，否则 h:mm:ss；负值与非法值按 0 处理 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * 本轮起点：优先同一轮已落盘的用户消息 created_at；发送中尚无轮次时取最后一条用户消息。
 * 两者都没有返回 null（不显示耗时）。
 */
export function turnStartedAt(messages: ChatMessage[], turnId?: string): number | null {
  const withTurn = turnId ? messages.find((message) => message.turn_id === turnId && message.role === "user") : undefined;
  const lastUser = [...messages].reverse().find((message) => message.role === "user" && typeof message.content === "string");
  const candidate = withTurn ?? lastUser;
  if (!candidate) return null;
  const time = Date.parse(candidate.created_at ?? "");
  return Number.isFinite(time) ? time : null;
}

/** 当前耗时：终态冻结；重放和切页不重置 */
export function elapsedMs(startedAt: number | null, finishedAt: number | null, now = Date.now()): number | null {
  if (startedAt === null) return null;
  return Math.max(0, (finishedAt ?? now) - startedAt);
}

// ─── 终态判定 ───

export type TurnOutcome = "completed" | "partial" | "failed" | "cancelled" | "none";

const STOPPED_TEXT = "已停止调查";
const RECOVER_TEXT = "暂时无法恢复本轮调查";
const ERROR_PREFIX = ["处理出错：", "当前模型不可用："];

function isSummary(value: unknown): value is ExplorationSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.goal === "string" && Array.isArray(record.findings) && Array.isArray(record.event_threads);
}

/** 有效的结果：至少一条有结论且带证据引用的发现，或一条有事件的脉络（空对象不算） */
function hasResult(summary: ExplorationSummary): boolean {
  const findingOk = summary.findings.some((finding) =>
    !!finding && typeof finding.statement === "string" && finding.statement.trim().length > 0
    && Array.isArray(finding.evidence) && finding.evidence.length > 0);
  const threadOk = summary.event_threads.some((thread) => !!thread && Array.isArray(thread.thread_events) && thread.thread_events.length > 0);
  return findingOk || threadOk;
}

/** 本轮的消息切片：从带 turn_id 的用户消息起，到下一轮（不同 turn_id）的首条消息止 */
export function turnMessages(messages: ChatMessage[], turnId?: string): ChatMessage[] {
  const start = turnId ? messages.findIndex((message) => message.turn_id === turnId) : -1;
  if (start < 0) return [];
  // 同一轮的助手 / tool_result 消息也带相同 turn_id，不能作为结束点
  const end = messages.findIndex((message, index) => index > start && !!message.turn_id && message.turn_id !== turnId);
  return end < 0 ? messages.slice(start) : messages.slice(start, end);
}

/**
 * 用持久化结果判定本轮结局：已完成 / 部分完成 / 失败 / 取消 / 无调查。
 * 先看是否有有效的 graph_explore 结果，再看终止文案；有结果后被打断算部分完成。
 * 摘要自带的结束原因参与判定：取消的调查即使带着发现也只是部分完成；
 * 图谱全部不可用按失败处理，不可用的子调查与同轮有效结果并存时保留结果并算部分完成。
 */
export function classifyTurnOutcome(messages: ChatMessage[], turnId?: string): TurnOutcome {
  const slice = turnMessages(messages, turnId);
  // 只认 graph_explore 的结果：行情快查不算调查
  const exploreToolIds = new Set<string>();
  for (const message of slice) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) if (block.type === "tool_use" && block.name === "graph_explore") exploreToolIds.add(block.id);
  }
  const exploreSeen = exploreToolIds.size > 0;
  let result = false;
  let errored = false;
  let stopped = false;
  let failedText = false;
  let cancelledSummary = false;
  let unavailable = false;
  for (const message of slice) {
    if (typeof message.content === "string") {
      const content: string = message.content;
      if (message.role === "assistant") {
        if (content === STOPPED_TEXT) stopped = true;
        if (ERROR_PREFIX.some((prefix) => content.startsWith(prefix)) || content.startsWith(RECOVER_TEXT)) failedText = true;
      }
      continue;
    }
    for (const block of message.content) {
      if (block.type !== "tool_result" || !exploreToolIds.has(block.tool_use_id)) continue;
      if (block.is_error) { errored = true; continue; }
      try {
        const parsed: unknown = JSON.parse(block.content);
        if (isSummary(parsed)) {
          const reason = parsed.stats?.completion_reason;
          if (reason === "cancelled") cancelledSummary = true;
          // 图谱不可用的子调查没有真正进行：它自带的发现不算有效结果，同轮其他工具的有效结果另行计算
          if (reason === "mcp_unavailable") {
            unavailable = true;
            continue;
          }
          if (hasResult(parsed)) result = true;
        }
      } catch { /* 非研报结果 */ }
    }
  }
  // 并行调查可能同时有可用报告与不可用的子调查：图谱不可用不能压过同轮的有效结果。
  // 全部不可用：调查没有真正进行，按失败处理；有有效结果：保留并标为部分完成
  if (unavailable && !result) return "failed";
  if (result) return errored || stopped || failedText || cancelledSummary || unavailable ? "partial" : "completed";
  if (cancelledSummary) return "cancelled";
  if (!exploreSeen && !stopped && !failedText) return "none";
  if (stopped) return "cancelled";
  if (errored || failedText) return "failed";
  return "none";
}

/** 终态文案：进度条结束后用冻结耗时显示本轮结局 */
export const TURN_OUTCOME_LABELS: Record<TurnOutcome, string> = {
  completed: "调查完成",
  partial: "调查部分完成",
  failed: "调查失败",
  cancelled: "调查已停止",
  none: "",
};

/** 只对本次被跟踪且成功或部分完成的调查提示；取消、失败、普通回答与另一轮事件不触发 */
export function shouldNotifyTurn(outcome: TurnOutcome, tracked: boolean): boolean {
  return tracked && (outcome === "completed" || outcome === "partial");
}

export const TURN_NOTIFIED_KEY = "fin-trace:turn-notified";

/** 按用户、会话及轮次去重；sessionStorage 让刷新后不重复提醒 */
export class TurnNotifyLedger {
  private readonly seen = new Set<string>();

  constructor(storage?: Pick<Storage, "getItem" | "setItem"> | null) {
    if (storage) {
      try {
        for (const key of JSON.parse(storage.getItem(TURN_NOTIFIED_KEY) ?? "[]") as string[]) this.seen.add(key);
      } catch { /* 损坏时按空处理 */ }
    }
    this.storage = storage ?? null;
  }
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;

  static key(userId: string | null, sessionId: string, turnId: string): string {
    return `${userId ?? "-"}:${sessionId}:${turnId}`;
  }

  /** 未提醒过则记录并返回 true；已提醒返回 false */
  claim(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    try {
      this.storage?.setItem(TURN_NOTIFIED_KEY, JSON.stringify([...this.seen].slice(-200)));
    } catch { /* 存储已满或被禁用 */ }
    return true;
  }
}

export const TURN_COMPLETE_EVENT = "fin-trace:turn-complete";

export interface TurnCompleteDetail {
  sessionId: string;
  turnId?: string;
  outcome: TurnOutcome;
  /** 会话标题（提醒文案） */
  title: string;
}

/** 通知常驻工作区：提醒置于外壳，按会话与轮次去重后只发一次 */
export function announceTurnComplete(detail: TurnCompleteDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<TurnCompleteDetail>(TURN_COMPLETE_EVENT, { detail }));
}
