import assert from 'node:assert/strict';
import test from 'node:test';

import {JSDOM} from 'jsdom';

import {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import type {SimulationSnapshot} from '../types.ts';
import {
  createLiveSetupWizard,
  evaluateLiveWizardState,
  LIVE_WIZARD_STORAGE_KEY,
  loadWizardState,
  saveWizardState,
  type LiveWizardPersistedState,
} from './LiveSetupWizard.ts';

function setupDom(): {cleanup: () => void; document: Document} {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', {
    url: 'https://dash.example.com/',
  });
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevNavigator = (globalThis as Record<string, unknown>).navigator;

  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });

  return {
    document: dom.window.document,
    cleanup: () => {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
      });
    },
  };
}

function makeReadySnapshot(nowMs: number, overrides?: Partial<SimulationSnapshot>): SimulationSnapshot {
  const engine = new DragonTigerEngine();
  const base = engine.getSnapshot();
  return {
    ...base,
    mode: 'LIVE',
    live: {
      origin: 'https://game.example.com',
      originValid: true,
      connected: true,
      stale: false,
      lastMessageAt: nowMs - 2000,
      lastMessageAgeSec: 2,
      running: false,
      dryRun: true,
      externalStatusText: 'Connected',
      externalRoundId: 'LIVE-11',
      messageCount: 15,
      settingsSynced: true,
      autoSetupReport: {
        timestamp: nowMs - 1500,
        found: ['timer', 'balance', 'dragon', 'tiger', 'dragonBtn', 'tigerBtn', 'amountInput'],
        missing: [],
        readOk: true,
        readError: [],
        sideDetectedCount: 12,
        sideTotalCount: 35,
        sideMissing: [],
        mainFound: {
          timer: true,
          balance: true,
          dragon: true,
          tiger: true,
          tie: true,
          dragonBtn: true,
          tigerBtn: true,
          tieBtn: true,
          amountInput: true,
          chips: false,
          confirmBtn: true,
        },
      },
    },
    liveWizard: {
      lastCoreChangeAt: nowMs - 3000,
      dryRunRoundsCompleted: 10,
      liveStarterCapActive: false,
      starterCapAmount: 0,
      balanceVerificationError: '',
    },
    ...overrides,
  };
}

test('Step 3 shows Hindi waiting prompt, connected green state, and stale warning after >10s', () => {
  const nowMs = 1_700_000_000_000;
  const persisted: LiveWizardPersistedState = {
    siteOrigin: 'https://game.example.com',
    dryRunRoundsCompleted: 0,
    acknowledgedSteps: {step2Installed: true},
  };

  // 1) Waiting for first message
  const baseSnap = makeReadySnapshot(nowMs);
  const waitingEval = evaluateLiveWizardState({
    snap: {
      ...baseSnap,
      live: {
        ...baseSnap.live,
        connected: false,
        lastMessageAt: null,
        lastMessageAgeSec: null,
        messageCount: 0,
      },
    },
    persisted,
    serverEncryptionOk: true,
    nowMs,
  });
  const step3Wait = waitingEval.steps.find((s) => s.step === 3)!;
  assert.equal(step3Wait.status, 'pending');
  assert.equal(step3Wait.summary, 'अपनी साइट खोलकर लॉग इन करो, HBB पैनल दिखेगा।');

  // 2) Connected (< 10s)
  const connEval = evaluateLiveWizardState({
    snap: baseSnap,
    persisted,
    serverEncryptionOk: true,
    nowMs,
  });
  assert.equal(connEval.steps.find((s) => s.step === 3)?.status, 'done');

  // 3) Stale > 10s
  const staleEval = evaluateLiveWizardState({
    snap: {
      ...baseSnap,
      live: {
        ...baseSnap.live,
        connected: false,
        stale: true,
        lastMessageAt: nowMs - 14_000,
        lastMessageAgeSec: 14,
      },
    },
    persisted,
    serverEncryptionOk: true,
    nowMs,
  });
  const step3Stale = staleEval.steps.find((s) => s.step === 3)!;
  assert.equal(step3Stale.status, 'warn');
  assert.match(step3Stale.summary, /संपर्क टूटा/);
});

test('Step 7 LIVE button stays disabled until ALL 5 Pre-flight gates pass', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const engine = new DragonTigerEngine();
    let healthOk = false;
    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchDeploymentHealth: async () => ({
        checks: [{id: 'encryption_key', status: healthOk ? 'ok' : 'error'}],
      }),
    });

    await wiz.refreshServerHealth();
    const launchBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="liveLaunchBtn"]')!;
    const nowMs = Date.now();
    const ready = makeReadySnapshot(nowMs);

    // Server key not ok -> disabled
    wiz.update(ready, true);
    assert.equal(launchBtn.disabled, true);

    // Enable server health
    healthOk = true;
    await wiz.refreshServerHealth();
    assert.equal(launchBtn.disabled, false);

    // Missing bet button -> disabled
    wiz.update(
      {
        ...ready,
        live: {
          ...ready.live,
          autoSetupReport: {
            ...ready.live.autoSetupReport!,
            mainFound: {...ready.live.autoSetupReport!.mainFound, dragonBtn: false},
          },
        },
      },
      true
    );
    assert.equal(launchBtn.disabled, true);

    // < 10 Dry-Run rounds -> disabled
    wiz.update(
      {
        ...ready,
        liveWizard: {...ready.liveWizard, dryRunRoundsCompleted: 9},
      },
      true
    );
    assert.equal(launchBtn.disabled, true);

    // Stale core change (>20s) -> disabled
    wiz.update(
      {
        ...ready,
        liveWizard: {...ready.liveWizard, lastCoreChangeAt: nowMs - 25_000},
      },
      true
    );
    assert.equal(launchBtn.disabled, true);

    // All 5 green again -> enabled
    wiz.update(ready, true);
    assert.equal(launchBtn.disabled, false);

    wiz.dispose();
  } finally {
    cleanup();
  }
});

test('wizard localStorage state strictly strips passwords, userIds, tokens, and encryption keys', () => {
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };

  saveWizardState(
    {
      siteOrigin: 'https://my-site.example.com/path',
      dryRunRoundsCompleted: 7,
      acknowledgedSteps: {step2Installed: true, password: 'bad'},
      password: 'super-secret-password',
      pass: 'pw123',
      userId: 'user-999',
      token: 'tok-xyz',
      encryptionKey: '0123456789abcdef0123456789abcdef',
    },
    mockStorage
  );

  const raw = map.get(LIVE_WIZARD_STORAGE_KEY) ?? '';
  assert.ok(raw.includes('https://my-site.example.com'));
  assert.ok(!/super-secret-password|pw123|user-999|tok-xyz|encryptionKey|password/i.test(raw));

  const loaded = loadWizardState(mockStorage);
  assert.equal(loaded.siteOrigin, 'https://my-site.example.com');
  assert.equal(loaded.dryRunRoundsCompleted, 7);
  assert.equal(loaded.acknowledgedSteps.step2Installed, true);
});

test('engine starter bet cap engages on first LIVE launch and clears when user raises maxBetPerRound, and post-bet balance failure halts bot', () => {
  const engine = new DragonTigerEngine();
  engine.updateSafety({maxBetPerRound: 1200, betStep: 50});
  const starterCap = engine.armLiveStarterCap();

  assert.equal(starterCap, 50); // min(10% of 1200 = 120, betStep = 50)
  assert.equal(engine.getSnapshot().liveWizard.liveStarterCapActive, true);
  assert.equal(engine.getSnapshot().settings.safety.maxBetPerRound, 50);

  // User manually raises maxBetPerRound in Settings -> clears starter cap notice
  engine.updateSafety({maxBetPerRound: 500});
  assert.equal(engine.getSnapshot().liveWizard.liveStarterCapActive, false);
  assert.equal(engine.getSnapshot().settings.safety.maxBetPerRound, 500);

  // Live post-bet verification failure halts bot with clear Hindi alert
  engine.setMode('LIVE');
  engine.importManualData(
    JSON.stringify({
      type: 'state',
      roundId: 'LV-1',
      timer: 5,
      balance: 5000,
      dragonTotal: 100,
      tigerTotal: 200,
      dryRun: false,
      running: true,
      timestamp: 1000,
    })
  );
  assert.equal(engine.getSnapshot().botEnabled, true);

  engine.importManualData(
    JSON.stringify({
      type: 'bet',
      roundId: 'LV-1',
      side: 'Dragon',
      amount: 50,
      reason: 'Dragon lower',
      verification: 'live-unverified',
      timestamp: 1500,
    })
  );
  const haltedSnap = engine.getSnapshot();
  assert.equal(haltedSnap.botEnabled, false);
  assert.match(haltedSnap.liveWizard.balanceVerificationError, /balance कम नहीं हुआ/);
});
