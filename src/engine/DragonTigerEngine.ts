import {
  buildSideBetRoundRecord,
  canPlaceLiveSideBet,
  createDefaultMarketAvailability,
  createEmptySideBetTotals,
  EXTENDED_SIDE_BET_SELECTOR_SPECS,
  RANK_KEYS,
  SIDE_BET_SELECTOR_SPECS,
  summarizeSideBetTotals,
} from '../config/sideBetSelectors.ts';
import type {
  AppMode,
  AutoSetupReport,
  BotAuditEntry,
  BotDecision,
  BotStatusKind,
  ExtendedSideBetMarketKey,
  LiveConnectionState,
  LiveWizardTelemetry,
  MarketAvailabilityEntry,
  MarketAvailabilityStatus,
  PayoutMultipliers,
  PlayingCard,
  RoundExposureRecord,
  RoundPhase,
  RoundResult,
  Side,
  SideBetAvailability,
  SideBetKey,
  SideBetMarketKey,
  SideBetMarketPayouts,
  SideBetRoundRecord,
  SideBetRoundResult,
  SideBetSettings,
  SideBetSnapshot,
  SideBetStakes,
  SideBetTotals,
  SideLiveRow,
  SideStakes,
  SimulationSettings,
  SimulationSnapshot,
  Suit,
  TotalsSourceMode,
} from '../types.ts';
import {
  createDefaultSideBetSettings,
  createEmptySideBetStakes,
  SIDE_BET_KEYS,
  SIDE_BET_LABELS,
  sanitizeSideBetPayouts,
  settleSideBets,
  sideBetHouseEdge,
  sideBetHousePnLIfWins,
} from './sideBets.ts';

const SUITS: readonly Suit[] = ['♠', '♥', '♦', '♣'];
const RANK_LABELS = [
  'A',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '10',
  'J',
  'Q',
  'K',
] as const;

const PLAYER_BET_AMOUNTS = [25, 50, 100, 150, 250, 400, 500] as const;
const STARTING_BOT_BALANCE = 10000;

function roundDownToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return 0;
  const count = Math.floor((value + 1e-9) / step);
  if (count <= 0) return 0;
  return Number((count * step).toFixed(6));
}

function sanitizeNonNeg(val: unknown, fallback = 0): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    return fallback;
  }
  return val;
}

function sanitizeNullableNonNeg(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    return null;
  }
  return Number(val.toFixed(2));
}

function getSideBetMarketValue(totals: SideBetTotals, key: ExtendedSideBetMarketKey): number | null {
  if (key === 'pair') return totals.pair;
  if (key === 'suitedTie') return totals.suitedTie ?? null;
  if (key === 'dragon.big') return totals.dragon.big ?? null;
  if (key === 'dragon.small') return totals.dragon.small ?? null;
  if (key === 'dragon.even') return totals.dragon.even;
  if (key === 'dragon.odd') return totals.dragon.odd;
  if (key === 'dragon.red') return totals.dragon.red;
  if (key === 'dragon.black') return totals.dragon.black;
  if (key === 'tiger.big') return totals.tiger.big ?? null;
  if (key === 'tiger.small') return totals.tiger.small ?? null;
  if (key === 'tiger.even') return totals.tiger.even;
  if (key === 'tiger.odd') return totals.tiger.odd;
  if (key === 'tiger.red') return totals.tiger.red;
  if (key === 'tiger.black') return totals.tiger.black;
  if (key.startsWith('dragon.rank.')) {
    const r = key.slice('dragon.rank.'.length) as (typeof RANK_KEYS)[number];
    return totals.dragon.ranks[r] ?? null;
  }
  if (key.startsWith('tiger.rank.')) {
    const r = key.slice('tiger.rank.'.length) as (typeof RANK_KEYS)[number];
    return totals.tiger.ranks[r] ?? null;
  }
  return null;
}

function clearSideBetMarketValue(totals: SideBetTotals, key: ExtendedSideBetMarketKey): void {
  if (key === 'pair') {
    totals.pair = null;
  } else if (key === 'suitedTie') {
    totals.suitedTie = null;
  } else if (key === 'dragon.big') {
    totals.dragon.big = null;
  } else if (key === 'dragon.small') {
    totals.dragon.small = null;
  } else if (key === 'dragon.even') {
    totals.dragon.even = null;
  } else if (key === 'dragon.odd') {
    totals.dragon.odd = null;
  } else if (key === 'dragon.red') {
    totals.dragon.red = null;
  } else if (key === 'dragon.black') {
    totals.dragon.black = null;
  } else if (key === 'tiger.big') {
    totals.tiger.big = null;
  } else if (key === 'tiger.small') {
    totals.tiger.small = null;
  } else if (key === 'tiger.even') {
    totals.tiger.even = null;
  } else if (key === 'tiger.odd') {
    totals.tiger.odd = null;
  } else if (key === 'tiger.red') {
    totals.tiger.red = null;
  } else if (key === 'tiger.black') {
    totals.tiger.black = null;
  } else if (key.startsWith('dragon.rank.')) {
    const r = key.slice('dragon.rank.'.length) as (typeof RANK_KEYS)[number];
    totals.dragon.ranks[r] = null;
  } else if (key.startsWith('tiger.rank.')) {
    const r = key.slice('tiger.rank.'.length) as (typeof RANK_KEYS)[number];
    totals.tiger.ranks[r] = null;
  }
}

function parseIncomingSideBetTotals(raw: unknown): SideBetTotals {
  const out = createEmptySideBetTotals();
  if (!raw || typeof raw !== 'object') return out;
  const obj = raw as Record<string, unknown>;
  out.pair = sanitizeNullableNonNeg(obj.pair);
  out.suitedTie = sanitizeNullableNonNeg(obj.suitedTie);

  for (const side of ['dragon', 'tiger'] as const) {
    const src = obj[side];
    if (!src || typeof src !== 'object') continue;
    const s = src as Record<string, unknown>;
    out[side].big = sanitizeNullableNonNeg(s.big);
    out[side].small = sanitizeNullableNonNeg(s.small);
    out[side].even = sanitizeNullableNonNeg(s.even);
    out[side].odd = sanitizeNullableNonNeg(s.odd);
    out[side].red = sanitizeNullableNonNeg(s.red);
    out[side].black = sanitizeNullableNonNeg(s.black);
    if (s.ranks && typeof s.ranks === 'object') {
      const rMap = s.ranks as Record<string, unknown>;
      for (const rk of RANK_KEYS) {
        out[side].ranks[rk] = sanitizeNullableNonNeg(rMap[rk]);
      }
    }
  }
  return out;
}

const VALID_AVAIL_STATUSES: ReadonlySet<MarketAvailabilityStatus> = new Set([
  'active',
  'missing_selector',
  'not_found',
  'hidden',
  'locked',
  'invalid_value',
  'stale',
]);

function parseIncomingSideBetAvailability(
  rawAvail: unknown,
  rawPayouts: unknown,
  totals: SideBetTotals
): {availability: SideBetAvailability; payouts: SideBetMarketPayouts} {
  const availability = createDefaultMarketAvailability(
    'missing_selector',
    'Selector not configured or not verified against real website DOM.'
  );
  const payouts: SideBetMarketPayouts = {};
  const availObj =
    rawAvail && typeof rawAvail === 'object'
      ? (rawAvail as Record<string, unknown>)
      : null;
  const payoutObj =
    rawPayouts && typeof rawPayouts === 'object'
      ? (rawPayouts as Record<string, unknown>)
      : null;

  const allSpecs: ReadonlyArray<{key: ExtendedSideBetMarketKey}> = [
    ...SIDE_BET_SELECTOR_SPECS,
    ...EXTENDED_SIDE_BET_SELECTOR_SPECS,
  ];
  for (const spec of allSpecs) {
    const val = getSideBetMarketValue(totals, spec.key);
    const entryRaw = availObj ? availObj[spec.key] : undefined;
    const payoutVal = payoutObj ? sanitizeNullableNonNeg(payoutObj[spec.key]) : null;
    payouts[spec.key] = payoutVal;

    if (entryRaw && typeof entryRaw === 'object') {
      const e = entryRaw as Record<string, unknown>;
      const statusRaw = typeof e.status === 'string' ? e.status : '';
      const status: MarketAvailabilityStatus = VALID_AVAIL_STATUSES.has(
        statusRaw as MarketAvailabilityStatus
      )
        ? (statusRaw as MarketAvailabilityStatus)
        : val !== null
          ? 'active'
          : 'missing_selector';
      const available = Boolean(e.available) && status === 'active' && val !== null;
      if (!available) {
        clearSideBetMarketValue(totals, spec.key);
      }
      const entryPayout =
        sanitizeNullableNonNeg(e.payout) !== null
          ? sanitizeNullableNonNeg(e.payout)
          : payoutVal;
      payouts[spec.key] = entryPayout;
      const entry: MarketAvailabilityEntry = {
        available,
        status: available ? 'active' : status === 'active' ? 'invalid_value' : status,
        payout: entryPayout,
      };
      if (typeof e.diagnostic === 'string' && e.diagnostic.trim()) {
        entry.diagnostic = sanitizeText(e.diagnostic, 160, '');
      }
      if (typeof e.selector === 'string' && e.selector.trim()) {
        entry.selector = sanitizeText(e.selector, 160, '');
      }
      availability[spec.key] = entry;
    } else if (val !== null) {
      availability[spec.key] = {
        available: true,
        status: 'active',
        payout: payoutVal,
      };
    }
  }

  return {availability, payouts};
}

function sanitizeText(val: unknown, maxLen = 64, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return val.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) || fallback;
}

export function normalizeOrigin(input: string): string {
  const trimmed = input.trim();
  if (!trimmed || trimmed === '*') return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

export function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

export function parseTotalsBefore(cell: string): SideStakes | null {
  if (!cell) return null;
  const dMatch = cell.match(/\bD\s*:\s*\$?\s*([0-9]+(?:\.[0-9]+)?)/i);
  const tMatch = cell.match(/\bT\s*:\s*\$?\s*([0-9]+(?:\.[0-9]+)?)/i);
  const tieMatch = cell.match(/\bTie\s*:\s*\$?\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!dMatch || !tMatch) return null;

  const Dragon = Number(dMatch[1]);
  const Tiger = Number(tMatch[1]);
  const Tie = tieMatch ? Number(tieMatch[1]) : 0;
  if (!Number.isFinite(Dragon) || !Number.isFinite(Tiger) || !Number.isFinite(Tie)) {
    return null;
  }
  return {Dragon, Tiger, Tie};
}

/**
 * Pure strategy decision function shared by Simulation and Live modes.
 * Payouts are TOTAL-RETURN multipliers (stake included, e.g., 2.0 or 1.9).
 */
export function decideBet(
  totals: SideStakes,
  settings: Pick<SimulationSettings, 'payouts' | 'safety'>,
  balance: number,
  remainingRoundBudgetOverride?: number
): BotDecision | null {
  const {payouts, safety} = settings;
  const D = Math.max(0, Number.isFinite(totals.Dragon) ? totals.Dragon : 0);
  const T = Math.max(0, Number.isFinite(totals.Tiger) ? totals.Tiger : 0);
  const Tie = Math.max(0, Number.isFinite(totals.Tie) ? totals.Tie : 0);

  const step = Number.isFinite(safety.betStep) && safety.betStep > 0 ? safety.betStep : 1;
  const minBal = Number.isFinite(safety.minBalance) && safety.minBalance >= 0 ? safety.minBalance : 0;
  const availableBalance = Math.max(0, (Number.isFinite(balance) ? balance : 0) - minBal);
  const maxRoundCap = Math.max(
    0,
    remainingRoundBudgetOverride !== undefined
      ? Math.min(safety.maxBetPerRound, remainingRoundBudgetOverride)
      : safety.maxBetPerRound
  );

  if (availableBalance < step || maxRoundCap < step) {
    return null;
  }

  if (safety.strategy === 'exposure') {
    const pD = payouts.Dragon;
    const pT = payouts.Tiger;
    if (!Number.isFinite(pD) || !Number.isFinite(pT) || pD <= 0 || pT <= 0) {
      return null;
    }

    const pool = D + T + Tie;
    const netDragon = pool - pD * D;
    const netTiger = pool - pT * T;
    // Also defined for exposure completeness: pool - pTie * Tie - dtTieRefund * (D + T)
    const gap = Math.abs(netDragon - netTiger);

    if (gap <= safety.threshold) {
      if (safety.tieBetOnEqual) {
        const rawTie = Math.min(
          Math.max(0, safety.tieBetAmount),
          Math.max(0, safety.maxTieBet),
          maxRoundCap,
          availableBalance
        );
        const tieAmt = roundDownToStep(rawTie, step);
        if (tieAmt >= step) {
          return {
            side: 'Tie',
            amount: tieAmt,
            reason: 'Equal, so Tie',
            exposureBefore: Number(gap.toFixed(2)),
            exposureAfter: Number(gap.toFixed(2)),
          };
        }
      }
      return null;
    }

    const side: 'Dragon' | 'Tiger' = netDragon > netTiger ? 'Dragon' : 'Tiger';
    const payoutOfSide = side === 'Dragon' ? pD : pT;
    const raw = safety.fixedBet > 0 ? safety.fixedBet : gap / payoutOfSide;
    const capped = Math.min(raw, maxRoundCap, availableBalance);
    const amount = roundDownToStep(capped, step);
    if (amount < step) {
      return null;
    }

    const afterD = D + (side === 'Dragon' ? amount : 0);
    const afterT = T + (side === 'Tiger' ? amount : 0);
    const afterPool = afterD + afterT + Tie;
    const afterNetD = afterPool - pD * afterD;
    const afterNetT = afterPool - pT * afterT;
    const gapAfter = Math.abs(afterNetD - afterNetT);

    // Bet only if the exposure gap actually shrinks
    if (!(gapAfter < gap - 1e-9)) {
      return null;
    }

    return {
      side,
      amount,
      reason: side === 'Dragon' ? 'Exposure gap (Dragon)' : 'Exposure gap (Tiger)',
      exposureBefore: Number(gap.toFixed(2)),
      exposureAfter: Number(gapAfter.toFixed(2)),
    };
  }

  // Default 'lowest' strategy
  const diff = Math.abs(D - T);
  if (D === T) {
    if (safety.tieBetOnEqual) {
      const rawTie = Math.min(
        Math.max(0, safety.tieBetAmount),
        Math.max(0, safety.maxTieBet),
        maxRoundCap,
        availableBalance
      );
      const tieAmt = roundDownToStep(rawTie, step);
      if (tieAmt >= step) {
        return {
          side: 'Tie',
          amount: tieAmt,
          reason: 'Equal, so Tie',
          exposureBefore: 0,
          exposureAfter: 0,
        };
      }
    }
    return null;
  }

  if (diff <= safety.threshold) {
    return null;
  }

  const side: 'Dragon' | 'Tiger' = D < T ? 'Dragon' : 'Tiger';
  const raw = safety.fixedBet > 0 ? safety.fixedBet : diff;
  const capped = Math.min(raw, maxRoundCap, availableBalance);
  const amount = roundDownToStep(capped, step);
  if (amount < step) {
    return null;
  }

  const afterD = D + (side === 'Dragon' ? amount : 0);
  const afterT = T + (side === 'Tiger' ? amount : 0);
  const exposureAfter = Math.abs(afterD - afterT);

  return {
    side,
    amount,
    reason: side === 'Dragon' ? 'Dragon lower' : 'Tiger lower',
    exposureBefore: Number(diff.toFixed(2)),
    exposureAfter: Number(exposureAfter.toFixed(2)),
  };
}

/**
 * Unbiased cryptographic uniform integer in [0, maxExclusive).
 * Completely independent of any table stakes or bot state.
 */
function cryptoRandomInt(maxExclusive: number): number {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  let val = 0;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= limit);
  return val % maxExclusive;
}

function cryptoNonceHex(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0].toString(16).padStart(8, '0').toUpperCase();
}

function drawFairCard(): PlayingCard {
  const rankIdx = cryptoRandomInt(13);
  const suitIdx = cryptoRandomInt(4);
  return {
    rank: rankIdx + 1,
    label: RANK_LABELS[rankIdx],
    suit: SUITS[suitIdx],
  };
}

function normalizeCardSuit(raw: unknown): Suit | '' {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (SUITS.includes(s as Suit)) return s as Suit;
  const up = s.toUpperCase();
  if (up === 'S' || up === 'SS' || up === 'SPADE' || up === 'SPADES' || s.includes('♠')) return '♠';
  if (up === 'H' || up === 'HH' || up === 'HEART' || up === 'HEARTS' || s.includes('♥')) return '♥';
  if (up === 'D' || up === 'DD' || up === 'DIAMOND' || up === 'DIAMONDS' || s.includes('♦')) return '♦';
  if (up === 'C' || up === 'CC' || up === 'CLUB' || up === 'CLUBS' || s.includes('♣')) return '♣';
  return '';
}

function rankFromAny(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 13) {
    return raw;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  if (s === 'A' || s === 'ACE' || s === '1') return 1;
  if (s === 'J' || s === 'JACK' || s === '11') return 11;
  if (s === 'Q' || s === 'QUEEN' || s === '12') return 12;
  if (s === 'K' || s === 'KING' || s === '13') return 13;
  if (/^(10|[2-9])$/.test(s)) return Number(s);
  return null;
}

function parseLiveCard(val: unknown): PlayingCard | null {
  if (!val) return null;
  if (typeof val === 'string') {
    const clean = val.trim();
    if (!clean) return null;
    const compact = clean.match(/^(10|[1-9]|[AJQK])[_\-]?([SHDC])\2?$/i);
    if (compact) {
      const rank = rankFromAny(compact[1]);
      if (rank !== null) {
        return {
          rank,
          label: RANK_LABELS[rank - 1],
          suit: normalizeCardSuit(compact[2]),
        };
      }
    }
    const suitFirst = clean.match(/^([SHDC])\1?[_\-]?(10|[1-9]|[AJQK])$/i);
    if (suitFirst) {
      const rank = rankFromAny(suitFirst[2]);
      if (rank !== null) {
        return {
          rank,
          label: RANK_LABELS[rank - 1],
          suit: normalizeCardSuit(suitFirst[1]),
        };
      }
    }
    const suit = normalizeCardSuit(clean.replace(/^[0-9AJQK]+/i, '')) || normalizeCardSuit(clean);
    const rankMatch = clean.match(/(10|11|12|13|[1-9]|ace|jack|queen|king|[AJQK])/i);
    const rank = rankMatch ? rankFromAny(rankMatch[1]) : null;
    if (rank === null) return null;
    return {
      rank,
      label: RANK_LABELS[rank - 1],
      suit,
    };
  }
  if (typeof val !== 'object') return null;
  const obj = val as Record<string, unknown>;
  const rank = rankFromAny(obj.rank ?? obj.label ?? obj.value);
  if (rank === null) {
    return null;
  }
  const suit = normalizeCardSuit(obj.suit);
  return {
    rank,
    label: RANK_LABELS[rank - 1],
    suit,
  };
}

export interface ResolvedRoundOutcome {
  winner: Side;
  totalTableStake: number;
  winnerTableStake: number;
  payoutMultiplier: number;
  tableReturn: number;
  botReturn: number;
  playerReturn: number;
  tablePnL: number;
  houseAccountPnL: number;
  playersOnlyPnL: number;
}

export function resolveRoundOutcome(
  dragonCard: PlayingCard,
  tigerCard: PlayingCard,
  playerStakes: SideStakes,
  botStakes: SideStakes,
  payouts: PayoutMultipliers,
  dtTieRefund: number
): ResolvedRoundOutcome {
  let winner: Side = 'Tie';
  if (dragonCard.rank > tigerCard.rank) {
    winner = 'Dragon';
  } else if (tigerCard.rank > dragonCard.rank) {
    winner = 'Tiger';
  }

  const totals: SideStakes = {
    Dragon: playerStakes.Dragon + botStakes.Dragon,
    Tiger: playerStakes.Tiger + botStakes.Tiger,
    Tie: playerStakes.Tie + botStakes.Tie,
  };
  const totalTableStake = totals.Dragon + totals.Tiger + totals.Tie;
  const winnerTableStake = totals[winner];
  const payoutMultiplier = payouts[winner];
  const tieRefund = Math.min(1, Math.max(0, dtTieRefund));

  let tableReturn = winnerTableStake * payoutMultiplier;
  let botReturn = botStakes[winner] * payoutMultiplier;
  let playerReturn = playerStakes[winner] * payoutMultiplier;

  if (winner === 'Tie' && tieRefund > 0) {
    tableReturn += tieRefund * (totals.Dragon + totals.Tiger);
    botReturn += tieRefund * (botStakes.Dragon + botStakes.Tiger);
    playerReturn += tieRefund * (playerStakes.Dragon + playerStakes.Tiger);
  }

  const tablePnL = Number((totalTableStake - tableReturn).toFixed(2));
  const totalBotStake = botStakes.Dragon + botStakes.Tiger + botStakes.Tie;
  const houseAccountPnL = Number((botReturn - totalBotStake).toFixed(2));
  const playerPool = playerStakes.Dragon + playerStakes.Tiger + playerStakes.Tie;
  const playersOnlyPnL = Number((playerPool - playerReturn).toFixed(2));

  return {
    winner,
    totalTableStake,
    winnerTableStake,
    payoutMultiplier,
    tableReturn,
    botReturn,
    playerReturn,
    tablePnL,
    houseAccountPnL,
    playersOnlyPnL,
  };
}

function formatTimeHMS(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

interface LivePendingBet {
  roundId: string;
  side: Side;
  amount: number;
  baseTotal: number;
}

export type EngineListener = (snapshot: SimulationSnapshot) => void;

export class DragonTigerEngine {
  private mode: AppMode = 'SIMULATION';
  private roundId: number | string = 1;
  private simRoundCounter = 1;
  private phase: RoundPhase = 'BETTING';
  private timeRemaining = 30;
  private simulatePlayers = true;
  private botEnabled = true;
  private killEngaged = false;
  private dailyLossLimitHit = false;
  private lowBalanceHalted = false;

  private botBalance = STARTING_BOT_BALANCE;
  private playerStakes: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
  private botStakes: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
  private botBetThisRound = 0;
  private botBetsCountThisRound = 0;
  private peakExposureThisRound = 0;

  private dailyTablePnL = 0;
  private dailyHouseAccountPnL = 0;
  private dailyPlayersOnlyPnL = 0;
  private cumulativeExposureWithoutBot = 0;
  private cumulativeExposureWithBot = 0;

  private sideBetStakes: SideBetStakes = createEmptySideBetStakes();
  private sideBetSettings: SideBetSettings = createDefaultSideBetSettings();
  private lastSideBetResult: SideBetRoundResult | null = null;
  private dailySideBetPnL = 0;
  private dailySideBetTurnover = 0;
  private sideBetRoundsSettled = 0;

  private lastResult: RoundResult | null = null;
  private auditLog: BotAuditEntry[] = [];
  private exposureHistory: RoundExposureRecord[] = [];
  private lastPlayerBetFeed = 'Waiting for round bets...';

  // Live mode state (Feed A postMessage + Feed B manual)
  private liveOrigin = '';
  private liveSource: MessageEventSource | null = null;
  private liveLastMessageAt: number | null = null;
  private liveRunning = false;
  private liveDryRun = true;
  private liveStatusText = 'Awaiting userscript feed';
  private liveExternalRoundId = 'LIVE-1';
  private liveHasSeenState = false;
  private liveLastExposure = 0;
  private liveRoundBotBetTotal = 0;
  private liveMessageCount = 0;
  private liveTotals: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
  private liveDragonCard: PlayingCard | null = null;
  private liveTigerCard: PlayingCard | null = null;
  private lastLiveCards: {dragon: PlayingCard | null; tiger: PlayingCard | null} = {
    dragon: null,
    tiger: null,
  };
  private lastLiveResult: RoundResult | null = null;
  private liveRoundMaxTimer = 30;
  private liveBotStakes: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
  private liveSeenBetKeys = new Set<string>();
  private livePendingBets: LivePendingBet[] = [];
  private liveRecentIncrease: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
  private liveSideBetTotals: SideBetTotals = createEmptySideBetTotals();
  private liveSideBetAvailability: SideBetAvailability =
    createDefaultMarketAvailability();
  private liveSideBetPayouts: SideBetMarketPayouts = {};
  private liveSideBetTimestamp: number | null = null;
  private liveLastStateDedupSig = '';
  private sideBetHistory: SideBetRoundRecord[] = [];
  private liveAutoSetupReport: AutoSetupReport | null = null;
  private liveTotalsSource: TotalsSourceMode = 'none';
  private liveOddsOnlyDetected = false;
  private liveSettingsAutoPushed = false;
  private liveLastCoreChangeAt: number | null = null;
  private liveDryRunRoundsCompleted = 0;
  private liveStarterCapActive = false;
  private liveStarterCapAmount = 0;
  private liveBalanceVerificationError = '';
  private liveLastPongAt: number | null = null;
  private liveLastPingLatencyMs: number | null = null;
  private liveViaPostMessage = false;
  private liveLastApiSig = '';

  private settings: SimulationSettings = {
    payouts: {
      Dragon: 2,
      Tiger: 2,
      Tie: 9,
    },
    safety: {
      strategy: 'lowest',
      threshold: 0,
      fixedBet: 0,
      betStep: 1,
      maxBetPerRound: 1200,
      maxBetsPerRound: 1,
      maxDailyLoss: 2500,
      lastNSeconds: 8,
      minBalance: 500,
      dtTieRefund: 0.5,
      tieBetOnEqual: false,
      tieBetAmount: 50,
      maxTieBet: 200,
    },
    bettingDurationSeconds: 30,
    resultDurationSeconds: 5,
  };

  private listeners = new Set<EngineListener>();
  private intervalId: number | null = null;
  private lastTickMs = 0;
  private lastWholeSecond = 30;
  private auditCounter = 0;
  private messageHandler: ((event: MessageEvent) => void) | null = null;

  constructor() {
    this.seedInitialOpeningBets();
  }

  private seedInitialOpeningBets(): void {
    this.playerStakes.Dragon = 350;
    this.playerStakes.Tiger = 150;
    this.playerStakes.Tie = 50;
    this.peakExposureThisRound = this.computeExposure(this.playerStakes);
    this.sideBetStakes = createEmptySideBetStakes();
    this.sideBetStakes.DragonBig = 50;
    this.sideBetStakes.TigerRed = 50;
    this.lastPlayerBetFeed = 'Opening action: $350 Dragon · $150 Tiger · $50 Tie';
  }

  start(): void {
    if (this.intervalId === null) {
      this.lastTickMs = performance.now();
      this.intervalId = window.setInterval(() => this.onIntervalTick(), 200);
    }
    if (!this.messageHandler) {
      this.messageHandler = (event: MessageEvent) =>
        this.handleIncomingMessage(event);
      window.addEventListener('message', this.messageHandler);
    }
    this.emit();
  }

  stop(): void {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.messageHandler) {
      window.removeEventListener('message', this.messageHandler);
      this.messageHandler = null;
    }
  }

  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private onIntervalTick(): void {
    const now = performance.now();
    const dt = Math.min(0.5, Math.max(0, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;

    if (this.mode === 'LIVE') {
      // Refresh connection staleness indicator in Live mode without running fake bets/RNG
      this.emit();
      return;
    }

    this.timeRemaining = Math.max(0, this.timeRemaining - dt);

    if (this.phase === 'BETTING') {
      const wholeSec = Math.ceil(this.timeRemaining);
      if (wholeSec < this.lastWholeSecond && wholeSec > 0) {
        this.lastWholeSecond = wholeSec;
        this.onBettingSecondTick();
      }

      if (this.timeRemaining <= 0) {
        this.evaluateBot();
        this.settleRound();
      }
    } else if (this.phase === 'RESULT') {
      if (this.timeRemaining <= 0) {
        this.startNextRound();
      }
    }

    this.emit();
  }

  private onBettingSecondTick(): void {
    if (this.simulatePlayers) {
      this.generateRandomPlayerBets();
    }
    this.evaluateBot();
  }

  private generateRandomPlayerBets(): void {
    const count = 1 + Math.floor(Math.random() * 2);
    const feedParts: string[] = [];

    for (let i = 0; i < count; i++) {
      const r = Math.random();
      let side: Side = 'Dragon';
      if (r < 0.45) side = 'Dragon';
      else if (r < 0.9) side = 'Tiger';
      else side = 'Tie';

      const amount =
        PLAYER_BET_AMOUNTS[
          Math.floor(Math.random() * PLAYER_BET_AMOUNTS.length)
        ];
      const finalAmount = side === 'Tie' ? Math.min(amount, 150) : amount;
      this.playerStakes[side] += finalAmount;
      feedParts.push(`+$${finalAmount} ${side}`);
    }

    // Side bets: roughly 1 in 2 ticks one simulated player also tries a side bet.
    if (Math.random() < 0.5) {
      const key = SIDE_BET_KEYS[Math.floor(Math.random() * SIDE_BET_KEYS.length)];
      const sideAmount =
        key === 'SuitedTie'
          ? 25
          : PLAYER_BET_AMOUNTS[Math.floor(Math.random() * 4)];
      this.sideBetStakes[key] += sideAmount;
      feedParts.push(`+$${sideAmount} ${SIDE_BET_LABELS[key]}`);
    }

    this.peakExposureThisRound = Math.max(
      this.peakExposureThisRound,
      this.computeExposure(this.getTotalStakes())
    );
    this.lastPlayerBetFeed = `Players: ${feedParts.join(' · ')}`;
  }

  private computeExposure(totals: SideStakes): number {
    if (this.settings.safety.strategy === 'exposure') {
      const pool = totals.Dragon + totals.Tiger + totals.Tie;
      const netD = pool - this.settings.payouts.Dragon * totals.Dragon;
      const netT = pool - this.settings.payouts.Tiger * totals.Tiger;
      return Number(Math.abs(netD - netT).toFixed(2));
    }
    return Number(Math.abs(totals.Dragon - totals.Tiger).toFixed(2));
  }

  private getTotalStakes(): SideStakes {
    if (this.mode === 'LIVE') {
      return {...this.liveTotals};
    }
    return {
      Dragon: this.playerStakes.Dragon + this.botStakes.Dragon,
      Tiger: this.playerStakes.Tiger + this.botStakes.Tiger,
      Tie: this.playerStakes.Tie + this.botStakes.Tie,
    };
  }

  private evaluateBot(): void {
    if (this.mode !== 'SIMULATION' || this.phase !== 'BETTING') return;
    if (this.killEngaged || !this.botEnabled || this.dailyLossLimitHit) return;

    if (this.botBalance <= this.settings.safety.minBalance) {
      this.lowBalanceHalted = true;
      this.botEnabled = false;
      return;
    }
    if (this.lowBalanceHalted) return;

    if (this.timeRemaining > this.settings.safety.lastNSeconds || this.timeRemaining <= 0) {
      return;
    }

    if (this.botBetsCountThisRound >= Math.max(1, this.settings.safety.maxBetsPerRound)) {
      return;
    }

    const remainingBudget = Math.max(
      0,
      this.settings.safety.maxBetPerRound - this.botBetThisRound
    );
    if (remainingBudget <= 0) return;

    const totals = this.getTotalStakes();
    const decision = decideBet(
      totals,
      this.settings,
      this.botBalance,
      remainingBudget
    );
    if (!decision) return;

    // Debit House Account bankroll
    this.botBalance = Number((this.botBalance - decision.amount).toFixed(2));
    this.botStakes[decision.side] += decision.amount;
    this.botBetThisRound += decision.amount;
    this.botBetsCountThisRound += 1;

    const exposureAfter = this.computeExposure(this.getTotalStakes());
    this.auditCounter += 1;
    this.auditLog.unshift({
      id: `BOT-${this.simRoundCounter}-${this.auditCounter}`,
      timestamp: formatTimeHMS(new Date()),
      roundId: this.simRoundCounter,
      side: decision.side,
      amount: decision.amount,
      exposureBefore: decision.exposureBefore,
      exposureAfter,
      reason: decision.reason,
      verification: 'sim-verified',
    });
    if (this.auditLog.length > 150) {
      this.auditLog.length = 150;
    }

    if (
      this.botBalance <= this.settings.safety.minBalance ||
      this.botBalance - this.settings.safety.minBalance < this.settings.safety.betStep
    ) {
      this.lowBalanceHalted = true;
      this.botEnabled = false;
    }
  }

  private settleRound(): void {
    // Fair RNG card draw completely independent of any bets
    const dragonCard = drawFairCard();
    const tigerCard = drawFairCard();

    const totals = this.getTotalStakes();
    const outcome = resolveRoundOutcome(
      dragonCard,
      tigerCard,
      this.playerStakes,
      this.botStakes,
      this.settings.payouts,
      this.settings.safety.dtTieRefund
    );

    // Credit winnings back to House Account bankroll
    if (outcome.botReturn > 0) {
      this.botBalance = Number((this.botBalance + outcome.botReturn).toFixed(2));
    }

    const sideSettlement = settleSideBets(
      this.sideBetStakes,
      dragonCard,
      tigerCard,
      this.sideBetSettings
    );
    this.lastSideBetResult = {
      roundId: this.simRoundCounter,
      lines: sideSettlement.lines.map((line) => ({
        ...line,
        label: SIDE_BET_LABELS[line.key],
      })),
      totalStake: sideSettlement.totalStake,
      totalReturned: sideSettlement.totalReturned,
      housePnL: sideSettlement.housePnL,
    };
    this.dailySideBetPnL = Number(
      (this.dailySideBetPnL + sideSettlement.housePnL).toFixed(2)
    );
    this.dailySideBetTurnover = Number(
      (this.dailySideBetTurnover + sideSettlement.totalStake).toFixed(2)
    );
    if (sideSettlement.totalStake > 0) this.sideBetRoundsSettled += 1;

    this.dailyTablePnL = Number((this.dailyTablePnL + outcome.tablePnL).toFixed(2));
    this.dailyHouseAccountPnL = Number(
      (this.dailyHouseAccountPnL + outcome.houseAccountPnL).toFixed(2)
    );
    this.dailyPlayersOnlyPnL = Number(
      (this.dailyPlayersOnlyPnL + outcome.playersOnlyPnL).toFixed(2)
    );

    const exposureWithoutBot = this.computeExposure(this.playerStakes);
    const exposureWithBot = this.computeExposure(totals);
    this.peakExposureThisRound = Math.max(
      this.peakExposureThisRound,
      exposureWithoutBot
    );

    this.cumulativeExposureWithoutBot = Number(
      (this.cumulativeExposureWithoutBot + exposureWithoutBot).toFixed(2)
    );
    this.cumulativeExposureWithBot = Number(
      (this.cumulativeExposureWithBot + exposureWithBot).toFixed(2)
    );

    this.lastResult = {
      roundId: this.simRoundCounter,
      dragonCard,
      tigerCard,
      winner: outcome.winner,
      totalTableStake: outcome.totalTableStake,
      winnerTableStake: outcome.winnerTableStake,
      payoutMultiplier: outcome.payoutMultiplier,
      tablePnL: outcome.tablePnL,
      houseAccountPnL: outcome.houseAccountPnL,
      playersOnlyPnL: outcome.playersOnlyPnL,
      exposureWithoutBot,
      exposureWithBot,
      rngNonce: cryptoNonceHex(),
    };

    this.exposureHistory.push({
      roundId: this.simRoundCounter,
      winner: outcome.winner,
      peakExposure: this.peakExposureThisRound,
      finalExposure: exposureWithBot,
      botBetTotal: this.botBetThisRound,
      tablePnL: outcome.tablePnL,
      houseAccountPnL: outcome.houseAccountPnL,
      playersOnlyPnL: outcome.playersOnlyPnL,
    });
    if (this.exposureHistory.length > 36) {
      this.exposureHistory.shift();
    }

    // Safety limits (main + side bets combined)
    const dailyLossUsed = Math.max(0, -(this.dailyPlayersOnlyPnL + this.dailySideBetPnL));
    if (
      this.settings.safety.maxDailyLoss > 0 &&
      dailyLossUsed >= this.settings.safety.maxDailyLoss
    ) {
      this.dailyLossLimitHit = true;
      this.botEnabled = false;
    }

    if (this.botBalance <= this.settings.safety.minBalance) {
      this.lowBalanceHalted = true;
      this.botEnabled = false;
    } else if (
      this.lowBalanceHalted &&
      this.botBalance - this.settings.safety.minBalance >= this.settings.safety.betStep
    ) {
      // Balance recovered above minBalance; remains paused until user resumes
    }

    this.phase = 'RESULT';
    this.timeRemaining = this.settings.resultDurationSeconds;
    this.lastWholeSecond = this.settings.resultDurationSeconds;
  }

  private startNextRound(): void {
    this.simRoundCounter += 1;
    this.roundId = this.simRoundCounter;
    this.phase = 'BETTING';
    this.timeRemaining = this.settings.bettingDurationSeconds;
    this.lastWholeSecond = this.settings.bettingDurationSeconds;
    this.playerStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    this.botStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    this.sideBetStakes = createEmptySideBetStakes();
    this.botBetThisRound = 0;
    this.botBetsCountThisRound = 0;
    this.peakExposureThisRound = 0;
    this.lastPlayerBetFeed = `Round #${this.simRoundCounter} open for betting`;
  }

  // ---- Mode & Live Bridge ----

  setMode(mode: AppMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (mode === 'LIVE') {
      this.simulatePlayers = false;
      this.roundId = this.liveExternalRoundId;
      this.phase = 'BETTING';
    } else {
      this.roundId = this.simRoundCounter;
    }
    this.emit();
  }

  setLiveOrigin(rawOrigin: string): boolean {
    const normalized = normalizeOrigin(rawOrigin);
    const changed = normalized !== this.liveOrigin;
    this.liveOrigin = normalized;
    if (changed) {
      this.liveSettingsAutoPushed = false;
    }
    if (!normalized) {
      this.liveSource = null;
      this.liveAutoSetupReport = null;
    }
    this.emit();
    return Boolean(normalized);
  }

  private isOpenWindow(src: MessageEventSource | null): src is Window {
    if (!src || typeof (src as Window).postMessage !== 'function') {
      return false;
    }
    try {
      return !(src as Window).closed;
    } catch {
      return false;
    }
  }

  setLiveWindow(win: Window | null): boolean {
    if (!this.liveOrigin || !this.isOpenWindow(win)) {
      return false;
    }
    this.liveSource = win;
    this.emit();
    return true;
  }

  private buildStateDedupSig(data: Record<string, unknown>): string | null {
    if (typeof data.timestamp !== 'number' || !Number.isFinite(data.timestamp)) {
      return null;
    }
    const rid =
      data.roundId !== undefined && data.roundId !== null
        ? sanitizeText(String(data.roundId), 32, this.liveExternalRoundId)
        : this.liveExternalRoundId;
    return JSON.stringify([
      rid,
      data.timestamp,
      data.timer ?? null,
      data.dragonTotal ?? null,
      data.tigerTotal ?? null,
      data.tieTotal ?? null,
      data.sideBetTotals ?? null,
    ]);
  }

  private parseAutoSetupReport(data: Record<string, unknown>): AutoSetupReport {
    const toStrArr = (raw: unknown): string[] =>
      Array.isArray(raw)
        ? raw
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .slice(0, 64)
            .map((item) => sanitizeText(item, 48, ''))
            .filter(Boolean)
        : [];
    const mfRaw =
      data.mainFound && typeof data.mainFound === 'object'
        ? (data.mainFound as Record<string, unknown>)
        : {};
    const sideTotalCount =
      typeof data.sideTotalCount === 'number' && Number.isFinite(data.sideTotalCount)
        ? Math.max(1, Math.min(64, Math.round(data.sideTotalCount)))
        : 35;
    const sideDetectedCount =
      typeof data.sideDetectedCount === 'number' && Number.isFinite(data.sideDetectedCount)
        ? Math.max(0, Math.min(sideTotalCount, Math.round(data.sideDetectedCount)))
        : 0;
    const rawSource = data.totalsSource;
    const totalsSource: TotalsSourceMode =
      rawSource === 'dom' ||
      rawSource === 'exposure_api' ||
      rawSource === 'emitter' ||
      rawSource === 'none'
        ? rawSource
        : Boolean(mfRaw.dragon) && Boolean(mfRaw.tiger)
          ? 'dom'
          : 'none';
    const oddsRaw =
      data.detectedOdds && typeof data.detectedOdds === 'object'
        ? (data.detectedOdds as Record<string, unknown>)
        : null;
    const detectedOdds = oddsRaw
      ? {
          Dragon: sanitizeNullableNonNeg(oddsRaw.Dragon),
          Tiger: sanitizeNullableNonNeg(oddsRaw.Tiger),
          Tie: sanitizeNullableNonNeg(oddsRaw.Tie),
        }
      : undefined;
    return {
      timestamp:
        typeof data.timestamp === 'number' && Number.isFinite(data.timestamp)
          ? data.timestamp
          : Date.now(),
      found: toStrArr(data.found),
      missing: toStrArr(data.missing),
      readOk:
        typeof data.readOk === 'boolean'
          ? data.readOk
          : Boolean(data['read-ok']),
      readError: toStrArr(data.readError),
      sideDetectedCount,
      sideTotalCount,
      sideMissing: toStrArr(data.sideMissing),
      totalsSource,
      oddsOnlyDetected: Boolean(data.oddsOnlyDetected),
      detectedOdds,
      mainFound: {
        timer: Boolean(mfRaw.timer),
        balance: Boolean(mfRaw.balance),
        dragon: Boolean(mfRaw.dragon),
        tiger: Boolean(mfRaw.tiger),
        tie: Boolean(mfRaw.tie),
        dragonBtn: Boolean(mfRaw.dragonBtn),
        tigerBtn: Boolean(mfRaw.tigerBtn),
        tieBtn: Boolean(mfRaw.tieBtn),
        amountInput: Boolean(mfRaw.amountInput),
        chips: Boolean(mfRaw.chips),
        confirmBtn: Boolean(mfRaw.confirmBtn),
      },
    };
  }

  handleBridgeMessage(event: {
    origin: string;
    source: MessageEventSource | null;
    data: unknown;
  }): boolean {
    const incomingOrigin = normalizeOrigin(event.origin);
    if (!incomingOrigin) {
      return false;
    }
    if (!this.liveOrigin) {
      if (incomingOrigin === 'https://up365.pro' || incomingOrigin.includes('up365.pro')) {
        this.liveOrigin = incomingOrigin;
      } else {
        return false;
      }
    }
    if (incomingOrigin !== this.liveOrigin) {
      return false;
    }
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.source !== 'HBB') {
      return false;
    }

    if (data.type === 'state') {
      const sig = this.buildStateDedupSig(data);
      if (sig && sig === this.liveLastStateDedupSig) {
        return true;
      }
      if (sig) {
        this.liveLastStateDedupSig = sig;
      }
    }

    this.liveSource = event.source;
    this.liveViaPostMessage = true;
    this.liveLastMessageAt = Date.now();
    this.liveMessageCount += 1;

    if (data.type === 'state') {
      this.applyExternalState(data);
    } else if (data.type === 'bet') {
      this.applyExternalBet(data);
    } else if (data.type === 'autosetup-report') {
      this.liveAutoSetupReport = this.parseAutoSetupReport(data);
    } else if (data.type === 'pong') {
      const now = Date.now();
      this.liveLastPongAt = now;
      if (typeof data.pingTs === 'number' && Number.isFinite(data.pingTs)) {
        this.liveLastPingLatencyMs = Math.max(0, Math.round(now - data.pingTs));
      }
    }

    // Auto-handshake: once origin is locked and first valid message arrives, push current settings once.
    if (!this.liveSettingsAutoPushed) {
      this.sendLiveSettings();
    }

    this.emit();
    return true;
  }

  private handleIncomingMessage(event: MessageEvent): void {
    this.handleBridgeMessage(event);
  }

  private applyExternalState(data: Record<string, unknown>): void {
    const prevTotals = {...this.liveTotals};
    const prevPendingSum: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    for (const p of this.livePendingBets) {
      prevPendingSum[p.side] = Number((prevPendingSum[p.side] + p.amount).toFixed(2));
    }

    const incomingTotals: SideStakes = {
      Dragon: sanitizeNonNeg(
        data.dragonTotal,
        Math.max(0, prevTotals.Dragon - prevPendingSum.Dragon)
      ),
      Tiger: sanitizeNonNeg(
        data.tigerTotal,
        Math.max(0, prevTotals.Tiger - prevPendingSum.Tiger)
      ),
      Tie: sanitizeNonNeg(
        data.tieTotal,
        Math.max(0, prevTotals.Tie - prevPendingSum.Tie)
      ),
    };

    const prevTimer = this.timeRemaining;
    const prevBalance = this.botBalance;
    const timer = sanitizeNonNeg(data.timer, this.timeRemaining);
    const balance = sanitizeNonNeg(data.balance, this.botBalance);
    this.timeRemaining = timer;
    this.botBalance = balance;

    if (
      this.liveHasSeenState &&
      (timer !== prevTimer ||
        balance !== prevBalance ||
        incomingTotals.Dragon !== prevTotals.Dragon ||
        incomingTotals.Tiger !== prevTotals.Tiger)
    ) {
      this.liveLastCoreChangeAt = Date.now();
    }

    if (typeof data.running === 'boolean') {
      this.liveRunning = data.running;
      if (this.mode === 'LIVE') {
        const nextDryRun = typeof data.dryRun === 'boolean' ? data.dryRun : this.liveDryRun;
        const lowBalLocks = this.lowBalanceHalted && !nextDryRun;
        this.botEnabled =
          data.running &&
          !this.killEngaged &&
          !this.dailyLossLimitHit &&
          !lowBalLocks;
      }
    }
    if (typeof data.dryRun === 'boolean') {
      this.liveDryRun = data.dryRun;
    }
    if (typeof data.statusText === 'string') {
      this.liveStatusText = sanitizeText(data.statusText, 96, 'Connected');
    }

    if (data.autoSetupReport && typeof data.autoSetupReport === 'object') {
      this.liveAutoSetupReport = this.parseAutoSetupReport(
        data.autoSetupReport as Record<string, unknown>
      );
      if (this.liveAutoSetupReport.totalsSource) {
        this.liveTotalsSource = this.liveAutoSetupReport.totalsSource;
      }
      if (typeof this.liveAutoSetupReport.oddsOnlyDetected === 'boolean') {
        this.liveOddsOnlyDetected = this.liveAutoSetupReport.oddsOnlyDetected;
      }
    }
    if (
      data.totalsSource === 'dom' ||
      data.totalsSource === 'exposure_api' ||
      data.totalsSource === 'emitter' ||
      data.totalsSource === 'none'
    ) {
      this.liveTotalsSource = data.totalsSource;
    }
    if (typeof data.oddsOnlyDetected === 'boolean') {
      this.liveOddsOnlyDetected = data.oddsOnlyDetected;
    } else if (
      this.liveTotalsSource === 'emitter' ||
      this.liveTotalsSource === 'exposure_api'
    ) {
      this.liveOddsOnlyDetected = false;
    }
    // Enforce Dry-Run if page explicitly reports odds-only or no pool totals
    if (
      (this.liveOddsOnlyDetected || this.liveAutoSetupReport?.totalsSource === 'none') &&
      this.liveTotalsSource === 'none'
    ) {
      this.liveDryRun = true;
    }

    const hasRoundId = data.roundId !== undefined && data.roundId !== null;
    const rid = hasRoundId
      ? sanitizeText(String(data.roundId), 32, this.liveExternalRoundId)
      : this.liveExternalRoundId;
    const isRollover =
      hasRoundId && this.liveHasSeenState && rid !== this.liveExternalRoundId;

    if (isRollover) {
      this.settleRolledOverLiveRound(prevTotals);
      this.archiveSideBetRound(prevTotals);
      const hasReadError = (this.liveAutoSetupReport?.readError?.length ?? 0) > 0;
      const isSimDryRun = this.liveTotalsSource === 'none' && rid.startsWith('SIM-');
      if (this.liveDryRun && (!hasReadError || isSimDryRun)) {
        this.liveDryRunRoundsCompleted += 1;
      }

      this.botBetThisRound = 0;
      this.botBetsCountThisRound = 0;
      this.liveRoundBotBetTotal = 0;
      this.liveBotStakes = {Dragon: 0, Tiger: 0, Tie: 0};
      this.liveSeenBetKeys.clear();
      this.livePendingBets = [];
      this.liveRecentIncrease = {Dragon: 0, Tiger: 0, Tie: 0};
      this.liveExternalRoundId = rid;
      this.liveDragonCard = null;
      this.liveTigerCard = null;
      this.lastLiveCards = {dragon: null, tiger: null};
      this.liveSideBetTotals = createEmptySideBetTotals();
      this.liveSideBetAvailability = createDefaultMarketAvailability();
      this.liveSideBetPayouts = {};
      this.liveSideBetTimestamp = null;
    }

    const stillPending: LivePendingBet[] = [];
    const pendingAdd: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    for (const p of this.livePendingBets) {
      if (
        p.roundId === rid &&
        incomingTotals[p.side] < p.baseTotal + p.amount - 1e-6
      ) {
        stillPending.push(p);
        pendingAdd[p.side] = Number((pendingAdd[p.side] + p.amount).toFixed(2));
      }
    }
    this.livePendingBets = stillPending;
    this.liveTotals = {
      Dragon: Number((incomingTotals.Dragon + pendingAdd.Dragon).toFixed(2)),
      Tiger: Number((incomingTotals.Tiger + pendingAdd.Tiger).toFixed(2)),
      Tie: Number((incomingTotals.Tie + pendingAdd.Tie).toFixed(2)),
    };

    const expNow = this.computeExposure(this.liveTotals);
    if (isRollover) {
      this.liveRoundMaxTimer = Math.max(1, timer);
      this.peakExposureThisRound = expNow;
    } else if (hasRoundId && !this.liveHasSeenState) {
      this.liveExternalRoundId = rid;
      this.liveRoundMaxTimer = Math.max(1, timer);
      this.peakExposureThisRound = expNow;
      this.liveRecentIncrease = {Dragon: 0, Tiger: 0, Tie: 0};
    } else {
      this.liveRoundMaxTimer = Math.max(this.liveRoundMaxTimer, timer, 1);
      this.peakExposureThisRound = Math.max(this.peakExposureThisRound, expNow);
      if (this.liveHasSeenState) {
        this.recordLiveIncrease(prevTotals);
      }
    }
    if (hasRoundId && this.mode === 'LIVE') {
      this.roundId = rid;
    }

    if ('dragonCard' in data) {
      this.liveDragonCard = parseLiveCard(data.dragonCard);
      if (this.liveDragonCard) {
        this.lastLiveCards.dragon = this.liveDragonCard;
      }
    }
    if ('tigerCard' in data) {
      this.liveTigerCard = parseLiveCard(data.tigerCard);
      if (this.liveTigerCard) {
        this.lastLiveCards.tiger = this.liveTigerCard;
      }
    }

    if ('sideBetTotals' in data || 'marketAvailability' in data) {
      const parsedSideTotals = parseIncomingSideBetTotals(data.sideBetTotals);
      const {availability, payouts} = parseIncomingSideBetAvailability(
        data.marketAvailability,
        data.sideBetPayouts,
        parsedSideTotals
      );
      this.liveSideBetTotals = parsedSideTotals;
      this.liveSideBetAvailability = availability;
      this.liveSideBetPayouts = payouts;
      this.liveSideBetTimestamp =
        typeof data.timestamp === 'number' && Number.isFinite(data.timestamp)
          ? data.timestamp
          : Date.now();
    }

    this.liveHasSeenState = true;
    this.liveLastExposure = expNow;

    if (data.settings && typeof data.settings === 'object') {
      const ext = data.settings as Record<string, unknown>;
      this.applyWhitelistedSettings(ext);
    }

    if (this.botBalance <= this.settings.safety.minBalance) {
      this.lowBalanceHalted = true;
    } else {
      this.lowBalanceHalted = false;
    }
  }

  private archiveSideBetRound(prevTotals: SideStakes): void {
    const rid = this.liveExternalRoundId;
    if (this.sideBetHistory.some((r) => r.roundId === rid)) {
      return;
    }
    const mainTotal = Number(
      (prevTotals.Dragon + prevTotals.Tiger + prevTotals.Tie).toFixed(2)
    );
    const ts = this.liveSideBetTimestamp ?? this.liveLastMessageAt ?? Date.now();
    const record = buildSideBetRoundRecord(
      rid,
      mainTotal,
      this.liveSideBetTotals,
      this.liveSideBetAvailability,
      ts
    );
    this.sideBetHistory.push(record);
    if (this.sideBetHistory.length > 36) {
      this.sideBetHistory.shift();
    }
  }

  private recordLiveIncrease(prevTotals: SideStakes): void {
    for (const side of ['Dragon', 'Tiger', 'Tie'] as const) {
      if (this.liveTotals[side] > prevTotals[side]) {
        this.liveRecentIncrease[side] += this.liveTotals[side] - prevTotals[side];
      }
    }
  }

  private settleRolledOverLiveRound(prevTotals: SideStakes): void {
    const dCard = this.liveDragonCard ?? this.lastLiveCards.dragon;
    const tCard = this.liveTigerCard ?? this.lastLiveCards.tiger;

    if (dCard && tCard) {
      const prevBot = this.liveBotStakes;
      const prevPlayers: SideStakes = {
        Dragon: Math.max(0, prevTotals.Dragon - prevBot.Dragon),
        Tiger: Math.max(0, prevTotals.Tiger - prevBot.Tiger),
        Tie: Math.max(0, prevTotals.Tie - prevBot.Tie),
      };

      const outcome = resolveRoundOutcome(
        dCard,
        tCard,
        prevPlayers,
        prevBot,
        this.settings.payouts,
        this.settings.safety.dtTieRefund
      );

      this.dailyTablePnL = Number((this.dailyTablePnL + outcome.tablePnL).toFixed(2));
      this.dailyHouseAccountPnL = Number(
        (this.dailyHouseAccountPnL + outcome.houseAccountPnL).toFixed(2)
      );
      this.dailyPlayersOnlyPnL = Number(
        (this.dailyPlayersOnlyPnL + outcome.playersOnlyPnL).toFixed(2)
      );

      const liveSideStakes = createEmptySideBetStakes();
      liveSideStakes.DragonBig = this.liveSideBetTotals.dragon.big ?? 0;
      liveSideStakes.DragonSmall = this.liveSideBetTotals.dragon.small ?? 0;
      liveSideStakes.TigerBig = this.liveSideBetTotals.tiger.big ?? 0;
      liveSideStakes.TigerSmall = this.liveSideBetTotals.tiger.small ?? 0;
      liveSideStakes.DragonOdd = this.liveSideBetTotals.dragon.odd ?? 0;
      liveSideStakes.DragonEven = this.liveSideBetTotals.dragon.even ?? 0;
      liveSideStakes.TigerOdd = this.liveSideBetTotals.tiger.odd ?? 0;
      liveSideStakes.TigerEven = this.liveSideBetTotals.tiger.even ?? 0;
      liveSideStakes.DragonRed = this.liveSideBetTotals.dragon.red ?? 0;
      liveSideStakes.DragonBlack = this.liveSideBetTotals.dragon.black ?? 0;
      liveSideStakes.TigerRed = this.liveSideBetTotals.tiger.red ?? 0;
      liveSideStakes.TigerBlack = this.liveSideBetTotals.tiger.black ?? 0;
      liveSideStakes.SuitedTie = this.liveSideBetTotals.suitedTie ?? 0;

      const sideSettlement = settleSideBets(
        liveSideStakes,
        dCard,
        tCard,
        this.sideBetSettings
      );
      if (sideSettlement.totalStake > 0) {
        this.lastSideBetResult = {
          roundId: this.liveExternalRoundId,
          lines: sideSettlement.lines.map((line) => ({
            ...line,
            label: SIDE_BET_LABELS[line.key],
          })),
          totalStake: sideSettlement.totalStake,
          totalReturned: sideSettlement.totalReturned,
          housePnL: sideSettlement.housePnL,
        };
        this.dailySideBetPnL = Number(
          (this.dailySideBetPnL + sideSettlement.housePnL).toFixed(2)
        );
        this.dailySideBetTurnover = Number(
          (this.dailySideBetTurnover + sideSettlement.totalStake).toFixed(2)
        );
        this.sideBetRoundsSettled += 1;
      }

      const exposureWithoutBot = this.computeExposure(prevPlayers);
      const exposureWithBot = this.computeExposure(prevTotals);
      this.cumulativeExposureWithoutBot = Number(
        (this.cumulativeExposureWithoutBot + exposureWithoutBot).toFixed(2)
      );
      this.cumulativeExposureWithBot = Number(
        (this.cumulativeExposureWithBot + exposureWithBot).toFixed(2)
      );

      const dailyLossUsed = Math.max(
        0,
        -(this.dailyPlayersOnlyPnL + this.dailySideBetPnL)
      );
      if (
        this.settings.safety.maxDailyLoss > 0 &&
        dailyLossUsed >= this.settings.safety.maxDailyLoss
      ) {
        this.dailyLossLimitHit = true;
        this.botEnabled = false;
        this.sendLiveCommand('stop');
      }

      this.lastLiveResult = {
        roundId: this.liveExternalRoundId,
        dragonCard: dCard,
        tigerCard: tCard,
        winner: outcome.winner,
        totalTableStake: outcome.totalTableStake,
        winnerTableStake: outcome.winnerTableStake,
        payoutMultiplier: outcome.payoutMultiplier,
        tablePnL: outcome.tablePnL,
        houseAccountPnL: outcome.houseAccountPnL,
        playersOnlyPnL: outcome.playersOnlyPnL,
        exposureWithoutBot,
        exposureWithBot,
        rngNonce: 'LIVE',
      };

      this.exposureHistory.push({
        roundId: this.liveExternalRoundId,
        winner: outcome.winner,
        peakExposure: Math.max(this.peakExposureThisRound, exposureWithoutBot),
        finalExposure: exposureWithBot,
        botBetTotal: this.liveRoundBotBetTotal,
        tablePnL: outcome.tablePnL,
        houseAccountPnL: outcome.houseAccountPnL,
        playersOnlyPnL: outcome.playersOnlyPnL,
      });
    } else {
      this.lastLiveResult = null;
      this.exposureHistory.push({
        roundId: this.liveExternalRoundId,
        winner: 'Unknown',
        peakExposure: this.peakExposureThisRound,
        finalExposure: this.liveLastExposure,
        botBetTotal: this.liveRoundBotBetTotal,
        tablePnL: 0,
        houseAccountPnL: 0,
        playersOnlyPnL: 0,
      });
    }

    if (this.exposureHistory.length > 36) {
      this.exposureHistory.shift();
    }
  }

  private applyExternalBet(data: Record<string, unknown>): void {
    const sideRaw = data.side;
    if (sideRaw !== 'Dragon' && sideRaw !== 'Tiger' && sideRaw !== 'Tie') {
      return;
    }
    const amount = sanitizeNonNeg(data.amount, 0);
    if (amount <= 0) return;

    const roundId =
      data.roundId !== undefined && data.roundId !== null
        ? sanitizeText(String(data.roundId), 32, this.liveExternalRoundId)
        : this.liveExternalRoundId;

    const rawTime =
      typeof data.time === 'string' ? sanitizeText(data.time, 24, '') : '';
    const betKey = `${roundId}::${sideRaw}::${amount}::${rawTime}`;
    if (this.liveSeenBetKeys.has(betKey)) {
      return;
    }
    this.liveSeenBetKeys.add(betKey);

    const time = rawTime || formatTimeHMS(new Date());
    const reason = sanitizeText(data.reason, 64, 'Live bridge');
    const verification = sanitizeText(
      data.verification,
      96,
      this.liveDryRun ? 'dry-run' : 'live'
    );

    let before = 0;
    let after = 0;
    if (this.liveRecentIncrease[sideRaw] >= amount) {
      this.liveRecentIncrease[sideRaw] = Number(
        (this.liveRecentIncrease[sideRaw] - amount).toFixed(2)
      );
      after = this.computeExposure(this.liveTotals);
      before = this.computeExposure({
        ...this.liveTotals,
        [sideRaw]: Math.max(0, this.liveTotals[sideRaw] - amount),
      });
    } else {
      before = this.computeExposure(this.liveTotals);
      const baseTotal = this.liveTotals[sideRaw];
      this.liveTotals = {
        ...this.liveTotals,
        [sideRaw]: Number((baseTotal + amount).toFixed(2)),
      };
      this.livePendingBets.push({
        roundId,
        side: sideRaw,
        amount,
        baseTotal,
      });
      after = this.computeExposure(this.liveTotals);
      this.liveLastExposure = after;
      this.peakExposureThisRound = Math.max(this.peakExposureThisRound, before);
    }

    if (roundId === this.liveExternalRoundId || !this.liveHasSeenState) {
      this.liveBotStakes[sideRaw] = Number(
        (this.liveBotStakes[sideRaw] + amount).toFixed(2)
      );
    }

    this.botBetThisRound = Number((this.botBetThisRound + amount).toFixed(2));
    this.botBetsCountThisRound += 1;
    this.liveRoundBotBetTotal = Number((this.liveRoundBotBetTotal + amount).toFixed(2));

    this.auditCounter += 1;
    this.auditLog.unshift({
      id: `LIVE-${this.auditCounter}`,
      timestamp: time,
      roundId,
      side: sideRaw,
      amount,
      exposureBefore: before,
      exposureAfter: after,
      reason,
      verification,
    });
    if (this.auditLog.length > 150) {
      this.auditLog.length = 150;
    }

    if (!this.liveDryRun && verification === 'live-unverified') {
      this.botEnabled = false;
      this.liveRunning = false;
      this.liveBalanceVerificationError =
        'LIVE शर्त के बाद balance कम नहीं हुआ — सुरक्षा के लिए bot रोक दिया गया है। साइट पर तुरंत जांचें!';
      this.sendLiveCommand('stop');
    }
  }

  private applyWhitelistedSettings(ext: Record<string, unknown>): void {
    const safetyUpdate: Partial<SimulationSettings['safety']> = {};
    if (ext.strategy === 'lowest' || ext.strategy === 'exposure') {
      safetyUpdate.strategy = ext.strategy;
    }
    if (typeof ext.threshold === 'number' && Number.isFinite(ext.threshold)) {
      safetyUpdate.threshold = Math.max(0, ext.threshold);
    }
    if (typeof ext.fixedBet === 'number' && Number.isFinite(ext.fixedBet)) {
      safetyUpdate.fixedBet = Math.max(0, ext.fixedBet);
    }
    if (typeof ext.betStep === 'number' && Number.isFinite(ext.betStep)) {
      safetyUpdate.betStep = Math.max(1, ext.betStep);
    }
    if (typeof ext.maxBetPerRound === 'number' && Number.isFinite(ext.maxBetPerRound)) {
      safetyUpdate.maxBetPerRound = Math.max(0, ext.maxBetPerRound);
    }
    if (typeof ext.maxBetsPerRound === 'number' && Number.isFinite(ext.maxBetsPerRound)) {
      safetyUpdate.maxBetsPerRound = Math.max(1, Math.round(ext.maxBetsPerRound));
    }
    if (typeof ext.maxDailyLoss === 'number' && Number.isFinite(ext.maxDailyLoss)) {
      safetyUpdate.maxDailyLoss = Math.max(1, ext.maxDailyLoss);
    }
    if (typeof ext.lastNSeconds === 'number' && Number.isFinite(ext.lastNSeconds)) {
      safetyUpdate.lastNSeconds = Math.min(
        60,
        Math.max(1, Math.round(ext.lastNSeconds))
      );
    }
    if (typeof ext.minBalance === 'number' && Number.isFinite(ext.minBalance)) {
      safetyUpdate.minBalance = Math.max(0, ext.minBalance);
    }
    if (typeof ext.dtTieRefund === 'number' && Number.isFinite(ext.dtTieRefund)) {
      safetyUpdate.dtTieRefund = Math.min(1, Math.max(0, ext.dtTieRefund));
    }
    this.settings.safety = {...this.settings.safety, ...safetyUpdate};
  }

  sendLiveCommand(type: 'start' | 'stop' | 'kill'): boolean {
    if (!this.liveOrigin || !this.isOpenWindow(this.liveSource)) {
      if (this.liveSource && !this.isOpenWindow(this.liveSource)) {
        this.liveSource = null;
      }
      return false;
    }
    this.liveSource.postMessage(
      {source: 'HBB-DASH', type},
      this.liveOrigin
    );
    return true;
  }

  setLiveDryRun(dryRun: boolean): boolean {
    const blockedRealMode =
      !dryRun &&
      (this.liveOddsOnlyDetected || this.liveAutoSetupReport?.totalsSource === 'none') &&
      this.liveTotalsSource === 'none';
    const nextDryRun = blockedRealMode ? true : Boolean(dryRun);
    this.liveDryRun = nextDryRun;
    if (this.liveOrigin && this.isOpenWindow(this.liveSource)) {
      try {
        this.liveSource.postMessage(
          {source: 'HBB-DASH', type: 'dryRun', dryRun: nextDryRun},
          this.liveOrigin
        );
      } catch {
        // Ignore cross-origin window errors
      }
    }
    this.emit();
    return !blockedRealMode;
  }

  ingestExposureApiSnapshot(payload: Record<string, unknown>): boolean {
    if (!payload || !payload.ok || !payload.hasTotals) {
      return false;
    }
    const now = Date.now();
    this.liveLastMessageAt = now;
    const sig = JSON.stringify([
      payload.updatedAt ?? null,
      payload.roundId ?? null,
      payload.timer ?? null,
      payload.dragonTotal ?? null,
      payload.tigerTotal ?? null,
      payload.tieTotal ?? null,
      payload.dragonCard ?? null,
      payload.tigerCard ?? null,
    ]);
    if (sig === this.liveLastApiSig) {
      return false;
    }
    this.liveLastApiSig = sig;
    this.liveMessageCount += 1;
    const statePayload: Record<string, unknown> = {
      type: 'state',
      timestamp: typeof payload.updatedAt === 'number' ? payload.updatedAt : now,
      dragonTotal: payload.dragonTotal,
      tigerTotal: payload.tigerTotal,
      tieTotal: payload.tieTotal ?? 0,
      roundId: payload.roundId ?? undefined,
      timer: payload.timer ?? undefined,
      totalsSource: 'exposure_api',
      oddsOnlyDetected: false,
      statusText: 'Exposure Relay API active',
    };
    if (typeof payload.balance === 'number' && Number.isFinite(payload.balance)) {
      statePayload.balance = payload.balance;
    }
    if ('dragonCard' in payload) {
      statePayload.dragonCard = payload.dragonCard;
    }
    if ('tigerCard' in payload) {
      statePayload.tigerCard = payload.tigerCard;
    }
    this.applyExternalState(statePayload);
    this.emit();
    return true;
  }

  /**
   * Feeds verified global_aggregate live totals into the existing Exposure/Lowest strategy engine.
   * Strict isolation: ignored in SIMULATION mode, ignored when stale/unavailable/personal.
   * Never disables Dry-Run or enables the bot automatically.
   */
  ingestGlobalLiveState(globalState: {
    scope?: string;
    hasGlobalTotals?: boolean;
    stale?: boolean;
    roundId?: string | null;
    countdown?: number | null;
    dragonTotal?: number | null;
    tigerTotal?: number | null;
    tieTotal?: number | null;
    lastUpdateMs?: number | null;
  }): boolean {
    if (this.mode !== 'LIVE') {
      return false;
    }
    if (
      !globalState ||
      globalState.scope !== 'global_aggregate' ||
      !globalState.hasGlobalTotals ||
      globalState.stale ||
      typeof globalState.dragonTotal !== 'number' ||
      typeof globalState.tigerTotal !== 'number' ||
      !Number.isFinite(globalState.dragonTotal) ||
      !Number.isFinite(globalState.tigerTotal)
    ) {
      return false;
    }
    return this.ingestExposureApiSnapshot({
      ok: true,
      hasTotals: true,
      roundId: globalState.roundId ?? undefined,
      timer: typeof globalState.countdown === 'number' ? globalState.countdown : undefined,
      dragonTotal: globalState.dragonTotal,
      tigerTotal: globalState.tigerTotal,
      tieTotal: typeof globalState.tieTotal === 'number' ? globalState.tieTotal : 0,
      updatedAt: typeof globalState.lastUpdateMs === 'number' ? globalState.lastUpdateMs : Date.now(),
    });
  }

  pingLiveBridge(): {sent: boolean; ts: number} {
    const ts = Date.now();
    if (!this.liveOrigin || !this.isOpenWindow(this.liveSource)) {
      if (this.liveSource && !this.isOpenWindow(this.liveSource)) {
        this.liveSource = null;
      }
      return {sent: false, ts};
    }
    try {
      this.liveSource.postMessage(
        {source: 'HBB-DASH', type: 'ping', ts},
        this.liveOrigin
      );
      return {sent: true, ts};
    } catch {
      return {sent: false, ts};
    }
  }

  sendLiveSettings(): boolean {
    if (!this.liveOrigin || !this.isOpenWindow(this.liveSource)) {
      if (this.liveSource && !this.isOpenWindow(this.liveSource)) {
        this.liveSource = null;
      }
      return false;
    }
    // Strict whitelist of outbound keys
    const s = this.settings.safety;
    const p = this.settings.payouts;
    const payload = {
      strategy: s.strategy,
      threshold: s.threshold,
      fixedBet: s.fixedBet,
      betStep: s.betStep,
      maxBetPerRound: s.maxBetPerRound,
      maxBetsPerRound: s.maxBetsPerRound,
      maxDailyLoss: s.maxDailyLoss,
      lastNSeconds: s.lastNSeconds,
      minBalance: s.minBalance,
      dtTieRefund: s.dtTieRefund,
      tieBetOnEqual: s.tieBetOnEqual,
      tieBetAmount: s.tieBetAmount,
      maxTieBet: s.maxTieBet,
      payoutDragon: p.Dragon,
      payoutTiger: p.Tiger,
      payoutTie: p.Tie,
    };
    this.liveSource.postMessage(
      {source: 'HBB-DASH', type: 'settings', payload},
      this.liveOrigin
    );
    this.liveSettingsAutoPushed = true;
    return true;
  }

  importManualData(rawText: string): {ok: boolean; message: string} {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return {ok: false, message: 'Paste state JSON or audit CSV first.'};
    }

    // Try JSON state import
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          let imported = 0;
          for (const item of parsed) {
            if (item && typeof item === 'object') {
              this.applyExternalBet(item as Record<string, unknown>);
              imported++;
            }
          }
          this.emit();
          return {ok: true, message: `Imported ${imported} JSON bet row(s).`};
        }
        if (parsed && typeof parsed === 'object') {
          const obj = parsed as Record<string, unknown>;
          if (obj.type === 'state' || !('type' in obj)) {
            const sig = this.buildStateDedupSig(obj);
            if (sig && sig === this.liveLastStateDedupSig) {
              return {ok: true, message: 'Duplicate state snapshot ignored (no double-count).'};
            }
            if (sig) {
              this.liveLastStateDedupSig = sig;
            }
          }
          this.liveLastMessageAt = Date.now();
          this.liveMessageCount += 1;
          if (obj.type === 'bet') {
            this.applyExternalBet(obj);
          } else if (obj.type === 'autosetup-report') {
            this.liveAutoSetupReport = this.parseAutoSetupReport(obj);
          } else {
            this.applyExternalState(obj);
          }
          this.emit();
          return {
            ok: true,
            message:
              obj.type === 'autosetup-report'
                ? 'Imported auto-setup report JSON.'
                : 'Imported live state JSON snapshot.',
          };
        }
      } catch {
        return {ok: false, message: 'Invalid JSON syntax.'};
      }
    }

    // Try RFC-4180 CSV audit-log import
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let importedCount = 0;

    for (const line of lines) {
      const cols = parseCsvRow(line);
      if (cols.length < 4) continue;
      // Skip header row
      if (
        cols[0].toLowerCase() === 'time' ||
        cols[2].toLowerCase() === 'side'
      ) {
        continue;
      }

      const time = sanitizeText(cols[0], 24, formatTimeHMS(new Date()));
      const roundId = sanitizeText(cols[1], 32, 'CSV');
      const sideRaw = cols[2];
      const side: Side | null =
        sideRaw === 'Dragon' || sideRaw === 'Tiger' || sideRaw === 'Tie'
          ? sideRaw
          : null;
      const amount = Number(cols[3]);
      if (!side || !Number.isFinite(amount) || amount <= 0) continue;

      let exposureBefore = 0;
      let exposureAfter = 0;
      let reason = 'Imported CSV';
      let verification = 'csv';

      const parsedTotals = cols.length >= 6 ? parseTotalsBefore(cols[5]) : null;
      const hasNumericExp =
        cols.length >= 6 &&
        !parsedTotals &&
        cols[4] !== '' &&
        cols[5] !== '' &&
        Number.isFinite(Number(cols[4])) &&
        Number.isFinite(Number(cols[5]));

      if (parsedTotals) {
        // Userscript v3.3.0 format: time,roundId,side,amount,reason,totalsBefore,verification
        exposureBefore = this.computeExposure(parsedTotals);
        const afterTotals: SideStakes = {
          ...parsedTotals,
          [side]: parsedTotals[side] + amount,
        };
        exposureAfter = this.computeExposure(afterTotals);
        reason = sanitizeText(cols[4], 64, 'Imported CSV');
        verification = sanitizeText(cols[6], 96, 'csv');
      } else if (hasNumericExp) {
        // Extended numeric format: time,roundId,side,amount,expBefore,expAfter[,reason,verification]
        exposureBefore = Math.max(0, Number(cols[4]));
        exposureAfter = Math.max(0, Number(cols[5]));
        reason = cols[6] ? sanitizeText(cols[6], 64, 'Imported CSV') : 'Imported CSV';
        verification = cols[7] ? sanitizeText(cols[7], 96, 'csv') : 'csv';
      } else {
        // Minimal format: time,roundId,side,amount[,verification]
        verification = cols[4] ? sanitizeText(cols[4], 96, 'csv') : 'csv';
      }

      this.auditCounter += 1;
      this.auditLog.unshift({
        id: `CSV-${this.auditCounter}`,
        timestamp: time,
        roundId,
        side,
        amount,
        exposureBefore,
        exposureAfter,
        reason,
        verification,
      });
      importedCount++;
    }

    if (importedCount === 0) {
      return {
        ok: false,
        message:
          'No valid CSV rows found (supports userscript CSV time,roundId,side,amount,reason,totalsBefore,verification).',
      };
    }
    if (this.auditLog.length > 150) {
      this.auditLog.length = 150;
    }
    this.emit();
    return {ok: true, message: `Imported ${importedCount} CSV audit row(s).`};
  }

  // ---- Public Controls ----

  killBot(): void {
    this.killEngaged = true;
    this.botEnabled = false;
    if (this.mode === 'LIVE') {
      this.sendLiveCommand('kill');
    }
    this.emit();
  }

  armLiveStarterCap(): number {
    if (this.liveStarterCapActive) {
      return this.liveStarterCapAmount;
    }
    const maxBet = Math.max(0, this.settings.safety.maxBetPerRound);
    const step = Math.max(1, this.settings.safety.betStep);
    const tenPct = Number((maxBet * 0.1).toFixed(2));
    const starterCap = maxBet > 0 ? Math.min(tenPct, step) : 0;
    this.liveStarterCapActive = true;
    this.liveStarterCapAmount = starterCap;
    this.settings.safety = {...this.settings.safety, maxBetPerRound: starterCap};
    if (this.mode === 'LIVE') {
      this.sendLiveSettings();
    }
    this.emit();
    return starterCap;
  }

  setBotEnabled(enabled: boolean): void {
    const lowBalLocks = this.lowBalanceHalted && !(this.mode === 'LIVE' && this.liveDryRun);
    if (enabled && (this.dailyLossLimitHit || lowBalLocks)) {
      return;
    }
    if (enabled) {
      this.killEngaged = false;
      this.liveBalanceVerificationError = '';
    }
    this.botEnabled = enabled;

    if (this.mode === 'LIVE') {
      this.sendLiveCommand(enabled ? 'start' : 'stop');
    } else if (enabled) {
      this.evaluateBot();
    }
    this.emit();
  }

  toggleBot(): void {
    this.setBotEnabled(!this.botEnabled);
  }

  setSimulatePlayers(enabled: boolean): void {
    if (this.mode === 'LIVE') return;
    this.simulatePlayers = enabled;
    this.emit();
  }

  toggleSimulatePlayers(): void {
    this.setSimulatePlayers(!this.simulatePlayers);
  }

  placeManualPlayerBet(side: Side, amount: number): void {
    if (this.mode !== 'SIMULATION' || this.phase !== 'BETTING') return;
    const cleanAmount = Math.max(1, Math.round(amount));
    this.playerStakes[side] += cleanAmount;
    this.peakExposureThisRound = Math.max(
      this.peakExposureThisRound,
      this.computeExposure(this.getTotalStakes())
    );
    this.lastPlayerBetFeed = `Manual bet: +$${cleanAmount} ${side}`;
    this.evaluateBot();
    this.emit();
  }

  canPlaceLiveSideBet(key: string): boolean {
    if (this.mode !== 'LIVE') return false;
    return canPlaceLiveSideBet(key);
  }

  placeManualSideBet(key: SideBetKey, amount: number): void {
    if (this.mode !== 'SIMULATION' || this.phase !== 'BETTING') return;
    if (!SIDE_BET_KEYS.includes(key)) return;
    const cleanAmount = Math.max(1, Math.round(amount));
    this.sideBetStakes[key] += cleanAmount;
    this.lastPlayerBetFeed = `Manual side bet: +$${cleanAmount} ${SIDE_BET_LABELS[key]}`;
    this.emit();
  }

  updateSideBetPayouts(partial: Partial<SideBetSettings['payouts']>): void {
    this.sideBetSettings = {
      ...this.sideBetSettings,
      payouts: sanitizeSideBetPayouts(this.sideBetSettings.payouts, partial),
    };
    this.emit();
  }

  updateSideBetSevenRefund(value: number): void {
    if (!Number.isFinite(value)) return;
    this.sideBetSettings = {
      ...this.sideBetSettings,
      sevenRefund: Math.min(1, Math.max(0, Number(value))),
    };
    this.emit();
  }

  forceNextPhase(): void {
    if (this.mode !== 'SIMULATION') return;
    if (this.phase === 'BETTING') {
      if (this.timeRemaining > this.settings.safety.lastNSeconds) {
        this.timeRemaining = Math.min(
          this.timeRemaining,
          this.settings.safety.lastNSeconds
        );
        this.evaluateBot();
      }
      this.timeRemaining = 0;
      this.settleRound();
    } else {
      this.startNextRound();
    }
    this.emit();
  }

  jumpToBotWindow(): void {
    if (this.mode !== 'SIMULATION' || this.phase !== 'BETTING') return;
    const targetTime = Math.max(1, this.settings.safety.lastNSeconds);
    if (this.timeRemaining > targetTime) {
      this.timeRemaining = targetTime;
      this.lastWholeSecond = Math.ceil(targetTime);
      this.evaluateBot();
      this.emit();
    }
  }

  updatePayouts(partial: Partial<SimulationSettings['payouts']>): void {
    const next = {...this.settings.payouts};
    if (partial.Dragon !== undefined && Number.isFinite(partial.Dragon)) {
      next.Dragon = Math.max(1.01, Number(partial.Dragon));
    }
    if (partial.Tiger !== undefined && Number.isFinite(partial.Tiger)) {
      next.Tiger = Math.max(1.01, Number(partial.Tiger));
    }
    if (partial.Tie !== undefined && Number.isFinite(partial.Tie)) {
      next.Tie = Math.max(1.01, Number(partial.Tie));
    }
    this.settings.payouts = next;
    if (this.mode === 'LIVE') this.sendLiveSettings();
    this.emit();
  }

  updateSafety(partial: Partial<SimulationSettings['safety']>): void {
    const next = {...this.settings.safety};
    if (partial.strategy === 'lowest' || partial.strategy === 'exposure') {
      next.strategy = partial.strategy;
    }
    if (partial.threshold !== undefined && Number.isFinite(partial.threshold)) {
      next.threshold = Math.max(0, Number(partial.threshold));
    }
    if (partial.fixedBet !== undefined && Number.isFinite(partial.fixedBet)) {
      next.fixedBet = Math.max(0, Number(partial.fixedBet));
    }
    if (partial.betStep !== undefined && Number.isFinite(partial.betStep)) {
      next.betStep = Math.max(0.01, Number(partial.betStep));
    }
    if (partial.maxBetPerRound !== undefined && Number.isFinite(partial.maxBetPerRound)) {
      next.maxBetPerRound = Math.max(0, Number(partial.maxBetPerRound));
      if (this.liveStarterCapActive && next.maxBetPerRound > this.liveStarterCapAmount) {
        this.liveStarterCapActive = false;
      }
    }
    if (partial.maxBetsPerRound !== undefined && Number.isFinite(partial.maxBetsPerRound)) {
      next.maxBetsPerRound = Math.max(1, Math.round(partial.maxBetsPerRound));
    }
    if (partial.maxDailyLoss !== undefined && Number.isFinite(partial.maxDailyLoss)) {
      next.maxDailyLoss = Math.max(1, Number(partial.maxDailyLoss));
      const dailyLossUsed = Math.max(
        0,
        -(this.dailyPlayersOnlyPnL + this.dailySideBetPnL)
      );
      if (dailyLossUsed < next.maxDailyLoss) {
        this.dailyLossLimitHit = false;
      }
    }
    if (partial.lastNSeconds !== undefined && Number.isFinite(partial.lastNSeconds)) {
      const maxLastN =
        this.mode === 'LIVE' ? 60 : this.settings.bettingDurationSeconds;
      next.lastNSeconds = Math.min(
        maxLastN,
        Math.max(1, Math.round(partial.lastNSeconds))
      );
    }
    if (partial.minBalance !== undefined && Number.isFinite(partial.minBalance)) {
      next.minBalance = Math.max(0, Number(partial.minBalance));
      if (this.botBalance > next.minBalance) {
        this.lowBalanceHalted = false;
      }
    }
    if (partial.dtTieRefund !== undefined && Number.isFinite(partial.dtTieRefund)) {
      next.dtTieRefund = Math.min(1, Math.max(0, Number(partial.dtTieRefund)));
    }
    if (partial.tieBetOnEqual !== undefined) {
      next.tieBetOnEqual = Boolean(partial.tieBetOnEqual);
    }
    if (partial.tieBetAmount !== undefined && Number.isFinite(partial.tieBetAmount)) {
      next.tieBetAmount = Math.max(0, Number(partial.tieBetAmount));
    }
    if (partial.maxTieBet !== undefined && Number.isFinite(partial.maxTieBet)) {
      next.maxTieBet = Math.max(0, Number(partial.maxTieBet));
    }

    this.settings.safety = next;
    if (this.mode === 'LIVE') {
      this.sendLiveSettings();
    } else {
      this.evaluateBot();
    }
    this.emit();
  }

  resetDailyRisk(): void {
    this.dailySideBetPnL = 0;
    this.dailySideBetTurnover = 0;
    this.dailyTablePnL = 0;
    this.dailyHouseAccountPnL = 0;
    this.dailyPlayersOnlyPnL = 0;
    this.cumulativeExposureWithoutBot = 0;
    this.cumulativeExposureWithBot = 0;
    this.dailyLossLimitHit = false;
    this.killEngaged = false;
    if (
      this.mode === 'SIMULATION' &&
      this.botBalance <= this.settings.safety.minBalance
    ) {
      this.botBalance = STARTING_BOT_BALANCE;
    }
    this.lowBalanceHalted =
      this.mode === 'LIVE' &&
      this.botBalance <= this.settings.safety.minBalance;
    if (this.mode === 'SIMULATION') {
      this.botEnabled = true;
      this.evaluateBot();
    } else {
      this.botEnabled = this.liveRunning;
    }
    this.emit();
  }

  resetSimulation(): void {
    this.simRoundCounter = 1;
    this.roundId = this.mode === 'SIMULATION' ? 1 : this.liveExternalRoundId;
    this.phase = 'BETTING';
    this.timeRemaining = this.settings.bettingDurationSeconds;
    this.lastWholeSecond = this.settings.bettingDurationSeconds;
    this.botBalance = STARTING_BOT_BALANCE;
    this.playerStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    this.botStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    this.botBetThisRound = 0;
    this.botBetsCountThisRound = 0;
    this.lastSideBetResult = null;
    this.dailySideBetPnL = 0;
    this.dailySideBetTurnover = 0;
    this.sideBetRoundsSettled = 0;
    this.liveHasSeenState = false;
    this.liveLastExposure = 0;
    this.liveRoundBotBetTotal = 0;
    this.liveRoundMaxTimer = 30;
    this.liveBotStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    this.liveSeenBetKeys.clear();
    this.livePendingBets = [];
    this.liveRecentIncrease = {Dragon: 0, Tiger: 0, Tie: 0};
    this.liveDragonCard = null;
    this.liveTigerCard = null;
    this.lastLiveCards = {dragon: null, tiger: null};
    this.lastLiveResult = null;
    this.liveSideBetTotals = createEmptySideBetTotals();
    this.liveSideBetAvailability = createDefaultMarketAvailability();
    this.liveSideBetPayouts = {};
    this.liveSideBetTimestamp = null;
    this.liveLastStateDedupSig = '';
    this.sideBetHistory = [];
    this.liveAutoSetupReport = null;
    this.liveSettingsAutoPushed = false;
    this.liveLastCoreChangeAt = null;
    this.liveDryRunRoundsCompleted = 0;
    this.liveStarterCapActive = false;
    this.liveStarterCapAmount = 0;
    this.liveBalanceVerificationError = '';
    this.liveLastPongAt = null;
    this.liveLastPingLatencyMs = null;
    this.peakExposureThisRound = 0;
    this.dailyTablePnL = 0;
    this.dailyHouseAccountPnL = 0;
    this.dailyPlayersOnlyPnL = 0;
    this.cumulativeExposureWithoutBot = 0;
    this.cumulativeExposureWithBot = 0;
    this.dailyLossLimitHit = false;
    this.lowBalanceHalted = false;
    this.killEngaged = false;
    this.botEnabled = true;
    this.lastResult = null;
    this.auditLog = [];
    this.exposureHistory = [];
    this.seedInitialOpeningBets();
    this.emit();
  }

  // ---- Snapshot ----

  private getSideBetSnapshot(): SideBetSnapshot {
    const stakes = {...this.sideBetStakes};
    const settings: SideBetSettings = {
      payouts: {...this.sideBetSettings.payouts},
      sevenRefund: this.sideBetSettings.sevenRefund,
    };
    return {
      available: this.mode === 'SIMULATION',
      settings,
      stakes,
      totalStake: Number(
        SIDE_BET_KEYS.reduce((sum, key) => sum + stakes[key], 0).toFixed(2)
      ),
      lines: SIDE_BET_KEYS.map((key) => ({
        key,
        label: SIDE_BET_LABELS[key],
        payout: settings.payouts[key],
        stake: stakes[key],
        housePnLIfWins: sideBetHousePnLIfWins(key, stakes, settings),
        houseEdge: sideBetHouseEdge(key, settings),
      })),
      lastResult: this.lastSideBetResult,
      dailyHousePnL: this.dailySideBetPnL,
      dailyTurnover: this.dailySideBetTurnover,
      roundsSettled: this.sideBetRoundsSettled,
    };
  }

  getSnapshot(): SimulationSnapshot {
    const totalStakes = this.getTotalStakes();
    const totalTableStake =
      totalStakes.Dragon + totalStakes.Tiger + totalStakes.Tie;
    const tieRefund = Math.min(1, Math.max(0, this.settings.safety.dtTieRefund));

    const sides: Side[] = ['Dragon', 'Tiger', 'Tie'];
    const rows: SideLiveRow[] = sides.map((side) => {
      const payout = this.settings.payouts[side];
      const totalStake = totalStakes[side];
      const bStake =
        this.mode === 'LIVE' ? this.liveBotStakes[side] : this.botStakes[side];
      const pStake =
        this.mode === 'LIVE'
          ? Math.max(0, Number((totalStake - bStake).toFixed(2)))
          : this.playerStakes[side];
      let winnerPayout = totalStake * payout;
      if (side === 'Tie' && tieRefund > 0) {
        winnerPayout += tieRefund * (totalStakes.Dragon + totalStakes.Tiger);
      }
      return {
        side,
        payout,
        playerStake: pStake,
        botStake: bStake,
        totalStake,
        housePnLIfWins: Number((totalTableStake - winnerPayout).toFixed(2)),
      };
    });

    const currentExposure = this.computeExposure(totalStakes);
    const dailyCombinedHousePnL = Number(
      (this.dailyPlayersOnlyPnL + this.dailySideBetPnL).toFixed(2)
    );
    const dailyLossUsed = Math.max(0, -dailyCombinedHousePnL);
    const remainingBudget =
      this.mode === 'LIVE'
        ? this.settings.safety.maxBetPerRound
        : Math.max(0, this.settings.safety.maxBetPerRound - this.botBetThisRound);

    const plannedBet = decideBet(
      totalStakes,
      this.settings,
      this.botBalance,
      remainingBudget
    );

    let botStatusKind: BotStatusKind = 'off';
    let botStatusText = 'OFF — Manual Mode';

    if (this.killEngaged) {
      botStatusKind = 'killed';
      botStatusText = 'KILLED — Emergency Stop';
    } else if (this.lowBalanceHalted && !(this.mode === 'LIVE' && this.liveDryRun)) {
      botStatusKind = 'halted';
      botStatusText = 'HALTED (Low balance)';
    } else if (this.dailyLossLimitHit) {
      botStatusKind = 'halted';
      botStatusText = 'HALTED — Daily Loss Limit Hit';
    } else if (this.liveBalanceVerificationError) {
      botStatusKind = 'halted';
      botStatusText = 'HALTED — Balance did not drop after LIVE bet';
    } else if (this.mode === 'LIVE') {
      if (this.liveRunning || (this.liveDryRun && this.botEnabled)) {
        botStatusKind = 'active';
        botStatusText =
          this.liveStatusText && this.liveStatusText !== 'Awaiting userscript feed'
            ? this.liveStatusText
            : this.liveDryRun && this.lowBalanceHalted
              ? 'LIVE — Dry-Run Observer Active'
              : 'LIVE — Userscript Running';
      } else {
        botStatusKind = 'off';
        botStatusText = this.liveStatusText || 'LIVE — Paused';
      }
    } else if (this.botEnabled) {
      if (
        this.phase === 'BETTING' &&
        this.timeRemaining <= this.settings.safety.lastNSeconds
      ) {
        botStatusKind = 'active';
        botStatusText = `ACTIVE — Hedging Window (≤${this.settings.safety.lastNSeconds}s)`;
      } else {
        botStatusKind = 'armed';
        botStatusText = `ARMED — Waiting for Last ${this.settings.safety.lastNSeconds}s`;
      }
    }

    const nowMs = Date.now();
    const ageSec =
      this.liveLastMessageAt !== null
        ? Number(((nowMs - this.liveLastMessageAt) / 1000).toFixed(1))
        : null;
    const stale = ageSec !== null && ageSec > 3;

    const live: LiveConnectionState = {
      origin: this.liveOrigin,
      originValid: Boolean(this.liveOrigin),
      connected: this.liveLastMessageAt !== null && !stale,
      stale,
      lastMessageAt: this.liveLastMessageAt,
      lastMessageAgeSec: ageSec,
      running: this.liveRunning,
      dryRun: this.liveDryRun,
      externalStatusText: this.liveStatusText,
      externalRoundId: this.liveExternalRoundId,
      messageCount: this.liveMessageCount,
      settingsSynced: this.liveSettingsAutoPushed,
      autoSetupReport: this.liveAutoSetupReport,
      totalsSource: this.liveTotalsSource,
      oddsOnlyDetected: this.liveOddsOnlyDetected,
      lastPongAt: this.liveLastPongAt,
      lastPingLatencyMs: this.liveLastPingLatencyMs,
      viaPostMessage: this.liveViaPostMessage,
    };

    const liveWizard: LiveWizardTelemetry = {
      lastCoreChangeAt: this.liveLastCoreChangeAt,
      dryRunRoundsCompleted: this.liveDryRunRoundsCompleted,
      liveStarterCapActive: this.liveStarterCapActive,
      starterCapAmount: this.liveStarterCapAmount,
      balanceVerificationError: this.liveBalanceVerificationError,
    };

    return {
      mode: this.mode,
      roundId: this.mode === 'LIVE' ? this.liveExternalRoundId : this.simRoundCounter,
      phase: this.mode === 'LIVE' ? 'BETTING' : this.phase,
      timeRemaining: this.timeRemaining,
      phaseDuration:
        this.mode === 'LIVE'
          ? Math.max(1, this.liveRoundMaxTimer)
          : this.phase === 'BETTING'
            ? this.settings.bettingDurationSeconds
            : this.settings.resultDurationSeconds,
      simulatePlayers: this.simulatePlayers,
      botEnabled: this.botEnabled,
      killEngaged: this.killEngaged,
      dailyLossLimitHit: this.dailyLossLimitHit,
      lowBalanceHalted: this.lowBalanceHalted,
      botStatusText,
      botStatusKind,
      botBalance: this.botBalance,
      startingBotBalance: STARTING_BOT_BALANCE,
      playerStakes:
        this.mode === 'LIVE'
          ? {
              Dragon: Math.max(0, this.liveTotals.Dragon - this.liveBotStakes.Dragon),
              Tiger: Math.max(0, this.liveTotals.Tiger - this.liveBotStakes.Tiger),
              Tie: Math.max(0, this.liveTotals.Tie - this.liveBotStakes.Tie),
            }
          : {...this.playerStakes},
      botStakes:
        this.mode === 'LIVE' ? {...this.liveBotStakes} : {...this.botStakes},
      totalStakes,
      totalTableStake,
      currentExposure,
      peakExposureThisRound: Math.max(
        this.peakExposureThisRound,
        currentExposure
      ),
      botBetThisRound: this.botBetThisRound,
      botBetsCountThisRound: this.botBetsCountThisRound,
      remainingBotBudgetThisRound: remainingBudget,
      plannedBet,
      dailyTablePnL: this.dailyTablePnL,
      dailyHouseAccountPnL: this.dailyHouseAccountPnL,
      dailyPlayersOnlyPnL: this.dailyPlayersOnlyPnL,
      dailyCombinedHousePnL,
      dailyLossUsed,
      cumulativeExposureWithoutBot: this.cumulativeExposureWithoutBot,
      cumulativeExposureWithBot: this.cumulativeExposureWithBot,
      settings: {
        payouts: {...this.settings.payouts},
        safety: {...this.settings.safety},
        bettingDurationSeconds: this.settings.bettingDurationSeconds,
        resultDurationSeconds: this.settings.resultDurationSeconds,
      },
      rows,
      lastResult: this.lastResult,
      lastLiveResult: this.lastLiveResult,
      auditLog: [...this.auditLog],
      exposureHistory: [...this.exposureHistory],
      lastPlayerBetFeed: this.lastPlayerBetFeed,
      live,
      liveWizard,
      liveCards: {
        dragon: this.liveDragonCard,
        tiger: this.liveTigerCard,
      },
      sideBetTotals:
        this.mode === 'LIVE'
          ? {
              dragon: {
                big: this.liveSideBetTotals.dragon.big ?? null,
                small: this.liveSideBetTotals.dragon.small ?? null,
                even: this.liveSideBetTotals.dragon.even,
                odd: this.liveSideBetTotals.dragon.odd,
                red: this.liveSideBetTotals.dragon.red,
                black: this.liveSideBetTotals.dragon.black,
                ranks: {...this.liveSideBetTotals.dragon.ranks},
              },
              tiger: {
                big: this.liveSideBetTotals.tiger.big ?? null,
                small: this.liveSideBetTotals.tiger.small ?? null,
                even: this.liveSideBetTotals.tiger.even,
                odd: this.liveSideBetTotals.tiger.odd,
                red: this.liveSideBetTotals.tiger.red,
                black: this.liveSideBetTotals.tiger.black,
                ranks: {...this.liveSideBetTotals.tiger.ranks},
              },
              pair: this.liveSideBetTotals.pair,
              suitedTie: this.liveSideBetTotals.suitedTie ?? null,
            }
          : createEmptySideBetTotals(),
      sideBetAvailability:
        this.mode === 'LIVE'
          ? {...this.liveSideBetAvailability}
          : createDefaultMarketAvailability(),
      sideBetPayouts:
        this.mode === 'LIVE' ? {...this.liveSideBetPayouts} : {},
      sideBetSummary: summarizeSideBetTotals(
        totalTableStake,
        this.mode === 'LIVE' ? this.liveSideBetTotals : createEmptySideBetTotals(),
        this.mode === 'LIVE'
          ? this.liveSideBetAvailability
          : createDefaultMarketAvailability(),
        this.mode === 'LIVE' ? this.liveSideBetTimestamp : null,
        nowMs
      ),
      sideBetHistory: [...this.sideBetHistory],
      sideBets: this.getSideBetSnapshot(),
    };
  }
}
