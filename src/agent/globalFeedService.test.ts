import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {WebSocketServer} from 'ws';
import {createAgentExpressApp} from './serverApp.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

after(async () => {
  for (const fn of cleanups.reverse()) {
    await fn();
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

async function waitFor(fn: () => boolean, timeoutMs = 4000, intervalMs = 40): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function getCookieHeader(res: Response): string {
  const getSetCookie = (res.headers as unknown as {getSetCookie?: () => string[]}).getSetCookie;
  const list = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

test('GlobalFeedService connects via WebSocket, blocks duplicates, archives round changes to SQLite, and reconnects after close', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-global-ws-'));
  tempDirs.push(dir);

  const wss = new WebSocketServer({host: '127.0.0.1', port: 0});
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const wsAddr = wss.address();
  assert.ok(wsAddr && typeof wsAddr === 'object');
  const wsUrl = `ws://127.0.0.1:${wsAddr.port}/dt-global`;

  let connections = 0;
  let lastAuthHeader = '';
  wss.on('connection', (socket, req) => {
    connections += 1;
    lastAuthHeader = String(req.headers.authorization ?? '');
    if (connections === 1) {
      socket.send(
        JSON.stringify({
          scope: 'global_aggregate',
          eventId: 'ws-1',
          roundId: 'UP-100',
          dragonTotal: 55000,
          tigerTotal: 25000,
          tieTotal: 5000,
          dragonBets: 210,
          tigerBets: 95,
          activePlayers: 300,
          countdown: 11,
          serverTimestamp: Date.now(),
        })
      );
      // Duplicate eventId should be blocked
      socket.send(
        JSON.stringify({
          scope: 'global_aggregate',
          eventId: 'ws-1',
          roundId: 'UP-100',
          dragonTotal: 60000,
          tigerTotal: 25000,
        })
      );
      // Force drop to verify automatic reconnect
      setTimeout(() => socket.close(), 120);
    } else if (connections === 2) {
      socket.send(
        JSON.stringify({
          scope: 'global_aggregate',
          eventId: 'ws-2',
          roundId: 'UP-101',
          dragonTotal: 12000,
          tigerTotal: 18000,
          tieTotal: 1000,
          countdown: 14,
          serverTimestamp: Date.now(),
        })
      );
    }
  });

  const {globalFeed, setup} = createAgentExpressApp({
    workspaceRoot: dir,
    dataSubDir: '.agent-data',
    setupAllowLoopback: true,
  });
  cleanups.push(() => {
    globalFeed.dispose();
    setup.db.close();
    wss.close();
  });

  const saved = globalFeed.saveConfigAndReconnect(
    {
      sourceOrigin: `http://127.0.0.1:${wsAddr.port}`,
      wsUrl,
      apiKey: 'secret-ws-key-123',
      staleAfterMs: 5000,
      pollIntervalMs: 1000,
    },
    'test_admin'
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.config.hasApiKey, true);

  await waitFor(() => globalFeed.getState().roundId === 'UP-101');
  assert.equal(lastAuthHeader, 'Bearer secret-ws-key-123');
  assert.ok(connections >= 2);
  const st = globalFeed.getState();
  assert.equal(st.highestSide, 'Tiger');
  assert.equal(st.lowestSide, 'Dragon');
  assert.equal(st.stats.duplicatesBlocked, 1);
  assert.ok(st.stats.reconnectAttempts >= 1);

  const history = globalFeed.getHistory(10);
  assert.equal(history.length, 1);
  assert.equal(history[0].roundId, 'UP-100');
  assert.equal(history[0].dragonTotal, 55000);
  assert.equal(history[0].tigerTotal, 25000);
  assert.equal(history[0].highestSide, 'Dragon');
});

test('GlobalFeedService API fallback polls official JSON with custom mapping and stops cleanly on Cloudflare 403', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-global-api-'));
  tempDirs.push(dir);

  let mode: 'ok' | 'cf403' = 'ok';
  let hits = 0;
  const mockServer = http.createServer((req, res) => {
    hits += 1;
    if (req.url === '/api/dt/current') {
      if (mode === 'cf403') {
        res.writeHead(403, {'content-type': 'text/html', server: 'cloudflare'});
        res.end('<html>Just a moment... cf-ray</html>');
        return;
      }
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          meta: {scope: 'global_aggregate'},
          data: {
            mid: 'API-77',
            totals: {d: 32000, t: 18000, tie: 4000},
            players: 140,
          },
          timer: 10,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  const {globalFeed, setup} = createAgentExpressApp({
    workspaceRoot: dir,
    dataSubDir: '.agent-data',
    setupAllowLoopback: true,
  });
  cleanups.push(() => {
    globalFeed.dispose();
    setup.db.close();
    mockServer.close();
  });

  const saved = globalFeed.saveConfigAndReconnect(
    {
      sourceOrigin: origin,
      apiUrl: `${origin}/api/dt/current`,
      pollIntervalMs: 500,
      staleAfterMs: 5000,
      fieldMapping: {
        scope: 'meta.scope',
        roundId: 'data.mid',
        dragonTotal: 'data.totals.d',
        tigerTotal: 'data.totals.t',
        tieTotal: 'data.totals.tie',
        activePlayers: 'data.players',
        countdown: 'timer',
      },
    },
    'test_admin'
  );
  assert.equal(saved.ok, true);

  await waitFor(() => globalFeed.getState().roundId === 'API-77');
  assert.equal(globalFeed.getState().dragonTotal, 32000);
  assert.equal(globalFeed.getState().tigerTotal, 18000);
  assert.equal(globalFeed.getState().activePlayers, 140);
  assert.equal(globalFeed.getState().highestSide, 'Dragon');

  // Switch to Cloudflare 403 -> stops polling honestly without bypassing
  mode = 'cf403';
  await waitFor(() => globalFeed.getState().status === 'unavailable');
  const hitsAtStop = hits;
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(hits, hitsAtStop);
  assert.match(globalFeed.getState().availabilityMessage, /Cloudflare\/WAF|HTTP 403/i);
});

test('Express /api/global/* routes enforce Master Admin/CSRF auth, audit logging, and strict relay scope separation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-global-http-'));
  tempDirs.push(dir);

  const probeServer = http.createServer((_req, res) => {
    res.writeHead(403, {'content-type': 'text/html', server: 'cloudflare'});
    res.end('<html>Attention Required! | Cloudflare cf-ray</html>');
  });
  await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const probeAddr = probeServer.address();
  assert.ok(probeAddr && typeof probeAddr === 'object');
  const probeUrl = `http://127.0.0.1:${probeAddr.port}`;

  const {app, exposureRelay, globalFeed, setup} = createAgentExpressApp({
    workspaceRoot: dir,
    dataSubDir: '.agent-data',
    setupAllowLoopback: true,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  cleanups.push(() => {
    globalFeed.dispose();
    setup.db.close();
    server.close();
    probeServer.close();
  });

  // Unauthenticated mutations blocked
  const unauthCfg = await fetch(`${baseUrl}/api/global/config`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({sourceOrigin: 'https://up365.pro'}),
  });
  assert.equal(unauthCfg.status, 403);

  const unauthInspect = await fetch(`${baseUrl}/api/global/inspect`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({targetUrl: probeUrl}),
  });
  assert.equal(unauthInspect.status, 401);

  // Create Master Admin session (dev mode, no setupToken needed)
  const bootRes = await fetch(`${baseUrl}/api/setup/auth/bootstrap-admin`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Requested-With': 'dt-setup-spa'},
    body: JSON.stringify({
      username: 'boss_admin',
      password: 'StrongPassword!123',
      siteUrl: 'https://up365.pro',
    }),
  });
  assert.equal(bootRes.status, 201);
  const cookie = getCookieHeader(bootRes);
  const bootJson = (await bootRes.json()) as {csrfToken: string};
  assert.ok(bootJson.csrfToken);

  // Missing CSRF rejected on /api/global/config
  const noCsrf = await fetch(`${baseUrl}/api/global/config`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: cookie},
    body: JSON.stringify({sourceOrigin: 'https://up365.pro'}),
  });
  assert.equal(noCsrf.status, 403);

  // Authenticated inspect detects Cloudflare 403 honestly
  const inspRes = await fetch(`${baseUrl}/api/global/inspect`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': bootJson.csrfToken,
    },
    body: JSON.stringify({targetUrl: probeUrl}),
  });
  assert.equal(inspRes.status, 200);
  const inspJson = (await inspRes.json()) as {
    ok: boolean;
    inspection: {cloudflareDetected: boolean; httpStatus: number; globalFeedDetected: boolean};
  };
  assert.equal(inspJson.inspection.cloudflareDetected, true);
  assert.equal(inspJson.inspection.httpStatus, 403);
  assert.equal(inspJson.inspection.globalFeedDetected, false);

  // Relay push WITHOUT scope: 'global_aggregate' must NOT populate Global Total Reader
  const personalPush = await fetch(`${baseUrl}/api/exposure/push`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${exposureRelay.getIngestToken()}`,
    },
    body: JSON.stringify({roundId: 'OWN-1', dragonTotal: 500, tigerTotal: 200}),
  });
  assert.equal(personalPush.status, 200);
  const stateAfterPersonal = (await (await fetch(`${baseUrl}/api/global/state`)).json()) as {
    state: {hasGlobalTotals: boolean; scope: string};
  };
  assert.equal(stateAfterPersonal.state.hasGlobalTotals, false);
  assert.equal(stateAfterPersonal.state.scope, 'unavailable');

  // Relay push WITH scope: 'global_aggregate' populates Global Total Reader
  const globalPush = await fetch(`${baseUrl}/api/exposure/push`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${exposureRelay.getIngestToken()}`,
    },
    body: JSON.stringify({
      scope: 'global_aggregate',
      roundId: 'GLOB-99',
      dragonTotal: 90000,
      tigerTotal: 45000,
      tieTotal: 5000,
      countdown: 7,
    }),
  });
  assert.equal(globalPush.status, 200);
  const stateAfterGlobal = (await (await fetch(`${baseUrl}/api/global/state`)).json()) as {
    state: {hasGlobalTotals: boolean; scope: string; roundId: string; highestSide: string; lowestSide: string};
  };
  assert.equal(stateAfterGlobal.state.hasGlobalTotals, true);
  assert.equal(stateAfterGlobal.state.scope, 'global_aggregate');
  assert.equal(stateAfterGlobal.state.roundId, 'GLOB-99');
  assert.equal(stateAfterGlobal.state.highestSide, 'Dragon');
  assert.equal(stateAfterGlobal.state.lowestSide, 'Tiger');

  // Disconnect works with operator + CSRF
  const discRes = await fetch(`${baseUrl}/api/global/disconnect`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': bootJson.csrfToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(discRes.status, 200);
  const discJson = (await discRes.json()) as {state: {status: string}};
  assert.equal(discJson.state.status, 'disconnected');

  // Audit log recorded global events
  const auditActions = setup.db.listAuditLog(50).map((a) => a.action);
  assert.ok(auditActions.includes('global_source_inspected'));
  assert.ok(auditActions.includes('global_relay_ingested'));
  assert.ok(auditActions.includes('global_feed_disconnected'));
});
