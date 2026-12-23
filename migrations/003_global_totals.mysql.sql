-- Setup Center MySQL Schema Migration 003: GOD MODE Global Live Round History & Feed Config

CREATE TABLE IF NOT EXISTS global_round_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  source_origin VARCHAR(255) NOT NULL,
  round_id VARCHAR(128) NOT NULL,
  transport VARCHAR(32) NOT NULL,
  dragon_total DOUBLE NOT NULL,
  tiger_total DOUBLE NOT NULL,
  tie_total DOUBLE NOT NULL DEFAULT 0,
  dragon_bets INT DEFAULT NULL,
  tiger_bets INT DEFAULT NULL,
  tie_bets INT DEFAULT NULL,
  active_players INT DEFAULT NULL,
  highest_side VARCHAR(16) DEFAULT NULL,
  lowest_side VARCHAR(16) DEFAULT NULL,
  difference DOUBLE NOT NULL DEFAULT 0,
  highest_pct DOUBLE DEFAULT NULL,
  lowest_pct DOUBLE DEFAULT NULL,
  tie_exposure DOUBLE DEFAULT NULL,
  round_started_at VARCHAR(64) DEFAULT NULL,
  last_event_at VARCHAR(64) NOT NULL,
  archived_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uq_global_round (source_origin, round_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS global_feed_config (
  id INT PRIMARY KEY,
  source_origin VARCHAR(255) NOT NULL DEFAULT 'https://up365.pro',
  ws_url VARCHAR(512) NOT NULL DEFAULT '',
  api_url VARCHAR(512) NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL,
  stale_after_ms INT NOT NULL DEFAULT 5000,
  poll_interval_ms INT NOT NULL DEFAULT 1500,
  field_mapping_json TEXT NOT NULL,
  updated_by VARCHAR(128) NOT NULL DEFAULT 'system',
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
