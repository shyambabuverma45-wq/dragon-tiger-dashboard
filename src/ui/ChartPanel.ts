import type {SimulationSnapshot} from '../types.ts';
import {
  renderExposureChart,
  renderFastForwardChart,
} from '../utils/chartRenderer.ts';
import {
  runFastForwardSimulation,
  type FastForwardSummary,
} from '../utils/fastForwardSim.ts';
import {escapeHtml, fmtMoney} from './formatters.ts';

export interface ChartPanelController {
  update: (snap: SimulationSnapshot) => void;
  redraw: () => void;
  triggerFastForward: () => void;
}

function formatHistoryPnL(val: number): {text: string; cls: string} {
  return {
    text: fmtMoney(val, true),
    cls: val > 0 ? 'text-green' : val < 0 ? 'text-red' : 'text-muted',
  };
}

export function createChartPanel(container: HTMLElement): ChartPanelController {
  container.innerHTML = `
    <div class="panel-head">
      <h2>Exposure &amp; 1,000-Round Simulator</h2>
      <div class="control-cluster">
        <button type="button" class="btn btn-outline" data-cp="viewHistory" aria-pressed="true">Round History</button>
        <button type="button" class="btn btn-accent" data-cp="ffBtn">Fast-forward 1000 rounds</button>
      </div>
    </div>
    <div class="control-cluster hidden" data-cp="ffControls">
      <button type="button" class="btn btn-outline" data-cp="metricPnl" aria-pressed="true">Cumulative P&amp;L</button>
      <button type="button" class="btn btn-outline" data-cp="metricExp" aria-pressed="false">Exposure Gap</button>
      <span class="panel-sub">The bot reduces swings; it does not remove the house edge.</span>
    </div>
    <div class="state-box hidden" data-cp="stateBox"></div>
    <div class="chart-box" data-cp="chartBox">
      <canvas data-cp="canvas"></canvas>
    </div>
    <div class="table-wrap hidden" data-cp="historyTableWrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Round</th>
            <th>Winner</th>
            <th>Exposure</th>
            <th>Bot Bet</th>
            <th>Table P&amp;L</th>
            <th>Bot P&amp;L</th>
            <th>Players P&amp;L</th>
          </tr>
        </thead>
        <tbody data-cp="historyBody"></tbody>
      </table>
    </div>
    <div class="ff-stats-grid hidden" data-cp="ffStats"></div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-cp="${k}"]`) as T;

  const viewHistoryBtn = q<HTMLButtonElement>('viewHistory');
  const ffBtn = q<HTMLButtonElement>('ffBtn');
  const ffControls = q('ffControls');
  const metricPnlBtn = q<HTMLButtonElement>('metricPnl');
  const metricExpBtn = q<HTMLButtonElement>('metricExp');
  const stateBox = q('stateBox');
  const chartBox = q('chartBox');
  const canvas = q<HTMLCanvasElement>('canvas');
  const historyTableWrap = q('historyTableWrap');
  const historyBody = q('historyBody');
  const ffStats = q('ffStats');

  let viewMode: 'history' | 'fastforward' = 'history';
  let ffMetric: 'pnl' | 'exposure' = 'pnl';
  let ffSummary: FastForwardSummary | null = null;
  let lastSnap: SimulationSnapshot | null = null;
  let isLoading = false;

  const draw = () => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    if (viewMode === 'fastforward' && ffSummary) {
      renderFastForwardChart(canvas, ffSummary.points, ffMetric, rect.width, rect.height);
    } else if (lastSnap) {
      renderExposureChart(
        canvas,
        lastSnap.exposureHistory,
        {
          roundId: lastSnap.roundId,
          peakExposure: lastSnap.peakExposureThisRound,
          currentExposure: lastSnap.currentExposure,
        },
        lastSnap.settings.safety.threshold,
        rect.width,
        rect.height
      );
    }
  };

  const renderHistoryRows = (snap: SimulationSnapshot) => {
    const showTable = viewMode === 'history' && snap.exposureHistory.length > 0;
    historyTableWrap.classList.toggle('hidden', !showTable);
    if (!showTable) return;
    const recent = snap.exposureHistory.slice(-8).reverse();
    historyBody.innerHTML = recent
      .map((rec) => {
        const tagCls = `tag-${rec.winner.toLowerCase()}`;
        const tPnl = formatHistoryPnL(rec.tablePnL);
        const bPnl = formatHistoryPnL(rec.houseAccountPnL);
        const pPnl = formatHistoryPnL(rec.playersOnlyPnL);
        return `
          <tr>
            <td class="mono">#${escapeHtml(rec.roundId)}</td>
            <td><span class="side-tag ${tagCls}">${escapeHtml(rec.winner)}</span></td>
            <td class="mono">${fmtMoney(rec.peakExposure)} &rarr; ${fmtMoney(rec.finalExposure)}</td>
            <td class="mono ${rec.botBetTotal > 0 ? 'text-cyan' : 'text-muted'}">${fmtMoney(rec.botBetTotal)}</td>
            <td class="mono strong ${tPnl.cls}">${tPnl.text}</td>
            <td class="mono ${bPnl.cls}">${bPnl.text}</td>
            <td class="mono ${pPnl.cls}">${pPnl.text}</td>
          </tr>
        `;
      })
      .join('');
  };

  const renderState = () => {
    const isFF = viewMode === 'fastforward';
    viewHistoryBtn.setAttribute('aria-pressed', String(!isFF));
    ffControls.classList.toggle('hidden', !isFF || !ffSummary);
    ffStats.classList.toggle('hidden', !isFF || !ffSummary);
    metricPnlBtn.setAttribute('aria-pressed', String(ffMetric === 'pnl'));
    metricExpBtn.setAttribute('aria-pressed', String(ffMetric === 'exposure'));

    if (isLoading) {
      stateBox.className = 'state-box';
      stateBox.textContent = 'Running 1,000 independent RNG rounds…';
      chartBox.classList.add('hidden');
      historyTableWrap.classList.add('hidden');
      return;
    }

    if (isFF && !ffSummary) {
      stateBox.className = 'state-box';
      stateBox.textContent =
        'Click "Fast-forward 1000 rounds" to compare house exposure and P&L swings with vs without the bot.';
      chartBox.classList.add('hidden');
      historyTableWrap.classList.add('hidden');
      return;
    }

    if (!isFF && lastSnap && lastSnap.exposureHistory.length === 0 && lastSnap.totalTableStake === 0) {
      stateBox.className = 'state-box';
      stateBox.textContent = 'No settled rounds or active stakes yet. Chart updates live as bets arrive.';
      chartBox.classList.add('hidden');
      historyTableWrap.classList.add('hidden');
      return;
    }

    stateBox.classList.add('hidden');
    chartBox.classList.remove('hidden');

    if (isFF && ffSummary) {
      ffStats.innerHTML = `
        <div class="ff-stat">
          <span class="kpi-label">P&amp;L w/o vs w/ Bot</span>
          <strong class="mono">${fmtMoney(ffSummary.finalPnLWithoutBot, true)} / ${fmtMoney(ffSummary.finalPnLWithBot, true)}</strong>
          <span class="panel-sub mono">Realized edge: ${ffSummary.realizedEdgeWithoutBotPct}%</span>
        </div>
        <div class="ff-stat">
          <span class="kpi-label">Max Drawdown w/o vs w/</span>
          <strong class="mono">${fmtMoney(ffSummary.maxDrawdownWithoutBot)} vs <span class="text-cyan">${fmtMoney(ffSummary.maxDrawdownWithBot)}</span></strong>
          <span class="panel-sub">Swing protection</span>
        </div>
        <div class="ff-stat">
          <span class="kpi-label">Avg Exposure Gap</span>
          <strong class="mono">${fmtMoney(ffSummary.avgGapWithoutBot)} &rarr; <span class="text-green">${fmtMoney(ffSummary.avgGapWithBot)}</span></strong>
          <span class="panel-sub mono">${ffSummary.botBetsPlaced} bot bets placed</span>
        </div>
      `;
    }
    if (lastSnap) renderHistoryRows(lastSnap);
    draw();
  };

  const runFastForward = () => {
    if (!lastSnap || lastSnap.mode === 'LIVE') {
      stateBox.className = 'state-box state-error';
      stateBox.textContent =
        'Fast-forward 1,000 rounds is available in Simulation mode only.';
      chartBox.classList.add('hidden');
      ffStats.classList.add('hidden');
      return;
    }
    viewMode = 'fastforward';
    isLoading = true;
    renderState();
    const settingsSnap = lastSnap.settings;
    const startBal = lastSnap.startingBotBalance;
    window.setTimeout(() => {
      try {
        ffSummary = runFastForwardSimulation(settingsSnap, 1000, startBal);
        isLoading = false;
        renderState();
      } catch (err) {
        isLoading = false;
        stateBox.className = 'state-box state-error';
        stateBox.textContent = `Simulation error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }, 20);
  };

  viewHistoryBtn.addEventListener('click', () => {
    viewMode = 'history';
    renderState();
  });
  ffBtn.addEventListener('click', runFastForward);
  metricPnlBtn.addEventListener('click', () => {
    ffMetric = 'pnl';
    renderState();
  });
  metricExpBtn.addEventListener('click', () => {
    ffMetric = 'exposure';
    renderState();
  });

  return {
    update(snap: SimulationSnapshot) {
      lastSnap = snap;
      ffBtn.disabled = snap.mode === 'LIVE';
      if (snap.mode === 'LIVE' && viewMode === 'fastforward') {
        viewMode = 'history';
      }
      renderState();
    },
    redraw: draw,
    triggerFastForward: runFastForward,
  };
}
