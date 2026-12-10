import type {
  PlayingCard,
  SideBetKey,
  SideBetPayouts,
  SideBetSettings,
  SideBetStakes,
} from '../types.ts';

/**
 * Side bets (phase 1: track + settle only, the bot does NOT hedge on them).
 *
 * Every payout is a TOTAL-RETURN multiplier (stake included), same as the main
 * Dragon / Tiger / Tie bets. Side-bet payouts differ on every platform, so the
 * defaults below are only a starting point and can be edited in Settings.
 *
 * Rules (rank: A=1 ... K=13):
 *  - Big   : rank 8..13 wins        - Small : rank 1..6 wins
 *    A rank of 7 is a "push card": Big and Small both lose, unless
 *    `sevenRefund` > 0 returns that fraction of the stake.
 *  - Odd   : A,3,5,7,9,J,K (7 cards) - Even : 2,4,6,8,10,Q (6 cards)
 *  - Red   : hearts / diamonds      - Black : spades / clubs
 *  - Suited Tie: Dragon and Tiger have the SAME rank AND the same suit.
 */

export const SIDE_BET_KEYS: readonly SideBetKey[] = [
  'DragonBig',
  'DragonSmall',
  'TigerBig',
  'TigerSmall',
  'DragonOdd',
  'DragonEven',
  'TigerOdd',
  'TigerEven',
  'DragonRed',
  'DragonBlack',
  'TigerRed',
  'TigerBlack',
  'SuitedTie',
];

export const SIDE_BET_LABELS: Record<SideBetKey, string> = {
  DragonBig: 'Dragon Big (8-K)',
  DragonSmall: 'Dragon Small (A-6)',
  TigerBig: 'Tiger Big (8-K)',
  TigerSmall: 'Tiger Small (A-6)',
  DragonOdd: 'Dragon Odd',
  DragonEven: 'Dragon Even',
  TigerOdd: 'Tiger Odd',
  TigerEven: 'Tiger Even',
  DragonRed: 'Dragon Red',
  DragonBlack: 'Dragon Black',
  TigerRed: 'Tiger Red',
  TigerBlack: 'Tiger Black',
  SuitedTie: 'Suited Tie',
};

/**
 * Chance (out of 52 equally likely cards, or 52*52 card pairs for Suited Tie)
 * that a side bet wins on a fair uniform draw. Used for the house-edge hint.
 */
export const SIDE_BET_WIN_PROBABILITY: Record<SideBetKey, number> = {
  DragonBig: 6 / 13,
  DragonSmall: 6 / 13,
  TigerBig: 6 / 13,
  TigerSmall: 6 / 13,
  DragonOdd: 7 / 13,
  DragonEven: 6 / 13,
  TigerOdd: 7 / 13,
  TigerEven: 6 / 13,
  DragonRed: 1 / 2,
  DragonBlack: 1 / 2,
  TigerRed: 1 / 2,
  TigerBlack: 1 / 2,
  SuitedTie: 1 / 52,
};

export function createEmptySideBetStakes(): SideBetStakes {
  const out = {} as SideBetStakes;
  for (const key of SIDE_BET_KEYS) out[key] = 0;
  return out;
}

export function createDefaultSideBetSettings(): SideBetSettings {
  return {
    payouts: {
      DragonBig: 2,
      DragonSmall: 2,
      TigerBig: 2,
      TigerSmall: 2,
      DragonOdd: 1.75,
      DragonEven: 2.05,
      TigerOdd: 1.75,
      TigerEven: 2.05,
      DragonRed: 1.95,
      DragonBlack: 1.95,
      TigerRed: 1.95,
      TigerBlack: 1.95,
      SuitedTie: 50,
    },
    sevenRefund: 0,
  };
}

function isRed(card: PlayingCard): boolean {
  return card.suit === '♥' || card.suit === '♦';
}

export type SideBetOutcome = 'win' | 'push' | 'lose';

/** Decides win / push (Big-Small on a 7) / lose for one side bet. */
export function sideBetOutcome(
  key: SideBetKey,
  dragon: PlayingCard,
  tiger: PlayingCard
): SideBetOutcome {
  if (key === 'SuitedTie') {
    return dragon.rank === tiger.rank && dragon.suit !== '' && dragon.suit === tiger.suit
      ? 'win'
      : 'lose';
  }

  const card = key.startsWith('Dragon') ? dragon : tiger;
  const kind = key.replace(/^(Dragon|Tiger)/, '');

  switch (kind) {
    case 'Big':
      if (card.rank === 7) return 'push';
      return card.rank >= 8 ? 'win' : 'lose';
    case 'Small':
      if (card.rank === 7) return 'push';
      return card.rank <= 6 ? 'win' : 'lose';
    case 'Odd':
      return card.rank % 2 === 1 ? 'win' : 'lose';
    case 'Even':
      return card.rank % 2 === 0 ? 'win' : 'lose';
    case 'Red':
      if (!card.suit) return 'lose';
      return isRed(card) ? 'win' : 'lose';
    case 'Black':
      if (!card.suit) return 'lose';
      return isRed(card) ? 'lose' : 'win';
    default:
      return 'lose';
  }
}

function clampRefund(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

/** Fraction of the stake returned: payout on win, sevenRefund on push, else 0. */
export function sideBetReturnFraction(
  key: SideBetKey,
  dragon: PlayingCard,
  tiger: PlayingCard,
  payouts: SideBetPayouts,
  sevenRefund: number
): number {
  const outcome = sideBetOutcome(key, dragon, tiger);
  if (outcome === 'win') return payouts[key];
  if (outcome === 'push') return clampRefund(sevenRefund);
  return 0;
}

export interface SideBetLineResult {
  key: SideBetKey;
  stake: number;
  won: boolean;
  push: boolean;
  returned: number;
  housePnL: number;
}

export interface SideBetSettlement {
  lines: SideBetLineResult[];
  totalStake: number;
  totalReturned: number;
  /** Stake minus returns: positive means the house kept money. */
  housePnL: number;
}

function money(value: number): number {
  return Number(value.toFixed(2));
}

export function settleSideBets(
  stakes: SideBetStakes,
  dragon: PlayingCard,
  tiger: PlayingCard,
  settings: SideBetSettings
): SideBetSettlement {
  const lines: SideBetLineResult[] = [];
  let totalStake = 0;
  let totalReturned = 0;

  for (const key of SIDE_BET_KEYS) {
    const stake = stakes[key] ?? 0;
    if (stake <= 0) continue;
    const fraction = sideBetReturnFraction(
      key,
      dragon,
      tiger,
      settings.payouts,
      settings.sevenRefund
    );
    const returned = money(stake * fraction);
    const outcome = sideBetOutcome(key, dragon, tiger);
    const won = outcome === 'win';
    const push = outcome === 'push';
    lines.push({
      key,
      stake,
      won,
      push,
      returned,
      housePnL: money(stake - returned),
    });
    totalStake += stake;
    totalReturned += returned;
  }

  return {
    lines,
    totalStake: money(totalStake),
    totalReturned: money(totalReturned),
    housePnL: money(totalStake - totalReturned),
  };
}

/** House P&L for each side bet if that single bet were the one that hits. */
export function sideBetHousePnLIfWins(
  key: SideBetKey,
  stakes: SideBetStakes,
  settings: SideBetSettings
): number {
  const total = SIDE_BET_KEYS.reduce((sum, k) => sum + (stakes[k] ?? 0), 0);
  return money(total - (stakes[key] ?? 0) * settings.payouts[key]);
}

/**
 * Expected house edge for one side bet at the current payout, as a fraction
 * of stake (0.05 = 5%). Negative means the PLAYER has the edge.
 */
export function sideBetHouseEdge(
  key: SideBetKey,
  settings: SideBetSettings
): number {
  const isBigSmall = /(Big|Small)$/.test(key);
  // Big/Small: 1 of 13 ranks is the push card 7, which returns sevenRefund.
  const pushReturn = isBigSmall ? (1 / 13) * clampRefund(settings.sevenRefund) : 0;
  const expectedReturn =
    SIDE_BET_WIN_PROBABILITY[key] * settings.payouts[key] + pushReturn;
  return Number((1 - expectedReturn).toFixed(4));
}

export function sanitizeSideBetPayouts(
  current: SideBetPayouts,
  partial: Partial<SideBetPayouts>
): SideBetPayouts {
  const next = {...current};
  for (const key of SIDE_BET_KEYS) {
    const value = partial[key];
    if (value !== undefined && Number.isFinite(value)) {
      next[key] = Math.max(1.01, Number(value));
    }
  }
  return next;
}
