import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {JSDOM} from 'jsdom';

interface Found {
  group: string;
  key: string;
  sel: string;
  preview: string;
}
interface Detected {
  sel: Record<string, string>;
  bet: Record<string, string>;
  sideSel: Record<string, string>;
  chips: string;
  found: Found[];
  sideFound: Found[];
  sideMissing: string[];
  sideExtendedFound?: Found[];
  sideExtendedMissing?: string[];
  missing: string[];
  oddsOnlyDetected?: boolean;
  detectedOdds?: {Dragon: number | null; Tiger: number | null; Tie: number | null};
}
interface LoginForm {
  user: HTMLInputElement | null;
  pass: HTMLInputElement;
  btn: HTMLElement | null;
}
interface SideBetsReadResult {
  totals: {
    dragon: Record<string, unknown>;
    tiger: Record<string, unknown>;
    pair: number | null;
    suitedTie: number | null;
  };
  availability: Record<string, {available: boolean; status: string}>;
  availableCount: number;
}
interface Core {
  autoDetect: (doc: Document) => Detected;
  detectPageOddsOnly: (
    doc: Document,
    selMap?: Record<string, string>
  ) => {oddsOnly: boolean; detectedOdds: {Dragon: number | null; Tiger: number | null; Tie: number | null}};
  parseNetworkJson: (raw: unknown) => unknown;
  extractExposureFromPayload: (payload: unknown) => {
    dragonTotal: number | null;
    tigerTotal: number | null;
    tieTotal: number | null;
    timer: number | null;
    roundId: string | null;
    balance: number | null;
    dragonCard: {rank: number; suit?: string} | null;
    tigerCard: {rank: number; suit?: string} | null;
    detectedOdds: {Dragon: number | null; Tiger: number | null; Tie: number | null};
    hasTotals: boolean;
    hasOddsOnly: boolean;
  };
  parseSharedExposure: (
    raw: unknown,
    nowMs?: number
  ) => {
    ts: number;
    dragonTotal: number;
    tigerTotal: number;
    tieTotal: number;
    roundId: string | null;
    timer: number | null;
    sourceOrigin: string;
    hasTotals: boolean;
  } | null;
  findLoginForm: (doc: Document) => LoginForm | null;
  parseBalanceText: (text: string | null | undefined) => number | null;
  readSideBets: (opts: {selectors: Record<string, string>}, doc: Document, win: Window | null) => SideBetsReadResult;
}

const mod: {exports: Record<string, unknown>} = {exports: {}};
new Function(
  'module',
  'exports',
  readFileSync(new URL('../../public/hbb-mobile.user.js', import.meta.url), 'utf8')
)(mod, mod.exports);
const core = mod.exports as unknown as Core;

function page(html: string): Document {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window
    .document;
}

const TABLE_A = `
  <header><span class="wallet-balance">₹ 9,850.50</span><span class="round-no">Round 20481</span></header>
  <div class="countdown">00:14</div>
  <div class="bet-areas">
    <div class="bet-area dragon-area"><div class="name">Dragon</div><div class="odds">1:1</div><div class="total-bet">12,400</div></div>
    <div class="bet-area tie-area"><div class="name">Tie</div><div class="odds">1:8</div><div class="total-bet">900</div></div>
    <div class="bet-area tiger-area"><div class="name">Tiger</div><div class="odds">1:1</div><div class="total-bet">8,150</div></div>
  </div>
  <div class="chips"><button class="chip">10</button><button class="chip">50</button><button class="chip">100</button><button class="chip">500</button></div>
  <button class="confirm-btn">Confirm</button>
  <div class="cards"><div class="dragon-card">K♠</div><div class="tiger-card">7♥</div></div>
`;

test('autoDetect finds timer, balance, totals, bet buttons, chips, confirm and cards', () => {
  const doc = page(TABLE_A);
  const r = core.autoDetect(doc);
  const text = (sel: string) => doc.querySelector(sel)?.textContent?.trim();

  assert.equal(text(r.sel.timer), '00:14');
  assert.equal(text(r.sel.balance), '₹ 9,850.50');
  assert.equal(text(r.sel.dragon), '12,400'); // total, not the 1:1 odds
  assert.equal(text(r.sel.tiger), '8,150');
  assert.equal(text(r.sel.tie), '900');
  assert.equal(text(r.sel.roundId), 'Round 20481');
  assert.equal(text(r.sel.dragonCard), 'K♠');
  assert.equal(text(r.sel.tigerCard), '7♥');
  assert.deepEqual(r.missing, []);

  assert.ok(doc.querySelector(r.bet.dragonBtn)?.classList.contains('bet-area'));
  assert.ok(doc.querySelector(r.bet.tigerBtn)?.classList.contains('bet-area'));
  assert.equal(text(r.bet.confirmBtn), 'Confirm');

  const chips = JSON.parse(r.chips) as Record<string, string>;
  assert.deepEqual(Object.keys(chips).sort((a, b) => Number(a) - Number(b)), ['10', '50', '100', '500']);
  assert.equal(doc.querySelector(chips['100'])?.textContent, '100');
});

test('autoDetect: amount input wins over chips and odds are never used as totals', () => {
  const doc = page(`
    <div class="timer">25</div><div id="bal">Balance</div><span class="v">1000</span>
    <table><tr><td>Dragon</td><td>2.00</td><td class="amount">300</td></tr></table>
    <table><tr><td>Tiger</td><td>2.00</td><td class="amount">700</td></tr></table>
    <input type="number" placeholder="Enter amount" />
  `);
  const r = core.autoDetect(doc);
  assert.equal(doc.querySelector(r.sel.dragon)?.textContent, '300');
  assert.equal(doc.querySelector(r.sel.tiger)?.textContent, '700');
  assert.equal(doc.querySelector(r.sel.timer)?.textContent, '25');
  assert.ok(r.bet.amountInput);
  assert.equal(r.chips, '');
});

test('autoDetect reports missing required fields on an unrelated page', () => {
  const r = core.autoDetect(page('<h1>Welcome</h1><p>Please log in to continue</p>'));
  assert.deepEqual(r.missing.sort(), ['balance', 'dragon', 'tiger', 'timer']);
  assert.equal(r.found.length, 0);
  assert.equal(r.sideFound.length, 0);
  assert.equal(r.sideMissing.length, 35);
});

test('autoDetect never invents a player-count number as a total', () => {
  const doc = page(`
    <div class="side"><b>Dragon</b><span class="players">24 players</span></div>
    <div class="side"><b>Tiger</b><span class="players">31 players</span></div>
    <div class="countdown">00:09</div>
  `);
  const r = core.autoDetect(doc);
  assert.equal(r.sel.dragon, undefined);
  assert.equal(r.sel.tiger, undefined);
  assert.ok(r.missing.includes('dragon'));
});

test('autoDetect detects and verifies all 35 side-bet markets while skipping locked/hidden/invalid ones', () => {
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const dragonRankCells = ranks
    .map((rk, i) => `<div class="sb-cell"><span>${rk}</span><span class="amt">${(i + 1) * 10}</span></div>`)
    .join('');
  const tigerRankCells = ranks
    .map((rk, i) => `<div class="sb-cell"><span>${rk}</span><span class="amt">${(i + 1) * 15}</span></div>`)
    .join('');

  const doc = page(`
    ${TABLE_A}
    <div class="side-bets-board">
      <div class="sb-pair"><span>Pair</span><span class="amt">450</span></div>
      <div class="dragonSide">
        <div class="sb-cell"><span>Even</span><span class="amt">1,200</span></div>
        <div class="sb-cell"><span>Odd</span><span class="amt">800</span></div>
        <div class="sb-cell"><span>Red</span><span class="amt">600</span></div>
        <div class="sb-cell"><span>Black</span><span class="amt">550</span></div>
        ${dragonRankCells}
      </div>
      <div class="tigerSide">
        <div class="sb-cell"><span>Even</span><span class="amt">920</span></div>
        <div class="sb-cell"><span>Odd</span><span class="amt">740</span></div>
        <div class="sb-cell"><span>Red</span><span class="amt">410</span></div>
        <div class="sb-cell"><span>Black</span><span class="amt">390</span></div>
        ${tigerRankCells}
      </div>
    </div>
  `);

  const r = core.autoDetect(doc);
  assert.equal(r.sideFound.length, 35);
  assert.equal(r.sideMissing.length, 0);
  assert.equal(doc.querySelector(r.sideSel['dragon.even'])?.textContent, '1,200');
  assert.equal(doc.querySelector(r.sideSel['tiger.black'])?.textContent, '390');
  assert.equal(doc.querySelector(r.sideSel.pair)?.textContent, '450');
  assert.equal(doc.querySelector(r.sideSel['dragon.rank.A'])?.textContent, '10');
  assert.equal(doc.querySelector(r.sideSel['tiger.rank.K'])?.textContent, '195');

  // Locked or hidden side-bet elements must NOT verify as active
  const docPartial = page(`
    ${TABLE_A}
    <div class="sb-row"><span>Dragon Even</span><span class="amt">500</span></div>
    <div class="sb-row"><span>Dragon Odd</span><span class="amt locked">300</span></div>
    <div class="sb-row"><span>Pair</span><span class="amt" style="display:none">200</span></div>
  `);
  const partial = core.autoDetect(docPartial);
  assert.ok(partial.sideSel['dragon.even']);
  assert.equal(partial.sideSel['dragon.odd'], undefined);
  assert.equal(partial.sideSel.pair, undefined);
  assert.ok(partial.sideMissing.includes('dragon.odd'));
  assert.ok(partial.sideMissing.includes('pair'));
});

test('findLoginForm locates id field, password field and submit button', () => {
  const doc = page(`
    <form><input type="text" name="user" /><input type="password" name="pw" />
    <button type="submit">Login</button></form>
  `);
  const f = core.findLoginForm(doc);
  assert.ok(f);
  assert.equal(f?.user?.getAttribute('name'), 'user');
  assert.equal(f?.pass.getAttribute('name'), 'pw');
  assert.equal(f?.btn?.textContent, 'Login');
  assert.equal(core.findLoginForm(page('<div>no form</div>')), null);
});

import {buildPersonalizedScript} from '../ui/userscriptPreset.ts';

const BASE = readFileSync(new URL('../../public/hbb-mobile.user.js', import.meta.url), 'utf8');

test('personalized script sets @match, preset dashboard, autoSetup and keeps it valid JS', () => {
  const r = buildPersonalizedScript(BASE, 'https://my-site.com/game?x=1', 'https://dash.example.com');
  assert.ok(r.ok);
  assert.equal(r.siteOrigin, 'https://my-site.com');
  assert.match(r.script, /\/\/ @match\s+https:\/\/my-site\.com\/\*/);
  assert.match(r.script, /var PRESET = \{"dashboardUrl":"https:\/\/dash\.example\.com\/","autoSetup":true\};/);
  assert.doesNotThrow(() => new Function('module', 'exports', r.script));
  assert.ok(!/password|passwd/i.test(r.script.split('PRESET')[1].split('\n')[0]));
});

test('personalized script rejects empty, wildcard and plain-http (non-local) sites', () => {
  assert.equal(buildPersonalizedScript(BASE, '', '').ok, false);
  assert.equal(buildPersonalizedScript(BASE, '*', '').ok, false);
  assert.equal(buildPersonalizedScript(BASE, 'http://my-site.com', '').ok, false);
  assert.equal(buildPersonalizedScript(BASE, 'http://localhost:8080', '').ok, true);
});

test('autoDetect reads Dragon/Tiger Big, Small, Odd, Even, Red, Black, and Suited Tie and ignores odds or player counts', () => {
  const doc = page(`
    ${TABLE_A}
    <div class="side-bets-board">
      <div class="sb-cell"><span>Suited Tie</span><span class="odds">50:1</span><span class="amt">₹ 250</span></div>
      <div class="dragonSide">
        <div class="sb-cell"><span>Big</span><span class="odds">1.95</span><span class="amt">₹ 1,400</span></div>
        <div class="sb-cell"><span>Small</span><span class="players">18 players</span><span class="amt">₹ 950</span></div>
        <div class="sb-cell"><span>Odd</span><span class="odds">2.00</span></div>
        <div class="sb-cell"><span>Even</span><span class="players">24 players</span></div>
      </div>
      <div class="tigerSide">
        <div class="sb-cell"><span>Big</span><span class="amt">₹ 1,100</span></div>
        <div class="sb-cell"><span>Small</span><span class="amt">₹ 640</span></div>
        <div class="sb-cell"><span>Red</span><span class="odds">1:1</span><span class="amt">₹ 780</span></div>
        <div class="sb-cell"><span>Black</span><span class="odds">2x</span></div>
      </div>
    </div>
  `);

  const r = core.autoDetect(doc);
  assert.equal(doc.querySelector(r.sideSel['dragon.big'])?.textContent, '₹ 1,400');
  assert.equal(doc.querySelector(r.sideSel['dragon.small'])?.textContent, '₹ 950');
  assert.equal(doc.querySelector(r.sideSel['tiger.big'])?.textContent, '₹ 1,100');
  assert.equal(doc.querySelector(r.sideSel['tiger.small'])?.textContent, '₹ 640');
  assert.equal(doc.querySelector(r.sideSel['tiger.red'])?.textContent, '₹ 780');
  assert.equal(doc.querySelector(r.sideSel.suitedTie)?.textContent, '₹ 250');

  // Odds (2.00, 2x) and player counts (24 players) must NEVER be selected or returned as 0
  assert.equal(r.sideSel['dragon.odd'], undefined);
  assert.equal(r.sideSel['dragon.even'], undefined);
  assert.equal(r.sideSel['tiger.black'], undefined);
  assert.ok(r.sideMissing.includes('dragon.odd'));
  assert.ok(r.sideMissing.includes('dragon.even'));
  assert.ok(r.sideMissing.includes('tiger.black'));

  const read = core.readSideBets({selectors: r.sideSel}, doc, doc.defaultView);
  assert.equal(read.totals.dragon.big, 1400);
  assert.equal(read.totals.dragon.small, 950);
  assert.equal(read.totals.tiger.big, 1100);
  assert.equal(read.totals.tiger.small, 640);
  assert.equal(read.totals.tiger.red, 780);
  assert.equal(read.totals.suitedTie, 250);
  assert.equal(read.totals.dragon.odd, null);
  assert.equal(read.totals.dragon.even, null);
  assert.equal(read.totals.tiger.black, null);
  assert.equal(read.availability['dragon.odd'].status, 'missing_selector');
});

test('autoDetect & detectPageOddsOnly recognize customer odds-only page without confusing odds for pool totals', () => {
  const oddsOnlyDoc = page(`
    <header><span class="wallet-balance">₹ 2,500</span><span class="round-no">MID-9981</span></header>
    <div class="bet-box"><span class="label">Dragon</span><span class="odds">1.95</span></div>
    <div class="bet-box"><span class="label">Tie</span><span class="odds">1:8</span></div>
    <div class="bet-box"><span class="label">Tiger</span><span class="odds">1.95</span></div>
    <div class="chips"><button class="chip">10</button><button class="chip">100</button></div>
  `);

  const r = core.autoDetect(oddsOnlyDoc);
  assert.equal(r.sel.dragon, undefined);
  assert.equal(r.sel.tiger, undefined);
  assert.ok(r.missing.includes('dragon'));
  assert.ok(r.missing.includes('tiger'));
  assert.equal(r.oddsOnlyDetected, true);
  assert.equal(r.detectedOdds?.Dragon, 1.95);
  assert.equal(r.detectedOdds?.Tiger, 1.95);
  assert.equal(r.detectedOdds?.Tie, 9);

  // Page with real pool totals must NOT flag oddsOnlyDetected
  const fullDoc = page(TABLE_A);
  const fullRes = core.autoDetect(fullDoc);
  assert.equal(fullRes.oddsOnlyDetected, false);
});

test('extractExposureFromPayload extracts real pool exposure while ignoring odds keys as totals', () => {
  const oddsOnlyPayload = {
    mid: 'DT-402',
    timer: 11,
    dragonOdds: 1.95,
    tigerOdds: 1.95,
    tieRate: 9,
  };
  const oddsRes = core.extractExposureFromPayload(oddsOnlyPayload);
  assert.equal(oddsRes.hasTotals, false);
  assert.equal(oddsRes.hasOddsOnly, true);
  assert.equal(oddsRes.dragonTotal, null);
  assert.equal(oddsRes.tigerTotal, null);
  assert.equal(oddsRes.detectedOdds.Dragon, 1.95);
  assert.equal(oddsRes.detectedOdds.Tiger, 1.95);
  assert.equal(oddsRes.roundId, 'DT-402');
  assert.equal(oddsRes.timer, 11);

  const realExposurePayload = {
    data: {
      roundId: 'EXP-77',
      countdown: 8,
      balance: 15000,
      dragonOdds: 1.95,
      tigerOdds: 1.95,
      exposure: {
        dragon: 42500,
        tiger: 19300,
        tie: 1800,
      },
    },
  };
  const realRes = core.extractExposureFromPayload(realExposurePayload);
  assert.equal(realRes.hasTotals, true);
  assert.equal(realRes.hasOddsOnly, false);
  assert.equal(realRes.dragonTotal, 42500);
  assert.equal(realRes.tigerTotal, 19300);
  assert.equal(realRes.tieTotal, 1800);
  assert.equal(realRes.roundId, 'EXP-77');
  assert.equal(realRes.timer, 8);
  assert.equal(realRes.balance, 15000);
});

test('autoDetect & parseBalanceText read UP365 inline Balance:0.99, fractional <1 balances, multi-span & SVG timers', () => {
  assert.equal(core.parseBalanceText('Balance:0.99'), 0.99);
  assert.equal(core.parseBalanceText('Exp:0 Balance:0.99'), 0.99);

  // Case 1: Inline leaf span matching UP365 screenshot header ("Balance:0.99", "Exp:0") + SVG timer
  const docInline = page(`
    <header>
      <div class="user-bar"><span>Balance:0.99</span><span>Exp:0</span><span>OJK97</span></div>
    </header>
    <svg><text class="countdown">12</text></svg>
    <div class="bet-box"><span class="label">Dragon</span><span class="odds">1.95</span></div>
    <div class="bet-box"><span class="label">Tiger</span><span class="odds">1.95</span></div>
  `);
  const rInline = core.autoDetect(docInline);
  assert.ok(rInline.sel.balance);
  assert.equal(core.parseBalanceText(docInline.querySelector(rInline.sel.balance)?.textContent), 0.99);
  assert.ok(rInline.sel.timer);
  assert.equal(docInline.querySelector(rInline.sel.timer)?.textContent?.trim(), '12');
  assert.equal(rInline.oddsOnlyDetected, true);

  // Case 2: Sibling elements with Exp:0 appearing before Balance:0.99 + multi-span timer
  const docSiblings = page(`
    <header>
      <div><span>Exp:</span><span>0</span><span>Balance:</span><span>0.99</span></div>
    </header>
    <div class="timer"><span>1</span><span>4</span></div>
  `);
  const rSib = core.autoDetect(docSiblings);
  assert.ok(rSib.sel.balance);
  assert.equal(core.parseBalanceText(docSiblings.querySelector(rSib.sel.balance)?.textContent), 0.99);
  assert.ok(rSib.sel.timer);
  assert.equal(docSiblings.querySelector(rSib.sel.timer)?.textContent?.replace(/\s+/g, ''), '14');
});

test('parseNetworkJson unwraps Socket.IO frames and separates exchange runner odds from real stakes', () => {
  const oddsFrame = core.parseNetworkJson(
    '42["dt20",{"mid":"DT-901","autotime":9,"runners":[{"nat":"Dragon","b1":"1.95","l1":"1.97"},{"nat":"Tiger","b1":"1.95","l1":"1.97"}]}]'
  );
  assert.ok(oddsFrame);
  const oddsOnly = core.extractExposureFromPayload(oddsFrame);
  assert.equal(oddsOnly.hasTotals, false);
  assert.equal(oddsOnly.hasOddsOnly, true);
  assert.equal(oddsOnly.dragonTotal, null);
  assert.equal(oddsOnly.tigerTotal, null);
  assert.equal(oddsOnly.detectedOdds.Dragon, 1.95);
  assert.equal(oddsOnly.detectedOdds.Tiger, 1.95);
  assert.equal(oddsOnly.timer, 9);
  assert.equal(oddsOnly.roundId, 'DT-901');

  const stakeFrame = core.parseNetworkJson(
    '451-["exposure",{"autotime":7,"c1":"K♠","c2":"4♥","runners":[{"nat":"Dragon","b1":"1.95","totalExposure":41000},{"nat":"Tiger","b1":"1.95","liability":28500}]}]'
  );
  assert.ok(stakeFrame);
  const withStakes = core.extractExposureFromPayload(stakeFrame);
  assert.equal(withStakes.hasTotals, true);
  assert.equal(withStakes.hasOddsOnly, false);
  assert.equal(withStakes.dragonTotal, 41000);
  assert.equal(withStakes.tigerTotal, 28500);
  assert.equal(withStakes.dragonCard?.rank, 13);
  assert.equal(withStakes.tigerCard?.rank, 4);
  assert.equal(core.parseNetworkJson('not-json'), null);
});

test('parseSharedExposure validates Admin Panel cross-tab exposure JSON and rejects stale/negative payloads', () => {
  const now = 1_700_000_050_000;
  const fresh = core.parseSharedExposure(
    JSON.stringify({
      ts: now - 2000,
      dragonTotal: '42,500',
      tigerTotal: 19000,
      tieTotal: 1500,
      roundId: 'ADM-101',
      timer: 11,
      sourceOrigin: 'https://admin.up365.pro',
    }),
    now
  );
  assert.ok(fresh);
  assert.equal(fresh.hasTotals, true);
  assert.equal(fresh.dragonTotal, 42500);
  assert.equal(fresh.tigerTotal, 19000);
  assert.equal(fresh.tieTotal, 1500);
  assert.equal(fresh.roundId, 'ADM-101');
  assert.equal(fresh.timer, 11);
  assert.equal(fresh.sourceOrigin, 'https://admin.up365.pro');

  // Expired (> 15s) -> rejected
  assert.equal(
    core.parseSharedExposure(
      {ts: now - 16_000, dragonTotal: 100, tigerTotal: 200},
      now
    ),
    null
  );
  // Missing tigerTotal or negative -> rejected
  assert.equal(
    core.parseSharedExposure({ts: now, dragonTotal: 100}, now),
    null
  );
  assert.equal(
    core.parseSharedExposure({ts: now, dragonTotal: -5, tigerTotal: 200}, now),
    null
  );
});

test('autoDetect finds exchange +100/1k/5k stake buttons and betslip number input', () => {
  const docChips = page(`
    <div class="countdown">12</div>
    <header><span>Balance:</span><span>5000</span></header>
    <div class="bet-box"><span>Dragon</span><span class="odds">1.95</span></div>
    <div class="bet-box"><span>Tiger</span><span class="odds">1.95</span></div>
    <div class="quick-stakes">
      <button>+100</button><button>+500</button><button>1k</button><button>5k</button>
    </div>
  `);
  const rChips = core.autoDetect(docChips);
  const parsedChips = JSON.parse(rChips.chips) as Record<string, string>;
  assert.equal(parsedChips['100'] !== undefined, true);
  assert.equal(parsedChips['500'] !== undefined, true);
  assert.equal(parsedChips['1000'] !== undefined, true);
  assert.equal(parsedChips['5000'] !== undefined, true);

  const docSlip = page(`
    <div class="countdown">12</div>
    <header><span>Balance:</span><span>5000</span></header>
    <div class="bet-slip"><input type="number" placeholder="0" /></div>
  `);
  const rSlip = core.autoDetect(docSlip);
  assert.ok(rSlip.bet.amountInput);
});

test('LIVE side-bet safety: unverified or empty side-bet markets are never available or placed live', async () => {
  const {
    SIDE_BET_SELECTOR_SPECS,
    EXTENDED_SIDE_BET_SELECTOR_SPECS,
    canPlaceLiveSideBet,
    hasVerifiedLiveSideBetSelectors,
    LIVE_SIDE_BET_UNVERIFIED_WARNING,
  } = await import('../config/sideBetSelectors.ts');
  const {DragonTigerEngine} = await import('./DragonTigerEngine.ts');

  assert.equal(LIVE_SIDE_BET_UNVERIFIED_WARNING, 'Side-bet selectors unverified — live side-bets disabled');
  assert.equal(hasVerifiedLiveSideBetSelectors(), false);
  for (const spec of [...SIDE_BET_SELECTOR_SPECS, ...EXTENDED_SIDE_BET_SELECTOR_SPECS]) {
    assert.equal(spec.selector, '');
    assert.equal(spec.verified, false);
    assert.equal(canPlaceLiveSideBet(spec.key), false);
    // Even if a selector string were populated while still unverified, live placement remains blocked.
    assert.equal(
      canPlaceLiveSideBet(spec.key, [{key: spec.key, selector: '.some-dom-node', verified: false}]),
      false
    );
    // Empty selector even with verified:true is still blocked.
    assert.equal(
      canPlaceLiveSideBet(spec.key, [{key: spec.key, selector: '   ', verified: true}]),
      false
    );
  }

  const engine = new DragonTigerEngine();
  engine.setMode('LIVE');
  assert.equal(engine.canPlaceLiveSideBet('dragon.even'), false);
  assert.equal(engine.canPlaceLiveSideBet('pair'), false);

  const doc = page(`
    <div class="countdown">15</div>
    <header><span>Balance:</span><span>10000</span></header>
  `);
  const r = core.autoDetect(doc);
  const read = core.readSideBets({selectors: r.sideSel}, doc, doc.defaultView);
  for (const key of Object.keys(read.availability)) {
    assert.equal(read.availability[key].available, false);
    assert.equal(read.availability[key].status, 'missing_selector');
  }
});



