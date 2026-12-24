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
  last_attempt_at: number | null;
  last_success_at: number | null;
  coverage_from: string | null;
  coverage_to: string | null;
  limits: string[];
  next_run_at: number | null;
  message: string;
}

export interface WatchlistEntry {
  entity_id: string;
  canonical_name: string;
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

export interface EntityEventsResponse {
  items: EventRecord[];
  coverage: SyncStatus | null;
}

export type IntelligenceKind = "direct" | "indirect";
export type ImpactStatus = "unknown" | "potential" | "confirmed";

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
  title: string;
  summary: string;
  relevance_reason: string;
  impact_status: ImpactStatus;
  created_at: number;
  read_at: number | null;
  saved_at: number | null;
  paths: IntelligencePathRecord[];
  event: EventRecord;
}

export interface FeedCoverage {
  watchlist_count: number;
  ready_count: number;
  last_success_at: number | null;
  limits: string[];
}

export interface FeedResponse {
  items: FeedItem[];
  next_cursor: string | null;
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
  kind?: IntelligenceKind | null;
  unread?: boolean;
  cursor?: string | null;
  limit?: number;
}
