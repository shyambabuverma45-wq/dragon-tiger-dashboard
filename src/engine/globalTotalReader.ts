/**
 * GOD MODE – Global Dragon Tiger Live Total Reader (pure logic, zero DOM).
 *
 * Strict integrity rules:
 * - Never fabricates mock/sample totals or guesses Highest/Lowest Side when data is missing or stale.
 * - Never labels personal/own-browser bets as Global Website Totals (enforces scope === 'global_aggregate').
 * - Deduplicates repeated/replayed events, blocks out-of-order regressions, syncs server timestamps,
 *   detects round changes and archives completed rounds safely.
 */

export const DEFAULT_GLOBAL_SOURCE_ORIGIN = 'https://up365.pro';
export const DEFAULT_GLOBAL_STALE_MS = 5_000;
const MAX_SEEN_EVENT_IDS = 1_000;
const MAX_ALERTS = 12;

export type GlobalFeedTransport = 'websocket' | 'api' | 'exposure_relay' | 'none';
export type GlobalDataScope = 'global_aggregate' | 'unavailable';
export type GlobalConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'degraded'
  | 'unavailable'
  | 'error';

export type MainBetSide = 'Dragon' | 'Tiger';

export interface GlobalAlertItem {
  id: string;
  level: 'info' | 'warn' | 'error';
  code:
    | 'UNAVAILABLE'
    | 'CLOUDFLARE_BLOCK'
    | 'STALE_DATA'
    | 'MISSING_FIELD'
    | 'DUPLICATE_EVENT'
    | 'OUT_OF_ORDER'
    | 'SCOPE_REJECTED'
    | 'TOTAL_REGRESSION'
    | 'ROUND_CHANGED'
    | 'SIDE_FLIPPED'
    | 'DISCONNECTED'
    | 'RECONNECTING'
    | 'CONNECTION_ERROR';
  message: string;
  at: string;
}

export interface GlobalDistribution {
  dragonPct: number;
  tigerPct: number;
  tiePct: number;
}

export interface GlobalShiftSummary {
  dragonDelta: number;
  tigerDelta: number;
  tieDelta: number;
  dragonPctDelta: number | null;
  tigerPctDelta: number | null;
  sideFlipped: boolean;
  previousHighestSide: MainBetSide | null;
}

export interface GlobalLiveRoundInput {
  sourceOrigin?: string;
  transport?: GlobalFeedTransport;
  scope?: string;
  roundId?: string | number | null;
  dragonTotal?: unknown;
  tigerTotal?: unknown;
  tieTotal?: unknown;
  dragonBets?: unknown;
  tigerBets?: unknown;
  tieBets?: unknown;
  activePlayers?: unknown;
  roundStartTime?: string | number | null;
  countdown?: unknown;
  serverTimestamp?: string | number | null;
  eventId?: string | null;
  tiePayoutMultiplier?: number;
}

export interface GlobalArchivedRound {
  sourceOrigin: string;
  roundId: string;
  transport: GlobalFeedTransport;
  dragonTotal: number;
  tigerTotal: number;
  tieTotal: number;
  dragonBets: number | null;
  tigerBets: number | null;
  tieBets: number | null;
  activePlayers: number | null;
  highestSide: MainBetSide | null;
  lowestSide: MainBetSide | null;
  difference: number;
  highestPct: number | null;
  lowestPct: number | null;
  tieExposure: number | null;
  roundStartedAt: string | null;
  lastEventAt: string;
  archivedAt: string;
}

export interface GlobalLiveAnalytics {
  sourceOrigin: string;
  transport: GlobalFeedTransport;
  scope: GlobalDataScope;
  status: GlobalConnectionStatus;
  hasGlobalTotals: boolean;
  availabilityMessage: string;
  roundId: string | null;
  roundStartTime: string | null;
  countdown: number | null;
  dragonTotal: number | null;
  tigerTotal: number | null;
  tieTotal: number | null;
  dragonBets: number | null;
  tigerBets: number | null;
  tieBets: number | null;
  activePlayers: number | null;
  highestSide: MainBetSide | null;
  lowestSide: MainBetSide | null;
  isEqual: boolean;
  difference: number | null;
  highestPct: number | null;
  lowestPct: number | null;
  distribution: GlobalDistribution | null;
  tieExposure: number | null;
  currentExposure: number | null;
  lastUpdateAt: string | null;
  lastUpdateMs: number | null;
  serverTimeOffsetMs: number | null;
  stale: boolean;
  ageMs: number | null;
  missingFields: string[];
  shift: GlobalShiftSummary | null;
  aiSummary: string;
  alerts: GlobalAlertItem[];
  stats: {
    eventsAccepted: number;
    duplicatesBlocked: number;
    outOfOrderBlocked: number;
    scopeRejected: number;
    roundsArchived: number;
    reconnectAttempts: number;
  };
}

export interface GlobalIngestOutcome {
  accepted: boolean;
  reason: 'accepted' | 'duplicate' | 'out_of_order' | 'invalid_payload' | 'scope_rejected' | 'placeholder_round';
  roundChanged: boolean;
  archivedRound: GlobalArchivedRound | null;
  state: GlobalLiveAnalytics;
}

export interface GlobalFieldMapping {
  roundId: string;
  dragonTotal: string;
  tigerTotal: string;
  tieTotal: string;
  dragonBets: string;
  tigerBets: string;
  tieBets: string;
  activePlayers: string;
  roundStartTime: string;
  countdown: string;
  serverTimestamp: string;
  eventId: string;
  scope: string;
}

export const DEFAULT_GLOBAL_FIELD_MAPPING: GlobalFieldMapping = {
  roundId: 'roundId',
  dragonTotal: 'dragonTotal',
  tigerTotal: 'tigerTotal',
  tieTotal: 'tieTotal',
  dragonBets: 'dragonBets',
  tigerBets: 'tigerBets',
  tieBets: 'tieBets',
  activePlayers: 'activePlayers',
  roundStartTime: 'roundStartTime',
  countdown: 'countdown',
  serverTimestamp: 'serverTimestamp',
  eventId: 'eventId',
  scope: 'scope',
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function toNonNegativeNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const cleaned = val.replace(/[,_\s₹$€£]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

export function toNonNegativeInt(val: unknown): number | null {
  const n = toNonNegativeNumber(val);
  if (n === null) return null;
  return Math.floor(n);
}

export function toTimestampMs(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return val < 10_000_000_000 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 10_000_000_000 ? Math.floor(asNum * 1000) : Math.floor(asNum);
    }
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function normalizeRoundId(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s === '-' || s.toUpperCase() === 'LIVE-1' || s.toLowerCase() === 'unknown') {
    return null;
  }
  return s.slice(0, 128);
}

export interface ComputedSideMetrics {
  highestSide: MainBetSide | null;
  lowestSide: MainBetSide | null;
  isEqual: boolean;
  difference: number;
  highestPct: number | null;
  lowestPct: number | null;
  distribution: GlobalDistribution;
  tieExposure: number;
}

/**
 * Computes exact Highest/Lowest side, percentages, distribution & tie exposure
 * strictly from real aggregate Dragon/Tiger/Tie totals.
 * Tie payout default is total-return multiplier 9 (8:1 profit), matching SimulationSettings.
 */
export function computeGlobalMetrics(
  dragonTotal: number,
  tigerTotal: number,
  tieTotal: number,
  tiePayoutMultiplier = 9,
  dtTieRefund = 0.5
): ComputedSideMetrics {
  const D = Math.max(0, Number.isFinite(dragonTotal) ? dragonTotal : 0);
  const T = Math.max(0, Number.isFinite(tigerTotal) ? tigerTotal : 0);
  const Tie = Math.max(0, Number.isFinite(tieTotal) ? tieTotal : 0);
  const mainSum = D + T;
  const allSum = mainSum + Tie;
  const difference = round2(Math.abs(D - T));

  let highestSide: MainBetSide | null = null;
  let lowestSide: MainBetSide | null = null;
  let isEqual = false;
  let highestPct: number | null = null;
  let lowestPct: number | null = null;

  if (mainSum > 0) {
    if (D === T) {
      isEqual = true;
      highestPct = 50;
      lowestPct = 50;
    } else if (D > T) {
      highestSide = 'Dragon';
      lowestSide = 'Tiger';
      highestPct = round2((D / mainSum) * 100);
      lowestPct = round2((T / mainSum) * 100);
    } else {
      highestSide = 'Tiger';
      lowestSide = 'Dragon';
      highestPct = round2((T / mainSum) * 100);
      lowestPct = round2((D / mainSum) * 100);
    }
  }

  const distribution: GlobalDistribution =
    allSum > 0
      ? {
          dragonPct: round2((D / allSum) * 100),
          tigerPct: round2((T / allSum) * 100),
          tiePct: round2((Tie / allSum) * 100),
        }
      : {dragonPct: 0, tigerPct: 0, tiePct: 0};

  // Worst-case house liability if Tie lands: Tie payout + refunded fraction on D & T minus pool
  const tieReturn = Tie * tiePayoutMultiplier + (D + T) * dtTieRefund;
  const tieExposure = round2(Math.max(0, tieReturn - allSum));

  return {
    highestSide,
    lowestSide,
    isEqual,
    difference,
    highestPct,
    lowestPct,
    distribution,
    tieExposure,
  };
}

function buildAiSummary(state: {
  hasGlobalTotals: boolean;
  stale: boolean;
  availabilityMessage: string;
  roundId: string | null;
  dragonTotal: number | null;
  tigerTotal: number | null;
  tieTotal: number | null;
  highestSide: MainBetSide | null;
  lowestSide: MainBetSide | null;
  isEqual: boolean;
  difference: number | null;
  highestPct: number | null;
  lowestPct: number | null;
  shift: GlobalShiftSummary | null;
}): string {
  if (!state.hasGlobalTotals || state.dragonTotal === null || state.tigerTotal === null) {
    return state.availabilityMessage;
  }
  if (state.stale) {
    return `Round ${state.roundId ?? '-'} ka Global data stale hai — Highest/Lowest Side abhi reliable nahi hai jab tak fresh update na aaye.`;
  }
  if (state.isEqual) {
    return `Round ${state.roundId ?? '-'}: Dragon aur Tiger Global Total barabar hain (${state.dragonTotal.toLocaleString('en-US')} each). Tie pool: ${(state.tieTotal ?? 0).toLocaleString('en-US')}.`;
  }
  if (!state.highestSide || !state.lowestSide) {
    return `Round ${state.roundId ?? '-'}: Global aggregate feed connected hai, lekin Dragon/Tiger bets abhi 0 hain.`;
  }
  const flipNote = state.shift?.sideFlipped
    ? ` Alert: Highest Side ${state.shift.previousHighestSide} se badal kar ${state.highestSide} ho gaya!`
    : '';
  return (
    `Round ${state.roundId ?? '-'}: Highest Bet Side ${state.highestSide} (${state.highestPct}%) aur ` +
    `Lowest Bet Side ${state.lowestSide} (${state.lowestPct}%) hai. ` +
    `Difference: ${(state.difference ?? 0).toLocaleString('en-US')}.${flipNote}`
  );
}

interface InternalRoundState {
  sourceOrigin: string;
  transport: GlobalFeedTransport;
  roundId: string;
  roundStartTime: string | null;
  countdown: number | null;
  dragonTotal: number;
  tigerTotal: number;
  tieTotal: number;
  dragonBets: number | null;
  tigerBets: number | null;
  tieBets: number | null;
  activePlayers: number | null;
  lastServerTsMs: number | null;
  lastUpdateMs: number;
  lastSignature: string;
  metrics: ComputedSideMetrics;
  missingFields: string[];
  shift: GlobalShiftSummary | null;
}

export interface GlobalTotalReaderOptions {
  sourceOrigin?: string;
  staleAfterMs?: number;
  tiePayoutMultiplier?: number;
  dtTieRefund?: number;
  onRoundArchived?: (round: GlobalArchivedRound) => void;
}

export class GlobalTotalReaderEngine {
  private sourceOrigin: string;
  private staleAfterMs: number;
  private tiePayoutMultiplier: number;
  private dtTieRefund: number;
  private onRoundArchived?: (round: GlobalArchivedRound) => void;

  private status: GlobalConnectionStatus = 'disconnected';
  private transport: GlobalFeedTransport = 'none';
  private availabilityMessage =
    'UP365 Global Aggregate Data feed connected nahi hai. Official WebSocket/API ya authorized global_aggregate feed configure karein.';
  private current: InternalRoundState | null = null;
  private serverTimeOffsetMs: number | null = null;
  private alerts: GlobalAlertItem[] = [];
  private seenEventIds = new Set<string>();
  private seenOrder: string[] = [];
  private stats = {
    eventsAccepted: 0,
    duplicatesBlocked: 0,
    outOfOrderBlocked: 0,
    scopeRejected: 0,
    roundsArchived: 0,
    reconnectAttempts: 0,
  };

  constructor(opts?: GlobalTotalReaderOptions) {
    this.sourceOrigin = opts?.sourceOrigin || DEFAULT_GLOBAL_SOURCE_ORIGIN;
    this.staleAfterMs = Math.max(1_000, opts?.staleAfterMs ?? DEFAULT_GLOBAL_STALE_MS);
    this.tiePayoutMultiplier = opts?.tiePayoutMultiplier ?? 9;
    this.dtTieRefund = opts?.dtTieRefund ?? 0.5;
    this.onRoundArchived = opts?.onRoundArchived;
  }

  configure(opts: {sourceOrigin?: string; staleAfterMs?: number}): void {
    if (opts.sourceOrigin) this.sourceOrigin = opts.sourceOrigin;
    if (typeof opts.staleAfterMs === 'number' && Number.isFinite(opts.staleAfterMs)) {
      this.staleAfterMs = Math.max(1_000, Math.floor(opts.staleAfterMs));
    }
  }

  setConnectionState(
    status: GlobalConnectionStatus,
    message: string,
    transport?: GlobalFeedTransport,
    alertCode?: GlobalAlertItem['code']
  ): void {
    this.status = status;
    this.availabilityMessage = message;
    if (transport) this.transport = transport;
    if (alertCode) {
      const level: GlobalAlertItem['level'] =
        status === 'error' || status === 'unavailable'
          ? 'error'
          : status === 'reconnecting' || status === 'degraded' || status === 'disconnected'
            ? 'warn'
            : 'info';
      this.pushAlert(level, alertCode, message);
    }
  }

  incrementReconnectAttempts(): void {
    this.stats.reconnectAttempts += 1;
  }

  private pushAlert(
    level: GlobalAlertItem['level'],
    code: GlobalAlertItem['code'],
    message: string,
    nowMs = Date.now()
  ): void {
    const last = this.alerts[0];
    if (last && last.code === code && last.message === message) {
      return;
    }
    this.alerts.unshift({
      id: `${code}-${nowMs}-${this.alerts.length}`,
      level,
      code,
      message,
      at: new Date(nowMs).toISOString(),
    });
    if (this.alerts.length > MAX_ALERTS) {
      this.alerts.length = MAX_ALERTS;
    }
  }

  private rememberEventId(id: string): boolean {
    if (this.seenEventIds.has(id)) return false;
    this.seenEventIds.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenEventIds.delete(oldest);
    }
    return true;
  }

  private archiveCurrent(nowMs: number): GlobalArchivedRound | null {
    if (!this.current) return null;
    const c = this.current;
    const archived: GlobalArchivedRound = {
      sourceOrigin: c.sourceOrigin,
      roundId: c.roundId,
      transport: c.transport,
      dragonTotal: c.dragonTotal,
      tigerTotal: c.tigerTotal,
      tieTotal: c.tieTotal,
      dragonBets: c.dragonBets,
      tigerBets: c.tigerBets,
      tieBets: c.tieBets,
      activePlayers: c.activePlayers,
      highestSide: c.metrics.highestSide,
      lowestSide: c.metrics.lowestSide,
      difference: c.metrics.difference,
      highestPct: c.metrics.highestPct,
      lowestPct: c.metrics.lowestPct,
      tieExposure: c.metrics.tieExposure,
      roundStartedAt: c.roundStartTime,
      lastEventAt: new Date(c.lastUpdateMs).toISOString(),
      archivedAt: new Date(nowMs).toISOString(),
    };
    this.stats.roundsArchived += 1;
    this.onRoundArchived?.(archived);
    return archived;
  }

  ingestEvent(input: GlobalLiveRoundInput, nowMs = Date.now()): GlobalIngestOutcome {
    const scope = String(input.scope ?? '').trim().toLowerCase();
    if (scope !== 'global_aggregate') {
      this.stats.scopeRejected += 1;
      const msg =
        'Rejected non-global payload: Sirf global_aggregate scope wala data Global Website Total ke roop me dikhaya jata hai (personal browser bets nahi).';
      this.pushAlert('warn', 'SCOPE_REJECTED', msg, nowMs);
      return {
        accepted: false,
        reason: 'scope_rejected',
        roundChanged: false,
        archivedRound: null,
        state: this.getState(nowMs),
      };
    }

    const roundId = normalizeRoundId(input.roundId);
    if (!roundId) {
      return {
        accepted: false,
        reason: 'placeholder_round',
        roundChanged: false,
        archivedRound: null,
        state: this.getState(nowMs),
      };
    }

    const dragonTotal = toNonNegativeNumber(input.dragonTotal);
    const tigerTotal = toNonNegativeNumber(input.tigerTotal);
    if (dragonTotal === null || tigerTotal === null) {
      this.pushAlert(
        'warn',
        'MISSING_FIELD',
        `Round ${roundId}: Real global dragonTotal/tigerTotal missing hain — Highest/Lowest Side calculate nahi kiya gaya.`,
        nowMs
      );
      return {
        accepted: false,
        reason: 'invalid_payload',
        roundChanged: false,
        archivedRound: null,
        state: this.getState(nowMs),
      };
    }

    const tieTotal = toNonNegativeNumber(input.tieTotal) ?? 0;
    const dragonBets = toNonNegativeInt(input.dragonBets);
    const tigerBets = toNonNegativeInt(input.tigerBets);
    const tieBets = toNonNegativeInt(input.tieBets);
    const activePlayers = toNonNegativeInt(input.activePlayers);
    const countdown = toNonNegativeInt(input.countdown);
    const serverTsMs = toTimestampMs(input.serverTimestamp);
    const roundStartMs = toTimestampMs(input.roundStartTime);
    const roundStartTime = roundStartMs
      ? new Date(roundStartMs).toISOString()
      : typeof input.roundStartTime === 'string' && input.roundStartTime.trim()
        ? input.roundStartTime.trim()
        : null;

    const eventId = input.eventId ? String(input.eventId).trim().slice(0, 128) : '';
    if (eventId && this.seenEventIds.has(eventId)) {
      this.stats.duplicatesBlocked += 1;
      this.pushAlert('info', 'DUPLICATE_EVENT', `Duplicate event blocked (${eventId}).`, nowMs);
      return {
        accepted: false,
        reason: 'duplicate',
        roundChanged: false,
        archivedRound: null,
        state: this.getState(nowMs),
      };
    }

    const sig = JSON.stringify([
      roundId,
      dragonTotal,
      tigerTotal,
      tieTotal,
      dragonBets,
      tigerBets,
      tieBets,
      activePlayers,
      countdown,
      serverTsMs,
    ]);

    if (this.current && this.current.roundId === roundId) {
      if (sig === this.current.lastSignature) {
        this.stats.duplicatesBlocked += 1;
        this.pushAlert('info', 'DUPLICATE_EVENT', `Duplicate snapshot blocked on round ${roundId}.`, nowMs);
        return {
          accepted: false,
          reason: 'duplicate',
          roundChanged: false,
          archivedRound: null,
          state: this.getState(nowMs),
        };
      }
      if (
        serverTsMs !== null &&
        this.current.lastServerTsMs !== null &&
        serverTsMs < this.current.lastServerTsMs
      ) {
        this.stats.outOfOrderBlocked += 1;
        this.pushAlert('warn', 'OUT_OF_ORDER', `Out-of-order older event blocked on round ${roundId}.`, nowMs);
        return {
          accepted: false,
          reason: 'out_of_order',
          roundChanged: false,
          archivedRound: null,
          state: this.getState(nowMs),
        };
      }
      if (dragonTotal < this.current.dragonTotal || tigerTotal < this.current.tigerTotal) {
        this.pushAlert(
          'warn',
          'TOTAL_REGRESSION',
          `Round ${roundId}: Total pichhle snapshot se kam aaya (D ${this.current.dragonTotal}->${dragonTotal}, T ${this.current.tigerTotal}->${tigerTotal}).`,
          nowMs
        );
      }
    }

    if (eventId) {
      this.rememberEventId(eventId);
    }

    let roundChanged = false;
    let archivedRound: GlobalArchivedRound | null = null;
    if (this.current && this.current.roundId !== roundId) {
      archivedRound = this.archiveCurrent(nowMs);
      roundChanged = true;
      this.pushAlert(
        'info',
        'ROUND_CHANGED',
        `Round change detected: ${this.current.roundId} archived, new round ${roundId} started.`,
        nowMs
      );
    }

    if (serverTsMs !== null) {
      this.serverTimeOffsetMs = serverTsMs - nowMs;
    }

    const tiePayout =
      typeof input.tiePayoutMultiplier === 'number' && input.tiePayoutMultiplier > 0
        ? input.tiePayoutMultiplier
        : this.tiePayoutMultiplier;
    const metrics = computeGlobalMetrics(dragonTotal, tigerTotal, tieTotal, tiePayout, this.dtTieRefund);

    const missingFields: string[] = [];
    if (dragonBets === null) missingFields.push('dragonBets');
    if (tigerBets === null) missingFields.push('tigerBets');
    if (tieBets === null) missingFields.push('tieBets');
    if (activePlayers === null) missingFields.push('activePlayers');
    if (countdown === null) missingFields.push('countdown');
    if (roundStartTime === null) missingFields.push('roundStartTime');
    if (toNonNegativeNumber(input.tieTotal) === null) missingFields.push('tieTotal');

    let shift: GlobalShiftSummary | null = null;
    if (this.current && !roundChanged) {
      const prev = this.current;
      const sideFlipped =
        prev.metrics.highestSide !== null &&
        metrics.highestSide !== null &&
        prev.metrics.highestSide !== metrics.highestSide;
      shift = {
        dragonDelta: round2(dragonTotal - prev.dragonTotal),
        tigerDelta: round2(tigerTotal - prev.tigerTotal),
        tieDelta: round2(tieTotal - prev.tieTotal),
        dragonPctDelta:
          prev.metrics.distribution && metrics.distribution
            ? round2(metrics.distribution.dragonPct - prev.metrics.distribution.dragonPct)
            : null,
        tigerPctDelta:
          prev.metrics.distribution && metrics.distribution
            ? round2(metrics.distribution.tigerPct - prev.metrics.distribution.tigerPct)
            : null,
        sideFlipped,
        previousHighestSide: prev.metrics.highestSide,
      };
      if (sideFlipped) {
        this.pushAlert(
          'info',
          'SIDE_FLIPPED',
          `Round ${roundId}: Highest Bet Side flipped ${prev.metrics.highestSide} -> ${metrics.highestSide}!`,
          nowMs
        );
      }
    }

    const transport = input.transport ?? this.transport ?? 'api';
    const sourceOrigin = input.sourceOrigin || this.sourceOrigin;
    this.transport = transport;
    this.sourceOrigin = sourceOrigin;
    this.status = 'connected';
    this.availabilityMessage = `Authorized global_aggregate feed active (${transport}).`;

    this.current = {
      sourceOrigin,
      transport,
      roundId,
      roundStartTime: roundStartTime ?? (!roundChanged ? this.current?.roundStartTime ?? null : null),
      countdown,
      dragonTotal,
      tigerTotal,
      tieTotal,
      dragonBets,
      tigerBets,
      tieBets,
      activePlayers,
      lastServerTsMs: serverTsMs,
      lastUpdateMs: nowMs,
      lastSignature: sig,
      metrics,
      missingFields,
      shift,
    };
    this.stats.eventsAccepted += 1;

    return {
      accepted: true,
      reason: 'accepted',
      roundChanged,
      archivedRound,
      state: this.getState(nowMs),
    };
  }

  getState(nowMs = Date.now()): GlobalLiveAnalytics {
    if (!this.current) {
      return {
        sourceOrigin: this.sourceOrigin,
        transport: this.transport,
        scope: 'unavailable',
        status: this.status,
        hasGlobalTotals: false,
        availabilityMessage: this.availabilityMessage,
        roundId: null,
        roundStartTime: null,
        countdown: null,
        dragonTotal: null,
        tigerTotal: null,
        tieTotal: null,
        dragonBets: null,
        tigerBets: null,
        tieBets: null,
        activePlayers: null,
        highestSide: null,
        lowestSide: null,
        isEqual: false,
        difference: null,
        highestPct: null,
        lowestPct: null,
        distribution: null,
        tieExposure: null,
        currentExposure: null,
        lastUpdateAt: null,
        lastUpdateMs: null,
        serverTimeOffsetMs: this.serverTimeOffsetMs,
        stale: true,
        ageMs: null,
        missingFields: [],
        shift: null,
        aiSummary: this.availabilityMessage,
        alerts: [...this.alerts],
        stats: {...this.stats},
      };
    }

    const c = this.current;
    const ageMs = Math.max(0, nowMs - c.lastUpdateMs);
    const stale = ageMs > this.staleAfterMs;
    if (stale && this.status === 'connected') {
      this.pushAlert(
        'warn',
        'STALE_DATA',
        `Global feed delayed (${Math.round(ageMs / 1000)}s > ${Math.round(this.staleAfterMs / 1000)}s threshold). Highest/Lowest Side locked until fresh data arrives.`,
        nowMs
      );
    }

    const effectiveStatus: GlobalConnectionStatus =
      stale && this.status === 'connected' ? 'degraded' : this.status;

    const highestSide = stale ? null : c.metrics.highestSide;
    const lowestSide = stale ? null : c.metrics.lowestSide;

    const state: GlobalLiveAnalytics = {
      sourceOrigin: c.sourceOrigin,
      transport: c.transport,
      scope: 'global_aggregate',
      status: effectiveStatus,
      hasGlobalTotals: true,
      availabilityMessage: stale
        ? `Data delayed (${Math.round(ageMs / 1000)}s old). Waiting for fresh global update.`
        : this.availabilityMessage,
      roundId: c.roundId,
      roundStartTime: c.roundStartTime,
      countdown: c.countdown,
      dragonTotal: c.dragonTotal,
      tigerTotal: c.tigerTotal,
      tieTotal: c.tieTotal,
      dragonBets: c.dragonBets,
      tigerBets: c.tigerBets,
      tieBets: c.tieBets,
      activePlayers: c.activePlayers,
      highestSide,
      lowestSide,
      isEqual: stale ? false : c.metrics.isEqual,
      difference: stale ? null : c.metrics.difference,
      highestPct: stale ? null : c.metrics.highestPct,
      lowestPct: stale ? null : c.metrics.lowestPct,
      distribution: stale ? null : c.metrics.distribution,
      tieExposure: stale ? null : c.metrics.tieExposure,
      currentExposure: stale ? null : c.metrics.difference,
      lastUpdateAt: new Date(c.lastUpdateMs).toISOString(),
      lastUpdateMs: c.lastUpdateMs,
      serverTimeOffsetMs: this.serverTimeOffsetMs,
      stale,
      ageMs,
      missingFields: [...c.missingFields],
      shift: stale ? null : c.shift,
      aiSummary: '',
      alerts: [...this.alerts],
      stats: {...this.stats},
    };
    state.aiSummary = buildAiSummary(state);
    return state;
  }

  /**
   * Explicitly flushes the current round into history (e.g., on round close or shutdown).
   */
  flushCurrentRound(nowMs = Date.now()): GlobalArchivedRound | null {
    const archived = this.archiveCurrent(nowMs);
    this.current = null;
    return archived;
  }
}
