import assert from 'node:assert/strict';
import test from 'node:test';

import type {PlayingCard, SideBetKey, Suit} from '../types.ts';
import {DragonTigerEngine} from './DragonTigerEngine.ts';
import {
  createDefaultSideBetSettings,
  createEmptySideBetStakes,
  SIDE_BET_KEYS,
  sideBetHouseEdge,
  sideBetHousePnLIfWins,
  sideBetOutcome,
  settleSideBets,
} from './sideBets.ts';

const LABELS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function card(rank: number, suit: Suit = '♠'): PlayingCard {
  return {rank, label: LABELS[rank - 1], suit};
}

test('Big / Small: 8-K big, A-6 small, 7 is a push card', () => {
  assert.equal(sideBetOutcome('DragonBig', card(13), card(1)), 'win');
  assert.equal(sideBetOutcome('DragonBig', card(8), card(1)), 'win');
  assert.equal(sideBetOutcome('DragonBig', card(6), card(1)), 'lose');
  assert.equal(sideBetOutcome('DragonSmall', card(1), card(13)), 'win');
  assert.equal(sideBetOutcome('DragonSmall', card(6), card(13)), 'win');
  assert.equal(sideBetOutcome('DragonSmall', card(8), card(13)), 'lose');
  assert.equal(sideBetOutcome('TigerBig', card(1), card(7)), 'push');
  assert.equal(sideBetOutcome('TigerSmall', card(1), card(7)), 'push');
});

test('Odd / Even use the card rank (A=1, J=11, Q=12, K=13)', () => {
  const oddRanks = [1, 3, 5, 7, 9, 11, 13];
  const evenRanks = [2, 4, 6, 8, 10, 12];
  for (const r of oddRanks) {
    assert.equal(sideBetOutcome('DragonOdd', card(r), card(2)), 'win', `odd ${r}`);
    assert.equal(sideBetOutcome('DragonEven', card(r), card(2)), 'lose', `even ${r}`);
  }
  for (const r of evenRanks) {
    assert.equal(sideBetOutcome('TigerEven', card(1), card(r)), 'win', `even ${r}`);
    assert.equal(sideBetOutcome('TigerOdd', card(1), card(r)), 'lose', `odd ${r}`);
  }
});

test('Red / Black follows the suit of the matching card only', () => {
  assert.equal(sideBetOutcome('DragonRed', card(5, '♥'), card(5, '♠')), 'win');
  assert.equal(sideBetOutcome('DragonRed', card(5, '♦'), card(5, '♠')), 'win');
  assert.equal(sideBetOutcome('DragonBlack', card(5, '♥'), card(5, '♠')), 'lose');
  assert.equal(sideBetOutcome('TigerBlack', card(5, '♥'), card(5, '♣')), 'win');
  assert.equal(sideBetOutcome('TigerRed', card(5, '♥'), card(5, '♣')), 'lose');
});

test('Suited Tie needs equal rank AND equal suit', () => {
  assert.equal(sideBetOutcome('SuitedTie', card(9, '♥'), card(9, '♥')), 'win');
  assert.equal(sideBetOutcome('SuitedTie', card(9, '♥'), card(9, '♠')), 'lose');
  assert.equal(sideBetOutcome('SuitedTie', card(9, '♥'), card(10, '♥')), 'lose');
});

test('every card pair resolves exactly one of Big/Small/Odd/Even/Red/Black per side', () => {
  for (let rank = 1; rank <= 13; rank++) {
    for (const suit of ['♠', '♥', '♦', '♣'] as Suit[]) {
      const c = card(rank, suit);
      const t = card(1);
      const odd = sideBetOutcome('DragonOdd', c, t) === 'win';
      const even = sideBetOutcome('DragonEven', c, t) === 'win';
      assert.notEqual(odd, even);
      const red = sideBetOutcome('DragonRed', c, t) === 'win';
      const black = sideBetOutcome('DragonBlack', c, t) === 'win';
      assert.notEqual(red, black);
    }
  }
});

test('win probabilities match brute force over all 52x52 card pairs', () => {
  const deck: PlayingCard[] = [];
  for (let rank = 1; rank <= 13; rank++) {
    for (const suit of ['♠', '♥', '♦', '♣'] as Suit[]) deck.push(card(rank, suit));
  }
  const settings = createDefaultSideBetSettings();
  for (const key of SIDE_BET_KEYS) {
    let wins = 0;
    for (const d of deck) {
      for (const t of deck) {
        if (sideBetOutcome(key, d, t) === 'win') wins += 1;
      }
    }
    const brute = wins / (deck.length * deck.length);
    // house edge uses SIDE_BET_WIN_PROBABILITY; recompute the same edge from brute force
    const pushShare = /(Big|Small)$/.test(key) ? 1 / 13 : 0;
    const expected =
      brute * settings.payouts[key] + pushShare * settings.sevenRefund;
    assert.equal(
      sideBetHouseEdge(key, settings),
      Number((1 - expected).toFixed(4)),
      key
    );
  }
});

test('settleSideBets pays stake x multiplier on wins, refunds sevenRefund on push', () => {
  const settings = createDefaultSideBetSettings();
  settings.sevenRefund = 0.5;
  const stakes = createEmptySideBetStakes();
  stakes.DragonBig = 100; // dragon K -> win at 2.0
  stakes.TigerBig = 200; // tiger 7 -> push, refund 50%
  stakes.DragonRed = 40; // dragon is spade -> lose
  stakes.SuitedTie = 10; // different suit/rank -> lose

  const result = settleSideBets(stakes, card(13, '♠'), card(7, '♥'), settings);
  assert.equal(result.totalStake, 350);
  assert.equal(result.totalReturned, 200 + 100); // 100*2 + 200*0.5
  assert.equal(result.housePnL, 50);
  const big = result.lines.find((l) => l.key === 'DragonBig');
  const tigerBig = result.lines.find((l) => l.key === 'TigerBig');
  assert.ok(big?.won);
  assert.ok(tigerBig?.push);
  assert.equal(tigerBig?.returned, 100);
  assert.equal(result.lines.length, 4);
});

test('settleSideBets with no stakes is a clean zero', () => {
  const result = settleSideBets(
    createEmptySideBetStakes(),
    card(3),
    card(4),
    createDefaultSideBetSettings()
  );
  assert.equal(result.lines.length, 0);
  assert.equal(result.totalStake, 0);
  assert.equal(result.housePnL, 0);
});

test('default payouts leave the house with a positive edge on every side bet', () => {
  const settings = createDefaultSideBetSettings();
  for (const key of SIDE_BET_KEYS) {
    assert.ok(sideBetHouseEdge(key, settings) > 0, `${key} edge must be > 0`);
  }
});

test('house P&L if a side bet wins = total side stake - stake x payout', () => {
  const settings = createDefaultSideBetSettings();
  const stakes = createEmptySideBetStakes();
  stakes.DragonBig = 100;
  stakes.TigerEven = 100;
  assert.equal(sideBetHousePnLIfWins('DragonBig', stakes, settings), 200 - 200);
  assert.equal(sideBetHousePnLIfWins('TigerEven', stakes, settings), 200 - 205);
  assert.equal(sideBetHousePnLIfWins('SuitedTie', stakes, settings), 200);
});

test('engine: manual side bets are tracked, settled on Settle Now, then cleared', () => {
  const engine = new DragonTigerEngine();
  engine.resetSimulation();
  const before = engine.getSnapshot().sideBets;
  const startStake = before.totalStake;

  const key: SideBetKey = 'DragonOdd';
  const keyStakeBefore = before.stakes[key];
  engine.placeManualSideBet(key, 100);
  const after = engine.getSnapshot().sideBets;
  assert.equal(after.stakes[key], keyStakeBefore + 100);
  assert.equal(after.totalStake, startStake + 100);

  engine.forceNextPhase(); // settle
  const settled = engine.getSnapshot();
  assert.ok(settled.sideBets.lastResult);
  assert.equal(settled.sideBets.lastResult?.roundId, 1);
  assert.equal(settled.sideBets.roundsSettled, 1);
  const line = settled.sideBets.lastResult?.lines.find((l) => l.key === key);
  assert.ok(line);
  assert.equal(line?.stake, keyStakeBefore + 100);
  assert.equal(settled.sideBets.dailyHousePnL, settled.sideBets.lastResult?.housePnL);

  engine.forceNextPhase(); // next round
  const next = engine.getSnapshot().sideBets;
  assert.equal(next.totalStake, 0);
  // history stays after the new round opens
  assert.equal(next.roundsSettled, 1);
});

test('engine: side bet payouts can be edited and are clamped above 1.01', () => {
  const engine = new DragonTigerEngine();
  engine.updateSideBetPayouts({DragonBig: 2.2, SuitedTie: 0.5});
  const snap = engine.getSnapshot().sideBets;
  assert.equal(snap.settings.payouts.DragonBig, 2.2);
  assert.equal(snap.settings.payouts.SuitedTie, 1.01);
  assert.equal(snap.settings.payouts.TigerBig, 2);

  engine.updateSideBetSevenRefund(5);
  assert.equal(engine.getSnapshot().sideBets.settings.sevenRefund, 1);
  engine.updateSideBetSevenRefund(-1);
  assert.equal(engine.getSnapshot().sideBets.settings.sevenRefund, 0);
});

test('engine: side bets never change the main Dragon/Tiger/Tie bot decision or P&L', () => {
  const a = new DragonTigerEngine();
  a.resetSimulation();
  const planA = a.getSnapshot().plannedBet;
  a.placeManualSideBet('DragonBig', 500);
  a.placeManualSideBet('SuitedTie', 500);
  const planB = a.getSnapshot().plannedBet;
  assert.deepEqual(planA, planB);
  assert.equal(a.getSnapshot().currentExposure, 200);
});

test('engine: side bets are rejected outside the simulation betting window', () => {
  const engine = new DragonTigerEngine();
  engine.resetSimulation();
  engine.forceNextPhase(); // RESULT phase
  const stake = engine.getSnapshot().sideBets.totalStake;
  engine.placeManualSideBet('TigerRed', 100);
  assert.equal(engine.getSnapshot().sideBets.totalStake, stake);
});

test('engine: Live mode settles detected side-bet totals when the round rolls over', () => {
  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');
  engine.updateSideBetSevenRefund(0.5);

  const r1 = engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'L-101',
      timer: 5,
      balance: 9000,
      dragonTotal: 500,
      tigerTotal: 500,
      tieTotal: 0,
      dragonCard: {rank: 13, suit: '♠'},
      tigerCard: {rank: 7, suit: '♥'},
      sideBetTotals: {
        dragon: {big: 100, red: 40},
        tiger: {big: 200},
        suitedTie: 10,
      },
      timestamp: 1000,
    })
  );
  assert.ok(r1.ok);

  // Roll over to round L-102 -> should settle L-101 main + side bets
  const r2 = engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'L-102',
      timer: 25,
      balance: 9000,
      dragonTotal: 0,
      tigerTotal: 0,
      tieTotal: 0,
      timestamp: 2000,
    })
  );
  assert.ok(r2.ok);

  const snap = engine.getSnapshot();
  assert.equal(snap.sideBets.roundsSettled, 1);
  assert.equal(snap.sideBets.lastResult?.roundId, 'L-101');
  assert.equal(snap.sideBets.lastResult?.totalStake, 350);
  assert.equal(snap.sideBets.lastResult?.totalReturned, 300); // 100*2 + 200*0.5
  assert.equal(snap.sideBets.lastResult?.housePnL, 50);
  assert.equal(snap.sideBets.dailyHousePnL, 50);
});

test('engine: maxDailyLoss counts combined main + side bet losses in Simulation and Live', () => {
  // 1) Simulation: high SuitedTie / side bet exposure can push combined loss over maxDailyLoss
  const sim = new DragonTigerEngine();
  sim.resetSimulation();
  sim.updateSafety({maxDailyLoss: 200});
  sim.placeManualSideBet('SuitedTie', 5000);
  assert.equal(sim.getSnapshot().dailyLossLimitHit, false);
  // Settle round — even if SuitedTie doesn't hit on this RNG draw, verify live exact combined formula too:
  sim.forceNextPhase();
  const simSnap = sim.getSnapshot();
  assert.equal(
    simSnap.dailyCombinedHousePnL,
    Number((simSnap.dailyPlayersOnlyPnL + simSnap.sideBets.dailyHousePnL).toFixed(2))
  );
  assert.equal(simSnap.dailyLossUsed, Math.max(0, -simSnap.dailyCombinedHousePnL));

  // 2) Live deterministic verification: main tie / balanced (playersOnlyPnL = 0), side bet hits SuitedTie -> house loses!
  const live = new DragonTigerEngine();
  live.setMode('LIVE');
  live.updateSafety({maxDailyLoss: 500});
  live.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'LOSS-1',
      timer: 4,
      balance: 10000,
      dragonTotal: 100,
      tigerTotal: 100,
      tieTotal: 0,
      dragonCard: {rank: 9, suit: '♠'},
      tigerCard: {rank: 9, suit: '♠'}, // Suited Tie! (default payout 50x)
      sideBetTotals: {
        suitedTie: 20, // house pays 20 * 50 = 1000, sideHousePnL = -980
      },
      timestamp: 5000,
    })
  );
  live.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'LOSS-2',
      timer: 25,
      balance: 10000,
      dragonTotal: 0,
      tigerTotal: 0,
      tieTotal: 0,
      timestamp: 6000,
    })
  );

  const liveSnap = live.getSnapshot();
  assert.ok(liveSnap.sideBets.dailyHousePnL < -500);
  assert.equal(
    liveSnap.dailyCombinedHousePnL,
    Number((liveSnap.dailyPlayersOnlyPnL + liveSnap.sideBets.dailyHousePnL).toFixed(2))
  );
  assert.ok(liveSnap.dailyLossUsed >= 500);
  assert.equal(liveSnap.dailyLossLimitHit, true);
  assert.equal(liveSnap.botEnabled, false);
});


