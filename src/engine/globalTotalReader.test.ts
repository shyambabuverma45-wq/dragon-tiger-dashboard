import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DragonTigerEngine} from './DragonTigerEngine.ts';
import {
  computeGlobalMetrics,
  GlobalTotalReaderEngine,
  normalizeRoundId,
  type GlobalArchivedRound,
} from './globalTotalReader.ts';

test('computeGlobalMetrics calculates Highest/Lowest, difference, percentages, distribution & tie exposure accurately', () => {
  const m = computeGlobalMetrics(70000, 20000, 10000);
  assert.equal(m.highestSide, 'Dragon');
  assert.equal(m.lowestSide, 'Tiger');
  assert.equal(m.isEqual, false);
  assert.equal(m.difference, 50000);
  assert.equal(m.highestPct, 77.78);
  assert.equal(m.lowestPct, 22.22);
  assert.deepEqual(m.distribution, {dragonPct: 70, tigerPct: 20, tiePct: 10});
  // Tie return = 10000 * 9 + 90000 * 0.5 = 135000; pool = 100000; liability = 35000
  assert.equal(m.tieExposure, 35000);

  const tigerHigh = computeGlobalMetrics(15000, 45000, 0);
  assert.equal(tigerHigh.highestSide, 'Tiger');
  assert.equal(tigerHigh.lowestSide, 'Dragon');
  assert.equal(tigerHigh.difference, 30000);
  assert.equal(tigerHigh.highestPct, 75);
  assert.equal(tigerHigh.lowestPct, 25);
  assert.equal(tigerHigh.tieExposure, 0);

  const equal = computeGlobalMetrics(25000, 25000, 5000);
  assert.equal(equal.isEqual, true);
  assert.equal(equal.highestSide, null);
  assert.equal(equal.lowestSide, null);
  assert.equal(equal.difference, 0);
  assert.equal(equal.highestPct, 50);
  assert.equal(equal.lowestPct, 50);

  const empty = computeGlobalMetrics(0, 0, 0);
  assert.equal(empty.highestSide, null);
  assert.equal(empty.lowestSide, null);
  assert.equal(empty.isEqual, false);
  assert.equal(empty.highestPct, null);
  assert.equal(empty.lowestPct, null);
  assert.deepEqual(empty.distribution, {dragonPct: 0, tigerPct: 0, tiePct: 0});
});

test('normalizeRoundId rejects empty and engine placeholder LIVE-1', () => {
  assert.equal(normalizeRoundId(''), null);
  assert.equal(normalizeRoundId('-'), null);
  assert.equal(normalizeRoundId('LIVE-1'), null);
  assert.equal(normalizeRoundId('live-1'), null);
  assert.equal(normalizeRoundId('unknown'), null);
  assert.equal(normalizeRoundId('UP365-2026-001'), 'UP365-2026-001');
});

test('GlobalTotalReaderEngine enforces global_aggregate scope and never guesses when missing/unavailable', () => {
  const reader = new GlobalTotalReaderEngine({staleAfterMs: 5000});

  const initial = reader.getState(1_000_000);
  assert.equal(initial.scope, 'unavailable');
  assert.equal(initial.hasGlobalTotals, false);
  assert.equal(initial.highestSide, null);
  assert.equal(initial.lowestSide, null);
  assert.equal(initial.dragonTotal, null);

  // Reject personal / own-browser scope
  const rejected = reader.ingestEvent(
    {
      scope: 'personal_browser',
      roundId: 'DT-901',
      dragonTotal: 5000,
      tigerTotal: 1000,
    },
    1_000_000
  );
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'scope_rejected');
  assert.equal(rejected.state.hasGlobalTotals, false);
  assert.equal(rejected.state.stats.scopeRejected, 1);

  // Reject missing dragonTotal/tigerTotal
  const missing = reader.ingestEvent(
    {
      scope: 'global_aggregate',
      roundId: 'DT-901',
      dragonTotal: 5000,
    },
    1_000_100
  );
  assert.equal(missing.accepted, false);
  assert.equal(missing.reason, 'invalid_payload');
  assert.equal(missing.state.highestSide, null);
});

test('GlobalTotalReaderEngine handles dedupe, out-of-order, regression alert, side flip, server clock sync, round archive & stale lock', () => {
  const archived: GlobalArchivedRound[] = [];
  const reader = new GlobalTotalReaderEngine({
    staleAfterMs: 4000,
    onRoundArchived: (r) => archived.push(r),
  });
  const T0 = 1_766_500_000_000;

  // First valid event on round R1
  const e1 = reader.ingestEvent(
    {
      scope: 'global_aggregate',
      transport: 'websocket',
      roundId: 'R-100',
      eventId: 'ev-1',
      dragonTotal: 40000,
      tigerTotal: 20000,
      tieTotal: 2000,
      dragonBets: 120,
      tigerBets: 80,
      tieBets: 15,
      activePlayers: null, // omitted by feed -> must remain null
      countdown: 12,
      serverTimestamp: T0 + 2_000, // +2000ms ahead of local T0
    },
    T0
  );
  assert.equal(e1.accepted, true);
  assert.equal(e1.state.scope, 'global_aggregate');
  assert.equal(e1.state.highestSide, 'Dragon');
  assert.equal(e1.state.lowestSide, 'Tiger');
  assert.equal(e1.state.activePlayers, null);
  assert.equal(e1.state.serverTimeOffsetMs, 2000);
  assert.ok(e1.state.missingFields.includes('activePlayers'));

  // Duplicate eventId blocked
  const dupId = reader.ingestEvent(
    {
      scope: 'global_aggregate',
      roundId: 'R-100',
      eventId: 'ev-1',
      dragonTotal: 45000,
      tigerTotal: 20000,
    },
    T0 + 200
  );
  assert.equal(dupId.accepted, false);
  assert.equal(dupId.reason, 'duplicate');
  assert.equal(dupId.state.stats.duplicatesBlocked, 1);

  // Out-of-order older serverTimestamp blocked
  const ooo = reader.ingestEvent(
    {
      scope: 'global_aggregate',
      roundId: 'R-100',
      eventId: 'ev-2',
      dragonTotal: 45000,
      tigerTotal: 20000,
      serverTimestamp: T0 + 1_000,
    },
    T0 + 500
  );
  assert.equal(ooo.accepted, false);
  assert.equal(ooo.reason, 'out_of_order');
  assert.equal(ooo.state.stats.outOfOrderBlocked, 1);

  // Side flip: Tiger overtakes Dragon + regression warning if dragon dropped slightly
  const flip = reader.ingestEvent(
    {
      scope: 'global_aggregate',
      roundId: 'R-100',
      eventId: 'ev-3',
      dragonTotal: 39000,
      tigerTotal: 61000,
      tieTotal: 5000,
      countdown: 8,
      serverTimestamp: T0 + 3_000,
    },
    T0 + 1_000
  );
  assert.equal(flip.accepted, true);
  assert.equal(flip.state.highestSide, 'Tiger');
  assert.equal(flip.state.lowestSide, 'Dragon');
  assert.equal(flip.state.shift?.sideFlipped, true);
  assert.equal(flip.state.shift?.previousHighestSide, 'Dragon');
  assert.ok(flip.state.alerts.some((a) => a.code === 'TOTAL_REGRESSION'));
  assert.ok(flip.state.alerts.some((a) => a.code === 'SIDE_FLIPPED'));

  // Stale detection locks Highest/Lowest to null
  const stale = reader.getState(T0 + 6_000);
  assert.equal(stale.stale, true);
  assert.equal(stale.status, 'degraded');
  assert.equal(stale.highestSide, null);
  assert.equal(stale.lowestSide, null);

  // Round change archives R-100 and starts fresh totals on R-101
  const nextRound = reader.ingestEvent(
    {
      scope: 'global_aggregate',
      roundId: 'R-101',
      eventId: 'ev-4',
      dragonTotal: 1000,
      tigerTotal: 500,
      tieTotal: 0,
      countdown: 15,
      serverTimestamp: T0 + 9_000,
    },
    T0 + 7_000
  );
  assert.equal(nextRound.accepted, true);
  assert.equal(nextRound.roundChanged, true);
  assert.equal(archived.length, 1);
  assert.equal(archived[0].roundId, 'R-100');
  assert.equal(archived[0].dragonTotal, 39000);
  assert.equal(archived[0].tigerTotal, 61000);
  assert.equal(nextRound.state.roundId, 'R-101');
  assert.equal(nextRound.state.dragonTotal, 1000);
  assert.equal(nextRound.state.stats.roundsArchived, 1);
});

test('DragonTigerEngine.ingestGlobalLiveState strictly isolates SIMULATION and LIVE modes and preserves Dry-Run safety', () => {
  const engine = new DragonTigerEngine();
  assert.equal(engine.getSnapshot().mode, 'SIMULATION');

  // Ignored in SIMULATION mode
  const simResult = engine.ingestGlobalLiveState({
    scope: 'global_aggregate',
    hasGlobalTotals: true,
    stale: false,
    roundId: 'G-55',
    countdown: 9,
    dragonTotal: 80000,
    tigerTotal: 20000,
    tieTotal: 5000,
    lastUpdateMs: Date.now(),
  });
  assert.equal(simResult, false);
  assert.notEqual(engine.getSnapshot().roundId, 'G-55');

  // Switch to LIVE mode — Dry-Run stays ON, botEnabled unchanged
  engine.setMode('LIVE');
  const before = engine.getSnapshot();
  assert.equal(before.live.dryRun, true);
  const botEnabledBefore = before.botEnabled;

  // Stale or non-global rejected in LIVE mode
  assert.equal(
    engine.ingestGlobalLiveState({
      scope: 'personal_browser',
      hasGlobalTotals: true,
      stale: false,
      roundId: 'G-55',
      dragonTotal: 80000,
      tigerTotal: 20000,
    }),
    false
  );
  assert.equal(
    engine.ingestGlobalLiveState({
      scope: 'global_aggregate',
      hasGlobalTotals: true,
      stale: true,
      roundId: 'G-55',
      dragonTotal: 80000,
      tigerTotal: 20000,
    }),
    false
  );

  // Fresh global_aggregate accepted in LIVE mode without altering Dry-Run or botEnabled
  const liveResult = engine.ingestGlobalLiveState({
    scope: 'global_aggregate',
    hasGlobalTotals: true,
    stale: false,
    roundId: 'G-55',
    countdown: 9,
    dragonTotal: 80000,
    tigerTotal: 20000,
    tieTotal: 5000,
    lastUpdateMs: Date.now(),
  });
  assert.equal(liveResult, true);
  const after = engine.getSnapshot();
  assert.equal(after.roundId, 'G-55');
  assert.equal(after.totalStakes.Dragon, 80000);
  assert.equal(after.totalStakes.Tiger, 20000);
  assert.equal(after.totalStakes.Tie, 5000);
  assert.equal(after.live.dryRun, true);
  assert.equal(after.botEnabled, botEnabledBefore);
});
