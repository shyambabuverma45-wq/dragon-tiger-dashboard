-- Setup Center MySQL Schema Migration 002: Auto-persisted server secrets

CREATE TABLE IF NOT EXISTS app_secrets (
  name VARCHAR(128) PRIMARY KEY,
  value TEXT NOT NULL,
  created_at VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
