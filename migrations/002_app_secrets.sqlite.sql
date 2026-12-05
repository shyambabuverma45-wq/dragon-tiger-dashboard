-- Setup Center SQLite Schema Migration 002: Auto-persisted server secrets

CREATE TABLE IF NOT EXISTS app_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL
);
