import type {
  ExtendedSideBetMarketKey,
  MarketAvailabilityEntry,
  RankKey,
  SideBetAvailability,
  SideBetMarketKey,
  SideBetRoundRecord,
  SideBetSummary,
  SideBetTotals,
} from '../types.ts';

export const RANK_KEYS: readonly RankKey[] = [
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
];

export interface SideBetSelectorEntry<TKey extends string = SideBetMarketKey> {
  key: TKey;
  group: 'dragon' | 'tiger' | 'pair' | 'suited_tie' | 'dragon_rank' | 'tiger_rank';
  label: string;
  selector: string;
  payoutSelector: string;
  verified: boolean;
  diagnostic: string;
}

const UNVERIFIED_DIAGNOSTIC =
  'Selector not configured or not verified against real website DOM.';

/**
 * Separate Side Bet selector configuration module.
 * All selectors intentionally default to empty / unverified until verified
 * against an authorized website DOM or picked via the userscript Setup UI.
 */
export function createSideBetSelectorConfig(): SideBetSelectorEntry[] {
  const entries: SideBetSelectorEntry[] = [
    {key: 'dragon.even', group: 'dragon', label: 'Dragon Even', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'dragon.odd', group: 'dragon', label: 'Dragon Odd', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'dragon.red', group: 'dragon', label: 'Dragon Red', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'dragon.black', group: 'dragon', label: 'Dragon Black', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'tiger.even', group: 'tiger', label: 'Tiger Even', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'tiger.odd', group: 'tiger', label: 'Tiger Odd', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'tiger.red', group: 'tiger', label: 'Tiger Red', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'tiger.black', group: 'tiger', label: 'Tiger Black', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'pair', group: 'pair', label: 'Pair', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
  ];

  for (const r of RANK_KEYS) {
    entries.push({
      key: `dragon.rank.${r}` as SideBetMarketKey,
      group: 'dragon_rank',
      label: `Dragon Rank ${r}`,
      selector: '',
      payoutSelector: '',
      verified: false,
      diagnostic: UNVERIFIED_DIAGNOSTIC,
    });
  }
  for (const r of RANK_KEYS) {
    entries.push({
      key: `tiger.rank.${r}` as SideBetMarketKey,
      group: 'tiger_rank',
      label: `Tiger Rank ${r}`,
      selector: '',
      payoutSelector: '',
      verified: false,
      diagnostic: UNVERIFIED_DIAGNOSTIC,
    });
  }

  return entries;
}

export function createExtendedSideBetSelectorConfig(): SideBetSelectorEntry<ExtendedSideBetMarketKey>[] {
  return [
    {key: 'dragon.big', group: 'dragon', label: 'Dragon Big (8-K)', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'dragon.small', group: 'dragon', label: 'Dragon Small (A-6)', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'tiger.big', group: 'tiger', label: 'Tiger Big (8-K)', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'tiger.small', group: 'tiger', label: 'Tiger Small (A-6)', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
    {key: 'suitedTie', group: 'suited_tie', label: 'Suited Tie', selector: '', payoutSelector: '', verified: false, diagnostic: UNVERIFIED_DIAGNOSTIC},
  ];
}

export const SIDE_BET_SELECTOR_SPECS: readonly SideBetSelectorEntry[] =
  createSideBetSelectorConfig();

export const EXTENDED_SIDE_BET_SELECTOR_SPECS: readonly SideBetSelectorEntry<ExtendedSideBetMarketKey>[] =
  createExtendedSideBetSelectorConfig();

export const LIVE_SIDE_BET_UNVERIFIED_WARNING =
  'Side-bet selectors unverified — live side-bets disabled';

export function canPlaceLiveSideBet(
  key: string,
  specs: ReadonlyArray<Pick<SideBetSelectorEntry<string>, 'key' | 'selector' | 'verified'>> = [
    ...SIDE_BET_SELECTOR_SPECS,
    ...EXTENDED_SIDE_BET_SELECTOR_SPECS,
  ]
): boolean {
  const entry = specs.find((s) => s.key === key);
  return Boolean(entry && entry.verified === true && entry.selector.trim().length > 0);
}

export function hasVerifiedLiveSideBetSelectors(
  specs: ReadonlyArray<Pick<SideBetSelectorEntry<string>, 'key' | 'selector' | 'verified'>> = [
    ...SIDE_BET_SELECTOR_SPECS,
    ...EXTENDED_SIDE_BET_SELECTOR_SPECS,
  ]
): boolean {
  return specs.some((s) => s.verified === true && s.selector.trim().length > 0);
}

export function createEmptyRankTotals(): Record<RankKey, number | null> {
  return {
    A: null,
    '2': null,
    '3': null,
    '4': null,
    '5': null,
    '6': null,
    '7': null,
    '8': null,
    '9': null,
    '10': null,
    J: null,
    Q: null,
    K: null,
  };
}

export function createEmptySideBetTotals(): SideBetTotals {
  return {
    dragon: {
      big: null,
      small: null,
      even: null,
      odd: null,
      red: null,
      black: null,
      ranks: createEmptyRankTotals(),
    },
    tiger: {
      big: null,
      small: null,
      even: null,
      odd: null,
      red: null,
      black: null,
      ranks: createEmptyRankTotals(),
    },
    pair: null,
    suitedTie: null,
  };
}

export function createDefaultMarketAvailability(
  status: MarketAvailabilityEntry['status'] = 'missing_selector',
  diagnostic = UNVERIFIED_DIAGNOSTIC
): SideBetAvailability {
  const out: SideBetAvailability = {};
  for (const spec of SIDE_BET_SELECTOR_SPECS) {
    out[spec.key] = {
      available: false,
      status,
      diagnostic,
      payout: null,
    };
  }
  for (const spec of EXTENDED_SIDE_BET_SELECTOR_SPECS) {
    out[spec.key] = {
      available: false,
      status,
      diagnostic,
      payout: null,
    };
  }
  return out;
}

function sumNullable(values: Array<number | null | undefined>): number | null {
  let sum = 0;
  let hasAny = false;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      sum += v;
      hasAny = true;
    }
  }
  return hasAny ? Number(sum.toFixed(2)) : null;
}

export function summarizeSideBetTotals(
  mainTotal: number,
  totals: SideBetTotals,
  availability: SideBetAvailability,
  timestamp: number | null,
  nowMs = Date.now(),
  staleThresholdMs = 3000
): SideBetSummary {
  const dragonMainSides = [
    totals.dragon.big ?? null,
    totals.dragon.small ?? null,
    totals.dragon.even,
    totals.dragon.odd,
    totals.dragon.red,
    totals.dragon.black,
  ];
  const tigerMainSides = [
    totals.tiger.big ?? null,
    totals.tiger.small ?? null,
    totals.tiger.even,
    totals.tiger.odd,
    totals.tiger.red,
    totals.tiger.black,
  ];
  const dragonRankValues = RANK_KEYS.map((r) => totals.dragon.ranks[r]);
  const tigerRankValues = RANK_KEYS.map((r) => totals.tiger.ranks[r]);

  const dragonRanksTotal = sumNullable(dragonRankValues);
  const tigerRanksTotal = sumNullable(tigerRankValues);
  const dragonSideTotal = sumNullable([...dragonMainSides, ...dragonRankValues]);
  const tigerSideTotal = sumNullable([...tigerMainSides, ...tigerRankValues]);
  const pairTotal =
    typeof totals.pair === 'number' && Number.isFinite(totals.pair) && totals.pair >= 0
      ? Number(totals.pair.toFixed(2))
      : null;
  const suitedTieTotal =
    typeof totals.suitedTie === 'number' &&
    Number.isFinite(totals.suitedTie) &&
    totals.suitedTie >= 0
      ? Number(totals.suitedTie.toFixed(2))
      : null;
  const sideBetTotal = sumNullable([
    dragonSideTotal,
    tigerSideTotal,
    pairTotal,
    suitedTieTotal,
  ]);

  let availableMarketCount = 0;
  for (const spec of SIDE_BET_SELECTOR_SPECS) {
    if (availability[spec.key]?.available) {
      availableMarketCount += 1;
    }
  }

  const freshnessMs =
    timestamp !== null && Number.isFinite(timestamp)
      ? Math.max(0, Math.round(nowMs - timestamp))
      : null;

  return {
    mainTotal: Number(Math.max(0, mainTotal).toFixed(2)),
    sideBetTotal,
    dragonSideTotal,
    tigerSideTotal,
    pairTotal,
    suitedTieTotal,
    dragonRanksTotal,
    tigerRanksTotal,
    availableMarketCount,
    totalMarketCount: SIDE_BET_SELECTOR_SPECS.length,
    timestamp,
    freshnessMs,
    stale: freshnessMs !== null && freshnessMs > staleThresholdMs,
  };
}

export function buildSideBetRoundRecord(
  roundId: string | number,
  mainTotal: number,
  totals: SideBetTotals,
  availability: SideBetAvailability,
  timestamp: number
): SideBetRoundRecord {
  const summary = summarizeSideBetTotals(mainTotal, totals, availability, timestamp, timestamp);
  return {
    roundId,
    timestamp,
    mainTotal: summary.mainTotal,
    sideBetTotal: summary.sideBetTotal,
    dragonSideTotal: summary.dragonSideTotal,
    tigerSideTotal: summary.tigerSideTotal,
    pairTotal: summary.pairTotal,
    dragonRanksTotal: summary.dragonRanksTotal,
    tigerRanksTotal: summary.tigerRanksTotal,
    availableMarketCount: summary.availableMarketCount,
    totals: {
      dragon: {
        big: totals.dragon.big ?? null,
        small: totals.dragon.small ?? null,
        even: totals.dragon.even,
        odd: totals.dragon.odd,
        red: totals.dragon.red,
        black: totals.dragon.black,
        ranks: {...totals.dragon.ranks},
      },
      tiger: {
        big: totals.tiger.big ?? null,
        small: totals.tiger.small ?? null,
        even: totals.tiger.even,
        odd: totals.tiger.odd,
        red: totals.tiger.red,
        black: totals.tiger.black,
        ranks: {...totals.tiger.ranks},
      },
      pair: totals.pair,
      suitedTie: totals.suitedTie ?? null,
    },
  };
}
