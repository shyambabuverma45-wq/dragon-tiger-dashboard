import crypto from 'node:crypto';
import {
  ensureAppSecret,
  ensureAppSecretSync,
  type SqlDriver,
  type SqliteSqlDriver,
} from './sqlDriver.ts';

export type EncryptionKeyStatus =
  | 'env-strong'
  | 'auto-persistent'
  | 'derived-weak'
  | 'ephemeral'
  | 'dev';

export const APP_ENCRYPTION_SECRET_NAME = 'setup_encryption_key';

let ephemeralKey: Buffer | null = null;
let persistedDbKey: Buffer | null = null;
let persistedDbDriver: 'sqlite' | 'mysql' | null = null;
let dbUnavailableForKey = false;
let devWarningLogged = false;
let cloudRunFallbackWarningLogged = false;
let dbUnavailableWarningLogged = false;
let decryptFailureWarningLogged = false;

function getEphemeralKey(reason?: string, isError = false): Buffer {
  if (!ephemeralKey) {
    ephemeralKey = crypto.randomBytes(32);
    if (!devWarningLogged && process.env.NODE_ENV !== 'test') {
      devWarningLogged = true;
      const msg =
        reason ??
        '[SECURITY WARNING] SETUP_ENCRYPTION_KEY is unset in development. Using an ephemeral in-memory AES-256-GCM key; encrypted credentials will not survive server restarts. Generate a key with: openssl rand -hex 32';
      if (isError) {
        console.error(msg);
      } else {
        console.warn(msg);
      }
    }
  }
  return ephemeralKey;
}

function unwrapQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function tryDecodeExact32ByteKey(rawInput: string): Buffer | null {
  const raw = unwrapQuotes(rawInput);
  if (!raw) return null;

  const hexMatch = /^(?:0x)?([0-9a-f]{64})$/i.exec(raw);
  if (hexMatch) {
    return Buffer.from(hexMatch[1], 'hex');
  }

  // Support both standard base64 (+/) and URL-safe base64url (-_) with optional padding.
  const b64Candidate = raw.replace(/-/g, '+').replace(/_/g, '/');
  if (/^[A-Za-z0-9+/]+=*$/.test(b64Candidate)) {
    const padLen = (4 - (b64Candidate.length % 4)) % 4;
    const padded = b64Candidate + '='.repeat(padLen);
    try {
      const decoded = Buffer.from(padded, 'base64');
      if (decoded.length === 32) {
        return decoded;
      }
    } catch {
      // Not valid base64
    }
  }

  return null;
}

export function isCloudRunRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.K_SERVICE?.trim() || env.K_REVISION?.trim());
}

export function setAutoPersistedEncryptionKey(
  key: Buffer,
  driver: 'sqlite' | 'mysql'
): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('Auto-persisted encryption key must be exactly 32 bytes.');
  }
  persistedDbKey = Buffer.from(key);
  persistedDbDriver = driver;
  dbUnavailableForKey = false;
}

export function getAutoPersistedKeyDriver(): 'sqlite' | 'mysql' | null {
  return persistedDbKey ? persistedDbDriver : null;
}

export function clearAutoPersistedEncryptionKey(): void {
  persistedDbKey = null;
  persistedDbDriver = null;
  dbUnavailableForKey = false;
}

export function markEncryptionDbUnavailable(reason?: string): void {
  dbUnavailableForKey = true;
  if (!dbUnavailableWarningLogged && process.env.NODE_ENV !== 'test') {
    dbUnavailableWarningLogged = true;
    console.error(
      `[SECURITY WARNING] Database unavailable for auto-persistent encryption key (${reason || 'unknown error'}). Falling back to temporary ephemeral key.`
    );
  }
}

export function getEncryptionKeyStatus(
  env: NodeJS.ProcessEnv = process.env
): EncryptionKeyStatus {
  const isProcessEnv = env === process.env;
  const raw = unwrapQuotes(env.SETUP_ENCRYPTION_KEY ?? '');

  // (a) Valid 64-hex or 32-byte base64/base64url key in SETUP_ENCRYPTION_KEY
  if (raw && tryDecodeExact32ByteKey(raw)) {
    return 'env-strong';
  }

  // (b)/(c) Auto-persisted 32-byte key from database table app_secrets
  if (isProcessEnv && persistedDbKey) {
    return 'auto-persistent';
  }

  // Fallback when no strong env key and no DB persisted key:
  if (raw) {
    return 'derived-weak';
  }
  if (
    (isProcessEnv && dbUnavailableForKey) ||
    env.NODE_ENV === 'production' ||
    isCloudRunRuntime(env)
  ) {
    return 'ephemeral';
  }
  return 'dev';
}

export function isPersistentEncryptionConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const status = getEncryptionKeyStatus(env);
  return status === 'env-strong' || status === 'auto-persistent';
}

export function resolveEncryptionKey(
  env: NodeJS.ProcessEnv = process.env
): Buffer {
  const isProcessEnv = env === process.env;
  const raw = unwrapQuotes(env.SETUP_ENCRYPTION_KEY ?? '');
  const isProd = env.NODE_ENV === 'production';
  const isCloudRun = isCloudRunRuntime(env);

  // (a) Strong 32-byte key from environment
  const exactKey = tryDecodeExact32ByteKey(raw);
  if (exactKey) {
    return exactKey;
  }

  // Keep strict refusal rule in standalone production (outside Cloud Run) when an explicit invalid key is supplied,
  // or when called without a DB-persisted key.
  if (isProd && !isCloudRun) {
    if (raw) {
      throw new Error(
        'SETUP_ENCRYPTION_KEY is invalid in production. Key must be exactly 64 hex characters or 32-byte base64. Generate one with: openssl rand -hex 32'
      );
    }
    if (isProcessEnv && persistedDbKey) {
      return persistedDbKey;
    }
    if (isProcessEnv && dbUnavailableForKey) {
      return getEphemeralKey(
        '[SECURITY WARNING] Database unavailable in production; using temporary per-boot ephemeral key. Encrypted secrets will not survive restarts.',
        true
      );
    }
    throw new Error(
      'SETUP_ENCRYPTION_KEY environment variable is required and must be 32 bytes (64 hex characters or 32-byte base64) in production. Generate one with: openssl rand -hex 32'
    );
  }

  // (b)/(c) Auto-persisted key in app_secrets
  if (isProcessEnv && persistedDbKey) {
    return persistedDbKey;
  }

  if (!raw) {
    return getEphemeralKey(
      isCloudRun
        ? '[SECURITY WARNING] Database unavailable and SETUP_ENCRYPTION_KEY is unset on Cloud Run. Using an ephemeral in-memory AES-256-GCM key.'
        : undefined,
      Boolean(isProcessEnv && dbUnavailableForKey)
    );
  }

  if (isCloudRun) {
    if (!cloudRunFallbackWarningLogged && env.NODE_ENV !== 'test') {
      cloudRunFallbackWarningLogged = true;
      console.warn(
        '[SECURITY WARNING] SETUP_ENCRYPTION_KEY on Cloud Run is not 64 hex chars or 32-byte base64 and no DB auto-key is active; deriving key via HKDF-SHA256.'
      );
    }
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        Buffer.from(raw, 'utf8'),
        Buffer.from('dragon-tiger-setup-center-v1', 'utf8'),
        Buffer.from('setup-encryption-key', 'utf8'),
        32
      )
    );
  }

  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export async function initializeAutoEncryptionKey(
  driver: SqlDriver,
  env: NodeJS.ProcessEnv = process.env
): Promise<{status: EncryptionKeyStatus; created: boolean}> {
  const raw = unwrapQuotes(env.SETUP_ENCRYPTION_KEY ?? '');
  const exactEnvKey = tryDecodeExact32ByteKey(raw);
  if (exactEnvKey) {
    return {status: 'env-strong', created: false};
  }

  const isProd = env.NODE_ENV === 'production';
  const isCloudRun = isCloudRunRuntime(env);
  if (isProd && !isCloudRun && raw) {
    throw new Error(
      'SETUP_ENCRYPTION_KEY is invalid in production. Key must be exactly 64 hex characters or 32-byte base64. Generate one with: openssl rand -hex 32'
    );
  }

  try {
    const res = await ensureAppSecret(
      driver,
      APP_ENCRYPTION_SECRET_NAME,
      () => crypto.randomBytes(32).toString('hex')
    );
    const decoded = tryDecodeExact32ByteKey(res.value);
    if (!decoded) {
      throw new Error('Stored app_secrets encryption key is malformed.');
    }
    if (env === process.env) {
      setAutoPersistedEncryptionKey(decoded, driver.driver);
    }
    return {status: 'auto-persistent', created: res.created};
  } catch (err) {
    if (env === process.env) {
      markEncryptionDbUnavailable(
        err instanceof Error ? err.message : 'database error'
      );
    }
    return {
      status: raw ? 'derived-weak' : 'ephemeral',
      created: false,
    };
  }
}

export function initializeAutoEncryptionKeySync(
  driver: SqliteSqlDriver,
  env: NodeJS.ProcessEnv = process.env,
  persistIntoProcessState = true
): {status: EncryptionKeyStatus; created: boolean} {
  const raw = unwrapQuotes(env.SETUP_ENCRYPTION_KEY ?? '');
  const exactEnvKey = tryDecodeExact32ByteKey(raw);
  if (exactEnvKey) {
    return {status: 'env-strong', created: false};
  }

  const isProd = env.NODE_ENV === 'production';
  const isCloudRun = isCloudRunRuntime(env);
  if (isProd && !isCloudRun && raw) {
    throw new Error(
      'SETUP_ENCRYPTION_KEY is invalid in production. Key must be exactly 64 hex characters or 32-byte base64. Generate one with: openssl rand -hex 32'
    );
  }

  try {
    const res = ensureAppSecretSync(
      driver,
      APP_ENCRYPTION_SECRET_NAME,
      () => crypto.randomBytes(32).toString('hex')
    );
    const decoded = tryDecodeExact32ByteKey(res.value);
    if (!decoded) {
      throw new Error('Stored app_secrets encryption key is malformed.');
    }
    if (persistIntoProcessState && env === process.env && persistedDbDriver !== 'mysql') {
      setAutoPersistedEncryptionKey(decoded, 'sqlite');
    }
    return {status: 'auto-persistent', created: res.created};
  } catch (err) {
    if (persistIntoProcessState && env === process.env) {
      markEncryptionDbUnavailable(
        err instanceof Error ? err.message : 'sqlite error'
      );
    }
    return {
      status: raw ? 'derived-weak' : 'ephemeral',
      created: false,
    };
  }
}

function getEncryptionKey(): Buffer {
  return resolveEncryptionKey(process.env);
}

export function validateStrongPassword(
  password: string
): {ok: true} | {ok: false; error: string} {
  if (typeof password !== 'string' || password.length < 10) {
    return {ok: false, error: 'Password must be at least 10 characters long.'};
  }
  if (!/[a-z]/.test(password)) {
    return {ok: false, error: 'Password must include at least one lowercase letter.'};
  }
  if (!/[A-Z]/.test(password)) {
    return {ok: false, error: 'Password must include at least one uppercase letter.'};
  }
  if (!/\d/.test(password)) {
    return {ok: false, error: 'Password must include at least one number.'};
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return {ok: false, error: 'Password must include at least one special character.'};
  }
  return {ok: true};
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, {N: 16384, r: 8, p: 1});
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'base64');
    const expected = Buffer.from(parts[2], 'base64');
    const actual = crypto.scryptSync(password, salt, expected.length, {N: 16384, r: 8, p: 1});
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string): string {
  if (!payload) return '';
  if (!payload.startsWith('enc:v1:')) {
    if (!decryptFailureWarningLogged) {
      decryptFailureWarningLogged = true;
      console.warn(
        '[SECURITY WARNING] Failed to decrypt stored secret (unrecognized format); returning empty value.'
      );
    }
    return '';
  }
  const parts = payload.split(':');
  if (parts.length !== 5) {
    if (!decryptFailureWarningLogged) {
      decryptFailureWarningLogged = true;
      console.warn(
        '[SECURITY WARNING] Failed to decrypt stored secret (malformed ciphertext); returning empty value.'
      );
    }
    return '';
  }
  try {
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const ciphertext = Buffer.from(parts[4], 'hex');
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    if (!decryptFailureWarningLogged) {
      decryptFailureWarningLogged = true;
      console.warn(
        '[SECURITY WARNING] Failed to decrypt stored secret (encryption key mismatch or tampered data); returning empty value.'
      );
    }
    return '';
  }
}

export function generateRandomToken(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUri(
  username: string,
  secret: string,
  issuer = 'Dragon Tiger Setup Center'
): string {
  const label = encodeURIComponent(`${issuer}:${username}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function computeTotpCode(secret: string, timestampMs = Date.now(), stepOffset = 0): string {
  const key = base32Decode(secret);
  const counter = Math.floor(timestampMs / 30000) + stepOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secret: string, code: string, timestampMs = Date.now()): boolean {
  const clean = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secret) return false;
  const inputBuf = Buffer.from(clean, 'utf8');
  for (const offset of [-1, 0, 1]) {
    const candidate = Buffer.from(computeTotpCode(secret, timestampMs, offset), 'utf8');
    if (candidate.length === inputBuf.length && crypto.timingSafeEqual(candidate, inputBuf)) {
      return true;
    }
  }
  return false;
}

export interface UrlValidationOptions {
  allowLoopback?: boolean;
  allowWs?: boolean;
}

export function validateExternalUrl(
  rawUrl: string,
  options?: UrlValidationOptions
): {ok: true; url: URL} | {ok: false; error: string} {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {ok: false, error: 'URL is required.'};
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {ok: false, error: 'Invalid URL format.'};
  }

  const allowedProtocols = options?.allowWs
    ? new Set(['http:', 'https:', 'ws:', 'wss:'])
    : new Set(['http:', 'https:']);
  if (!allowedProtocols.has(parsed.protocol)) {
    return {
      ok: false,
      error: options?.allowWs
        ? 'Only http://, https://, ws://, and wss:// URLs are permitted.'
        : 'Only http:// and https:// URLs are permitted.',
    };
  }
  if (parsed.username || parsed.password) {
    return {ok: false, error: 'URLs containing embedded credentials are blocked.'};
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.startsWith('127.');

  if (isLoopback && options?.allowLoopback) {
    return {ok: true, url: parsed};
  }

  if (
    isLoopback ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:')
  ) {
    return {
      ok: false,
      error: 'Loopback, private-network, and metadata addresses are blocked for security.',
    };
  }

  return {ok: true, url: parsed};
}
