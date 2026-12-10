import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {EXPOSURE_TTL_MS, ExposureRelayStore} from './exposureRelay.ts';
import {createAgentExpressApp} from './serverApp.ts';

const tempDirs: string[] = [];
const dbsToClose: Array<{close(): void}> = [];

after(() => {
  for (const db of dbsToClose) db.close(); // Windows: open SQLite file can't be deleted
  for (const dir of tempDirs) {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('ExposureRelayStore validates real non-negative pool totals and expires stale snapshots after 15s', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-relay-store-'));
  tempDirs.push(dir);
  const store = new ExposureRelayStore({dataDir: dir});
  assert.ok(store.getIngestToken().length >= 32);

  // Initially empty -> hasTotals: false (zero fake totals)
  const initial = store.getLivePayload(1_000_000);
  assert.equal(initial.hasTotals, false);
  assert.equal(initial.dragonTotal, null);
  assert.equal(initial.tigerTotal, null);
  assert.equal(initial.totalsSource, 'none');

  // Invalid / negative payloads rejected
  assert.equal(store.pushTotals({dragonTotal: -10, tigerTotal: 500}).ok, false);
  assert.equal(store.pushTotals({dragonTotal: 500}).ok, false);

  // Valid push -> fresh hasTotals: true
  const pushed = store.pushTotals(
    {dragonTotal: '42,000', tigerTotal: 18500, tieTotal: 900, roundId: 'DT-77', timer: 9},
    'test_feed',
    1_000_000
  );
  assert.equal(pushed.ok, true);

  const fresh = store.getLivePayload(1_005_000);
  assert.equal(fresh.hasTotals, true);
  assert.equal(fresh.dragonTotal, 42000);
  assert.equal(fresh.tigerTotal, 18500);
  assert.equal(fresh.tieTotal, 900);
  assert.equal(fresh.roundId, 'DT-77');
  assert.equal(fresh.timer, 9);
  assert.equal(fresh.totalsSource, 'exposure_api');
  assert.equal(fresh.stale, false);

  // Past EXPOSURE_TTL_MS -> expires back to hasTotals: false
  const expired = store.getLivePayload(1_000_000 + EXPOSURE_TTL_MS + 1);
  assert.equal(expired.hasTotals, false);
  assert.equal(expired.stale, true);
  assert.equal(expired.dragonTotal, null);
  assert.equal(expired.tigerTotal, null);
});

test('Exposure Relay HTTP API enforces auth on POST /api/exposure/push, hides token when signed out, and locks CORS origin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-relay-http-'));
  tempDirs.push(dir);
  const {app, exposureRelay, setup} = createAgentExpressApp({
    workspaceRoot: dir,
    dataSubDir: '.agent-data',
    setupAllowLoopback: true,
  });
  dbsToClose.push(setup.db);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. GET /api/exposure/live before push -> hasTotals: false, reflects https origin (never '*')
    const liveInit = await fetch(`${baseUrl}/api/exposure/live`, {
      headers: {Origin: 'https://up365.pro'},
    });
    assert.equal(liveInit.status, 200);
    assert.equal(liveInit.headers.get('access-control-allow-origin'), 'https://up365.pro');
    assert.equal(liveInit.headers.get('cache-control'), 'no-store');
    const liveInitJson = (await liveInit.json()) as {hasTotals: boolean; dragonTotal: number | null};
    assert.equal(liveInitJson.hasTotals, false);
    assert.equal(liveInitJson.dragonTotal, null);

    // Wildcard origin must not receive ACAO
    const wildcardReq = await fetch(`${baseUrl}/api/exposure/live`, {
      headers: {Origin: 'https://*.up365.pro'},
    });
    assert.equal(wildcardReq.headers.get('access-control-allow-origin'), null);

    // 2. Unauthenticated GET /api/exposure/status hides ingestToken
    const statusAnon = await fetch(`${baseUrl}/api/exposure/status`);
    assert.equal(statusAnon.status, 200);
    const statusAnonJson = (await statusAnon.json()) as {
      authenticated: boolean;
      ingestToken?: string;
    };
    assert.equal(statusAnonJson.authenticated, false);
    assert.equal(statusAnonJson.ingestToken, undefined);

    // 3. Unauthenticated POST /api/exposure/push -> 401
    const unauthPush = await fetch(`${baseUrl}/api/exposure/push`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({dragonTotal: 1000, tigerTotal: 2000}),
    });
    assert.equal(unauthPush.status, 401);

    // 4. Push with valid X-HBB-Exposure-Key -> 200 & live endpoint updates
    const keyPush = await fetch(`${baseUrl}/api/exposure/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HBB-Exposure-Key': exposureRelay.getIngestToken(),
      },
      body: JSON.stringify({
        dragonTotal: 14500,
        tigerTotal: 9200,
        tieTotal: 450,
        roundId: 'UP-881',
        timer: 10,
        dragonCard: {rank: 12, suit: '♥'},
        tigerCard: {rank: 8, suit: ''},
      }),
    });
    assert.equal(keyPush.status, 200);

    const liveAfterPush = await fetch(`${baseUrl}/api/exposure/live`, {
      headers: {Origin: 'https://up365.pro'},
    });
    const liveAfterJson = (await liveAfterPush.json()) as {
      hasTotals: boolean;
      dragonTotal: number;
      tigerTotal: number;
      roundId: string;
      dragonCard?: {rank: number; suit?: string};
      tigerCard?: {rank: number; suit?: string};
    };
    assert.equal(liveAfterJson.hasTotals, true);
    assert.equal(liveAfterJson.dragonTotal, 14500);
    assert.equal(liveAfterJson.tigerTotal, 9200);
    assert.equal(liveAfterJson.roundId, 'UP-881');
    assert.deepEqual(liveAfterJson.dragonCard, {rank: 12, suit: '♥'});
    assert.deepEqual(liveAfterJson.tigerCard, {rank: 8, suit: ''});

    // 5. Authenticated master_admin operator sees ingestToken & can push with CSRF
    const adminCreated = setup.db.createMasterAdmin('master1', 'StrongPass!123', '127.0.0.1');
    assert.equal(adminCreated.ok, true);
    const sess = setup.db.createSessionForUser(adminCreated.user.id);

    const statusAuthed = await fetch(`${baseUrl}/api/exposure/status`, {
      headers: {Cookie: `hbb_setup_sid=${encodeURIComponent(sess.sessionToken)}`},
    });
    assert.equal(statusAuthed.status, 200);
    const statusAuthedJson = (await statusAuthed.json()) as {
      authenticated: boolean;
      ingestToken?: string;
    };
    assert.equal(statusAuthedJson.authenticated, true);
    assert.equal(statusAuthedJson.ingestToken, exposureRelay.getIngestToken());

    const csrfPush = await fetch(`${baseUrl}/api/exposure/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `hbb_setup_sid=${encodeURIComponent(sess.sessionToken)}`,
        'X-CSRF-Token': sess.csrfToken,
      },
      body: JSON.stringify({dragonTotal: 31000, tigerTotal: 27000, roundId: 'UP-882'}),
    });
    assert.equal(csrfPush.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
