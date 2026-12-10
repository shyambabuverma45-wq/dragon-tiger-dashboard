import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const EXPOSURE_TTL_MS = 15_000;

export interface ExposureSnapshot {
  dragonTotal: number;
  tigerTotal: number;
  tieTotal: number;
  roundId: string;
  timer: number | null;
  dragonCard?: unknown;
  tigerCard?: unknown;
  pushedAt: number;
  pushedBy: string;
}

export interface LiveExposurePayload {
  ok: boolean;
  hasTotals: boolean;
  dragonTotal: number | null;
  tigerTotal: number | null;
  tieTotal: number | null;
  roundId: string | null;
  timer: number | null;
  dragonCard?: unknown;
  tigerCard?: unknown;
  ts: number | null;
  ageMs: number | null;
  stale: boolean;
  totalsSource: 'exposure_api' | 'none';
  message?: string;
}

function timingSafeMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function loadOrCreateIngestToken(dataDir?: string): string {
  const envKey = process.env.HBB_EXPOSURE_INGEST_KEY?.trim() || '';
  if (envKey.length >= 16) {
    return envKey;
  }
  if (dataDir) {
    try {
      fs.mkdirSync(dataDir, {recursive: true});
      const tokenFile = path.join(dataDir, 'exposure-ingest.token');
      if (fs.existsSync(tokenFile)) {
        const saved = fs.readFileSync(tokenFile, 'utf8').trim();
        if (saved.length >= 32) return saved;
      }
      const generated = crypto.randomBytes(24).toString('hex');
      fs.writeFileSync(tokenFile, generated, {encoding: 'utf8', mode: 0o600});
      return generated;
    } catch {
      // Fall back to process-lifetime random token when directory is read-only
    }
  }
  return crypto.randomBytes(24).toString('hex');
}

function toFiniteNonNegative(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const cleaned = val.replace(/,/g, '').trim();
    const num = Number(cleaned);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return null;
}

export class ExposureRelayStore {
  private readonly ingestToken: string;
  private latest: ExposureSnapshot | null = null;

  constructor(opts?: {dataDir?: string}) {
    this.ingestToken = loadOrCreateIngestToken(opts?.dataDir);
  }

  getIngestToken(): string {
    return this.ingestToken;
  }

  verifyToken(candidate: string | undefined): boolean {
    if (!candidate || typeof candidate !== 'string') return false;
    return timingSafeMatch(candidate.trim(), this.ingestToken);
  }

  pushTotals(
    raw: unknown,
    pushedBy = 'api_push',
    nowMs = Date.now()
  ): {ok: true; snapshot: ExposureSnapshot} | {ok: false; error: string} {
    if (!raw || typeof raw !== 'object') {
      return {ok: false, error: 'Request body must be a JSON object with dragonTotal and tigerTotal.'};
    }
    const obj = raw as Record<string, unknown>;
    const dragonTotal = toFiniteNonNegative(
      obj.dragonTotal ?? obj.dragon ?? (obj.totals as Record<string, unknown> | undefined)?.dragon
    );
    const tigerTotal = toFiniteNonNegative(
      obj.tigerTotal ?? obj.tiger ?? (obj.totals as Record<string, unknown> | undefined)?.tiger
    );
    if (dragonTotal === null || tigerTotal === null) {
      return {
        ok: false,
        error: 'Both dragonTotal and tigerTotal must be valid non-negative numbers (real pool stakes).',
      };
    }
    const tieRaw =
      obj.tieTotal ?? obj.tie ?? (obj.totals as Record<string, unknown> | undefined)?.tie ?? 0;
    const tieTotal = toFiniteNonNegative(tieRaw) ?? 0;

    const timerRaw = toFiniteNonNegative(obj.timer ?? obj.secondsLeft ?? obj.countdown);
    const timer = timerRaw !== null ? Math.min(3600, Math.floor(timerRaw)) : null;

    const roundRaw = obj.roundId ?? obj.round_id ?? obj.mid ?? '';
    const roundId = String(roundRaw).trim().slice(0, 48) || `LIVE-${Math.floor(nowMs / 1000)}`;

    const dragonCard =
      obj.dragonCard !== undefined ? obj.dragonCard : (obj.cards as Record<string, unknown> | undefined)?.dragon ?? null;
    const tigerCard =
      obj.tigerCard !== undefined ? obj.tigerCard : (obj.cards as Record<string, unknown> | undefined)?.tiger ?? null;

    const snapshot: ExposureSnapshot = {
      dragonTotal,
      tigerTotal,
      tieTotal,
      roundId,
      timer,
      ...(dragonCard !== null ? {dragonCard} : {}),
      ...(tigerCard !== null ? {tigerCard} : {}),
      pushedAt: nowMs,
      pushedBy,
    };
    this.latest = snapshot;
    return {ok: true, snapshot};
  }

  clear(): void {
    this.latest = null;
  }

  getLivePayload(nowMs = Date.now()): LiveExposurePayload {
    if (!this.latest) {
      return {
        ok: false,
        hasTotals: false,
        dragonTotal: null,
        tigerTotal: null,
        tieTotal: null,
        roundId: null,
        timer: null,
        dragonCard: null,
        tigerCard: null,
        ts: null,
        ageMs: null,
        stale: true,
        totalsSource: 'none',
        message: 'Awaiting real pool totals pushed to POST /api/exposure/push.',
      };
    }
    const ageMs = Math.max(0, nowMs - this.latest.pushedAt);
    if (ageMs > EXPOSURE_TTL_MS) {
      return {
        ok: false,
        hasTotals: false,
        dragonTotal: null,
        tigerTotal: null,
        tieTotal: null,
        roundId: this.latest.roundId,
        timer: null,
        dragonCard: null,
        tigerCard: null,
        ts: this.latest.pushedAt,
        ageMs,
        stale: true,
        totalsSource: 'none',
        message: `Latest pushed pool totals expired (${Math.round(ageMs / 1000)}s old > ${EXPOSURE_TTL_MS / 1000}s limit).`,
      };
    }
    return {
      ok: true,
      hasTotals: true,
      dragonTotal: this.latest.dragonTotal,
      tigerTotal: this.latest.tigerTotal,
      tieTotal: this.latest.tieTotal,
      roundId: this.latest.roundId,
      timer: this.latest.timer,
      dragonCard: this.latest.dragonCard ?? null,
      tigerCard: this.latest.tigerCard ?? null,
      ts: this.latest.pushedAt,
      ageMs,
      stale: false,
      totalsSource: 'exposure_api',
    };
  }
}
