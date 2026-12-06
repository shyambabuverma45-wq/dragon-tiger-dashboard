import assert from 'node:assert/strict';
import test from 'node:test';

import type {SimulationSnapshot} from '../types.ts';
import {explainBotDecision, HighLowTracker} from './botInsight.ts';
import {DragonTigerEngine} from './DragonTigerEngine.ts';

function freshEngine(): DragonTigerEngine {
  const e = new DragonTigerEngine();
  return e;
}

function withSnap(base: SimulationSnapshot, patch: Partial<SimulationSnapshot>): SimulationSnapshot {
  return {...base, ...patch};
}

test('detects HIGH / LOW side and plans a bet on the LOW side', () => {
  const e = freshEngine(); // opening bets: Dragon 350, Tiger 150
  const snap = e.getSnapshot();
  const i = explainBotDecision(withSnap(snap, {timeRemaining: snap.settings.safety.lastNSeconds - 1}));
  assert.equal(i.highSide, 'Dragon');
  assert.equal(i.lowSide, 'Tiger');
  assert.equal(i.gap, 200);
  assert.equal(i.planned?.side, 'Tiger');
  assert.equal(i.planned?.amount, 200);
  assert.equal(i.windowOpen, true);
  assert.equal(i.level, 'ok');
  assert.deepEqual(i.blockers, []);
});

test('before the bot window it is ARMED with a countdown', () => {
  const snap = freshEngine().getSnapshot();
  const lastN = snap.settings.safety.lastNSeconds;
  const i = explainBotDecision(withSnap(snap, {timeRemaining: lastN + 5}));
  assert.equal(i.level, 'wait');
  assert.equal(i.windowOpen, false);
  assert.equal(i.secondsToWindow, 5);
  assert.match(i.verdict, /Tiger/);
});

test('blockers explain why the bot will NOT bet', () => {
  const base = freshEngine().getSnapshot();
  const off = explainBotDecision(withSnap(base, {botEnabled: false}));
  assert.equal(off.level, 'blocked');
  assert.match(off.verdict, /Bot OFF/);

  const killed = explainBotDecision(withSnap(base, {killEngaged: true}));
  assert.match(killed.blockers.join(' '), /KILL/);

  const liveStale = explainBotDecision(
    withSnap(base, {
      mode: 'LIVE',
      live: {...base.live, connected: true, stale: true, lastMessageAgeSec: 12, dryRun: true},
    }),
  );
  assert.equal(liveStale.level, 'blocked');
  assert.match(liveStale.blockers.join(' '), /purana/);
  assert.match(liveStale.blockers.join(' '), /Dry-Run/);

  const equal = explainBotDecision(
    withSnap(base, {totalStakes: {Dragon: 300, Tiger: 300, Tie: 0}, plannedBet: null}),
  );
  assert.equal(equal.isEqual, true);
  assert.equal(equal.highSide, null);
  assert.match(equal.verdict, /barabar/);
});

test('after the bot bet lands in the window the badge stays BETTING (not IDLE)', () => {
  const e = freshEngine(); // opening bets: Dragon 350, Tiger 150, bot ON
  e.jumpToBotWindow();
  const snap = e.getSnapshot();
  assert.equal(snap.phase, 'BETTING');
  assert.equal(snap.botBetsCountThisRound, 1);
  const i = explainBotDecision(snap);
  assert.equal(i.level, 'ok');
  assert.match(i.verdict, /Tiger par \d+/);
  // A hard stop still wins over "already bet".
  assert.equal(explainBotDecision(withSnap(snap, {killEngaged: true})).level, 'blocked');
});

test('reports gap left uncovered by the per-round cap', () => {
  const e = freshEngine();
  e.updateSafety({maxBetPerRound: 120});
  const snap = e.getSnapshot();
  const i = explainBotDecision(withSnap(snap, {timeRemaining: 1}));
  assert.equal(i.planned?.amount, 120);
  assert.equal(i.uncoveredGap, 80);
});

test('HighLowTracker counts low/high wins once per round over many rounds', () => {
  const e = freshEngine();
  e.setBotEnabled(false);
  const t = new HighLowTracker();
  const ROUNDS = 6000;
  for (let r = 0; r < ROUNDS; r++) {
    if (e.getSnapshot().phase !== 'BETTING') e.forceNextPhase();
    e.placeManualPlayerBet('Dragon', 100 + (r % 3) * 50);
    e.placeManualPlayerBet('Tiger', 120);
    t.observe(e.getSnapshot());
    e.forceNextPhase();
    const snap = e.getSnapshot();
    assert.equal(t.observe(snap), true);
    assert.equal(t.observe(snap), false);
  }
  const s = t.stats();
  assert.equal(s.rounds, ROUNDS);
  assert.ok(s.unequalRounds > 0 && s.unequalRounds <= ROUNDS);
  assert.equal(s.lowWins + s.highWins + s.ties >= s.unequalRounds, true);
  // Random cards: low and high sides should each win ~6/13 of unequal rounds.
  assert.ok(Math.abs(s.lowWinRate! - 6 / 13) < 0.04, `low ${s.lowWinRate}`);
  assert.ok(Math.abs(s.highWinRate! - 6 / 13) < 0.04, `high ${s.highWinRate}`);
  assert.equal(s.recent.length, 30);
  t.reset();
  assert.equal(t.stats().rounds, 0);
});

test('HighLowTracker records the bot side when the bot bets', () => {
  const e = freshEngine(); // bot ON by default
  const t = new HighLowTracker();
  e.jumpToBotWindow();
  t.observe(e.getSnapshot());
  e.forceNextPhase();
  t.observe(e.getSnapshot());
  const last = t.stats().recent[0];
  assert.equal(last.high, 'Dragon');
  assert.equal(last.low, 'Tiger');
  assert.equal(last.botSide, 'Tiger');
  assert.ok(last.botAmount > 0);
});
