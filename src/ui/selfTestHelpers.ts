import {decideBet} from '../engine/DragonTigerEngine.ts';
import type {PlayingCard, SimulationSettings, Suit} from '../types.ts';

export const ROUND_DURATION_SEC = 30;
const SUITS: readonly Suit[] = ['♠', '♥', '♦', '♣'];
const RANK_LABELS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'] as const;

export interface SelfTestSettings {
  strategy: 'lowest' | 'exposure';
  threshold: number;
  fixedBet: number;
  betStep: number;
  maxBetPerRound: number;
  maxBetsPerRound: number;
  lastNSeconds: number;
  payoutDragon: number;
  payoutTiger: number;
}

export function createDefaultSelfTestSettings(): SelfTestSettings {
  return {
    strategy: 'lowest',
    threshold: 0,
    fixedBet: 0,
    betStep: 1,
    maxBetPerRound: 1200,
    maxBetsPerRound: 1,
    lastNSeconds: 8,
    payoutDragon: 2,
    payoutTiger: 2,
  };
}

export function randomCard(): PlayingCard {
  const rank = 1 + Math.floor(Math.random() * 13);
  const suit = SUITS[Math.floor(Math.random() * SUITS.length)];
  return {rank, label: RANK_LABELS[rank - 1], suit};
}

export function applySelfTestSettings(
  target: SelfTestSettings,
  p: Record<string, unknown>
): void {
  if (p.strategy === 'lowest' || p.strategy === 'exposure') target.strategy = p.strategy;
  if (typeof p.threshold === 'number' && Number.isFinite(p.threshold) && p.threshold >= 0) {
    target.threshold = p.threshold;
  }
  if (typeof p.fixedBet === 'number' && Number.isFinite(p.fixedBet) && p.fixedBet >= 0) {
    target.fixedBet = p.fixedBet;
  }
  if (typeof p.betStep === 'number' && Number.isFinite(p.betStep) && p.betStep > 0) {
    target.betStep = p.betStep;
  }
  if (
    typeof p.maxBetPerRound === 'number' &&
    Number.isFinite(p.maxBetPerRound) &&
    p.maxBetPerRound > 0
  ) {
    target.maxBetPerRound = p.maxBetPerRound;
  }
  if (
    typeof p.maxBetsPerRound === 'number' &&
    Number.isFinite(p.maxBetsPerRound) &&
    p.maxBetsPerRound >= 1
  ) {
    target.maxBetsPerRound = Math.round(p.maxBetsPerRound);
  }
  if (
    typeof p.lastNSeconds === 'number' &&
    Number.isFinite(p.lastNSeconds) &&
    p.lastNSeconds >= 1
  ) {
    target.lastNSeconds = Math.min(
      ROUND_DURATION_SEC,
      Math.max(1, Math.round(p.lastNSeconds))
    );
  }
  if (
    typeof p.payoutDragon === 'number' &&
    Number.isFinite(p.payoutDragon) &&
    p.payoutDragon > 0
  ) {
    target.payoutDragon = p.payoutDragon;
  }
  if (
    typeof p.payoutTiger === 'number' &&
    Number.isFinite(p.payoutTiger) &&
    p.payoutTiger > 0
  ) {
    target.payoutTiger = p.payoutTiger;
  }
}

export function pickSelfTestBet(
  totals: {Dragon: number; Tiger: number; Tie: number},
  s: SelfTestSettings,
  roundSpent: number,
  balance = 10000
): {side: 'Dragon' | 'Tiger'; amount: number} | null {
  const remaining = Math.max(0, s.maxBetPerRound - roundSpent);
  const simConfig: Pick<SimulationSettings, 'payouts' | 'safety'> = {
    payouts: {Dragon: s.payoutDragon, Tiger: s.payoutTiger, Tie: 9},
    safety: {
      strategy: s.strategy,
      threshold: s.threshold,
      fixedBet: s.fixedBet,
      betStep: s.betStep,
      maxBetPerRound: s.maxBetPerRound,
      maxBetsPerRound: s.maxBetsPerRound,
      maxDailyLoss: 2500,
      lastNSeconds: s.lastNSeconds,
      minBalance: 0,
      dtTieRefund: 0.5,
      tieBetOnEqual: false,
      tieBetAmount: 0,
      maxTieBet: 0,
    },
  };
  const decision = decideBet(totals, simConfig, balance, remaining);
  if (!decision || (decision.side !== 'Dragon' && decision.side !== 'Tiger')) {
    return null;
  }
  return {side: decision.side, amount: decision.amount};
}

export function evaluateSelfTestRoundHedge(
  totals: {Dragon: number; Tiger: number; Tie: number},
  timer: number,
  betsThisRound: number,
  roundSpent: number,
  s: SelfTestSettings,
  balance = 10000
): {side: 'Dragon' | 'Tiger'; amount: number} | null {
  if (timer > s.lastNSeconds || timer <= 0) return null;
  if (betsThisRound >= Math.max(1, s.maxBetsPerRound)) return null;
  return pickSelfTestBet(totals, s, roundSpent, balance);
}
