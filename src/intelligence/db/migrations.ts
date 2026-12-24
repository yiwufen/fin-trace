// 数据库迁移 — 按 user_version 递增执行，每版一个事务
// 表结构按阶段累积；新增列一律通过新迁移，禁止修改已发布版本

import type { IntelligenceDatabase } from "./database.js";

export interface Migration {
  version: number;
  name: string;
  sql: string;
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
];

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
      db.exec(`PRAGMA user_version = ${migration.version}`);
    });
    current = migration.version;
  }
}

