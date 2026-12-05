-- Setup Center MySQL 8+ Production Migration 001

CREATE TABLE IF NOT EXISTS schema_migrations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(128) NOT NULL UNIQUE,
  applied_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS setup_users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role ENUM('master_admin', 'operator', 'auditor') NOT NULL,
  disabled TINYINT(1) NOT NULL DEFAULT 0,
  totp_secret_enc TEXT NOT NULL,
  totp_enabled TINYINT(1) NOT NULL DEFAULT 0,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until VARCHAR(64) DEFAULT NULL,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS setup_sessions (
  id VARCHAR(64) PRIMARY KEY,
  user_id INT NOT NULL,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  csrf_token VARCHAR(128) NOT NULL,
  expires_at VARCHAR(64) NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  revoked_at VARCHAR(64) DEFAULT NULL,
  CONSTRAINT fk_setup_sessions_user FOREIGN KEY (user_id) REFERENCES setup_users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  user_id INT DEFAULT NULL,
  success TINYINT(1) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  ip VARCHAR(64) NOT NULL,
  created_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS house_accounts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  label VARCHAR(128) NOT NULL,
  house_username VARCHAR(64) NOT NULL UNIQUE,
  role ENUM('master_admin', 'operator', 'auditor') NOT NULL,
  currency VARCHAR(16) NOT NULL DEFAULT 'USD',
  balance DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  active TINYINT(1) NOT NULL DEFAULT 1,
  notes TEXT NOT NULL,
  created_by VARCHAR(64) NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS site_connections (
  id INT PRIMARY KEY,
  site_url VARCHAR(512) NOT NULL DEFAULT '',
  house_username_enc TEXT NOT NULL,
  house_password_enc TEXT NOT NULL,
  admin_login_url VARCHAR(512) NOT NULL DEFAULT '',
  admin_username_enc TEXT NOT NULL,
  admin_password_enc TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'disconnected',
  last_tested_at VARCHAR(64) DEFAULT NULL,
  last_error TEXT NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS api_discovery (
  id INT PRIMARY KEY,
  site_url VARCHAR(512) NOT NULL DEFAULT '',
  endpoints_json JSON NOT NULL,
  field_mapping_json JSON NOT NULL,
  confidence_json JSON NOT NULL,
  poll_samples_json JSON NOT NULL,
  verified TINYINT(1) NOT NULL DEFAULT 0,
  totals_available TINYINT(1) NOT NULL DEFAULT 0,
  house_only_totals_url VARCHAR(512) NOT NULL DEFAULT '',
  captured_request_notes TEXT NOT NULL,
  blocked_reason TEXT NOT NULL,
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS setup_settings (
  id INT PRIMARY KEY,
  bet_limit_preset VARCHAR(32) NOT NULL DEFAULT '1000',
  bet_limit DECIMAL(18,2) NOT NULL DEFAULT 1000.00,
  settings_json JSON NOT NULL,
  updated_by VARCHAR(64) NOT NULL DEFAULT 'system',
  updated_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bot_entries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  round_id VARCHAR(64) NOT NULL,
  side ENUM('Dragon', 'Tiger', 'Tie') NOT NULL,
  amount DECIMAL(18,2) NOT NULL,
  dry_run TINYINT(1) NOT NULL DEFAULT 1,
  status VARCHAR(32) NOT NULL,
  server_response TEXT NOT NULL,
  created_by VARCHAR(64) NOT NULL,
  created_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS setup_audit_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  actor VARCHAR(64) NOT NULL,
  action VARCHAR(128) NOT NULL,
  category VARCHAR(64) NOT NULL,
  detail TEXT NOT NULL,
  created_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS db_backups (
  id VARCHAR(64) PRIMARY KEY,
  created_by VARCHAR(64) NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  payload_json LONGTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
