// 情报模块前端类型 — 与 src/intelligence/types.ts 的 API 契约对齐

export type EntityResolutionStatus = "verified" | "ambiguous" | "unresolved";

export interface EntityRecord {
  id: string;
  kg_entity_id: string | null;
  canonical_name: string;
  entity_type: string | null;
  resolution_status: EntityResolutionStatus;
  created_at: string;
  updated_at: string;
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
}

export interface EntitySearchResponse {
  query: string;
  candidates: EntityCandidate[];
  ambiguous: boolean;
  source: "local" | "kg";
  degraded: boolean;
  message: string;
}

export interface EntityDetail {
  entity: EntityRecord;
  aliases: string[];
  watching: boolean;
  /** 已关注且关注时记下了用户搜索命中的名称；否则为 null，界面显示档案名 */
  display_name: string | null;
  sync_status: SyncStatus | null;
  event_count: number;
}

export interface WatchSettings {
  notify_direct: boolean;
  notify_indirect: boolean;
}

export type SyncStatusKind =
  | "initializing" | "ready" | "empty" | "partial" | "stale" | "failed" | "unsupported";

export interface SyncStatus {
  entity_id: string;
  status: SyncStatusKind;
  /** 直接同步任务正在执行或已到期待领取；仅在 true 时出现，徽标展示上优先于 status */
  syncing?: boolean;
  last_attempt_at: number | null;
  last_success_at: number | null;
  coverage_from: string | null;
  coverage_to: string | null;
  limits: string[];
  next_run_at: number | null;
  message: string;
}

export interface WatchlistEntry {
  unread_count?: number;
  entity_id: string;
  canonical_name: string;
  /** 用户关注时搜索命中的名称；为空时显示档案名 */
  display_name: string | null;
  entity_type: string | null;
  resolution_status: EntityResolutionStatus;
  created_at: string;
  baseline_at: string | null;
  settings: WatchSettings;
  sync_status: SyncStatus | null;
}

export interface WatchlistResponse {
  items: WatchlistEntry[];
  count: number;
  limit: number;
  remaining: number;
}

export interface EventParticipant {
  mention: string;
  entity_id: string | null;
  kg_entity_id: string | null;
  entity_type: string | null;
  role: string;
  resolved: boolean;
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

export interface EntityEventItem extends EventRecord {
  signal_level?: SignalLevel;
}

export interface EntityEventsResponse {
  items: EntityEventItem[];
  next_cursor?: string | null;
  total_count?: number;
  available_event_types?: string[];
  coverage: SyncStatus | null;
}

export type IntelligenceKind = "direct" | "indirect";
export type ImpactStatus = "unknown" | "potential" | "confirmed";
export type SignalLevel = "high" | "normal" | "low";
export type FeedTopic = "risk" | "capital" | "earnings" | "business" | "personnel";
export type DismissReason = "pan_mention" | "not_interested" | "wrong_entity";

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

export interface FeedItem {
  id: string;
  target_entity_id: string;
  target_entity_name: string;
  event_id: string;
  kind: IntelligenceKind;
  signal_level?: SignalLevel;
  title: string;
  summary: string;
  relevance_reason: string;
  impact_status: ImpactStatus;
  created_at: number;
  read_at: number | null;
  saved_at: number | null;
  dismissed_at?: number | null;
  dismiss_reason?: DismissReason | null;
  /** 所属公司已被本人取消关注（仅可能出现在收藏与证据详情中） */
  is_unwatched: boolean;
  paths: IntelligencePathRecord[];
  event: EventRecord;
  /** 这张卡片涉及的全部关注公司（含代表条目的公司）；只有一家时省略 */
  target_entity_names?: string[];
  /** 同一事件的其余记录；没有时省略 */
  related?: FeedRelatedItem[];
}

/** 同一事件被上游收录成多条记录，或涉及多家关注公司时，卡片合并展示，其余记录放在这里 */
export interface FeedRelatedItem {
  id: string;
  ku_id: string;
  target_entity_id: string;
  target_entity_name: string;
  kind: IntelligenceKind;
  signal_level?: SignalLevel;
  title: string;
  source_name: string | null;
  event_time: string | null;
}

export interface FeedCoverage {
  watchlist_count: number;
  /** 已完成同步的公司数：已更新、确认无记录或有数据但未完全覆盖 */
  ready_count: number;
  /** 尚在建立档案的公司数 */
  initializing_count: number;
  last_success_at: number | null;
  limits: string[];
}

export interface FeedResponse {
  items: FeedItem[];
  next_cursor: string | null;
  hidden_low_count?: number;
  coverage: FeedCoverage;
}

export type RelationVerification = "explicit" | "inferred" | "unverified" | "expired";

export interface RelationRecord {
  id: string;
  from_id: string;
  from_name: string;
  to_id: string;
  to_name: string;
  type: string;
  verification_status: RelationVerification;
  valid_from: string | null;
  valid_to: string | null;
  reviewed_at: number | null;
  evidence_ku_ids: string[];
  updated_at: number;
  last_sync_at: number | null;
}

export interface RelationsResponse {
  items: RelationRecord[];
}

export interface EvidenceResponse {
  item: Omit<FeedItem, "event">;
  event: EventRecord;
  target: EntityRecord;
  /** 关注公司的显示名：用户搜索命中的名称优先，否则为档案名 */
  target_name: string;
  relation: RelationRecord | null;
  limitations: string[];
}

export interface SavedResponse {
  items: FeedItem[];
  next_cursor: string | null;
}

export interface IntelligenceStatus {
  enabled: boolean;
  available: boolean;
  indirect_enabled: boolean;
  limits?: { watchlist_per_user: number; relations_per_entity: number };
  sync?: { direct_interval_hours: number; indirect_interval_hours: number };
  message?: string;
}

export interface FeedQuery {
  entity_id?: string | null;
  kind?: IntelligenceKind | null;
  signal_level?: SignalLevel | string | null;
  hide_low?: boolean;
  topic?: FeedTopic | string | null;
  unread?: boolean;
  q?: string | null;
  cursor?: string | null;
  limit?: number;
}

export interface EntityEventsQuery {
  limit?: number;
  cursor?: string | null;
  event_type?: string | null;
  topic?: FeedTopic | null;
}

export interface UnreadCountResponse {
  count: number;
  high_count?: number;
  low_count?: number;
}

export interface Stock { secid: string; symbol: string; name: string }
export interface Quote {
  secid: string; price: number | null; change: number | null; change_pct: number | null;
  open: number | null; high: number | null; low: number | null;
  source: string | null; market_time: string | null; stale: boolean; as_of: string | null;
}
export interface WatchQuote { entity_id: string; secid: string | null; quote: Quote | null; pending: boolean; degraded: boolean }
export interface Bar { date: string; open: number; close: number; high: number; low: number }
export interface Anchor { date: string; risk: boolean; event: EventRecord }
export type Market = { status: "unsupported" | "no_results" | "ambiguous" | "unmatched" | "unbound" | "unavailable" } | {
  status: "bound"; stock: Stock; quote: Quote | null; bars: Bar[]; history_stale: boolean; anchors: Anchor[];
}
