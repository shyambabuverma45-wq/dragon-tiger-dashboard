-- Setup Center SQLite Schema Migration 003: Highest balance per site and day (Max Daily Loss survives restarts)

CREATE TABLE IF NOT EXISTS bot_daily_peak (
  site TEXT NOT NULL,
  day TEXT NOT NULL,
  balance REAL NOT NULL,
  PRIMARY KEY (site, day)
);
