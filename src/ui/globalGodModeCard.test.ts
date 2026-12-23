import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
import {renderGlobalGodModeMarkup, type GlobalFeedPayloadDto} from './GlobalGodModeCard.ts';
import type {GlobalLiveAnalytics} from '../engine/globalTotalReader.ts';

function makeUnavailableState(): GlobalLiveAnalytics {
  return {
    sourceOrigin: 'https://up365.pro',
    transport: 'none',
    scope: 'unavailable',
    status: 'unavailable',
    hasGlobalTotals: false,
    availabilityMessage:
      'UP365 Global Aggregate Data server-side se available nahi hai (HTTP 403 · Cloudflare/WAF protected).',
    roundId: null,
    roundStartTime: null,
    countdown: null,
    dragonTotal: null,
    tigerTotal: null,
    tieTotal: null,
    dragonBets: null,
    tigerBets: null,
    tieBets: null,
    activePlayers: null,
    highestSide: null,
    lowestSide: null,
    isEqual: false,
    difference: null,
    highestPct: null,
    lowestPct: null,
    distribution: null,
    tieExposure: null,
    currentExposure: null,
    lastUpdateAt: null,
    lastUpdateMs: null,
    serverTimeOffsetMs: null,
    stale: true,
    ageMs: null,
    missingFields: [],
    shift: null,
    aiSummary: 'UP365 Global Aggregate Data server-side se available nahi hai.',
    alerts: [
      {
        id: 'cf-1',
        level: 'error',
        code: 'CLOUDFLARE_BLOCK',
        message: 'Cloudflare/WAF blocked HTTP 403.',
        at: '2026-12-23T10:00:00.000Z',
      },
    ],
    stats: {
      eventsAccepted: 0,
      duplicatesBlocked: 0,
      outOfOrderBlocked: 0,
      scopeRejected: 0,
      roundsArchived: 0,
      reconnectAttempts: 0,
    },
  };
}

test('GlobalGodModeCard shows honest unavailable banner and never guesses totals or Highest/Lowest side', () => {
  const payload: GlobalFeedPayloadDto = {
    ok: true,
    state: makeUnavailableState(),
    lastInspection: {
      targetUrl: 'https://up365.pro/',
      checkedAt: '2026-12-23T10:00:00.000Z',
      reachable: true,
      httpStatus: 403,
      serverHeader: 'cloudflare',
      contentType: 'text/html',
      cloudflareDetected: true,
      globalFeedDetected: false,
      wsUrlHint: null,
      verdict: 'Cloudflare protected.',
    },
    history: [],
  };

  const dom = new JSDOM(renderGlobalGodModeMarkup(payload, {isMasterAdmin: true}));
  const doc = dom.window.document;

  const banner = doc.querySelector('[data-gm="honestyBanner"]');
  assert.ok(banner);
  assert.match(banner.textContent ?? '', /Global Website Totals Unavailable/);
  assert.match(banner.textContent ?? '', /Cloudflare\/WAF protected/);
  assert.match(banner.textContent ?? '', /fake\/sample/i);

  assert.equal(doc.querySelector('[data-gm="dragonTotal"]')?.textContent?.trim(), 'N/A');
  assert.equal(doc.querySelector('[data-gm="tigerTotal"]')?.textContent?.trim(), 'N/A');
  assert.equal(doc.querySelector('[data-gm="tieTotal"]')?.textContent?.trim(), 'N/A');
  assert.equal(doc.querySelector('[data-gm="highestSide"]')?.textContent?.trim(), 'Data Unavailable');
  assert.equal(doc.querySelector('[data-gm="lowestSide"]')?.textContent?.trim(), 'Data Unavailable');
  assert.equal(doc.querySelector('[data-gm="statusBadge"]')?.textContent?.trim(), 'GLOBAL DATA UNAVAILABLE');
  assert.ok(doc.querySelector('[data-gm="configForm"]'));
});

test('GlobalGodModeCard renders real global totals, bets, active players, Highest/Lowest, distribution bar & archived rounds', () => {
  const payload: GlobalFeedPayloadDto = {
    ok: true,
    state: {
      ...makeUnavailableState(),
      transport: 'websocket',
      scope: 'global_aggregate',
      status: 'connected',
      hasGlobalTotals: true,
      stale: false,
      availabilityMessage: 'Authorized global_aggregate feed active (websocket).',
      roundId: 'UP-2026-88',
      countdown: 9,
      dragonTotal: 75000,
      tigerTotal: 25000,
      tieTotal: 5000,
      dragonBets: 310,
      tigerBets: 120,
      tieBets: 25,
      activePlayers: 420,
      highestSide: 'Dragon',
      lowestSide: 'Tiger',
      difference: 50000,
      highestPct: 75,
      lowestPct: 25,
      distribution: {dragonPct: 71.43, tigerPct: 23.81, tiePct: 4.76},
      tieExposure: 0,
      lastUpdateAt: '2026-12-23T10:05:00.000Z',
      aiSummary: 'Round UP-2026-88: Highest Bet Side Dragon (75%) aur Lowest Bet Side Tiger (25%) hai.',
      alerts: [],
    },
    history: [
      {
        sourceOrigin: 'https://up365.pro',
        roundId: 'UP-2026-87',
        transport: 'websocket',
        dragonTotal: 40000,
        tigerTotal: 60000,
        tieTotal: 2000,
        dragonBets: 100,
        tigerBets: 150,
        tieBets: 10,
        activePlayers: 240,
        highestSide: 'Tiger',
        lowestSide: 'Dragon',
        difference: 20000,
        highestPct: 60,
        lowestPct: 40,
        tieExposure: 0,
        roundStartedAt: null,
        lastEventAt: '2026-12-23T10:04:00.000Z',
        archivedAt: '2026-12-23T10:04:05.000Z',
      },
    ],
  };

  const dom = new JSDOM(renderGlobalGodModeMarkup(payload, {isMasterAdmin: false}));
  const doc = dom.window.document;

  assert.equal(doc.querySelector('[data-gm="honestyBanner"]'), null);
  assert.equal(doc.querySelector('[data-gm="statusBadge"]')?.textContent?.trim(), 'LIVE CONNECTED');
  assert.equal(doc.querySelector('[data-gm="roundId"]')?.textContent?.trim(), 'UP-2026-88');
  assert.equal(doc.querySelector('[data-gm="countdown"]')?.textContent?.trim(), '9s');
  assert.equal(doc.querySelector('[data-gm="activePlayers"]')?.textContent?.trim(), '420');
  assert.equal(doc.querySelector('[data-gm="dragonTotal"]')?.textContent?.trim(), '$75,000');
  assert.equal(doc.querySelector('[data-gm="tigerTotal"]')?.textContent?.trim(), '$25,000');
  assert.equal(doc.querySelector('[data-gm="highestSide"]')?.textContent?.trim(), 'Dragon');
  assert.equal(doc.querySelector('[data-gm="lowestSide"]')?.textContent?.trim(), 'Tiger');
  assert.equal(doc.querySelector('[data-gm="difference"]')?.textContent?.trim(), '$50,000');
  assert.equal(doc.querySelector('.gm-dist-seg.is-dragon')?.getAttribute('style'), 'width:71.43%');
  assert.match(doc.querySelector('.gm-table tbody')?.textContent ?? '', /UP-2026-87/);
  assert.equal(doc.querySelector('[data-gm="configForm"]'), null);
});
