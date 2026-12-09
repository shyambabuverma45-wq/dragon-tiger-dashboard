import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {buildInstallScript} from './installScript.ts';
import {createAgentExpressApp} from './serverApp.ts';

const BASE_SCRIPT = fs.readFileSync(
  new URL('../../public/hbb-mobile.user.js', import.meta.url),
  'utf8'
);

const tempDirs: string[] = [];
const dbsToClose: Array<{close(): void}> = [];

after(() => {
  for (const db of dbsToClose) db.close(); // Windows: open SQLite file can't be deleted
  for (const dir of tempDirs) {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('buildInstallScript sets @match line and PRESET {dashboardUrl, autoSetup:true}', () => {
  const res = buildInstallScript(
    BASE_SCRIPT,
    'https://table.example.com/live/dt?table=1',
    'https://dash.example.com'
  );
  assert.equal(res.ok, true);
  assert.equal(res.siteOrigin, 'https://table.example.com');
  assert.match(res.script, /^\/\/ @match\s+https:\/\/table\.example\.com\/\*$/m);
  assert.match(
    res.script,
    /var PRESET = \{"dashboardUrl":"https:\/\/dash\.example\.com\/","autoSetup":true\}; \/\/ __HBB_PRESET__/
  );
  assert.doesNotThrow(() => new Function('module', 'exports', res.script));
});

test('buildInstallScript rejects wildcard *, non-local http, empty, and javascript: URLs', () => {
  for (const bad of ['', '*', 'https://*.example.com', 'http://table.example.com', 'javascript:alert(1)']) {
    const res = buildInstallScript(BASE_SCRIPT, bad, 'https://dash.example.com');
    assert.equal(res.ok, false, `Expected failure for "${bad}"`);
    assert.equal(res.script, '');
  }
  const localHttp = buildInstallScript(BASE_SCRIPT, 'http://localhost:8080/game', 'http://localhost:3000');
  assert.equal(localHttp.ok, true);
  assert.equal(localHttp.siteOrigin, 'http://localhost:8080');
});

test('buildInstallScript treats "$" safely via function replacers', () => {
  const dollarSite = 'https://site.example.com/?q=$&$$$1$\'';
  const dollarDash = 'https://dash$$.example.com';
  const res = buildInstallScript(BASE_SCRIPT, dollarSite, dollarDash);
  assert.equal(res.ok, true);
  assert.equal(res.siteOrigin, 'https://site.example.com');
  assert.match(
    res.script,
    /var PRESET = \{"dashboardUrl":"https:\/\/dash\$\$\.example\.com\/","autoSetup":true\}; \/\/ __HBB_PRESET__/
  );
  assert.ok(!res.script.includes('// @match        https://YOUR-SITE.example/*'));
  assert.doesNotThrow(() => new Function('module', 'exports', res.script));
});

test('GET /install/hbb.user.js serves personalized script with x-forwarded headers and 400 on bad site', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-install-route-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'public'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'public', 'hbb-mobile.user.js'), BASE_SCRIPT, 'utf8');

  const {app, setup} = createAgentExpressApp({workspaceRoot: dir});
  dbsToClose.push(setup.db);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const okRes = await fetch(
      `${baseUrl}/install/hbb.user.js?site=${encodeURIComponent('https://game.example.com/room?token=abc&password=never_include_me')}`,
      {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'proxy.dash.example.com',
        },
      }
    );
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-type') || '', /text\/javascript/);
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(okRes.headers.get('content-disposition'), null);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    const body = await okRes.text();
    assert.match(body, /^\/\/ @match\s+https:\/\/game\.example\.com\/\*$/m);
    assert.match(
      body,
      /var PRESET = \{"dashboardUrl":"https:\/\/proxy\.dash\.example\.com\/","autoSetup":true\};/
    );
    assert.equal(body.includes('never_include_me'), false);
    const presetMatch = body.match(/var PRESET = (\{.*\}); \/\/ __HBB_PRESET__/);
    assert.ok(presetMatch);
    assert.equal(presetMatch[1].toLowerCase().includes('password'), false);

    const downloadRes = await fetch(
      `${baseUrl}/install/hbb.user.js?site=${encodeURIComponent('https://game.example.com/room')}&download=1`,
      {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'proxy.dash.example.com',
        },
      }
    );
    assert.equal(downloadRes.status, 200);
    assert.match(downloadRes.headers.get('content-type') || '', /text\/javascript/);
    assert.equal(downloadRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      downloadRes.headers.get('content-disposition'),
      'attachment; filename="hbb-my-site.user.js"'
    );
    assert.equal(downloadRes.headers.get('cache-control'), 'no-store');

    const badRes = await fetch(
      `${baseUrl}/install/hbb.user.js?site=${encodeURIComponent('javascript:alert(1)')}`
    );
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers.get('cache-control'), 'no-store');
    assert.equal(badRes.headers.get('x-content-type-options'), 'nosniff');

    const credRes = await fetch(
      `${baseUrl}/install/hbb.user.js?site=${encodeURIComponent('https://admin:secretpass@game.example.com')}`
    );
    assert.equal(credRes.status, 400);

    // Also verify /api/install/hbb.user.js (for AI Studio preview proxy)
    const apiOkRes = await fetch(
      `${baseUrl}/api/install/hbb.user.js?site=${encodeURIComponent('https://up365.pro')}`,
      {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'preview.dash.example.com',
        },
      }
    );
    assert.equal(apiOkRes.status, 200);
    assert.match(apiOkRes.headers.get('content-type') || '', /text\/javascript/);
    assert.equal(apiOkRes.headers.get('cache-control'), 'no-store');
    assert.equal(apiOkRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    const apiBody = await apiOkRes.text();
    assert.match(apiBody, /^\/\/ @match\s+https:\/\/up365\.pro\/\*$/m);
    assert.match(
      apiBody,
      /var PRESET = \{"dashboardUrl":"https:\/\/preview\.dash\.example\.com\/","autoSetup":true\};/
    );

    const apiWildcardRes = await fetch(
      `${baseUrl}/api/install/hbb.user.js?site=${encodeURIComponent('https://*.up365.pro')}`
    );
    assert.equal(apiWildcardRes.status, 400);

    // Optional admin origin adds a second explicit @match header and rejects wildcard admin origin
    const dualRes = await fetch(
      `${baseUrl}/api/install/hbb.user.js?site=${encodeURIComponent('https://up365.pro')}&admin=${encodeURIComponent('https://admin.up365.pro/panel')}`,
      {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'preview.dash.example.com',
        },
      }
    );
    assert.equal(dualRes.status, 200);
    const dualBody = await dualRes.text();
    assert.match(dualBody, /^\/\/ @match\s+https:\/\/up365\.pro\/\*$/m);
    assert.match(dualBody, /^\/\/ @match\s+https:\/\/admin\.up365\.pro\/\*$/m);

    const badAdminRes = await fetch(
      `${baseUrl}/api/install/hbb.user.js?site=${encodeURIComponent('https://up365.pro')}&admin=${encodeURIComponent('https://*.up365.pro')}`
    );
    assert.equal(badAdminRes.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('personalized userscript prioritizes rt.win / window.opener over ui.frame and broadcasts to allTargets()', () => {
  const res = buildInstallScript(
    BASE_SCRIPT,
    'https://up365.pro',
    'https://dash.example.com'
  );
  assert.equal(res.ok, true);
  assert.doesNotThrow(() => new Function('module', 'exports', res.script));

  const openerIdx = res.script.indexOf('if (window.opener && !window.opener.closed) return window.opener;');
  const frameIdx = res.script.indexOf('if (ui.frame && ui.frame.contentWindow) return ui.frame.contentWindow;');
  assert.ok(openerIdx > -1 && frameIdx > -1);
  assert.ok(openerIdx < frameIdx, 'window.opener must be checked before ui.frame.contentWindow');
  assert.match(res.script, /function allTargets\(\)/);
  assert.match(res.script, /var connOk = !!\(dashOrigin\(\) && allTargets\(\)\.length > 0\);/);
  assert.match(res.script, /\/\/ @grant\s+GM_xmlhttpRequest/);
  assert.match(res.script, /\/\/ @grant\s+unsafeWindow/);
  assert.match(res.script, /\/\/ @run-at\s+document-start/);
  assert.match(res.script, /unpickableOddsOnly = isOddsOnlyMode && \(k === 'dragon' \|\| k === 'tiger' \|\| k === 'tie'\)/);
});

test('userscript ignores video stream telemetry keys and CDN URLs while still detecting real odds & timers', () => {
  const mod: {exports: Record<string, any>} = {exports: {}};
  const fn = new Function('module', 'exports', BASE_SCRIPT);
  fn(mod, mod.exports);
  const core = mod.exports;

  // Video stream metadata (bitrate/framerate/aspectRatio) must NOT trigger Odds only
  const videoMeta = core.extractExposureFromPayload({
    bitrate: 1500,
    framerate: 25,
    aspectRatio: '16:9',
    playbackRate: 1.0,
    multimedia: true,
    resolution: '1280x720',
  });
  assert.equal(videoMeta.hasOddsKey, false);
  assert.equal(videoMeta.hasOddsOnly, false);
  assert.equal(videoMeta.hasTotals, false);

  // Real odds, nation field, exchange C1/C2 compact cards, & casino timer (atime) must extract accurately
  const realOdds = core.extractExposureFromPayload({
    mid: 'dt20_9911',
    atime: 14,
    C1: '1SS',
    C2: 'KHH',
    t1: [
      {nation: 'Dragon', b1: '2.00'},
      {nation: 'Tiger', b1: '2.00'},
      {nation: 'Tie', b1: '50'},
    ],
  });
  assert.equal(realOdds.hasTotals, false);
  assert.equal(realOdds.hasOddsOnly, true);
  assert.equal(realOdds.timer, 14);
  assert.equal(realOdds.roundId, 'dt20_9911');
  assert.equal(realOdds.detectedOdds.Dragon, 2);
  assert.equal(realOdds.detectedOdds.Tiger, 2);
  assert.equal(realOdds.detectedOdds.Tie, 50);
  assert.deepEqual(realOdds.dragonCard, {rank: 1, suit: '♠'});
  assert.deepEqual(realOdds.tigerCard, {rank: 13, suit: '♥'});

  // Image filename compact codes (10DD.png / back.png)
  assert.deepEqual(
    core.parseCard({textContent: '', attributes: {}, src: 'https://cdn.example.com/cards/10DD.png'}),
    {rank: 10, suit: '♦'}
  );
  assert.equal(
    core.parseCard({textContent: '', attributes: {}, src: 'https://cdn.example.com/cards/back.png'}),
    null
  );

  // Video CDN URLs are filtered out of Network Probe; game API URLs are kept
  assert.equal(
    core.isIgnoredProbeUrl('wss://bintu-h5live-secure.nanocosmos.de/h5live/authstream/stream.mp4'),
    true
  );
  assert.equal(
    core.isIgnoredProbeUrl('https://bintu-h5live-cdn.nanocosmos.de/info'),
    true
  );
  assert.equal(
    core.isIgnoredProbeUrl('https://up365.pro/api/casino/dt20'),
    false
  );
});


