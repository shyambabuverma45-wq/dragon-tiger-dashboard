import assert from 'node:assert/strict';
import test from 'node:test';

import type {SimulationSettings} from '../types.ts';
import {decideBet} from './DragonTigerEngine.ts';

function makeSettings(
  overrides?: Partial<SimulationSettings['safety']>,
  payoutOverrides?: Partial<SimulationSettings['payouts']>
): Pick<SimulationSettings, 'payouts' | 'safety'> {
  return {
    payouts: {
      Dragon: 2,
      Tiger: 2,
      Tie: 9,
      ...payoutOverrides,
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
      ...overrides,
    },
  };
}

test('equal totals: skips by default and bets Tie when tieBetOnEqual is enabled', () => {
  const skipped = decideBet(
    {Dragon: 500, Tiger: 500, Tie: 50},
    makeSettings({tieBetOnEqual: false}),
    10000
  );
  assert.equal(skipped, null);

  const tieBet = decideBet(
    {Dragon: 500, Tiger: 500, Tie: 50},
    makeSettings({tieBetOnEqual: true, tieBetAmount: 75, maxTieBet: 200}),
    10000
  );
  assert.ok(tieBet);
  assert.equal(tieBet.side, 'Tie');
  assert.equal(tieBet.amount, 75);
  assert.equal(tieBet.reason, 'Equal, so Tie');
});

test('lowest-side: chooses lower of Dragon or Tiger with exact difference', () => {
  const dLower = decideBet(
    {Dragon: 200, Tiger: 650, Tie: 0},
    makeSettings(),
    10000
  );
  assert.ok(dLower);
  assert.equal(dLower.side, 'Dragon');
  assert.equal(dLower.amount, 450);
  assert.equal(dLower.reason, 'Dragon lower');
  assert.equal(dLower.exposureBefore, 450);
  assert.equal(dLower.exposureAfter, 0);

  const tLower = decideBet(
    {Dragon: 900, Tiger: 300, Tie: 0},
    makeSettings(),
    10000
  );
  assert.ok(tLower);
  assert.equal(tLower.side, 'Tiger');
  assert.equal(tLower.amount, 600);
  assert.equal(tLower.reason, 'Tiger lower');
});

test('fixedBet: uses fixedBet amount when > 0', () => {
  const decision = decideBet(
    {Dragon: 100, Tiger: 700, Tie: 0},
    makeSettings({fixedBet: 150}),
    10000
  );
  assert.ok(decision);
  assert.equal(decision.side, 'Dragon');
  assert.equal(decision.amount, 150);
  assert.equal(decision.exposureBefore, 600);
  assert.equal(decision.exposureAfter, 450);
});

test('cap by maxBet: caps bet at maxBetPerRound', () => {
  const decision = decideBet(
    {Dragon: 100, Tiger: 2500, Tie: 0},
    makeSettings({maxBetPerRound: 800}),
    10000
  );
  assert.ok(decision);
  assert.equal(decision.side, 'Dragon');
  assert.equal(decision.amount, 800);
  assert.equal(decision.exposureAfter, 1600);
});

test('cap by balance: respects (balance - minBalance) and halts at minBalance', () => {
  const capped = decideBet(
    {Dragon: 0, Tiger: 1000, Tie: 0},
    makeSettings({minBalance: 500, maxBetPerRound: 1200}),
    820
  );
  assert.ok(capped);
  assert.equal(capped.amount, 320);

  const halted = decideBet(
    {Dragon: 0, Tiger: 1000, Tie: 0},
    makeSettings({minBalance: 500}),
    500
  );
  assert.equal(halted, null);
});

test('betStep rounding: rounds down to step and skips if amount < betStep', () => {
  const rounded = decideBet(
    {Dragon: 100, Tiger: 345, Tie: 0},
    makeSettings({betStep: 50}),
    10000
  );
  assert.ok(rounded);
  assert.equal(rounded.amount, 200);

  const tooSmall = decideBet(
    {Dragon: 100, Tiger: 140, Tie: 0},
    makeSettings({betStep: 50}),
    10000
  );
  assert.equal(tooSmall, null);
});

test('payout 1.9 case: exposure strategy sizes bet by gap / payoutOfSide', () => {
  // D=200, T=100, Tie=0, pD=1.9, pT=1.9
  // pool=300, netD = 300 - 380 = -80, netT = 300 - 190 = +110, gap = 190
  // higher net is Tiger -> bet 190 / 1.9 = 100 on Tiger -> gapAfter = 0
  const decision = decideBet(
    {Dragon: 200, Tiger: 100, Tie: 0},
    makeSettings({strategy: 'exposure'}, {Dragon: 1.9, Tiger: 1.9}),
    10000
  );
  assert.ok(decision);
  assert.equal(decision.side, 'Tiger');
  assert.equal(decision.amount, 100);
  assert.equal(decision.exposureBefore, 190);
  assert.equal(decision.exposureAfter, 0);
});

test('exposure gap shrink check: skips bet when oversized fixedBet would increase gap', () => {
  // D=200, T=100, pD=1.9, pT=1.9 -> gap=190.
  // Betting fixedBet=500 on Tiger makes T=600 -> netD=800-380=420, netT=800-1140=-340 -> gapAfter=760 > 190!
  const rejected = decideBet(
    {Dragon: 200, Tiger: 100, Tie: 0},
    makeSettings({strategy: 'exposure', fixedBet: 500}, {Dragon: 1.9, Tiger: 1.9}),
    10000
  );
  assert.equal(rejected, null);
});
