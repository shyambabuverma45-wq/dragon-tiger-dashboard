import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';

import {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import {createCardReveal} from './CardReveal.ts';
import {getLiveBetSideComparison} from './formatters.ts';
import {createStakeTable} from './StakeTable.ts';

const ORIGIN = 'https://game.example.com';

function setupDom(): {cleanup: () => void; container: HTMLElement} {
  const dom = new JSDOM('<!doctype html><html><body><div id="cardRevealMount"></div></body></html>');
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;

  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;

  const container = dom.window.document.getElementById('cardRevealMount')!;

  return {
    container,
    cleanup() {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
    },
  };
}

function feedLive(engine: DragonTigerEngine, stateData: Record<string, unknown>) {
  engine.handleBridgeMessage({
    origin: ORIGIN,
    source: null,
    data: {
      source: 'HBB',
      type: 'state',
      ...stateData,
    },
  });
}

test('CardReveal: in LIVE mode with 0 points, both revealed cards show winner and 0-pts active badge', () => {
  const {cleanup, container} = setupDom();
  try {
    const controller = createCardReveal(container);
    const engine = new DragonTigerEngine();
    engine.setLiveOrigin(ORIGIN);
    engine.setMode('LIVE');

    // Feed state with 0 balance and both cards
    feedLive(engine, {
      roundId: '1001',
      timer: 15,
      balance: 0,
      dragonTotal: 1000,
      tigerTotal: 2000,
      tieTotal: 100,
      dragonCard: {rank: 13, suit: '♠'},
      tigerCard: {rank: 9, suit: '♦'},
      running: true,
    });

    const snap = engine.getSnapshot();
    assert.equal(snap.botBalance, 0);
    assert.equal(snap.lowBalanceHalted, true);

    controller.update(snap);

    const zeroPtsPill = container.querySelector<HTMLElement>('[data-cr="zeroPtsPill"]')!;
    const livePill = container.querySelector<HTMLElement>('[data-cr="livePill"]')!;
    const dragonSlot = container.querySelector<HTMLElement>('[data-slot="Dragon"]')!;
    const tigerSlot = container.querySelector<HTMLElement>('[data-slot="Tiger"]')!;
    const statusSub = container.querySelector<HTMLElement>('[data-cr="statusSub"]')!;
    const vsPill = container.querySelector<HTMLElement>('[data-cr="vsPill"]')!;

    assert.equal(livePill.style.display, 'inline-flex');
    assert.equal(zeroPtsPill.style.display, 'inline-flex');
    assert.match(zeroPtsPill.textContent || '', /0 PTS/i);

    // Both cards revealed
    assert.match(dragonSlot.className, /is-flipped/);
    assert.match(dragonSlot.className, /card-winner/);
    assert.match(tigerSlot.className, /is-flipped/);
    assert.ok(!tigerSlot.className.includes('card-winner'));

    assert.equal(dragonSlot.querySelector('[data-rank]')?.textContent, 'K');
    assert.equal(dragonSlot.querySelector('[data-csuit]')?.textContent, '♠');
    assert.equal(tigerSlot.querySelector('[data-rank]')?.textContent, '9');
    assert.equal(tigerSlot.querySelector('[data-csuit]')?.textContent, '♦');

    assert.equal(vsPill.textContent, 'VS');
    assert.match(statusSub.textContent || '', /Dragon Wins/i);
    assert.match(statusSub.textContent || '', /0 Pts/i);
  } finally {
    cleanup();
  }
});

test('CardReveal: in LIVE mode when only Dragon is dealt first, Dragon card reveals immediately with Dealing status', () => {
  const {cleanup, container} = setupDom();
  try {
    const controller = createCardReveal(container);
    const engine = new DragonTigerEngine();
    engine.setLiveOrigin(ORIGIN);
    engine.setMode('LIVE');

    feedLive(engine, {
      roundId: '1002',
      timer: 10,
      balance: 0,
      dragonTotal: 500,
      tigerTotal: 800,
      tieTotal: 50,
      dragonCard: {rank: 12, suit: '♥'},
      tigerCard: null,
      running: true,
    });

    const snap = engine.getSnapshot();
    controller.update(snap);

    const dragonSlot = container.querySelector<HTMLElement>('[data-slot="Dragon"]')!;
    const tigerSlot = container.querySelector<HTMLElement>('[data-slot="Tiger"]')!;
    const statusSub = container.querySelector<HTMLElement>('[data-cr="statusSub"]')!;
    const vsPill = container.querySelector<HTMLElement>('[data-cr="vsPill"]')!;

    assert.match(dragonSlot.className, /is-flipped/);
    assert.equal(dragonSlot.querySelector('[data-rank]')?.textContent, 'Q');
    assert.equal(dragonSlot.querySelector('[data-csuit]')?.textContent, '♥');

    // Tiger is not yet flipped
    assert.ok(!tigerSlot.className.includes('is-flipped'));
    assert.equal(vsPill.textContent, 'DEALING');
    assert.match(statusSub.textContent || '', /Dragon Dealt: Q♥/i);
    assert.match(statusSub.textContent || '', /Dealing Tiger/i);
  } finally {
    cleanup();
  }
});

test('CardReveal: in LIVE mode when waiting for next deal, previous round cards remain visible', () => {
  const {cleanup, container} = setupDom();
  try {
    const controller = createCardReveal(container);
    const engine = new DragonTigerEngine();
    engine.setLiveOrigin(ORIGIN);
    engine.setMode('LIVE');

    // Round 1 finishes with result
    feedLive(engine, {
      roundId: '2001',
      timer: 2,
      balance: 0,
      dragonTotal: 500,
      tigerTotal: 500,
      tieTotal: 50,
      dragonCard: {rank: 7, suit: '♣'},
      tigerCard: {rank: 10, suit: '♠'},
      running: true,
    });

    // Rollover to Round 2 before new cards are dealt
    feedLive(engine, {
      roundId: '2002',
      timer: 20,
      balance: 0,
      dragonTotal: 100,
      tigerTotal: 100,
      tieTotal: 0,
      dragonCard: null,
      tigerCard: null,
      running: true,
    });

    const snap = engine.getSnapshot();
    assert.ok(snap.lastLiveResult !== null);
    assert.equal(snap.liveCards.dragon, null);
    assert.equal(snap.liveCards.tiger, null);

    controller.update(snap);

    const dragonSlot = container.querySelector<HTMLElement>('[data-slot="Dragon"]')!;
    const tigerSlot = container.querySelector<HTMLElement>('[data-slot="Tiger"]')!;
    const statusSub = container.querySelector<HTMLElement>('[data-cr="statusSub"]')!;

    // Both cards from previous round remain displayed
    assert.match(dragonSlot.className, /is-flipped/);
    assert.match(tigerSlot.className, /is-flipped/);
    assert.equal(dragonSlot.querySelector('[data-rank]')?.textContent, '7');
    assert.equal(tigerSlot.querySelector('[data-rank]')?.textContent, '10');
    assert.match(statusSub.textContent || '', /Round #2001 Result/i);
    assert.match(statusSub.textContent || '', /Waiting for Round #2002/i);
  } finally {
    cleanup();
  }
});

test('getLiveBetSideComparison identifies highest and lowest bet side accurately', () => {
  const dHigh = getLiveBetSideComparison({Dragon: 2500, Tiger: 900, Tie: 100});
  assert.equal(dHigh.highestSide, 'Dragon');
  assert.equal(dHigh.lowestSide, 'Tiger');
  assert.equal(dHigh.highestAmount, 2500);
  assert.equal(dHigh.lowestAmount, 900);
  assert.equal(dHigh.isEqual, false);
  assert.equal(dHigh.hasMainBets, true);

  const tHigh = getLiveBetSideComparison({Dragon: 0, Tiger: 600, Tie: 0});
  assert.equal(tHigh.highestSide, 'Tiger');
  assert.equal(tHigh.lowestSide, 'Dragon');
  assert.equal(tHigh.highestAmount, 600);
  assert.equal(tHigh.lowestAmount, 0);
  assert.equal(tHigh.isEqual, false);
  assert.equal(tHigh.hasMainBets, true);

  const eq = getLiveBetSideComparison({Dragon: 450, Tiger: 450, Tie: 50});
  assert.equal(eq.highestSide, null);
  assert.equal(eq.lowestSide, null);
  assert.equal(eq.isEqual, true);
  assert.equal(eq.hasMainBets, true);

  const empty = getLiveBetSideComparison({Dragon: 0, Tiger: 0, Tie: 0});
  assert.equal(empty.isEqual, true);
  assert.equal(empty.hasMainBets, false);
});

test('StakeTable and CardReveal show which side has Highest Bet and Lowest Bet in LIVE mode', () => {
  const {cleanup, container} = setupDom();
  try {
    const stakeEl = document.createElement('div');
    document.body.appendChild(stakeEl);

    const cardRevealCtrl = createCardReveal(container);
    const stakeTableCtrl = createStakeTable(stakeEl);

    const engine = new DragonTigerEngine();
    engine.setLiveOrigin(ORIGIN);
    engine.setMode('LIVE');

    feedLive(engine, {
      roundId: '3001',
      timer: 14,
      balance: 0,
      dragonTotal: 1200,
      tigerTotal: 3400,
      tieTotal: 200,
      dragonCard: null,
      tigerCard: null,
      running: true,
    });

    const snap = engine.getSnapshot();
    cardRevealCtrl.update(snap);
    stakeTableCtrl.update(snap);

    // StakeTable extremes boxes
    const highBox = stakeEl.querySelector<HTMLElement>('[data-st-extreme="highest"]')!;
    const lowBox = stakeEl.querySelector<HTMLElement>('[data-st-extreme="lowest"]')!;
    assert.match(highBox.textContent || '', /TIGER/i);
    assert.match(highBox.textContent || '', /\$3,400/);
    assert.match(lowBox.textContent || '', /DRAGON/i);
    assert.match(lowBox.textContent || '', /\$1,200/);

    // StakeTable rows have HIGHEST BET & LOWEST BET tags
    const tbodyText = stakeEl.querySelector('[data-st="tbody"]')?.textContent || '';
    assert.match(tbodyText, /DragonLOWEST BET/i);
    assert.match(tbodyText, /TigerHIGHEST BET/i);

    // CardReveal live stakes strip
    const crDragonPill = container.querySelector<HTMLElement>('[data-cr-side="Dragon"]')!;
    const crTigerPill = container.querySelector<HTMLElement>('[data-cr-side="Tiger"]')!;
    assert.match(crDragonPill.textContent || '', /LOWEST BET/i);
    assert.match(crDragonPill.textContent || '', /\$1,200/);
    assert.match(crTigerPill.textContent || '', /HIGHEST BET/i);
    assert.match(crTigerPill.textContent || '', /\$3,400/);

    // Simulation mode hides the live-only extremes banners
    engine.setMode('SIMULATION');
    const simSnap = engine.getSnapshot();
    cardRevealCtrl.update(simSnap);
    stakeTableCtrl.update(simSnap);
    assert.ok(stakeEl.querySelector('[data-st="betExtremes"]')?.classList.contains('hidden'));
    assert.ok(container.querySelector('[data-cr="liveStakes"]')?.classList.contains('hidden'));
  } finally {
    cleanup();
  }
});

test('CardReveal & Engine: renders suitless live cards, ingests Exposure API snapshots, and allows LIVE Dry-Run toggle at 0 balance', () => {
  const {cleanup, container} = setupDom();
  try {
    const controller = createCardReveal(container);
    const engine = new DragonTigerEngine();
    engine.setMode('LIVE');

    const ingested = engine.ingestExposureApiSnapshot({
      ok: true,
      hasTotals: true,
      updatedAt: Date.now(),
      roundId: 'API-901',
      timer: 7,
      balance: 0,
      dragonTotal: 1400,
      tigerTotal: 3100,
      tieTotal: 50,
      dragonCard: {rank: 11},
      tigerCard: '5♠',
    });
    assert.equal(ingested, true);

    let snap = engine.getSnapshot();
    assert.equal(snap.live.viaPostMessage, false);
    assert.equal(snap.live.totalsSource, 'exposure_api');
    assert.equal(snap.lowBalanceHalted, true);
    assert.equal(snap.liveCards.dragon?.rank, 11);
    assert.equal(snap.liveCards.dragon?.label, 'J');
    assert.equal(snap.liveCards.dragon?.suit, '');
    assert.equal(snap.liveCards.tiger?.rank, 5);
    assert.equal(snap.liveCards.tiger?.suit, '♠');

    // LIVE Dry-Run can toggle bot ON even at 0 balance (observer mode)
    engine.setBotEnabled(true);
    snap = engine.getSnapshot();
    assert.equal(snap.botEnabled, true);
    assert.equal(snap.botStatusKind, 'active');

    // Disabling Dry-Run still locks real-money execution when lowBalanceHalted is true
    engine.setBotEnabled(false);
    engine.setLiveDryRun(false);
    engine.setBotEnabled(true);
    assert.equal(engine.getSnapshot().botEnabled, false);

    controller.update(snap);
    const dragonSlot = container.querySelector<HTMLElement>('[data-slot="Dragon"]')!;
    const tigerSlot = container.querySelector<HTMLElement>('[data-slot="Tiger"]')!;
    assert.match(dragonSlot.className, /is-flipped/);
    assert.match(dragonSlot.className, /card-winner/);
    assert.equal(dragonSlot.querySelector('[data-rank]')?.textContent, 'J');
    assert.equal(tigerSlot.querySelector('[data-rank]')?.textContent, '5');
  } finally {
    cleanup();
  }
});
