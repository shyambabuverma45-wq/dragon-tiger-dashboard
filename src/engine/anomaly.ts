/**
 * Anomaly detector (pure, no DOM).
 *
 * Watches settled results and flags things that should NOT happen with a fair
 * 13-rank draw or with clean data: too many / too few ties, Dragon-vs-Tiger
 * imbalance, impossible-looking streaks, skewed card ranks, repeated identical
 * results, and round-id problems. Every check needs a minimum sample so random
 * noise is not reported as a problem.
 */
import type {PlayingCard, Side, SimulationSnapshot} from '../types.ts';

export type AnomalySeverity = 'warn' | 'critical';

export interface Anomaly {
  id: string; // stable id per check, e.g. 'tie-rate'
  severity: AnomalySeverity;
  title: string;
  detail: string;
}

export interface ResultSample {
  key: string;
  roundId: string;
  winner: Side;
  dragon: PlayingCard;
  tiger: PlayingCard;
}

export const MIN_FREQ_SAMPLE = 200;
export const MIN_RANK_SAMPLE = 260; // cards (2 per round)
const P_TIE = 1 / 13;

/** z-score of an observed proportion vs expected p. */
export function zScore(hits: number, n: number, p: number): number {
  if (n <= 0) return 0;
  const sd = Math.sqrt((p * (1 - p)) / n);
  return sd > 0 ? (hits / n - p) / sd : 0;
}

/** Chi-square statistic of rank counts vs uniform. */
export function chiSquareUniform(counts: number[]): number {
  const n = counts.reduce((s, c) => s + c, 0);
  if (!n) return 0;
  const e = n / counts.length;
  return counts.reduce((s, c) => s + ((c - e) * (c - e)) / e, 0);
}

// chi-square critical values, df = 12
const CHI2_P01 = 26.22;
const CHI2_P001 = 32.91;

export class AnomalyDetector {
  private samples: ResultSample[] = [];
  private seen = new Map<string, string>(); // key -> signature
  private dataIssues: Anomaly[] = [];
  private readonly maxSamples: number;

  constructor(maxSamples = 3000) {
    this.maxSamples = maxSamples;
  }

  reset(): void {
    this.samples = [];
    this.seen.clear();
    this.dataIssues = [];
  }

  get size(): number {
    return this.samples.length;
  }

  /** Feed snapshots; returns true when a new result was added. */
  observe(snap: SimulationSnapshot): boolean {
    const r = snap.mode === 'LIVE' ? snap.lastLiveResult : snap.lastResult;
    if (!r) return false;
    const key = `${snap.mode}:${r.roundId}`;
    const sig = `${r.winner}|${r.dragonCard.rank}${r.dragonCard.suit}|${r.tigerCard.rank}${r.tigerCard.suit}`;
    const prev = this.seen.get(key);
    if (prev !== undefined) {
      if (prev !== sig) {
        this.pushDataIssue({
          id: `round-changed-${key}`,
          severity: 'critical',
          title: 'Ek hi round ka result badal gaya',
          detail: `Round ${r.roundId}: pehle ${prev}, ab ${sig}. Data source par bharosa na karein.`,
        });
        this.seen.set(key, sig);
      }
      return false;
    }
    this.seen.set(key, sig);
    if (this.seen.size > this.maxSamples * 2) {
      const first = this.seen.keys().next().value;
      if (first !== undefined) this.seen.delete(first);
    }

    const expectedWinner: Side =
      r.dragonCard.rank > r.tigerCard.rank ? 'Dragon' : r.tigerCard.rank > r.dragonCard.rank ? 'Tiger' : 'Tie';
    if (expectedWinner !== r.winner) {
      this.pushDataIssue({
        id: `winner-mismatch-${key}`,
        severity: 'critical',
        title: 'Card aur winner match nahi karte',
        detail: `Round ${r.roundId}: cards ke hisaab se ${expectedWinner} jeetna chahiye tha, data me ${r.winner} hai.`,
      });
    }

    this.samples.push({key, roundId: String(r.roundId), winner: r.winner, dragon: r.dragonCard, tiger: r.tigerCard});
    if (this.samples.length > this.maxSamples) this.samples.shift();
    return true;
  }

  private pushDataIssue(a: Anomaly): void {
    this.dataIssues.unshift(a);
    if (this.dataIssues.length > 10) this.dataIssues.length = 10;
  }

  /** Run all checks over the current window. Critical first. */
  analyze(): Anomaly[] {
    const out: Anomaly[] = [...this.dataIssues];
    const n = this.samples.length;

    // 1. Tie frequency
    if (n >= MIN_FREQ_SAMPLE) {
      const ties = this.samples.filter((s) => s.winner === 'Tie').length;
      const z = zScore(ties, n, P_TIE);
      if (Math.abs(z) >= 3) {
        out.push({
          id: 'tie-rate',
          severity: Math.abs(z) >= 4 ? 'critical' : 'warn',
          title: z > 0 ? 'Tie bahut zyada aa raha hai' : 'Tie bahut kam aa raha hai',
          detail: `${n} rounds me ${ties} Tie (${pct(ties / n)}), umeed ~${pct(P_TIE)}. z = ${z.toFixed(1)}.`,
        });
      }

      // 2. Dragon vs Tiger balance (ties excluded)
      const dragon = this.samples.filter((s) => s.winner === 'Dragon').length;
      const nonTie = n - ties;
      if (nonTie >= MIN_FREQ_SAMPLE) {
        const zd = zScore(dragon, nonTie, 0.5);
        if (Math.abs(zd) >= 3) {
          out.push({
            id: 'dt-balance',
            severity: Math.abs(zd) >= 4 ? 'critical' : 'warn',
            title: `${zd > 0 ? 'Dragon' : 'Tiger'} zaroorat se zyada jeet raha hai`,
            detail: `Tie chhod kar ${nonTie} rounds me Dragon ${dragon} (${pct(dragon / nonTie)}), umeed 50%. z = ${zd.toFixed(1)}.`,
          });
        }
      }
    }

    // 3. Current streak of the same main winner
    const streak = this.currentStreak();
    if (streak.length >= 10) {
      out.push({
        id: 'streak',
        severity: streak.length >= 13 ? 'critical' : 'warn',
        title: `${streak.side} lagatar ${streak.length} baar jeeta`,
        detail:
          `Fair game me ${streak.length} ka lagataar streak bahut kam hota hai ` +
          `(~${(Math.pow(6 / 13, streak.length - 1) * 100).toPrecision(2)}% har naye round par). Card feed check karein.`,
      });
    }

    // 4. Card rank distribution
    if (n * 2 >= MIN_RANK_SAMPLE) {
      const counts = new Array<number>(13).fill(0);
      for (const s of this.samples) {
        counts[clampRank(s.dragon.rank)] += 1;
        counts[clampRank(s.tiger.rank)] += 1;
      }
      const chi = chiSquareUniform(counts);
      if (chi >= CHI2_P01) {
        const max = counts.indexOf(Math.max(...counts));
        const min = counts.indexOf(Math.min(...counts));
        out.push({
          id: 'rank-skew',
          severity: chi >= CHI2_P001 ? 'critical' : 'warn',
          title: 'Card ranks barabar nahi aa rahe',
          detail: `${n * 2} cards: sabse zyada ${rankLabel(max)} (${counts[max]}), sabse kam ${rankLabel(min)} (${counts[min]}). Chi² = ${chi.toFixed(1)}.`,
        });
      }
    }

    // 5. Identical result repeated back-to-back
    const rep = this.identicalRepeat();
    if (rep >= 3) {
      out.push({
        id: 'repeat',
        severity: 'critical',
        title: `Bilkul same cards ${rep} baar lagatar`,
        detail: 'Feed shayad atka hua hai ya purana result dobara bhej raha hai.',
      });
    }

    return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
  }

  currentStreak(): {side: Side | null; length: number} {
    let side: Side | null = null;
    let length = 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const w = this.samples[i].winner;
      if (w === 'Tie') continue; // ties don't break a Dragon/Tiger streak
      if (side === null) side = w;
      if (w !== side) break;
      length += 1;
    }
    return {side, length};
  }

  private identicalRepeat(): number {
    let count = 0;
    let sig = '';
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const s = this.samples[i];
      const cur = `${s.dragon.rank}${s.dragon.suit}${s.tiger.rank}${s.tiger.suit}`;
      if (count === 0) sig = cur;
      if (cur !== sig) break;
      count += 1;
    }
    return count;
  }
}

function clampRank(r: number): number {
  return Math.min(12, Math.max(0, Math.round(r) - 1));
}

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
function rankLabel(i: number): string {
  return RANKS[i] ?? String(i + 1);
}

function pct(f: number): string {
  return `${(f * 100).toFixed(2)}%`;
}
