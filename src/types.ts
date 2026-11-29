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
  winner: Side;
  peakExposure: number; // Max exposure without bot intervention
  finalExposure: number; // Exposure after bot intervention
  botBetTotal: number;
  tablePnL: number;
  houseAccountPnL: number;
  playersOnlyPnL: number; // Honest house P&L without bot
}

export interface RoundResult {
  roundId: number;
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

export interface LiveConnectionState {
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
  dailyLossUsed: number;
  cumulativeExposureWithoutBot: number;
  cumulativeExposureWithBot: number;
  settings: SimulationSettings;
  rows: SideLiveRow[];
  lastResult: RoundResult | null;
  auditLog: BotAuditEntry[];
  exposureHistory: RoundExposureRecord[];
  lastPlayerBetFeed: string;
  live: LiveConnectionState;
}
