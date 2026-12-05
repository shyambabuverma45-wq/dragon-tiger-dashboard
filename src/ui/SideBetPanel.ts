import {RANK_KEYS} from '../config/sideBetSelectors.ts';
import type {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import {SIDE_BET_KEYS, SIDE_BET_LABELS} from '../engine/sideBets.ts';
import type {
  ExtendedSideBetMarketKey,
  MarketAvailabilityEntry,
  RankKey,
  SideBetAvailability,
  SideBetKey,
  SideBetMarketKey,
  SideBetMarketPayouts,
  SimulationSnapshot,
} from '../types.ts';
import {escapeHtml, fmtMoney} from './formatters.ts';

export interface SideBetPanelController {
  update: (snap: SimulationSnapshot) => void;
}

const QUICK_AMOUNTS = [50, 100, 250] as const;

function fmtAmount(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `$${v.toLocaleString('en-US', {maximumFractionDigits: 2})}`;
}

function fmtPayout(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '';
  return `${v}x`;
}

function statusLabel(entry: MarketAvailabilityEntry | undefined): {
  text: string;
  cls: string;
} {
  if (!entry) return {text: 'Unverified', cls: 'sb-status-chip is-missing'};
  switch (entry.status) {
    case 'active':
      return {text: 'Active', cls: 'sb-status-chip is-active'};
    case 'missing_selector':
      return {text: 'No Selector', cls: 'sb-status-chip is-missing'};
    case 'not_found':
      return {text: 'Not Found', cls: 'sb-status-chip is-missing'};
    case 'hidden':
      return {text: 'Hidden', cls: 'sb-status-chip'};
    case 'locked':
      return {text: 'Locked', cls: 'sb-status-chip'};
    case 'invalid_value':
      return {text: 'Invalid', cls: 'sb-status-chip'};
    case 'stale':
      return {text: 'Stale', cls: 'sb-status-chip'};
    default:
      return {text: 'Unavailable', cls: 'sb-status-chip'};
  }
}

function renderMarketRow(
  label: string,
  key: ExtendedSideBetMarketKey,
  value: number | null,
  availability: SideBetAvailability,
  payouts: SideBetMarketPayouts
): string {
  const entry = availability[key];
  const payout = payouts[key] ?? entry?.payout ?? null;
  const st = statusLabel(entry);
  const availCls = entry?.available ? '' : 'is-unavailable';
  const payoutHtml = fmtPayout(payout)
    ? `<span class="sb-payout-chip">${escapeHtml(fmtPayout(payout))}</span>`
    : '';
  return `
    <div class="sb-market-row ${availCls}">
      <span class="sb-market-name">${escapeHtml(label)}</span>
      <span class="sb-market-meta">
        ${payoutHtml}
        <span class="${st.cls}">${escapeHtml(st.text)}</span>
        <strong>${escapeHtml(fmtAmount(value))}</strong>
      </span>
    </div>
  `;
}

function renderRankGrid(
  side: 'dragon' | 'tiger',
  ranks: Record<RankKey, number | null>,
  availability: SideBetAvailability
): string {
  return RANK_KEYS.map((r) => {
    const key = `${side}.rank.${r}` as SideBetMarketKey;
    const entry = availability[key];
    const activeCls = entry?.available ? 'is-active' : '';
    return `
      <div class="sb-rank-pill ${activeCls}" title="${escapeHtml(entry?.diagnostic ?? 'Unverified')}">
        <span class="sb-rank-key">${escapeHtml(r)}</span>
        <span class="sb-rank-val">${escapeHtml(fmtAmount(ranks[r]))}</span>
      </div>
    `;
  }).join('');
}

export function createSideBetPanel(
  container: HTMLElement,
  engine: DragonTigerEngine
): SideBetPanelController {
  container.innerHTML = `
    <div data-sb="simSection">
      <div class="panel-head">
        <h2>Side Bets</h2>
        <span class="panel-sub">Tracked and settled only. The bot does not hedge these.</span>
      </div>
      <div class="control-cluster">
        <select class="text-input" aria-label="Side bet type" data-sb="pick">
          ${SIDE_BET_KEYS.map((k) => `<option value="${k}">${escapeHtml(SIDE_BET_LABELS[k])}</option>`).join('')}
        </select>
        ${QUICK_AMOUNTS.map((a) => `<button type="button" class="btn btn-outline" data-sb-add="${a}">+${a}</button>`).join('')}
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Bet</th><th>Payout</th><th>Stake</th><th>House if hits</th><th>House edge</th></tr></thead>
          <tbody data-sb="tbody"></tbody>
        </table>
      </div>
      <div class="state-box" data-sb="last" role="status"></div>
      <div class="panel-sub mono" data-sb="daily"></div>
    </div>

    <div data-sb="liveSection" class="hidden">
      <div class="panel-head">
        <h2>Side Bet Markets (Read-Only · Virtual Tracking)</h2>
        <div class="control-cluster">
          <span class="badge badge-conn-idle" data-sb="freshBadge">0 / 35 active</span>
        </div>
      </div>

      <div class="sb-summary-grid">
        <div class="sb-stat-box">
          <span class="sb-stat-label">Main Bet Total</span>
          <span class="sb-stat-value" data-sb="mainTotal">$0</span>
          <span class="sb-stat-sub">Dragon + Tiger + Tie</span>
        </div>
        <div class="sb-stat-box">
          <span class="sb-stat-label">Side Bet Total</span>
          <span class="sb-stat-value" data-sb="sideTotal">—</span>
          <span class="sb-stat-sub">All active side markets</span>
        </div>
        <div class="sb-stat-box sb-stat-dragon">
          <span class="sb-stat-label">Dragon Side Bets</span>
          <span class="sb-stat-value" data-sb="dragonSideTotal">—</span>
          <span class="sb-stat-sub" data-sb="dragonRanksSub">Ranks: —</span>
        </div>
        <div class="sb-stat-box sb-stat-tiger">
          <span class="sb-stat-label">Tiger Side Bets</span>
          <span class="sb-stat-value" data-sb="tigerSideTotal">—</span>
          <span class="sb-stat-sub" data-sb="tigerRanksSub">Ranks: —</span>
        </div>
        <div class="sb-stat-box sb-stat-pair">
          <span class="sb-stat-label">Pair Total</span>
          <span class="sb-stat-value" data-sb="pairTotal">—</span>
          <span class="sb-stat-sub" data-sb="pairStatus">Unverified</span>
        </div>
      </div>

      <div class="sb-sides-grid">
        <div class="sb-group-card">
          <div class="sb-group-head">
            <span class="side-tag tag-dragon">Dragon Side Markets</span>
            <span class="panel-sub" data-sb="dragonCount">0 / 6</span>
          </div>
          <div class="sb-market-list" data-sb="dragonMarkets"></div>
        </div>

        <div class="sb-group-card">
          <div class="sb-group-head">
            <span class="side-tag tag-tiger">Tiger Side Markets</span>
            <span class="panel-sub" data-sb="tigerCount">0 / 6</span>
          </div>
          <div class="sb-market-list" data-sb="tigerMarkets"></div>
        </div>
      </div>

      <div class="sb-group-card">
        <div class="sb-group-head">
          <span>Pair &amp; Suited Tie Markets</span>
          <span class="panel-sub">Separate from Dragon/Tiger</span>
        </div>
        <div class="sb-market-list" data-sb="pairMarket"></div>
      </div>

      <div class="sb-ranks-wrap">
        <div class="sb-group-card">
          <div class="sb-group-head">
            <span class="side-tag tag-dragon">Dragon Card Rank Totals (A–K)</span>
            <span class="panel-sub" data-sb="dragonRankTotal">Total: —</span>
          </div>
          <div class="sb-ranks-grid" data-sb="dragonRanks"></div>
        </div>

        <div class="sb-group-card">
          <div class="sb-group-head">
            <span class="side-tag tag-tiger">Tiger Card Rank Totals (A–K)</span>
            <span class="panel-sub" data-sb="tigerRankTotal">Total: —</span>
          </div>
          <div class="sb-ranks-grid" data-sb="tigerRanks"></div>
        </div>
      </div>

      <div class="state-box" data-sb="liveSettlementBox" role="status">No Live side-bet round settled yet.</div>
      <div class="sb-diag-note" data-sb="diagnostics"></div>

      <div class="sb-group-card">
        <div class="sb-group-head">
          <span>Per-Round Side Bet History</span>
          <span class="panel-sub" data-sb="historyCount">0 rounds</span>
        </div>
        <div class="table-wrap sb-history-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>Round</th>
                <th>Main</th>
                <th>Side</th>
                <th>D Side</th>
                <th>T Side</th>
                <th>Pair</th>
                <th>D Ranks</th>
                <th>T Ranks</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody data-sb="historyBody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-sb="${k}"]`) as T;

  const simSection = q('simSection');
  const liveSection = q('liveSection');

  // Simulation 13-side-bet controls
  const pick = q<HTMLSelectElement>('pick');
  const tbody = q('tbody');
  const lastBox = q('last');
  const daily = q('daily');

  container.querySelectorAll<HTMLButtonElement>('[data-sb-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      engine.placeManualSideBet(
        pick.value as SideBetKey,
        Number(btn.getAttribute('data-sb-add'))
      );
    });
  });

  // Live 35-market read-only elements
  const freshBadge = q('freshBadge');
  const mainTotalEl = q('mainTotal');
  const sideTotalEl = q('sideTotal');
  const dragonSideTotalEl = q('dragonSideTotal');
  const tigerSideTotalEl = q('tigerSideTotal');
  const dragonRanksSubEl = q('dragonRanksSub');
  const tigerRanksSubEl = q('tigerRanksSub');
  const pairTotalEl = q('pairTotal');
  const pairStatusEl = q('pairStatus');
  const dragonCountEl = q('dragonCount');
  const tigerCountEl = q('tigerCount');
  const dragonMarketsEl = q('dragonMarkets');
  const tigerMarketsEl = q('tigerMarkets');
  const pairMarketEl = q('pairMarket');
  const dragonRankTotalEl = q('dragonRankTotal');
  const tigerRankTotalEl = q('tigerRankTotal');
  const dragonRanksEl = q('dragonRanks');
  const tigerRanksEl = q('tigerRanks');
  const diagnosticsEl = q('diagnostics');
  const liveSettlementBox = q('liveSettlementBox');
  const historyCountEl = q('historyCount');
  const historyBodyEl = q('historyBody');

  return {
    update(snap: SimulationSnapshot) {
      const sb = snap.sideBets;
      const isSim = sb.available;
      simSection.classList.toggle('hidden', !isSim);
      liveSection.classList.toggle('hidden', isSim);

      if (isSim) {
        tbody.innerHTML = sb.lines
          .map((line) => {
            const pnl = line.housePnLIfWins;
            const edgePct = (line.houseEdge * 100).toFixed(1);
            return `
              <tr class="${line.stake > 0 ? '' : 'text-muted'}">
                <td>${escapeHtml(line.label)}</td>
                <td class="mono">${line.payout}x</td>
                <td class="mono strong">${fmtMoney(line.stake)}</td>
                <td class="mono ${line.stake > 0 ? (pnl >= 0 ? 'text-green' : 'text-red') : ''}">${line.stake > 0 ? fmtMoney(pnl, true) : '-'}</td>
                <td class="mono ${line.houseEdge >= 0 ? '' : 'text-red'}">${edgePct}%${line.houseEdge < 0 ? ' (player edge!)' : ''}</td>
              </tr>`;
          })
          .join('');

        const r = sb.lastResult;
        if (!r || r.lines.length === 0) {
          lastBox.textContent = r
            ? `Round #${r.roundId}: no side bets were placed.`
            : 'No side bet round settled yet.';
        } else {
          const parts = r.lines.map((l) => {
            const tag = l.won ? 'WON' : l.push ? 'PUSH' : 'lost';
            return `${l.label} ${fmtMoney(l.stake)} ${tag}`;
          });
          lastBox.textContent =
            `Round #${r.roundId}: ${parts.join(' · ')}. ` +
            `Stake ${fmtMoney(r.totalStake)}, paid out ${fmtMoney(r.totalReturned)}, house ${fmtMoney(r.housePnL, true)}.`;
        }
        daily.textContent = `Side bets today: turnover ${fmtMoney(sb.dailyTurnover)} · house ${fmtMoney(sb.dailyHousePnL, true)} · rounds with side bets ${sb.roundsSettled}`;
        return;
      }

      const s = snap.sideBetSummary;
      const t = snap.sideBetTotals;
      const av = snap.sideBetAvailability;
      const pay = snap.sideBetPayouts;

      if (s.timestamp === null) {
        freshBadge.textContent = '0 / 35 active · Awaiting feed';
        freshBadge.className = 'badge badge-conn-idle';
      } else if (s.stale) {
        freshBadge.textContent = `${s.availableMarketCount} / ${s.totalMarketCount} active · Stale`;
        freshBadge.className = 'badge badge-conn-stale';
      } else {
        freshBadge.textContent = `${s.availableMarketCount} / ${s.totalMarketCount} active · ${s.freshnessMs ?? 0}ms`;
        freshBadge.className =
          s.availableMarketCount > 0 ? 'badge badge-conn-ok' : 'badge badge-conn-idle';
      }

      mainTotalEl.textContent = fmtAmount(s.mainTotal);
      sideTotalEl.textContent = fmtAmount(s.sideBetTotal);
      dragonSideTotalEl.textContent = fmtAmount(s.dragonSideTotal);
      tigerSideTotalEl.textContent = fmtAmount(s.tigerSideTotal);
      dragonRanksSubEl.textContent = `Ranks: ${fmtAmount(s.dragonRanksTotal)}`;
      tigerRanksSubEl.textContent = `Ranks: ${fmtAmount(s.tigerRanksTotal)}`;
      pairTotalEl.textContent = fmtAmount(s.pairTotal);
      pairStatusEl.textContent = statusLabel(av.pair).text;

      const dBaseActive = (
        ['dragon.big', 'dragon.small', 'dragon.even', 'dragon.odd', 'dragon.red', 'dragon.black'] as const
      ).filter((k) => av[k]?.available).length;
      const tBaseActive = (
        ['tiger.big', 'tiger.small', 'tiger.even', 'tiger.odd', 'tiger.red', 'tiger.black'] as const
      ).filter((k) => av[k]?.available).length;
      dragonCountEl.textContent = `${dBaseActive} / 6`;
      tigerCountEl.textContent = `${tBaseActive} / 6`;

      dragonMarketsEl.innerHTML = [
        renderMarketRow('Dragon Big (8-K)', 'dragon.big', t.dragon.big ?? null, av, pay),
        renderMarketRow('Dragon Small (A-6)', 'dragon.small', t.dragon.small ?? null, av, pay),
        renderMarketRow('Dragon Even', 'dragon.even', t.dragon.even, av, pay),
        renderMarketRow('Dragon Odd', 'dragon.odd', t.dragon.odd, av, pay),
        renderMarketRow('Dragon Red', 'dragon.red', t.dragon.red, av, pay),
        renderMarketRow('Dragon Black', 'dragon.black', t.dragon.black, av, pay),
      ].join('');

      tigerMarketsEl.innerHTML = [
        renderMarketRow('Tiger Big (8-K)', 'tiger.big', t.tiger.big ?? null, av, pay),
        renderMarketRow('Tiger Small (A-6)', 'tiger.small', t.tiger.small ?? null, av, pay),
        renderMarketRow('Tiger Even', 'tiger.even', t.tiger.even, av, pay),
        renderMarketRow('Tiger Odd', 'tiger.odd', t.tiger.odd, av, pay),
        renderMarketRow('Tiger Red', 'tiger.red', t.tiger.red, av, pay),
        renderMarketRow('Tiger Black', 'tiger.black', t.tiger.black, av, pay),
      ].join('');

      pairMarketEl.innerHTML = [
        renderMarketRow('Pair', 'pair', t.pair, av, pay),
        renderMarketRow('Suited Tie', 'suitedTie', t.suitedTie ?? null, av, pay),
      ].join('');

      dragonRankTotalEl.textContent = `Total: ${fmtAmount(s.dragonRanksTotal)}`;
      tigerRankTotalEl.textContent = `Total: ${fmtAmount(s.tigerRanksTotal)}`;
      dragonRanksEl.innerHTML = renderRankGrid('dragon', t.dragon.ranks, av);
      tigerRanksEl.innerHTML = renderRankGrid('tiger', t.tiger.ranks, av);

      const liveRes = sb.lastResult;
      if (!liveRes || liveRes.lines.length === 0) {
        liveSettlementBox.textContent =
          `Live side-bet settlement: No settled round yet · Today turnover ${fmtMoney(sb.dailyTurnover)} · Side P&L ${fmtMoney(sb.dailyHousePnL, true)}`;
      } else {
        const lineParts = liveRes.lines.map((l) => {
          const tag = l.won ? 'WON' : l.push ? 'PUSH' : 'lost';
          return `${l.label} ${fmtMoney(l.stake)} ${tag}`;
        });
        liveSettlementBox.textContent =
          `Live Side Settlement (#${liveRes.roundId}): ${lineParts.join(' · ')} | House ${fmtMoney(liveRes.housePnL, true)} | Today Side P&L ${fmtMoney(sb.dailyHousePnL, true)} (${sb.roundsSettled} rounds)`;
      }

      if (s.availableMarketCount === 0) {
        diagnosticsEl.textContent =
          'No Side Bet selectors are currently verified/active in the DOM (0 / 35 base). Open HBB → Setup → Pick or Side Bet Selectors to map your table.';
      } else if (s.availableMarketCount < s.totalMarketCount) {
        const missingCount = s.totalMarketCount - s.availableMarketCount;
        diagnosticsEl.textContent = `${s.availableMarketCount} of ${s.totalMarketCount} base markets verified active. ${missingCount} unconfigured/unavailable market(s) show "—" (MISSING — never treated as 0; use HBB → Setup → Pick).`;
      } else {
        diagnosticsEl.textContent = 'All 35 base Side Bet markets verified active in DOM.';
      }

      const hist = snap.sideBetHistory;
      historyCountEl.textContent = `${hist.length} rounds`;
      if (hist.length === 0) {
        historyBodyEl.innerHTML =
          '<tr><td colspan="9">No completed Live rounds archived yet.</td></tr>';
      } else {
        historyBodyEl.innerHTML = [...hist]
          .reverse()
          .slice(0, 20)
          .map(
            (r) => `
              <tr>
                <td>${escapeHtml(r.roundId)}</td>
                <td>${escapeHtml(fmtAmount(r.mainTotal))}</td>
                <td>${escapeHtml(fmtAmount(r.sideBetTotal))}</td>
                <td>${escapeHtml(fmtAmount(r.dragonSideTotal))}</td>
                <td>${escapeHtml(fmtAmount(r.tigerSideTotal))}</td>
                <td>${escapeHtml(fmtAmount(r.pairTotal))}</td>
                <td>${escapeHtml(fmtAmount(r.dragonRanksTotal))}</td>
                <td>${escapeHtml(fmtAmount(r.tigerRanksTotal))}</td>
                <td>${escapeHtml(`${r.availableMarketCount}/35`)}</td>
              </tr>
            `
          )
          .join('');
      }
    },
  };
}
