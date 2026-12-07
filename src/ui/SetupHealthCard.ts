import type {SimulationSnapshot} from '../types.ts';

type HealthLevel = 'ok' | 'warn' | 'bad';

interface HealthRowModel {
  key: string;
  label: string;
  level: HealthLevel;
  badgeText: string;
  hint: string;
}

export interface SetupHealthController {
  update: (snap: SimulationSnapshot, dryRunGuard: boolean) => void;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function evaluateSetupHealth(
  snap: SimulationSnapshot,
  dryRunGuard: boolean
): HealthRowModel[] {
  const live = snap.live;
  const rep = live.autoSetupReport;
  const hasTraffic = live.lastMessageAt !== null || rep !== null;

  // 1. Origin locked
  const originRow: HealthRowModel = live.originValid
    ? {
        key: 'origin',
        label: 'Origin locked',
        level: 'ok',
        badgeText: 'Locked',
        hint: `Accepting HBB messages from ${live.origin}.`,
      }
    : {
        key: 'origin',
        label: 'Origin locked',
        level: 'bad',
        badgeText: 'Not locked',
        hint: 'Enter your game site address in Auto setup (1 tap) and run setup.',
      };

  // 2. Script connected
  let connRow: HealthRowModel;
  if (live.connected) {
    connRow = {
      key: 'connected',
      label: 'Script connected',
      level: 'ok',
      badgeText: live.settingsSynced ? 'Connected & synced' : 'Connected',
      hint: live.settingsSynced
        ? `Receiving live messages (${live.messageCount}) with settings auto-synced.`
        : 'Connected; settings handshake will sync automatically.',
    };
  } else if (live.stale) {
    connRow = {
      key: 'connected',
      label: 'Script connected',
      level: 'warn',
      badgeText: 'Stale (>3s)',
      hint: 'Keep the game table tab visible with HBB running so updates stay live.',
    };
  } else {
    connRow = {
      key: 'connected',
      label: 'Script connected',
      level: live.originValid ? 'warn' : 'bad',
      badgeText: 'Waiting',
      hint: live.originValid
        ? 'Install the userscript and open your game site in a tab to connect.'
        : 'Lock your site origin first, then open the game site with the script installed.',
    };
  }

  // 3. Timer read
  const timerErr =
    rep !== null &&
    (!rep.mainFound.timer ||
      rep.missing.includes('timer') ||
      rep.readError.includes('timer'));
  let timerRow: HealthRowModel;
  if (!hasTraffic) {
    timerRow = {
      key: 'timer',
      label: 'Timer read',
      level: 'warn',
      badgeText: 'Waiting',
      hint: 'Open an active Dragon Tiger table so the script can detect the countdown.',
    };
  } else if (timerErr) {
    timerRow = {
      key: 'timer',
      label: 'Timer read',
      level: 'bad',
      badgeText: 'Missing',
      hint: 'Open HBB Setup on the game page and tap Pick for timer.',
    };
  } else {
    timerRow = {
      key: 'timer',
      label: 'Timer read',
      level: 'ok',
      badgeText: `${Math.ceil(snap.live.timer)}s`,
      hint: 'Countdown timer selector verified and reading live.',
    };
  }

  // 4. Balance read
  const balErr =
    rep !== null &&
    (!rep.mainFound.balance ||
      rep.missing.includes('balance') ||
      rep.readError.includes('balance'));
  let balRow: HealthRowModel;
  if (!hasTraffic) {
    balRow = {
      key: 'balance',
      label: 'Balance read',
      level: 'warn',
      badgeText: 'Waiting',
      hint: 'Waiting for the script to read your account wallet balance.',
    };
  } else if (balErr) {
    balRow = {
      key: 'balance',
      label: 'Balance read',
      level: 'bad',
      badgeText: 'Missing',
      hint: 'Open HBB Setup on the game page and tap Pick for balance.',
    };
  } else if (live.balance <= snap.settings.safety.minBalance) {
    balRow = {
      key: 'balance',
      label: 'Balance read',
      level: 'warn',
      badgeText: `${live.balance.toLocaleString()} (0/Low Pts)`,
      hint: `Balance is 0 or at/below minBalance (${snap.settings.safety.minBalance}). Bot betting paused; Live Card Reveal remains ACTIVE.`,
    };
  } else {
    balRow = {
      key: 'balance',
      label: 'Balance read',
      level: 'ok',
      badgeText: live.balance.toLocaleString(),
      hint: 'Wallet balance selector verified and updating.',
    };
  }

  // 5. Totals read
  const totalsSource =
    (live.totalsSource === 'emitter' || live.totalsSource === 'exposure_api'
      ? live.totalsSource
      : undefined) ??
    rep?.totalsSource ??
    live.totalsSource ??
    (rep?.mainFound.dragon && rep?.mainFound.tiger ? 'dom' : 'none');
  const oddsOnlyDetected =
    totalsSource === 'emitter' || totalsSource === 'exposure_api'
      ? false
      : Boolean(live.oddsOnlyDetected ?? rep?.oddsOnlyDetected);
  const dtMissing =
    totalsSource === 'none' &&
    rep !== null &&
    (!rep.mainFound.dragon ||
      !rep.mainFound.tiger ||
      rep.missing.includes('dragon') ||
      rep.missing.includes('tiger') ||
      rep.readError.includes('dragon') ||
      rep.readError.includes('tiger'));
  let totalsRow: HealthRowModel;
  if (!hasTraffic) {
    totalsRow = {
      key: 'totals',
      label: 'Totals read',
      level: 'warn',
      badgeText: 'Waiting',
      hint: 'Waiting for Dragon, Tiger, and Tie stake totals from your table.',
    };
  } else if (totalsSource === 'emitter' || totalsSource === 'exposure_api') {
    totalsRow = {
      key: 'totals',
      label: 'Totals read',
      level: 'ok',
      badgeText: totalsSource === 'emitter' ? 'HBBEmitter' : 'Exposure API',
      hint: `D ${snap.totalStakes.Dragon} · T ${snap.totalStakes.Tiger} · Tie ${snap.totalStakes.Tie} (${
        totalsSource === 'emitter' ? 'HBBEmitter feed' : 'Provider Exposure API'
      }).`,
    };
  } else if (oddsOnlyDetected) {
    totalsRow = {
      key: 'totals',
      label: 'Totals read',
      level: 'warn',
      badgeText: 'Odds Only · Dry-Run',
      hint: 'Customer page shows odds only (no pool stake totals). Simulation / Dry-Run locked until HBBEmitter or Exposure API sends totals.',
    };
  } else if (dtMissing) {
    totalsRow = {
      key: 'totals',
      label: 'Totals read',
      level: 'bad',
      badgeText: 'Incomplete',
      hint: 'Use Pick dragon / tiger in HBB Setup to lock the pool total numbers.',
    };
  } else if (rep && !rep.mainFound.tie) {
    totalsRow = {
      key: 'totals',
      label: 'Totals read',
      level: 'warn',
      badgeText: 'D & T OK',
      hint: 'Dragon & Tiger verified; tap Pick tie in HBB Setup if your table shows Tie totals.',
    };
  } else {
    totalsRow = {
      key: 'totals',
      label: 'Totals read',
      level: 'ok',
      badgeText: `D ${snap.totalStakes.Dragon} · T ${snap.totalStakes.Tiger}`,
      hint: `Dragon, Tiger, and Tie (${snap.totalStakes.Tie}) pools reading cleanly.`,
    };
  }

  // 6. Side bets detected
  const sb = snap.sideBetSummary;
  const sideTotal = rep?.sideTotalCount || sb.totalMarketCount || 35;
  const sideCount = Math.max(sb.availableMarketCount, rep?.sideDetectedCount ?? 0);
  let sideRow: HealthRowModel;
  if (!hasTraffic) {
    sideRow = {
      key: 'sideBets',
      label: 'Side bets detected',
      level: 'warn',
      badgeText: `0/${sideTotal}`,
      hint: `Auto-setup scans all ${sideTotal} side-bet markets once the game table loads.`,
    };
  } else if (sideCount === 0) {
    sideRow = {
      key: 'sideBets',
      label: 'Side bets detected',
      level: 'bad',
      badgeText: `0/${sideTotal}`,
      hint: 'No side-bet pools verified yet. Tap Auto Setup or Pick side bets in HBB.',
    };
  } else if (sideCount < sideTotal) {
    sideRow = {
      key: 'sideBets',
      label: 'Side bets detected',
      level: 'warn',
      badgeText: `${sideCount}/${sideTotal}`,
      hint: `Verified ${sideCount}/${sideTotal} side-bet markets; use Pick for any remaining table pools.`,
    };
  } else {
    sideRow = {
      key: 'sideBets',
      label: 'Side bets detected',
      level: 'ok',
      badgeText: `${sideCount}/${sideTotal}`,
      hint: `All ${sideTotal} side-bet markets verified and reading cleanly.`,
    };
  }

  // 7. Dry-Run state
  let dryRow: HealthRowModel;
  if (dryRunGuard && live.dryRun) {
    dryRow = {
      key: 'dryRun',
      label: 'Dry-Run state',
      level: 'ok',
      badgeText: 'ON (Safe)',
      hint: 'Dry-Run is active on both dashboard and script. Zero real bets placed.',
    };
  } else if (dryRunGuard !== live.dryRun) {
    dryRow = {
      key: 'dryRun',
      label: 'Dry-Run state',
      level: 'warn',
      badgeText: 'Mismatch',
      hint: `Dashboard Dry-Run is ${dryRunGuard ? 'ON' : 'OFF'} while script is ${live.dryRun ? 'ON' : 'OFF'}.`,
    };
  } else {
    dryRow = {
      key: 'dryRun',
      label: 'Dry-Run state',
      level: 'bad',
      badgeText: 'OFF (LIVE)',
      hint: 'LIVE mode armed: real clicks can occur. Re-enable Dry-Run unless live.',
    };
  }

  return [originRow, connRow, timerRow, balRow, totalsRow, sideRow, dryRow];
}

export function createSetupHealthCard(
  container: HTMLElement
): SetupHealthController {
  container.innerHTML = `
    <div class="panel-head">
      <h3>Setup health</h3>
      <span class="badge badge-conn-idle" data-sh="overallBadge">Checking…</span>
    </div>
    <p class="panel-sub">
      Live 7-point readiness check for safe one-tap setup and telemetry verification.
    </p>
    <div class="setup-health-list" data-sh="list"></div>
  `;

  const overallBadge = container.querySelector(
    '[data-sh="overallBadge"]'
  ) as HTMLElement;
  const listEl = container.querySelector('[data-sh="list"]') as HTMLElement;

  let lastRenderedSig = '';

  return {
    update(snap: SimulationSnapshot, dryRunGuard: boolean) {
      const rows = evaluateSetupHealth(snap, dryRunGuard);
      const okCount = rows.filter((r) => r.level === 'ok').length;
      const badCount = rows.filter((r) => r.level === 'bad').length;
      const sig = JSON.stringify({
        okCount,
        badCount,
        rows: rows.map((r) => [r.level, r.badgeText, r.hint]),
      });
      if (sig === lastRenderedSig) return;
      lastRenderedSig = sig;

      if (badCount > 0) {
        overallBadge.textContent = `${okCount}/7 ready · ${badCount} action needed`;
        overallBadge.className = 'badge badge-conn-stale';
      } else if (okCount === rows.length) {
        overallBadge.textContent = '7/7 healthy';
        overallBadge.className = 'badge badge-conn-ok';
      } else {
        overallBadge.textContent = `${okCount}/7 ready`;
        overallBadge.className = 'badge badge-conn-idle';
      }

      listEl.innerHTML = rows
        .map(
          (row) => `
          <div class="setup-health-row is-${row.level}" data-sh-row="${escapeHtml(row.key)}">
            <div class="setup-health-top">
              <span class="setup-health-name">
                <span class="setup-health-dot is-${row.level}" aria-hidden="true"></span>
                <span>${escapeHtml(row.label)}</span>
              </span>
              <span class="setup-health-pill is-${row.level}">${escapeHtml(row.badgeText)}</span>
            </div>
            <div class="setup-health-hint">${escapeHtml(row.hint)}</div>
          </div>
        `
        )
        .join('');
    },
  };
}
