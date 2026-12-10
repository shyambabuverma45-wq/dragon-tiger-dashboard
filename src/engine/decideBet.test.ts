import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import type {SimulationSettings} from '../types.ts';
import {
  applySelfTestSettings,
  createDefaultSelfTestSettings,
  evaluateSelfTestRoundHedge,
} from '../ui/selfTestHelpers.ts';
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

test('Live round settlement: Dragon rank > Tiger rank resolves Dragon win and updates daily P&L', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');

  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'L-1',
      timer: 10,
      balance: 10000,
      dragonTotal: 500,
      tigerTotal: 200,
      tieTotal: 50,
      running: true,
      dryRun: true,
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'bet',
      roundId: 'L-1',
      side: 'Tiger',
      amount: 300,
      reason: 'Tiger lower',
      verification: 'dry-run',
    })
  );
  // Deal cards in last 3s (Dragon K=13 > Tiger 4=4)
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'L-1',
      timer: 2,
      balance: 10000,
      dragonTotal: 500,
      tigerTotal: 500,
      tieTotal: 50,
      running: true,
      dryRun: true,
      dragonCard: {rank: 13, suit: '♠'},
      tigerCard: {rank: 4, suit: '♥'},
    })
  );
  // Even if a final tick omits/nulls cards before rollover, lastLiveCards preserves them
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'L-1',
      timer: 0,
      balance: 10000,
      dragonTotal: 500,
      tigerTotal: 500,
      tieTotal: 50,
      running: true,
      dryRun: true,
      dragonCard: null,
      tigerCard: null,
    })
  );

  // Rollover to L-2
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'L-2',
      timer: 30,
      balance: 10000,
      dragonTotal: 0,
      tigerTotal: 0,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );

  const snap = engine.getSnapshot();
  assert.equal(snap.exposureHistory.length, 1);
  const rec = snap.exposureHistory[0];
  // Table pool = 1050, return = 2*500 = 1000 => +50
  // Bot staked 300 on Tiger (lost) => -300
  // Players staked D:500, T:200, Tie:50 (pool 750), return = 1000 => -250
  assert.equal(rec.winner, 'Dragon');
  assert.equal(rec.tablePnL, 50);
  assert.equal(rec.houseAccountPnL, -300);
  assert.equal(rec.playersOnlyPnL, -250);
  assert.equal(snap.dailyTablePnL, 50);
  assert.equal(snap.dailyHouseAccountPnL, -300);
  assert.equal(snap.dailyPlayersOnlyPnL, -250);
  assert.ok(snap.lastLiveResult);
  assert.equal(snap.lastLiveResult.winner, 'Dragon');
  assert.equal(snap.lastLiveResult.roundId, 'L-1');
  assert.equal(snap.liveCards.dragon, null);
  assert.equal(snap.liveCards.tiger, null);
});

test('Live round settlement: equal rank resolves Tie with dtTieRefund P&L', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');
  engine.updateSafety({dtTieRefund: 0.5});

  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'T-1',
      timer: 10,
      balance: 10000,
      dragonTotal: 400,
      tigerTotal: 200,
      tieTotal: 10,
      running: true,
      dryRun: true,
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'bet',
      roundId: 'T-1',
      side: 'Tiger',
      amount: 200,
      reason: 'Tiger lower',
      verification: 'dry-run',
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'T-1',
      timer: 2,
      balance: 10000,
      dragonTotal: 400,
      tigerTotal: 400,
      tieTotal: 10,
      running: true,
      dryRun: true,
      dragonCard: {rank: 7, suit: '♠'},
      tigerCard: {rank: 7, suit: '♦'},
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'T-2',
      timer: 30,
      balance: 10000,
      dragonTotal: 0,
      tigerTotal: 0,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );

  const snap = engine.getSnapshot();
  const rec = snap.exposureHistory[0];
  // Table: pool 810, return = 9*10 + 0.5*(400+400) = 90 + 400 = 490 => tablePnL = +320
  // Bot: staked T:200, return = 0.5*200 = 100 => houseAccountPnL = -100
  // Players: pool 610 (D:400, T:200, Tie:10), return = 9*10 + 0.5*(400+200) = 390 => playersOnlyPnL = +220
  assert.equal(rec.winner, 'Tie');
  assert.equal(rec.tablePnL, 320);
  assert.equal(rec.houseAccountPnL, -100);
  assert.equal(rec.playersOnlyPnL, 220);
  assert.equal(snap.dailyTablePnL, 320);
  assert.equal(snap.dailyHouseAccountPnL, -100);
  assert.equal(snap.dailyPlayersOnlyPnL, 220);
});

test('Live round settlement: missing cards record Unknown with 0 P&L and leave daily totals unchanged', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');

  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'U-1',
      timer: 10,
      balance: 10000,
      dragonTotal: 600,
      tigerTotal: 100,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'U-2',
      timer: 30,
      balance: 10000,
      dragonTotal: 50,
      tigerTotal: 50,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );

  const snap = engine.getSnapshot();
  assert.equal(snap.exposureHistory.length, 1);
  const rec = snap.exposureHistory[0];
  assert.equal(rec.winner, 'Unknown');
  assert.equal(rec.tablePnL, 0);
  assert.equal(rec.houseAccountPnL, 0);
  assert.equal(rec.playersOnlyPnL, 0);
  assert.equal(snap.dailyTablePnL, 0);
  assert.equal(snap.dailyHouseAccountPnL, 0);
  assert.equal(snap.dailyPlayersOnlyPnL, 0);
  assert.equal(snap.lastLiveResult, null);
});

test('Live round settlement: hitting maxDailyLoss halts bot in Live mode', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');
  engine.updateSafety({maxDailyLoss: 500});

  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DL-1',
      timer: 2,
      balance: 10000,
      dragonTotal: 800,
      tigerTotal: 100,
      tieTotal: 0,
      running: true,
      dryRun: true,
      dragonCard: {rank: 12, suit: '♣'},
      tigerCard: {rank: 3, suit: '♥'},
    })
  );
  // Rollover: playersOnlyPnL = 900 - 2*800 = -700 (daily loss 700 >= maxDailyLoss 500)
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DL-2',
      timer: 30,
      balance: 10000,
      dragonTotal: 100,
      tigerTotal: 100,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );

  let snap = engine.getSnapshot();
  assert.equal(snap.dailyPlayersOnlyPnL, -700);
  assert.equal(snap.dailyLossLimitHit, true);
  assert.equal(snap.botEnabled, false);
  assert.equal(snap.botStatusKind, 'halted');

  // Subsequent running=true feed state must NOT re-enable the halted bot
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DL-2',
      timer: 28,
      balance: 10000,
      dragonTotal: 100,
      tigerTotal: 100,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.dailyLossLimitHit, true);
  assert.equal(snap.botEnabled, false);
  assert.equal(snap.botStatusKind, 'halted');
});

test('Self-test settings: gap <= threshold does NOT place a bet', () => {
  const s = createDefaultSelfTestSettings();
  applySelfTestSettings(s, {strategy: 'lowest', threshold: 200});

  const skipped = evaluateSelfTestRoundHedge(
    {Dragon: 500, Tiger: 350, Tie: 0}, // gap = 150 <= 200
    6,
    0,
    0,
    s
  );
  assert.equal(skipped, null);

  const exactThreshold = evaluateSelfTestRoundHedge(
    {Dragon: 500, Tiger: 300, Tie: 0}, // gap = 200 <= 200
    6,
    0,
    0,
    s
  );
  assert.equal(exactThreshold, null);

  const placed = evaluateSelfTestRoundHedge(
    {Dragon: 500, Tiger: 250, Tie: 0}, // gap = 250 > 200
    6,
    0,
    0,
    s
  );
  assert.deepEqual(placed, {side: 'Tiger', amount: 250});
});

test('Self-test settings: before lastNSeconds (timer > lastNSeconds) does NOT place a bet', () => {
  const s = createDefaultSelfTestSettings();
  applySelfTestSettings(s, {lastNSeconds: 8, threshold: 50});

  assert.equal(
    evaluateSelfTestRoundHedge({Dragon: 900, Tiger: 200, Tie: 0}, 15, 0, 0, s),
    null
  );
  assert.equal(
    evaluateSelfTestRoundHedge({Dragon: 900, Tiger: 200, Tie: 0}, 9, 0, 0, s),
    null
  );
  assert.deepEqual(
    evaluateSelfTestRoundHedge({Dragon: 900, Tiger: 200, Tie: 0}, 8, 0, 0, s),
    {side: 'Tiger', amount: 700}
  );
});

test('Self-test settings: betStep rounding and maxBetPerRound cap work together', () => {
  const s = createDefaultSelfTestSettings();
  applySelfTestSettings(s, {
    strategy: 'lowest',
    threshold: 0,
    betStep: 50,
    maxBetPerRound: 400,
    lastNSeconds: 10,
  });

  // Gap = 275 -> rounded down to multiple of 50 => 250
  const stepped = evaluateSelfTestRoundHedge(
    {Dragon: 475, Tiger: 200, Tie: 0},
    5,
    0,
    0,
    s
  );
  assert.deepEqual(stepped, {side: 'Tiger', amount: 250});

  // Gap = 990 -> capped at maxBetPerRound 400, multiple of 50 => 400
  const capped = evaluateSelfTestRoundHedge(
    {Dragon: 1190, Tiger: 200, Tie: 0},
    5,
    0,
    0,
    s
  );
  assert.deepEqual(capped, {side: 'Tiger', amount: 400});

  // Gap = 40 < betStep (50) -> null
  assert.equal(
    evaluateSelfTestRoundHedge({Dragon: 240, Tiger: 200, Tie: 0}, 5, 0, 0, s),
    null
  );
});

test('Self-test settings: maxBetsPerRound = 1 places at most 1 bet per round', () => {
  const s = createDefaultSelfTestSettings();
  applySelfTestSettings(s, {maxBetsPerRound: 1, lastNSeconds: 8});

  const first = evaluateSelfTestRoundHedge(
    {Dragon: 600, Tiger: 200, Tie: 0},
    7,
    0,
    0,
    s
  );
  assert.deepEqual(first, {side: 'Tiger', amount: 400});

  const second = evaluateSelfTestRoundHedge(
    {Dragon: 900, Tiger: 600, Tie: 0},
    4,
    1,
    400,
    s
  );
  assert.equal(second, null);
});

test('Live bet dedupe & pending-bet reconciliation: duplicate roundId+side+amount+time is ignored and state never double-counts', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');

  // Initial state: D=600, T=200
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DEDUPE-1',
      timer: 8,
      balance: 10000,
      dragonTotal: 600,
      tigerTotal: 200,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );

  // First bet message arrives BEFORE state reflects it -> provisionally adds 200 to Tiger (total=400)
  const betPayload = {
    type: 'bet',
    roundId: 'DEDUPE-1',
    side: 'Tiger',
    amount: 200,
    time: '08:30:01',
    reason: 'self-test hedge',
    verification: 'dry-run',
  };
  engine.importManualData(JSON.stringify(betPayload));

  let snap = engine.getSnapshot();
  assert.equal(snap.auditLog.length, 1);
  assert.equal(snap.botBetThisRound, 200);
  assert.equal(snap.botBetsCountThisRound, 1);
  assert.equal(snap.totalStakes.Tiger, 400);

  // Exact duplicate bet message (same roundId + side + amount + time) must be ignored
  engine.importManualData(JSON.stringify(betPayload));
  snap = engine.getSnapshot();
  assert.equal(snap.auditLog.length, 1);
  assert.equal(snap.botBetThisRound, 200);
  assert.equal(snap.botBetsCountThisRound, 1);
  assert.equal(snap.totalStakes.Tiger, 400);

  // Intermediate state that has NOT yet reflected the bet keeps provisional 400
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DEDUPE-1',
      timer: 7,
      balance: 10000,
      dragonTotal: 600,
      tigerTotal: 200,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.totalStakes.Tiger, 400);

  // Subsequent state that DOES reflect the bet (tigerTotal = 400) resolves pending bet without double-counting to 600
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DEDUPE-1',
      timer: 6,
      balance: 10000,
      dragonTotal: 600,
      tigerTotal: 400,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.totalStakes.Tiger, 400);
  assert.equal(snap.botBetThisRound, 200);

  // A second distinct bet with identical amount but DIFFERENT time is accepted and not double-counted
  engine.importManualData(
    JSON.stringify({
      type: 'bet',
      roundId: 'DEDUPE-1',
      side: 'Tiger',
      amount: 200,
      time: '08:30:05',
      reason: 'self-test hedge',
      verification: 'dry-run',
    })
  );
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'DEDUPE-1',
      timer: 5,
      balance: 10000,
      dragonTotal: 600,
      tigerTotal: 600,
      tieTotal: 0,
      running: true,
      dryRun: true,
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.auditLog.length, 2);
  assert.equal(snap.botBetThisRound, 400);
  assert.equal(snap.botBetsCountThisRound, 2);
  assert.equal(snap.totalStakes.Tiger, 600);
});

const userscriptPath = new URL('../../public/hbb-mobile.user.js', import.meta.url);
const userscriptMod: {exports: Record<string, unknown>} = {exports: {}};
new Function('module', 'exports', readFileSync(userscriptPath, 'utf8'))(
  userscriptMod,
  userscriptMod.exports
);
const userscriptCore = userscriptMod.exports as {
  parseCard: (el: unknown) => {rank: number; suit?: string} | null;
  parsePayout: (text: unknown) => number | null;
  SIDE_BET_MARKET_KEYS: string[];
  createSideBetSelectorConfig: () => Array<{
    key: string;
    group: string;
    label: string;
    selector: string;
    payoutSelector: string;
    verified: boolean;
  }>;
  isMarketElementAvailable: (
    el: unknown,
    win?: unknown
  ) => {available: boolean; status: string; diagnostic: string};
  readSideBets: (
    selectorConfig: unknown,
    doc: unknown,
    win?: unknown
  ) => {
    totals: {
      dragon: {
        even: number | null;
        odd: number | null;
        red: number | null;
        black: number | null;
        ranks: Record<string, number | null>;
      };
      tiger: {
        even: number | null;
        odd: number | null;
        red: number | null;
        black: number | null;
        ranks: Record<string, number | null>;
      };
      pair: number | null;
    };
    availability: Record<
      string,
      {available: boolean; status: string; diagnostic: string; payout: number | null}
    >;
    payouts: Record<string, number | null>;
    availableCount: number;
    totalCount: number;
    diagnostics: string[];
  };
};

test('hbb-mobile.user.js parseCard parses text, attributes, filenames, classes, and rejects invalid inputs', () => {
  const {parseCard} = userscriptCore;

  // Text content
  assert.deepEqual(parseCard({textContent: 'K♠'}), {rank: 13, suit: '♠'});
  assert.deepEqual(parseCard({textContent: '10 of hearts'}), {rank: 10, suit: '♥'});
  assert.deepEqual(parseCard({textContent: 'J'}), {rank: 11}); // suit omitted when absent

  // aria-label & child img alt
  assert.deepEqual(
    parseCard({
      textContent: '',
      getAttribute: (name: string) => (name === 'aria-label' ? 'Queen of Spades' : null),
    }),
    {rank: 12, suit: '♠'}
  );
  assert.deepEqual(
    parseCard({
      textContent: '',
      children: [{tagName: 'IMG', alt: 'Ace of Clubs', src: 'assets/card_back.png'}],
    }),
    {rank: 1, suit: '♣'}
  );

  // img src & background-image filenames
  assert.deepEqual(
    parseCard({
      textContent: '',
      children: [{tagName: 'IMG', src: 'assets/K_spades.png'}],
    }),
    {rank: 13, suit: '♠'}
  );
  assert.deepEqual(
    parseCard({
      textContent: '',
      src: '10H.svg',
    }),
    {rank: 10, suit: '♥'}
  );
  assert.deepEqual(
    parseCard({
      textContent: '',
      style: {backgroundImage: 'url("/cards/queen_of_hearts.png")'},
    }),
    {rank: 12, suit: '♥'}
  );

  // class names
  assert.deepEqual(
    parseCard({
      textContent: '',
      className: 'rank-7 suit-diamonds',
    }),
    {rank: 7, suit: '♦'}
  );
  assert.deepEqual(
    parseCard({
      textContent: '',
      className: 'card-K',
    }),
    {rank: 13}
  );

  // Invalid inputs must return null (never guess)
  assert.equal(parseCard(null), null);
  assert.equal(parseCard({textContent: '?'}), null);
  assert.equal(parseCard({textContent: 'Joker'}), null);
  assert.equal(parseCard({textContent: '1'}), null);
  assert.equal(parseCard({textContent: '', className: 'p-2 gap-4'}), null);
  assert.equal(parseCard({textContent: '10s'}), null);
});

test('Side Bet selector config covers all 35 markets unverified by default and readSideBets handles missing/hidden/locked/dynamic DOM updates', () => {
  const {createSideBetSelectorConfig, readSideBets, SIDE_BET_MARKET_KEYS} = userscriptCore;
  assert.equal(SIDE_BET_MARKET_KEYS.length, 35);

  const defaults = createSideBetSelectorConfig();
  assert.equal(defaults.length, 35);
  assert.equal(defaults.every((d) => d.selector === '' && d.verified === false), true);

  // Scenario 7: Missing selectors must stay null (never 0)
  const emptyRead = readSideBets(defaults, {querySelector: () => null});
  assert.equal(emptyRead.availableCount, 0);
  assert.equal(emptyRead.totalCount, 35);
  assert.equal(emptyRead.totals.dragon.even, null);
  assert.equal(emptyRead.totals.tiger.red, null);
  assert.equal(emptyRead.totals.pair, null);
  assert.equal(emptyRead.totals.dragon.ranks.A, null);
  assert.equal(emptyRead.availability['dragon.even'].status, 'missing_selector');
  assert.equal(emptyRead.availability['dragon.even'].available, false);

  // Scenario 6: Dynamic DOM updates & rejection of hidden/locked/disabled elements
  const domState: Record<string, unknown> = {
    '.d-even': {textContent: '1.2k'},
    '.d-odd': {textContent: '350', style: {display: 'none'}}, // hidden -> rejected
    '.d-red': {textContent: '500', className: 'bet-spot locked'}, // locked -> rejected
    '.t-black': {textContent: '840'},
    '.pair-box': {textContent: '215'},
    '.pair-pay': {textContent: '11:1'},
    '.d-rank-a': {textContent: '125'},
    '.t-rank-k': {textContent: '410'},
    '.t-rank-q': {textContent: '90', disabled: true}, // disabled -> rejected
  };
  const mockDoc = {
    querySelector: (sel: string) => domState[sel] ?? null,
  };
  const cfg = {
    selectors: {
      'dragon.even': '.d-even',
      'dragon.odd': '.d-odd',
      'dragon.red': '.d-red',
      'tiger.black': '.t-black',
      pair: '.pair-box',
      'dragon.rank.A': '.d-rank-a',
      'tiger.rank.K': '.t-rank-k',
      'tiger.rank.Q': '.t-rank-q',
      'tiger.rank.J': '.non-existent',
    },
    payoutSelectors: {
      pair: '.pair-pay',
    },
  };

  const firstRead = readSideBets(cfg, mockDoc);
  assert.equal(firstRead.availableCount, 5);
  assert.equal(firstRead.totals.dragon.even, 1200);
  assert.equal(firstRead.totals.dragon.odd, null);
  assert.equal(firstRead.availability['dragon.odd'].status, 'hidden');
  assert.equal(firstRead.totals.dragon.red, null);
  assert.equal(firstRead.availability['dragon.red'].status, 'locked');
  assert.equal(firstRead.totals.tiger.black, 840);
  assert.equal(firstRead.totals.pair, 215);
  assert.equal(firstRead.payouts.pair, 12);
  assert.equal(firstRead.totals.dragon.ranks.A, 125);
  assert.equal(firstRead.totals.tiger.ranks.K, 410);
  assert.equal(firstRead.totals.tiger.ranks.Q, null);
  assert.equal(firstRead.availability['tiger.rank.Q'].status, 'locked');
  assert.equal(firstRead.availability['tiger.rank.J'].status, 'not_found');

  // Simulate dynamic DOM mutation replacing old totals
  domState['.d-even'] = {textContent: '1,950'};
  domState['.pair-box'] = {textContent: '300'};
  const secondRead = readSideBets(cfg, mockDoc);
  assert.equal(secondRead.totals.dragon.even, 1950);
  assert.equal(secondRead.totals.pair, 300);
});

test('Side Bet engine integration: Dragon/Tiger/Pair/Rank A-K totals, main market preservation, rollover history, duplicate prevention, stale & reconnection', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');

  const now = Date.now();
  // Scenarios 1, 2, 3, 4, 11: Dragon/Tiger Side Bet totals, Pair, Rank A-K + Main Market Totals
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      timestamp: now,
      roundId: 'SB-100',
      timer: 15,
      balance: 9500,
      dragonTotal: 1500,
      tigerTotal: 900,
      tieTotal: 150,
      running: true,
      dryRun: true,
      sideBetTotals: {
        dragon: {
          even: 300,
          odd: 200,
          red: 150,
          black: 100,
          ranks: {A: 50, K: 120},
        },
        tiger: {
          even: 250,
          odd: 175,
          red: 125,
          black: 90,
          ranks: {'7': 80, Q: 45},
        },
        pair: 400,
      },
      marketAvailability: {
        'dragon.even': {available: true, status: 'active', payout: 1.9},
        'dragon.odd': {available: true, status: 'active', payout: 2.1},
        'dragon.red': {available: true, status: 'active', payout: 1.9},
        'dragon.black': {available: true, status: 'active', payout: 1.9},
        'tiger.even': {available: true, status: 'active', payout: 1.9},
        'tiger.odd': {available: true, status: 'active', payout: 2.1},
        'tiger.red': {available: true, status: 'active', payout: 1.9},
        'tiger.black': {available: true, status: 'active', payout: 1.9},
        pair: {available: true, status: 'active', payout: 12},
        'dragon.rank.A': {available: true, status: 'active'},
        'dragon.rank.K': {available: true, status: 'active'},
        'tiger.rank.7': {available: true, status: 'active'},
        'tiger.rank.Q': {available: true, status: 'active'},
      },
    })
  );

  let snap = engine.getSnapshot();
  // Main market preserved separately
  assert.equal(snap.totalStakes.Dragon, 1500);
  assert.equal(snap.totalStakes.Tiger, 900);
  assert.equal(snap.totalStakes.Tie, 150);
  assert.equal(snap.sideBetSummary.mainTotal, 2550);

  // Dragon & Tiger Side Bet totals separate
  assert.equal(snap.sideBetTotals.dragon.even, 300);
  assert.equal(snap.sideBetTotals.dragon.odd, 200);
  assert.equal(snap.sideBetTotals.dragon.red, 150);
  assert.equal(snap.sideBetTotals.dragon.black, 100);
  assert.equal(snap.sideBetTotals.dragon.ranks.A, 50);
  assert.equal(snap.sideBetTotals.dragon.ranks.K, 120);
  assert.equal(snap.sideBetTotals.dragon.ranks['2'], null); // missing stays null
  assert.equal(snap.sideBetSummary.dragonRanksTotal, 170);
  assert.equal(snap.sideBetSummary.dragonSideTotal, 920); // 300+200+150+100+50+120

  assert.equal(snap.sideBetTotals.tiger.even, 250);
  assert.equal(snap.sideBetTotals.tiger.odd, 175);
  assert.equal(snap.sideBetTotals.tiger.red, 125);
  assert.equal(snap.sideBetTotals.tiger.black, 90);
  assert.equal(snap.sideBetTotals.tiger.ranks['7'], 80);
  assert.equal(snap.sideBetTotals.tiger.ranks.Q, 45);
  assert.equal(snap.sideBetSummary.tigerRanksTotal, 125);
  assert.equal(snap.sideBetSummary.tigerSideTotal, 765);

  assert.equal(snap.sideBetTotals.pair, 400);
  assert.equal(snap.sideBetSummary.pairTotal, 400);
  assert.equal(snap.sideBetSummary.sideBetTotal, 2085); // 920 + 765 + 400
  assert.equal(snap.sideBetSummary.availableMarketCount, 13);
  assert.equal(snap.sideBetPayouts.pair, 12);

  // Scenario 8: Duplicate message prevention (same roundId + timestamp + totals)
  const msgCountBeforeDup = snap.live.messageCount;
  const dupRes = engine.importManualData(
    JSON.stringify({
      type: 'state',
      timestamp: now,
      roundId: 'SB-100',
      timer: 15,
      balance: 9500,
      dragonTotal: 1500,
      tigerTotal: 900,
      tieTotal: 150,
      sideBetTotals: {
        dragon: {
          even: 300,
          odd: 200,
          red: 150,
          black: 100,
          ranks: {A: 50, K: 120},
        },
        tiger: {
          even: 250,
          odd: 175,
          red: 125,
          black: 90,
          ranks: {'7': 80, Q: 45},
        },
        pair: 400,
      },
    })
  );
  assert.equal(dupRes.ok, true);
  assert.equal(engine.getSnapshot().live.messageCount, msgCountBeforeDup);

  // Scenario 5: Round change detection archives previous round and clears stale totals
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      timestamp: now + 1500,
      roundId: 'SB-101',
      timer: 30,
      balance: 9500,
      dragonTotal: 200,
      tigerTotal: 100,
      tieTotal: 0,
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.roundId, 'SB-101');
  assert.equal(snap.sideBetHistory.length, 1);
  assert.equal(snap.sideBetHistory[0].roundId, 'SB-100');
  assert.equal(snap.sideBetHistory[0].mainTotal, 2550);
  assert.equal(snap.sideBetHistory[0].sideBetTotal, 2085);
  assert.equal(snap.sideBetTotals.dragon.even, null);
  assert.equal(snap.sideBetTotals.pair, null);
  assert.equal(snap.sideBetSummary.sideBetTotal, null);

  // Scenario 9 & 10: Stale data detection (>3s) & Dashboard reconnection
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      timestamp: now - 5000, // 5s old
      roundId: 'SB-101',
      timer: 25,
      balance: 9500,
      dragonTotal: 300,
      tigerTotal: 200,
      tieTotal: 0,
      sideBetTotals: {pair: 90},
      marketAvailability: {pair: {available: true, status: 'active'}},
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.sideBetSummary.stale, true);
  assert.equal((snap.sideBetSummary.freshnessMs ?? 0) > 3000, true);

  // Reconnection with fresh timestamp clears stale flag and updates totals
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      timestamp: Date.now(),
      roundId: 'SB-101',
      timer: 22,
      balance: 9500,
      dragonTotal: 450,
      tigerTotal: 300,
      tieTotal: 25,
      sideBetTotals: {pair: 140},
      marketAvailability: {pair: {available: true, status: 'active'}},
    })
  );
  snap = engine.getSnapshot();
  assert.equal(snap.sideBetSummary.stale, false);
  assert.equal(snap.sideBetTotals.pair, 140);
  assert.equal(snap.live.connected, true);
  assert.equal(snap.live.stale, false);

  // Exact origin security check: reject wildcard '*' and mismatched origins
  assert.equal(engine.setLiveOrigin('*'), false);
  assert.equal(engine.setLiveOrigin('https://authorized.example'), true);
});

import {evaluateSetupHealth} from '../ui/SetupHealthCard.ts';

test('Auto-handshake pushes settings once after origin lock + first valid HBB message and ingests autosetup-report', () => {
  const engine = new DragonTigerEngine();
  const posted: Array<{msg: unknown; origin: string}> = [];
  const fakeSource = {
    postMessage: (msg: unknown, origin: string) => {
      posted.push({msg, origin});
    },
  } as unknown as MessageEventSource;

  // Before origin lock -> ignored
  assert.equal(
    engine.handleBridgeMessage({
      origin: 'https://game.example.com',
      source: fakeSource,
      data: {source: 'HBB', type: 'state', timer: 12, balance: 5000, dragonTotal: 100, tigerTotal: 200},
    }),
    false
  );
  assert.equal(posted.length, 0);

  assert.equal(engine.setLiveOrigin('https://game.example.com/table/1'), true);

  // Mismatched origin -> rejected, no handshake
  assert.equal(
    engine.handleBridgeMessage({
      origin: 'https://evil.example.com',
      source: fakeSource,
      data: {source: 'HBB', type: 'state', timer: 12, balance: 5000, dragonTotal: 100, tigerTotal: 200},
    }),
    false
  );
  assert.equal(posted.length, 0);

  // First valid autosetup-report from locked origin -> ingested & auto-handshake sends settings ONCE
  assert.equal(
    engine.handleBridgeMessage({
      origin: 'https://game.example.com',
      source: fakeSource,
      data: {
        source: 'HBB',
        type: 'autosetup-report',
        timestamp: Date.now(),
        found: ['timer', 'balance', 'dragon', 'tiger', 'tie'],
        missing: ['tieBtn'],
        'read-ok': true,
        sideDetectedCount: 14,
        sideTotalCount: 35,
        sideMissing: ['pair'],
        mainFound: {
          timer: true,
          balance: true,
          dragon: true,
          tiger: true,
          tie: true,
          dragonBtn: true,
          tigerBtn: true,
          tieBtn: false,
        },
      },
    }),
    true
  );
  assert.equal(posted.length, 1);
  assert.equal(posted[0].origin, 'https://game.example.com');
  assert.equal((posted[0].msg as {source: string; type: string}).source, 'HBB-DASH');
  assert.equal((posted[0].msg as {source: string; type: string}).type, 'settings');

  // Second valid message does NOT re-push settings
  assert.equal(
    engine.handleBridgeMessage({
      origin: 'https://game.example.com',
      source: fakeSource,
      data: {
        source: 'HBB',
        type: 'state',
        timestamp: Date.now(),
        timer: 10,
        balance: 9000,
        dragonTotal: 400,
        tigerTotal: 250,
        tieTotal: 50,
        dryRun: true,
      },
    }),
    true
  );
  assert.equal(posted.length, 1);

  const snap = engine.getSnapshot();
  assert.equal(snap.live.settingsSynced, true);
  assert.equal(snap.live.autoSetupReport?.sideDetectedCount, 14);
  assert.equal(snap.live.autoSetupReport?.readOk, true);
  assert.deepEqual(snap.live.autoSetupReport?.missing, ['tieBtn']);

  const health = evaluateSetupHealth(snap, true);
  assert.equal(health.length, 7);
  assert.equal(health.find((r) => r.key === 'origin')?.level, 'ok');
  assert.equal(health.find((r) => r.key === 'connected')?.level, 'ok');
  assert.equal(health.find((r) => r.key === 'timer')?.level, 'ok');
  assert.equal(health.find((r) => r.key === 'balance')?.level, 'ok');
  assert.equal(health.find((r) => r.key === 'totals')?.level, 'ok');
  assert.equal(health.find((r) => r.key === 'sideBets')?.badgeText, '14/35');
  assert.equal(health.find((r) => r.key === 'dryRun')?.level, 'ok');
  assert.ok(health.every((r) => r.hint.length > 0));
});

test('DragonTigerEngine forces Dry-Run on odds-only customer page and switches cleanly when HBBEmitter supplies real totals', () => {
  const engine = new DragonTigerEngine();
  const origin = 'https://up365.pro';
  engine.setLiveOrigin(origin);
  engine.setMode('LIVE');

  // Even if an external message claims dryRun:false while page is odds-only with no totalsSource,
  // engine MUST force liveDryRun = true.
  const ok1 = engine.handleBridgeMessage({
    origin,
    source: null,
    data: {
      source: 'HBB',
      type: 'state',
      timestamp: Date.now(),
      roundId: 'DT-ODDS-1',
      timer: 10,
      balance: 5000,
      dragonTotal: 0,
      tigerTotal: 0,
      tieTotal: 0,
      totalsSource: 'none',
      oddsOnlyDetected: true,
      dryRun: false,
      running: true,
      autoSetupReport: {
        timestamp: Date.now(),
        found: ['balance', 'dragonBtn', 'tigerBtn'],
        missing: ['timer', 'dragon', 'tiger'],
        'read-ok': false,
        oddsOnlyDetected: true,
        totalsSource: 'none',
        mainFound: {
          timer: false,
          balance: true,
          dragon: false,
          tiger: false,
          tie: false,
          dragonBtn: true,
          tigerBtn: true,
          tieBtn: false,
        },
      },
    },
  });
  assert.equal(ok1, true);
  const snapOdds = engine.getSnapshot();
  assert.equal(snapOdds.live.dryRun, true);
  assert.equal(snapOdds.live.oddsOnlyDetected, true);
  assert.equal(snapOdds.live.totalsSource, 'none');

  const healthOdds = evaluateSetupHealth(snapOdds, true);
  const totalsRowOdds = healthOdds.find((r) => r.key === 'totals');
  assert.equal(totalsRowOdds?.level, 'warn');
  assert.match(totalsRowOdds?.badgeText ?? '', /Odds Only/i);

  // Now backend/API sends real totals via HBBEmitter
  const ok2 = engine.handleBridgeMessage({
    origin,
    source: null,
    data: {
      source: 'HBB',
      type: 'state',
      timestamp: Date.now(),
      roundId: 'DT-EXP-2',
      timer: 9,
      balance: 5000,
      dragonTotal: 34000,
      tigerTotal: 19000,
      tieTotal: 1200,
      totalsSource: 'emitter',
      oddsOnlyDetected: false,
      dryRun: true,
      running: true,
    },
  });
  assert.equal(ok2, true);
  const snapEmitter = engine.getSnapshot();
  assert.equal(snapEmitter.live.totalsSource, 'emitter');
  assert.equal(snapEmitter.live.oddsOnlyDetected, false);
  assert.equal(snapEmitter.totalStakes.Dragon, 34000);
  assert.equal(snapEmitter.totalStakes.Tiger, 19000);

  const healthEmitter = evaluateSetupHealth(snapEmitter, true);
  const totalsRowEmitter = healthEmitter.find((r) => r.key === 'totals');
  assert.equal(totalsRowEmitter?.level, 'ok');
  assert.equal(totalsRowEmitter?.badgeText, 'HBBEmitter');
});

test('DragonTigerEngine increments dryRunRoundsCompleted on SIM-1 -> SIM-2 simulation rollover while enforcing dryRun=true', () => {
  const engine = new DragonTigerEngine();
  const origin = 'https://up365.pro';
  engine.setLiveOrigin(origin);
  engine.setMode('LIVE');

  const simReport = {
    timestamp: Date.now(),
    found: ['balance'],
    missing: ['timer', 'dragon', 'tiger'],
    readOk: false,
    readError: ['timer', 'dragon', 'tiger'],
    oddsOnlyDetected: true,
    totalsSource: 'none',
    mainFound: {
      timer: false,
      balance: true,
      dragon: false,
      tiger: false,
      tie: false,
      dragonBtn: false,
      tigerBtn: false,
      tieBtn: false,
    },
  };

  engine.handleBridgeMessage({
    origin,
    source: null,
    data: {
      source: 'HBB',
      type: 'state',
      timestamp: Date.now(),
      roundId: 'SIM-1',
      timer: 1,
      balance: 0.99,
      dragonTotal: 4200,
      tigerTotal: 6800,
      tieTotal: 300,
      totalsSource: 'none',
      oddsOnlyDetected: true,
      dryRun: true,
      running: true,
      autoSetupReport: simReport,
    },
  });

  engine.handleBridgeMessage({
    origin,
    source: null,
    data: {
      source: 'HBB',
      type: 'state',
      timestamp: Date.now(),
      roundId: 'SIM-2',
      timer: 15,
      balance: 0.99,
      dragonTotal: 5100,
      tigerTotal: 3900,
      tieTotal: 250,
      totalsSource: 'none',
      oddsOnlyDetected: true,
      dryRun: false, // engine must still force dryRun=true when totalsSource=none
      running: true,
      autoSetupReport: simReport,
    },
  });

  const snap = engine.getSnapshot();
  assert.equal(snap.liveWizard.dryRunRoundsCompleted, 1);
  assert.equal(snap.live.dryRun, true);
  assert.equal(snap.botBalance, 0.99);
});

test('DragonTigerEngine accepts suitless/compact website cards and syncs setLiveDryRun command', () => {
  const engine = new DragonTigerEngine();
  const origin = 'https://up365.pro';
  engine.setLiveOrigin(origin);
  engine.setMode('LIVE');

  const posted: Array<{data: unknown; targetOrigin: string}> = [];
  const fakeWindow = {
    closed: false,
    postMessage(data: unknown, targetOrigin: string) {
      posted.push({data, targetOrigin});
    },
  } as unknown as Window;

  engine.handleBridgeMessage({
    origin,
    source: fakeWindow,
    data: {
      source: 'HBB',
      type: 'state',
      timestamp: Date.now(),
      roundId: 'UP-50',
      timer: 6,
      balance: 2500,
      dragonTotal: 1500,
      tigerTotal: 900,
      tieTotal: 0,
      totalsSource: 'dom',
      dragonCard: {rank: 11},
      tigerCard: '10SS',
    },
  });

  const snap = engine.getSnapshot();
  assert.deepEqual(snap.liveCards.dragon, {rank: 11, label: 'J', suit: ''});
  assert.deepEqual(snap.liveCards.tiger, {rank: 10, label: '10', suit: '♠'});

  const allowed = engine.setLiveDryRun(false);
  assert.equal(allowed, true);
  assert.equal(engine.getSnapshot().live.dryRun, false);
  const dryCmd = posted.find(
    (m) => (m.data as Record<string, unknown>)?.type === 'dryRun'
  );
  assert.ok(dryCmd);
  assert.equal((dryCmd.data as Record<string, unknown>).dryRun, false);
  assert.equal(dryCmd.targetOrigin, origin);
});

test('hbb-mobile parseCard, scanVisibleDealtCards, and parseSharedExposure handle dynamic cards', async () => {
  const {JSDOM} = await import('jsdom');
  const scriptCode = readFileSync('public/hbb-mobile.user.js', 'utf8');
  const mod = {exports: {} as Record<string, unknown>};
  const fn = new Function('module', 'exports', scriptCode);
  fn(mod, mod.exports);
  const core = mod.exports as {
    parseCard: (el: unknown) => {rank: number; suit?: string} | null;
    scanVisibleDealtCards: (doc: unknown) => {
      dragonCard: {rank: number; suit?: string} | null;
      tigerCard: {rank: number; suit?: string} | null;
    };
    parseSharedExposure: (
      raw: unknown,
      nowMs?: number
    ) => {
      dragonCard?: {rank: number; suit?: string} | null;
      tigerCard?: {rank: number; suit?: string} | null;
    } | null;
  };

  const dom = new JSDOM(`
    <!doctype html>
    <body>
      <div class="roadmap-history"><div class="card" data-card="2♠">2♠</div></div>
      <div class="dragon-zone">
        <div class="dealt-card" data-rank="Q" data-suit="H"></div>
      </div>
      <div class="tiger-zone">
        <img class="card-img" src="/assets/cards/10SS.png" />
      </div>
      <div class="hbb-root"><div class="card" data-card="A♠"></div></div>
    </body>
  `);

  const attrCard = dom.window.document.querySelector('.dragon-zone .dealt-card');
  assert.deepEqual(core.parseCard(attrCard), {rank: 12, suit: '♥'});

  const scanned = core.scanVisibleDealtCards(dom.window.document);
  assert.deepEqual(scanned.dragonCard, {rank: 12, suit: '♥'});
  assert.deepEqual(scanned.tigerCard, {rank: 10, suit: '♠'});

  const now = Date.now();
  const shared = core.parseSharedExposure(
    {
      ts: now,
      dragonTotal: 5000,
      tigerTotal: 3200,
      tieTotal: 100,
      dragonCard: {rank: 13},
      tigerCard: '7♦',
    },
    now
  );
  assert.deepEqual(shared?.dragonCard, {rank: 13});
  assert.deepEqual(shared?.tigerCard, {rank: 7, suit: '♦'});
});
