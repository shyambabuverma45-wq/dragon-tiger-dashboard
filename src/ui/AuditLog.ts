import type {Side, SimulationSnapshot} from '../types.ts';
import {auditLogToCsv, downloadCsvFile, escapeHtml, fmtMoney} from './formatters.ts';

export interface AuditLogController {
  update: (snap: SimulationSnapshot) => void;
}

export function createAuditLog(container: HTMLElement): AuditLogController {
  container.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Bot Audit Log</h2>
        <span class="panel-sub" data-al="count">0 bets logged</span>
      </div>
      <div class="control-cluster">
        <select aria-label="Filter audit log by side" class="text-input" data-al="filter">
          <option value="ALL">All sides</option>
          <option value="Dragon">Dragon</option>
          <option value="Tiger">Tiger</option>
          <option value="Tie">Tie</option>
        </select>
        <button type="button" class="btn btn-outline" data-al="exportBtn">Export CSV</button>
      </div>
    </div>
    <div class="state-box hidden" data-al="statusBox"></div>
    <div class="table-wrap audit-scroll" data-al="tableWrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Time</th>
            <th>Round</th>
            <th>Side</th>
            <th>Amount</th>
            <th>Exp Before</th>
            <th>Exp After</th>
            <th>Reason</th>
            <th>Verify</th>
          </tr>
        </thead>
        <tbody data-al="tbody"></tbody>
      </table>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-al="${k}"]`) as T;

  const countEl = q('count');
  const filterEl = q<HTMLSelectElement>('filter');
  const exportBtn = q<HTMLButtonElement>('exportBtn');
  const statusBox = q('statusBox');
  const tableWrap = q('tableWrap');
  const tbody = q('tbody');

  let sideFilter: 'ALL' | Side = 'ALL';
  let latestSnap: SimulationSnapshot | null = null;

  const render = () => {
    if (!latestSnap) {
      statusBox.className = 'state-box';
      statusBox.textContent = 'Loading audit entries…';
      tableWrap.classList.add('hidden');
      return;
    }

    const filtered =
      sideFilter === 'ALL'
        ? latestSnap.auditLog
        : latestSnap.auditLog.filter((e) => e.side === sideFilter);

    countEl.textContent = `${filtered.length} of ${latestSnap.auditLog.length} bot bet(s)`;
    exportBtn.disabled = latestSnap.auditLog.length === 0;

    if (filtered.length === 0) {
      statusBox.className = 'state-box';
      statusBox.textContent =
        latestSnap.auditLog.length === 0
          ? `No bot bets placed yet. Strategy "${latestSnap.settings.safety.strategy}" acts in the last ${latestSnap.settings.safety.lastNSeconds}s when gap > ${fmtMoney(latestSnap.settings.safety.threshold)}.`
          : `No audit entries match the "${sideFilter}" filter.`;
      tableWrap.classList.add('hidden');
      return;
    }

    statusBox.classList.add('hidden');
    tableWrap.classList.remove('hidden');

    tbody.innerHTML = filtered
      .map(
        (entry) => `
          <tr>
            <td class="mono">${escapeHtml(entry.timestamp)}</td>
            <td class="mono">#${escapeHtml(entry.roundId)}</td>
            <td><span class="side-tag tag-${entry.side.toLowerCase()}">${escapeHtml(entry.side)}</span></td>
            <td class="mono strong text-cyan">${fmtMoney(entry.amount)}</td>
            <td class="mono text-amber">${fmtMoney(entry.exposureBefore)}</td>
            <td class="mono ${entry.exposureAfter <= latestSnap!.settings.safety.threshold ? 'text-green' : 'text-amber'}">${fmtMoney(entry.exposureAfter)}</td>
            <td>${escapeHtml(entry.reason)}</td>
            <td class="mono text-muted">${escapeHtml(entry.verification)}</td>
          </tr>
        `
      )
      .join('');
  };

  filterEl.addEventListener('change', () => {
    const val = filterEl.value;
    sideFilter =
      val === 'Dragon' || val === 'Tiger' || val === 'Tie' ? val : 'ALL';
    render();
  });

  exportBtn.addEventListener('click', () => {
    if (!latestSnap || latestSnap.auditLog.length === 0) return;
    try {
      const csv = auditLogToCsv(latestSnap.auditLog);
      downloadCsvFile(`dragon-tiger-audit-${Date.now()}.csv`, csv);
    } catch (err) {
      statusBox.className = 'state-box state-error';
      statusBox.textContent = `CSV export failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  return {
    update(snap: SimulationSnapshot) {
      latestSnap = snap;
      render();
    },
  };
}
