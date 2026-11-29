import type {
  AppMode,
  BotAuditEntry,
  BotDecision,
  BotStatusKind,
  LiveConnectionState,
  PlayingCard,
  RoundExposureRecord,
  RoundPhase,
  RoundResult,
  Side,
  SideLiveRow,
  SideStakes,
  SimulationSettings,
  SimulationSnapshot,
  Suit,
} from '../types.ts';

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

function formatTimeHMS(date: Date): string {
  return date.toTimeString().slice(0, 8);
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

    let winner: Side = 'Tie';
    if (dragonCard.rank > tigerCard.rank) {
      winner = 'Dragon';
    } else if (tigerCard.rank > dragonCard.rank) {
      winner = 'Tiger';
    }

    const totals = this.getTotalStakes();
    const totalTableStake = totals.Dragon + totals.Tiger + totals.Tie;
    const winnerTableStake = totals[winner];
    const payoutMultiplier = this.settings.payouts[winner];
    const tieRefund = Math.min(1, Math.max(0, this.settings.safety.dtTieRefund));

    let tableReturn = winnerTableStake * payoutMultiplier;
    let botReturn = this.botStakes[winner] * payoutMultiplier;
    let playerReturn = this.playerStakes[winner] * payoutMultiplier;

    if (winner === 'Tie' && tieRefund > 0) {
      tableReturn += tieRefund * (totals.Dragon + totals.Tiger);
      botReturn += tieRefund * (this.botStakes.Dragon + this.botStakes.Tiger);
      playerReturn += tieRefund * (this.playerStakes.Dragon + this.playerStakes.Tiger);
    }

    const tablePnL = Number((totalTableStake - tableReturn).toFixed(2));
    const totalBotStake =
      this.botStakes.Dragon + this.botStakes.Tiger + this.botStakes.Tie;
    const houseAccountPnL = Number((botReturn - totalBotStake).toFixed(2));
    const playerPool =
      this.playerStakes.Dragon + this.playerStakes.Tiger + this.playerStakes.Tie;
    const playersOnlyPnL = Number((playerPool - playerReturn).toFixed(2));

    // Credit winnings back to House Account bankroll
    if (botReturn > 0) {
      this.botBalance = Number((this.botBalance + botReturn).toFixed(2));
    }

    this.dailyTablePnL = Number((this.dailyTablePnL + tablePnL).toFixed(2));
    this.dailyHouseAccountPnL = Number(
      (this.dailyHouseAccountPnL + houseAccountPnL).toFixed(2)
    );
    this.dailyPlayersOnlyPnL = Number(
      (this.dailyPlayersOnlyPnL + playersOnlyPnL).toFixed(2)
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
      winner,
      totalTableStake,
      winnerTableStake,
      payoutMultiplier,
      tablePnL,
      houseAccountPnL,
      playersOnlyPnL,
      exposureWithoutBot,
      exposureWithBot,
      rngNonce: cryptoNonceHex(),
    };

    this.exposureHistory.push({
      roundId: this.simRoundCounter,
      winner,
      peakExposure: this.peakExposureThisRound,
      finalExposure: exposureWithBot,
      botBetTotal: this.botBetThisRound,
      tablePnL,
      houseAccountPnL,
      playersOnlyPnL,
    });
    if (this.exposureHistory.length > 36) {
      this.exposureHistory.shift();
    }

    // Safety limits
    const dailyLossUsed = Math.max(0, -this.dailyPlayersOnlyPnL);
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
    this.liveOrigin = normalized;
    if (!normalized) {
      this.liveSource = null;
    }
    this.emit();
    return Boolean(normalized);
  }

  private handleIncomingMessage(event: MessageEvent): void {
    if (!this.liveOrigin || event.origin !== this.liveOrigin) {
      return;
    }
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.source !== 'HBB') {
      return;
    }

    this.liveSource = event.source;
    this.liveLastMessageAt = Date.now();
    this.liveMessageCount += 1;

    if (data.type === 'state') {
      this.applyExternalState(data);
    } else if (data.type === 'bet') {
      this.applyExternalBet(data);
    }

    this.emit();
  }

  private applyExternalState(data: Record<string, unknown>): void {
    const dragonTotal = sanitizeNonNeg(data.dragonTotal, this.liveTotals.Dragon);
    const tigerTotal = sanitizeNonNeg(data.tigerTotal, this.liveTotals.Tiger);
    const tieTotal = sanitizeNonNeg(data.tieTotal, this.liveTotals.Tie);

    this.liveTotals = {
      Dragon: dragonTotal,
      Tiger: tigerTotal,
      Tie: tieTotal,
    };

    const timer = sanitizeNonNeg(data.timer, this.timeRemaining);
    const balance = sanitizeNonNeg(data.balance, this.botBalance);
    this.timeRemaining = timer;
    this.botBalance = balance;

    if (typeof data.running === 'boolean') {
      this.liveRunning = data.running;
      if (this.mode === 'LIVE') {
        this.botEnabled = data.running && !this.killEngaged;
      }
    }
    if (typeof data.dryRun === 'boolean') {
      this.liveDryRun = data.dryRun;
    }
    if (typeof data.statusText === 'string') {
      this.liveStatusText = sanitizeText(data.statusText, 96, 'Connected');
    }

    const expNow = this.computeExposure(this.liveTotals);
    if (data.roundId !== undefined && data.roundId !== null) {
      const rid = sanitizeText(String(data.roundId), 32, this.liveExternalRoundId);
      if (this.liveHasSeenState && rid !== this.liveExternalRoundId) {
        this.exposureHistory.push({
          roundId: this.liveExternalRoundId,
          winner: 'Tie',
          peakExposure: this.peakExposureThisRound,
          finalExposure: this.liveLastExposure,
          botBetTotal: this.liveRoundBotBetTotal,
          tablePnL: 0,
          houseAccountPnL: 0,
          playersOnlyPnL: 0,
        });
        if (this.exposureHistory.length > 36) {
          this.exposureHistory.shift();
        }
        this.botBetThisRound = 0;
        this.botBetsCountThisRound = 0;
        this.liveRoundBotBetTotal = 0;
        this.liveExternalRoundId = rid;
        this.peakExposureThisRound = expNow;
      } else if (!this.liveHasSeenState) {
        this.liveExternalRoundId = rid;
        this.peakExposureThisRound = expNow;
      } else {
        this.peakExposureThisRound = Math.max(this.peakExposureThisRound, expNow);
      }
      if (this.mode === 'LIVE') {
        this.roundId = rid;
      }
    } else {
      this.peakExposureThisRound = Math.max(this.peakExposureThisRound, expNow);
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
    const time = sanitizeText(data.time, 24, formatTimeHMS(new Date()));
    const reason = sanitizeText(data.reason, 64, 'Live bridge');
    const verification = sanitizeText(
      data.verification,
      96,
      this.liveDryRun ? 'dry-run' : 'live'
    );

    const before = this.computeExposure(this.liveTotals);
    const simulatedAfterTotals: SideStakes = {
      ...this.liveTotals,
      [sideRaw]: this.liveTotals[sideRaw] + amount,
    };
    const after = this.computeExposure(simulatedAfterTotals);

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
    if (!this.liveOrigin || !this.liveSource || typeof (this.liveSource as Window).postMessage !== 'function') {
      return false;
    }
    (this.liveSource as Window).postMessage(
      {source: 'HBB-DASH', type},
      this.liveOrigin
    );
    return true;
  }

  sendLiveSettings(): boolean {
    if (!this.liveOrigin || !this.liveSource || typeof (this.liveSource as Window).postMessage !== 'function') {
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
    (this.liveSource as Window).postMessage(
      {source: 'HBB-DASH', type: 'settings', payload},
      this.liveOrigin
    );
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
          this.liveLastMessageAt = Date.now();
          this.liveMessageCount += 1;
          if (obj.type === 'bet') {
            this.applyExternalBet(obj);
          } else {
            this.applyExternalState(obj);
          }
          this.emit();
          return {ok: true, message: 'Imported live state JSON snapshot.'};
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

  setBotEnabled(enabled: boolean): void {
    if (enabled && (this.dailyLossLimitHit || this.lowBalanceHalted)) {
      return;
    }
    if (enabled) {
      this.killEngaged = false;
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
    }
    if (partial.maxBetsPerRound !== undefined && Number.isFinite(partial.maxBetsPerRound)) {
      next.maxBetsPerRound = Math.max(1, Math.round(partial.maxBetsPerRound));
    }
    if (partial.maxDailyLoss !== undefined && Number.isFinite(partial.maxDailyLoss)) {
      next.maxDailyLoss = Math.max(1, Number(partial.maxDailyLoss));
      const dailyLossUsed = Math.max(0, -this.dailyPlayersOnlyPnL);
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
    this.liveHasSeenState = false;
    this.liveLastExposure = 0;
    this.liveRoundBotBetTotal = 0;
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

  getSnapshot(): SimulationSnapshot {
    const totalStakes = this.getTotalStakes();
    const totalTableStake =
      totalStakes.Dragon + totalStakes.Tiger + totalStakes.Tie;
    const tieRefund = Math.min(1, Math.max(0, this.settings.safety.dtTieRefund));

    const sides: Side[] = ['Dragon', 'Tiger', 'Tie'];
    const rows: SideLiveRow[] = sides.map((side) => {
      const payout = this.settings.payouts[side];
      const totalStake = totalStakes[side];
      const pStake = this.mode === 'LIVE' ? totalStake : this.playerStakes[side];
      const bStake = this.mode === 'LIVE' ? 0 : this.botStakes[side];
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
    const dailyLossUsed = Math.max(0, -this.dailyPlayersOnlyPnL);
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
    } else if (this.lowBalanceHalted) {
      botStatusKind = 'halted';
      botStatusText = 'HALTED (Low balance)';
    } else if (this.dailyLossLimitHit) {
      botStatusKind = 'halted';
      botStatusText = 'HALTED — Daily Loss Limit Hit';
    } else if (this.mode === 'LIVE') {
      if (this.liveRunning) {
        botStatusKind = 'active';
        botStatusText = this.liveStatusText || 'LIVE — Userscript Running';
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
    };

    return {
      mode: this.mode,
      roundId: this.mode === 'LIVE' ? this.liveExternalRoundId : this.simRoundCounter,
      phase: this.mode === 'LIVE' ? 'BETTING' : this.phase,
      timeRemaining: this.timeRemaining,
      phaseDuration:
        this.phase === 'BETTING'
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
        this.mode === 'LIVE' ? {...this.liveTotals} : {...this.playerStakes},
      botStakes:
        this.mode === 'LIVE'
          ? {Dragon: 0, Tiger: 0, Tie: 0}
          : {...this.botStakes},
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
      auditLog: [...this.auditLog],
      exposureHistory: [...this.exposureHistory],
      lastPlayerBetFeed: this.lastPlayerBetFeed,
      live,
    };
  }
}
