import crypto from 'node:crypto';

const EPHEMERAL_SECRET = crypto.randomBytes(32);

function getBridgeSecretKey(): Buffer {
  const envSecret = process.env.AGENT_BRIDGE_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    return crypto.createHash('sha256').update(envSecret).digest();
  }
  return EPHEMERAL_SECRET;
}

export interface EncryptedAgentEnvelope {
  version: 1;
  algorithm: 'aes-256-gcm';
  nonce: string;
  iv: string;
  authTag: string;
  ciphertext: string;
  hmac: string;
  timestamp: number;
}

export class LocalAgentBridgeChannel {
  private usedNonces = new Map<string, number>();

  encryptDispatch(payload: unknown): EncryptedAgentEnvelope {
    const key = getBridgeSecretKey();
    const iv = crypto.randomBytes(12);
    const nonce = crypto.randomBytes(16).toString('hex');
    const timestamp = Date.now();
    const serialized = JSON.stringify({nonce, timestamp, payload});

    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(serialized, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const ivB64 = iv.toString('base64');
    const tagB64 = authTag.toString('base64');
    const ctB64 = encrypted.toString('base64');

    const hmac = crypto
      .createHmac('sha256', key)
      .update(`${nonce}.${timestamp}.${ivB64}.${tagB64}.${ctB64}`)
      .digest('hex');

    return {
      version: 1,
      algorithm: 'aes-256-gcm',
      nonce,
      iv: ivB64,
      authTag: tagB64,
      ciphertext: ctB64,
      hmac,
      timestamp,
    };
  }

  decryptAndVerify<T = unknown>(envelope: EncryptedAgentEnvelope): T {
    if (!envelope || envelope.version !== 1 || envelope.algorithm !== 'aes-256-gcm') {
      throw new Error('Unsupported agent bridge envelope.');
    }
    const now = Date.now();
    if (Math.abs(now - envelope.timestamp) > 60_000) {
      throw new Error('Expired agent bridge message.');
    }
    this.pruneNonces(now);
    if (this.usedNonces.has(envelope.nonce)) {
      throw new Error('Replay detected on agent bridge channel.');
    }

    const key = getBridgeSecretKey();
    const expectedHmac = crypto
      .createHmac('sha256', key)
      .update(
        `${envelope.nonce}.${envelope.timestamp}.${envelope.iv}.${envelope.authTag}.${envelope.ciphertext}`
      )
      .digest('hex');

    const a = Buffer.from(expectedHmac, 'hex');
    const b = Buffer.from(envelope.hmac || '', 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new Error('Agent bridge HMAC verification failed.');
    }

    this.usedNonces.set(envelope.nonce, now);

    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(envelope.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');

    const parsed = JSON.parse(decrypted) as {
      nonce: string;
      timestamp: number;
      payload: T;
    };
    if (parsed.nonce !== envelope.nonce || parsed.timestamp !== envelope.timestamp) {
      throw new Error('Agent bridge envelope integrity mismatch.');
    }
    return parsed.payload;
  }

  private pruneNonces(now: number): void {
    for (const [nonce, ts] of this.usedNonces.entries()) {
      if (now - ts > 120_000) {
        this.usedNonces.delete(nonce);
      }
    }
  }
}

/**
 * `loginSessionId` binds the token to one Setup Center login session (its DB row id,
 * not the secret cookie), so logout / expiry invalidates the token immediately.
 */
export function createSessionToken(origin: string, loginSessionId?: string): string {
  const issuedAt = Date.now();
  const nonce = crypto.randomBytes(12).toString('hex');
  const body = Buffer.from(
    JSON.stringify({origin, issuedAt, nonce, sid: loginSessionId}),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getBridgeSecretKey())
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

/** With `expectedLoginSessionId`, the token must have been issued for that exact login session. */
export function verifySessionToken(token: string | undefined, expectedLoginSessionId?: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getBridgeSecretKey())
    .update(body)
    .digest('base64url');

  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      issuedAt?: number;
      sid?: string;
    };
    if (typeof parsed.issuedAt !== 'number') return false;
    if (expectedLoginSessionId !== undefined && parsed.sid !== expectedLoginSessionId) return false;
    return Date.now() - parsed.issuedAt < 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
}
