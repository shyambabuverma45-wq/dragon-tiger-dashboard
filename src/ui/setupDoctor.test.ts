import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {decideBet} from '../engine/DragonTigerEngine.ts';
import {createSetupDoctorCard} from './SetupDoctorCard.ts';
import {SetupClient} from './setupClient.ts';
import type {SimulationSnapshot} from '../types.ts';

function setupDom(): {cleanup: () => void; document: Document} {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', {
    url: 'https://dash.example.com/',
  });
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;

  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;
  Object.defineProperty(globalThis, 'localStorage', {
    value: dom.window.localStorage,
    configurable: true,
    writable: true,
  });

  return {
    document: dom.window.document,
    cleanup: () => {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      if (prevLocalStorage !== undefined) {
        Object.defineProperty(globalThis, 'localStorage', {
          value: prevLocalStorage,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
      dom.window.close();
    },
  };
}

let mockTimerCounter = 20;
function makeGoodSnapshot(timeRemaining?: number): SimulationSnapshot {
  const timer = typeof timeRemaining === 'number' ? timeRemaining : (mockTimerCounter = mockTimerCounter > 2 ? mockTimerCounter - 1 : 20);
  return {
    mode: 'LIVE',
    timeRemaining: timer,
    phase: 'BETTING',
    phaseDuration: 30,
    simulatePlayers: false,
    botEnabled: true,
    killEngaged: false,
    dailyLossLimitHit: false,
    lowBalanceHalted: false,
    botStatusText: 'Active',
    botStatusKind: 'active',
    botBalance: 10000,
    startingBotBalance: 10000,
    roundId: 'R-100',
    playerStakes: {Dragon: 1200, Tiger: 600, Tie: 50},
    botStakes: {Dragon: 0, Tiger: 0, Tie: 0},
    totalStakes: {Dragon: 1200, Tiger: 600, Tie: 50},
    totalTableStake: 1850,
    currentExposure: 600,
    peakExposureThisRound: 600,
    botBetThisRound: 0,
    botBetsCountThisRound: 0,
    remainingBotBudgetThisRound: 1000,
    plannedBet: null,
    dailyTablePnL: 0,
    dailyHouseAccountPnL: 0,
    dailyPlayersOnlyPnL: 0,
    dailyCombinedHousePnL: 0,
    dailyLossUsed: 0,
    cumulativeExposureWithoutBot: 0,
    cumulativeExposureWithBot: 0,
    rows: [],
    lastResult: null,
    lastLiveResult: null,
    auditLog: [],
    exposureHistory: [],
    lastPlayerBetFeed: '',
    liveCards: {dragon: {rank: 13, label: 'K', suit: '♠'}, tiger: {rank: 12, label: 'Q', suit: '♥'}},
    live: {
      origin: 'https://up365.pro',
      originValid: true,
      connected: true,
      stale: false,
      lastMessageAt: Date.now() - 1000,
      lastMessageAgeSec: 1,
      running: true,
      dryRun: true,
      externalStatusText: 'Active',
      externalRoundId: 'R-100',
      messageCount: 10,
      settingsSynced: true,
      autoSetupReport: {
        timestamp: Date.now(),
        found: ['dragon', 'tiger', 'tie', 'dragonBtn', 'tigerBtn', 'tieBtn', 'chips'],
        missing: [],
        readOk: true,
        readError: [],
        sideDetectedCount: 0,
        sideTotalCount: 35,
        sideMissing: [],
        totalsSource: 'dom',
        oddsOnlyDetected: false,
        mainFound: {
          timer: true,
          balance: true,
          dragon: true,
          tiger: true,
          tie: true,
          dragonBtn: true,
          tigerBtn: true,
          tieBtn: true,
          chips: true,
        },
      },
      totalsSource: 'dom',
      oddsOnlyDetected: false,
    },
    liveWizard: {
      lastCoreChangeAt: null,
      dryRunRoundsCompleted: 0,
      liveStarterCapActive: false,
      starterCapAmount: 0,
      balanceVerificationError: '',
    },
    sideBetTotals: {
      dragon: {even: null, odd: null, red: null, black: null, ranks: {} as never},
      tiger: {even: null, odd: null, red: null, black: null, ranks: {} as never},
      pair: null,
    },
    sideBetAvailability: {},
    sideBetPayouts: {},
    sideBetSummary: {
      mainTotal: 1850,
      sideBetTotal: null,
      dragonSideTotal: null,
      tigerSideTotal: null,
      pairTotal: null,
      dragonRanksTotal: null,
      tigerRanksTotal: null,
      availableMarketCount: 0,
      totalMarketCount: 35,
      timestamp: null,
      freshnessMs: null,
      stale: false,
    },
    sideBetHistory: [],
    sideBets: {
      available: false,
      settings: {payouts: {} as never, sevenRefund: 0.5},
      stakes: {} as never,
      totalStake: 0,
      lines: [],
      lastResult: null,
      dailyHousePnL: 0,
      dailyTurnover: 0,
      roundsSettled: 0,
    },
    settings: {
      payouts: {Dragon: 2, Tiger: 2, Tie: 9},
      safety: {
        strategy: 'lowest',
        threshold: 0,
        fixedBet: 0,
        betStep: 1,
        maxBetPerRound: 1000,
        maxBetsPerRound: 1,
        maxDailyLoss: 2500,
        lastNSeconds: 8,
        minBalance: 500,
        dtTieRefund: 0.5,
        tieBetOnEqual: false,
        tieBetAmount: 50,
        maxTieBet: 200,
      },
      bettingDurationSeconds: 30,
      resultDurationSeconds: 10,
    },
  };
}

test('Setup Doctor all-good state results in ready report', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes('/healthz')) {
        return new Response(JSON.stringify({status: 'ok'}), {status: 200});
      }
      return new Response(JSON.stringify({authenticated: true, user: {role: 'master_admin', totpEnabled: true}}), {status: 200});
    }) as typeof fetch;

    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    const doctor = createSetupDoctorCard({
      client,
      getSnapshot: () => makeGoodSnapshot(),
      timerCheckDelayMs: 10,
    });

    doctor.renderTo(mount);
    const report = await doctor.runChecks();

    assert.equal(report.isReady, true);
    assert.ok(report.okCount >= 12);
    assert.match(report.plainText, /Live ke liye taiyaar/);

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor no handshake makes userscript check fail', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    const snap = makeGoodSnapshot();
    snap.live.lastMessageAt = 0; // No handshake

    const doctor = createSetupDoctorCard({
      client,
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });

    const report = await doctor.runChecks();
    const userscriptItem = report.results.find((r) => r.id === 'userscript');
    assert.equal(userscriptItem?.status, 'fail');
    assert.equal(report.isReady, false);

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor stale data makes freshness check fail', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    const snap = makeGoodSnapshot();
    snap.live.stale = true;
    snap.live.lastMessageAt = Date.now() - 20000; // 20s old
    snap.live.lastMessageAgeSec = 20;

    const doctor = createSetupDoctorCard({
      client,
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });

    const report = await doctor.runChecks();
    const freshItem = report.results.find((r) => r.id === 'freshness');
    assert.equal(freshItem?.status, 'warn');

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor never calls any bet, start, or dry-run-off function (read-only guarantee)', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    let betCalled = false;
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes('/bet')) betCalled = true;
      return new Response(JSON.stringify({status: 'ok'}), {status: 200});
    }) as typeof fetch;

    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    const doctor = createSetupDoctorCard({
      client,
      getSnapshot: () => makeGoodSnapshot(),
      timerCheckDelayMs: 10,
    });

    await doctor.runChecks();
    assert.equal(betCalled, false, 'Setup Doctor must be strictly read-only');

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Check (m) Bot decision: with timeRemaining = 5 and large stake gap, reported amount equals decideBet without 4th argument (not 5)', async () => {
  const {cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const snap = makeGoodSnapshot();
    snap.timeRemaining = 5;
    snap.playerStakes = {Dragon: 10000, Tiger: 1000, Tie: 0};
    snap.totalStakes = {Dragon: 10000, Tiger: 1000, Tie: 0};
    snap.settings.safety.maxBetPerRound = 1000;

    const expected = decideBet(
      {Dragon: snap.playerStakes.Dragon, Tiger: snap.playerStakes.Tiger, Tie: snap.playerStakes.Tie},
      snap.settings,
      snap.botBalance
    );

    assert.ok(expected && expected.amount > 5, 'Expected decision amount without 4th param should be > 5');

    const doctor = createSetupDoctorCard({
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });

    const report = await doctor.runChecks();
    const decisionItem = report.results.find((r) => r.id === 'decision');

    assert.ok(decisionItem);
    assert.equal(decisionItem.reason, `Bot is round me ${expected.side} par ${expected.amount} lagata`);
    assert.notEqual(decisionItem.reason, `Bot is round me ${expected.side} par 5 lagata`);

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Check (n) Dry-Run: in SIMULATION mode shows "Simulation (no real bets)" and is safe; in LIVE mode uses snap.live.dryRun', async () => {
  const {cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    // Simulation mode
    const simSnap = makeGoodSnapshot();
    simSnap.mode = 'SIMULATION';
    simSnap.settings.safety.maxBetPerRound = 0;
    const simDoctor = createSetupDoctorCard({
      getSnapshot: () => simSnap,
      timerCheckDelayMs: 10,
    });
    const simReport = await simDoctor.runChecks();
    const simSafety = simReport.results.find((r) => r.id === 'safety');
    assert.equal(simSafety?.status, 'ok');
    assert.match(simSafety?.reason || '', /Dry-Run: Simulation \(no real bets\)/);
    simDoctor.dispose();

    // LIVE mode with dryRun = false
    const liveSnap = makeGoodSnapshot();
    liveSnap.mode = 'LIVE';
    liveSnap.live.dryRun = false;
    const liveDoctor = createSetupDoctorCard({
      getSnapshot: () => liveSnap,
      timerCheckDelayMs: 10,
    });
    const liveReport = await liveDoctor.runChecks();
    const liveSafety = liveReport.results.find((r) => r.id === 'safety');
    assert.equal(liveSafety?.status, 'fail');
    assert.match(liveSafety?.reason || '', /Dry-Run: OFF \(LIVE\)/);
    liveDoctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Check (n) Supervisor: reads real enabled/disabled state from hbb.supervisor.config', async () => {
  const {cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    // Disabled in localStorage
    localStorage.setItem('hbb.supervisor.config', JSON.stringify({enabled: false}));
    const snap = makeGoodSnapshot();
    const doctorDisabled = createSetupDoctorCard({
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });
    const repDisabled = await doctorDisabled.runChecks();
    const safetyDisabled = repDisabled.results.find((r) => r.id === 'safety');
    assert.match(safetyDisabled?.reason || '', /Supervisor: disabled\./);
    doctorDisabled.dispose();

    // Enabled in localStorage
    localStorage.setItem('hbb.supervisor.config', JSON.stringify({enabled: true}));
    const doctorEnabled = createSetupDoctorCard({
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });
    const repEnabled = await doctorEnabled.runChecks();
    const safetyEnabled = repEnabled.results.find((r) => r.id === 'safety');
    assert.match(safetyEnabled?.reason || '', /Supervisor: enabled\./);
    doctorEnabled.dispose();
  } finally {
    localStorage.removeItem('hbb.supervisor.config');
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Check (h) Round & Timer: warns if timer does not change over 2s check', async () => {
  const {cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    // Timer does not change (always 15)
    const stuckSnap = makeGoodSnapshot();
    stuckSnap.timeRemaining = 15;
    const doctorStuck = createSetupDoctorCard({
      getSnapshot: () => stuckSnap,
      timerCheckDelayMs: 10,
    });
    const repStuck = await doctorStuck.runChecks();
    const timerItemStuck = repStuck.results.find((r) => r.id === 'roundTimer');
    assert.equal(timerItemStuck?.status, 'warn');
    assert.match(timerItemStuck?.reason || '', /Timer atka hua hai — site tab active rakhein/);
    doctorStuck.dispose();

    // Timer DOES change (15 -> 13)
    let call = 0;
    const doctorMoving = createSetupDoctorCard({
      getSnapshot: () => {
        const s = makeGoodSnapshot();
        s.timeRemaining = call++ === 0 ? 15 : 13;
        return s;
      },
      timerCheckDelayMs: 10,
    });
    const repMoving = await doctorMoving.runChecks();
    const timerItemMoving = repMoving.results.find((r) => r.id === 'roundTimer');
    assert.equal(timerItemMoving?.status, 'ok');
    assert.match(timerItemMoving?.reason || '', /active read ho raha hai/);
    doctorMoving.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor button shows Checking... state during run', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const mount = document.getElementById('mount')!;
    const doctor = createSetupDoctorCard({
      getSnapshot: () => makeGoodSnapshot(),
      timerCheckDelayMs: 50,
    });
    doctor.renderTo(mount);

    const runBtn = mount.querySelector<HTMLButtonElement>('[data-doc="runBtn"]')!;
    assert.equal(runBtn.disabled, false);

    const promise = doctor.runChecks();
    // During run:
    const activeBtn = mount.querySelector<HTMLButtonElement>('[data-doc="runBtn"]')!;
    assert.equal(activeBtn.disabled, true);
    assert.equal(activeBtn.textContent?.trim(), 'Checking...');

    await promise;
    // After run:
    const recheckBtn = mount.querySelector<HTMLButtonElement>('[data-doc="recheckBtn"]')!;
    assert.equal(recheckBtn.disabled, false);
    assert.equal(recheckBtn.textContent?.trim(), 'Dobara check karo');

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor in SIMULATION mode marks (e), (g), (h), (i), (j), (k) as warning and adds red header line', async () => {
  const {cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const snap = makeGoodSnapshot();
    snap.mode = 'SIMULATION';

    const doctor = createSetupDoctorCard({
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });

    const report = await doctor.runChecks();
    assert.equal(report.isReady, false);
    assert.equal(report.isSimulation, true);

    // Red line at top of plain text
    assert.match(report.plainText, /Dashboard abhi SIMULATION mode me hai — ye report up365 ki nahi hai\./);

    // Checks (e), (g), (h), (i), (j), (k) must NOT show ok (✅), but warn (⚠️) with exact text
    const simWarning = 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.';
    const checkIds = ['userscript', 'freshness', 'roundTimer', 'totals', 'balance', 'selectors'];
    for (const id of checkIds) {
      const item = report.results.find((r) => r.id === id);
      assert.ok(item, `Check ${id} must exist`);
      assert.equal(item.status, 'warn', `Check ${id} must have status warn`);
      assert.equal(item.reason, simWarning, `Check ${id} reason must match simulation warning`);
    }

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor in LIVE mode treats roundId "LIVE-1" as not read warning', async () => {
  const {cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const snap = makeGoodSnapshot();
    snap.mode = 'LIVE';
    snap.roundId = 'LIVE-1';
    snap.live.externalRoundId = 'LIVE-1';

    const doctor = createSetupDoctorCard({
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });

    const report = await doctor.runChecks();
    const timerItem = report.results.find((r) => r.id === 'roundTimer');

    assert.ok(timerItem);
    assert.equal(timerItem.status, 'warn');
    assert.match(timerItem.reason, /Round ID ya timer read nahi ho raha/);
    assert.equal(report.isReady, false);

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('Setup Doctor renders red line banner in DOM in SIMULATION mode', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({status: 'ok'}), {status: 200})) as typeof fetch;

    const mount = document.getElementById('mount')!;
    const snap = makeGoodSnapshot();
    snap.mode = 'SIMULATION';

    const doctor = createSetupDoctorCard({
      getSnapshot: () => snap,
      timerCheckDelayMs: 10,
    });
    doctor.renderTo(mount);

    await doctor.runChecks();

    const banner = mount.querySelector('.doctor-sim-banner');
    assert.ok(banner, 'Red banner must be rendered in DOM');
    assert.match(banner.textContent || '', /Dashboard abhi SIMULATION mode me hai — ye report up365 ki nahi hai\./);

    doctor.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

