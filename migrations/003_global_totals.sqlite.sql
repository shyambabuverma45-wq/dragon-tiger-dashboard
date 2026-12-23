-- Setup Center SQLite Schema Migration 003: GOD MODE Global Live Round History & Feed Config

CREATE TABLE IF NOT EXISTS global_round_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_origin TEXT NOT NULL,
  round_id TEXT NOT NULL,
  transport TEXT NOT NULL,
  dragon_total REAL NOT NULL,
  tiger_total REAL NOT NULL,
  tie_total REAL NOT NULL DEFAULT 0,
  dragon_bets INTEGER DEFAULT NULL,
  tiger_bets INTEGER DEFAULT NULL,
  tie_bets INTEGER DEFAULT NULL,
  active_players INTEGER DEFAULT NULL,
  highest_side TEXT DEFAULT NULL CHECK (highest_side IN ('Dragon', 'Tiger') OR highest_side IS NULL),
  lowest_side TEXT DEFAULT NULL CHECK (lowest_side IN ('Dragon', 'Tiger') OR lowest_side IS NULL),
  difference REAL NOT NULL DEFAULT 0,
  highest_pct REAL DEFAULT NULL,
  lowest_pct REAL DEFAULT NULL,
  tie_exposure REAL DEFAULT NULL,
  round_started_at TEXT DEFAULT NULL,
  last_event_at TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  UNIQUE(source_origin, round_id)
);

CREATE TABLE IF NOT EXISTS global_feed_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source_origin TEXT NOT NULL DEFAULT 'https://up365.pro',
  ws_url TEXT NOT NULL DEFAULT '',
  api_url TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL DEFAULT '',
  stale_after_ms INTEGER NOT NULL DEFAULT 5000,
  poll_interval_ms INTEGER NOT NULL DEFAULT 1500,
  field_mapping_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL
);
