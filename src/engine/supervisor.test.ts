import assert from 'node:assert/strict';
import test from 'node:test';

import type {PlayingCard, RoundResult, Side, SimulationSnapshot, Suit} from '../types.ts';
import {AnomalyDetector, chiSquareUniform, zScore} from './anomaly.ts';
import {DragonTigerEngine} from './DragonTigerEngine.ts';
import {AutoSupervisor, type SupervisorEngine} from './supervisor.ts';

const LABELS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS: Suit[] = ['♠', '♥', '♦', '♣'];
const card = (rank: number, suit: Suit = '♠'): PlayingCard => ({rank, label: LABELS[rank - 1], suit});

/** Fake engine whose snapshot we control (LIVE mode). */
class FakeEngine implements SupervisorEngine {
  snap: SimulationSnapshot;
  commands: string[] = [];
  pingCount = 0;
  constructor() {
    const base = new DragonTigerEngine().getSnapshot();
    this.snap = {
      ...base,
      mode: 'LIVE',
      live: {...base.live, connected: true, stale: false, running: true, dryRun: false},
    };
  }
  getSnapshot() {
    return this.snap;
  }
  pingLiveBridge() {
    this.pingCount += 1;
    return {sent: true, ts: Date.now()};
  }
  sendLiveCommand(type: 'start' | 'stop' | 'kill') {
    this.commands.push(type);
    return true;
  }
  setBotEnabled(enabled: boolean) {
    this.snap = {...this.snap, botEnabled: enabled};
  }
  setLive(patch: Partial<SimulationSnapshot['live']>) {
    this.snap = {...this.snap, live: {...this.snap.live, ...patch}};
  }
  setResult(roundId: number, d: PlayingCard, t: PlayingCard, winner?: Side) {
    const w: Side = winner ?? (d.rank > t.rank ? 'Dragon' : t.rank > d.rank ? 'Tiger' : 'Tie');
    const r = {...(this.snap.lastResult ?? {}), roundId, dragonCard: d, tigerCard: t, winner: w} as RoundResult;
    this.snap = {...this.snap, lastLiveResult: r};
  }
}

test('zScore and chi-square helpers', () => {
  assert.equal(zScore(50, 100, 0.5), 0);
  assert.ok(zScore(80, 100, 0.5) > 5);
  assert.equal(chiSquareUniform([10, 10, 10]), 0);
});

test('fair engine results raise no anomalies over 3,000 rounds', () => {
  const e = new DragonTigerEngine();
  e.setBotEnabled(false);
  const d = new AnomalyDetector();
  for (let i = 0; i < 3000; i++) {
    if (e.getSnapshot().phase !== 'BETTING') e.forceNextPhase();
    e.forceNextPhase();
    d.observe(e.getSnapshot());
  }
  assert.equal(d.size, 3000);
  const crit = d.analyze().filter((a) => a.severity === 'critical');
  assert.deepEqual(crit, [], JSON.stringify(crit));
});

test('detects too many ties, long streak, repeated feed and winner mismatch', () => {
  const f = new FakeEngine();
  const d = new AnomalyDetector();
  // 300 rounds where every 3rd round is a tie (33% vs 7.7%)
  for (let i = 1; i <= 300; i++) {
    const r = (i % 13) + 1;
    if (i % 3 === 0) f.setResult(i, card(r, SUITS[i % 4]), card(r, SUITS[(i + 1) % 4]));
    else f.setResult(i, card(Math.max(r, 2), SUITS[i % 4]), card(1, SUITS[(i + 2) % 4]));
    d.observe(f.snap);
  }
  const ids = d.analyze().map((a) => a.id);
  assert.ok(ids.includes('tie-rate'), ids.join(','));

  const d2 = new AnomalyDetector();
  for (let i = 1; i <= 14; i++) {
    f.setResult(1000 + i, card(13, SUITS[i % 4]), card((i % 11) + 1, SUITS[(i + 1) % 4]));
    d2.observe(f.snap);
  }
  assert.equal(d2.currentStreak().side, 'Dragon');
  assert.ok(d2.analyze().some((a) => a.id === 'streak' && a.severity === 'critical'));

  const d3 = new AnomalyDetector();
  for (let i = 1; i <= 3; i++) {
    f.setResult(2000 + i, card(9, '♥'), card(4, '♣'));
    d3.observe(f.snap);
  }
  assert.ok(d3.analyze().some((a) => a.id === 'repeat'));

  const d4 = new AnomalyDetector();
  f.setResult(3000, card(2), card(9), 'Dragon'); // cards say Tiger
  d4.observe(f.snap);
  assert.ok(d4.analyze().some((a) => a.title.includes('match nahi')));
});

test('detects a round whose result changes after it was seen', () => {
  const f = new FakeEngine();
  const d = new AnomalyDetector();
  f.setResult(77, card(5), card(3));
  d.observe(f.snap);
  f.setResult(77, card(3), card(5));
  d.observe(f.snap);
  assert.ok(d.analyze().some((a) => a.title.includes('badal gaya')));
});

test('supervisor: stale -> ping, stop after N sec, auto-resume when data returns', () => {
  const f = new FakeEngine();
  const s = new AutoSupervisor(f, {staleStopAfterSec: 10, pingEverySec: 3, freshChecksToResume: 2});
  let now = 1_000_000;
  assert.equal(s.tick(now).state, 'watching');

  f.setLive({connected: false, stale: true, lastMessageAgeSec: 5});
  for (let i = 0; i < 10; i++) {
    now += 1000;
    assert.equal(s.tick(now).state, 'reconnecting');
  }
  assert.ok(f.pingCount >= 3, `pings ${f.pingCount}`);
  assert.deepEqual(f.commands, []);
  now += 1000;
  assert.equal(s.tick(now).state, 'paused-stale');
  assert.deepEqual(f.commands, ['stop']);

  // site acknowledges stop, then data comes back
  f.setLive({running: false});
  now += 1000;
  s.tick(now);
  f.setLive({connected: true, stale: false, lastMessageAgeSec: 0});
  now += 1000;
  s.tick(now); // fresh 1
  assert.deepEqual(f.commands, ['stop']);
  now += 1000;
  assert.equal(s.tick(now).state, 'watching'); // fresh 2 -> start
  assert.deepEqual(f.commands, ['stop', 'start']);
});

test('supervisor never resumes a bot the USER stopped', () => {
  const f = new FakeEngine();
  f.setLive({running: false}); // user stopped it
  const s = new AutoSupervisor(f, {staleStopAfterSec: 2});
  let now = 0;
  f.setLive({connected: false, stale: true});
  for (let i = 0; i < 5; i++) s.tick((now += 1000));
  f.setLive({connected: true, stale: false});
  for (let i = 0; i < 5; i++) s.tick((now += 1000));
  assert.deepEqual(f.commands, [], 'no stop (not running) and no start');
});

test('supervisor never auto-starts after the user pressed Bot OFF / KILL during a stale pause', () => {
  for (const patch of [{botEnabled: false}, {botEnabled: false, killEngaged: true}]) {
    const f = new FakeEngine();
    const s = new AutoSupervisor(f, {staleStopAfterSec: 2, freshChecksToResume: 1});
    let now = 0;
    f.setLive({connected: false, stale: true});
    for (let i = 0; i < 4; i++) s.tick((now += 1000));
    assert.deepEqual(f.commands, ['stop']);
    f.snap = {...f.snap, ...patch}; // user action while paused
    f.setLive({running: false, connected: true, stale: false});
    for (let i = 0; i < 5; i++) s.tick((now += 1000));
    assert.deepEqual(f.commands, ['stop'], JSON.stringify(patch));
  }
});

test('user presses Live-panel Stop during a stale pause -> data returns -> NO start', () => {
  const f = new FakeEngine();
  const s = new AutoSupervisor(f, {staleStopAfterSec: 2, freshChecksToResume: 1});
  let now = 0;
  f.setLive({connected: false, stale: true});
  for (let i = 0; i < 4; i++) s.tick((now += 1000));
  assert.deepEqual(f.commands, ['stop']); // supervisor paused it
  // botEnabled stays true: the Live panel Stop only sends a bridge command
  s.noteUserCommand('stop');
  f.setLive({running: false, connected: true, stale: false});
  for (let i = 0; i < 6; i++) s.tick((now += 1000));
  assert.deepEqual(f.commands, ['stop'], 'supervisor must not restart a user-stopped bot');
  assert.equal(f.snap.botEnabled, true);

  // User stops while data is still stale (before the supervisor pauses) -> still no start later
  const g = new FakeEngine();
  const t = new AutoSupervisor(g, {staleStopAfterSec: 3, freshChecksToResume: 1});
  now = 0;
  g.setLive({connected: false, stale: true});
  t.tick((now += 1000));
  t.noteUserCommand('stop');
  for (let i = 0; i < 5; i++) t.tick((now += 1000)); // last known state still "running" -> supervisor sends its stop
  g.setLive({running: false, connected: true, stale: false});
  for (let i = 0; i < 6; i++) t.tick((now += 1000));
  assert.ok(!g.commands.includes('start'), g.commands.join(','));
});

test('after the user starts again, normal stale auto-resume works again', () => {
  const f = new FakeEngine();
  const s = new AutoSupervisor(f, {staleStopAfterSec: 2, freshChecksToResume: 1});
  let now = 0;
  s.noteUserCommand('stop');
  s.noteUserCommand('start'); // user restarted
  f.setLive({connected: false, stale: true});
  for (let i = 0; i < 4; i++) s.tick((now += 1000));
  f.setLive({running: false, connected: true, stale: false});
  for (let i = 0; i < 3; i++) s.tick((now += 1000));
  assert.deepEqual(f.commands, ['stop', 'start']);
});

test('a NEW critical anomaly after the user resumed pauses the bot again', () => {
  const f = new FakeEngine();
  const s = new AutoSupervisor(f);
  let now = 0;
  let round = 0;
  const feed = (d: number, t: number) => {
    f.setResult(++round, card(d, SUITS[round % 4]), card(t, SUITS[(round + 1) % 4]));
    s.tick((now += 1000));
  };
  for (let i = 0; i < 13; i++) feed(13, (i % 11) + 1); // 13x Dragon streak -> critical
  assert.deepEqual(f.commands, ['stop']);
  f.setLive({running: false});
  s.tick((now += 1000));
  f.setLive({running: true}); // user restarts
  s.tick((now += 1000));
  feed(1, 13); // Tiger wins -> streak cleared
  for (let i = 0; i < 13; i++) feed((i % 11) + 1, 13); // new 13x Tiger streak
  assert.deepEqual(f.commands, ['stop', 'stop']);
});

test('supervisor stops on critical anomaly and waits for the user', () => {
  const f = new FakeEngine();
  const s = new AutoSupervisor(f);
  let now = 0;
  for (let i = 1; i <= 3; i++) {
    f.setResult(i, card(9, '♥'), card(4, '♣')); // identical feed x3 -> critical
    s.tick((now += 1000));
  }
  assert.equal(s.tick((now += 1000)).state, 'paused-anomaly');
  assert.deepEqual(f.commands, ['stop']);
  // stop not acknowledged yet -> re-sent after 5s
  for (let i = 0; i < 5; i++) s.tick((now += 1000));
  assert.equal(f.commands.filter((c) => c === 'stop').length, 2);
  // site stops, then user restarts manually -> pause clears, no auto start
  f.setLive({running: false});
  s.tick((now += 1000));
  f.setLive({running: true});
  assert.notEqual(s.tick((now += 1000)).state, 'paused-anomaly');
  assert.ok(!f.commands.includes('start'));
});

test('supervisor in SIMULATION turns bot OFF on critical anomaly; disabled = no action', () => {
  const f = new FakeEngine();
  f.snap = {...f.snap, mode: 'SIMULATION', botEnabled: true};
  const sim = (id: number) => {
    f.snap = {...f.snap, lastResult: {...f.snap.lastLiveResult!, roundId: id}};
  };
  const s = new AutoSupervisor(f);
  for (let i = 1; i <= 3; i++) {
    f.setResult(i, card(9, '♥'), card(4, '♣'));
    sim(i);
    s.tick(i * 1000);
  }
  assert.equal(f.snap.botEnabled, false);

  const g = new FakeEngine();
  const off = new AutoSupervisor(g, {enabled: false});
  g.setLive({connected: false, stale: true});
  for (let i = 0; i < 30; i++) off.tick(i * 1000);
  assert.equal(g.pingCount, 0);
  assert.deepEqual(g.commands, []);
});

test('supervisor in LIVE before first game message waits calmly without premature stale/ping errors', () => {
  const f = new FakeEngine();
  f.setLive({connected: false, stale: false, running: false, lastMessageAt: null});
  f.pingLiveBridge = () => {
    f.pingCount += 1;
    return {sent: false, ts: Date.now()};
  };
  const s = new AutoSupervisor(f, {pingEverySec: 3});

  let now = 10_000;
  const st1 = s.tick(now);
  assert.equal(st1.state, 'reconnecting');
  assert.match(st1.headline, /intezar|intezaar|connect/i);
  assert.equal(st1.events.length, 0, 'Must not log false stale/ping warnings on initial wait');

  for (let i = 0; i < 12; i++) {
    now += 1000;
    s.tick(now);
  }
  const latest = s.tick((now += 1000));
  assert.ok(!latest.events.some((e) => e.text.includes('Live data aana band')));
  assert.ok(
    latest.events.some(
      (e) => e.level === 'info' && e.text.includes('connect nahi hua') && e.text.includes('लिंक टैब')
    )
  );
});

