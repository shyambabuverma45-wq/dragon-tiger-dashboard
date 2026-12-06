/**
 * RTP / House Edge report (merged from casino-rtp-scraper-xr).
 *
 * Pure module: no DOM. Tracks REAL settled rounds from engine snapshots and
 * compares the measured player RTP with the theoretical RTP implied by the
 * current payout settings. Only player stakes are counted (bot/house-account
 * stakes are excluded) so the numbers describe what players actually got back.
 */
import type {PayoutMultipliers, Side, SideStakes, SimulationSnapshot} from '../types.ts';

const SIDES: Side[] = ['Dragon', 'Tiger', 'Tie'];

/** Engine draws each card uniformly from 13 ranks (infinite-deck model). */
export const P_TIE = 1 / 13;
export const P_SIDE_WIN = 6 / 13;

export function theoreticalMainRtp(payouts: PayoutMultipliers, tieRefund: number): Record<Side, number> {
  const refund = Math.min(1, Math.max(0, tieRefund));
  const sideRtp = (m: number) => P_SIDE_WIN * m + P_TIE * refund;
  return {
    Dragon: round4(sideRtp(payouts.Dragon)),
    Tiger: round4(sideRtp(payouts.Tiger)),
    Tie: round4(P_TIE * payouts.Tie),
  };
}

/** Expected win frequency for each outcome. */
export const EXPECTED_FREQUENCY: Record<Side, number> = {
  Dragon: P_SIDE_WIN,
  Tiger: P_SIDE_WIN,
  Tie: P_TIE,
};

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export interface MarketAccumulator {
  key: string;
  label: string;
  rounds: number; // rounds with a stake on this market
  stake: number;
  returned: number;
  theoreticalRtp: number | null; // 0..n fraction
}

export interface RtpReportRow extends MarketAccumulator {
  actualRtp: number | null; // fraction, null when no stake
  diff: number | null; // actual - theoretical (fraction)
}

export interface RtpReport {
  roundsTracked: number;
  outcomes: Record<Side, number>;
  main: RtpReportRow[];
  side: RtpReportRow[];
  overall: {stake: number; returned: number; actualRtp: number | null; housePnL: number};
  /** Rough 95% band on main-bet RTP noise; small samples swing a lot. */
  sampleWarning: string | null;
}

/** Player return for one main-bet side in one settled round. */
export function playerReturnForSide(
  side: Side,
  stake: number,
  winner: Side,
  payouts: PayoutMultipliers,
  tieRefund: number,
): number {
  if (stake <= 0) return 0;
  if (winner === side) return stake * payouts[side];
  if (winner === 'Tie' && side !== 'Tie') return stake * Math.min(1, Math.max(0, tieRefund));
  return 0;
}

export class RtpTracker {
  private stakesByRound = new Map<string, SideStakes>();
  private seenResults = new Set<string>();
  private seenSideResults = new Set<string>();
  private main = new Map<Side, MarketAccumulator>();
  private side = new Map<string, MarketAccumulator>();
  private outcomes: Record<Side, number> = {Dragon: 0, Tiger: 0, Tie: 0};
  private rounds = 0;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.stakesByRound.clear();
    this.seenResults.clear();
    this.seenSideResults.clear();
    this.side.clear();
    this.outcomes = {Dragon: 0, Tiger: 0, Tie: 0};
    this.rounds = 0;
    for (const s of SIDES) {
      this.main.set(s, {key: s, label: s, rounds: 0, stake: 0, returned: 0, theoreticalRtp: null});
    }
  }

  /**
   * Feed every snapshot. Stakes are cached per round while betting is open;
   * when a new result for that round appears it is settled into the totals.
   * Returns true when the report changed.
   */
  observe(snap: SimulationSnapshot): boolean {
    let changed = false;
    const curKey = `${snap.mode}:${snap.roundId}`;
    const ps = snap.playerStakes;
    if (ps && ps.Dragon + ps.Tiger + ps.Tie > 0) {
      this.stakesByRound.set(curKey, {...ps});
      if (this.stakesByRound.size > 50) {
        const first = this.stakesByRound.keys().next().value;
        if (first !== undefined) this.stakesByRound.delete(first);
      }
    }

    const payouts = snap.settings.payouts;
    const refund = snap.settings.safety.dtTieRefund;
    const theory = theoreticalMainRtp(payouts, refund);
    for (const s of SIDES) this.main.get(s)!.theoreticalRtp = theory[s];

    const result = snap.mode === 'LIVE' ? snap.lastLiveResult : snap.lastResult;
    if (result) {
      const key = `${snap.mode}:${result.roundId}`;
      if (!this.seenResults.has(key)) {
        addCapped(this.seenResults, key);
        this.outcomes[result.winner] += 1;
        this.rounds += 1;
        const stakes = this.stakesByRound.get(key);
        if (stakes) {
          for (const s of SIDES) {
            const st = stakes[s];
            if (st <= 0) continue;
            const acc = this.main.get(s)!;
            acc.rounds += 1;
            acc.stake += st;
            acc.returned += playerReturnForSide(s, st, result.winner, payouts, refund);
          }
          this.stakesByRound.delete(key);
        }
        changed = true;
      }
    }

    const sb = snap.sideBets?.lastResult;
    if (sb && sb.totalStake > 0) {
      const key = `${snap.mode}:${sb.roundId}`;
      if (!this.seenSideResults.has(key)) {
        addCapped(this.seenSideResults, key);
        const edges = new Map(snap.sideBets.lines.map((l) => [l.key, l.houseEdge]));
        for (const line of sb.lines) {
          if (line.stake <= 0) continue;
          let acc = this.side.get(line.key);
          if (!acc) {
            acc = {key: line.key, label: line.label, rounds: 0, stake: 0, returned: 0, theoreticalRtp: null};
            this.side.set(line.key, acc);
          }
          const edge = edges.get(line.key);
          acc.theoreticalRtp = edge === undefined ? null : round4(1 - edge);
          acc.rounds += 1;
          acc.stake += line.stake;
          acc.returned += line.returned;
        }
        changed = true;
      }
    }
    return changed;
  }

  report(): RtpReport {
    const toRow = (a: MarketAccumulator): RtpReportRow => {
      const actualRtp = a.stake > 0 ? round4(a.returned / a.stake) : null;
      return {
        ...a,
        stake: round2(a.stake),
        returned: round2(a.returned),
        actualRtp,
        diff: actualRtp !== null && a.theoreticalRtp !== null ? round4(actualRtp - a.theoreticalRtp) : null,
      };
    };
    const main = SIDES.map((s) => toRow(this.main.get(s)!));
    const side = [...this.side.values()].map(toRow).sort((a, b) => b.stake - a.stake);
    const all = [...main, ...side];
    const stake = all.reduce((s, r) => s + r.stake, 0);
    const returned = all.reduce((s, r) => s + r.returned, 0);

    let sampleWarning: string | null = null;
    if (this.rounds < 500) {
      sampleWarning =
        `Sirf ${this.rounds} rounds. 500+ rounds se pehle actual RTP me bada utar-chadhav normal hai — ` +
        `difference ko "gadbad" na samjhein.`;
    }
    return {
      roundsTracked: this.rounds,
      outcomes: {...this.outcomes},
      main,
      side,
      overall: {
        stake: round2(stake),
        returned: round2(returned),
        actualRtp: stake > 0 ? round4(returned / stake) : null,
        housePnL: round2(stake - returned),
      },
      sampleWarning,
    };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Remember recent result keys only; results arrive in order, so old rounds never come back. */
export const SEEN_KEYS_CAP = 1000;
export function addCapped(set: Set<string>, key: string): void {
  set.add(key);
  if (set.size > SEEN_KEYS_CAP) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function csvCell(v: string | number | null): string {
  const s = v === null ? '' : String(v);
  // Plain numbers like "-96.15" are not formulas; prefixing them would show a stray ' in Excel.
  const isPlainNumber = /^-?\d+(\.\d+)?$/.test(s);
  const safe = !isPlainNumber && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

const pct = (f: number | null) => (f === null ? '' : (f * 100).toFixed(2));

/** Excel-safe CSV (quoted cells, formula-injection guard, UTF-8 BOM). */
export function rtpReportToCsv(r: RtpReport): string {
  const header = ['Type', 'Market', 'Rounds', 'PlayerStake', 'Returned', 'ActualRTP%', 'TheoreticalRTP%', 'Diff%'];
  const rows = [
    ...r.main.map((x) => ['Main', x.label, x.rounds, x.stake, x.returned, pct(x.actualRtp), pct(x.theoreticalRtp), pct(x.diff)]),
    ...r.side.map((x) => ['Side', x.label, x.rounds, x.stake, x.returned, pct(x.actualRtp), pct(x.theoreticalRtp), pct(x.diff)]),
    ['Overall', 'All markets', r.roundsTracked, r.overall.stake, r.overall.returned, pct(r.overall.actualRtp), '', ''],
  ];
  return '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}
