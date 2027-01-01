// 情报模块共享类型 — 仅描述持久化与 API 契约，不改变 Agent 核心类型

export type EntityResolutionStatus = "verified" | "ambiguous" | "unresolved";

export interface EntityRecord {
  id: string;
  kg_entity_id: string | null;
  canonical_name: string;
  entity_type: string | null;
  resolution_status: EntityResolutionStatus;
  created_at: string;
  updated_at: string;
  /** Sync 主数据给出的上游短名（如"京东方A"）；未经 Sync 回写的实体缺省 */
  master_short_name?: string | null;
}

export interface EntityCandidate {
  id: string;
  name: string;
  entity_type: string | null;
  aliases: string[];
  resolution_status: EntityResolutionStatus;
  kg_entity_id: string | null;
  subscribable: boolean;
  /** 不能关注时的用户可读原因；可关注时省略 */
  blocked_reason?: string;
  /** 以下为 Sync 主数据候选的可选字段（旧 local / kg 候选缺省）；name 仍为 canonical_name */
  short_name?: string | null;
  display_name?: string | null;
  /** 已校验的证券代码（东财 secid，如 0.000725）；三元组不自洽时为 null */
  secid?: string | null;
  /** 上游 ticker，保留前导零，只作身份辨识 */
  symbol?: string | null;
  market?: number | null;
  is_listed?: boolean | null;
  match_reason?: string | null;
  identifiers?: Record<string, string>;
}

// ─── #72 用户反馈（KU 级、按用户隔离、幂等） ───

export type FeedbackLabel = "useful" | "noise" | "wrong_attribution";
export type FeedbackState = "sending" | "sent" | "retryable" | "rejected";

/** 浏览器可见的公开投影：不含 external_id、上游反馈 ID、凭据或上游原始错误 */
export interface FeedbackPublicState {
  label: FeedbackLabel;
  status: FeedbackState;
  retry_at: number | null;
  code: string | null;
}

export interface WatchlistEntry {
  entity_id: string;
  canonical_name: string;
  /** 用户关注时搜索命中的名称（档案名或别名）；为空时显示档案名 */
  display_name: string | null;
  entity_type: string | null;
  resolution_status: EntityResolutionStatus;
  created_at: string;
  baseline_at: string | null;
  settings: WatchSettings;
  sync_status: SyncStatus | null;
}

export interface WatchSettings {
  notify_direct: boolean;
  notify_indirect: boolean;
}

export type SyncStatusKind =
  | "initializing"
  | "ready"
  | "empty"
  | "partial"
  | "stale"
  | "failed"
  | "unsupported";

export interface SyncStatus {
  entity_id: string;
  status: SyncStatusKind;
  /** 直接同步任务正在执行或已到期待领取（从点「立即同步」到完成之间）；仅在 true 时出现，旧客户端可忽略 */
  syncing?: boolean;
  last_attempt_at: number | null;
  last_success_at: number | null;
  coverage_from: string | null;
  coverage_to: string | null;
  limits: string[];
  next_run_at: number | null;
  message: string;
}

export interface EventRecord {
  ku_id: string;
  event_type: string;
  summary: string;
  description: string;
  event_time: string | null;
  published_at: string | null;
  first_seen_at: number;
  cluster_id: string | null;
  source_name: string | null;
  source_url: string | null;
  source_doc_id: string | null;
  evidence_texts: string[];
  time_resolution: string | null;
  time_grain: string | null;
  confidence: number | null;
  participants: EventParticipant[];
}

export interface EventParticipant {
  mention: string;
  entity_id: string | null;
  kg_entity_id: string | null;
  entity_type: string | null;
  role: string;
  resolved: boolean;
}

export type IntelligenceKind = "direct" | "indirect";
export type ImpactStatus = "unknown" | "potential" | "confirmed";
export type SignalLevel = "high" | "normal" | "low";
export type FeedTopic = "risk" | "capital" | "earnings" | "business" | "personnel";
export type DismissReason = "pan_mention" | "not_interested" | "wrong_entity";
export type RelationCategory = "OWNERSHIP" | "GOVERNANCE" | "COMMERCIAL" | "RISK";

/** 间接关联预警三段式结构化元数据（持久化在 intelligence_items.alert_meta） */
export interface IndirectAlertMeta {
  version: 1;
  actor_entity_id: string;
  actor_entity_name: string;
  relation_id: string;
  relation_category: RelationCategory | "LEGACY";
  relation_subtype: string;
  relation_direction: "outgoing" | "incoming";
  evidence_ku_ids: string[];
  evidence_count: number;
  /** 段 1：谁出事了 */
  who_happened: string;
  /** 段 2：与自选股的关系与 KU 依据 */
  relation_basis: string;
  /** 段 3：影响局限 */
  impact_limitation: string;
}

export interface IntelligenceItemRecord {
  id: string;
  target_entity_id: string;
  target_entity_name: string;
  event_id: string;
  kind: IntelligenceKind;
  signal_level: SignalLevel;
  title: string;
  summary: string;
  relevance_reason: string;
  impact_status: ImpactStatus;
  created_at: number;
  read_at: number | null;
  saved_at: number | null;
  dismissed_at: number | null;
  dismiss_reason: DismissReason | null;
  /** 这条情报所属公司已被本人取消关注（仅可能出现在收藏与证据中） */
  is_unwatched: boolean;
  /** 间接关联预警三段式结构化元数据（直接情报或存量旧记录为 null/undefined） */
  alert_meta?: IndirectAlertMeta | null;
  /** 当前用户对这条情报 KU 的各标签反馈状态（服务端回显；没有记录为空数组，旧响应可缺省） */
  feedback?: FeedbackPublicState[];
  paths: IntelligencePathRecord[];
}

export interface IntelligencePathRecord {
  relation_id: string | null;
  from_entity_id: string;
  from_entity_name: string;
  to_entity_id: string;
  to_entity_name: string;
  relation_type: string;
  verification_status: string;
  evidence_ku_ids: string[];
}

export interface RelationRecord {
  id: string;
  from_id: string;
  from_name: string;
  to_id: string;
  to_name: string;
  type: string;
  relation_category?: RelationCategory | null;
  subtype?: string;
  source?: "neo4j_sync" | "inferred_local";
  confidence?: number | null;
  evidence_count?: number;
  first_seen?: string | null;
  last_seen?: string | null;
  /** 当前登录用户对该条关系的监控开关状态（列表 API 附带） */
  watch_enabled?: boolean;
  verification_status: "explicit" | "inferred" | "unverified" | "expired";
  valid_from: string | null;
  valid_to: string | null;
  reviewed_at: number | null;
  evidence_ku_ids: string[];
  updated_at: number;
  last_sync_at: number | null;
}

/** 同一事件被上游收录成多条记录（同一 cluster_id）或涉及多家关注公司时，卡片合并展示，其余记录放在这里 */
export interface FeedRelatedItem {
  id: string;
  ku_id: string;
  target_entity_id: string;
  target_entity_name: string;
  kind: IntelligenceKind;
  signal_level: SignalLevel;
  title: string;
  source_name: string | null;
  event_time: string | null;
}

export interface FeedItem extends IntelligenceItemRecord {
  event: EventRecord;
  /** 这张卡片涉及的全部关注公司（含代表条目的公司）；只有一家时省略 */
  target_entity_names?: string[];
  /** 同一事件的其余记录；没有时省略 */
  related?: FeedRelatedItem[];
}

export interface FeedResponse {
  items: FeedItem[];
  next_cursor: string | null;
  /** 当前筛选条件（不含 signal_level/cursor）下因「隐藏弱提及」被折叠的弱提及事件数；未开启隐藏时为 0 */
  hidden_low_count: number;
  coverage: {
    watchlist_count: number;
    /** 已完成同步的公司数：已更新、确认无记录或有数据但未完全覆盖 */
    ready_count: number;
    /** 尚在建立档案的公司数 */
    initializing_count: number;
    last_success_at: number | null;
    limits: string[];
  };
}

export interface EntityEventItem extends EventRecord {
  signal_level: SignalLevel;
}

export interface EntityEventsResponse {
  items: EntityEventItem[];
  next_cursor: string | null;
  total_count: number;
  available_event_types: string[];
  coverage: SyncStatus | null;
}

export interface EvidenceResponse {
  item: IntelligenceItemRecord;
  event: EventRecord;
  target: EntityRecord;
  /** 关注公司的显示名：用户搜索命中的名称优先，没有时为档案名 */
  target_name: string;
  relation: RelationRecord | null;
  limitations: string[];
}

// ─── #55 今日重点速览、定时日报与多通道推送 ───

export interface DigestQuoteSnapshot {
  entity_id: string;
  entity_name: string;
  secid: string;
  symbol: string;
  price: number | null;
  change: number | null;
  change_pct: number | null;
  market_time: string | null;
  stale: boolean;
}

export interface DigestEntry {
  group_key: string;
  item_id: string;
  ku_id: string;
  target_entity_id: string;
  target_entity_name: string;
  target_entity_names: string[];
  kind: IntelligenceKind;
  signal_level: SignalLevel;
  event_type: string;
  title: string;
  summary: string;
  relevance_reason: string;
  impact_status: ImpactStatus;
  event_time: string | null;
  time_resolution: string | null;
  time_grain: string | null;
  source_name: string | null;
  source_url: string | null;
  sort_at: number;
  read_at: number | null;
  related_count: number;
  quiet_deferred?: boolean;
  alert_meta?: IndirectAlertMeta | null;
  quote: DigestQuoteSnapshot | null;
}

export interface DigestStats {
  total_effective: number;
  high_count: number;
  indirect_count: number;
  routine_count: number;
  filtered_low_count: number;
  quiet_deferred_count: number;
}

export interface DigestResult {
  generated_at: number;
  window_start_ms: number;
  window_end_ms: number;
  window_hours: number;
  timezone: string;
  has_effective_updates: boolean;
  stats: DigestStats;
  highlights: DigestEntry[];
  indirect_clues: DigestEntry[];
  routine: DigestEntry[];
  quotes: DigestQuoteSnapshot[];
  quotes_degraded: boolean;
}

export type NotificationChannel = "feishu" | "wecom" | "email";
export type NotificationKind = "realtime" | "digest_morning" | "digest_evening" | "test";
export type DeliveryStatus = "pending" | "sending" | "sent" | "failed" | "skipped";
export type DigestSlot = "morning" | "evening";

export interface NotificationSettingsView {
  feishu_enabled: boolean;
  feishu_webhook_configured: boolean;
  feishu_webhook_masked: string | null;
  feishu_secret_configured: boolean;
  wecom_enabled: boolean;
  wecom_webhook_configured: boolean;
  wecom_webhook_masked: string | null;
  email_enabled: boolean;
  email_address: string | null;
  realtime_enabled: boolean;
  quiet_hours_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
  morning_digest_enabled: boolean;
  morning_digest_time: string;
  evening_digest_enabled: boolean;
  evening_digest_time: string;
  weekend_mute: boolean;
  timezone: string;
  updated_at: number | null;
}

export interface NotificationSettingsPatch {
  feishu_enabled?: boolean;
  feishu_webhook_url?: string | null;
  feishu_secret?: string | null;
  wecom_enabled?: boolean;
  wecom_webhook_url?: string | null;
  email_enabled?: boolean;
  email_address?: string | null;
  realtime_enabled?: boolean;
  quiet_hours_enabled?: boolean;
  quiet_start?: string;
  quiet_end?: string;
  morning_digest_enabled?: boolean;
  morning_digest_time?: string;
  evening_digest_enabled?: boolean;
  evening_digest_time?: string;
  weekend_mute?: boolean;
  timezone?: string;
}

export interface NotificationCapabilities {
  email_available: boolean;
  email_unavailable_reason: string | null;
  default_email: string;
  webhook_allowed_hosts: string[];
}

export interface NotificationSettingsResponse {
  settings: NotificationSettingsView;
  capabilities: NotificationCapabilities;
}

export interface DeliveryLogItem {
  id: string;
  channel: NotificationChannel;
  kind: NotificationKind;
  status: DeliveryStatus;
  title: string;
  attempts: number;
  http_status: number | null;
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
}

// ─── #69 批量粘贴导入自选股 ───

export type BatchResolveStatus = "matched" | "already_watched" | "ambiguous" | "not_found";

export interface BatchResolveItem {
  raw: string;
  normalized_code?: string | null;
  status: BatchResolveStatus;
  matched_entity?: EntityCandidate | null;
  candidates?: EntityCandidate[];
  reason?: string;
}

export interface BatchResolveResponse {
  total_parsed: number;
  duplicate_count: number;
  truncated_count: number;
  invalid_inputs: string[];
  remaining_quota: number;
  items: BatchResolveItem[];
}

export interface BatchAddFailure {
  entity_id: string;
  code: string;
  error: string;
}

export interface BatchAddResponse {
  ok: true;
  added: WatchlistEntry[];
  already_watched: string[];
  failed: BatchAddFailure[];
  count: number;
  limit: number;
  remaining: number;
}
