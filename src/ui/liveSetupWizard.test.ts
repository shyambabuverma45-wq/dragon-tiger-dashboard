import assert from 'node:assert/strict';
import test from 'node:test';

import {JSDOM} from 'jsdom';

import {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import type {SimulationSnapshot} from '../types.ts';
import {probeServerHealth} from './healthProbe.ts';
import {SetupClient} from './setupClient.ts';
import {detectBrowserKind} from './AutoSetupCard.ts';
import {
  buildLiveConnectionDiagnostics,
  buildWizardApiUrl,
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

test('pingLiveBridge sends ping to liveSource and records pong latency + diagnostics', async () => {
  const engine = new DragonTigerEngine();
  const origin = 'https://game.example.com';
  engine.setLiveOrigin(origin);

  const posted: Array<{msg: unknown; targetOrigin: string}> = [];
  const fakeSource = {
    postMessage(msg: unknown, targetOrigin: string) {
      posted.push({msg, targetOrigin});
      const payload = msg as {source?: string; type?: string; ts?: number};
      if (payload?.source === 'HBB-DASH' && payload?.type === 'ping') {
        engine.handleBridgeMessage({
          origin,
          source: fakeSource as unknown as MessageEventSource,
          data: {
            source: 'HBB',
            type: 'pong',
            pingTs: (payload.ts ?? Date.now()) - 12,
            roundId: 'R-77',
            balance: 0,
            msgs: 3,
          },
        });
      }
    },
  };

  engine.handleBridgeMessage({
    origin,
    source: fakeSource as unknown as MessageEventSource,
    data: {
      source: 'HBB',
      type: 'state',
      roundId: 'R-77',
      timer: 9,
      balance: 0,
      dragonTotal: 500,
      tigerTotal: 900,
      dryRun: true,
      running: false,
    },
  });

  const pingRes = engine.pingLiveBridge();
  assert.equal(pingRes.sent, true);
  assert.ok(
    posted.some(
      (p) =>
        p.targetOrigin === origin &&
        (p.msg as {type?: string}).type === 'ping'
    )
  );

  const snap = engine.getSnapshot();
  assert.ok(snap.live.lastPongAt !== null && snap.live.lastPongAt !== undefined);
  assert.ok(
    typeof snap.live.lastPingLatencyMs === 'number' &&
      snap.live.lastPingLatencyMs >= 12
  );

  const diags = buildLiveConnectionDiagnostics({
    snap,
    serverEncryptionOk: true,
    serverHealthOk: true,
    serverLatencyMs: 8,
  });
  assert.equal(diags.find((d) => d.id === 'server')?.status, 'ok');
  assert.equal(diags.find((d) => d.id === 'origin')?.status, 'ok');
  assert.equal(diags.find((d) => d.id === 'bridge')?.tag, 'CONNECTED');
  assert.match(diags.find((d) => d.id === 'bridge')?.detail ?? '', /Ping/);
  assert.equal(diags.find((d) => d.id === 'stream')?.tag, '0-PTS OK');

  // Interactive checkConnBtn click inside mounted wizard
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchHealthz: async () => true,
      fetchDeploymentHealth: async () => ({
        items: [{key: 'encryption_key', status: 'ok'}],
      }),
    });
    wiz.update(engine.getSnapshot(), true);
    const checkBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="checkConnBtn"]')!;
    const msgBox = mount.querySelector<HTMLElement>('[data-wiz="connDiagMsg"]')!;
    checkBtn.click();
    // Wait for the async check (health fetch + 350ms pong wait) to finish instead of a fixed sleep,
    // which was flaky on slower runs.
    const deadline = Date.now() + 3000;
    while (/जाँच चल रही है/.test(msgBox.textContent ?? '') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(!msgBox.classList.contains('hidden'));
    assert.match(msgBox.textContent ?? '', /दोनों तरफ़ लाइव कनेक्शन OK/);
    wiz.dispose();
  } finally {
    cleanup();
  }
});

test('buildWizardApiUrl uses configured apiBase and Step 3 shows real failure reasons instead of generic error', async () => {
  assert.equal(
    buildWizardApiUrl('/healthz', 'https://api.example.com/agent/'),
    'https://api.example.com/agent/healthz'
  );
  assert.equal(buildWizardApiUrl('/api/setup/deployment-health', ''), '/api/setup/deployment-health');

  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const engine = new DragonTigerEngine();
    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchHealthz: async () => {
        throw new Error('ECONNREFUSED');
      },
      fetchDeploymentHealth: async () => ({
        items: [
          {
            key: 'encryption_key',
            status: 'failed',
            detail: 'SETUP_ENCRYPTION_KEY का फ़ॉर्मेट गलत है (ठीक 64 hex अक्षर आवश्यक हैं)।',
            instruction: 'openssl rand -hex 32 चलाएँ।',
          },
        ],
      }),
    });

    await wiz.refreshServerHealth();
    wiz.update(engine.getSnapshot(), true);
    const serverCard = mount.querySelector<HTMLElement>('[data-wiz-diag="server"]')!;
    assert.match(serverCard.textContent ?? '', /ECONNREFUSED/);
    assert.match(serverCard.textContent ?? '', /64 hex/);

    const checkBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="checkConnBtn"]')!;
    const msgBox = mount.querySelector<HTMLElement>('[data-wiz="connDiagMsg"]')!;
    checkBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.match(msgBox.textContent ?? '', /सर्वर जाँच विफल/);
    assert.match(msgBox.textContent ?? '', /ECONNREFUSED/);
    wiz.dispose();
  } finally {
    cleanup();
  }
});

test('probeServerHealth and SetupClient check /api/healthz first, fall back to /healthz, and Step 3 shows URL, HTTP status, and yellow encryption warning', async () => {
  // 1) Primary /api/healthz succeeds -> does not call /healthz
  const primaryCalls: string[] = [];
  const client = new SetupClient({apiBase: 'https://api.example.com/proxy/'});
  const okProbe = await client.checkHealth((async (url: string | URL | Request) => {
    const u = String(url);
    primaryCalls.push(u);
    return new Response(JSON.stringify({status: 'ok', uptime: 12}), {
      status: 200,
      headers: {'Content-Type': 'application/json'},
    });
  }) as typeof fetch);
  assert.deepEqual(primaryCalls, ['https://api.example.com/proxy/api/healthz']);
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.httpStatus, 200);

  // 2) Primary /api/healthz returns 404 -> falls back to /healthz
  const fallbackCalls: string[] = [];
  const fbProbe = await probeServerHealth({
    apiBase: 'https://api.example.com',
    fetchFn: (async (url: string | URL | Request) => {
      const u = String(url);
      fallbackCalls.push(u);
      if (u.endsWith('/api/healthz')) {
        return new Response('Not Found', {status: 404});
      }
      return new Response(JSON.stringify({status: 'ok'}), {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      });
    }) as typeof fetch,
  });
  assert.deepEqual(fallbackCalls, [
    'https://api.example.com/api/healthz',
    'https://api.example.com/healthz',
  ]);
  assert.equal(fbProbe.ok, true);
  assert.equal(fbProbe.checkedUrl, 'https://api.example.com/healthz');
  assert.equal(fbProbe.httpStatus, 200);

  // 3) Step 3 wizard box immediately shows checked URL + HTTP status and yellow warning while staying OK
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const engine = new DragonTigerEngine();
    const wizardFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/api/healthz')) {
        return new Response(JSON.stringify({status: 'ok', uptime: 5, time: '2026-01-01T00:00:00.000Z'}), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        });
      }
      if (u.endsWith('/api/setup/deployment-health')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                key: 'encryption_key',
                status: 'ok',
                detail: 'Status: auto-persistent — 32-byte key auto-generated and saved in SQLite app_secrets table.',
                instruction:
                  'SETUP_ENCRYPTION_KEY galat format mein hai aur ignore ki gayi; AI Studio Secrets se ise hata dein.',
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}}
        );
      }
      return new Response('Not found', {status: 404});
    }) as typeof fetch;

    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchFn: wizardFetch,
    });
    wiz.update(engine.getSnapshot(), true);
    await wiz.refreshServerHealth();

    const serverCard = mount.querySelector<HTMLElement>('[data-wiz-diag="server"]')!;
    const urlBadge = mount.querySelector<HTMLElement>('[data-wiz-diag-url="server"]')!;
    const warnBox = mount.querySelector<HTMLElement>('[data-wiz-diag-warn="server"]')!;

    assert.ok(serverCard.classList.contains('wiz-item-ok'));
    assert.match(urlBadge.textContent ?? '', /\/api\/healthz/);
    assert.match(urlBadge.textContent ?? '', /HTTP 200/);
    assert.match(
      warnBox.textContent ?? '',
      /SETUP_ENCRYPTION_KEY galat format mein hai aur ignore ki gayi; AI Studio Secrets se ise hata dein\./
    );
    wiz.dispose();
  } finally {
    cleanup();
  }
});

test('LiveSetupWizard pre-locks https://up365.pro by default, enables /api/install/hbb.user.js links, keeps Dry-Run ON, and rejects wildcard', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const engine = new DragonTigerEngine();
    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchHealthz: async () => true,
      fetchDeploymentHealth: async () => ({
        items: [{key: 'encryption_key', status: 'ok'}],
      }),
    });

    await wiz.refreshServerHealth();
    wiz.update(engine.getSnapshot(), true);

    const snap = engine.getSnapshot();
    assert.equal(snap.live.originValid, true);
    assert.equal(snap.live.origin, 'https://up365.pro');
    assert.equal(snap.live.dryRun, true);

    const siteInput = mount.querySelector<HTMLInputElement>('[data-wiz="siteInput"]')!;
    const downloadLink = mount.querySelector<HTMLAnchorElement>('[data-wiz="downloadLink"]')!;
    const installBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="installBtn"]')!;
    const originCard = mount.querySelector<HTMLElement>('[data-wiz-diag="origin"]')!;

    assert.equal(siteInput.value, 'https://up365.pro');
    assert.equal(installBtn.disabled, false);
    assert.match(downloadLink.href, /\/api\/install\/hbb\.user\.js\?site=https%3A%2F%2Fup365\.pro&download=1/);
    assert.ok(originCard.classList.contains('wiz-item-ok'));
    assert.match(originCard.textContent ?? '', /https:\/\/up365\.pro/);

    // Wildcard '*' must still be rejected
    siteInput.value = 'https://*.up365.pro';
    mount.querySelector<HTMLButtonElement>('[data-wiz="saveSiteBtn"]')!.click();
    const siteMsg = mount.querySelector<HTMLElement>('[data-wiz="siteMsg"]')!;
    assert.ok(siteMsg.classList.contains('state-error'));
    assert.equal(engine.getSnapshot().live.origin, 'https://up365.pro');

    wiz.dispose();
  } finally {
    cleanup();
  }
});

test('Wizard Step 4 explains odds-only customer page, keeps Step 7 locked until HBBEmitter/Exposure API delivers real totals', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const engine = new DragonTigerEngine();
    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchHealthz: async () => true,
      fetchDeploymentHealth: async () => ({
        items: [{key: 'encryption_key', status: 'ok'}],
      }),
    });

    await wiz.refreshServerHealth();
    const nowMs = Date.now();
    const baseReady = makeReadySnapshot(nowMs);

    // Odds-only customer page: dragon/tiger DOM totals absent + oddsOnlyDetected:true
    const oddsSnap: SimulationSnapshot = {
      ...baseReady,
      live: {
        ...baseReady.live,
        totalsSource: 'none',
        oddsOnlyDetected: true,
        autoSetupReport: {
          ...baseReady.live.autoSetupReport!,
          readOk: false,
          missing: ['dragon', 'tiger'],
          totalsSource: 'none',
          oddsOnlyDetected: true,
          mainFound: {
            ...baseReady.live.autoSetupReport!.mainFound,
            dragon: false,
            tiger: false,
          },
        },
      },
    };
    wiz.update(oddsSnap, true);

    const launchBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="liveLaunchBtn"]')!;
    const oddsNotice = mount.querySelector<HTMLElement>('[data-wiz="oddsNoticeBox"]')!;
    const sourceBadge = mount.querySelector<HTMLElement>('[data-wiz="totalsSourceBadge"]')!;
    const step4Summary = mount.querySelector<HTMLElement>('[data-wiz="stepSummary4"]')!;
    const copyEmitterBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="copyWizEmitterBtn"]')!;
    const emitterBridgeBox = mount.querySelector<HTMLDetailsElement>('[data-wiz="emitterBridgeBox"]')!;

    assert.equal(launchBtn.disabled, true);
    assert.ok(!oddsNotice.classList.contains('hidden'));
    assert.match(step4Summary.textContent ?? '', /केवल Odds/);
    assert.match(sourceBadge.textContent ?? '', /Odds-Only/);
    assert.equal(emitterBridgeBox.open, true);
    assert.ok(copyEmitterBtn);

    // Once HBBEmitter provides real totals, Step 4 turns green & Step 7 unlocks
    const emitterSnap: SimulationSnapshot = {
      ...baseReady,
      live: {
        ...baseReady.live,
        totalsSource: 'emitter',
        oddsOnlyDetected: false,
        autoSetupReport: {
          ...baseReady.live.autoSetupReport!,
          totalsSource: 'emitter',
          oddsOnlyDetected: false,
        },
      },
    };
    wiz.update(emitterSnap, true);

    assert.equal(launchBtn.disabled, false);
    assert.ok(oddsNotice.classList.contains('hidden'));
    assert.equal(sourceBadge.textContent, 'Source: HBBEmitter');

    // Step 4 Exposure Relay URL input shows full https://.../api/exposure/live URL and Step 1 adminSiteInput appends ?admin=
    const exposureLiveInput = mount.querySelector<HTMLInputElement>('[data-wiz="exposureLiveUrlInput"]')!;
    assert.equal(exposureLiveInput.value, 'https://dash.example.com/api/exposure/live');

    const adminInput = mount.querySelector<HTMLInputElement>('[data-wiz="adminSiteInput"]')!;
    const downloadLink = mount.querySelector<HTMLAnchorElement>('[data-wiz="downloadLink"]')!;
    adminInput.value = 'https://admin.up365.pro/dt';
    mount.querySelector<HTMLButtonElement>('[data-wiz="saveSiteBtn"]')!.click();
    assert.match(downloadLink.href, /admin=https%3A%2F%2Fadmin\.up365\.pro/);

    wiz.dispose();
  } finally {
    cleanup();
  }
});

test('detectBrowserKind recognizes Firefox Android even in Desktop-site mode and openSiteBtn opens linked tab + sets liveSource', async () => {
  assert.equal(
    detectBrowserKind(
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      5
    ),
    'firefox_android'
  );
  assert.equal(
    detectBrowserKind(
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      0
    ),
    'desktop'
  );

  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const engine = new DragonTigerEngine();
    const posted: Array<{msg: unknown; origin: string}> = [];
    const openedCalls: Array<{url: string; target: string; features?: string}> = [];
    const fakePopup = {
      closed: false,
      postMessage(msg: unknown, origin: string) {
        posted.push({msg, origin});
      },
    } as unknown as Window;

    (globalThis.window as unknown as {open: typeof window.open}).open = ((
      url?: string | URL,
      target?: string,
      features?: string
    ) => {
      openedCalls.push({url: String(url ?? ''), target: target ?? '', features});
      return fakePopup;
    }) as typeof window.open;

    const wiz = createLiveSetupWizard(mount, {
      engine,
      lockSiteOrigin: (o) => engine.setLiveOrigin(o),
      onSetDryRunGuard: () => {},
      fetchHealthz: async () => true,
      fetchDeploymentHealth: async () => ({
        items: [{key: 'encryption_key', status: 'ok'}],
      }),
    });

    await wiz.refreshServerHealth();
    wiz.update(engine.getSnapshot(), true);

    const openBtn = mount.querySelector<HTMLButtonElement>('[data-wiz="openSiteBtn"]')!;
    assert.equal(openBtn.disabled, false);
    openBtn.click();

    assert.equal(openedCalls.length, 1);
    assert.equal(openedCalls[0].url, 'https://up365.pro');
    assert.equal(openedCalls[0].target, 'hbb_game_tab');
    assert.equal(openedCalls[0].features, undefined);
    assert.ok(
      posted.some(
        (p) =>
          p.origin === 'https://up365.pro' &&
          (p.msg as {source?: string; type?: string}).source === 'HBB-DASH' &&
          (p.msg as {source?: string; type?: string}).type === 'ping'
      ),
      'Opening linked tab must immediately enable and send ping to game window'
    );

    const step2Msg = mount.querySelector<HTMLElement>('[data-wiz="step2Msg"]')!;
    assert.match(step2Msg.textContent ?? '', /लिंक टैब में खुल गया/);
    wiz.dispose();
  } finally {
    cleanup();
  }
});


