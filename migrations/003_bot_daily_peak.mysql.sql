-- Setup Center MySQL Schema Migration 003: Highest balance per site and day (Max Daily Loss survives restarts)

CREATE TABLE IF NOT EXISTS bot_daily_peak (
  site VARCHAR(255) NOT NULL,
  day VARCHAR(10) NOT NULL,
  balance DOUBLE NOT NULL,
  PRIMARY KEY (site, day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
