import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {createAgentExpressApp} from '../agent/serverApp.ts';
import {
  APP_ENCRYPTION_SECRET_NAME,
  clearAutoPersistedEncryptionKey,
  computeTotpCode,
  decryptSecret,
  encryptSecret,
  getEncryptionKeyStatus,
  initializeAutoEncryptionKey,
  isPersistentEncryptionConfigured,
  resolveEncryptionKey,
  tryDecodeExact32ByteKey,
  validateExternalUrl,
} from './crypto.ts';
import {SetupDatabase} from './database.ts';
import {capBetByLimit, computeCappedStrategyDecision} from './runner.ts';
import {applyDriverMigrations, ensureAppSecret, MysqlSqlDriver} from './sqlDriver.ts';
import type {SetupBootstrapState} from './types.ts';

const serversToClose: http.Server[] = [];
const dbsToClose: SetupDatabase[] = [];

after(async () => {
  for (const s of serversToClose) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const db of dbsToClose) {
    db.close();
  }
});

async function startMockHouseSite(opts?: {
  includeTotals?: boolean;
  initialTimer?: number;
  requireLogin?: boolean;
}): Promise<{
  baseUrl: string;
  postRequests: string[];
  postBodies: Array<{url: string; body: string}>;
  getRequests: string[];
}> {
  const includeTotals = opts?.includeTotals ?? true;
  const requireLogin = opts?.requireLogin ?? false;
  const postRequests: string[] = [];
  const postBodies: Array<{url: string; body: string}> = [];
  const getRequests: string[] = [];
  let timer = opts?.initialTimer ?? 14;
  let dragonTotal = 1200;
  let tigerTotal = 600;
  const expectedToken = 'cust-token-xyz';

  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (req.method === 'POST') {
      postRequests.push(reqUrl);
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        postBodies.push({url: reqUrl, body});
        if (reqUrl === '/api/login') {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: true, token: expectedToken}));
          return;
        }
        if (requireLogin && req.headers.authorization !== `Bearer ${expectedToken}`) {
          res.writeHead(401, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({error: 'Unauthorized'}));
          return;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({accepted: true, received: body}));
      });
      return;
    }

    getRequests.push(reqUrl);
    if (reqUrl === '/') {
      res.writeHead(200, {'Content-Type': 'text/html'});
      res.end(`
        <html><body>
          <script>
            ${requireLogin ? 'const loginEndpoint = "/api/login";' : ''}
            const totalsEndpoint = "${includeTotals ? '/api/totals' : ''}";
            const betEndpoint = "/api/bet";
          </script>
        </body></html>
      `);
      return;
    }

    if (reqUrl === '/api/totals' && includeTotals) {
      if (requireLogin && req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: 'Unauthorized'}));
        return;
      }
      timer = Math.max(1, timer - 1);
      dragonTotal += 100;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          roundId: 'R-901',
          timer,
          dragonTotal,
          tigerTotal,
          tieTotal: 50,
          balance: 15000,
        })
      );
      return;
    }

    res.writeHead(404, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({error: 'Not found'}));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  serversToClose.push(server);
  const addr = server.address() as {port: number};
  return {baseUrl: `http://127.0.0.1:${addr.port}`, postRequests, postBodies, getRequests};
}

class TestHttpClient {
  private baseUrl: string;
  private cookie = '';
  csrfToken = '';

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  async req<T = Record<string, unknown>>(
    pathname: string,
    opts?: {method?: string; body?: unknown; csrfOverride?: string}
  ): Promise<{status: number; json: T; text: string; headers: Headers}> {
    const method = opts?.method ?? 'GET';
    const headers: Record<string, string> = {
      'X-Requested-With': 'dt-setup-spa',
    };
    if (this.cookie) headers.Cookie = this.cookie;
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
      const csrf = opts?.csrfOverride !== undefined ? opts.csrfOverride : this.csrfToken;
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }

    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      this.cookie = setCookie.split(';')[0];
    }

    const text = await res.text();
    let json = {} as T;
    try {
      json = JSON.parse(text) as T;
    } catch {
      // non-json response (e.g. CSV)
    }

    const maybeState = json as unknown as Partial<SetupBootstrapState>;
    if (typeof maybeState?.csrfToken === 'string') {
      this.csrfToken = maybeState.csrfToken;
    } else if (
      (json as Record<string, unknown>)?.state &&
      typeof ((json as Record<string, unknown>).state as Partial<SetupBootstrapState>)
        .csrfToken === 'string'
    ) {
      this.csrfToken = ((json as Record<string, unknown>).state as SetupBootstrapState).csrfToken;
    }

    return {status: res.status, json, text, headers: res.headers};
  }
}

async function startSetupAppServer(): Promise<{
  baseUrl: string;
  db: SetupDatabase;
  controllerDispose: () => void;
}> {
  const ctx = createAgentExpressApp({
    setupDbPath: ':memory:',
    setupAllowLoopback: true,
  });
  dbsToClose.push(ctx.setup.db);
  const server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  serversToClose.push(server);
  const addr = server.address() as {port: number};
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    db: ctx.setup.db,
    controllerDispose: () => ctx.setup.controller.dispose(),
  };
}

test('bet limit cap enforces amount = min(difference, limit) and tie cap', () => {
  assert.equal(capBetByLimit(1500, 500, false, 200), 500);
  assert.equal(capBetByLimit(300, 500, false, 200), 300);
  assert.equal(capBetByLimit(450, 200, true, 100), 100);

  const decision = computeCappedStrategyDecision({
    dragonTotal: 5000,
    tigerTotal: 1200,
    tieTotal: 0,
    timer: 2,
    betLimit: 1000,
    settings: {
      strategy: 'lowest',
      threshold: 100,
      lastNSeconds: 3,
      maxEntriesPerRound: 1,
      tieBetOnEqual: true,
      tieBetAmount: 50,
      maxTieBet: 200,
      payoutDragon: 1,
      payoutTiger: 1,
      payoutTie: 8,
      maxVpPerRound: 5000,
      maxDailyLoss: 5000,
      minBalance: 500,
      exposureThreshold: 500,
      circuitBreakerEnabled: true,
      duplicateEntryProtection: true,
      staleDataSeconds: 2,
      betStep: 100,
      dtTieRefund: 0.5,
    },
  });

  assert.equal(decision.side, 'Tiger');
  assert.equal(decision.amount, 1000);
});

test('SSRF validator blocks loopback/private metadata URLs by default', () => {
  assert.equal(validateExternalUrl('http://127.0.0.1:8080/api').ok, false);
  assert.equal(validateExternalUrl('http://169.254.169.254/latest').ok, false);
  assert.equal(validateExternalUrl('https://house-table.example.com/api').ok, true);
});

test('setup gating, read-only discovery (0 POST bets), credential encryption, and backup restore', async () => {
  const mockSite = await startMockHouseSite({includeTotals: true});
  const srv = await startSetupAppServer();
  const client = new TestHttpClient(srv.baseUrl);

  // 1. Bootstrap requires Master Admin creation
  const initBoot = await client.req<SetupBootstrapState>('/api/setup/bootstrap');
  assert.equal(initBoot.status, 200);
  assert.equal(initBoot.json.needsMasterAdmin, true);
  assert.equal(initBoot.json.startAllowed, false);

  // Create Master Admin (Step 1)
  const adminRes = await client.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_house', password: 'StrongHouse!Password99'},
  });
  assert.equal(adminRes.status, 201);
  assert.equal(adminRes.json.authenticated, true);
  assert.equal(adminRes.json.steps[0].status, 'ok');

  // Trying to Start Bot right now must fail with blockingStep = 2
  const blockedStart = await client.req<{error: string; blockingStep: number}>(
    '/api/setup/bot/start',
    {method: 'POST'}
  );
  assert.equal(blockedStart.status, 400);
  assert.equal(blockedStart.json.blockingStep, 2);

  // CSRF check rejects forged requests
  const csrfFail = await client.req('/api/setup/settings/preset', {
    method: 'POST',
    body: {betLimitPreset: '500'},
    csrfOverride: 'wrong-csrf-token',
  });
  assert.equal(csrfFail.status, 403);

  // 2. Website Connection (Step 2) — verify credentials never leak in JSON or exports
  const superSecret = 'SuperSecretHousePass!777';
  const superApiKey = 'sk-super-secret-house-key-123456';
  const connRes = await client.req<SetupBootstrapState>('/api/setup/connection', {
    method: 'POST',
    body: {
      siteUrl: mockSite.baseUrl,
      houseUsername: 'house_bot_01',
      housePassword: superSecret,
      apiKey: superApiKey,
      connectNow: true,
    },
  });
  assert.equal(connRes.status, 200);
  assert.equal(connRes.json.connection.status, 'connected');
  assert.equal(connRes.json.connection.hasHousePassword, true);
  assert.equal(connRes.json.connection.hasApiKey, true);
  assert.equal(JSON.stringify(connRes.json).includes(superSecret), false);
  assert.equal(JSON.stringify(connRes.json).includes(superApiKey), false);

  // 3. Auto Integration (Step 3) — strictly read-only, 5-poll verification, ZERO POST requests
  const discRes = await client.req<SetupBootstrapState>('/api/setup/discovery/auto', {
    method: 'POST',
  });
  assert.equal(discRes.status, 200);
  assert.equal(discRes.json.discovery.totalsAvailable, true);
  assert.equal(discRes.json.discovery.verified, true);
  assert.equal(discRes.json.discovery.pollSamples.length, 5);
  assert.equal(mockSite.postRequests.length, 0, 'Discovery must NEVER send POST bet requests');

  // 4. Bet Limit Presets (Step 4) + dailyLossWarning when maxDailyLoss < betLimit
  const presetRes = await client.req<SetupBootstrapState>('/api/setup/settings/preset', {
    method: 'POST',
    body: {betLimitPreset: '10000'},
  });
  assert.equal(presetRes.status, 200);
  assert.equal(presetRes.json.settingsBundle.betLimit, 10000);
  assert.ok(presetRes.json.settingsBundle.dailyLossWarning);

  // Reset preset back to 500
  await client.req<SetupBootstrapState>('/api/setup/settings/preset', {
    method: 'POST',
    body: {betLimitPreset: '500'},
  });

  // 5. Strategy & Risk Settings (Step 5)
  const settingsRes = await client.req<SetupBootstrapState>('/api/setup/settings', {
    method: 'POST',
    body: {
      settings: {
        strategy: 'lowest',
        threshold: 200,
        lastNSeconds: 3,
        maxDailyLoss: 5000,
        staleDataSeconds: 2,
      },
    },
  });
  assert.equal(settingsRes.status, 200);
  assert.equal(settingsRes.json.settingsBundle.dailyLossWarning, null);

  // 6. Full Self-Test (Step 6) — places NO bet
  const selfTestRes = await client.req<SetupBootstrapState>('/api/setup/selftest', {
    method: 'POST',
  });
  assert.equal(selfTestRes.status, 200);
  assert.equal(selfTestRes.json.lastSelfTest?.overall, 'ok');
  assert.equal(selfTestRes.json.lastSelfTest?.betPlaced, false);
  assert.equal(mockSite.postRequests.length, 0, 'Self-test must place 0 bets');
  assert.equal(selfTestRes.json.startAllowed, true);

  // 7. Start, Stop, KILL BOT (Step 7)
  const startRes = await client.req<SetupBootstrapState>('/api/setup/bot/start', {
    method: 'POST',
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.json.liveStrip.running, true);

  const killRes = await client.req<SetupBootstrapState>('/api/setup/bot/kill', {
    method: 'POST',
  });
  assert.equal(killRes.status, 200);
  assert.equal(killRes.json.liveStrip.running, false);
  assert.equal(killRes.json.liveStrip.killed, true);

  // 8. Export JSON (no secrets) & DB Backup / Restore (Step 8)
  const exportJsonRes = await client.req('/api/setup/export/settings');
  assert.equal(exportJsonRes.status, 200);
  assert.equal(exportJsonRes.text.includes(superSecret), false);
  assert.equal(exportJsonRes.text.includes(superApiKey), false);

  const bkpRes = await client.req<SetupBootstrapState>('/api/setup/backup', {
    method: 'POST',
  });
  assert.equal(bkpRes.status, 201);
  const backupId = bkpRes.json.backups[0].id;

  await client.req('/api/setup/settings/preset', {
    method: 'POST',
    body: {betLimitPreset: '2000'},
  });
  const restoreRes = await client.req<SetupBootstrapState>(
    `/api/setup/backup/${backupId}/restore`,
    {method: 'POST'}
  );
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.json.settingsBundle.betLimit, 500);

  srv.controllerDispose();
});

test('production mode refuses missing or invalid SETUP_ENCRYPTION_KEY and requires 64 hex or 32-byte base64', () => {
  // Missing key in production
  assert.throws(
    () => resolveEncryptionKey({NODE_ENV: 'production', SETUP_ENCRYPTION_KEY: ''}),
    /SETUP_ENCRYPTION_KEY environment variable is required/
  );

  // Invalid key (not 64 hex or 32-byte base64) in production - SHA-256 fallback removed
  assert.throws(
    () => resolveEncryptionKey({NODE_ENV: 'production', SETUP_ENCRYPTION_KEY: 'too-short-secret'}),
    /SETUP_ENCRYPTION_KEY is invalid in production/
  );

  // Valid 64 hex chars in production
  const validHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const keyFromHex = resolveEncryptionKey({NODE_ENV: 'production', SETUP_ENCRYPTION_KEY: validHex});
  assert.equal(keyFromHex.length, 32);
  assert.equal(keyFromHex.toString('hex'), validHex);
  assert.equal(isPersistentEncryptionConfigured({SETUP_ENCRYPTION_KEY: validHex}), true);

  // Valid 32-byte base64 in production
  const validBase64 = Buffer.alloc(32, 0x7f).toString('base64');
  const keyFromB64 = resolveEncryptionKey({NODE_ENV: 'production', SETUP_ENCRYPTION_KEY: validBase64});
  assert.equal(keyFromB64.length, 32);
  assert.equal(keyFromB64.toString('base64'), validBase64);
  assert.equal(isPersistentEncryptionConfigured({SETUP_ENCRYPTION_KEY: validBase64}), true);

  // Valid quoted 0x-prefixed hex and base64url in production
  const quoted0xHex = `"0x${validHex}"`;
  const keyFromQuotedHex = resolveEncryptionKey({NODE_ENV: 'production', SETUP_ENCRYPTION_KEY: quoted0xHex});
  assert.equal(keyFromQuotedHex.toString('hex'), validHex);

  const validBase64Url = Buffer.alloc(32, 0xfb).toString('base64url');
  const keyFromB64Url = resolveEncryptionKey({NODE_ENV: 'production', SETUP_ENCRYPTION_KEY: validBase64Url});
  assert.equal(keyFromB64Url.length, 32);
  assert.equal(keyFromB64Url.toString('base64url'), validBase64Url);
  assert.equal(isPersistentEncryptionConfigured({SETUP_ENCRYPTION_KEY: validBase64Url}), true);

  // Cloud Run managed runtime (K_SERVICE) derives deterministic 32-byte key from non-standard secrets without crashing boot
  const cloudRunDerived1 = resolveEncryptionKey({
    NODE_ENV: 'production',
    K_SERVICE: 'dt-ai-desk',
    SETUP_ENCRYPTION_KEY: 'cloud-run-passphrase-secret',
  });
  const cloudRunDerived2 = resolveEncryptionKey({
    NODE_ENV: 'production',
    K_SERVICE: 'dt-ai-desk',
    SETUP_ENCRYPTION_KEY: 'cloud-run-passphrase-secret',
  });
  assert.equal(cloudRunDerived1.length, 32);
  assert.deepEqual(cloudRunDerived1, cloudRunDerived2);
  assert.equal(
    getEncryptionKeyStatus({
      NODE_ENV: 'production',
      K_SERVICE: 'dt-ai-desk',
      SETUP_ENCRYPTION_KEY: 'cloud-run-passphrase-secret',
    }),
    'derived-weak'
  );
  assert.equal(
    isPersistentEncryptionConfigured({
      NODE_ENV: 'production',
      K_SERVICE: 'dt-ai-desk',
      SETUP_ENCRYPTION_KEY: 'cloud-run-passphrase-secret',
    }),
    false
  );

  // Cloud Run with unset key falls back to ephemeral key instead of crashing container rollout
  const cloudRunEmpty = resolveEncryptionKey({
    NODE_ENV: 'production',
    K_SERVICE: 'dt-ai-desk',
    SETUP_ENCRYPTION_KEY: '',
  });
  assert.equal(cloudRunEmpty.length, 32);
});

test('development mode allows ephemeral random per-boot key when key is unset', () => {
  assert.equal(isPersistentEncryptionConfigured({SETUP_ENCRYPTION_KEY: ''}), false);
  const devKey = resolveEncryptionKey({NODE_ENV: 'development', SETUP_ENCRYPTION_KEY: ''});
  assert.equal(devKey.length, 32);
  assert.ok(Buffer.isBuffer(devKey));
});

test('missing totals endpoint blocks Step 3 and Start Bot', async () => {
  const noTotalsSite = await startMockHouseSite({includeTotals: false});
  const srv = await startSetupAppServer();
  const client = new TestHttpClient(srv.baseUrl);

  await client.req('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_nototals', password: 'StrongHouse!Password99'},
  });
  await client.req('/api/setup/connection', {
    method: 'POST',
    body: {siteUrl: noTotalsSite.baseUrl, connectNow: true},
  });

  const discRes = await client.req<SetupBootstrapState>('/api/setup/discovery/auto', {
    method: 'POST',
  });
  assert.equal(discRes.status, 200);
  assert.equal(discRes.json.discovery.totalsAvailable, false);
  assert.equal(discRes.json.discovery.verified, false);
  assert.equal(discRes.json.steps[2].status, 'failed');
  assert.equal(discRes.json.startAllowed, false);

  srv.controllerDispose();
});

test('login lockout (5 tries / 5 min), 2FA TOTP, and RBAC auditor enforcement', async () => {
  const srv = await startSetupAppServer();
  const client = new TestHttpClient(srv.baseUrl);

  await client.req('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_sec', password: 'StrongHouse!Password99'},
  });

  // Begin & confirm 2FA
  const begin2fa = await client.req<{secret: string}>('/api/setup/auth/2fa/begin', {
    method: 'POST',
  });
  assert.equal(begin2fa.status, 200);
  const totp = computeTotpCode(begin2fa.json.secret);
  const confirm2fa = await client.req<SetupBootstrapState>('/api/setup/auth/2fa/confirm', {
    method: 'POST',
    body: {code: totp},
  });
  assert.equal(confirm2fa.status, 200);
  assert.equal(confirm2fa.json.user?.totpEnabled, true);

  // Create read-only auditor user
  const auditorRes = await client.req<SetupBootstrapState>('/api/setup/users', {
    method: 'POST',
    body: {
      username: 'audit_viewer',
      password: 'Auditor!StrongPass99',
      role: 'auditor',
    },
  });
  assert.equal(auditorRes.status, 201);

  // Logout & sign in as auditor
  await client.req('/api/setup/auth/logout', {method: 'POST'});
  const auditLogin = await client.req<SetupBootstrapState>('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'audit_viewer', password: 'Auditor!StrongPass99'},
  });
  assert.equal(auditLogin.status, 200);

  // Auditor cannot mutate settings
  const forbidden = await client.req('/api/setup/settings/preset', {
    method: 'POST',
    body: {betLimitPreset: '200'},
  });
  assert.equal(forbidden.status, 403);

  // Trigger 5-attempt lockout on auditor account
  await client.req('/api/setup/auth/logout', {method: 'POST'});
  for (let i = 0; i < 4; i++) {
    const attempt = await client.req('/api/setup/auth/login', {
      method: 'POST',
      body: {username: 'audit_viewer', password: 'WrongPassword!1'},
    });
    assert.equal(attempt.status, 401);
  }
  const locked = await client.req('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'audit_viewer', password: 'WrongPassword!1'},
  });
  assert.equal(locked.status, 423);

  // Verify AES-256-GCM encryption round-trip
  const enc = encryptSecret('secret-value-abc');
  assert.notEqual(enc, 'secret-value-abc');
  assert.equal(decryptSecret(enc), 'secret-value-abc');

  srv.controllerDispose();
});

test('all account IDs (house, player, customer, user) are accepted uniformly with their balance', async () => {
  const srv = await startSetupAppServer();
  const client = new TestHttpClient(srv.baseUrl);

  await client.req('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_all_ids', password: 'StrongHouse!Password99'},
  });

  const ids = [
    {label: 'Player Account 1', houseUsername: 'player_101', balance: 2500},
    {label: 'Customer ID 202', houseUsername: 'cust_202', balance: 5000},
    {label: 'House Desk 1', houseUsername: 'house_desk_1', balance: 10000},
  ];

  for (const item of ids) {
    const res = await client.req<SetupBootstrapState>('/api/setup/house-accounts', {
      method: 'POST',
      body: {
        label: item.label,
        houseUsername: item.houseUsername,
        role: 'operator',
        currency: 'USD',
        balance: item.balance,
      },
    });
    assert.equal(res.status, 201);
  }

  const boot = await client.req<SetupBootstrapState>('/api/setup/bootstrap');
  assert.equal(boot.json.houseAccounts.length, 3);
  assert.deepEqual(
    boot.json.houseAccounts.map((a) => ({u: a.houseUsername, b: a.balance})),
    [
      {u: 'player_101', b: 2500},
      {u: 'cust_202', b: 5000},
      {u: 'house_desk_1', b: 10000},
    ]
  );

  srv.controllerDispose();
});

test('customer ID + password + website link ONLY auto-connects, starts bot, and places live capped bet without house credentials', async () => {
  const mockSite = await startMockHouseSite({
    includeTotals: true,
    initialTimer: 3,
    requireLogin: true,
  });
  const srv = await startSetupAppServer();
  const client = new TestHttpClient(srv.baseUrl);

  // First-run Customer ID + Password + Website URL only (no separate House ID/password)
  const res = await client.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {
      username: 'customer@example.com',
      password: 'Customer!StrongPass99',
      siteUrl: mockSite.baseUrl,
      liveAutoBet: true,
    },
  });

  assert.equal(res.status, 201);
  assert.equal(res.json.authenticated, true);
  assert.equal(res.json.quickStartError, undefined);
  assert.equal(res.json.connection.status, 'connected');
  assert.equal(res.json.discovery.verified, true);
  assert.equal(res.json.startAllowed, true);
  assert.equal(res.json.liveStrip.running, true);
  assert.equal(res.json.liveStrip.dryRun, false);

  // Should have logged in using Customer ID and automatically placed a live POST /api/bet entry
  assert.ok(mockSite.postRequests.includes('/api/login'));
  const betPosts = mockSite.postBodies.filter((p) => p.url === '/api/bet');
  assert.equal(betPosts.length, 1);
  const parsedBet = JSON.parse(betPosts[0].body) as {side: string; amount: number};
  assert.equal(parsedBet.side, 'Tiger');
  assert.ok(parsedBet.amount > 0 && parsedBet.amount <= res.json.settingsBundle.betLimit);

  // Stop bot before re-testing login quick-start
  await client.req('/api/setup/bot/stop', {method: 'POST'});
  await client.req('/api/setup/auth/logout', {method: 'POST'});

  // Subsequent Customer ID login with website link also auto-starts
  const loginRes = await client.req<SetupBootstrapState>('/api/setup/auth/login', {
    method: 'POST',
    body: {
      username: 'customer@example.com',
      password: 'Customer!StrongPass99',
      siteUrl: mockSite.baseUrl,
      liveAutoBet: true,
    },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.quickStartError, undefined);
  assert.equal(loginRes.json.liveStrip.running, true);
  assert.equal(loginRes.json.liveStrip.dryRun, false);

  srv.controllerDispose();
});

test('POST /api/setup/bot/quick-start runs with siteUrl only and blocks honestly at Step 3 when totals are missing', async () => {
  const goodSite = await startMockHouseSite({includeTotals: true, initialTimer: 2});
  const badSite = await startMockHouseSite({includeTotals: false});
  const srv = await startSetupAppServer();
  const client = new TestHttpClient(srv.baseUrl);

  await client.req('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'cust_quickstart', password: 'Customer!StrongPass99'},
  });

  // Quick-start with website link only -> starts bot & places live bet
  const qsOk = await client.req<SetupBootstrapState>('/api/setup/bot/quick-start', {
    method: 'POST',
    body: {siteUrl: goodSite.baseUrl, betLimitPreset: '500', liveAutoBet: true},
  });
  assert.equal(qsOk.status, 200);
  assert.equal(qsOk.json.liveStrip.running, true);
  assert.equal(qsOk.json.liveStrip.dryRun, false);
  const betPosts = goodSite.postBodies.filter((p) => p.url === '/api/bet');
  assert.equal(betPosts.length, 1);

  await client.req('/api/setup/bot/stop', {method: 'POST'});

  // Quick-start against a site without totals endpoint must honestly block at Step 3
  const qsFail = await client.req<{error: string; blockingStep: number}>(
    '/api/setup/bot/quick-start',
    {
      method: 'POST',
      body: {siteUrl: badSite.baseUrl, liveAutoBet: true},
    }
  );
  assert.equal(qsFail.status, 400);
  assert.equal(qsFail.json.blockingStep, 3);
  assert.equal(badSite.postRequests.length, 0);

  srv.controllerDispose();
});

async function withRestoredEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const snapshot = {
    SETUP_ENCRYPTION_KEY: process.env.SETUP_ENCRYPTION_KEY,
    NODE_ENV: process.env.NODE_ENV,
    K_SERVICE: process.env.K_SERVICE,
    K_REVISION: process.env.K_REVISION,
    MYSQL_URL: process.env.MYSQL_URL,
    RENDER: process.env.RENDER,
    RENDER_DISK_MOUNTED: process.env.RENDER_DISK_MOUNTED,
    REQUIRE_2FA: process.env.REQUIRE_2FA,
  };
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(snapshot)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearAutoPersistedEncryptionKey();
  }
}

test('auto-persistent key: first boot creates & saves key in SQLite app_secrets; second boot reuses exact same key', async () => {
  await withRestoredEnv(async () => {
    delete process.env.SETUP_ENCRYPTION_KEY;
    delete process.env.MYSQL_URL;
    clearAutoPersistedEncryptionKey();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-autokey-sqlite-'));
    const dbPath = path.join(tmpDir, 'setup.db');

    try {
      // Boot 1: generates and saves 32-byte key in app_secrets
      const db1 = new SetupDatabase({dbPath, workspaceRoot: process.cwd()});
      assert.equal(getEncryptionKeyStatus(), 'auto-persistent');
      assert.equal(isPersistentEncryptionConfigured(), true);
      const meta1 = db1.getAppSecretMetadata(APP_ENCRYPTION_SECRET_NAME);
      assert.equal(meta1.exists, true);
      const storedRow1 = db1.sqlDriver.queryOne<{value: string}>(
        'SELECT value FROM app_secrets WHERE name = ?',
        [APP_ENCRYPTION_SECRET_NAME]
      );
      assert.ok(storedRow1?.value);
      assert.ok(tryDecodeExact32ByteKey(storedRow1.value));

      const secretPlain = 'HousePass#RestartSafe99';
      const cipherText = encryptSecret(secretPlain);
      assert.notEqual(cipherText, secretPlain);
      db1.close();

      // Simulate process restart by clearing in-memory state
      clearAutoPersistedEncryptionKey();

      // Boot 2: reads exact same key from app_secrets and decrypts boot-1 ciphertext
      const db2 = new SetupDatabase({dbPath, workspaceRoot: process.cwd()});
      assert.equal(getEncryptionKeyStatus(), 'auto-persistent');
      assert.equal(isPersistentEncryptionConfigured(), true);
      const storedRow2 = db2.sqlDriver.queryOne<{value: string}>(
        'SELECT value FROM app_secrets WHERE name = ?',
        [APP_ENCRYPTION_SECRET_NAME]
      );
      assert.equal(storedRow2?.value, storedRow1.value);
      assert.equal(decryptSecret(cipherText), secretPlain);
      db2.close();
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('concurrent startup race-safety converges on single winning key in SQLite and MySQL drivers', async () => {
  await withRestoredEnv(async () => {
    // 1. SQLite concurrent ensureAppSecret calls
    const sqliteDb = new SetupDatabase({dbPath: ':memory:', workspaceRoot: process.cwd(), skipAutoKeyInit: true});
    let sqlCalls = 0;
    const [r1, r2] = await Promise.all([
      ensureAppSecret(sqliteDb.sqlDriver, 'race_test_secret', () => {
        sqlCalls++;
        return `${sqlCalls}`.padStart(64, 'a');
      }),
      ensureAppSecret(sqliteDb.sqlDriver, 'race_test_secret', () => {
        sqlCalls++;
        return `${sqlCalls}`.padStart(64, 'b');
      }),
    ]);
    assert.equal(r1.value, r2.value);
    assert.equal(Number(r1.created) + Number(r2.created), 1);
    sqliteDb.close();

    // 2. Simulated MySQL pool with migrations (001 + 002) and concurrent duplicate-insert race
    const appSecrets = new Map<string, {value: string; created_at: string}>();
    const appliedMigrations = new Set<string>();
    const executedSql: string[] = [];
    let selectBeforeInsertCount = 0;
    let releaseSelectBarrier!: () => void;
    const bothSelectsCompleted = new Promise<void>((resolve) => {
      releaseSelectBarrier = resolve;
    });

    const mockPool = {
      async getConnection() {
        return {
          async ping() {},
          release() {},
          async beginTransaction() {},
          async commit() {},
          async rollback() {},
        };
      },
      async query(sql: string) {
        executedSql.push(sql);
        if (sql.includes('CREATE TABLE') && sql.includes('app_secrets')) {
          // Tracked cleanly
        }
        return [[], []];
      },
      async execute(sql: string, params: unknown[] = []) {
        executedSql.push(sql);
        if (sql.includes('SELECT COUNT(*) AS cnt FROM schema_migrations')) {
          return [[{cnt: appliedMigrations.has(String(params[0])) ? 1 : 0}], []];
        }
        if (sql.includes('INSERT IGNORE INTO schema_migrations')) {
          appliedMigrations.add(String(params[0]));
          return [{affectedRows: 1, insertId: 0}, []];
        }
        if (sql.includes('SELECT value FROM app_secrets WHERE name = ?')) {
          const name = String(params[0]);
          const row = appSecrets.get(name);
          if (!row) {
            selectBeforeInsertCount++;
            if (selectBeforeInsertCount === 2) {
              releaseSelectBarrier();
            } else if (selectBeforeInsertCount < 2) {
              await bothSelectsCompleted;
            }
            return [[], []];
          }
          return [[{value: row.value}], []];
        }
        if (sql.includes('INSERT IGNORE INTO app_secrets')) {
          const [name, value, createdAt] = params as [string, string, string];
          if (appSecrets.has(name)) {
            return [{affectedRows: 0, insertId: 0}, []];
          }
          appSecrets.set(name, {value, created_at: createdAt});
          return [{affectedRows: 1, insertId: 1}, []];
        }
        return [[], []];
      },
      async end() {},
    };

    const mysqlDriver = new MysqlSqlDriver('mysql://mock:mock@127.0.0.1:3306/mock', mockPool as never);
    await mysqlDriver.init();
    const migrated = await applyDriverMigrations(mysqlDriver, process.cwd());
    assert.ok(migrated.includes('001_setup_center.mysql.sql'));
    assert.ok(migrated.includes('002_app_secrets.mysql.sql'));
    assert.ok(executedSql.some((s) => s.includes('app_secrets')));

    const [m1, m2] = await Promise.all([
      initializeAutoEncryptionKey(mysqlDriver, {}),
      initializeAutoEncryptionKey(mysqlDriver, {}),
    ]);
    assert.equal(m1.status, 'auto-persistent');
    assert.equal(m2.status, 'auto-persistent');
    assert.equal(Number(m1.created) + Number(m2.created), 1);
    assert.equal(appSecrets.size, 1);
    const winningVal = appSecrets.get(APP_ENCRYPTION_SECRET_NAME)?.value || '';
    assert.ok(tryDecodeExact32ByteKey(winningVal));
    await mysqlDriver.close();
  });
});

test('DB-unavailable fallback enters ephemeral mode, keeps /healthz up, shows red badge, and never leaks keys', async () => {
  await withRestoredEnv(async () => {
    delete process.env.SETUP_ENCRYPTION_KEY;
    delete process.env.MYSQL_URL;
    process.env.NODE_ENV = 'production';
    process.env.K_SERVICE = 'dt-cloudrun-test';
    clearAutoPersistedEncryptionKey();

    // Create a regular file where the SQLite parent directory should be so disk open fails cleanly
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-db-unavail-'));
    const blockingFile = path.join(tmpDir, 'blocking-file');
    fs.writeFileSync(blockingFile, 'not-a-directory', 'utf8');
    const impossibleDbPath = path.join(blockingFile, 'setup.db');

    let server: http.Server | null = null;
    try {
      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: impossibleDbPath,
      });
      dbsToClose.push(ctx.setup.db);

      assert.equal(getEncryptionKeyStatus(), 'ephemeral');
      assert.equal(isPersistentEncryptionConfigured(), false);

      server = http.createServer(ctx.app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const healthz = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthz.status, 200);
      assert.equal(healthz.headers.get('cache-control'), 'no-store');
      const healthJson = (await healthz.json()) as {status: string};
      assert.equal(healthJson.status, 'ok');

      const apiHealthz = await fetch(`${baseUrl}/api/healthz`);
      assert.equal(apiHealthz.status, 200);
      assert.equal(apiHealthz.headers.get('cache-control'), 'no-store');
      const apiHealthJson = (await apiHealthz.json()) as {status: string};
      assert.equal(apiHealthJson.status, 'ok');

      const deployHealth = await fetch(`${baseUrl}/api/setup/deployment-health`);
      assert.equal(deployHealth.status, 200);
      const deployJson = (await deployHealth.json()) as {
        items: Array<{key: string; label: string; status: string; detail: string}>;
      };
      const encBadge = deployJson.items.find((i) => i.key === 'encryption_key');
      assert.ok(encBadge);
      assert.equal(encBadge.label, 'Encryption key');
      assert.equal(encBadge.status, 'failed');
      assert.match(encBadge.detail, /ephemeral/);

      // Tampered/wrong-key decryptSecret must return '' instead of throwing
      assert.equal(
        decryptSecret('enc:v1:00112233445566778899aabb:00112233445566778899aabbccddeeff:deadbeef'),
        ''
      );

      ctx.setup.controller.dispose();
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      for (const db of dbsToClose.splice(0)) db.close(); // Windows: open SQLite file can't be deleted
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('Setup Center health badge is green for auto-persistent key, warns on Cloud Run SQLite file, and never exposes key in API responses', async () => {
  await withRestoredEnv(async () => {
    delete process.env.SETUP_ENCRYPTION_KEY;
    delete process.env.MYSQL_URL;
    process.env.K_SERVICE = 'dt-cloudrun-test';
    clearAutoPersistedEncryptionKey();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-cloudrun-badge-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');

    let server: http.Server | null = null;
    try {
      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctx.setup.db);

      const storedSecret = ctx.setup.db.sqlDriver.queryOne<{value: string}>(
        'SELECT value FROM app_secrets WHERE name = ?',
        [APP_ENCRYPTION_SECRET_NAME]
      )?.value;
      assert.ok(storedSecret && storedSecret.length === 64);

      server = http.createServer(ctx.app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const bootRes = await fetch(`${baseUrl}/api/setup/bootstrap`);
      assert.equal(bootRes.status, 200);
      const bootText = await bootRes.text();
      assert.equal(bootText.includes(storedSecret), false);
      const bootJson = JSON.parse(bootText) as SetupBootstrapState;

      const encItem = bootJson.deploymentHealth.find((i) => i.key === 'encryption_key');
      assert.ok(encItem);
      assert.equal(encItem.status, 'ok');
      assert.match(encItem.detail, /auto-persistent/);

      const sqliteItem = bootJson.deploymentHealth.find((i) => i.key === 'database_sqlite');
      assert.ok(sqliteItem);
      assert.equal(sqliteItem.status, 'pending');
      assert.match(sqliteItem.detail, /Cloud Run/);

      ctx.setup.controller.dispose();
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      for (const db of dbsToClose.splice(0)) db.close(); // Windows: open SQLite file can't be deleted
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('writable SQLite ignores non-64-hex SETUP_ENCRYPTION_KEY, uses auto-persistent ok status, and emits yellow AI Studio Secrets warning without leaking keys', async () => {
  await withRestoredEnv(async () => {
    delete process.env.SETUP_ENCRYPTION_KEY;
    delete process.env.MYSQL_URL;
    delete process.env.K_SERVICE;
    process.env.NODE_ENV = 'development';
    clearAutoPersistedEncryptionKey();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-dev-auto-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');

    let server: http.Server | null = null;
    try {
      // Simulate malformed non-64-hex secret set BEFORE server startup (even in production)
      process.env.NODE_ENV = 'production';
      process.env.SETUP_ENCRYPTION_KEY = 'bad-short-non-hex-key-999';

      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctx.setup.db);

      const storedSecret = ctx.setup.db.sqlDriver.queryOne<{value: string}>(
        'SELECT value FROM app_secrets WHERE name = ?',
        [APP_ENCRYPTION_SECRET_NAME]
      )?.value;
      assert.ok(storedSecret && storedSecret.length === 64);

      server = http.createServer(ctx.app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. /api/healthz returns HTTP 200 with Cache-Control: no-store
      const hRes = await fetch(`${baseUrl}/api/healthz`);
      assert.equal(hRes.status, 200);
      assert.equal(hRes.headers.get('cache-control'), 'no-store');
      const hJson = (await hRes.json()) as {status: string; uptime: number; time: string};
      assert.equal(hJson.status, 'ok');

      // 2. Non-64-hex SETUP_ENCRYPTION_KEY -> ignored, auto-persistent key from app_secrets -> status ok + yellow warning, NO derived-weak
      const res2 = await fetch(`${baseUrl}/api/setup/deployment-health`);
      assert.equal(res2.status, 200);
      const text2 = await res2.text();
      assert.equal(text2.includes('bad-short-non-hex-key-999'), false);
      assert.equal(text2.includes(storedSecret), false);
      assert.equal(text2.includes('derived-weak'), false);
      const json2 = JSON.parse(text2) as {
        items: Array<{key: string; status: string; detail: string; instruction?: string}>;
      };
      const enc2 = json2.items.find((i) => i.key === 'encryption_key');
      assert.equal(enc2?.status, 'ok');
      assert.match(enc2?.detail ?? '', /auto-persistent/);
      assert.equal(
        enc2?.instruction,
        'SETUP_ENCRYPTION_KEY galat format mein hai aur ignore ki gayi; AI Studio Secrets se ise hata dein.'
      );

      // 3. Clearing SETUP_ENCRYPTION_KEY removes the yellow invalid-key warning and stays auto-persistent ok
      delete process.env.SETUP_ENCRYPTION_KEY;
      const res1 = await fetch(`${baseUrl}/api/setup/deployment-health`);
      assert.equal(res1.status, 200);
      const json1 = (await res1.json()) as {
        items: Array<{key: string; status: string; detail: string; instruction?: string}>;
      };
      const enc1 = json1.items.find((i) => i.key === 'encryption_key');
      assert.equal(enc1?.status, 'ok');
      assert.match(enc1?.detail ?? '', /auto-persistent/);
      assert.doesNotMatch(enc1?.instruction ?? '', /galat format|AI Studio Secrets/);

      ctx.setup.controller.dispose();
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      for (const db of dbsToClose.splice(0)) db.close(); // Windows: open SQLite file can't be deleted
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('HTTPS same-origin SQLite deployment marks Step 9 green without optional MYSQL_URL/ALLOWED_AGENT_ORIGINS, while still flagging MySQL failure and wildcard origin', async () => {
  const prevOrigins = process.env.ALLOWED_AGENT_ORIGINS;
  await withRestoredEnv(async () => {
    delete process.env.MYSQL_URL;
    delete process.env.ALLOWED_AGENT_ORIGINS;
    delete process.env.K_SERVICE;
    delete process.env.K_REVISION;
    process.env.NODE_ENV = 'production';
    process.env.SETUP_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-https-green-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');
    let server: http.Server | null = null;
    try {
      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      ctx.setup.setSocketReady(true);
      dbsToClose.push(ctx.setup.db);

      server = http.createServer(ctx.app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Simulate Render/reverse-proxy HTTPS request before sign-in
      const bootRes = await fetch(`${baseUrl}/api/setup/bootstrap`, {
        headers: {'X-Forwarded-Proto': 'https'},
      });
      assert.equal(bootRes.status, 200);
      const bootJson = (await bootRes.json()) as SetupBootstrapState;

      const step7 = bootJson.steps.find((s) => s.step === 7);
      const step9 = bootJson.steps.find((s) => s.step === 9);
      assert.equal(step7?.status, 'not_started');
      assert.equal(step9?.status, 'ok');
      assert.equal(
        bootJson.deploymentHealth.find((i) => i.key === 'database_mysql')?.status,
        'ok'
      );
      assert.equal(
        bootJson.deploymentHealth.find((i) => i.key === 'allowed_origin')?.status,
        'ok'
      );

      // Configured MySQL failure must still flag database_mysql & Step 9 as pending
      ctx.setup.controller.setMysqlHealth({
        configured: true,
        connected: false,
        migrationsApplied: false,
        error: 'connect ETIMEDOUT',
      });
      const failedMysqlBoot = await fetch(`${baseUrl}/api/setup/bootstrap`, {
        headers: {'X-Forwarded-Proto': 'https'},
      });
      const failedMysqlJson = (await failedMysqlBoot.json()) as SetupBootstrapState;
      assert.equal(
        failedMysqlJson.deploymentHealth.find((i) => i.key === 'database_mysql')?.status,
        'pending'
      );
      assert.equal(failedMysqlJson.steps.find((s) => s.step === 9)?.status, 'pending');

      // Reset MySQL to unconfigured, set wildcard ALLOWED_AGENT_ORIGINS=* -> must flag pending
      ctx.setup.controller.setMysqlHealth({
        configured: false,
        connected: false,
        migrationsApplied: false,
      });
      process.env.ALLOWED_AGENT_ORIGINS = '*';
      const wildcardBoot = await fetch(`${baseUrl}/api/setup/bootstrap`, {
        headers: {'X-Forwarded-Proto': 'https'},
      });
      const wildcardJson = (await wildcardBoot.json()) as SetupBootstrapState;
      assert.equal(
        wildcardJson.deploymentHealth.find((i) => i.key === 'allowed_origin')?.status,
        'pending'
      );
      assert.equal(wildcardJson.steps.find((s) => s.step === 9)?.status, 'pending');

      ctx.setup.controller.dispose();
    } finally {
      if (prevOrigins === undefined) delete process.env.ALLOWED_AGENT_ORIGINS;
      else process.env.ALLOWED_AGENT_ORIGINS = prevOrigins;
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      for (const db of dbsToClose.splice(0)) db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('testSiteConnection sends browser-compatible headers and diagnoses Cloudflare/WAF HTTP 403 clearly', async () => {
  await withRestoredEnv(async () => {
    delete process.env.MYSQL_URL;
    process.env.SETUP_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    let seenUserAgent = '';
    const wafServer = http.createServer((req, res) => {
      seenUserAgent = String(req.headers['user-agent'] || '');
      res.writeHead(403, {
        'Content-Type': 'text/html; charset=utf-8',
        'cf-mitigated': 'challenge',
        server: 'cloudflare',
      });
      res.end('<html><title>Just a moment...</title></html>');
    });
    serversToClose.push(wafServer);
    await new Promise<void>((resolve) => wafServer.listen(0, '127.0.0.1', resolve));
    const wafAddr = wafServer.address() as {port: number};
    const wafUrl = `http://127.0.0.1:${wafAddr.port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-waf-403-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');
    try {
      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctx.setup.db);

      const res = await ctx.setup.controller.saveAndTestConnection('admin', {
        siteUrl: wafUrl,
        connectNow: true,
      });
      assert.equal(res.ok, false);
      assert.match(seenUserAgent, /Mozilla\/5\.0/);
      assert.match(res.error ?? '', /Cloudflare\/WAF \(HTTP 403\)/);
      assert.match(res.error ?? '', /Live \/ Import/);

      ctx.setup.controller.dispose();
    } finally {
      for (const db of dbsToClose.splice(0)) db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('/api/exposure/push hydrates SetupBotController after Cloudflare 403 and auto-bets the lowest-load side', async () => {
  await withRestoredEnv(async () => {
    delete process.env.MYSQL_URL;
    process.env.SETUP_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const wafServer = http.createServer((_req, res) => {
      res.writeHead(403, {
        'Content-Type': 'text/html; charset=utf-8',
        'cf-mitigated': 'challenge',
        server: 'cloudflare',
      });
      res.end('<html><title>Just a moment...</title></html>');
    });
    serversToClose.push(wafServer);
    await new Promise<void>((resolve) => wafServer.listen(0, '127.0.0.1', resolve));
    const wafAddr = wafServer.address() as {port: number};
    const wafUrl = `http://127.0.0.1:${wafAddr.port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-relay-bot-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');
    let server: http.Server | null = null;
    try {
      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctx.setup.db);

      server = http.createServer(ctx.app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1) Bootstrap Master Admin
      const bootRes = await fetch(`${baseUrl}/api/setup/bootstrap`);
      const bootJson = (await bootRes.json()) as SetupBootstrapState;
      const setupAdminRes = await fetch(`${baseUrl}/api/setup/auth/bootstrap-admin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'dt-setup-spa',
          'X-CSRF-Token': bootJson.csrfToken,
        },
        body: JSON.stringify({
          username: 'master_01',
          password: 'StrongPassword!99',
        }),
      });
      assert.equal(setupAdminRes.status, 201);

      // 2) Direct server connection hits Cloudflare 403
      const connFail = await ctx.setup.controller.saveAndTestConnection('master_01', {
        siteUrl: wafUrl,
        connectNow: true,
      });
      assert.equal(connFail.ok, false);
      assert.match(connFail.error ?? '', /Cloudflare\/WAF/);

      // 3) Push real website pool totals via /api/exposure/push using the ingest key
      const ingestToken = ctx.exposureRelay.getIngestToken();
      const pushRes = await fetch(`${baseUrl}/api/exposure/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-HBB-Exposure-Key': ingestToken,
        },
        body: JSON.stringify({
          dragonTotal: 3125,
          tigerTotal: 1725,
          tieTotal: 725,
          roundId: 'UP365-R88',
          timer: 2,
        }),
      });
      assert.equal(pushRes.status, 200);

      // 4) Controller liveStrip & steps now reflect CONNECTED + real Tiger (lowest) vs Dragon
      const strip = ctx.setup.controller.getLiveStrip();
      assert.equal(strip.connection, 'connected');
      assert.equal(strip.roundId, 'UP365-R88');
      assert.equal(strip.dragonTotal, 3125);
      assert.equal(strip.tigerTotal, 1725);
      assert.equal(strip.tieTotal, 725);
      assert.equal(strip.lastError, '');

      // 5) Quick Start succeeds (using Step 4 preset 1000) & tick places Dry-Run bet on Tiger (lowest side = min(1400, 1000) = 1000)
      const qs = await ctx.setup.controller.quickStartWithWebsite(
        'master_01',
        {siteUrl: wafUrl, betLimitPreset: '1000', liveAutoBet: false},
        {
          isHttps: true,
          allowedOriginsConfigured: false,
          allowedOriginSummary: '',
          sessionSecureCookie: true,
          rateLimitingActive: true,
          webSocketReady: true,
          backendVersion: '1.0.0',
        }
      );
      assert.equal(qs.ok, true);
      assert.equal(qs.started, true);

      const audits = ctx.setup.db.listAuditLog(20);
      const entryAudit = audits.find((a) => a.action === 'dry_run_entry');
      assert.ok(entryAudit, 'Expected dry_run_entry audit log entry');
      assert.match(entryAudit.detail, /Round UP365-R88: Tiger 1000/);

      ctx.setup.controller.dispose();
    } finally {
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      wafServer.closeAllConnections?.();
      for (const db of dbsToClose.splice(0)) db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test("master_admin can reset another user's 2FA with correct password + TOTP code, revoking sessions & logging audit", async () => {
  const srv = await startSetupAppServer();
  const adminClient = new TestHttpClient(srv.baseUrl);
  const targetClient = new TestHttpClient(srv.baseUrl);

  const bootAdmin = await adminClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_rec_1', password: 'StrongHouse!Password99'},
  });
  assert.equal(bootAdmin.status, 201);
  const adminId = bootAdmin.json.user!.id;

  const adminBegin = await adminClient.req<{secret: string}>('/api/setup/auth/2fa/begin', {method: 'POST'});
  assert.equal(adminBegin.status, 200);
  const adminTotp = computeTotpCode(adminBegin.json.secret);
  const adminConfirm = await adminClient.req<SetupBootstrapState>('/api/setup/auth/2fa/confirm', {
    method: 'POST',
    body: {code: adminTotp},
  });
  assert.equal(adminConfirm.status, 200);

  // Create target operator user & enable their 2FA
  const createdOp = await adminClient.req<SetupBootstrapState>('/api/setup/users', {
    method: 'POST',
    body: {username: 'op_lost_phone', password: 'OpStrong!Password99', role: 'operator'},
  });
  assert.equal(createdOp.status, 201);
  const targetUser = createdOp.json.users.find((u) => u.username === 'op_lost_phone')!;
  assert.ok(targetUser);

  const targetLogin = await targetClient.req<SetupBootstrapState>('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'op_lost_phone', password: 'OpStrong!Password99'},
  });
  assert.equal(targetLogin.status, 200);
  const targetBegin = await targetClient.req<{secret: string}>('/api/setup/auth/2fa/begin', {method: 'POST'});
  assert.equal(targetBegin.status, 200);
  const targetConfirm = await targetClient.req<SetupBootstrapState>('/api/setup/auth/2fa/confirm', {
    method: 'POST',
    body: {code: computeTotpCode(targetBegin.json.secret)},
  });
  assert.equal(targetConfirm.status, 200);
  assert.equal(targetConfirm.json.user?.totpEnabled, true);

  // Admin resets target user's 2FA using admin's own password + current TOTP code
  const freshAdminCode = computeTotpCode(adminBegin.json.secret);
  const resetRes = await adminClient.req<SetupBootstrapState>(
    `/api/setup/users/${targetUser.id}/2fa/reset`,
    {
      method: 'POST',
      body: {password: 'StrongHouse!Password99', totpCode: freshAdminCode},
    }
  );
  assert.equal(resetRes.status, 200);
  const updatedTarget = resetRes.json.users.find((u) => u.id === targetUser.id)!;
  assert.equal(updatedTarget.totpEnabled, false);
  assert.notEqual(adminId, targetUser.id);

  // Target user's existing session was revoked and totp_secret_enc cleared in DB
  const targetBootAfter = await targetClient.req<SetupBootstrapState>('/api/setup/bootstrap');
  assert.equal(targetBootAfter.json.authenticated, false);
  const rawRow = srv.db.sqlDriver.queryOne<{totp_enabled: number; totp_secret_enc: string}>(
    'SELECT totp_enabled, totp_secret_enc FROM setup_users WHERE id = ?',
    [targetUser.id]
  );
  assert.equal(rawRow?.totp_enabled, 0);
  assert.equal(rawRow?.totp_secret_enc, '');

  // Audit log recorded the admin reset
  const resetAudit = resetRes.json.auditLog.find((a) => a.action === 'totp_admin_reset');
  assert.ok(resetAudit);
  assert.match(resetAudit.detail, /op_lost_phone/);

  // Next login works with password only (no TOTP prompt) so Screen C can show a new QR
  const relogin = await targetClient.req<SetupBootstrapState>('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'op_lost_phone', password: 'OpStrong!Password99'},
  });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.json.authenticated, true);
  assert.equal(relogin.json.user?.totpEnabled, false);

  srv.controllerDispose();
});

test('POST /api/setup/users/:id/2fa/reset rejects wrong TOTP code', async () => {
  const srv = await startSetupAppServer();
  const adminClient = new TestHttpClient(srv.baseUrl);

  await adminClient.req('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_rec_2', password: 'StrongHouse!Password99'},
  });
  const adminBegin = await adminClient.req<{secret: string}>('/api/setup/auth/2fa/begin', {method: 'POST'});
  await adminClient.req('/api/setup/auth/2fa/confirm', {
    method: 'POST',
    body: {code: computeTotpCode(adminBegin.json.secret)},
  });

  const createdOp = await adminClient.req<SetupBootstrapState>('/api/setup/users', {
    method: 'POST',
    body: {username: 'op_target_2', password: 'OpStrong!Password99', role: 'operator'},
  });
  const targetUser = createdOp.json.users.find((u) => u.username === 'op_target_2')!;

  const wrongCode = computeTotpCode(adminBegin.json.secret) === '000000' ? '111111' : '000000';
  const badRes = await adminClient.req<{error: string}>(
    `/api/setup/users/${targetUser.id}/2fa/reset`,
    {
      method: 'POST',
      body: {password: 'StrongHouse!Password99', totpCode: wrongCode},
    }
  );
  assert.equal(badRes.status, 400);
  assert.match(badRes.json.error, /Invalid 6-digit 2FA/i);

  srv.controllerDispose();
});

test('POST /api/setup/users/:id/2fa/reset returns 403 for operator and auditor', async () => {
  const srv = await startSetupAppServer();
  const adminClient = new TestHttpClient(srv.baseUrl);
  const opClient = new TestHttpClient(srv.baseUrl);
  const auditClient = new TestHttpClient(srv.baseUrl);

  const boot = await adminClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_rec_3', password: 'StrongHouse!Password99'},
  });
  const masterId = boot.json.user!.id;

  await adminClient.req('/api/setup/users', {
    method: 'POST',
    body: {username: 'op_rbac', password: 'OpStrong!Password99', role: 'operator'},
  });
  await adminClient.req('/api/setup/users', {
    method: 'POST',
    body: {username: 'aud_rbac', password: 'AudStrong!Password99', role: 'auditor'},
  });

  await opClient.req('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'op_rbac', password: 'OpStrong!Password99'},
  });
  const opAttempt = await opClient.req(`/api/setup/users/${masterId}/2fa/reset`, {
    method: 'POST',
    body: {password: 'OpStrong!Password99', totpCode: '123456'},
  });
  assert.equal(opAttempt.status, 403);

  await auditClient.req('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'aud_rbac', password: 'AudStrong!Password99'},
  });
  const audAttempt = await auditClient.req(`/api/setup/users/${masterId}/2fa/reset`, {
    method: 'POST',
    body: {password: 'AudStrong!Password99', totpCode: '123456'},
  });
  assert.equal(audAttempt.status, 403);

  srv.controllerDispose();
});

test('POST /api/setup/users/:id/2fa/reset rejects self-reset', async () => {
  const srv = await startSetupAppServer();
  const adminClient = new TestHttpClient(srv.baseUrl);

  const boot = await adminClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
    method: 'POST',
    body: {username: 'master_rec_4', password: 'StrongHouse!Password99'},
  });
  const masterId = boot.json.user!.id;
  const adminBegin = await adminClient.req<{secret: string}>('/api/setup/auth/2fa/begin', {method: 'POST'});
  await adminClient.req('/api/setup/auth/2fa/confirm', {
    method: 'POST',
    body: {code: computeTotpCode(adminBegin.json.secret)},
  });

  const selfRes = await adminClient.req<{error: string}>(
    `/api/setup/users/${masterId}/2fa/reset`,
    {
      method: 'POST',
      body: {
        password: 'StrongHouse!Password99',
        totpCode: computeTotpCode(adminBegin.json.secret),
      },
    }
  );
  assert.equal(selfRes.status, 400);
  assert.match(selfRes.json.error, /your own 2FA/i);

  srv.controllerDispose();
});

test('EMERGENCY_2FA_RESET_USER + EMERGENCY_2FA_RESET_ID enforces one-time reset, rejects reused ID, and allows a new ID', async () => {
  await withRestoredEnv(async () => {
    delete process.env.EMERGENCY_2FA_RESET_USER;
    delete process.env.EMERGENCY_2FA_RESET_ID;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-emerg-2fa-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    try {
      // Boot 1: create master_admin with 2FA enabled + active session
      const ctx1 = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      const created = ctx1.setup.db.createMasterAdmin('solo_admin', 'StrongHouse!Password99');
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const sess1 = ctx1.setup.db.createSessionForUser(created.user.id);
      assert.ok(ctx1.setup.db.getSession(sess1.sessionToken));
      const begun1 = ctx1.setup.db.beginTotpSetup(created.user.id);
      assert.equal(begun1.ok, true);
      if (!begun1.ok) return;
      const confirmed1 = ctx1.setup.db.confirmTotpSetup(created.user.id, computeTotpCode(begun1.secret));
      assert.equal(confirmed1.ok, true);
      ctx1.setup.controller.dispose();
      ctx1.setup.db.close();

      // Boot 2a: username set WITHOUT EMERGENCY_2FA_RESET_ID -> does nothing
      warnings.length = 0;
      process.env.EMERGENCY_2FA_RESET_USER = 'solo_admin';
      delete process.env.EMERGENCY_2FA_RESET_ID;
      const ctx2a = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      assert.equal(
        ctx2a.setup.db.listUsers().find((u) => u.username === 'solo_admin')?.totpEnabled,
        true
      );
      assert.ok(ctx2a.setup.db.getSession(sess1.sessionToken));
      assert.equal(warnings.some((w) => w.includes('EMERGENCY_2FA_RESET')), false);
      ctx2a.setup.controller.dispose();
      ctx2a.setup.db.close();

      // Boot 2b: unknown user + ID -> does nothing and does NOT consume the ID
      warnings.length = 0;
      process.env.EMERGENCY_2FA_RESET_USER = 'does_not_exist';
      process.env.EMERGENCY_2FA_RESET_ID = 'reset-id-1';
      const ctx2b = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      assert.equal(
        ctx2b.setup.db.listUsers().find((u) => u.username === 'solo_admin')?.totpEnabled,
        true
      );
      assert.equal(ctx2b.setup.db.getAppSecretMetadata('emergency_2fa_reset_used:reset-id-1').exists, false);
      ctx2b.setup.controller.dispose();
      ctx2b.setup.db.close();

      // Boot 3 (first startup with matching user + unused ID): clears 2FA, revokes session, stores used ID
      warnings.length = 0;
      process.env.EMERGENCY_2FA_RESET_USER = 'solo_admin';
      process.env.EMERGENCY_2FA_RESET_ID = 'reset-id-1';
      const ctx3 = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      const afterReset = ctx3.setup.db.listUsers().find((u) => u.username === 'solo_admin')!;
      assert.equal(afterReset.totpEnabled, false);
      const rawRow = ctx3.setup.db.sqlDriver.queryOne<{totp_enabled: number; totp_secret_enc: string}>(
        'SELECT totp_enabled, totp_secret_enc FROM setup_users WHERE username = ?',
        ['solo_admin']
      );
      assert.equal(rawRow?.totp_enabled, 0);
      assert.equal(rawRow?.totp_secret_enc, '');
      assert.equal(ctx3.setup.db.getSession(sess1.sessionToken), null);
      assert.equal(ctx3.setup.db.getAppSecretMetadata('emergency_2fa_reset_used:reset-id-1').exists, true);

      const emergAudit = ctx3.setup.db.listAuditLog(20).find((a) => a.action === 'totp_emergency_reset');
      assert.ok(emergAudit);
      assert.match(emergAudit.detail, /solo_admin/);

      const emergWarnings = warnings.filter((w) => w.includes('EMERGENCY_2FA_RESET_USER'));
      assert.equal(emergWarnings.length, 1);
      assert.equal(
        emergWarnings[0],
        '[SECURITY] 2FA reset for user solo_admin via EMERGENCY_2FA_RESET_USER. Remove this env var now.'
      );

      // Re-enable 2FA and open a fresh session before simulating a restart with the SAME ID
      const sess2 = ctx3.setup.db.createSessionForUser(created.user.id);
      const begun2 = ctx3.setup.db.beginTotpSetup(created.user.id);
      assert.equal(begun2.ok, true);
      if (!begun2.ok) return;
      const confirmed2 = ctx3.setup.db.confirmTotpSetup(created.user.id, computeTotpCode(begun2.secret));
      assert.equal(confirmed2.ok, true);
      ctx3.setup.controller.dispose();
      ctx3.setup.db.close();

      // Boot 4 (second startup with SAME ID): must NOT reset and must warn about reused ID
      warnings.length = 0;
      const ctx4 = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      assert.equal(
        ctx4.setup.db.listUsers().find((u) => u.username === 'solo_admin')?.totpEnabled,
        true
      );
      assert.ok(ctx4.setup.db.getSession(sess2.sessionToken));
      assert.ok(
        warnings.includes('[SECURITY] EMERGENCY_2FA_RESET_ID already used — remove both env vars.')
      );
      ctx4.setup.controller.dispose();
      ctx4.setup.db.close();

      // Boot 5 (new ID): resets 2FA again
      warnings.length = 0;
      process.env.EMERGENCY_2FA_RESET_ID = 'reset-id-2';
      const ctx5 = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      assert.equal(
        ctx5.setup.db.listUsers().find((u) => u.username === 'solo_admin')?.totpEnabled,
        false
      );
      assert.equal(ctx5.setup.db.getSession(sess2.sessionToken), null);
      assert.equal(ctx5.setup.db.getAppSecretMetadata('emergency_2fa_reset_used:reset-id-2').exists, true);
      ctx5.setup.controller.dispose();
      ctx5.setup.db.close();
    } finally {
      console.warn = origWarn;
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('POST /api/setup/auth/bootstrap-admin enforces MASTER_ADMIN_SETUP_TOKEN in production and stays optional in development', async () => {
  await withRestoredEnv(async () => {
    process.env.SETUP_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const runCase = async (
      nodeEnv: 'production' | 'development',
      serverToken: string | undefined,
      submittedToken: string | undefined,
      expectedStatus: number,
      expectedErrorRegex?: RegExp
    ) => {
      process.env.NODE_ENV = nodeEnv;
      if (serverToken === undefined) delete process.env.MASTER_ADMIN_SETUP_TOKEN;
      else process.env.MASTER_ADMIN_SETUP_TOKEN = serverToken;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-setup-token-'));
      const dbPath = path.join(tmpDir, 'setup-center.db');
      let server: http.Server | null = null;
      try {
        const ctx = createAgentExpressApp({
          workspaceRoot: process.cwd(),
          setupDbPath: dbPath,
          setupAllowLoopback: true,
        });
        server = http.createServer(ctx.app);
        await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
        const addr = server.address() as {port: number};
        const client = new TestHttpClient(`http://127.0.0.1:${addr.port}`);

        const boot = await client.req<SetupBootstrapState>('/api/setup/bootstrap');
        assert.equal(boot.json.setupTokenRequired, nodeEnv === 'production');

        const res = await client.req<SetupBootstrapState & {error?: string}>(
          '/api/setup/auth/bootstrap-admin',
          {
            method: 'POST',
            body: {
              username: 'master_tok_1',
              password: 'StrongHouse!Password99',
              ...(submittedToken !== undefined ? {setupToken: submittedToken} : {}),
            },
          }
        );
        assert.equal(res.status, expectedStatus);
        if (expectedErrorRegex) {
          assert.match(res.json.error ?? '', expectedErrorRegex);
        } else if (expectedStatus === 201) {
          assert.equal(res.json.authenticated, true);
          assert.equal(res.json.user?.role, 'master_admin');
        }

        ctx.setup.controller.dispose();
        ctx.setup.db.close();
      } finally {
        if (server) {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server!.close(() => resolve()));
        }
        fs.rmSync(tmpDir, {recursive: true, force: true});
      }
    };

    // 1. Production without MASTER_ADMIN_SETUP_TOKEN env var -> 403
    await runCase(
      'production',
      undefined,
      'anything',
      403,
      /Set MASTER_ADMIN_SETUP_TOKEN on the server to create the first Master Admin\./
    );
    // 2. Production with wrong setupToken -> 403
    await runCase('production', 'correct-setup-token-123', 'wrong-token-999', 403);
    // 3. Production with correct setupToken -> 201
    await runCase('production', 'correct-setup-token-123', 'correct-setup-token-123', 201);
    // 4. Development without token -> 201
    await runCase('development', undefined, undefined, 201);
  });
});

test('bootstrap exposes ephemeralDiskWarning only to master_admin when RENDER is set without RENDER_DISK_MOUNTED=true', async () => {
  await withRestoredEnv(async () => {
    process.env.NODE_ENV = 'development';
    process.env.RENDER = 'true';
    delete process.env.RENDER_DISK_MOUNTED;

    const srv = await startSetupAppServer();
    const adminClient = new TestHttpClient(srv.baseUrl);
    const opClient = new TestHttpClient(srv.baseUrl);

    const unauthBoot = await adminClient.req<SetupBootstrapState>('/api/setup/bootstrap');
    assert.equal(unauthBoot.json.ephemeralDiskWarning, null);

    const adminBoot = await adminClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
      method: 'POST',
      body: {username: 'master_disk_1', password: 'StrongHouse!Password99'},
    });
    assert.equal(adminBoot.status, 201);
    assert.match(adminBoot.json.ephemeralDiskWarning ?? '', /\[DATA WARNING\]/);
    assert.match(adminBoot.json.ephemeralDiskWarning ?? '', /RENDER_DISK_MOUNTED=true/);

    await adminClient.req('/api/setup/users', {
      method: 'POST',
      body: {username: 'op_disk_1', password: 'OpStrong!Password99', role: 'operator'},
    });
    const opLogin = await opClient.req<SetupBootstrapState>('/api/setup/auth/login', {
      method: 'POST',
      body: {username: 'op_disk_1', password: 'OpStrong!Password99'},
    });
    assert.equal(opLogin.status, 200);
    assert.equal(opLogin.json.ephemeralDiskWarning, null);

    process.env.RENDER_DISK_MOUNTED = 'true';
    const mountedBoot = await adminClient.req<SetupBootstrapState>('/api/setup/bootstrap');
    assert.equal(mountedBoot.json.ephemeralDiskWarning, null);

    srv.controllerDispose();
  });
});

test('Render 44-char base64 SETUP_ENCRYPTION_KEY (with = padding) is accepted in production runtime and deployment-health', async () => {
  await withRestoredEnv(async () => {
    delete process.env.MYSQL_URL;
    delete process.env.K_SERVICE;
    clearAutoPersistedEncryptionKey();

    // Exact 32-byte key in standard 44-character base64 with '=' padding (Render generateValue format)
    const renderGeneratedKey = Buffer.from(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'hex'
    ).toString('base64');
    assert.equal(renderGeneratedKey.length, 44);
    assert.equal(renderGeneratedKey.endsWith('='), true);

    process.env.NODE_ENV = 'production';
    process.env.SETUP_ENCRYPTION_KEY = renderGeneratedKey;

    assert.ok(tryDecodeExact32ByteKey(renderGeneratedKey));
    assert.equal(getEncryptionKeyStatus(process.env), 'env-strong');
    assert.equal(isPersistentEncryptionConfigured(process.env), true);
    assert.equal(resolveEncryptionKey(process.env).toString('base64'), renderGeneratedKey);

    const enc = encryptSecret('render-secret-payload');
    assert.notEqual(enc, 'render-secret-payload');
    assert.equal(decryptSecret(enc), 'render-secret-payload');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-b64-key-'));
    const dbPath = path.join(tmpDir, 'setup-center.db');
    let server: http.Server | null = null;
    try {
      const ctx = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        setupDbPath: dbPath,
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctx.setup.db);

      server = http.createServer(ctx.app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as {port: number};
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/setup/deployment-health`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        items: Array<{key: string; status: string; detail: string; instruction?: string}>;
      };
      const encItem = json.items.find((i) => i.key === 'encryption_key');
      assert.equal(encItem?.status, 'ok');
      assert.match(encItem?.detail ?? '', /Status: env-strong/);
      assert.equal(encItem?.instruction, undefined);

      ctx.setup.controller.dispose();
    } finally {
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      for (const db of dbsToClose.splice(0)) db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('RENDER_DISK_MOUNTED=true verifies .disk-check writability cleanly and warns without crashing if unwritable', async () => {
  await withRestoredEnv(async () => {
    delete process.env.MYSQL_URL;
    process.env.NODE_ENV = 'development';
    process.env.RENDER = 'true';
    process.env.RENDER_DISK_MOUNTED = 'true';

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-disk-check-'));
    const writableDir = path.join(tmpDir, 'writable-disk');
    const blockingFile = path.join(tmpDir, 'unwritable-disk');
    fs.writeFileSync(blockingFile, 'not-a-directory', 'utf8');

    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    let serverOk: http.Server | null = null;
    let serverFail: http.Server | null = null;
    try {
      // 1. Writable persistent disk -> passes check, no warning banner
      const ctxOk = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        persistentDiskDir: writableDir,
        setupDbPath: ':memory:',
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctxOk.setup.db);
      assert.equal(
        warnings.includes('[DATA WARNING] Persistent disk not writable at .agent-data'),
        false
      );

      serverOk = http.createServer(ctxOk.app);
      await new Promise<void>((resolve) => serverOk!.listen(0, '127.0.0.1', resolve));
      const okClient = new TestHttpClient(
        `http://127.0.0.1:${(serverOk.address() as {port: number}).port}`
      );
      const okBoot = await okClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
        method: 'POST',
        body: {username: 'master_ok_disk', password: 'StrongHouse!Password99'},
      });
      assert.equal(okBoot.status, 201);
      assert.equal(okBoot.json.ephemeralDiskWarning, null);
      ctxOk.setup.controller.dispose();

      // 2. Unwritable persistent disk -> logs exact warning without crashing, shows banner to master_admin
      warnings.length = 0;
      const ctxFail = createAgentExpressApp({
        workspaceRoot: process.cwd(),
        persistentDiskDir: blockingFile,
        setupDbPath: ':memory:',
        setupAllowLoopback: true,
      });
      dbsToClose.push(ctxFail.setup.db);
      assert.ok(
        warnings.includes('[DATA WARNING] Persistent disk not writable at .agent-data')
      );

      serverFail = http.createServer(ctxFail.app);
      await new Promise<void>((resolve) => serverFail!.listen(0, '127.0.0.1', resolve));
      const failClient = new TestHttpClient(
        `http://127.0.0.1:${(serverFail.address() as {port: number}).port}`
      );
      const failBoot = await failClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
        method: 'POST',
        body: {username: 'master_fail_disk', password: 'StrongHouse!Password99'},
      });
      assert.equal(failBoot.status, 201);
      assert.equal(
        failBoot.json.ephemeralDiskWarning,
        '[DATA WARNING] Persistent disk not writable at .agent-data'
      );
      ctxFail.setup.controller.dispose();
    } finally {
      console.warn = origWarn;
      if (serverOk) {
        serverOk.closeAllConnections?.();
        await new Promise<void>((resolve) => serverOk!.close(() => resolve()));
      }
      if (serverFail) {
        serverFail.closeAllConnections?.();
        await new Promise<void>((resolve) => serverFail!.close(() => resolve()));
      }
      for (const db of dbsToClose.splice(0)) db.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

test('REQUIRE_2FA defaults to true when empty and makes 2FA optional when "false" while still enforcing TOTP for enabled users', async () => {
  await withRestoredEnv(async () => {
    delete process.env.REQUIRE_2FA;

    const srv = await startSetupAppServer();
    const adminClient = new TestHttpClient(srv.baseUrl);
    const loginClient = new TestHttpClient(srv.baseUrl);
    const totpUserClient = new TestHttpClient(srv.baseUrl);

    // 1. Empty REQUIRE_2FA -> require2fa = true
    const bootDefault = await adminClient.req<SetupBootstrapState>('/api/setup/bootstrap');
    assert.equal(bootDefault.status, 200);
    assert.equal(bootDefault.json.require2fa, true);

    // 2. REQUIRE_2FA=false -> require2fa = false
    process.env.REQUIRE_2FA = 'false';
    const bootOptional = await adminClient.req<SetupBootstrapState>('/api/setup/bootstrap');
    assert.equal(bootOptional.status, 200);
    assert.equal(bootOptional.json.require2fa, false);

    // Create Master Admin without enabling 2FA
    const adminCreated = await adminClient.req<SetupBootstrapState>('/api/setup/auth/bootstrap-admin', {
      method: 'POST',
      body: {username: 'master_opt_1', password: 'StrongHouse!Password99'},
    });
    assert.equal(adminCreated.status, 201);
    assert.equal(adminCreated.json.require2fa, false);
    assert.equal(adminCreated.json.authenticated, true);
    assert.equal(adminCreated.json.user?.totpEnabled, false);

    // User without 2FA logs in without totpCode
    const no2faLogin = await loginClient.req<SetupBootstrapState>('/api/setup/auth/login', {
      method: 'POST',
      body: {username: 'master_opt_1', password: 'StrongHouse!Password99'},
    });
    assert.equal(no2faLogin.status, 200);
    assert.equal(no2faLogin.json.authenticated, true);
    assert.equal(no2faLogin.json.require2fa, false);

    // Create an operator and enable 2FA on that user
    const opRes = await adminClient.req('/api/setup/users', {
      method: 'POST',
      body: {username: 'op_with_2fa', password: 'OpStrong!Password99', role: 'operator'},
    });
    assert.equal(opRes.status, 201);

    const opFirstLogin = await totpUserClient.req<SetupBootstrapState>('/api/setup/auth/login', {
      method: 'POST',
      body: {username: 'op_with_2fa', password: 'OpStrong!Password99'},
    });
    assert.equal(opFirstLogin.status, 200);
    totpUserClient.csrfToken = opFirstLogin.json.csrfToken;

    const begin2fa = await totpUserClient.req<{ok: boolean; secret: string}>('/api/setup/auth/2fa/begin', {
      method: 'POST',
      body: {},
    });
    assert.equal(begin2fa.status, 200);
    const code1 = computeTotpCode(begin2fa.json.secret);
    const confirm2fa = await totpUserClient.req<SetupBootstrapState>('/api/setup/auth/2fa/confirm', {
      method: 'POST',
      body: {code: code1},
    });
    assert.equal(confirm2fa.status, 200);
    assert.equal(confirm2fa.json.user?.totpEnabled, true);

    await totpUserClient.req('/api/setup/auth/logout', {method: 'POST', body: {}});

    // With REQUIRE_2FA=false, user with totpEnabled=true MUST STILL provide 6-digit code
    const missingCodeLogin = await totpUserClient.req<{error: string; requiresTotp?: boolean}>(
      '/api/setup/auth/login',
      {
        method: 'POST',
        body: {username: 'op_with_2fa', password: 'OpStrong!Password99'},
      }
    );
    assert.equal(missingCodeLogin.status, 401);
    assert.equal(missingCodeLogin.json.requiresTotp, true);

    const validCodeLogin = await totpUserClient.req<SetupBootstrapState>('/api/setup/auth/login', {
      method: 'POST',
      body: {
        username: 'op_with_2fa',
        password: 'OpStrong!Password99',
        totpCode: computeTotpCode(begin2fa.json.secret),
      },
    });
    assert.equal(validCodeLogin.status, 200);
    assert.equal(validCodeLogin.json.authenticated, true);
    assert.equal(validCodeLogin.json.user?.totpEnabled, true);

    srv.controllerDispose();
  });
});



