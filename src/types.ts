export type Side = 'Dragon' | 'Tiger' | 'Tie';

export type RoundPhase = 'BETTING' | 'RESULT';

export type AppMode = 'SIMULATION' | 'LIVE';

export type BotStrategy = 'lowest' | 'exposure';

export type Suit = '♠' | '♥' | '♦' | '♣';

export interface PlayingCard {
  rank: number; // 1 (Ace) .. 13 (King)
  label: string; // 'A', '2'..'10', 'J', 'Q', 'K'
  suit: Suit;
}

export interface PayoutMultipliers {
  Dragon: number;
  Tiger: number;
  Tie: number;
}

export interface BotSafetySettings {
  strategy: BotStrategy;
  threshold: number; // Trigger bot when gap/difference > threshold (default 0)
  fixedBet: number; // 0 = use gap; > 0 = fixed bet amount
  betStep: number; // Round bet down to multiples of betStep (default 1)
  maxBetPerRound: number; // Cap total bot bet per round
  maxBetsPerRound: number; // Max number of bot bets per round (default 1)
  maxDailyLoss: number; // Auto-stop bot when daily net loss >= maxDailyLoss
  lastNSeconds: number; // Only run in last N seconds of betting window
  minBalance: number; // Stop bot when botBalance <= minBalance
  dtTieRefund: number; // 0..1 refund ratio on Dragon/Tiger when Tie hits
  tieBetOnEqual: boolean; // Optional: place Tie bet when Dragon == Tiger
  tieBetAmount: number; // Fixed Tie bet amount when tieBetOnEqual is true
  maxTieBet: number; // Cap on Tie bet amount
}

export interface SimulationSettings {
  payouts: PayoutMultipliers;
  safety: BotSafetySettings;
  bettingDurationSeconds: number;
  resultDurationSeconds: number;
}

export type SideBetKey =
  | 'DragonBig'
  | 'DragonSmall'
  | 'TigerBig'
  | 'TigerSmall'
  | 'DragonOdd'
  | 'DragonEven'
  | 'TigerOdd'
  | 'TigerEven'
  | 'DragonRed'
  | 'DragonBlack'
  | 'TigerRed'
  | 'TigerBlack'
  | 'SuitedTie';

export type SideBetStakes = Record<SideBetKey, number>;
export type SideBetPayouts = Record<SideBetKey, number>;

export interface SideBetSettings {
  payouts: SideBetPayouts; // total-return multipliers (stake included)
  sevenRefund: number; // 0..1 stake fraction returned on Big/Small when card is 7
}

export interface SideBetLineSnapshot {
  key: SideBetKey;
  label: string;
  payout: number;
  stake: number;
  housePnLIfWins: number;
  houseEdge: number; // expected edge at current payout; negative = player edge
}

export interface SideBetSettledLine {
  key: SideBetKey;
  label: string;
  stake: number;
  won: boolean;
  push: boolean;
  returned: number;
  housePnL: number;
}

export interface SideBetRoundResult {
  roundId: number | string;
  lines: SideBetSettledLine[];
  totalStake: number;
  totalReturned: number;
  housePnL: number;
}

export interface SideBetSnapshot {
  available: boolean; // false in Live mode (35-market live tracker is shown instead)
  settings: SideBetSettings;
  stakes: SideBetStakes;
  totalStake: number;
  lines: SideBetLineSnapshot[];
  lastResult: SideBetRoundResult | null;
  dailyHousePnL: number;
  dailyTurnover: number;
  roundsSettled: number;
}

export interface SideStakes {
  Dragon: number;
  Tiger: number;
  Tie: number;
}

export type AuditReason =
  | 'Dragon lower'
  | 'Tiger lower'
  | 'Equal, so Tie'
  | 'Exposure gap (Dragon)'
  | 'Exposure gap (Tiger)'
  | 'Live bridge'
  | 'Imported CSV';

export interface BotDecision {
  side: Side;
  amount: number;
  reason: AuditReason;
  exposureBefore: number;
  exposureAfter: number;
}

export interface BotAuditEntry {
  id: string;
  timestamp: string;
  roundId: string | number;
  side: Side;
  amount: number;
  exposureBefore: number;
  exposureAfter: number;
  reason: string;
  verification: string;
}

export interface RoundExposureRecord {
  roundId: number | string;
  winner: Side | 'Unknown';
  peakExposure: number; // Max exposure without bot intervention
  finalExposure: number; // Exposure after bot intervention
  botBetTotal: number;
  tablePnL: number;
  houseAccountPnL: number;
  playersOnlyPnL: number; // Honest house P&L without bot
}

export interface RoundResult {
  roundId: number | string;
  dragonCard: PlayingCard;
  tigerCard: PlayingCard;
  winner: Side;
  totalTableStake: number;
  winnerTableStake: number;
  payoutMultiplier: number;
  tablePnL: number;
  houseAccountPnL: number;
  playersOnlyPnL: number;
  exposureWithoutBot: number;
  exposureWithBot: number;
  rngNonce: string;
}

export interface SideLiveRow {
  side: Side;
  payout: number;
  playerStake: number;
  botStake: number;
  totalStake: number;
  housePnLIfWins: number;
}

export type BotStatusKind = 'active' | 'armed' | 'off' | 'halted' | 'killed';

export type RankKey =
  | 'A'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | '10'
  | 'J'
  | 'Q'
  | 'K';

export type SideBetMarketKey =
  | 'dragon.even'
  | 'dragon.odd'
  | 'dragon.red'
  | 'dragon.black'
  | 'tiger.even'
  | 'tiger.odd'
  | 'tiger.red'
  | 'tiger.black'
  | 'pair'
  | `dragon.rank.${RankKey}`
  | `tiger.rank.${RankKey}`;

export type ExtendedSideBetMarketKey =
  | SideBetMarketKey
  | 'dragon.big'
  | 'dragon.small'
  | 'tiger.big'
  | 'tiger.small'
  | 'suitedTie';

export type SideBetRankTotals = Record<RankKey, number | null>;

export interface SideBetSideGroup {
  big?: number | null;
  small?: number | null;
  even: number | null;
  odd: number | null;
  red: number | null;
  black: number | null;
  ranks: SideBetRankTotals;
}

export interface SideBetTotals {
  dragon: SideBetSideGroup;
  tiger: SideBetSideGroup;
  pair: number | null;
  suitedTie?: number | null;
}

export type MarketAvailabilityStatus =
  | 'active'
  | 'missing_selector'
  | 'not_found'
  | 'hidden'
  | 'locked'
  | 'invalid_value'
  | 'stale';

export interface MarketAvailabilityEntry {
  available: boolean;
  status: MarketAvailabilityStatus;
  diagnostic?: string;
  selector?: string;
  payout?: number | null;
}

export type SideBetAvailability = Record<string, MarketAvailabilityEntry>;

export type SideBetMarketPayouts = Record<string, number | null>;

export interface SideBetSummary {
  mainTotal: number;
  sideBetTotal: number | null;
  dragonSideTotal: number | null;
  tigerSideTotal: number | null;
  pairTotal: number | null;
  suitedTieTotal?: number | null;
  dragonRanksTotal: number | null;
  tigerRanksTotal: number | null;
  availableMarketCount: number;
  totalMarketCount: number;
  timestamp: number | null;
  freshnessMs: number | null;
  stale: boolean;
}

export interface SideBetRoundRecord {
  roundId: number | string;
  timestamp: number;
  mainTotal: number;
  sideBetTotal: number | null;
  dragonSideTotal: number | null;
  tigerSideTotal: number | null;
  pairTotal: number | null;
  dragonRanksTotal: number | null;
  tigerRanksTotal: number | null;
  availableMarketCount: number;
  totals: SideBetTotals;
}

export type TotalsSourceMode = 'dom' | 'exposure_api' | 'emitter' | 'none';

export interface AutoSetupReport {
  timestamp: number;
  found: string[];
  missing: string[];
  readOk: boolean;
  readError: string[];
  sideDetectedCount: number;
  sideTotalCount: number;
  sideMissing: string[];
  totalsSource?: TotalsSourceMode;
  oddsOnlyDetected?: boolean;
  detectedOdds?: {
    Dragon?: number | null;
    Tiger?: number | null;
    Tie?: number | null;
  };
  mainFound: {
    timer: boolean;
    balance: boolean;
    dragon: boolean;
    tiger: boolean;
    tie: boolean;
    dragonBtn: boolean;
    tigerBtn: boolean;
    tieBtn: boolean;
    amountInput?: boolean;
    chips?: boolean;
    confirmBtn?: boolean;
  };
}

export interface LiveConnectionState {
  /** Last values read from the live table, also while Simulation is on screen. */
  timer: number;
  balance: number;
  origin: string;
  originValid: boolean;
  connected: boolean;
  stale: boolean;
  lastMessageAt: number | null;
  lastMessageAgeSec: number | null;
  running: boolean;
  dryRun: boolean;
  externalStatusText: string;
  externalRoundId: string;
  messageCount: number;
  settingsSynced: boolean;
  autoSetupReport: AutoSetupReport | null;
  totalsSource?: TotalsSourceMode;
  oddsOnlyDetected?: boolean;
  lastPongAt?: number | null;
  lastPingLatencyMs?: number | null;
}

export interface LiveWizardTelemetry {
  lastCoreChangeAt: number | null;
  dryRunRoundsCompleted: number;
  liveStarterCapActive: boolean;
  starterCapAmount: number;
  balanceVerificationError: string;
}

export interface SimulationSnapshot {
  mode: AppMode;
  roundId: number | string;
  phase: RoundPhase;
  timeRemaining: number;
  phaseDuration: number;
  simulatePlayers: boolean;
  botEnabled: boolean;
  killEngaged: boolean;
  dailyLossLimitHit: boolean;
  lowBalanceHalted: boolean;
  botStatusText: string;
  botStatusKind: BotStatusKind;
  botBalance: number;
  startingBotBalance: number;
  playerStakes: SideStakes;
  botStakes: SideStakes;
  totalStakes: SideStakes;
  totalTableStake: number;
  currentExposure: number;
  peakExposureThisRound: number;
  botBetThisRound: number;
  botBetsCountThisRound: number;
  remainingBotBudgetThisRound: number;
  plannedBet: BotDecision | null;
  dailyTablePnL: number;
  dailyHouseAccountPnL: number;
  dailyPlayersOnlyPnL: number;
  dailyCombinedHousePnL: number;
  dailyLossUsed: number;
  cumulativeExposureWithoutBot: number;
  cumulativeExposureWithBot: number;
  settings: SimulationSettings;
  rows: SideLiveRow[];
  lastResult: RoundResult | null;
  lastLiveResult: RoundResult | null;
  auditLog: BotAuditEntry[];
  exposureHistory: RoundExposureRecord[];
  lastPlayerBetFeed: string;
  live: LiveConnectionState;
  liveWizard: LiveWizardTelemetry;
  liveCards: { dragon: PlayingCard | null; tiger: PlayingCard | null };
  sideBetTotals: SideBetTotals;
  sideBetAvailability: SideBetAvailability;
  sideBetPayouts: SideBetMarketPayouts;
  sideBetSummary: SideBetSummary;
  sideBetHistory: SideBetRoundRecord[];
  sideBets: SideBetSnapshot;
}
