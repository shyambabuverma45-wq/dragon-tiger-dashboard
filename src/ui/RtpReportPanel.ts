import {HighLowTracker} from '../engine/botInsight.ts';
import {parseResponse, type GameRecord} from '../engine/rtpParser.ts';
import {
  EXPECTED_FREQUENCY,
  RtpTracker,
  rtpReportToCsv,
  type RtpReport,
  type RtpReportRow,
} from '../engine/rtpReport.ts';
import type {Side, SimulationSnapshot} from '../types.ts';
import {downloadCsvFile, escapeHtml, fmtMoney} from './formatters.ts';

export interface RtpReportPanelController {
  update: (snap: SimulationSnapshot) => void;
  redraw: () => void;
}

const pct = (f: number | null, signed = false): string => {
  if (f === null || !Number.isFinite(f)) return '—';
  const v = (f * 100).toFixed(2);
  return `${signed && f > 0 ? '+' : ''}${v}%`;
};

const FETCH_TIMEOUT_MS = 15000;

export function createRtpReportPanel(container: HTMLElement): RtpReportPanelController {
  container.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>RTP / House Edge Report</h2>
        <span class="panel-sub" data-rtp="sub">0 rounds tracked</span>
      </div>
      <div class="control-cluster">
        <button type="button" class="btn btn-outline" data-rtp="exportBtn">Export CSV</button>
        <button type="button" class="btn btn-outline" data-rtp="resetBtn">Reset</button>
      </div>
    </div>
    <p class="panel-sub">
      Sirf <strong>player</strong> stakes gine jaate hain (bot / house-account bets nahi).
      Theoretical RTP aapke current payout settings aur 13-rank card model se nikalta hai.
    </p>
    <div class="state-box hidden" data-rtp="warn"></div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Market</th><th>Rounds</th><th>Player Stake</th><th>Returned</th>
            <th>Actual RTP</th><th>Theory RTP</th><th>Diff</th>
          </tr>
        </thead>
        <tbody data-rtp="mainBody"></tbody>
      </table>
    </div>
    <h3 style="margin-top:14px">Result frequency</h3>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Winner</th><th>Count</th><th>Actual</th><th>Expected</th></tr></thead>
        <tbody data-rtp="freqBody"></tbody>
      </table>
    </div>
    <h3 style="margin-top:14px">High vs Low side — kaun jeeta?</h3>
    <p class="panel-sub">
      Har round me players ka zyada paisa (HIGH) aur kam paisa (LOW) kis side tha, aur jeeta kaun.
      Card random hain, isliye lambe samay me dono ~46% ke aas-paas hi aane chahiye.
    </p>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Metric</th><th>Count</th><th>Rate</th></tr></thead>
        <tbody data-rtp="hlBody"></tbody>
      </table>
    </div>
    <div class="hl-strip" data-rtp="hlStrip" aria-label="Recent rounds"></div>
    <h3 style="margin-top:14px">Side bets</h3>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Market</th><th>Rounds</th><th>Player Stake</th><th>Returned</th>
            <th>Actual RTP</th><th>Theory RTP</th><th>Diff</th>
          </tr>
        </thead>
        <tbody data-rtp="sideBody"></tbody>
      </table>
    </div>
    <h3 style="margin-top:14px">Published RTP compare</h3>
    <p class="panel-sub">
      Apni site ka JSON API ya RTP page URL dein (jaise <code>/sample-rtp.json</code>).
      Site ko CORS allow karna hoga. Koi value nahi mili to kuch nahi banaya jaata.
    </p>
    <div class="control-cluster">
      <input type="url" class="text-input" style="flex:1;min-width:200px"
        placeholder="https://your-site.com/api/games" aria-label="Published RTP URL" data-rtp="url" />
      <button type="button" class="btn" data-rtp="fetchBtn">Fetch</button>
    </div>
    <div class="state-box hidden" data-rtp="pubStatus"></div>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Game</th><th>Published RTP</th><th>House Edge</th><th>Measured (this desk)</th></tr></thead>
        <tbody data-rtp="pubBody"></tbody>
      </table>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-rtp="${k}"]`) as T;
  const sub = q('sub');
  const warn = q('warn');
  const mainBody = q('mainBody');
  const freqBody = q('freqBody');
  const sideBody = q('sideBody');
  const pubBody = q('pubBody');
  const hlBody = q('hlBody');
  const hlStrip = q('hlStrip');
  const pubStatus = q('pubStatus');
  const urlInput = q<HTMLInputElement>('url');
  const fetchBtn = q<HTMLButtonElement>('fetchBtn');

  const tracker = new RtpTracker();
  const hlTracker = new HighLowTracker();
  let report: RtpReport = tracker.report();
  let published: GameRecord[] = [];
  let dirty = true;

  try {
    urlInput.value = localStorage.getItem('hbb.rtp.url') ?? '';
  } catch {
    /* storage unavailable */
  }

  const rowHtml = (r: RtpReportRow): string => {
    const diffClass = r.diff !== null && r.diff > 0 ? 'text-red' : '';
    return `<tr>
      <td>${escapeHtml(r.label)}</td>
      <td class="mono">${r.rounds}</td>
      <td class="mono">${fmtMoney(r.stake)}</td>
      <td class="mono">${fmtMoney(r.returned)}</td>
      <td class="mono">${pct(r.actualRtp)}</td>
      <td class="mono">${pct(r.theoreticalRtp)}</td>
      <td class="mono ${diffClass}">${pct(r.diff, true)}</td>
    </tr>`;
  };

  const measuredMainRtp = (): number | null => {
    const m = report.main.filter((x) => x.key !== 'Tie');
    const stake = m.reduce((s, x) => s + x.stake, 0);
    return stake > 0 ? m.reduce((s, x) => s + x.returned, 0) / stake : null;
  };

  const renderPublished = () => {
    if (!published.length) {
      pubBody.innerHTML = `<tr><td colspan="4" class="panel-sub">Abhi koi published data nahi.</td></tr>`;
      return;
    }
    const measuredMain = measuredMainRtp();
    const measuredTie = report.main.find((x) => x.key === 'Tie')?.actualRtp ?? null;
    pubBody.innerHTML = published
      .slice(0, 40)
      .map((g) => {
        const isDT = /dragon\s*[-&]?\s*tiger/i.test(g.name);
        // "Tie bet" rows must be compared with the measured Tie RTP, not the Dragon/Tiger one.
        const measured = /\btie\s+bet\b/i.test(g.name) ? measuredTie : measuredMain;
        let cmp = '—';
        if (isDT && measured !== null) {
          const diff = measured * 100 - g.rtp;
          cmp = `${(measured * 100).toFixed(2)}% (${diff > 0 ? '+' : ''}${diff.toFixed(2)})`;
        }
        return `<tr>
          <td>${escapeHtml(g.name)}</td>
          <td class="mono">${g.rtp.toFixed(2)}%</td>
          <td class="mono">${g.houseEdge.toFixed(2)}%</td>
          <td class="mono">${cmp}</td>
        </tr>`;
      })
      .join('');
  };

  const render = () => {
    dirty = false;
    report = tracker.report();
    sub.textContent =
      `${report.roundsTracked} rounds tracked · Overall RTP ${pct(report.overall.actualRtp)} · ` +
      `House P&L ${fmtMoney(report.overall.housePnL, true)}`;
    warn.classList.toggle('hidden', !report.sampleWarning);
    warn.textContent = report.sampleWarning ?? '';
    mainBody.innerHTML = report.main.map(rowHtml).join('');
    const n = report.roundsTracked;
    freqBody.innerHTML = (['Dragon', 'Tiger', 'Tie'] as Side[])
      .map(
        (s) => `<tr>
          <td>${s}</td>
          <td class="mono">${report.outcomes[s]}</td>
          <td class="mono">${n ? pct(report.outcomes[s] / n) : '—'}</td>
          <td class="mono">${pct(EXPECTED_FREQUENCY[s])}</td>
        </tr>`,
      )
      .join('');
    sideBody.innerHTML = report.side.length
      ? report.side.map(rowHtml).join('')
      : `<tr><td colspan="7" class="panel-sub">Abhi koi side-bet settle nahi hua.</td></tr>`;
    renderHighLow();
    renderPublished();
  };

  function renderHighLow(): void {
    const h = hlTracker.stats();
    const rate = (n: number, d: number) => (d ? pct(n / d) : '—');
    hlBody.innerHTML = [
      ['Rounds tracked', h.rounds, ''],
      ['Rounds jahan High/Low alag tha', h.unequalRounds, ''],
      ['LOW side jeeti', h.lowWins, rate(h.lowWins, h.unequalRounds)],
      ['HIGH side jeeti', h.highWins, rate(h.highWins, h.unequalRounds)],
      ['Tie aaya', h.ties, rate(h.ties, h.rounds)],
      ['Bot ki side jeeti', h.botWins, rate(h.botWins, h.botBets)],
    ]
      .map(([a, b, c]) => `<tr><td>${a}</td><td class="mono">${b}</td><td class="mono">${c || '—'}</td></tr>`)
      .join('');
    hlStrip.innerHTML = h.recent
      .map((r) => {
        const cls =
          r.winner === 'Tie' ? 'is-tie' : r.low && r.winner === r.low ? 'is-low-win' : r.high && r.winner === r.high ? 'is-high-win' : '';
        const label = r.winner === 'Tie' ? 'TIE' : r.low && r.winner === r.low ? 'LOW' : r.high && r.winner === r.high ? 'HIGH' : 'EQ';
        const title = `Round ${r.roundId}: High ${r.high ?? '-'}, Low ${r.low ?? '-'}, gap ${r.gap}, winner ${r.winner}` +
          (r.botSide ? `, bot ${r.botSide} ${r.botAmount}` : '');
        return `<span class="hl-chip ${cls}" title="${escapeHtml(title)}">${label}</span>`;
      })
      .join('');
  }

  const isVisible = () => !container.classList.contains('hidden');

  q<HTMLButtonElement>('exportBtn').addEventListener('click', () => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadCsvFile(`rtp_report_${stamp}.csv`, rtpReportToCsv(tracker.report()));
  });

  q<HTMLButtonElement>('resetBtn').addEventListener('click', () => {
    tracker.reset();
    hlTracker.reset();
    render();
  });

  const setPubStatus = (text: string) => {
    pubStatus.classList.toggle('hidden', !text);
    pubStatus.textContent = text;
  };

  fetchBtn.addEventListener('click', async () => {
    const url = urlInput.value.trim();
    if (!url) {
      setPubStatus('Pehle URL daalein.');
      return;
    }
    try {
      localStorage.setItem('hbb.rtp.url', url);
    } catch {
      /* ignore */
    }
    fetchBtn.disabled = true;
    setPubStatus('Fetching...');
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {signal: ctrl.signal, headers: {Accept: 'application/json, text/html;q=0.9'}});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const found = parseResponse(await res.text(), res.headers.get('content-type') ?? '', url);
      published = found;
      setPubStatus(
        found.length
          ? `${found.length} games mile.`
          : 'Page mila par koi RTP data nahi mila (kuch banaya nahi gaya).',
      );
    } catch (err) {
      const msg =
        err instanceof DOMException && err.name === 'AbortError'
          ? 'timeout'
          : err instanceof TypeError
            ? 'network/CORS block — site par Access-Control-Allow-Origin on karein'
            : err instanceof Error
              ? err.message
              : String(err);
      setPubStatus(`Error: ${msg}`);
    } finally {
      window.clearTimeout(timer);
      fetchBtn.disabled = false;
      renderPublished();
    }
  });

  render();

  return {
    update(snap) {
      if (tracker.observe(snap)) dirty = true;
      if (hlTracker.observe(snap)) dirty = true;
      if (dirty && isVisible()) render();
    },
    redraw() {
      render();
    },
  };
}
