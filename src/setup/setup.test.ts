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
import {buildBetBody, capBetByLimit, computeCappedStrategyDecision, SetupBotController} from './runner.ts';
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
  let balance = 15000;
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
        balance -= Number((JSON.parse(body || '{}') as {amount?: number}).amount ?? 0);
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
          balance,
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

test('server bot bets the LOWEST side and enforces step, round cap, min balance and max daily loss', async () => {
  const site: {roundId: string; timer: number; d: number; t: number; balance: number | null} = {
    roundId: 'R1', timer: 2, d: 5000, t: 4650, balance: 10000,
  };
  const bets: Array<{side: string; amount: number; stake?: number}> = [];
  let acceptBets = true;
  let betStatus = 200;
  let extraCharge = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST') {
        const bet = JSON.parse(body);
        bets.push(bet);
        if (acceptBets && site.balance !== null) site.balance -= (bet.amount ?? bet.stake) + extraCharge;
        res.statusCode = betStatus;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(site));
    });
  });
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

  const db = new SetupDatabase({dbPath: ':memory:'});
  dbsToClose.push(db);
  const cur = db.getDiscovery();
  db.saveDiscovery('t', {
    endpoints: {...cur.endpoints, totalsUrl: `${base}/totals`, betUrl: `${base}/bet`},
    fieldMapping: {
      roundId: 'roundId', timer: 'timer', dragonTotal: 'd', tigerTotal: 't', tieTotal: '',
      balance: 'balance', betSide: 'side', betAmount: 'amount',
    },
  });
  const saved = db.saveSettingsBundle('t', {
    betLimitPreset: '1000',
    settings: {threshold: 100, betStep: 100, maxEntriesPerRound: 2, maxVpPerRound: 1200, minBalance: 500, maxDailyLoss: 3000},
  });
  assert.equal(saved.ok, true);

  const bot = new SetupBotController(db, {workspaceRoot: process.cwd(), allowLoopbackForTest: true});
  const strip = (bot as unknown as {liveStrip: {running: boolean; dryRun: boolean; lastError: string}}).liveStrip;
  assert.equal(strip.dryRun, true, 'Dry-Run stays the default');
  strip.running = true;
  strip.dryRun = false; // mock site only
  const tick = async (patch: Partial<typeof site>) => {
    Object.assign(site, patch);
    bets.length = 0;
    await bot.tickBotLoop();
    return bets.map((b) => `${b.side}:${b.amount}`);
  };

  assert.deepEqual(await tick({timer: 3}), [], 'first poll alone does not prove the data is live');
  assert.match(strip.lastError, /Stale data/);
  assert.deepEqual(await tick({timer: 2}), ['Tiger:300'], 'LOW side, 350 rounded down to betStep');
  assert.deepEqual(await tick({d: 1000, t: 9000}), ['Dragon:900'], 'round cap 1200 minus 300 already spent');
  assert.deepEqual(await tick({}), [], 'max 2 entries per round');
  assert.deepEqual(await tick({roundId: 'R2', timer: 0}), [], 'betting closed');
  assert.deepEqual(await tick({timer: 9}), [], 'outside last N seconds');
  assert.deepEqual(await tick({timer: 2, d: 1000, t: 1100}), [], 'gap equal to threshold');
  assert.deepEqual(await tick({d: 1000, t: 9000, balance: null}), [], 'LIVE without balance');
  assert.match(strip.lastError, /Balance unavailable/);
  assert.deepEqual(await tick({balance: 7001}), ['Dragon:1000'], 'loss 2999 is still under the limit');
  assert.deepEqual(await tick({roundId: 'R3', balance: 7000}), [], 'loss 3000 trips the breaker');
  assert.equal(strip.running, false);
  assert.match(strip.lastError, /Max Daily Loss/);

  // Restarting the same day does not clear the loss
  strip.running = true;
  assert.deepEqual(await tick({roundId: 'R4'}), []);
  assert.equal(strip.running, false);

  // Min balance is a reserve: a bet may never dip into it
  db.saveSettingsBundle('t', {settings: {maxDailyLoss: 1_000_000}});
  strip.running = true;
  assert.deepEqual(await tick({roundId: 'R5', balance: 750}), ['Dragon:200']);
  assert.equal(strip.running, true, 'confirmed bets keep the bot running');

  // Custom API format
  const cur2 = db.getDiscovery();
  db.saveDiscovery('t', {
    fieldMapping: {...cur2.fieldMapping, betTemplate: '{"sel":"{{side:D|T|X}}","stake":{{amount}},"mid":"{{roundId}}","game":"dt"}'},
  });
  await tick({roundId: 'R6', balance: 750});
  assert.deepEqual(bets, [{sel: 'D', stake: 200, mid: 'R6', game: 'dt'}]);

  // HTTP 200 but the bet was not taken, then an HTTP error: both stop the bot
  acceptBets = false;
  assert.equal((await tick({roundId: 'R7', balance: 750})).length, 1);
  assert.equal(strip.running, false);
  assert.match(strip.lastError, /balance did not drop/);
  strip.running = true;
  betStatus = 500;
  assert.equal((await tick({roundId: 'R8'})).length, 1);
  assert.equal(strip.running, false);
  assert.match(strip.lastError, /HTTP 500/);

  // Bet accepted but the site took more than the stake
  betStatus = 200;
  strip.running = true;
  site.balance = 9000;
  acceptBets = true;
  extraCharge = 500;
  assert.equal((await tick({roundId: 'R9'})).length, 1);
  assert.equal(strip.running, false);
  assert.match(strip.lastError, /more than the/);
  extraCharge = 0;

  // A deposit cannot hide a loss, and a server restart does not forget it
  db.saveSettingsBundle('t', {settings: {maxDailyLoss: 3000, staleDataSeconds: 1}});
  strip.running = true;
  assert.equal((await tick({roundId: 'R10', balance: 50000})).length, 1);
  assert.equal((await tick({roundId: 'R11', balance: 46000})).length, 0);
  assert.match(strip.lastError, /Max Daily Loss/);
  const restarted = new SetupBotController(db, {workspaceRoot: process.cwd(), allowLoopbackForTest: true});
  const strip2 = (restarted as unknown as {liveStrip: typeof strip}).liveStrip;
  strip2.running = true;
  await restarted.tickBotLoop();
  assert.match(strip2.lastError, /Max Daily Loss/);

  // Frozen API: same answer again and again, even for a round we have not bet on
  strip.running = true;
  await tick({roundId: 'R12', balance: 50000, timer: 9});
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(await tick({}), []);
  assert.match(strip.lastError, /Stale data/);

  // Manual LIVE entry obeys the same limits and KILL
  const manual = async (patch: Partial<typeof site>) => {
    Object.assign(site, patch);
    bets.length = 0;
    const out = await bot.sendTestEntry('op', {side: 'Tiger', amount: 100, confirmed: true});
    return {sent: bets.length, error: out.error};
  };
  assert.deepEqual(await manual({balance: 50000}), {sent: 1, error: undefined});
  assert.match((await manual({balance: 46000})).error ?? '', /Max Daily Loss/);
  assert.match((await manual({balance: null})).error ?? '', /balance unavailable/);
  db.saveSettingsBundle('t', {settings: {maxDailyLoss: 1_000_000}});
  assert.match((await manual({balance: 550})).error ?? '', /Min Balance/);
  bot.killBot('op');
  const afterKill = await manual({balance: 50000});
  assert.equal(afterKill.sent, 0);
  assert.match(afterKill.error ?? '', /KILL BOT/);
  bot.dispose();
});

test('bet body template fills site codes and refuses anything that could bypass limits', () => {
  const bet = {side: 'Tie' as const, amount: 50, roundId: 'a"b'};
  const build = (betTemplate: string) => buildBetBody({betTemplate}, bet);
  assert.deepEqual(buildBetBody({}, bet), {ok: true, body: '{"side":"Tie","amount":50,"roundId":"a\\"b"}'});
  assert.deepEqual(build('{"s":{{side:1|2|3}},"a":"{{amount}}","r":"{{roundId}}"}'), {ok: true, body: '{"s":3,"a":"50","r":"a\\"b"}'});
  for (const bad of [
    '{"s":"{{side}}","a":5000}',
    '{"s":"{{side}}","note":"{{amount}}","stake":5000}',
    '{"s":"{{side}}","note":"{{amount}}","stake":"5000"}',
    '{"s":"{{side}}","a":{{amount}},"multiplier":10}',
    '{"s":"{{side}}","a":{{amount}},"bets":[{"gameId":1,"stake":[5000]}]}',
    '{"a":"{{side:1|2|3}}{{amount}}"}',
    '{"s":"{{side:D|D|D}}","a":{{amount}}}',
    '{"s":"{{side}}","a":{{amount}}00}',
    '{"s":"{{side}}","a":9{{amount}}}',
    '{"s":"D","a":{{amount}}}',
    '{"s":"{{side:D|T}}","a":{{amount}}}',
    '{"s":"{{side}}","a":{{amount}}',
  ]) {
    assert.equal(build(bad).ok, false, bad);
  }
  assert.equal(build('{"gameId":20,"tableCode":"dt20","bet":{"s":"{{side}}","a":{{amount}}}}').ok, true);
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

  // After KILL, signing in with a website link must not restart the bot
  await client.req('/api/setup/bot/kill', {method: 'POST'});
  await client.req('/api/setup/auth/logout', {method: 'POST'});
  const afterKill = await client.req<SetupBootstrapState>('/api/setup/auth/login', {
    method: 'POST',
    body: {username: 'customer@example.com', password: 'Customer!StrongPass99', siteUrl: mockSite.baseUrl, liveAutoBet: true},
  });
  assert.equal(afterKill.status, 200);
  assert.match(afterKill.json.quickStartError ?? '', /KILL BOT/);
  assert.equal(afterKill.json.liveStrip.killed, true);
  assert.equal(afterKill.json.liveStrip.running, false);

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
    assert.ok(migrated.includes('003_bot_daily_peak.mysql.sql'));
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

test('first Master Admin on a public server needs SETUP_ADMIN_CODE', async () => {
  const prevCode = process.env.SETUP_ADMIN_CODE;
  const prevNodeEnv = process.env.NODE_ENV;
  const srv = await startSetupAppServer();
  const attempt = async (setupCode?: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${srv.baseUrl}/api/setup/auth/bootstrap-admin`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Origin: srv.baseUrl, ...headers},
      body: JSON.stringify({username: 'master_code', password: 'StrongHouse!Password99', setupCode}),
    });
    return {status: res.status, code: ((await res.json()) as {code?: string}).code};
  };
  const blocked = {status: 403, code: 'SETUP_CODE_REQUIRED'};
  try {
    // No code on the server: a public site stays closed instead of open to everyone.
    delete process.env.SETUP_ADMIN_CODE;
    delete process.env.NODE_ENV;
    const https = {Origin: srv.baseUrl.replace('http:', 'https:'), 'X-Forwarded-Proto': 'https'};
    assert.deepEqual(await attempt(undefined, https), blocked);
    process.env.NODE_ENV = 'production';
    assert.deepEqual(await attempt(), blocked);
    assert.deepEqual(await attempt(''), blocked);

    // A code short enough to guess counts as not set.
    process.env.SETUP_ADMIN_CODE = '1234';
    assert.deepEqual(await attempt('1234'), blocked);

    process.env.SETUP_ADMIN_CODE = 'a-long-setup-code';
    assert.deepEqual(await attempt('a-long-setup-cod3'), blocked);
    assert.deepEqual(await attempt(), blocked);
    assert.equal((await attempt('a-long-setup-code')).status, 201);
  } finally {
    if (prevCode === undefined) delete process.env.SETUP_ADMIN_CODE;
    else process.env.SETUP_ADMIN_CODE = prevCode;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});
