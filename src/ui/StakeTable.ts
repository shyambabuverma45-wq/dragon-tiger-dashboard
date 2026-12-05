import type {SimulationSnapshot} from '../types.ts';
import {escapeHtml, fmtMoney} from './formatters.ts';

export interface StakeTableController {
  update: (snap: SimulationSnapshot) => void;
}

function renderBarSvg(playerVal: number, botVal: number, maxVal: number, color: string): string {
  const safeMax = Math.max(1, maxVal);
  const pPct = Math.min(100, (playerVal / safeMax) * 100);
  const bPct = Math.min(100 - pPct, (botVal / safeMax) * 100);
  return `
    <svg class="bar-svg" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
      <rect x="0" y="0" width="100" height="10" rx="5" fill="#141b29" />
      <rect x="0" y="0" width="${pPct.toFixed(2)}" height="10" rx="4" fill="${color}" />
      <rect x="${pPct.toFixed(2)}" y="0" width="${bPct.toFixed(2)}" height="10" rx="2" fill="#38bdf8" fill-opacity="0.85" />
    </svg>
  `;
}

export function createStakeTable(container: HTMLElement): StakeTableController {
  container.innerHTML = `
    <div class="panel-head">
      <h2>Live Dragon Tiger Table</h2>
      <span class="panel-sub">House P&amp;L = Total Stake &minus; Winner Return</span>
    </div>
    <div class="stake-bars" data-st="bars"></div>
    <div class="gauge-box">
      <div class="gauge-head">
        <span>Exposure Gauge (<span class="mono" data-st="gapLabel">$0</span>)</span>
        <span class="panel-sub mono" data-st="threshLabel">Threshold $0</span>
      </div>
      <div data-st="gaugeSvg"></div>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Side</th>
            <th>Payout</th>
            <th>Player</th>
            <th>Bot</th>
            <th>Total</th>
            <th>House P&amp;L if Wins</th>
          </tr>
        </thead>
        <tbody data-st="tbody"></tbody>
      </table>
    </div>
    <div class="rng-notice" data-st="rngNotice">
      <span class="badge">RNG</span>
      <span>Every round outcome uses <code>crypto.getRandomValues()</code> uniform card comparison, independent of stakes or bot bets.</span>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-st="${k}"]`) as T;

  const barsEl = q('bars');
  const gapLabel = q('gapLabel');
  const threshLabel = q('threshLabel');
  const gaugeSvg = q('gaugeSvg');
  const tbody = q('tbody');
  const rngNotice = q('rngNotice');

  return {
    update(snap: SimulationSnapshot) {
      const isLive = snap.mode === 'LIVE';
      rngNotice.classList.toggle('hidden', isLive);

      if (snap.totalTableStake <= 0) {
        barsEl.innerHTML =
          '<div class="state-box">No stakes placed on this round yet. Add quick bets or wait for simulated players.</div>';
      } else {
        const maxStake = Math.max(
          100,
          snap.totalStakes.Dragon,
          snap.totalStakes.Tiger,
          snap.totalStakes.Tie
        );
        barsEl.innerHTML = snap.rows
          .map((row) => {
            const color =
              row.side === 'Dragon'
                ? '#ef4444'
                : row.side === 'Tiger'
                  ? '#818cf8'
                  : '#10b981';
            return `
              <div class="stake-bar-row">
                <div class="stake-bar-meta">
                  <span class="strong">${escapeHtml(row.side)} (${row.payout}x)</span>
                  <span class="mono">${fmtMoney(row.totalStake)} <span class="text-muted">(P ${fmtMoney(row.playerStake)} + Bot ${fmtMoney(row.botStake)})</span></span>
                </div>
                ${renderBarSvg(row.playerStake, row.botStake, maxStake, color)}
              </div>
            `;
          })
          .join('');
      }

      const thr = snap.settings.safety.threshold;
      const gaugeCap = Math.max(300, thr * 2, snap.currentExposure * 1.25);
      const gapPct = Math.min(100, (snap.currentExposure / gaugeCap) * 100);
      const thrPct = Math.min(100, (thr / gaugeCap) * 100);
      const gapColor = snap.currentExposure > thr ? '#f59e0b' : '#10b981';

      gapLabel.textContent = fmtMoney(snap.currentExposure);
      threshLabel.textContent = `Threshold ${fmtMoney(thr)}`;
      gaugeSvg.innerHTML = `
        <svg class="bar-svg" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
          <rect x="0" y="0" width="100" height="10" rx="5" fill="#141b29" />
          <rect x="0" y="0" width="${gapPct.toFixed(2)}" height="10" rx="5" fill="${gapColor}" />
          <rect x="${Math.max(0, thrPct - 0.6).toFixed(2)}" y="0" width="1.2" height="10" fill="#f1f5f9" />
        </svg>
      `;

      tbody.innerHTML = snap.rows
        .map((row) => {
          const isWinner =
            !isLive && snap.phase === 'RESULT' && snap.lastResult?.winner === row.side;
          const pnlClass = row.housePnLIfWins >= 0 ? 'text-green' : 'text-red';
          return `
            <tr class="${isWinner ? 'row-winner' : ''}">
              <td><span class="side-tag tag-${row.side.toLowerCase()}">${escapeHtml(row.side)}</span></td>
              <td class="mono">${row.payout}x</td>
              <td class="mono">${fmtMoney(row.playerStake)}</td>
              <td class="mono ${row.botStake > 0 ? 'text-cyan' : 'text-muted'}">${fmtMoney(row.botStake)}</td>
              <td class="mono strong">${fmtMoney(row.totalStake)}</td>
              <td class="mono strong ${pnlClass}">${fmtMoney(row.housePnLIfWins, true)}</td>
            </tr>
          `;
        })
        .join('');
    },
  };
}
