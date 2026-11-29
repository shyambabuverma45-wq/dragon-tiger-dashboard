import assert from 'node:assert/strict';
import test from 'node:test';

import type {SimulationSettings} from '../types.ts';
import {
  decideBet,
  DragonTigerEngine,
  parseCsvRow,
  parseTotalsBefore,
} from './DragonTigerEngine.ts';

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

test('exposure strategy places optional Tie bet when gap <= threshold and tieBetOnEqual is enabled', () => {
  const tieDecision = decideBet(
    {Dragon: 500, Tiger: 510, Tie: 0},
    makeSettings({
      strategy: 'exposure',
      threshold: 50,
      tieBetOnEqual: true,
      tieBetAmount: 40,
      maxTieBet: 100,
    }),
    10000
  );
  assert.ok(tieDecision);
  assert.equal(tieDecision.side, 'Tie');
  assert.equal(tieDecision.amount, 40);
  assert.equal(tieDecision.reason, 'Equal, so Tie');
});

test('RFC-4180 CSV parser & userscript v3.3.0 7-column CSV import with commas inside quotes', () => {
  const row = parseCsvRow(
    '"12:34:56","R-42","Tiger","500","Exposure gap (Tiger)","D:1200 / T:400 / Tie:50","Accepted (Bal 1000->900, Tiger 400->500)"'
  );
  assert.equal(row.length, 7);
  assert.equal(row[6], 'Accepted (Bal 1000->900, Tiger 400->500)');

  const parsedTotals = parseTotalsBefore(row[5]);
  assert.deepEqual(parsedTotals, {Dragon: 1200, Tiger: 400, Tie: 50});

  const engine = new DragonTigerEngine();
  const csv = [
    '"time","roundId","side","amount","reason","totalsBefore","verification"',
    '"12:34:56","R-42","Tiger","500","Dragon>Tiger gap","D:1200 / T:400 / Tie:50","Accepted (Bal 1000->900, Tiger 400->500)"',
  ].join('\n');

  const res = engine.importManualData(csv);
  assert.equal(res.ok, true);

  const snap = engine.getSnapshot();
  assert.equal(snap.auditLog.length, 1);
  assert.equal(snap.auditLog[0].roundId, 'R-42');
  assert.equal(snap.auditLog[0].side, 'Tiger');
  assert.equal(snap.auditLog[0].amount, 500);
  assert.equal(snap.auditLog[0].exposureBefore, 800);
  assert.equal(snap.auditLog[0].exposureAfter, 300);
  assert.equal(snap.auditLog[0].reason, 'Dragon>Tiger gap');
  assert.equal(
    snap.auditLog[0].verification,
    'Accepted (Bal 1000->900, Tiger 400->500)'
  );
});

test('Live state roundId rollover records exposureHistory and resets round bet counters', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');

  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'LIVE-100',
      timer: 12,
      balance: 5000,
      dragonTotal: 1000,
      tigerTotal: 200,
      tieTotal: 50,
      running: true,
      dryRun: true,
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'bet',
      roundId: 'LIVE-100',
      side: 'Tiger',
      amount: 400,
      reason: 'Tiger lower',
      verification: 'DRY-RUN',
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'LIVE-100',
      timer: 4,
      balance: 5000,
      dragonTotal: 1000,
      tigerTotal: 600,
      tieTotal: 50,
      running: true,
      dryRun: true,
    })
  );

  let snap = engine.getSnapshot();
  assert.equal(snap.roundId, 'LIVE-100');
  assert.equal(snap.botBetThisRound, 400);
  assert.equal(snap.botBetsCountThisRound, 1);
  assert.equal(snap.exposureHistory.length, 0);

  // Rollover to LIVE-101
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'LIVE-101',
      timer: 28,
      balance: 5000,
      dragonTotal: 100,
      tigerTotal: 100,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );

  snap = engine.getSnapshot();
  assert.equal(snap.roundId, 'LIVE-101');
  assert.equal(snap.botBetThisRound, 0);
  assert.equal(snap.botBetsCountThisRound, 0);
  assert.equal(snap.exposureHistory.length, 1);
  assert.equal(snap.exposureHistory[0].roundId, 'LIVE-100');
  assert.equal(snap.exposureHistory[0].peakExposure, 800);
  assert.equal(snap.exposureHistory[0].finalExposure, 400);
  assert.equal(snap.exposureHistory[0].botBetTotal, 400);
});
