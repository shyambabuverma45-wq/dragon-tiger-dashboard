import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {redactSecrets} from '../agent/securityPolicy.ts';
import {
  buildOtpAuthUri,
  decryptSecret,
  encryptSecret,
  generateRandomToken,
  generateTotpSecret,
  hashPassword,
  hashSessionToken,
  initializeAutoEncryptionKeySync,
  validateStrongPassword,
  verifyPassword,
  verifyTotpCode,
} from './crypto.ts';
import {applySqliteMigrationsSync, SqliteSqlDriver} from './sqlDriver.ts';
import {
  DEFAULT_GLOBAL_FIELD_MAPPING,
  DEFAULT_GLOBAL_SOURCE_ORIGIN,
  DEFAULT_GLOBAL_STALE_MS,
  type GlobalArchivedRound,
  type GlobalFieldMapping,
  type GlobalFeedTransport,
  type MainBetSide,
} from '../engine/globalTotalReader.ts';
import type {
  ApiDiscoveryState,
  BackupMeta,
  BetLimitPreset,
  DiscoveryEndpoints,
  DiscoveryFieldMapping,
  DiscoveryPollSample,
  FieldConfidence,
  HouseAccountRecord,
  LoginHistoryRow,
  SetupAuditRow,
  SetupSettingsBundle,
  SetupStrategyRiskSettings,
  SetupUserPublic,
  SetupUserRole,
  SiteConnectionPublic,
} from './types.ts';

export const PRESET_LIMIT_VALUES: Record<Exclude<BetLimitPreset, 'custom'>, number> = {
  '200': 200,
  '500': 500,
  '1000': 1000,
  '2000': 2000,
  '5000': 5000,
  '10000': 10000,
};

export const SAFE_DEFAULT_SETTINGS: SetupStrategyRiskSettings = {
  strategy: 'lowest',
  threshold: 100,
  lastNSeconds: 3,
  maxEntriesPerRound: 1,
  tieBetOnEqual: true,
  tieBetAmount: 50,
  maxTieBet: 200,
  payoutDragon: 1,
  payoutTiger: 1,
  payoutTie: 8,
  maxVpPerRound: 2000,
  maxDailyLoss: 5000,
  minBalance: 500,
  exposureThreshold: 500,
  circuitBreakerEnabled: true,
  duplicateEntryProtection: true,
  staleDataSeconds: 2,
  betStep: 100,
  dtTieRefund: 0.5,
};

export const EMPTY_DISCOVERY_ENDPOINTS: DiscoveryEndpoints = {
  loginUrl: '',
  roundUrl: '',
  totalsUrl: '',
  balanceUrl: '',
  betUrl: '',
  wsUrl: '',
  openApiUrl: '',
};

export const EMPTY_FIELD_MAPPING: DiscoveryFieldMapping = {
  roundId: '',
  timer: '',
  dragonTotal: '',
  tigerTotal: '',
  tieTotal: '',
  balance: '',
  betSide: 'side',
  betAmount: 'amount',
};

export const EMPTY_CONFIDENCE: Record<keyof DiscoveryFieldMapping, FieldConfidence> = {
  roundId: 'unmapped',
  timer: 'unmapped',
  dragonTotal: 'unmapped',
  tigerTotal: 'unmapped',
  tieTotal: 'unmapped',
  balance: 'unmapped',
  betSide: 'unmapped',
  betAmount: 'unmapped',
};

export interface SiteConnectionSecrets {
  siteUrl: string;
  adminLoginUrl: string;
  houseUsername: string;
  housePassword: string;
  adminUsername: string;
  adminPassword: string;
  apiKey: string;
}

export interface SessionRecord {
  sessionId: string;
  user: SetupUserPublic;
  csrfToken: string;
  expiresAt: string;
}

const VALID_ROLES = new Set<SetupUserRole>(['master_admin', 'operator', 'auditor']);

const LOCKOUT_MAX_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function nowIso(): string {
  return new Date().toISOString();
}

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function computeDailyLossWarning(
  maxDailyLoss: number,
  betLimit: number
): string | null {
  if (Number.isFinite(maxDailyLoss) && Number.isFinite(betLimit) && maxDailyLoss < betLimit) {
    return `Warning: Max daily loss (${maxDailyLoss}) is below the selected bet limit (${betLimit}). Increase Max Daily Loss or lower the Bet Limit.`;
  }
  return null;
}

export function validateStrategyRiskSettings(
  raw: Partial<SetupStrategyRiskSettings>
): {ok: true; settings: SetupStrategyRiskSettings} | {ok: false; error: string} {
  const merged: SetupStrategyRiskSettings = {
    ...SAFE_DEFAULT_SETTINGS,
    ...raw,
  };

  if (merged.strategy !== 'lowest' && merged.strategy !== 'exposure') {
    return {ok: false, error: 'Strategy must be "lowest" or "exposure".'};
  }

  const numericChecks: Array<[keyof SetupStrategyRiskSettings, number, number, string]> = [
    ['threshold', 0, 10_000_000, 'Threshold'],
    ['lastNSeconds', 1, 60, 'Last N seconds'],
    ['maxEntriesPerRound', 1, 20, 'Max entries per round'],
    ['tieBetAmount', 0, 1_000_000, 'Tie bet amount'],
    ['maxTieBet', 0, 1_000_000, 'Max tie bet'],
    ['payoutDragon', 0.1, 100, 'Dragon payout'],
    ['payoutTiger', 0.1, 100, 'Tiger payout'],
    ['payoutTie', 1, 100, 'Tie payout'],
    ['maxVpPerRound', 1, 100_000_000, 'Max amount per round'],
    ['maxDailyLoss', 0, 100_000_000, 'Max daily loss'],
    ['minBalance', 0, 100_000_000, 'Minimum balance'],
    ['exposureThreshold', 0, 100_000_000, 'Exposure threshold'],
    ['staleDataSeconds', 1, 30, 'Stale data limit (seconds)'],
    ['betStep', 1, 1_000_000, 'Bet rounding step'],
    ['dtTieRefund', 0, 1, 'Tie refund ratio'],
  ];

  for (const [key, min, max, label] of numericChecks) {
    const val = Number(merged[key]);
    if (!Number.isFinite(val) || val < min || val > max) {
      return {ok: false, error: `${label} must be between ${min} and ${max}.`};
    }
    (merged as unknown as Record<string, unknown>)[key] = val;
  }

  merged.tieBetOnEqual = Boolean(merged.tieBetOnEqual);
  merged.circuitBreakerEnabled = Boolean(merged.circuitBreakerEnabled);
  merged.duplicateEntryProtection = Boolean(merged.duplicateEntryProtection);

  return {ok: true, settings: merged};
}

export class SetupDatabase {
  readonly dbPath: string;
  readonly sqlDriver: SqliteSqlDriver;
  private db: DatabaseSync;
  private migrationName = '001_setup_center.sqlite.sql';

  constructor(opts?: {dbPath?: string; workspaceRoot?: string; skipAutoKeyInit?: boolean}) {
    const workspaceRoot = path.resolve(opts?.workspaceRoot || process.cwd());
    if (opts?.dbPath) {
      this.dbPath = opts.dbPath;
    } else {
      const dataDir = path.join(workspaceRoot, '.agent-data');
      fs.mkdirSync(dataDir, {recursive: true});
      this.dbPath = path.join(dataDir, 'setup-center.db');
    }
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), {recursive: true});
    }

    this.sqlDriver = new SqliteSqlDriver(this.dbPath);
    this.db = this.sqlDriver.getRawDatabase();
    this.applyMigrations(workspaceRoot);
    this.ensureSingletons();
    if (!opts?.skipAutoKeyInit) {
      initializeAutoEncryptionKeySync(
        this.sqlDriver,
        process.env,
        this.dbPath !== ':memory:'
      );
    }
  }

  private applyMigrations(workspaceRoot: string): void {
    const applied = applySqliteMigrationsSync(this.sqlDriver, workspaceRoot);
    if (applied.length > 0) {
      this.migrationName = applied[applied.length - 1];
    }
  }

  private ensureSingletons(): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO site_connections (
          id, site_url, house_username_enc, house_password_enc,
          admin_login_url, admin_username_enc, admin_password_enc, api_key_enc,
          status, last_tested_at, last_error, updated_at
        ) VALUES (1, '', '', '', '', '', '', '', 'disconnected', NULL, '', ?)`
      )
      .run(now);

    this.db
      .prepare(
        `INSERT OR IGNORE INTO api_discovery (
          id, site_url, endpoints_json, field_mapping_json, confidence_json,
          poll_samples_json, verified, totals_available, house_only_totals_url,
          captured_request_notes, blocked_reason, updated_at
        ) VALUES (1, '', ?, ?, ?, '[]', 0, 0, '', '', 'Totals endpoint not discovered yet.', ?)`
      )
      .run(
        JSON.stringify(EMPTY_DISCOVERY_ENDPOINTS),
        JSON.stringify(EMPTY_FIELD_MAPPING),
        JSON.stringify(EMPTY_CONFIDENCE),
        now
      );

    this.db
      .prepare(
        `INSERT OR IGNORE INTO setup_settings (
          id, bet_limit_preset, bet_limit, settings_json, updated_by, updated_at
        ) VALUES (1, '1000', 1000, ?, 'system', ?)`
      )
      .run(JSON.stringify(SAFE_DEFAULT_SETTINGS), now);
  }

  ping(): boolean {
    return this.sqlDriver.ping();
  }

  getMigrationName(): string {
    return this.migrationName;
  }

  getAppSecretMetadata(name: string): {exists: boolean; createdAt: string | null} {
    const row = this.sqlDriver.queryOne<{created_at: string}>(
      'SELECT created_at FROM app_secrets WHERE name = ?',
      [name]
    );
    return row
      ? {exists: true, createdAt: String(row.created_at)}
      : {exists: false, createdAt: null};
  }

  close(): void {
    this.sqlDriver.close();
  }

  // ---------------------------------------------------------------------------
  // Step 1: Master Admin, Login, Lockout, 2FA, Users, House Accounts
  // ---------------------------------------------------------------------------

  needsMasterAdmin(): boolean {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM setup_users WHERE role = 'master_admin'`)
      .get() as {cnt: number};
    return Number(row?.cnt || 0) === 0;
  }

  private mapUserRow(row: Record<string, unknown>): SetupUserPublic {
    return {
      id: Number(row.id),
      username: String(row.username),
      role: String(row.role) as SetupUserRole,
      disabled: Boolean(row.disabled),
      totpEnabled: Boolean(row.totp_enabled),
      failedAttempts: Number(row.failed_attempts || 0),
      lockedUntil: row.locked_until ? String(row.locked_until) : null,
      createdAt: String(row.created_at),
    };
  }

  createMasterAdmin(
    username: string,
    password: string,
    ip = 'unknown'
  ): {ok: true; user: SetupUserPublic} | {ok: false; error: string} {
    if (!this.needsMasterAdmin()) {
      return {ok: false, error: 'Master Admin already exists. Please sign in.'};
    }
    const cleanUser = String(username ?? '').trim();
    if (!/^[a-zA-Z0-9_.@-]{3,64}$/.test(cleanUser)) {
      return {
        ok: false,
        error: 'Customer ID must be 3-64 characters (letters, numbers, @, dot, underscore, hyphen).',
      };
    }
    const pwCheck = validateStrongPassword(password);
    if (!pwCheck.ok) return pwCheck;

    const now = nowIso();
    const hash = hashPassword(password);
    const result = this.db
      .prepare(
        `INSERT INTO setup_users (
          username, password_hash, role, disabled, totp_secret_enc, totp_enabled,
          failed_attempts, locked_until, created_at, updated_at
        ) VALUES (?, ?, 'master_admin', 0, '', 0, 0, NULL, ?, ?)`
      )
      .run(cleanUser, hash, now, now);

    const userRow = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as Record<string, unknown>;
    const user = this.mapUserRow(userRow);
    this.logAudit(cleanUser, 'master_admin_created', 'auth', `Created Master Admin ${cleanUser}`);
    this.db
      .prepare(
        `INSERT INTO login_history (username, user_id, success, reason, ip, created_at)
         VALUES (?, ?, 1, 'Master Admin initial account created', ?, ?)`
      )
      .run(cleanUser, user.id, ip, now);

    return {ok: true, user};
  }

  login(
    username: string,
    password: string,
    totpCode: string | undefined,
    ip = 'unknown'
  ):
    | {ok: true; user: SetupUserPublic; sessionToken: string; csrfToken: string}
    | {ok: false; status: number; error: string; requiresTotp?: boolean} {
    const cleanUser = String(username ?? '').trim();
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();

    const row = this.db
      .prepare('SELECT * FROM setup_users WHERE username = ?')
      .get(cleanUser) as Record<string, unknown> | undefined;

    const recordAttempt = (userId: number | null, success: boolean, reason: string) => {
      this.db
        .prepare(
          `INSERT INTO login_history (username, user_id, success, reason, ip, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(cleanUser || '(empty)', userId, success ? 1 : 0, reason, ip, now);
    };

    if (!row) {
      recordAttempt(null, false, 'Unknown username');
      return {ok: false, status: 401, error: 'Invalid username or password.'};
    }

    const userId = Number(row.id);
    if (Boolean(row.disabled)) {
      recordAttempt(userId, false, 'Account disabled');
      return {ok: false, status: 403, error: 'This account is disabled.'};
    }

    if (row.locked_until) {
      const lockedMs = Date.parse(String(row.locked_until));
      if (Number.isFinite(lockedMs) && lockedMs > nowMs) {
        const remainSec = Math.max(1, Math.ceil((lockedMs - nowMs) / 1000));
        recordAttempt(userId, false, `Locked (${remainSec}s remaining)`);
        return {
          ok: false,
          status: 423,
          error: `Account temporarily locked due to failed attempts. Try again in ${remainSec} seconds.`,
        };
      }
    }

    if (!verifyPassword(String(password ?? ''), String(row.password_hash))) {
      const nextAttempts = Number(row.failed_attempts || 0) + 1;
      const shouldLock = nextAttempts >= LOCKOUT_MAX_ATTEMPTS;
      const lockedUntil = shouldLock ? new Date(nowMs + LOCKOUT_DURATION_MS).toISOString() : null;
      this.db
        .prepare(
          `UPDATE setup_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?`
        )
        .run(nextAttempts, lockedUntil, now, userId);

      if (shouldLock) {
        recordAttempt(userId, false, 'Locked for 5 minutes after 5 failed attempts');
        this.logAudit(cleanUser, 'account_locked', 'auth', '5 failed login attempts (5-min lockout)');
        return {
          ok: false,
          status: 423,
          error: 'Too many failed login attempts. Account locked for 5 minutes.',
        };
      }

      const remaining = LOCKOUT_MAX_ATTEMPTS - nextAttempts;
      recordAttempt(userId, false, `Invalid password (${remaining} tries left)`);
      return {
        ok: false,
        status: 401,
        error: `Invalid username or password (${remaining} attempt${remaining === 1 ? '' : 's'} remaining before 5-minute lockout).`,
      };
    }

    if (Boolean(row.totp_enabled)) {
      const cleanCode = String(totpCode ?? '').trim();
      if (!cleanCode) {
        return {
          ok: false,
          status: 401,
          requiresTotp: true,
          error: '2FA verification code is required.',
        };
      }
      const secret = decryptSecret(String(row.totp_secret_enc || ''));
      if (!secret || !verifyTotpCode(secret, cleanCode, nowMs)) {
        const nextAttempts = Number(row.failed_attempts || 0) + 1;
        const shouldLock = nextAttempts >= LOCKOUT_MAX_ATTEMPTS;
        const lockedUntil = shouldLock ? new Date(nowMs + LOCKOUT_DURATION_MS).toISOString() : null;
        this.db
          .prepare(
            `UPDATE setup_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?`
          )
          .run(nextAttempts, lockedUntil, now, userId);
        recordAttempt(userId, false, 'Invalid 2FA code');
        return {
          ok: false,
          status: shouldLock ? 423 : 401,
          requiresTotp: true,
          error: shouldLock
            ? 'Too many failed 2FA attempts. Account locked for 5 minutes.'
            : 'Invalid 2FA verification code.',
        };
      }
    }

    this.db
      .prepare(
        `UPDATE setup_users SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?`
      )
      .run(now, userId);

    const sessionToken = generateRandomToken(32);
    const csrfToken = generateRandomToken(24);
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();

    this.db
      .prepare(
        `INSERT INTO setup_sessions (id, user_id, token_hash, csrf_token, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, userId, hashSessionToken(sessionToken), csrfToken, expiresAt, now);

    recordAttempt(userId, true, 'Signed in');
    this.logAudit(cleanUser, 'login_success', 'auth', `Signed in from ${ip}`);

    return {
      ok: true,
      user: this.mapUserRow({
        ...row,
        failed_attempts: 0,
        locked_until: null,
      }),
      sessionToken,
      csrfToken,
    };
  }

  createSessionForUser(userId: number): {sessionToken: string; csrfToken: string} {
    const nowMs = Date.now();
    const sessionToken = generateRandomToken(32);
    const csrfToken = generateRandomToken(24);
    const sessionId = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO setup_sessions (id, user_id, token_hash, csrf_token, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        userId,
        hashSessionToken(sessionToken),
        csrfToken,
        new Date(nowMs + SESSION_TTL_MS).toISOString(),
        new Date(nowMs).toISOString()
      );
    return {sessionToken, csrfToken};
  }

  getSession(rawToken: string | undefined): SessionRecord | null {
    if (!rawToken) return null;
    const tokenHash = hashSessionToken(rawToken);
    const row = this.db
      .prepare(
        `SELECT s.id AS session_id, s.csrf_token, s.expires_at, s.revoked_at,
                u.*
         FROM setup_sessions s
         JOIN setup_users u ON u.id = s.user_id
         WHERE s.token_hash = ?`
      )
      .get(tokenHash) as Record<string, unknown> | undefined;

    if (!row) return null;
    if (row.revoked_at) return null;
    if (Date.parse(String(row.expires_at)) <= Date.now()) return null;
    if (Boolean(row.disabled)) return null;

    return {
      sessionId: String(row.session_id),
      csrfToken: String(row.csrf_token),
      expiresAt: String(row.expires_at),
      user: this.mapUserRow(row),
    };
  }

  revokeSession(rawToken: string | undefined, actor = 'system'): void {
    if (!rawToken) return;
    const now = nowIso();
    this.db
      .prepare('UPDATE setup_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .run(now, hashSessionToken(rawToken));
    this.logAudit(actor, 'logout', 'auth', 'Session signed out');
  }

  changePassword(
    userId: number,
    currentPassword: string,
    newPassword: string,
    keepSessionId?: string
  ): {ok: true} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) return {ok: false, error: 'User not found.'};
    if (!verifyPassword(String(currentPassword ?? ''), String(row.password_hash))) {
      return {ok: false, error: 'Current password is incorrect.'};
    }
    const pwCheck = validateStrongPassword(newPassword);
    if (!pwCheck.ok) return pwCheck;

    const now = nowIso();
    this.db
      .prepare('UPDATE setup_users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(hashPassword(newPassword), now, userId);

    if (keepSessionId) {
      this.db
        .prepare(
          'UPDATE setup_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL'
        )
        .run(now, userId, keepSessionId);
    }
    this.logAudit(String(row.username), 'password_changed', 'auth', 'Updated account password');
    return {ok: true};
  }

  beginTotpSetup(userId: number): {ok: true; secret: string; otpauthUri: string} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT id, username FROM setup_users WHERE id = ?')
      .get(userId) as {id: number; username: string} | undefined;
    if (!row) return {ok: false, error: 'User not found.'};
    const secret = generateTotpSecret();
    this.db
      .prepare('UPDATE setup_users SET totp_secret_enc = ?, updated_at = ? WHERE id = ?')
      .run(encryptSecret(secret), nowIso(), userId);
    return {
      ok: true,
      secret,
      otpauthUri: buildOtpAuthUri(row.username, secret),
    };
  }

  confirmTotpSetup(userId: number, code: string): {ok: true} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT username, totp_secret_enc FROM setup_users WHERE id = ?')
      .get(userId) as {username: string; totp_secret_enc: string} | undefined;
    if (!row) return {ok: false, error: 'User not found.'};
    const secret = decryptSecret(row.totp_secret_enc);
    if (!secret) return {ok: false, error: 'No pending 2FA setup found. Start 2FA setup first.'};
    if (!verifyTotpCode(secret, code)) {
      return {ok: false, error: 'Invalid 6-digit 2FA verification code.'};
    }
    this.db
      .prepare('UPDATE setup_users SET totp_enabled = 1, updated_at = ? WHERE id = ?')
      .run(nowIso(), userId);
    this.logAudit(row.username, 'totp_enabled', 'auth', 'Enabled TOTP two-factor authentication');
    return {ok: true};
  }

  disableTotp(userId: number, password: string): {ok: true} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT username, password_hash FROM setup_users WHERE id = ?')
      .get(userId) as {username: string; password_hash: string} | undefined;
    if (!row) return {ok: false, error: 'User not found.'};
    if (!verifyPassword(String(password ?? ''), row.password_hash)) {
      return {ok: false, error: 'Password verification failed.'};
    }
    this.db
      .prepare(
        `UPDATE setup_users SET totp_enabled = 0, totp_secret_enc = '', updated_at = ? WHERE id = ?`
      )
      .run(nowIso(), userId);
    this.logAudit(row.username, 'totp_disabled', 'auth', 'Disabled TOTP two-factor authentication');
    return {ok: true};
  }

  adminResetUserTotp(
    actorId: number,
    actorUsername: string,
    targetUserId: number,
    actorPassword: string,
    actorTotpCode: string
  ): {ok: true; user: SetupUserPublic} | {ok: false; error: string} {
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      return {ok: false, error: 'Invalid target user ID.'};
    }
    if (targetUserId === actorId) {
      return {ok: false, error: 'You cannot reset your own 2FA with this admin recovery route.'};
    }

    const actorRow = this.db
      .prepare('SELECT id, username, role, disabled, password_hash, totp_enabled, totp_secret_enc FROM setup_users WHERE id = ?')
      .get(actorId) as Record<string, unknown> | undefined;
    if (!actorRow || Boolean(actorRow.disabled) || String(actorRow.role) !== 'master_admin') {
      return {ok: false, error: 'Only an active Master Admin can reset user 2FA.'};
    }

    if (!verifyPassword(String(actorPassword ?? ''), String(actorRow.password_hash ?? ''))) {
      return {ok: false, error: 'Current password verification failed.'};
    }

    const cleanCode = String(actorTotpCode ?? '').trim();
    const actorSecret = decryptSecret(String(actorRow.totp_secret_enc ?? ''));
    if (!Boolean(actorRow.totp_enabled) || !actorSecret) {
      return {ok: false, error: 'Master Admin must have 2FA enabled to authorize a reset.'};
    }
    if (!/^\d{6}$/.test(cleanCode) || !verifyTotpCode(actorSecret, cleanCode)) {
      return {ok: false, error: 'Invalid 6-digit 2FA verification code.'};
    }

    const targetRow = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(targetUserId) as Record<string, unknown> | undefined;
    if (!targetRow) {
      return {ok: false, error: 'Target user not found.'};
    }

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE setup_users SET totp_enabled = 0, totp_secret_enc = '', updated_at = ? WHERE id = ?`
      )
      .run(now, targetUserId);
    this.db
      .prepare('UPDATE setup_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(now, targetUserId);

    const updated = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(targetUserId) as Record<string, unknown>;
    const targetUsername = String(targetRow.username);
    this.logAudit(
      actorUsername,
      'totp_admin_reset',
      'admin',
      `Reset 2FA and revoked all sessions for user ${targetUsername}`
    );
    return {ok: true, user: this.mapUserRow(updated)};
  }

  emergencyResetTotpByUsername(
    rawUsername: string,
    rawResetId: string
  ):
    | {status: 'reset'; username: string}
    | {status: 'already_used'}
    | {status: 'user_not_found' | 'skipped'} {
    const cleanUser = String(rawUsername ?? '').trim();
    const cleanId = String(rawResetId ?? '').trim();
    if (!cleanUser || !cleanId) return {status: 'skipped'};

    const secretKey = `emergency_2fa_reset_used:${cleanId}`;
    const alreadyUsed = this.db
      .prepare('SELECT name FROM app_secrets WHERE name = ?')
      .get(secretKey) as {name: string} | undefined;
    if (alreadyUsed) {
      return {status: 'already_used'};
    }

    const row = this.db
      .prepare('SELECT id, username FROM setup_users WHERE username = ?')
      .get(cleanUser) as {id: number; username: string} | undefined;
    if (!row) return {status: 'user_not_found'};

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE setup_users SET totp_enabled = 0, totp_secret_enc = '', updated_at = ? WHERE id = ?`
      )
      .run(now, row.id);
    this.db
      .prepare('UPDATE setup_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(now, row.id);
    this.db
      .prepare('INSERT OR IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)')
      .run(secretKey, row.username, now);

    this.logAudit(
      'system',
      'totp_emergency_reset',
      'auth',
      `Emergency 2FA reset and session revocation for user ${row.username} via EMERGENCY_2FA_RESET_USER`
    );
    return {status: 'reset', username: row.username};
  }

  listUsers(): SetupUserPublic[] {
    const rows = this.db
      .prepare('SELECT * FROM setup_users ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapUserRow(r));
  }

  createUser(
    actor: string,
    input: {username: string; password: string; role: SetupUserRole}
  ): {ok: true; user: SetupUserPublic} | {ok: false; error: string} {
    const cleanUser = String(input.username ?? '').trim();
    if (!/^[a-zA-Z0-9_.@-]{3,64}$/.test(cleanUser)) {
      return {ok: false, error: 'Customer ID must be 3-64 safe characters.'};
    }
    if (!VALID_ROLES.has(input.role)) {
      return {ok: false, error: 'Invalid role selected.'};
    }
    const pwCheck = validateStrongPassword(input.password);
    if (!pwCheck.ok) return pwCheck;

    const existing = this.db
      .prepare('SELECT id FROM setup_users WHERE username = ?')
      .get(cleanUser);
    if (existing) {
      return {ok: false, error: `User "${cleanUser}" already exists.`};
    }

    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO setup_users (
          username, password_hash, role, disabled, totp_secret_enc, totp_enabled,
          failed_attempts, locked_until, created_at, updated_at
        ) VALUES (?, ?, ?, 0, '', 0, 0, NULL, ?, ?)`
      )
      .run(cleanUser, hashPassword(input.password), input.role, now, now);

    const row = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    const user = this.mapUserRow(row);
    this.logAudit(actor, 'user_created', 'admin', `Created user ${cleanUser} (${input.role})`);
    return {ok: true, user};
  }

  setUserDisabled(
    actor: string,
    targetId: number,
    disabled: boolean
  ): {ok: true; user: SetupUserPublic} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(targetId) as Record<string, unknown> | undefined;
    if (!row) return {ok: false, error: 'User not found.'};

    if (disabled && row.role === 'master_admin') {
      const activeAdmins = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM setup_users WHERE role = 'master_admin' AND disabled = 0`
        )
        .get() as {cnt: number};
      if (Number(activeAdmins?.cnt || 0) <= 1) {
        return {ok: false, error: 'Cannot disable the last active Master Admin.'};
      }
    }

    const now = nowIso();
    this.db
      .prepare('UPDATE setup_users SET disabled = ?, updated_at = ? WHERE id = ?')
      .run(disabled ? 1 : 0, now, targetId);
    if (disabled) {
      this.db
        .prepare('UPDATE setup_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(now, targetId);
    }

    const updated = this.db
      .prepare('SELECT * FROM setup_users WHERE id = ?')
      .get(targetId) as Record<string, unknown>;
    this.logAudit(
      actor,
      disabled ? 'user_disabled' : 'user_enabled',
      'admin',
      `${disabled ? 'Disabled' : 'Enabled'} user ${String(row.username)}`
    );
    return {ok: true, user: this.mapUserRow(updated)};
  }

  listLoginHistory(limit = 50): LoginHistoryRow[] {
    const rows = this.db
      .prepare('SELECT * FROM login_history ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      username: String(r.username),
      userId: r.user_id === null || r.user_id === undefined ? null : Number(r.user_id),
      success: Boolean(r.success),
      reason: String(r.reason),
      ip: String(r.ip),
      createdAt: String(r.created_at),
    }));
  }

  // Accounts (all authorized IDs supported uniformly)
  private mapHouseRow(row: Record<string, unknown>): HouseAccountRecord {
    return {
      id: Number(row.id),
      label: String(row.label),
      houseUsername: String(row.house_username),
      role: String(row.role) as SetupUserRole,
      currency: String(row.currency),
      balance: Number(row.balance),
      active: Boolean(row.active),
      notes: String(row.notes),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
    };
  }

  listHouseAccounts(): HouseAccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM house_accounts ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHouseRow(r));
  }

  createHouseAccount(
    actor: string,
    input: {
      label: string;
      houseUsername: string;
      role: SetupUserRole;
      currency?: string;
      balance?: number;
      notes?: string;
    }
  ): {ok: true; account: HouseAccountRecord} | {ok: false; error: string} {
    const label = String(input.label ?? '').trim();
    const houseUsername = String(input.houseUsername ?? '').trim();
    const notes = String(input.notes ?? '').trim();
    const currency = String(input.currency ?? 'USD').trim().toUpperCase().slice(0, 8) || 'USD';
    const balance = Number(input.balance ?? 0);

    if (!label || !houseUsername) {
      return {ok: false, error: 'Account label and account username/ID are required.'};
    }
    if (!VALID_ROLES.has(input.role)) {
      return {ok: false, error: 'Role must be master_admin, operator, or auditor.'};
    }
    if (!Number.isFinite(balance) || balance < 0) {
      return {ok: false, error: 'Balance must be a non-negative number.'};
    }
    const existing = this.db
      .prepare('SELECT id FROM house_accounts WHERE house_username = ?')
      .get(houseUsername);
    if (existing) {
      return {ok: false, error: `Account "${houseUsername}" already exists.`};
    }

    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO house_accounts (
          label, house_username, role, currency, balance, active, notes, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
      )
      .run(label, houseUsername, input.role, currency, balance, notes, actor, now, now);
    const row = this.db
      .prepare('SELECT * FROM house_accounts WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;

    this.logAudit(
      actor,
      'account_created',
      'admin',
      `Created account ${label} (${houseUsername}, ${input.role})`
    );
    return {ok: true, account: this.mapHouseRow(row)};
  }

  toggleHouseAccount(
    actor: string,
    id: number,
    active: boolean
  ): {ok: true; account: HouseAccountRecord} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT * FROM house_accounts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return {ok: false, error: 'House account not found.'};

    this.db
      .prepare('UPDATE house_accounts SET active = ?, updated_at = ? WHERE id = ?')
      .run(active ? 1 : 0, nowIso(), id);

    const updated = this.db
      .prepare('SELECT * FROM house_accounts WHERE id = ?')
      .get(id) as Record<string, unknown>;
    this.logAudit(
      actor,
      active ? 'house_account_enabled' : 'house_account_disabled',
      'admin',
      `${active ? 'Enabled' : 'Disabled'} house account ${String(row.house_username)}`
    );
    return {ok: true, account: this.mapHouseRow(updated)};
  }

  // ---------------------------------------------------------------------------
  // Step 2: Website Connection (AES-256-GCM encrypted secrets, never returned)
  // ---------------------------------------------------------------------------

  getConnectionPublic(): SiteConnectionPublic {
    const row = this.db
      .prepare('SELECT * FROM site_connections WHERE id = 1')
      .get() as Record<string, unknown>;
    return {
      siteUrl: String(row.site_url || ''),
      adminLoginUrl: String(row.admin_login_url || ''),
      hasHouseUsername: Boolean(row.house_username_enc),
      hasHousePassword: Boolean(row.house_password_enc),
      hasAdminCredentials: Boolean(row.admin_username_enc || row.admin_password_enc),
      hasApiKey: Boolean(row.api_key_enc),
      status: String(row.status || 'disconnected') as SiteConnectionPublic['status'],
      lastTestedAt: row.last_tested_at ? String(row.last_tested_at) : null,
      lastError: String(row.last_error || ''),
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Server-internal accessor for making outbound authenticated requests.
   * Never serialized into HTTP responses or audit logs.
   */
  getConnectionSecrets(): SiteConnectionSecrets {
    const row = this.db
      .prepare('SELECT * FROM site_connections WHERE id = 1')
      .get() as Record<string, unknown>;
    return {
      siteUrl: String(row.site_url || ''),
      adminLoginUrl: String(row.admin_login_url || ''),
      houseUsername: decryptSecret(String(row.house_username_enc || '')),
      housePassword: decryptSecret(String(row.house_password_enc || '')),
      adminUsername: decryptSecret(String(row.admin_username_enc || '')),
      adminPassword: decryptSecret(String(row.admin_password_enc || '')),
      apiKey: decryptSecret(String(row.api_key_enc || '')),
    };
  }

  saveConnection(
    actor: string,
    input: {
      siteUrl: string;
      houseUsername?: string;
      housePassword?: string;
      adminLoginUrl?: string;
      adminUsername?: string;
      adminPassword?: string;
      apiKey?: string;
      status?: SiteConnectionPublic['status'];
      lastError?: string;
      lastTestedAt?: string | null;
    }
  ): SiteConnectionPublic {
    const existing = this.db
      .prepare('SELECT * FROM site_connections WHERE id = 1')
      .get() as Record<string, unknown>;

    const houseUserEnc =
      input.houseUsername && input.houseUsername.trim()
        ? encryptSecret(input.houseUsername.trim())
        : String(existing.house_username_enc || '');
    const housePassEnc =
      input.housePassword && input.housePassword.length > 0
        ? encryptSecret(input.housePassword)
        : String(existing.house_password_enc || '');
    const adminUserEnc =
      input.adminUsername && input.adminUsername.trim()
        ? encryptSecret(input.adminUsername.trim())
        : String(existing.admin_username_enc || '');
    const adminPassEnc =
      input.adminPassword && input.adminPassword.length > 0
        ? encryptSecret(input.adminPassword)
        : String(existing.admin_password_enc || '');
    const apiKeyEnc =
      input.apiKey && input.apiKey.trim()
        ? encryptSecret(input.apiKey.trim())
        : String(existing.api_key_enc || '');

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE site_connections SET
          site_url = ?,
          house_username_enc = ?,
          house_password_enc = ?,
          admin_login_url = ?,
          admin_username_enc = ?,
          admin_password_enc = ?,
          api_key_enc = ?,
          status = ?,
          last_tested_at = ?,
          last_error = ?,
          updated_at = ?
         WHERE id = 1`
      )
      .run(
        input.siteUrl.trim(),
        houseUserEnc,
        housePassEnc,
        (input.adminLoginUrl ?? String(existing.admin_login_url || '')).trim(),
        adminUserEnc,
        adminPassEnc,
        apiKeyEnc,
        input.status ?? String(existing.status || 'disconnected'),
        input.lastTestedAt === undefined
          ? existing.last_tested_at
            ? String(existing.last_tested_at)
            : null
          : input.lastTestedAt,
        input.lastError ?? String(existing.last_error || ''),
        now
      );

    this.logAudit(
      actor,
      'connection_saved',
      'connection',
      `Updated site connection for ${input.siteUrl.trim()} (credentials encrypted)`
    );
    return this.getConnectionPublic();
  }

  updateConnectionStatus(
    status: SiteConnectionPublic['status'],
    lastError: string,
    lastTestedAt: string | null = nowIso()
  ): SiteConnectionPublic {
    this.db
      .prepare(
        `UPDATE site_connections SET status = ?, last_tested_at = ?, last_error = ?, updated_at = ? WHERE id = 1`
      )
      .run(status, lastTestedAt, lastError, nowIso());
    return this.getConnectionPublic();
  }

  disconnectConnection(actor: string): SiteConnectionPublic {
    this.db
      .prepare(
        `UPDATE site_connections SET
          house_username_enc = '',
          house_password_enc = '',
          admin_username_enc = '',
          admin_password_enc = '',
          api_key_enc = '',
          status = 'disconnected',
          last_error = '',
          updated_at = ?
         WHERE id = 1`
      )
      .run(nowIso());
    this.logAudit(actor, 'connection_disconnected', 'connection', 'Disconnected website & wiped stored credentials');
    return this.getConnectionPublic();
  }

  // ---------------------------------------------------------------------------
  // Step 3: Auto Integration / API Discovery
  // ---------------------------------------------------------------------------

  getDiscovery(): ApiDiscoveryState {
    const row = this.db
      .prepare('SELECT * FROM api_discovery WHERE id = 1')
      .get() as Record<string, unknown>;

    const parseJson = <T>(raw: unknown, fallback: T): T => {
      try {
        return JSON.parse(String(raw)) as T;
      } catch {
        return fallback;
      }
    };

    return {
      siteUrl: String(row.site_url || ''),
      endpoints: {
        ...EMPTY_DISCOVERY_ENDPOINTS,
        ...parseJson<Partial<DiscoveryEndpoints>>(row.endpoints_json, {}),
      },
      fieldMapping: {
        ...EMPTY_FIELD_MAPPING,
        ...parseJson<Partial<DiscoveryFieldMapping>>(row.field_mapping_json, {}),
      },
      confidence: {
        ...EMPTY_CONFIDENCE,
        ...parseJson<Partial<Record<keyof DiscoveryFieldMapping, FieldConfidence>>>(
          row.confidence_json,
          {}
        ),
      },
      pollSamples: parseJson<DiscoveryPollSample[]>(row.poll_samples_json, []),
      verified: Boolean(row.verified),
      totalsAvailable: Boolean(row.totals_available),
      houseOnlyTotalsUrl: String(row.house_only_totals_url || ''),
      capturedRequestNotes: String(row.captured_request_notes || ''),
      blockedReason: String(row.blocked_reason || ''),
      updatedAt: String(row.updated_at),
    };
  }

  saveDiscovery(
    actor: string,
    next: Partial<ApiDiscoveryState>,
    auditAction = 'discovery_updated'
  ): ApiDiscoveryState {
    const cur = this.getDiscovery();
    const merged: ApiDiscoveryState = {
      siteUrl: next.siteUrl ?? cur.siteUrl,
      endpoints: {...cur.endpoints, ...(next.endpoints ?? {})},
      fieldMapping: {...cur.fieldMapping, ...(next.fieldMapping ?? {})},
      confidence: {...cur.confidence, ...(next.confidence ?? {})},
      pollSamples: next.pollSamples ?? cur.pollSamples,
      verified: next.verified ?? cur.verified,
      totalsAvailable: next.totalsAvailable ?? cur.totalsAvailable,
      houseOnlyTotalsUrl: next.houseOnlyTotalsUrl ?? cur.houseOnlyTotalsUrl,
      capturedRequestNotes: next.capturedRequestNotes ?? cur.capturedRequestNotes,
      blockedReason: next.blockedReason ?? cur.blockedReason,
      updatedAt: nowIso(),
    };

    this.db
      .prepare(
        `UPDATE api_discovery SET
          site_url = ?,
          endpoints_json = ?,
          field_mapping_json = ?,
          confidence_json = ?,
          poll_samples_json = ?,
          verified = ?,
          totals_available = ?,
          house_only_totals_url = ?,
          captured_request_notes = ?,
          blocked_reason = ?,
          updated_at = ?
         WHERE id = 1`
      )
      .run(
        merged.siteUrl,
        JSON.stringify(merged.endpoints),
        JSON.stringify(merged.fieldMapping),
        JSON.stringify(merged.confidence),
        JSON.stringify(merged.pollSamples),
        merged.verified ? 1 : 0,
        merged.totalsAvailable ? 1 : 0,
        merged.houseOnlyTotalsUrl,
        merged.capturedRequestNotes,
        merged.blockedReason,
        merged.updatedAt
      );

    this.logAudit(
      actor,
      auditAction,
      'discovery',
      `Totals available: ${merged.totalsAvailable}, verified: ${merged.verified}`
    );
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Step 4 & 5: Bet Limit Presets & Strategy / Risk Settings
  // ---------------------------------------------------------------------------

  getSettingsBundle(): SetupSettingsBundle {
    const row = this.db
      .prepare('SELECT * FROM setup_settings WHERE id = 1')
      .get() as Record<string, unknown>;
    let parsed: Partial<SetupStrategyRiskSettings> = {};
    try {
      parsed = JSON.parse(String(row.settings_json || '{}')) as Partial<SetupStrategyRiskSettings>;
    } catch {
      parsed = {};
    }
    const settings: SetupStrategyRiskSettings = {...SAFE_DEFAULT_SETTINGS, ...parsed};
    const preset = String(row.bet_limit_preset || '1000') as BetLimitPreset;
    const betLimit = Number(row.bet_limit || 1000);

    return {
      betLimitPreset: preset,
      betLimit,
      settings,
      dailyLossWarning: computeDailyLossWarning(settings.maxDailyLoss, betLimit),
      updatedBy: String(row.updated_by || 'system'),
      updatedAt: String(row.updated_at),
    };
  }

  saveSettingsBundle(
    actor: string,
    input: {
      betLimitPreset?: BetLimitPreset;
      betLimit?: number;
      settings?: Partial<SetupStrategyRiskSettings>;
    }
  ): {ok: true; bundle: SetupSettingsBundle} | {ok: false; error: string} {
    const cur = this.getSettingsBundle();
    const preset = input.betLimitPreset ?? cur.betLimitPreset;
    let betLimit = cur.betLimit;

    if (preset !== 'custom') {
      if (!(preset in PRESET_LIMIT_VALUES)) {
        return {ok: false, error: 'Unsupported bet limit preset.'};
      }
      betLimit = PRESET_LIMIT_VALUES[preset as Exclude<BetLimitPreset, 'custom'>];
    } else if (input.betLimit !== undefined) {
      const customVal = Number(input.betLimit);
      if (!Number.isFinite(customVal) || customVal <= 0 || customVal > 100_000_000) {
        return {ok: false, error: 'Custom bet limit must be a positive number up to 100,000,000.'};
      }
      betLimit = customVal;
    }

    const validated = validateStrategyRiskSettings({
      ...cur.settings,
      ...(input.settings ?? {}),
    });
    if (!validated.ok) return validated;

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE setup_settings SET
          bet_limit_preset = ?,
          bet_limit = ?,
          settings_json = ?,
          updated_by = ?,
          updated_at = ?
         WHERE id = 1`
      )
      .run(preset, betLimit, JSON.stringify(validated.settings), actor, now);

    this.logAudit(
      actor,
      'settings_saved',
      'settings',
      `Saved preset=${preset} (${betLimit}), strategy=${validated.settings.strategy}`
    );
    return {ok: true, bundle: this.getSettingsBundle()};
  }

  resetSafeDefaults(actor: string): SetupSettingsBundle {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE setup_settings SET
          bet_limit_preset = '1000',
          bet_limit = 1000,
          settings_json = ?,
          updated_by = ?,
          updated_at = ?
         WHERE id = 1`
      )
      .run(JSON.stringify(SAFE_DEFAULT_SETTINGS), actor, now);
    this.logAudit(actor, 'settings_reset_defaults', 'settings', 'Reset strategy and risk settings to safe defaults');
    return this.getSettingsBundle();
  }

  // ---------------------------------------------------------------------------
  // Entries & Audit Logs
  // ---------------------------------------------------------------------------

  recordBotEntry(entry: {
    roundId: string;
    side: 'Dragon' | 'Tiger' | 'Tie';
    amount: number;
    dryRun: boolean;
    status: string;
    serverResponse: string;
    createdBy: string;
  }): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO bot_entries (
          round_id, side, amount, dry_run, status, server_response, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.roundId,
        entry.side,
        entry.amount,
        entry.dryRun ? 1 : 0,
        entry.status,
        redactSecrets(entry.serverResponse).slice(0, 1000),
        entry.createdBy,
        now
      );
    this.logAudit(
      entry.createdBy,
      entry.dryRun ? 'dry_run_entry' : 'live_entry',
      'bot',
      `Round ${entry.roundId}: ${entry.side} ${entry.amount} -> ${entry.status}`
    );
  }

  logAudit(actor: string, action: string, category: string, detail: string): void {
    this.db
      .prepare(
        `INSERT INTO setup_audit_log (actor, action, category, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(actor, action, category, redactSecrets(detail), nowIso());
  }

  listAuditLog(limit = 150): SetupAuditRow[] {
    const rows = this.db
      .prepare('SELECT * FROM setup_audit_log ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      actor: String(r.actor),
      action: String(r.action),
      category: String(r.category),
      detail: String(r.detail),
      createdAt: String(r.created_at),
    }));
  }

  exportAuditCsv(): string {
    const rows = this.db
      .prepare('SELECT * FROM setup_audit_log ORDER BY id DESC LIMIT 2000')
      .all() as Array<Record<string, unknown>>;
    const header = ['id', 'created_at', 'actor', 'category', 'action', 'detail'];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push(
        [
          escapeCsvCell(r.id as number),
          escapeCsvCell(r.created_at as string),
          escapeCsvCell(r.actor as string),
          escapeCsvCell(r.category as string),
          escapeCsvCell(r.action as string),
          escapeCsvCell(r.detail as string),
        ].join(',')
      );
    }
    return lines.join('\r\n');
  }

  // ---------------------------------------------------------------------------
  // Step 8: Backup & Export (zero secrets in JSON export)
  // ---------------------------------------------------------------------------

  exportSettingsJson() {
    const bundle = this.getSettingsBundle();
    const discovery = this.getDiscovery();
    const connection = this.getConnectionPublic();
    return {
      schemaVersion: 1,
      exportedAt: nowIso(),
      betLimitPreset: bundle.betLimitPreset,
      betLimit: bundle.betLimit,
      settings: bundle.settings,
      siteUrl: connection.siteUrl,
      discovery: {
        endpoints: discovery.endpoints,
        fieldMapping: discovery.fieldMapping,
        houseOnlyTotalsUrl: discovery.houseOnlyTotalsUrl,
      },
    };
  }

  importSettingsJson(
    actor: string,
    payload: unknown
  ): {ok: true; bundle: SetupSettingsBundle} | {ok: false; error: string} {
    if (!payload || typeof payload !== 'object') {
      return {ok: false, error: 'Imported JSON must be a valid settings object.'};
    }
    const obj = payload as Record<string, unknown>;
    const saved = this.saveSettingsBundle(actor, {
      betLimitPreset: obj.betLimitPreset as BetLimitPreset | undefined,
      betLimit: obj.betLimit as number | undefined,
      settings: (obj.settings as Partial<SetupStrategyRiskSettings>) ?? undefined,
    });
    if (!saved.ok) return saved;

    if (obj.discovery && typeof obj.discovery === 'object') {
      const d = obj.discovery as Record<string, unknown>;
      this.saveDiscovery(
        actor,
        {
          endpoints: (d.endpoints as DiscoveryEndpoints) ?? undefined,
          fieldMapping: (d.fieldMapping as DiscoveryFieldMapping) ?? undefined,
          houseOnlyTotalsUrl:
            typeof d.houseOnlyTotalsUrl === 'string' ? d.houseOnlyTotalsUrl : undefined,
        },
        'settings_imported'
      );
    }
    this.logAudit(actor, 'settings_imported', 'backup', 'Imported settings JSON');
    return saved;
  }

  createDbBackup(actor: string): BackupMeta {
    const id = `bkp-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const createdAt = nowIso();
    const snapshot = {
      version: 1,
      createdAt,
      setup_settings: this.db.prepare('SELECT * FROM setup_settings').all(),
      api_discovery: this.db.prepare('SELECT * FROM api_discovery').all(),
      house_accounts: this.db.prepare('SELECT * FROM house_accounts').all(),
      site_connections_meta: [this.getConnectionPublic()],
    };
    this.db
      .prepare('INSERT INTO db_backups (id, created_by, created_at, payload_json) VALUES (?, ?, ?, ?)')
      .run(id, actor, createdAt, JSON.stringify(snapshot));
    this.logAudit(actor, 'db_backup_created', 'backup', `Created DB backup ${id}`);
    return {id, createdBy: actor, createdAt};
  }

  listBackups(): BackupMeta[] {
    const rows = this.db
      .prepare('SELECT id, created_by, created_at FROM db_backups ORDER BY created_at DESC LIMIT 25')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
    }));
  }

  restoreDbBackup(
    actor: string,
    backupId: string
  ): {ok: true; restoredAt: string} | {ok: false; error: string} {
    const row = this.db
      .prepare('SELECT payload_json FROM db_backups WHERE id = ?')
      .get(backupId) as {payload_json: string} | undefined;
    if (!row) {
      return {ok: false, error: 'Backup not found.'};
    }

    let snapshot: {
      setup_settings?: Array<Record<string, unknown>>;
      api_discovery?: Array<Record<string, unknown>>;
      house_accounts?: Array<Record<string, unknown>>;
    };
    try {
      snapshot = JSON.parse(row.payload_json);
    } catch {
      return {ok: false, error: 'Backup snapshot payload is corrupted.'};
    }

    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (Array.isArray(snapshot.setup_settings) && snapshot.setup_settings[0]) {
        const s = snapshot.setup_settings[0];
        this.db
          .prepare(
            `UPDATE setup_settings SET
              bet_limit_preset = ?, bet_limit = ?, settings_json = ?, updated_by = ?, updated_at = ?
             WHERE id = 1`
          )
          .run(
            String(s.bet_limit_preset || '1000'),
            Number(s.bet_limit || 1000),
            String(s.settings_json || JSON.stringify(SAFE_DEFAULT_SETTINGS)),
            actor,
            now
          );
      }

      if (Array.isArray(snapshot.api_discovery) && snapshot.api_discovery[0]) {
        const d = snapshot.api_discovery[0];
        this.db
          .prepare(
            `UPDATE api_discovery SET
              site_url = ?, endpoints_json = ?, field_mapping_json = ?, confidence_json = ?,
              poll_samples_json = ?, verified = ?, totals_available = ?, house_only_totals_url = ?,
              captured_request_notes = ?, blocked_reason = ?, updated_at = ?
             WHERE id = 1`
          )
          .run(
            String(d.site_url || ''),
            String(d.endpoints_json || JSON.stringify(EMPTY_DISCOVERY_ENDPOINTS)),
            String(d.field_mapping_json || JSON.stringify(EMPTY_FIELD_MAPPING)),
            String(d.confidence_json || JSON.stringify(EMPTY_CONFIDENCE)),
            String(d.poll_samples_json || '[]'),
            Number(d.verified || 0),
            Number(d.totals_available || 0),
            String(d.house_only_totals_url || ''),
            String(d.captured_request_notes || ''),
            String(d.blocked_reason || ''),
            now
          );
      }

      if (Array.isArray(snapshot.house_accounts)) {
        this.db.prepare('DELETE FROM house_accounts').run();
        const insertHouse = this.db.prepare(
          `INSERT INTO house_accounts (
            label, house_username, role, currency, balance, active, notes, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const h of snapshot.house_accounts) {
          insertHouse.run(
            String(h.label),
            String(h.house_username),
            String(h.role || 'operator'),
            String(h.currency || 'USD'),
            Number(h.balance || 0),
            Number(h.active ?? 1),
            String(h.notes || ''),
            String(h.created_by || actor),
            String(h.created_at || now),
            now
          );
        }
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      return {
        ok: false,
        error: `Restore failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    this.logAudit(actor, 'db_backup_restored', 'backup', `Restored DB backup ${backupId}`);
    return {ok: true, restoredAt: now};
  }

  // ---------------------------------------------------------------------------
  // GOD MODE: Global Live Round History & Authorized Feed Configuration
  // ---------------------------------------------------------------------------

  archiveGlobalRound(round: GlobalArchivedRound): boolean {
    try {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO global_round_history (
            source_origin, round_id, transport, dragon_total, tiger_total, tie_total,
            dragon_bets, tiger_bets, tie_bets, active_players,
            highest_side, lowest_side, difference, highest_pct, lowest_pct,
            tie_exposure, round_started_at, last_event_at, archived_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          round.sourceOrigin,
          round.roundId,
          round.transport,
          round.dragonTotal,
          round.tigerTotal,
          round.tieTotal,
          round.dragonBets,
          round.tigerBets,
          round.tieBets,
          round.activePlayers,
          round.highestSide,
          round.lowestSide,
          round.difference,
          round.highestPct,
          round.lowestPct,
          round.tieExposure,
          round.roundStartedAt,
          round.lastEventAt,
          round.archivedAt
        );
      return Number(res.changes ?? 0) > 0;
    } catch {
      return false;
    }
  }

  listGlobalRoundHistory(limit = 50): GlobalArchivedRound[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const rows = this.db
      .prepare('SELECT * FROM global_round_history ORDER BY id DESC LIMIT ?')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sourceOrigin: String(r.source_origin || DEFAULT_GLOBAL_SOURCE_ORIGIN),
      roundId: String(r.round_id || ''),
      transport: String(r.transport || 'none') as GlobalFeedTransport,
      dragonTotal: Number(r.dragon_total ?? 0),
      tigerTotal: Number(r.tiger_total ?? 0),
      tieTotal: Number(r.tie_total ?? 0),
      dragonBets: r.dragon_bets === null || r.dragon_bets === undefined ? null : Number(r.dragon_bets),
      tigerBets: r.tiger_bets === null || r.tiger_bets === undefined ? null : Number(r.tiger_bets),
      tieBets: r.tie_bets === null || r.tie_bets === undefined ? null : Number(r.tie_bets),
      activePlayers:
        r.active_players === null || r.active_players === undefined ? null : Number(r.active_players),
      highestSide:
        r.highest_side === 'Dragon' || r.highest_side === 'Tiger'
          ? (r.highest_side as MainBetSide)
          : null,
      lowestSide:
        r.lowest_side === 'Dragon' || r.lowest_side === 'Tiger'
          ? (r.lowest_side as MainBetSide)
          : null,
      difference: Number(r.difference ?? 0),
      highestPct: r.highest_pct === null || r.highest_pct === undefined ? null : Number(r.highest_pct),
      lowestPct: r.lowest_pct === null || r.lowest_pct === undefined ? null : Number(r.lowest_pct),
      tieExposure:
        r.tie_exposure === null || r.tie_exposure === undefined ? null : Number(r.tie_exposure),
      roundStartedAt: r.round_started_at ? String(r.round_started_at) : null,
      lastEventAt: String(r.last_event_at || ''),
      archivedAt: String(r.archived_at || ''),
    }));
  }

  getGlobalFeedConfig(): {
    sourceOrigin: string;
    wsUrl: string;
    apiUrl: string;
    hasApiKey: boolean;
    staleAfterMs: number;
    pollIntervalMs: number;
    fieldMapping: GlobalFieldMapping;
    updatedBy: string;
    updatedAt: string;
  } {
    const row = this.db
      .prepare('SELECT * FROM global_feed_config WHERE id = 1')
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      return {
        sourceOrigin: DEFAULT_GLOBAL_SOURCE_ORIGIN,
        wsUrl: '',
        apiUrl: '',
        hasApiKey: false,
        staleAfterMs: DEFAULT_GLOBAL_STALE_MS,
        pollIntervalMs: 1500,
        fieldMapping: {...DEFAULT_GLOBAL_FIELD_MAPPING},
        updatedBy: 'system',
        updatedAt: nowIso(),
      };
    }
    let parsedMapping: Partial<GlobalFieldMapping> = {};
    try {
      parsedMapping = JSON.parse(String(row.field_mapping_json || '{}')) as Partial<GlobalFieldMapping>;
    } catch {
      parsedMapping = {};
    }
    return {
      sourceOrigin: String(row.source_origin || DEFAULT_GLOBAL_SOURCE_ORIGIN),
      wsUrl: String(row.ws_url || ''),
      apiUrl: String(row.api_url || ''),
      hasApiKey: Boolean(String(row.api_key_enc || '').trim()),
      staleAfterMs: Math.max(1000, Number(row.stale_after_ms || DEFAULT_GLOBAL_STALE_MS)),
      pollIntervalMs: Math.max(500, Number(row.poll_interval_ms || 1500)),
      fieldMapping: {...DEFAULT_GLOBAL_FIELD_MAPPING, ...parsedMapping},
      updatedBy: String(row.updated_by || 'system'),
      updatedAt: String(row.updated_at || nowIso()),
    };
  }

  getGlobalFeedApiKeySecret(): string {
    const row = this.db
      .prepare('SELECT api_key_enc FROM global_feed_config WHERE id = 1')
      .get() as {api_key_enc?: string} | undefined;
    const enc = String(row?.api_key_enc || '').trim();
    if (!enc) return '';
    try {
      return decryptSecret(enc);
    } catch {
      return '';
    }
  }

  saveGlobalFeedConfig(
    input: {
      sourceOrigin: string;
      wsUrl: string;
      apiUrl: string;
      apiKey?: string | null;
      clearApiKey?: boolean;
      staleAfterMs: number;
      pollIntervalMs: number;
      fieldMapping: Partial<GlobalFieldMapping>;
    },
    actor: string
  ): void {
    const existing = this.db
      .prepare('SELECT api_key_enc FROM global_feed_config WHERE id = 1')
      .get() as {api_key_enc?: string} | undefined;
    let apiKeyEnc = String(existing?.api_key_enc || '');
    if (input.clearApiKey) {
      apiKeyEnc = '';
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      apiKeyEnc = encryptSecret(input.apiKey.trim());
    }
    const mergedMapping: GlobalFieldMapping = {
      ...DEFAULT_GLOBAL_FIELD_MAPPING,
      ...input.fieldMapping,
    };
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO global_feed_config (
          id, source_origin, ws_url, api_url, api_key_enc, stale_after_ms,
          poll_interval_ms, field_mapping_json, updated_by, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          source_origin = excluded.source_origin,
          ws_url = excluded.ws_url,
          api_url = excluded.api_url,
          api_key_enc = excluded.api_key_enc,
          stale_after_ms = excluded.stale_after_ms,
          poll_interval_ms = excluded.poll_interval_ms,
          field_mapping_json = excluded.field_mapping_json,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`
      )
      .run(
        input.sourceOrigin,
        input.wsUrl,
        input.apiUrl,
        apiKeyEnc,
        Math.max(1000, Math.floor(input.staleAfterMs)),
        Math.max(500, Math.floor(input.pollIntervalMs)),
        JSON.stringify(mergedMapping),
        actor,
        now
      );
    this.logAudit(
      actor,
      'global_feed_config_saved',
      'global_reader',
      `Source=${input.sourceOrigin}, ws=${input.wsUrl ? 'configured' : 'none'}, api=${input.apiUrl ? 'configured' : 'none'}, apiKey=${apiKeyEnc ? 'set' : 'none'}, staleMs=${input.staleAfterMs}`
    );
  }
}
