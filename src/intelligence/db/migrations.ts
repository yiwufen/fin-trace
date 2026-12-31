// 数据库迁移 — 按 user_version 递增执行，每版一个事务
// 表结构按阶段累积；新增列一律通过新迁移，禁止修改已发布版本

import type { IntelligenceDatabase } from "./database.js";
import { backfillSignalLevels } from "../services/signal.js";

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /** SQL 之外的数据回填：需要与写入路径共用同一套解析逻辑时使用，与 sql 在同一事务内执行 */
  backfill?: (db: IntelligenceDatabase) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "intelligence-core",
    sql: `
CREATE TABLE entities (
  id TEXT PRIMARY KEY,
  kg_entity_id TEXT UNIQUE,
  canonical_name TEXT NOT NULL,
  entity_type TEXT,
  resolution_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE entity_aliases (
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  PRIMARY KEY (entity_id, normalized_alias)
);

CREATE TABLE watchlists (
  user_id TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  created_at TEXT NOT NULL,
  baseline_at TEXT,
  settings TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, entity_id)
);

CREATE TABLE sync_jobs (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL,
  lease_until INTEGER,
  leased_by TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_sync_jobs_active
  ON sync_jobs(entity_id, type)
  WHERE status IN ('pending', 'running');

CREATE TABLE sync_states (
  entity_id TEXT PRIMARY KEY REFERENCES entities(id),
  status TEXT NOT NULL,
  last_attempt_at INTEGER,
  last_success_at INTEGER,
  coverage_from TEXT,
  coverage_to TEXT,
  limits TEXT NOT NULL DEFAULT '[]',
  next_run_at INTEGER,
  message TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE events (
  ku_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  event_time TEXT,
  published_at TEXT,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  cluster_id TEXT,
  source_name TEXT,
  source_url TEXT,
  payload TEXT
);

CREATE TABLE event_entities (
  ku_id TEXT NOT NULL REFERENCES events(ku_id) ON DELETE CASCADE,
  entity_id TEXT REFERENCES entities(id),
  mention TEXT NOT NULL,
  kg_entity_id TEXT,
  entity_type TEXT,
  role TEXT NOT NULL DEFAULT 'unknown',
  resolved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ku_id, mention, role)
);

CREATE TABLE intelligence_items (
  id TEXT PRIMARY KEY,
  target_entity_id TEXT NOT NULL REFERENCES entities(id),
  event_id TEXT NOT NULL REFERENCES events(ku_id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  relevance_reason TEXT NOT NULL,
  impact_status TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (target_entity_id, event_id, kind)
);

CREATE TABLE relations (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL REFERENCES entities(id),
  to_id TEXT NOT NULL REFERENCES entities(id),
  type TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  reviewed_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (from_id, to_id, type)
);

CREATE TABLE relation_evidence (
  relation_id TEXT NOT NULL REFERENCES relations(id) ON DELETE CASCADE,
  ku_id TEXT NOT NULL REFERENCES events(ku_id),
  PRIMARY KEY (relation_id, ku_id)
);

CREATE TABLE intelligence_paths (
  item_id TEXT NOT NULL REFERENCES intelligence_items(id) ON DELETE CASCADE,
  relation_id TEXT REFERENCES relations(id) ON DELETE SET NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (item_id, position)
);

CREATE TABLE user_item_states (
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES intelligence_items(id) ON DELETE CASCADE,
  read_at INTEGER,
  saved_at INTEGER,
  PRIMARY KEY (user_id, item_id)
);
`,
  },
  {
    version: 2,
    name: "intelligence-indexes",
    sql: `
CREATE INDEX idx_events_time ON events(event_time DESC);
CREATE INDEX idx_events_first_seen ON events(first_seen_at DESC);
CREATE INDEX idx_event_entities_entity ON event_entities(entity_id);
CREATE INDEX idx_items_target_time ON intelligence_items(target_entity_id, created_at DESC);
CREATE INDEX idx_items_kind ON intelligence_items(kind);
CREATE INDEX idx_watchlists_entity ON watchlists(entity_id);
CREATE INDEX idx_jobs_ready ON sync_jobs(status, run_after);
CREATE INDEX idx_aliases_norm ON entity_aliases(normalized_alias);
CREATE INDEX idx_user_states_saved ON user_item_states(user_id, saved_at);
`,
  },
  {
    version: 3,
    name: "relation-sync-tracking",
    sql: `
ALTER TABLE relations ADD COLUMN last_sync_at INTEGER;
`,
  },
  {
    version: 4,
    name: "event-evidence-fields",
    sql: `
ALTER TABLE events ADD COLUMN source_doc_id TEXT;
ALTER TABLE events ADD COLUMN evidence_texts TEXT;
ALTER TABLE events ADD COLUMN time_resolution TEXT;
ALTER TABLE events ADD COLUMN time_grain TEXT;
ALTER TABLE events ADD COLUMN confidence REAL;
`,
  },
  {
    version: 5,
    name: "feed-order-and-unread-baseline",
    // sort_at：事件发生时间的毫秒值（缺失时查询用 first_seen_at），情报流与公司档案统一按它倒序
    // baseline_ms：个人基线的毫秒值。原先按秒比较，会把首次建档时同一秒内生成的情报误判成基线之后
    sql: `
ALTER TABLE events ADD COLUMN sort_at INTEGER;
CREATE INDEX idx_events_sort ON events(sort_at DESC);
ALTER TABLE watchlists ADD COLUMN baseline_ms INTEGER;
`,
    // 已有数据在 JS 里回填，与 upsertEvent / insertWatch 用同一套时间解析，不依赖 SQLite 对日期字符串的理解
    backfill: backfillSortAndBaseline,
  },
  {
    version: 6,
    name: "watch-display-name",
    // display_name：用户关注时搜索命中的名称（档案名或别名）。合并节点的档案名可能很长或不是用户熟悉的叫法
    // （特斯拉 → "特斯拉汽车销售服务（雄安）有限公司"），关注列表、档案页与情报流优先显示它；为空时回退档案名
    sql: `
ALTER TABLE watchlists ADD COLUMN display_name TEXT;
`,
  },
  {
    version: 7,
    name: "market-bindings",
    // 公司共享自动匹配。个人校准跟随关注记录，空串表示主动解绑，NULL 表示沿用公司匹配。
    sql: `
ALTER TABLE entities ADD COLUMN market_secid TEXT;
ALTER TABLE entities ADD COLUMN market_symbol TEXT;
ALTER TABLE entities ADD COLUMN market_name TEXT;
ALTER TABLE entities ADD COLUMN market_bound_at INTEGER;
ALTER TABLE watchlists ADD COLUMN market_override TEXT;
ALTER TABLE watchlists ADD COLUMN market_override_name TEXT;
`,
  },
  {
    version: 8,
    name: "market-authority-and-watch-generation",
    sql: `
ALTER TABLE entities ADD COLUMN market_authoritative INTEGER NOT NULL DEFAULT 0;
-- V7 权威画像总是写入主体全称。丢弃来自前缀别名的旧推断，保留个人选择。
UPDATE entities SET market_secid=NULL, market_symbol=NULL, market_name=NULL, market_bound_at=NULL
 WHERE market_secid IS NOT NULL AND market_name <> canonical_name;
ALTER TABLE watchlists ADD COLUMN watch_generation TEXT;
UPDATE watchlists SET watch_generation=lower(hex(randomblob(16)));
CREATE TRIGGER watch_generation_after_insert AFTER INSERT ON watchlists
BEGIN
  UPDATE watchlists SET watch_generation=lower(hex(randomblob(16)))
    WHERE user_id=NEW.user_id AND entity_id=NEW.entity_id;
END;
`,
  },
  {
    version: 9,
    name: "market-profile-order-and-match-state",
    sql: `
ALTER TABLE entities ADD COLUMN market_profile_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entities ADD COLUMN market_match_state TEXT;
-- 旧版空结果未区分无候选和待确认，下次补齐时重新判断。
UPDATE entities SET market_bound_at=NULL WHERE market_secid IS NULL;
INSERT INTO schema_meta(key,value) VALUES ('market_profile_order','0');
`,
  },
  {
    version: 10,
    name: "invalidate-inferred-market-coverage",
    sql: `
-- V9 依据名称后缀推断的状态无法区分无候选和范围外股票。保留绑定和同名多股。
UPDATE entities SET market_bound_at=NULL, market_match_state=NULL
WHERE market_secid IS NULL AND market_match_state IN ('unsupported','unmatched');
`,
  },
  {
    version: 11,
    name: "signal-level-and-item-triage",
    sql: `
ALTER TABLE intelligence_items ADD COLUMN signal_level TEXT NOT NULL DEFAULT 'normal';
CREATE INDEX idx_items_signal_level ON intelligence_items(signal_level);
CREATE INDEX idx_items_event ON intelligence_items(event_id);

ALTER TABLE user_item_states ADD COLUMN dismissed_at INTEGER;
ALTER TABLE user_item_states ADD COLUMN dismiss_reason TEXT;
ALTER TABLE user_item_states ADD COLUMN manual_unread INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_user_states_dismissed ON user_item_states(user_id, dismissed_at);
`,
    backfill: backfillSignalLevels,
  },
  {
    version: 12,
    name: "digest-and-notifications",
    sql: `
CREATE TABLE IF NOT EXISTS user_notification_settings (
  user_id TEXT PRIMARY KEY,
  feishu_enabled INTEGER NOT NULL DEFAULT 0,
  feishu_webhook_url TEXT,
  feishu_secret TEXT,
  wecom_enabled INTEGER NOT NULL DEFAULT 0,
  wecom_webhook_url TEXT,
  email_enabled INTEGER NOT NULL DEFAULT 0,
  email_address TEXT,
  realtime_enabled INTEGER NOT NULL DEFAULT 1,
  quiet_hours_enabled INTEGER NOT NULL DEFAULT 1,
  quiet_start TEXT NOT NULL DEFAULT '22:30',
  quiet_end TEXT NOT NULL DEFAULT '07:30',
  morning_digest_enabled INTEGER NOT NULL DEFAULT 1,
  morning_digest_time TEXT NOT NULL DEFAULT '08:30',
  evening_digest_enabled INTEGER NOT NULL DEFAULT 0,
  evening_digest_time TEXT NOT NULL DEFAULT '18:00',
  weekend_mute INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  event_group_key TEXT,
  item_id TEXT,
  window_key TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  leased_by TEXT,
  payload_json TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  http_status INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nd_due
  ON notification_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_nd_user_recent
  ON notification_deliveries(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nd_user_deferred
  ON notification_deliveries(user_id, kind, status, created_at DESC);

CREATE TABLE IF NOT EXISTS digest_cursors (
  user_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  local_date TEXT NOT NULL,
  outcome TEXT NOT NULL,
  window_end_ms INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, slot, local_date)
);
`,
  },
  {
    version: 13,
    name: "sync-plane-and-indirect-alerts",
    sql: `
-- 1. 确定性同步游标表（支持单实体与批量 feed 断点续传）
CREATE TABLE IF NOT EXISTS sync_cursors (
  scope_key TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  cursor TEXT,
  corpus_version INTEGER,
  last_ingested_at TEXT,
  last_sync_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 2. 扩展共享 relations 表，承载 Neo4j 直连边元数据
ALTER TABLE relations ADD COLUMN relation_category TEXT;
ALTER TABLE relations ADD COLUMN subtype TEXT NOT NULL DEFAULT '';
ALTER TABLE relations ADD COLUMN source TEXT NOT NULL DEFAULT 'inferred_local';
ALTER TABLE relations ADD COLUMN confidence REAL;
ALTER TABLE relations ADD COLUMN evidence_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE relations ADD COLUMN first_seen TEXT;
ALTER TABLE relations ADD COLUMN last_seen TEXT;

CREATE INDEX IF NOT EXISTS idx_relations_from_status ON relations(from_id, verification_status);
CREATE INDEX IF NOT EXISTS idx_relations_to_status ON relations(to_id, verification_status);

-- 3. 用户级单条关联关系监控开关表（严格多用户隔离）
CREATE TABLE IF NOT EXISTS user_relation_watches (
  user_id TEXT NOT NULL,
  target_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation_id TEXT NOT NULL REFERENCES relations(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, target_entity_id, relation_id)
);

CREATE INDEX IF NOT EXISTS idx_urw_user_target
  ON user_relation_watches(user_id, target_entity_id, enabled);

-- 4. 间接关联预警三段式结构化元数据（JSON，可空，兼容存量数据）
ALTER TABLE intelligence_items ADD COLUMN alert_meta TEXT;
`,
  },
  {
    version: 14,
    name: "sync-master-data-role-snapshot-and-feedback",
    sql: `
-- 1. 实体主数据（Sync /entities/search 回写）：上游短名、请求序号（防旧回复覆盖新结果）、上游明确无 A/H 映射标记
ALTER TABLE entities ADD COLUMN master_short_name TEXT;
ALTER TABLE entities ADD COLUMN master_search_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entities ADD COLUMN master_no_market INTEGER NOT NULL DEFAULT 0 CHECK (master_no_market IN (0, 1));

-- 2. 事件参与方权威快照时间（epoch ms）；有值后 Sync 完整闭集角色列表整份替换该 KU 的 event_entities
ALTER TABLE events ADD COLUMN participant_snapshot_at INTEGER;

-- 3. 用户反馈幂等记录：(user_id, ku_id, label) 联合主键；不引用 item ID 或 watchlist，取消关注后保留
CREATE TABLE IF NOT EXISTS user_item_feedback (
  user_id TEXT NOT NULL,
  ku_id TEXT NOT NULL REFERENCES events(ku_id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (label IN ('useful', 'noise', 'wrong_attribution')),
  external_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'retryable', 'rejected')),
  upstream_feedback_id TEXT,
  last_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_attempt_at INTEGER,
  lease_token TEXT,
  lease_until INTEGER,
  PRIMARY KEY (user_id, ku_id, label)
);

-- 4. 每用户真实上游尝试（清理过期槽后统计近 60 秒，用于 10 次/分钟防刷）
CREATE TABLE IF NOT EXISTS feedback_attempts (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_attempts_user_time
  ON feedback_attempts(user_id, attempted_at);
CREATE INDEX IF NOT EXISTS idx_feedback_attempts_time
  ON feedback_attempts(attempted_at);
`,
    // 存量按本地已知角色重算：mentioned_only 与旧 unknown 写法混合同样命中泛提及 low
    backfill: backfillSignalLevels,
  },
];

function backfillSortAndBaseline(db: IntelligenceDatabase): void {
  const updateEvent = db.prepare("UPDATE events SET sort_at = ? WHERE ku_id = ?");
  for (const row of db.all<{ ku_id: string; event_time: string | null }>("SELECT ku_id, event_time FROM events")) {
    // 与 upsertEvent 一致：只认能解析的事件时间，解析不了时留空，查询回退到 first_seen_at
    const parsed = row.event_time ? Date.parse(row.event_time) : Number.NaN;
    updateEvent.run(Number.isFinite(parsed) ? parsed : null, row.ku_id);
  }
  const updateWatch = db.prepare(
    "UPDATE watchlists SET baseline_ms = ? WHERE user_id = ? AND entity_id = ? AND baseline_at IS NOT NULL AND baseline_ms IS NULL",
  );
  for (const row of db.all<{ user_id: string; entity_id: string; baseline_at: string | null }>(
    "SELECT user_id, entity_id, baseline_at FROM watchlists",
  )) {
    if (!row.baseline_at) continue;
    const parsed = Date.parse(row.baseline_at);
    if (Number.isFinite(parsed)) updateWatch.run(parsed, row.user_id, row.entity_id);
  }
}

export function runMigrations(db: IntelligenceDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  const row = db.get<{ user_version: number }>("PRAGMA user_version");
  let current = row?.user_version ?? 0;

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      migration.backfill?.(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    });
    current = migration.version;
  }
}

