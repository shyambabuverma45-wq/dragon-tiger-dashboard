import assert from 'node:assert/strict';
import test from 'node:test';

import {JSDOM} from 'jsdom';

import type {SetupBootstrapState} from '../setup/types.ts';
import {createHeader} from './Header.ts';
import {
  createHomeLoginPage,
  createIdleMonitor,
  mountAuthGate,
  SERVER_UNREACHABLE_MSG,
  TOTP_SETUP_INSTRUCTIONS,
} from './HomeLoginPage.ts';
import {SetupApiError, SetupClient} from './setupClient.ts';

function setupDom(): {
  cleanup: () => void;
  document: Document;
  dom: JSDOM;
} {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="mount"></div><div id="hdr"></div></body></html>',
    {url: 'https://dash.example.com/'}
  );

  const globals = globalThis as Record<string, unknown>;
  const prev = {
    window: globals.window,
    document: globals.document,
    FormData: globals.FormData,
    Event: globals.Event,
    KeyboardEvent: globals.KeyboardEvent,
    ClipboardEvent: globals.ClipboardEvent,
    HTMLElement: globals.HTMLElement,
    HTMLInputElement: globals.HTMLInputElement,
  };

  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.FormData = dom.window.FormData;
  globals.Event = dom.window.Event;
  globals.KeyboardEvent = dom.window.KeyboardEvent;
  globals.ClipboardEvent = dom.window.ClipboardEvent;
  globals.HTMLElement = dom.window.HTMLElement;
  globals.HTMLInputElement = dom.window.HTMLInputElement;

  return {
    dom,
    document: dom.window.document,
    cleanup: () => {
      globals.window = prev.window;
      globals.document = prev.document;
      globals.FormData = prev.FormData;
      globals.Event = prev.Event;
      globals.KeyboardEvent = prev.KeyboardEvent;
      globals.ClipboardEvent = prev.ClipboardEvent;
      globals.HTMLElement = prev.HTMLElement;
      globals.HTMLInputElement = prev.HTMLInputElement;
      dom.window.close();
    },
  };
}

function makeState(overrides?: Partial<SetupBootstrapState>): SetupBootstrapState {
  return {
    needsMasterAdmin: false,
    setupTokenRequired: false,
    require2fa: true,
    aiAvailable: true,
    ephemeralDiskWarning: null,
    authenticated: false,
    user: null,
    csrfToken: '',
    steps: [],
    completedCount: 0,
    totalSteps: 9,
    startAllowed: false,
    blockingStep: 1,
    blockingReason: 'Login required',
    connection: {
      siteUrl: 'https://up365.pro/',
      adminLoginUrl: '',
      hasHouseUsername: false,
      hasHousePassword: false,
      hasAdminCredentials: false,
      hasApiKey: false,
      status: 'disconnected',
      lastTestedAt: null,
      lastError: '',
      updatedAt: '2026-12-13T00:00:00.000Z',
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
      houseOnlyTotalsUrl: '',
      capturedRequestNotes: '',
      blockedReason: '',
      updatedAt: '2026-12-13T00:00:00.000Z',
    },
    settingsBundle: {
      betLimitPreset: '1000',
      betLimit: 1000,
      dailyLossWarning: null,
      settings: {
        strategy: 'lowest',
        threshold: 0,
        lastNSeconds: 8,
        maxEntriesPerRound: 1,
        tieBetOnEqual: false,
        tieBetAmount: 50,
        maxTieBet: 200,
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
        betStep: 1,
        dtTieRefund: 0.5,
      },
      updatedBy: '',
      updatedAt: '2026-12-13T00:00:00.000Z',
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
      updatedAt: '2026-12-13T00:00:00.000Z',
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

function makeUser(totpEnabled: boolean) {
  return {
    id: 1,
    username: 'master_01',
    role: 'master_admin' as const,
    disabled: false,
    totpEnabled,
    failedAttempts: 0,
    lockedUntil: null,
    createdAt: '2026-12-13T00:00:00.000Z',
  };
}

test('needsMasterAdmin = true renders Create Master Admin screen and transitions to mandatory 2FA', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    let createdWith: {u: string; p: string} | null = null;
    client.createMasterAdmin = async (u, p) => {
      createdWith = {u, p};
      return makeState({
        needsMasterAdmin: false,
        authenticated: true,
        user: makeUser(false),
        csrfToken: 'csrf-1',
      });
    };
    client.begin2FA = async () => ({
      ok: true,
      secret: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/DragonTiger:master_01?secret=JBSWY3DPEHPK3PXP&issuer=DragonTiger',
    });

    let dashboardAllowed = false;
    const page = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: true}),
      confirmTransitionMs: 0,
      onAuthenticated: () => {
        dashboardAllowed = true;
      },
    });

    const screen = mount.querySelector('[data-screen]');
    assert.equal(screen?.getAttribute('data-screen'), 'create-master-admin');
    assert.match(mount.textContent ?? '', /Create Master Admin/);
    assert.match(mount.textContent ?? '', /min 10 chars/i);
    assert.equal(
      mount.querySelector('[data-hl="setupToken"]'),
      null,
      'Setup Token input must stay hidden when setupTokenRequired is false'
    );

    const userInput = mount.querySelector<HTMLInputElement>('[data-hl="username"]')!;
    const pwInput = mount.querySelector<HTMLInputElement>('[data-hl="password"]')!;
    const confirmInput = mount.querySelector<HTMLInputElement>('[data-hl="confirmPassword"]')!;
    userInput.value = 'master_01';
    pwInput.value = 'StrongPass!99';
    confirmInput.value = 'StrongPass!99';

    const form = mount.querySelector<HTMLFormElement>('[data-form="hl-bootstrap-admin"]')!;
    form.dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(createdWith, {u: 'master_01', p: 'StrongPass!99'});
    assert.equal(dashboardAllowed, false, 'Dashboard must stay locked until 2FA setup finishes');
    assert.equal(mount.querySelector('[data-screen]')?.getAttribute('data-screen'), 'setup-2fa');

    page.dispose();
  } finally {
    cleanup();
  }
});

test('Login response {requiresTotp: true} switches to 6-digit code step', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    client.login = async (_u, _p, totpCode) => {
      if (!totpCode) {
        throw new SetupApiError('2FA verification code is required.', 401, {requiresTotp: true});
      }
      return makeState({authenticated: true, user: makeUser(true), csrfToken: 'csrf-2'});
    };

    const page = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: false, authenticated: false}),
      onAuthenticated: () => {},
    });

    assert.equal(mount.querySelector('[data-screen]')?.getAttribute('data-screen'), 'sign-in');
    mount.querySelector<HTMLInputElement>('[data-hl="username"]')!.value = 'master_01';
    const pwInput = mount.querySelector<HTMLInputElement>('[data-hl="password"]')!;
    pwInput.value = 'StrongPass!99';

    mount
      .querySelector<HTMLFormElement>('[data-form="hl-login"]')!
      .dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(pwInput.value, '', 'Password DOM value must be cleared after attempt');
    assert.equal(mount.querySelector('[data-screen]')?.getAttribute('data-screen'), 'sign-in-totp');
    const boxes = mount.querySelectorAll<HTMLInputElement>('[data-totp-box]');
    assert.equal(boxes.length, 6);
    assert.equal(boxes[0].inputMode, 'numeric');
    assert.equal(boxes[0].autocomplete, 'one-time-code');
    assert.ok(mount.querySelector('.hl-countdown-svg'), '30s countdown ring must render');
    assert.ok(mount.querySelector('[data-hl="backBtn"]'), 'Back button must render');

    page.dispose();
  } finally {
    cleanup();
  }
});

test('Pasting "123456" fills all 6 boxes and triggers auto-submit', async () => {
  const {document, dom, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    let submittedCode: string | undefined;
    client.login = async (_u, _p, totpCode) => {
      if (!totpCode) {
        throw new SetupApiError('2FA verification code is required.', 401, {requiresTotp: true});
      }
      submittedCode = totpCode;
      return makeState({authenticated: true, user: makeUser(true), csrfToken: 'csrf-3'});
    };

    let authedUser: string | null = null;
    const page = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: false, authenticated: false}),
      onAuthenticated: (st) => {
        authedUser = st.user?.username ?? null;
      },
    });

    mount.querySelector<HTMLInputElement>('[data-hl="username"]')!.value = 'master_01';
    mount.querySelector<HTMLInputElement>('[data-hl="password"]')!.value = 'StrongPass!99';
    mount
      .querySelector<HTMLFormElement>('[data-form="hl-login"]')!
      .dispatchEvent(new dom.window.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 20));

    const boxes = Array.from(mount.querySelectorAll<HTMLInputElement>('[data-totp-box]'));
    assert.equal(boxes.length, 6);

    const pasteEvent = new dom.window.Event('paste', {bubbles: true, cancelable: true});
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {getData: () => '123456'},
    });
    boxes[0].dispatchEvent(pasteEvent);

    // Immediately after paste, all 6 boxes are populated before async completion clears them
    assert.deepEqual(
      boxes.map((b) => b.value),
      ['1', '2', '3', '4', '5', '6']
    );

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(submittedCode, '123456');
    assert.equal(authedUser, 'master_01');

    page.dispose();
  } finally {
    cleanup();
  }
});

test('Authenticated user with totpEnabled = false shows 2FA setup screen and blocks dashboard until confirmed', async () => {
  const {document, dom, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    client.bootstrap = async () =>
      makeState({
        authenticated: true,
        user: makeUser(false),
        csrfToken: 'csrf-4',
      });
    client.begin2FA = async () => ({
      ok: true,
      secret: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/DragonTiger:master_01?secret=JBSWY3DPEHPK3PXP&issuer=DragonTiger',
    });
    client.confirm2FA = async (code) => {
      assert.equal(code, '654321');
      return makeState({
        authenticated: true,
        user: makeUser(true),
        csrfToken: 'csrf-4',
      });
    };

    let dashboardRendered = false;
    const gate = await mountAuthGate(mount, {
      client,
      confirmTransitionMs: 0,
      onAuthenticated: () => {
        dashboardRendered = true;
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(dashboardRendered, false, 'Dashboard must NOT render while totpEnabled is false');
    assert.equal(mount.querySelector('[data-screen]')?.getAttribute('data-screen'), 'setup-2fa');
    const qrImg = mount.querySelector<HTMLImageElement>('[data-hl="qrImg"]');
    assert.ok(qrImg?.src.startsWith('data:image/png;base64,'), 'QR code must render client-side as data URL');
    assert.equal(mount.querySelector('[data-hl="secretCode"]')?.textContent, 'JBSW Y3DP EHPK 3PXP');
    assert.ok((mount.textContent ?? '').includes(TOTP_SETUP_INSTRUCTIONS));

    // Paste 6-digit code to confirm 2FA
    const boxes = mount.querySelectorAll<HTMLInputElement>('[data-totp-box]');
    const pasteEvent = new dom.window.Event('paste', {bubbles: true, cancelable: true});
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {getData: () => '654321'},
    });
    boxes[0].dispatchEvent(pasteEvent);

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(dashboardRendered, true, 'Dashboard unlocks after 2FA confirmation');
    assert.equal(mount.querySelector('[data-hl="qrImg"]'), null, 'QR must be removed from DOM after confirmation');
    assert.equal(mount.querySelector('[data-hl="secretCode"]'), null, 'Secret must be removed from DOM after confirmation');
    assert.match(mount.textContent ?? '', /2FA ON ho gaya/);

    gate.dispose();
  } finally {
    cleanup();
  }
});

test('Authenticated user with totpEnabled = true passes auth gate directly to dashboard', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    client.bootstrap = async () =>
      makeState({
        authenticated: true,
        user: makeUser(true),
        csrfToken: 'csrf-5',
      });

    let authenticatedState: SetupBootstrapState | null = null;
    const gate = await mountAuthGate(mount, {
      client,
      onAuthenticated: (st) => {
        authenticatedState = st;
      },
    });

    assert.ok(authenticatedState);
    assert.equal((authenticatedState as SetupBootstrapState).user?.username, 'master_01');
    assert.equal((authenticatedState as SetupBootstrapState).user?.totpEnabled, true);

    gate.dispose();
  } finally {
    cleanup();
  }
});

test('Unreachable server shows Retry without opening dashboard, and Header displays user + 2FA ON + Logout', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    let attempts = 0;
    client.bootstrap = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('ECONNREFUSED');
      return makeState({authenticated: true, user: makeUser(true), csrfToken: 'csrf-6'});
    };

    let authedCount = 0;
    const gate = await mountAuthGate(mount, {
      client,
      onAuthenticated: () => {
        authedCount += 1;
      },
    });

    assert.equal(authedCount, 0);
    assert.ok((mount.textContent ?? '').includes(SERVER_UNREACHABLE_MSG));
    const retryBtn = mount.querySelector<HTMLButtonElement>('[data-hl="retryBootstrapBtn"]')!;
    assert.ok(retryBtn);
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(authedCount, 1);

    const hdr = document.getElementById('hdr')!;
    let loggedOut = false;
    createHeader(hdr, {
      onModeChange: () => {},
      user: makeUser(true),
      onLogout: () => {
        loggedOut = true;
      },
    });
    assert.equal(hdr.querySelector('[data-h="userName"]')?.textContent, 'master_01');
    assert.equal(hdr.querySelector('[data-h="userRole"]')?.textContent, 'master_admin');
    assert.equal(hdr.querySelector('[data-h="user2faBadge"]')?.textContent, '2FA ON');
    assert.equal(hdr.querySelector('[data-h="user2faBadge"]')?.classList.contains('hidden'), false);
    hdr.querySelector<HTMLButtonElement>('[data-h="logoutBtn"]')?.click();
    assert.equal(loggedOut, true);

    gate.dispose();
  } finally {
    cleanup();
  }
});

test('SetupClient triggers onUnauthorized on 401 (not login) and IdleMonitor warns with Stay signed in before timeout', async () => {
  const {document, cleanup} = setupDom();
  const prevFetch = globalThis.fetch;
  try {
    let unauthorizedCount = 0;
    const client = new SetupClient({
      apiBase: 'https://dash.example.com',
      onUnauthorized: () => {
        unauthorizedCount += 1;
      },
    });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({error: 'Invalid code'}), {
        status: 401,
        headers: {'Content-Type': 'application/json'},
      })) as typeof fetch;

    await assert.rejects(() => client.login('master_01', 'StrongPass!99'), SetupApiError);
    assert.equal(unauthorizedCount, 0, '401 on /auth/login must not trigger session-expired logout');

    await assert.rejects(() => client.saveConnection({siteUrl: 'https://up365.pro/'}), SetupApiError);
    assert.equal(unauthorizedCount, 1, '401 on authenticated /api/setup call must trigger onUnauthorized');

    let stayCount = 0;
    let timeoutCount = 0;
    const idle = createIdleMonitor({
      warningAfterMs: 15,
      warningDurationMs: 500,
      mountTarget: document.body,
      onStaySignedIn: () => {
        stayCount += 1;
      },
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    const stayBtn = document.querySelector<HTMLButtonElement>('[data-idle-action="stay"]');
    assert.ok(stayBtn, 'Inactivity warning modal with Stay signed in button must appear');
    stayBtn.click();
    assert.equal(stayCount, 1);
    assert.equal(document.querySelector('[data-idle-warning="true"]'), null);

    // Wait for warning to appear again and let 1s countdown expire
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(timeoutCount, 1, 'onTimeout fires after warning countdown completes');

    idle.dispose();
  } finally {
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test('needsMasterAdmin = true with setupTokenRequired = true renders Setup Token field and passes setupToken', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    let receivedOpts: {siteUrl?: string; liveAutoBet?: boolean; setupToken?: string} | undefined;
    client.createMasterAdmin = async (_u, _p, opts) => {
      receivedOpts = opts;
      return makeState({
        needsMasterAdmin: false,
        authenticated: true,
        user: makeUser(false),
        csrfToken: 'csrf-tok-1',
      });
    };
    client.begin2FA = async () => ({
      ok: true,
      secret: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/DragonTiger:master_01?secret=JBSWY3DPEHPK3PXP&issuer=DragonTiger',
    });

    const page = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: true, setupTokenRequired: true}),
      confirmTransitionMs: 0,
      onAuthenticated: () => {},
    });

    const tokenInput = mount.querySelector<HTMLInputElement>('[data-hl="setupToken"]')!;
    assert.ok(tokenInput, 'Setup Token input must render when setupTokenRequired is true');
    assert.equal(tokenInput.type, 'password');

    mount.querySelector<HTMLInputElement>('[data-hl="username"]')!.value = 'master_01';
    mount.querySelector<HTMLInputElement>('[data-hl="password"]')!.value = 'StrongPass!99';
    mount.querySelector<HTMLInputElement>('[data-hl="confirmPassword"]')!.value = 'StrongPass!99';
    tokenInput.value = 'srv-token-abc';

    const form = mount.querySelector<HTMLFormElement>('[data-form="hl-bootstrap-admin"]')!;
    form.dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(tokenInput.value, '', 'Setup Token input must clear immediately on submit');
    assert.deepEqual(receivedOpts, {setupToken: 'srv-token-abc'});

    page.dispose();
  } finally {
    cleanup();
  }
});

test('require2fa = false enters dashboard without forcing 2FA setup on Create Master Admin, Sign in, and bootstrap', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    let begin2faCalls = 0;
    client.begin2FA = async () => {
      begin2faCalls += 1;
      return {ok: true, secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/x'};
    };
    client.createMasterAdmin = async () =>
      makeState({
        needsMasterAdmin: false,
        require2fa: false,
        authenticated: true,
        user: makeUser(false),
        csrfToken: 'csrf-opt-1',
      });

    let authedCount = 0;
    const page = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: true, require2fa: false}),
      confirmTransitionMs: 0,
      onAuthenticated: () => {
        authedCount += 1;
      },
    });

    mount.querySelector<HTMLInputElement>('[data-hl="username"]')!.value = 'master_01';
    mount.querySelector<HTMLInputElement>('[data-hl="password"]')!.value = 'StrongPass!99';
    mount.querySelector<HTMLInputElement>('[data-hl="confirmPassword"]')!.value = 'StrongPass!99';
    mount
      .querySelector<HTMLFormElement>('[data-form="hl-bootstrap-admin"]')!
      .dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(authedCount, 1, 'Create Master Admin with require2fa=false must enter dashboard directly');
    assert.equal(begin2faCalls, 0, 'begin2FA must not be forced when require2fa=false');
    page.dispose();

    // Sign in with require2fa = false and totpEnabled = false -> direct dashboard
    client.login = async () =>
      makeState({
        require2fa: false,
        authenticated: true,
        user: makeUser(false),
        csrfToken: 'csrf-opt-2',
      });
    const page2 = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: false, require2fa: false, authenticated: false}),
      confirmTransitionMs: 0,
      onAuthenticated: () => {
        authedCount += 1;
      },
    });
    mount.querySelector<HTMLInputElement>('[data-hl="username"]')!.value = 'master_01';
    mount.querySelector<HTMLInputElement>('[data-hl="password"]')!.value = 'StrongPass!99';
    mount
      .querySelector<HTMLFormElement>('[data-form="hl-login"]')!
      .dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(authedCount, 2, 'Sign in without 2FA enabled must enter dashboard when require2fa=false');
    assert.equal(begin2faCalls, 0);
    page2.dispose();

    // Already authenticated bootstrap with totpEnabled = false and require2fa = false -> passes gate
    client.bootstrap = async () =>
      makeState({
        require2fa: false,
        authenticated: true,
        user: makeUser(false),
        csrfToken: 'csrf-opt-3',
      });
    const gate = await mountAuthGate(mount, {
      client,
      confirmTransitionMs: 0,
      onAuthenticated: () => {
        authedCount += 1;
      },
    });
    assert.equal(authedCount, 3, 'Authenticated user with totpEnabled=false passes gate when require2fa=false');
    gate.dispose();
  } finally {
    cleanup();
  }
});

test('require2fa = false still asks 6-digit code if user already has 2FA enabled, and Header shows banner only for master_admin', async () => {
  const {document, cleanup} = setupDom();
  try {
    const mount = document.getElementById('mount')!;
    const client = new SetupClient({apiBase: 'https://dash.example.com'});
    client.login = async (_u, _p, totpCode) => {
      if (!totpCode) {
        throw new SetupApiError('2FA verification code is required.', 401, {requiresTotp: true});
      }
      return makeState({
        require2fa: false,
        authenticated: true,
        user: makeUser(true),
        csrfToken: 'csrf-opt-totp',
      });
    };

    let authedState: SetupBootstrapState | null = null;
    const page = createHomeLoginPage(mount, {
      client,
      initialState: makeState({needsMasterAdmin: false, require2fa: false, authenticated: false}),
      confirmTransitionMs: 0,
      onAuthenticated: (st) => {
        authedState = st;
      },
    });

    mount.querySelector<HTMLInputElement>('[data-hl="username"]')!.value = 'master_01';
    mount.querySelector<HTMLInputElement>('[data-hl="password"]')!.value = 'StrongPass!99';
    mount
      .querySelector<HTMLFormElement>('[data-form="hl-login"]')!
      .dispatchEvent(new document.defaultView!.Event('submit', {bubbles: true, cancelable: true}));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(authedState, null);
    assert.equal(mount.querySelector('[data-screen]')?.getAttribute('data-screen'), 'sign-in-totp');
    page.dispose();

    const hdr = document.getElementById('hdr')!;
    const header = createHeader(hdr, {
      onModeChange: () => {},
      user: makeUser(false),
      require2fa: false,
    });
    const banner = hdr.querySelector('[data-h="twoFaOffBanner"]')!;
    assert.equal(banner.classList.contains('hidden'), false);
    assert.equal(
      banner.textContent,
      '2FA is OFF (test mode) — set REQUIRE_2FA=true before live use.'
    );

    // Operator must NOT see the master_admin warning banner
    header.setUser({username: 'op_01', role: 'operator', totpEnabled: false});
    assert.equal(banner.classList.contains('hidden'), true);

    // Turning require2fa back on hides the banner for master_admin
    header.setUser(makeUser(false));
    header.setRequire2fa(true);
    assert.equal(banner.classList.contains('hidden'), true);
  } finally {
    cleanup();
  }
});



