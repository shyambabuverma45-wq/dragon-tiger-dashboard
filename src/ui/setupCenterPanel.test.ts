import assert from 'node:assert/strict';
import test from 'node:test';

import {JSDOM} from 'jsdom';

import {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import type {SetupBootstrapState} from '../setup/types.ts';
import type {SimulationSnapshot} from '../types.ts';
import {SetupApiError, SetupClient} from './setupClient.ts';
import {createSetupCenterPanel} from './SetupCenterPanel.ts';

function setupDom(): {cleanup: () => void; document: Document} {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', {
    url: 'https://dash.example.com/',
  });
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevFormData = (globalThis as Record<string, unknown>).FormData;

  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;
  (globalThis as Record<string, unknown>).FormData = dom.window.FormData;

  return {
    document: dom.window.document,
    cleanup: () => {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).FormData = prevFormData;
    },
  };
}

function makeBootstrapState(overrides?: Partial<SetupBootstrapState>): SetupBootstrapState {
  return {
    needsMasterAdmin: false,
    setupTokenRequired: false,
    require2fa: true,
    aiAvailable: true,
    ephemeralDiskWarning: null,
    authenticated: true,
    user: {
      id: 1,
      username: 'zxc001',
      role: 'master_admin',
      totpEnabled: false,
      disabled: false,
      failedAttempts: 0,
      lockedUntil: null,
      createdAt: '2026-12-09T00:00:00.000Z',
    },
    csrfToken: 'csrf-tok',
    steps: [
      {step: 1, key: 'auth', title: 'Login and Admin', status: 'ok', reason: 'Authenticated.'},
      {step: 2, key: 'conn', title: 'Website Connection', status: 'failed', reason: 'HTTP 403'},
      {step: 3, key: 'disc', title: 'Auto Integration', status: 'not_started', reason: 'Pending'},
      {step: 4, key: 'limit', title: 'Bet Limit Presets', status: 'ok', reason: '1000'},
      {step: 5, key: 'risk', title: 'Strategy & Risk', status: 'ok', reason: 'lowest'},
      {step: 6, key: 'test', title: 'Test & Dry Run', status: 'not_started', reason: 'Pending'},
      {step: 7, key: 'bot', title: 'Start & Control', status: 'pending', reason: 'Blocked'},
      {step: 8, key: 'backup', title: 'Backup & Export', status: 'ok', reason: 'Ready'},
      {step: 9, key: 'health', title: 'Deployment Health', status: 'ok', reason: 'OK'},
    ],
    completedCount: 5,
    totalSteps: 9,
    startAllowed: false,
    blockingStep: 2,
    blockingReason: 'HTTP 403',
    connection: {
      siteUrl: 'https://up365.pro/',
      adminLoginUrl: '',
      hasHouseUsername: false,
      hasHousePassword: false,
      hasAdminCredentials: false,
      hasApiKey: false,
      status: 'error',
      lastTestedAt: null,
      lastError: '',
      updatedAt: '2026-12-09T00:00:00.000Z',
    },
    discovery: {
      siteUrl: 'https://up365.pro/',
      endpoints: {
        totalsUrl: '',
        roundUrl: '',
        balanceUrl: '',
        betUrl: '',
        wsUrl: '',
        loginUrl: '',
        openApiUrl: '',
      },
      fieldMapping: {
        roundId: 'roundId',
        timer: 'timer',
        dragonTotal: 'dragonTotal',
        tigerTotal: 'tigerTotal',
        tieTotal: 'tieTotal',
        balance: 'balance',
        betSide: 'side',
        betAmount: 'amount',
      },
      confidence: {
        roundId: 'unmapped',
        timer: 'unmapped',
        dragonTotal: 'unmapped',
        tigerTotal: 'unmapped',
        tieTotal: 'unmapped',
        balance: 'unmapped',
        betSide: 'unmapped',
        betAmount: 'unmapped',
      },
      pollSamples: [],
      verified: false,
      totalsAvailable: false,
      blockedReason: '',
      houseOnlyTotalsUrl: '',
      capturedRequestNotes: '',
      updatedAt: '2026-12-09T00:00:00.000Z',
    },
    settingsBundle: {
      betLimitPreset: '1000',
      betLimit: 1000,
      dailyLossWarning: '',
      settings: {
        strategy: 'lowest',
        threshold: 0,
        betStep: 1,
        dtTieRefund: 0.5,
        lastNSeconds: 8,
        maxEntriesPerRound: 1,
        tieBetAmount: 50,
        maxTieBet: 200,
        tieBetOnEqual: false,
        payoutDragon: 2,
        payoutTiger: 2,
        payoutTie: 9,
        maxVpPerRound: 1000,
        maxDailyLoss: 2500,
        minBalance: 500,
        exposureThreshold: 0,
        circuitBreakerEnabled: true,
        duplicateEntryProtection: true,
        staleDataSeconds: 2,
      },
      updatedBy: 'zxc001',
      updatedAt: '2026-12-09T00:00:00.000Z',
    },
    lastSelfTest: null,
    liveStrip: {
      connection: 'disconnected',
      roundId: '-',
      timer: null,
      dragonTotal: null,
      tigerTotal: null,
      tieTotal: null,
      balance: null,
      running: false,
      dryRun: true,
      manualOverride: false,
      killed: false,
      lastError: '',
      blockedReason: null,
      updatedAt: '2026-12-09T00:00:00.000Z',
    },
    deploymentHealth: [],
    users: [],
    houseAccounts: [],
    loginHistory: [],
    auditLog: [],
    backups: [],
    ...overrides,
  };
}

function makeBridgeSnap(mode: 'LIVE' | 'SIMULATION', connected: boolean): SimulationSnapshot {
  const engine = new DragonTigerEngine();
  const base = engine.getSnapshot();
  return {
    ...base,
    mode,
    phase: 'BETTING',
    timeRemaining: 6,
    botBalance: 4500,
    playerStakes: {Dragon: 1725, Tiger: 3125, Tie: 725},
    live: {
      ...base.live,
      origin: 'https://up365.pro',
      originValid: true,
      connected,
      stale: false,
      lastMessageAt: connected ? Date.now() : null,
      lastMessageAgeSec: connected ? 1 : null,
      externalRoundId: 'LIVE-R42',
      totalsSource: 'dom',
      oddsOnlyDetected: false,
    },
  };
}

test('SetupCenterPanel deduplicates Cloudflare HTTP 403 message and exposes Browser Bridge buttons', async () => {
  const {document, cleanup} = setupDom();
  try {
    const wafMsg =
      'Website Cloudflare/WAF (HTTP 403) server-side requests ko block kar rahi hai (yeh House ID/API key ki galti nahi hai). Live / Import tab me "गेम साइट खोलें (लिंक टैब)" + Userscript ya Exposure Relay API (/api/exposure/push) use karein.';

    const wafState = makeBootstrapState({
      liveStrip: {
        connection: 'error',
        roundId: '-',
        timer: null,
        dragonTotal: null,
        tigerTotal: null,
        tieTotal: null,
        balance: null,
        running: false,
        dryRun: true,
        manualOverride: false,
        killed: false,
        lastError: wafMsg,
        blockedReason: null,
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
    });

    const mockClient = new SetupClient({apiBase: 'https://dash.example.com'});
    mockClient.bootstrap = async () => wafState;
    mockClient.connectLiveSocket = () => {};
    mockClient.quickStart = async () => {
      throw new SetupApiError(wafMsg, 400, {state: wafState});
    };

    const bridgeCalls: Array<{siteUrl?: string; openLinkedTab?: boolean}> = [];
    const mount = document.getElementById('mount')!;
    const ctrl = createSetupCenterPanel(mount, {
      client: mockClient,
      onOpenLiveBridge: (siteUrl, openLinkedTab) => {
        bridgeCalls.push({siteUrl, openLinkedTab});
      },
    });

    ctrl.onActivated();
    await new Promise((r) => setTimeout(r, 10));

    // Trigger Quick Launch error (same error message in both liveStrip.lastError and bannerMsg)
    const quickForm = mount.querySelector<HTMLFormElement>('[data-form="quick-start"]')!;
    quickForm.dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 10));

    const html = mount.innerHTML;
    const occurrences = html.split('Cloudflare/WAF (HTTP 403)').length - 1;
    assert.equal(occurrences, 1, 'Cloudflare HTTP 403 message must appear only once');

    const handoffBtn = mount.querySelector<HTMLButtonElement>(
      '[data-setup-handoff] [data-action="open-live-linked-tab"]'
    )!;
    assert.ok(handoffBtn, 'Browser Bridge linked tab button must render inside handoff card');
    handoffBtn.click();

    const liveTabBtn = mount.querySelector<HTMLButtonElement>(
      '[data-setup-handoff] [data-action="open-live-bridge"]'
    )!;
    assert.ok(liveTabBtn, 'Userscript / Live tab button must render inside handoff card');
    liveTabBtn.click();

    assert.deepEqual(bridgeCalls, [
      {siteUrl: 'https://up365.pro/', openLinkedTab: true},
      {siteUrl: 'https://up365.pro/', openLinkedTab: false},
    ]);

    ctrl.dispose();
  } finally {
    cleanup();
  }
});

test('SetupCenterPanel live strip mirrors Browser Bridge in LIVE mode without leaking SIMULATION stakes or clobbering inputs', async () => {
  const {document, cleanup} = setupDom();
  try {
    const initialState = makeBootstrapState();
    const mockClient = new SetupClient({apiBase: 'https://dash.example.com'});
    const pushedPayloads: Array<{dragonTotal: number; tigerTotal: number}> = [];
    mockClient.bootstrap = async () => initialState;
    mockClient.connectLiveSocket = () => {};
    mockClient.pushExposure = async (payload) => {
      pushedPayloads.push({dragonTotal: payload.dragonTotal, tigerTotal: payload.tigerTotal});
      return {ok: true};
    };

    const mount = document.getElementById('mount')!;
    const ctrl = createSetupCenterPanel(mount, {client: mockClient});
    ctrl.onActivated();
    await new Promise((r) => setTimeout(r, 10));

    // Edit an input inside Quick Launch and ensure live updates do NOT overwrite it
    const siteInput = mount.querySelector<HTMLInputElement>('[data-form="quick-start"] input[name="siteUrl"]')!;
    siteInput.value = 'https://custom-table.example.com/';

    // SIMULATION mode + connected bridge must NOT leak simulated playerStakes (1725 / 3125)
    ctrl.updateLiveSnapshot(makeBridgeSnap('SIMULATION', true));
    const stripSim = mount.querySelector<HTMLElement>('[data-setup-strip]')!;
    assert.match(stripSim.textContent ?? '', /BRIDGE CONNECTED/);
    assert.doesNotMatch(stripSim.textContent ?? '', /1,725|3,125/);
    assert.equal(siteInput.value, 'https://custom-table.example.com/');
    assert.equal(pushedPayloads.length, 0);

    // LIVE mode + connected bridge populates live Dragon/Tiger/Tie totals and syncs to /api/exposure/push
    ctrl.updateLiveSnapshot(makeBridgeSnap('LIVE', true));
    const stripLive = mount.querySelector<HTMLElement>('[data-setup-strip]')!;
    assert.match(stripLive.textContent ?? '', /BRIDGE CONNECTED/);
    assert.match(stripLive.textContent ?? '', /LIVE-R42/);
    assert.match(stripLive.textContent ?? '', /1,725/);
    assert.match(stripLive.textContent ?? '', /3,125/);
    assert.equal(siteInput.value, 'https://custom-table.example.com/');
    assert.deepEqual(pushedPayloads, [{dragonTotal: 1725, tigerTotal: 3125}]);

    ctrl.dispose();
  } finally {
    cleanup();
  }
});

test('SetupCenterPanel renders red ephemeral disk warning banner only for master_admin', async () => {
  const {document, cleanup} = setupDom();
  try {
    const warningMsg =
      '[DATA WARNING] Users, passwords and 2FA are stored in SQLite on a temporary disk and will be lost on restart. Add a Render Persistent Disk at /opt/render/project/src/.agent-data and set RENDER_DISK_MOUNTED=true.';

    const mockClient = new SetupClient({apiBase: 'https://dash.example.com'});
    mockClient.connectLiveSocket = () => {};

    // 1. master_admin sees the red banner
    mockClient.bootstrap = async () => makeBootstrapState({ephemeralDiskWarning: warningMsg});
    const mountAdmin = document.getElementById('mount')!;
    const ctrlAdmin = createSetupCenterPanel(mountAdmin, {client: mockClient});
    ctrlAdmin.onActivated();
    await new Promise((r) => setTimeout(r, 10));
    const bannerEl = mountAdmin.querySelector<HTMLElement>('[data-setup-ephemeral-disk-warn]');
    assert.ok(bannerEl, 'Red ephemeral disk warning banner must appear for master_admin');
    assert.ok(bannerEl.classList.contains('setup-banner') && bannerEl.classList.contains('is-failed'));
    assert.equal(bannerEl.textContent, warningMsg);
    ctrlAdmin.dispose();

    // 2. operator does NOT see the banner even if present in state
    const baseState = makeBootstrapState({ephemeralDiskWarning: warningMsg});
    mockClient.bootstrap = async () => ({
      ...baseState,
      user: {...baseState.user!, role: 'operator'},
    });
    const ctrlOp = createSetupCenterPanel(mountAdmin, {client: mockClient});
    ctrlOp.onActivated();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mountAdmin.querySelector('[data-setup-ephemeral-disk-warn]'), null);
    ctrlOp.dispose();
  } finally {
    cleanup();
  }
});

