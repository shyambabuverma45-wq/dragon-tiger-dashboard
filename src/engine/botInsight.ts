/**
 * Low-Side Autopilot insight (pure, no DOM).
 *
 * 1. explainBotDecision(snap): which side is high/low right now, what the bot
 *    will bet, and — most importantly — every reason it will NOT bet.
 * 2. HighLowTracker: per settled round records which side had the higher /
 *    lower player money and who won, so the long-run result of "back the low
 *    side" is visible with real numbers.
 */
import type {Side, SideStakes, SimulationSnapshot} from '../types.ts';
import {addCapped} from './rtpReport.ts';

export type HighLow = 'Dragon' | 'Tiger';

export interface BotInsight {
  highSide: HighLow | null;
  lowSide: HighLow | null;
  dragon: number;
  tiger: number;
  tie: number;
  gap: number;
  isEqual: boolean;
  /** Seconds until the bot window opens (0 = open now, null = not applicable). */
  secondsToWindow: number | null;
  windowOpen: boolean;
  planned: {side: Side; amount: number; reason: string} | null;
  /** Gap left uncovered because of caps / fixed bet / balance. */
  uncoveredGap: number;
  blockers: string[];
  /** One-line verdict for the UI. */
  verdict: string;
  level: 'ok' | 'wait' | 'blocked' | 'idle';
}

const num = (v: number) => (Number.isFinite(v) ? Math.max(0, v) : 0);

export function explainBotDecision(snap: SimulationSnapshot): BotInsight {
  const t = snap.totalStakes;
  const dragon = num(t.Dragon);
  const tiger = num(t.Tiger);
  const tie = num(t.Tie);
  const gap = Math.abs(dragon - tiger);
  const hasMain = dragon > 0 || tiger > 0;
  const isEqual = hasMain && dragon === tiger;
  const highSide: HighLow | null = !hasMain || isEqual ? null : dragon > tiger ? 'Dragon' : 'Tiger';
  const lowSide: HighLow | null = highSide === null ? null : highSide === 'Dragon' ? 'Tiger' : 'Dragon';

  const s = snap.settings.safety;
  const blockers: string[] = [];

  if (snap.killEngaged) blockers.push('KILL BOT dabaya hua hai — Reset Risk Lock karein.');
  if (!snap.botEnabled) blockers.push('Bot OFF hai — "Bot: ON" karein.');
  if (snap.dailyLossLimitHit) blockers.push(`Max Daily Loss (${s.maxDailyLoss}) poora ho gaya.`);
  if (snap.lowBalanceHalted) blockers.push(`Balance Min Balance (${s.minBalance}) se neeche hai.`);

  if (snap.mode === 'LIVE') {
    if (!snap.live.connected) blockers.push('Live site connect nahi hai — Live / Import tab dekhein.');
    else if (snap.live.stale) {
      blockers.push(`Live data purana hai (${snap.live.lastMessageAgeSec ?? '?'}s) — totals bharose layak nahi.`);
    }
    if (snap.live.dryRun) blockers.push('Dry-Run ON hai — bot sirf batayega, asli bet nahi lagayega.');
  }

  if (!hasMain) blockers.push('Abhi Dragon/Tiger par koi bet nahi.');
  else if (isEqual && !s.tieBetOnEqual) blockers.push('Dono side barabar hain — bet ki zarurat nahi.');
  else if (!isEqual && gap <= s.threshold) blockers.push(`Farak ${gap} threshold (${s.threshold}) se kam hai.`);

  const maxBets = Math.max(1, s.maxBetsPerRound);
  if (snap.botBetsCountThisRound >= maxBets) blockers.push(`Is round ki ${maxBets} bet(s) lag chuki hain.`);
  if (snap.remainingBotBudgetThisRound <= 0) blockers.push('Is round ka Max Bet Per Round budget khatam.');

  let secondsToWindow: number | null = null;
  let windowOpen = false;
  if (snap.phase === 'BETTING') {
    const tr = Math.max(0, snap.timeRemaining);
    windowOpen = tr > 0 && tr <= s.lastNSeconds;
    secondsToWindow = windowOpen ? 0 : Math.max(0, Math.ceil(tr - s.lastNSeconds));
  } else if (snap.mode === 'SIMULATION') {
    blockers.push('Result chal raha hai — agle round ka intezaar.');
  }

  const p = snap.plannedBet;
  const planned = p ? {side: p.side, amount: p.amount, reason: p.reason} : null;
  if (hasMain && !isEqual && gap > s.threshold && !planned && blockers.length === 0) {
    blockers.push('Balance / bet step ki wajah se bet raqam 0 ban rahi hai.');
  }
  const uncoveredGap =
    planned && lowSide && planned.side === lowSide && s.fixedBet <= 0 ? Math.max(0, round2(gap - planned.amount)) : 0;

  // Bet already placed this round: the planned bet disappears once it lands, so read it from botStakes.
  const placedSide = (['Dragon', 'Tiger', 'Tie'] as Side[]).reduce<Side | null>(
    (best, sd) => (num(snap.botStakes?.[sd] ?? 0) > (best ? num(snap.botStakes[best]) : 0) ? sd : best),
    null,
  );
  const betPlaced = snap.phase === 'BETTING' && snap.botBetsCountThisRound > 0 && placedSide !== null;

  let level: BotInsight['level'];
  let verdict: string;
  const hardStop =
    snap.killEngaged || !snap.botEnabled || snap.dailyLossLimitHit || snap.lowBalanceHalted ||
    (snap.mode === 'LIVE' && (!snap.live.connected || snap.live.stale));
  if (betPlaced && !hardStop && !planned) {
    level = 'ok';
    verdict = `Bot ne is round ${placedSide} par ${round2(num(snap.botStakes[placedSide!]))} lagaya.`;
  } else if (blockers.length) {
    level = hardStop ? 'blocked' : 'idle';
    verdict = hardStop ? `Bot bet NAHI lagayega: ${blockers[0]}` : blockers[0];
  } else if (planned && windowOpen) {
    level = 'ok';
    verdict = `Bot ab ${planned.side} par ${planned.amount} laga raha hai (${planned.reason}).`;
  } else if (planned) {
    level = 'wait';
    verdict = `Plan: ${planned.side} par ${planned.amount} — ${secondsToWindow ?? '?'}s baad bot window khulegi.`;
  } else {
    level = 'idle';
    verdict = 'Koi bet plan nahi.';
  }

  return {
    highSide, lowSide, dragon, tiger, tie, gap: round2(gap), isEqual,
    secondsToWindow, windowOpen, planned, uncoveredGap, blockers, verdict, level,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------

export interface HighLowRound {
  roundId: string;
  mode: string;
  high: HighLow | null;
  low: HighLow | null;
  gap: number;
  winner: Side;
  botSide: Side | null;
  botAmount: number;
}

export interface HighLowStats {
  rounds: number;
  unequalRounds: number;
  lowWins: number;
  highWins: number;
  ties: number;
  lowWinRate: number | null;
  highWinRate: number | null;
  botBets: number;
  botWins: number;
  recent: HighLowRound[];
}

interface RoundCache {
  players: SideStakes;
  bot: SideStakes;
}

export class HighLowTracker {
  private cache = new Map<string, RoundCache>();
  private seen = new Set<string>();
  private history: HighLowRound[] = [];
  private totals = {rounds: 0, unequal: 0, low: 0, high: 0, ties: 0, botBets: 0, botWins: 0};

  reset(): void {
    this.cache.clear();
    this.seen.clear();
    this.history = [];
    this.totals = {rounds: 0, unequal: 0, low: 0, high: 0, ties: 0, botBets: 0, botWins: 0};
  }

  observe(snap: SimulationSnapshot): boolean {
    const key = `${snap.mode}:${snap.roundId}`;
    const ps = snap.playerStakes;
    if (ps && ps.Dragon + ps.Tiger + ps.Tie > 0) {
      this.cache.set(key, {players: {...ps}, bot: {...snap.botStakes}});
      if (this.cache.size > 50) {
        const first = this.cache.keys().next().value;
        if (first !== undefined) this.cache.delete(first);
      }
    }

    const result = snap.mode === 'LIVE' ? snap.lastLiveResult : snap.lastResult;
    if (!result) return false;
    const rkey = `${snap.mode}:${result.roundId}`;
    if (this.seen.has(rkey)) return false;
    addCapped(this.seen, rkey);

    const c = this.cache.get(rkey);
    this.cache.delete(rkey);
    const D = c?.players.Dragon ?? 0;
    const T = c?.players.Tiger ?? 0;
    const high: HighLow | null = D === T ? null : D > T ? 'Dragon' : 'Tiger';
    const low: HighLow | null = high === null ? null : high === 'Dragon' ? 'Tiger' : 'Dragon';

    let botSide: Side | null = null;
    let botAmount = 0;
    if (c) {
      for (const s of ['Dragon', 'Tiger', 'Tie'] as Side[]) {
        if (c.bot[s] > botAmount) {
          botAmount = c.bot[s];
          botSide = s;
        }
      }
    }

    this.totals.rounds += 1;
    if (result.winner === 'Tie') this.totals.ties += 1;
    if (high) {
      this.totals.unequal += 1;
      if (result.winner === low) this.totals.low += 1;
      if (result.winner === high) this.totals.high += 1;
    }
    if (botSide) {
      this.totals.botBets += 1;
      if (botSide === result.winner) this.totals.botWins += 1;
    }

    this.history.unshift({
      roundId: String(result.roundId),
      mode: snap.mode,
      high,
      low,
      gap: round2(Math.abs(D - T)),
      winner: result.winner,
      botSide,
      botAmount: round2(botAmount),
    });
    if (this.history.length > 30) this.history.length = 30;
    return true;
  }

  stats(): HighLowStats {
    const u = this.totals.unequal;
    return {
      rounds: this.totals.rounds,
      unequalRounds: u,
      lowWins: this.totals.low,
      highWins: this.totals.high,
      ties: this.totals.ties,
      lowWinRate: u ? this.totals.low / u : null,
      highWinRate: u ? this.totals.high / u : null,
      botBets: this.totals.botBets,
      botWins: this.totals.botWins,
      recent: [...this.history],
    };
  }
}
