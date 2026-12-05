import type {SimulationSnapshot} from '../types.ts';
import {fmtMoney, getLiveBetSideComparison} from './formatters.ts';

export interface KpiGridController {
  update: (snap: SimulationSnapshot) => void;
}

export function createKpiGrid(container: HTMLElement): KpiGridController {
  container.innerHTML = `
    <article class="kpi-card">
      <span class="kpi-label">Bot Bankroll</span>
      <strong class="kpi-value mono text-cyan" data-k="balVal">$10,000</strong>
      <span class="kpi-sub mono" data-k="balSub">Min $500 · Round $0 / $1,200</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Exposure Gap &amp; Planned Bet</span>
      <strong class="kpi-value mono" data-k="expVal">$0</strong>
      <span class="kpi-sub" data-k="expSub">Next planned: Skip</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Combined House P&amp;L (Main + Side)</span>
      <strong class="kpi-value mono" data-k="pnlVal">$0</strong>
      <span class="kpi-sub mono" data-k="pnlSub">Main $0 · Side $0 · Table $0 · Bot $0</span>
    </article>
    <article class="kpi-card">
      <span class="kpi-label">Daily Loss Used vs Limit</span>
      <strong class="kpi-value mono" data-k="lossVal">$0 / $2,500</strong>
      <progress class="loss-progress" max="100" value="0" aria-label="Daily loss limit usage" data-k="lossProg"></progress>
      <span class="kpi-sub mono" data-k="lossSub">Combined loss used (Main + Side) · Headroom: $2,500</span>
    </article>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-k="${k}"]`) as T;

  const balVal = q('balVal');
  const balSub = q('balSub');
  const expVal = q('expVal');
  const expSub = q('expSub');
  const pnlVal = q('pnlVal');
  const pnlSub = q('pnlSub');
  const lossVal = q('lossVal');
  const lossProg = q<HTMLProgressElement>('lossProg');
  const lossSub = q('lossSub');

  return {
    update(snap: SimulationSnapshot) {
      balVal.textContent = fmtMoney(snap.botBalance);
      balVal.className = `kpi-value mono ${
        snap.lowBalanceHalted ? 'text-red' : 'text-cyan'
      }`;
      balSub.textContent = `Min ${fmtMoney(snap.settings.safety.minBalance)} · Round ${fmtMoney(snap.botBetThisRound)} / ${fmtMoney(snap.settings.safety.maxBetPerRound)} (${snap.botBetsCountThisRound}/${snap.settings.safety.maxBetsPerRound})`;

      const overThr = snap.currentExposure > snap.settings.safety.threshold;
      expVal.textContent = fmtMoney(snap.currentExposure);
      expVal.className = `kpi-value mono ${overThr ? 'text-amber' : 'text-green'}`;
      if (snap.mode === 'LIVE') {
        const cmp = getLiveBetSideComparison(snap.totalStakes);
        const sideMeta = !cmp.hasMainBets
          ? 'No bets yet'
          : cmp.isEqual
            ? `Equal ${fmtMoney(cmp.dragonAmount)}`
            : `High: ${cmp.highestSide} ${fmtMoney(cmp.highestAmount)} · Low: ${cmp.lowestSide} ${fmtMoney(cmp.lowestAmount)}`;
        expSub.textContent = snap.plannedBet
          ? `${sideMeta} · Next: ${snap.plannedBet.side} ${fmtMoney(snap.plannedBet.amount)}`
          : sideMeta;
      } else {
        expSub.textContent = snap.plannedBet
          ? `Next: ${snap.plannedBet.side} ${fmtMoney(snap.plannedBet.amount)} (${snap.plannedBet.reason})`
          : 'Next: Skip (balanced or capped)';
      }

      pnlVal.textContent = fmtMoney(snap.dailyCombinedHousePnL, true);
      pnlVal.className = `kpi-value mono ${
        snap.dailyCombinedHousePnL >= 0 ? 'text-green' : 'text-red'
      }`;
      pnlSub.textContent = `Main ${fmtMoney(snap.dailyPlayersOnlyPnL, true)} · Side ${fmtMoney(snap.sideBets.dailyHousePnL, true)} · Table ${fmtMoney(snap.dailyTablePnL, true)} · Bot ${fmtMoney(snap.dailyHouseAccountPnL, true)}`;

      const maxLoss = Math.max(1, snap.settings.safety.maxDailyLoss);
      const lossRatio = Math.min(100, Math.round((snap.dailyLossUsed / maxLoss) * 100));
      const remaining = Math.max(0, maxLoss - snap.dailyLossUsed);
      lossVal.textContent = `${fmtMoney(snap.dailyLossUsed)} / ${fmtMoney(maxLoss)}`;
      lossVal.className = `kpi-value mono ${
        snap.dailyLossLimitHit
          ? 'text-red'
          : lossRatio >= 75
            ? 'text-amber'
            : 'text-primary'
      }`;
      lossProg.value = lossRatio;
      lossProg.className = `loss-progress ${
        snap.dailyLossLimitHit ? 'is-danger' : lossRatio >= 75 ? 'is-warn' : ''
      }`;
      lossSub.textContent = `Combined loss used (Main + Side) · Headroom: ${fmtMoney(remaining)} (${lossRatio}%)`;
    },
  };
}
