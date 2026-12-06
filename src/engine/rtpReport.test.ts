import assert from 'node:assert/strict';
import test from 'node:test';

import {DragonTigerEngine} from './DragonTigerEngine.ts';
import {parseResponse} from './rtpParser.ts';
import {
  addCapped,
  playerReturnForSide,
  SEEN_KEYS_CAP,
  RtpTracker,
  rtpReportToCsv,
  theoreticalMainRtp,
} from './rtpReport.ts';

test('theoretical RTP matches 13-rank maths for default payouts', () => {
  const t = theoreticalMainRtp({Dragon: 2, Tiger: 2, Tie: 9}, 0.5);
  assert.equal(t.Dragon, 0.9615); // (12 + 0.5) / 13
  assert.equal(t.Tiger, 0.9615);
  assert.equal(t.Tie, 0.6923); // 9 / 13
  const noRefund = theoreticalMainRtp({Dragon: 2, Tiger: 2, Tie: 9}, 0);
  assert.equal(noRefund.Dragon, 0.9231);
});

test('playerReturnForSide handles win, loss and half-back on tie', () => {
  const p = {Dragon: 2, Tiger: 2, Tie: 9};
  assert.equal(playerReturnForSide('Dragon', 100, 'Dragon', p, 0.5), 200);
  assert.equal(playerReturnForSide('Dragon', 100, 'Tiger', p, 0.5), 0);
  assert.equal(playerReturnForSide('Dragon', 100, 'Tie', p, 0.5), 50);
  assert.equal(playerReturnForSide('Tie', 100, 'Tie', p, 0.5), 900);
  assert.equal(playerReturnForSide('Tie', 0, 'Tie', p, 0.5), 0);
});

test('tracker agrees with engine playersOnlyPnL and converges to theory', () => {
  const engine = new DragonTigerEngine();
  engine.setBotEnabled(false);
  const tracker = new RtpTracker();
  let enginePlayersPnL = 0;
  const ROUNDS = 20000;

  for (let i = 0; i < ROUNDS; i++) {
    let snap = engine.getSnapshot();
    if (snap.phase !== 'BETTING') {
      engine.forceNextPhase();
      snap = engine.getSnapshot();
    }
    engine.placeManualPlayerBet('Dragon', 100);
    engine.placeManualPlayerBet('Tiger', 60);
    engine.placeManualPlayerBet('Tie', 10);
    tracker.observe(engine.getSnapshot());
    engine.forceNextPhase(); // settle
    snap = engine.getSnapshot();
    assert.ok(tracker.observe(snap), 'new result must be picked up once');
    assert.equal(tracker.observe(snap), false, 'same result must not be double-counted');
    enginePlayersPnL += snap.lastResult!.playersOnlyPnL;
  }

  const r = tracker.report();
  assert.equal(r.roundsTracked, ROUNDS);
  assert.equal(r.outcomes.Dragon + r.outcomes.Tiger + r.outcomes.Tie, ROUNDS);
  const mainPnL = r.main.reduce((s, x) => s + (x.stake - x.returned), 0);
  assert.ok(Math.abs(mainPnL - enginePlayersPnL) < 0.5, `pnl ${mainPnL} vs ${enginePlayersPnL}`);

  const dragon = r.main.find((x) => x.key === 'Dragon')!;
  assert.ok(Math.abs(dragon.actualRtp! - 0.9615) < 0.03, `dragon rtp ${dragon.actualRtp}`);
  assert.ok(Math.abs(r.outcomes.Tie / ROUNDS - 1 / 13) < 0.01);
  assert.equal(r.sampleWarning, null);
});

test('reset clears everything and small samples get a warning', () => {
  const engine = new DragonTigerEngine();
  const tracker = new RtpTracker();
  tracker.observe(engine.getSnapshot());
  engine.forceNextPhase();
  tracker.observe(engine.getSnapshot());
  assert.equal(tracker.report().roundsTracked, 1);
  assert.match(tracker.report().sampleWarning ?? '', /Sirf 1 rounds/);
  tracker.reset();
  assert.equal(tracker.report().roundsTracked, 0);
  assert.equal(tracker.report().overall.actualRtp, null);
});

test('CSV export is quoted, BOM-prefixed and formula-safe', () => {
  const engine = new DragonTigerEngine();
  const tracker = new RtpTracker();
  tracker.observe(engine.getSnapshot());
  engine.forceNextPhase();
  tracker.observe(engine.getSnapshot());
  const csv = rtpReportToCsv(tracker.report());
  assert.ok(csv.startsWith('﻿"Type","Market"'));
  assert.ok(csv.includes('"Main","Dragon"'));
  assert.ok(!/(^|,)"=/m.test(csv));

  // Negative numbers stay numeric for Excel; formula-like text is still neutralised.
  const row = {key: 'x', label: '=HYPERLINK("evil")', rounds: 1, stake: 100, returned: 0, theoreticalRtp: 0.9615, actualRtp: 0, diff: -0.9615};
  const crafted = rtpReportToCsv({
    roundsTracked: 1,
    outcomes: {Dragon: 1, Tiger: 0, Tie: 0},
    main: [row],
    side: [],
    overall: {stake: 100, returned: 0, actualRtp: 0, housePnL: 100},
    sampleWarning: null,
  });
  assert.ok(crafted.includes('"-96.15"'), crafted);
  assert.ok(!crafted.includes(`"'-96.15"`));
  assert.ok(crafted.includes(`"'=HYPERLINK(""evil"")"`));
});

test('seen-result memory stays bounded on long runs', () => {
  const set = new Set<string>();
  for (let i = 0; i < SEEN_KEYS_CAP * 3; i++) addCapped(set, `SIMULATION:${i}`);
  assert.equal(set.size, SEEN_KEYS_CAP);
  assert.ok(set.has(`SIMULATION:${SEEN_KEYS_CAP * 3 - 1}`));
  assert.ok(!set.has('SIMULATION:0'));
});

test('published-RTP parser reads JSON, HTML tables and text; never invents', () => {
  const json = parseResponse('{"games":[{"name":"Dragon Tiger","rtp":"96.27%"}]}', 'application/json', 'u');
  assert.equal(json[0].rtp, 96.27);
  assert.equal(json[0].houseEdge, 3.73);
  const html = parseResponse('<table><tr><td>Dragon Tiger</td><td>96,27 %</td></tr></table>', 'text/html', 'u');
  assert.equal(html[0].name, 'Dragon Tiger');
  const text = parseResponse('<p>Dragon Tiger RTP: 96.27%</p>', 'text/html', 'u');
  assert.equal(text[0].rtp, 96.27);
  assert.deepEqual(parseResponse('<p>no data here</p>', 'text/html', 'u'), []);
});
