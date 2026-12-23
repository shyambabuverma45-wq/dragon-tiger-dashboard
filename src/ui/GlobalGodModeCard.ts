import type {
  GlobalArchivedRound,
  GlobalFieldMapping,
  GlobalLiveAnalytics,
} from '../engine/globalTotalReader.ts';
import type {SetupUserPublic} from '../setup/types.ts';
import {escapeHtml, fmtMoney} from './formatters.ts';
import type {SetupClient} from './setupClient.ts';

export interface GlobalFeedPublicConfigDto {
  sourceOrigin: string;
  wsUrl: string;
  apiUrl: string;
  hasApiKey: boolean;
  staleAfterMs: number;
  pollIntervalMs: number;
  fieldMapping: GlobalFieldMapping;
  updatedBy: string;
  updatedAt: string;
}

export interface GlobalSourceInspectionDto {
  targetUrl: string;
  checkedAt: string;
  reachable: boolean;
  httpStatus: number | null;
  serverHeader: string;
  contentType: string;
  cloudflareDetected: boolean;
  globalFeedDetected: boolean;
  wsUrlHint: string | null;
  verdict: string;
}

export interface GlobalFeedPayloadDto {
  ok: boolean;
  state: GlobalLiveAnalytics;
  config?: GlobalFeedPublicConfigDto;
  lastInspection?: GlobalSourceInspectionDto | null;
  history?: GlobalArchivedRound[];
  serverTime?: string;
}

export interface GlobalGodModeCardOptions {
  client: SetupClient;
  authUser?: SetupUserPublic | null;
  onGlobalState?: (state: GlobalLiveAnalytics) => void;
  pollIntervalMs?: number;
}

export interface GlobalGodModeCardController {
  applyPayload: (payload: GlobalFeedPayloadDto) => void;
  refresh: () => Promise<void>;
  dispose: () => void;
}

function fmtCount(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  return val.toLocaleString('en-US');
}

function fmtTimeShort(iso: string | null): string {
  if (!iso) return 'N/A';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return escapeHtml(iso);
  return new Date(ms).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function fmtMoneyOrNa(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  return fmtMoney(val);
}

function statusBadgeMeta(status: GlobalLiveAnalytics['status']): {label: string; cls: string} {
  switch (status) {
    case 'connected':
      return {label: 'LIVE CONNECTED', cls: 'gm-badge-ok'};
    case 'connecting':
      return {label: 'CONNECTING', cls: 'gm-badge-warn'};
    case 'reconnecting':
      return {label: 'RECONNECTING', cls: 'gm-badge-warn'};
    case 'degraded':
      return {label: 'DATA STALE', cls: 'gm-badge-warn'};
    case 'unavailable':
      return {label: 'GLOBAL DATA UNAVAILABLE', cls: 'gm-badge-err'};
    case 'error':
      return {label: 'CONNECTION ERROR', cls: 'gm-badge-err'};
    default:
      return {label: 'DISCONNECTED', cls: 'gm-badge-muted'};
  }
}

export function renderGlobalGodModeMarkup(
  payload: GlobalFeedPayloadDto | null,
  opts?: {isMasterAdmin?: boolean; actionMsg?: string; actionIsErr?: boolean}
): string {
  const st = payload?.state;
  const cfg = payload?.config;
  const inspection = payload?.lastInspection ?? null;
  const history = payload?.history ?? [];

  if (!st) {
    return `
      <div class="gm-card" data-gm="root">
        <div class="panel-head">
          <div>
            <h2>GOD MODE — UP365 Global Live Total Reader</h2>
            <p class="panel-sub">Platform-wide current round aggregate totals (strictly no fake data)</p>
          </div>
          <span class="gm-badge gm-badge-muted">LOADING…</span>
        </div>
        <div class="gm-banner gm-banner-warn">
          Server se Global Aggregate feed status load ho raha hai...
        </div>
      </div>
    `;
  }

  const badge = statusBadgeMeta(st.status);
  const isAvailable = st.scope === 'global_aggregate' && st.hasGlobalTotals;
  const showUnavailableBanner = !isAvailable || st.status === 'unavailable' || st.stale;
  const highLabel =
    isAvailable && !st.stale
      ? st.isEqual
        ? 'Equal'
        : st.highestSide ?? 'Data Unavailable'
      : 'Data Unavailable';
  const lowLabel =
    isAvailable && !st.stale
      ? st.isEqual
        ? 'Equal'
        : st.lowestSide ?? 'Data Unavailable'
      : 'Data Unavailable';

  const dist = isAvailable && !st.stale ? st.distribution : null;
  const dPct = dist ? dist.dragonPct : 0;
  const tPct = dist ? dist.tigerPct : 0;
  const tiePct = dist ? dist.tiePct : 0;

  const isHighDragon = isAvailable && !st.stale && st.highestSide === 'Dragon';
  const isLowDragon = isAvailable && !st.stale && st.lowestSide === 'Dragon';
  const isHighTiger = isAvailable && !st.stale && st.highestSide === 'Tiger';
  const isLowTiger = isAvailable && !st.stale && st.lowestSide === 'Tiger';

  const bannerCls = !isAvailable || st.status === 'unavailable' || st.status === 'error'
    ? 'gm-banner-err'
    : 'gm-banner-warn';

  const bannerHeading = !isAvailable
    ? 'Global Website Totals Unavailable'
    : st.stale
      ? 'Global Feed Delayed (Stale Data)'
      : 'Feed Status Notice';

  const cfHint = inspection?.cloudflareDetected
    ? ` Last probe (${fmtTimeShort(inspection.checkedAt)}): HTTP ${inspection.httpStatus ?? 'N/A'} · Cloudflare/WAF protected.`
    : inspection && inspection.httpStatus !== null
      ? ` Last probe (${fmtTimeShort(inspection.checkedAt)}): HTTP ${inspection.httpStatus} · ${escapeHtml(inspection.serverHeader || 'unknown server')}.`
      : '';

  const alertsHtml =
    st.alerts.length === 0
      ? '<p class="gm-empty">Koi active alert nahi hai.</p>'
      : `<ul class="gm-alert-list">${st.alerts
          .slice(0, 8)
          .map(
            (a) =>
              `<li class="gm-alert gm-alert-${escapeHtml(a.level)}"><span class="gm-alert-code">${escapeHtml(a.code)}</span> <span>${escapeHtml(a.message)}</span> <time>${escapeHtml(fmtTimeShort(a.at))}</time></li>`
          )
          .join('')}</ul>`;

  const historyRowsHtml =
    history.length === 0
      ? '<tr><td colspan="7" class="gm-empty-cell">Abhi tak koi global round archive nahi hua hai.</td></tr>'
      : history
          .slice(0, 15)
          .map(
            (r) => `
          <tr>
            <td class="mono">${escapeHtml(r.roundId)}</td>
            <td class="mono">${escapeHtml(fmtMoney(r.dragonTotal))}</td>
            <td class="mono">${escapeHtml(fmtMoney(r.tigerTotal))}</td>
            <td class="mono">${escapeHtml(fmtMoney(r.tieTotal))}</td>
            <td>${escapeHtml(r.highestSide ?? 'Equal/N/A')}</td>
            <td>${escapeHtml(r.lowestSide ?? 'Equal/N/A')}</td>
            <td class="mono">${escapeHtml(fmtMoney(r.difference))}</td>
          </tr>`
          )
          .join('');

  const missingNote =
    st.missingFields.length > 0
      ? `<div class="gm-meta-note">Missing feed fields (N/A shown, never guessed): <strong>${escapeHtml(st.missingFields.join(', '))}</strong></div>`
      : '';

  const actionBanner = opts?.actionMsg
    ? `<div class="gm-action-msg ${opts.actionIsErr ? 'is-err' : 'is-ok'}">${escapeHtml(opts.actionMsg)}</div>`
    : '';

  const configFormHtml = opts?.isMasterAdmin
    ? `
      <details class="gm-config-details">
        <summary>Authorized UP365 Global Feed Configuration (Master Admin)</summary>
        <form class="gm-config-form" data-gm="configForm">
          <p class="panel-sub">Sirf authorized official WebSocket (wss://) ya Official API endpoint daalein. Keys server-side encrypted save hoti hain. Cloudflare/CAPTCHA bypass allowed nahi hai.</p>
          <div class="gm-form-grid">
            <label class="gm-field">
              <span>Source Origin</span>
              <input type="url" class="text-input" name="sourceOrigin" value="${escapeHtml(cfg?.sourceOrigin ?? 'https://up365.pro')}" placeholder="https://up365.pro" required />
            </label>
            <label class="gm-field">
              <span>Authorized WebSocket URL (preferred)</span>
              <input type="url" class="text-input" name="wsUrl" value="${escapeHtml(cfg?.wsUrl ?? '')}" placeholder="wss://official-feed.example/dt-global" />
            </label>
            <label class="gm-field">
              <span>Official API URL (fallback GET)</span>
              <input type="url" class="text-input" name="apiUrl" value="${escapeHtml(cfg?.apiUrl ?? '')}" placeholder="https://official-api.example/dt/current" />
            </label>
            <label class="gm-field">
              <span>API Key / Bearer Token ${cfg?.hasApiKey ? '(Saved — leave blank to keep)' : '(Optional)'}</span>
              <input type="password" class="text-input" name="apiKey" autocomplete="off" placeholder="${cfg?.hasApiKey ? '•••••••• (already configured)' : 'Enter authorized key'}" />
            </label>
            <label class="gm-field">
              <span>Stale Threshold (ms)</span>
              <input type="number" class="text-input" name="staleAfterMs" min="1000" max="60000" step="500" value="${escapeHtml(cfg?.staleAfterMs ?? 5000)}" />
            </label>
            <label class="gm-field">
              <span>API Poll Interval (ms)</span>
              <input type="number" class="text-input" name="pollIntervalMs" min="500" max="30000" step="250" value="${escapeHtml(cfg?.pollIntervalMs ?? 1500)}" />
            </label>
          </div>
          <label class="gm-checkbox-row">
            <input type="checkbox" name="clearApiKey" />
            <span>Saved API key clear karein</span>
          </label>
          <div class="gm-btn-row">
            <button type="submit" class="btn btn-accent">Save &amp; Connect Global Feed</button>
          </div>
        </form>
      </details>
    `
    : `<p class="gm-meta-note">Feed URL/key sirf <strong>Master Admin</strong> badal sakte hain.</p>`;

  return `
    <div class="gm-card" data-gm="root">
      <div class="panel-head gm-head">
        <div>
          <h2>GOD MODE — UP365 Global Live Total Reader</h2>
          <p class="panel-sub">Source: <strong>${escapeHtml(st.sourceOrigin)}</strong> · Transport: <strong>${escapeHtml(st.transport)}</strong> · Scope: <strong>${escapeHtml(st.scope)}</strong></p>
        </div>
        <span class="gm-badge ${badge.cls}" data-gm="statusBadge">${escapeHtml(badge.label)}</span>
      </div>

      <div class="gm-btn-row gm-actions-top">
        <button type="button" class="btn btn-outline btn-sm" data-gm="inspectBtn">Inspect UP365</button>
        <button type="button" class="btn btn-outline btn-sm" data-gm="refreshBtn">Refresh</button>
        <button type="button" class="btn btn-outline btn-sm" data-gm="disconnectBtn">Disconnect</button>
      </div>

      ${actionBanner}

      ${
        showUnavailableBanner
          ? `
        <div class="gm-banner ${bannerCls}" data-gm="honestyBanner">
          <strong>${escapeHtml(bannerHeading)}:</strong> ${escapeHtml(st.availabilityMessage)}${cfHint}
          <div class="gm-banner-sub">Strict honesty rule: Koi fake/sample total nahi dikhaya gaya, personal browser bets ko Global Website Total nahi mana jata, aur missing/stale data par Highest/Lowest Side guess nahi kiya jata.</div>
        </div>`
          : ''
      }

      <div class="gm-round-strip">
        <div class="gm-strip-item"><span>Round ID</span><strong class="mono" data-gm="roundId">${escapeHtml(st.roundId ?? 'N/A')}</strong></div>
        <div class="gm-strip-item"><span>Live Timer</span><strong class="mono" data-gm="countdown">${st.countdown !== null ? `${escapeHtml(st.countdown)}s` : 'N/A'}</strong></div>
        <div class="gm-strip-item"><span>Round Start</span><strong class="mono">${escapeHtml(fmtTimeShort(st.roundStartTime))}</strong></div>
        <div class="gm-strip-item"><span>Last Sync</span><strong class="mono" data-gm="lastSync">${escapeHtml(fmtTimeShort(st.lastUpdateAt))}</strong></div>
        <div class="gm-strip-item"><span>Active Players</span><strong class="mono" data-gm="activePlayers">${escapeHtml(fmtCount(st.activePlayers))}</strong></div>
        <div class="gm-strip-item"><span>Clock Offset</span><strong class="mono">${st.serverTimeOffsetMs !== null ? `${escapeHtml(st.serverTimeOffsetMs)}ms` : 'N/A'}</strong></div>
      </div>

      <div class="gm-totals-grid">
        <div class="gm-total-box is-dragon ${isHighDragon ? 'is-high' : ''} ${isLowDragon ? 'is-low' : ''}">
          <div class="gm-total-head">
            <span>Global Dragon Total</span>
            ${isHighDragon ? '<span class="gm-side-tag is-high">HIGHEST</span>' : ''}
            ${isLowDragon ? '<span class="gm-side-tag is-low">LOWEST</span>' : ''}
          </div>
          <strong class="mono gm-total-val" data-gm="dragonTotal">${escapeHtml(isAvailable ? fmtMoneyOrNa(st.dragonTotal) : 'N/A')}</strong>
          <small class="mono">Bets: ${escapeHtml(isAvailable ? fmtCount(st.dragonBets) : 'N/A')}${dist ? ` · ${escapeHtml(dist.dragonPct)}%` : ''}</small>
        </div>

        <div class="gm-total-box is-tiger ${isHighTiger ? 'is-high' : ''} ${isLowTiger ? 'is-low' : ''}">
          <div class="gm-total-head">
            <span>Global Tiger Total</span>
            ${isHighTiger ? '<span class="gm-side-tag is-high">HIGHEST</span>' : ''}
            ${isLowTiger ? '<span class="gm-side-tag is-low">LOWEST</span>' : ''}
          </div>
          <strong class="mono gm-total-val" data-gm="tigerTotal">${escapeHtml(isAvailable ? fmtMoneyOrNa(st.tigerTotal) : 'N/A')}</strong>
          <small class="mono">Bets: ${escapeHtml(isAvailable ? fmtCount(st.tigerBets) : 'N/A')}${dist ? ` · ${escapeHtml(dist.tigerPct)}%` : ''}</small>
        </div>

        <div class="gm-total-box is-tie">
          <div class="gm-total-head">
            <span>Global Tie Total</span>
          </div>
          <strong class="mono gm-total-val" data-gm="tieTotal">${escapeHtml(isAvailable ? fmtMoneyOrNa(st.tieTotal) : 'N/A')}</strong>
          <small class="mono">Bets: ${escapeHtml(isAvailable ? fmtCount(st.tieBets) : 'N/A')}${dist ? ` · ${escapeHtml(dist.tiePct)}%` : ''}</small>
        </div>
      </div>

      <div class="gm-hl-grid">
        <div class="gm-hl-box">
          <span>Highest Bet Side</span>
          <strong data-gm="highestSide">${escapeHtml(highLabel)}</strong>
          <small class="mono">${isAvailable && !st.stale && st.highestPct !== null ? `${escapeHtml(st.highestPct)}%` : 'N/A'}</small>
        </div>
        <div class="gm-hl-box">
          <span>Lowest Bet Side</span>
          <strong data-gm="lowestSide">${escapeHtml(lowLabel)}</strong>
          <small class="mono">${isAvailable && !st.stale && st.lowestPct !== null ? `${escapeHtml(st.lowestPct)}%` : 'N/A'}</small>
        </div>
        <div class="gm-hl-box">
          <span>Exposure Difference</span>
          <strong class="mono" data-gm="difference">${escapeHtml(isAvailable && !st.stale ? fmtMoneyOrNa(st.difference) : 'N/A')}</strong>
          <small class="mono">Tie Liability: ${escapeHtml(isAvailable && !st.stale ? fmtMoneyOrNa(st.tieExposure) : 'N/A')}</small>
        </div>
      </div>

      <div class="gm-dist-wrap">
        <div class="gm-dist-labels">
          <span>Dragon ${dist ? `${escapeHtml(dPct)}%` : 'N/A'}</span>
          <span>Tie ${dist ? `${escapeHtml(tiePct)}%` : 'N/A'}</span>
          <span>Tiger ${dist ? `${escapeHtml(tPct)}%` : 'N/A'}</span>
        </div>
        <div class="gm-dist-bar" role="img" aria-label="Global betting distribution">
          <div class="gm-dist-seg is-dragon" style="width:${dist ? dPct : 0}%"></div>
          <div class="gm-dist-seg is-tie" style="width:${dist ? tiePct : 0}%"></div>
          <div class="gm-dist-seg is-tiger" style="width:${dist ? tPct : 0}%"></div>
        </div>
      </div>

      ${missingNote}

      <div class="gm-ai-box">
        <div class="gm-ai-title">Live AI Global Analysis</div>
        <p data-gm="aiSummary">${escapeHtml(st.aiSummary)}</p>
      </div>

      <div class="gm-stats-strip">
        <span>Accepted: <strong class="mono">${escapeHtml(st.stats.eventsAccepted)}</strong></span>
        <span>Dup Blocked: <strong class="mono">${escapeHtml(st.stats.duplicatesBlocked)}</strong></span>
        <span>Out-of-Order: <strong class="mono">${escapeHtml(st.stats.outOfOrderBlocked)}</strong></span>
        <span>Non-Global Blocked: <strong class="mono">${escapeHtml(st.stats.scopeRejected)}</strong></span>
        <span>Archived: <strong class="mono">${escapeHtml(st.stats.roundsArchived)}</strong></span>
        <span>Reconnects: <strong class="mono">${escapeHtml(st.stats.reconnectAttempts)}</strong></span>
      </div>

      <section class="gm-section">
        <h3>Connection &amp; Integrity Alerts</h3>
        ${alertsHtml}
      </section>

      <section class="gm-section">
        <h3>Archived Global Rounds</h3>
        <div class="setup-table-wrap">
          <table class="data-table gm-table">
            <thead>
              <tr>
                <th>Round ID</th>
                <th>Dragon</th>
                <th>Tiger</th>
                <th>Tie</th>
                <th>Highest</th>
                <th>Lowest</th>
                <th>Diff</th>
              </tr>
            </thead>
            <tbody>${historyRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <section class="gm-section">
        ${configFormHtml}
      </section>
    </div>
  `;
}

export function createGlobalGodModeCard(
  container: HTMLElement,
  opts: GlobalGodModeCardOptions
): GlobalGodModeCardController {
  let currentPayload: GlobalFeedPayloadDto | null = null;
  let actionMsg = '';
  let actionIsErr = false;
  let disposed = false;
  let pollBusy = false;

  const isMasterAdmin = opts.authUser?.role === 'master_admin';

  const draw = () => {
    if (disposed) return;
    // Preserve open state of config <details> across live ticks
    const prevOpen = container.querySelector<HTMLDetailsElement>('.gm-config-details')?.open ?? false;
    container.innerHTML = renderGlobalGodModeMarkup(currentPayload, {
      isMasterAdmin,
      actionMsg,
      actionIsErr,
    });
    const nextDetails = container.querySelector<HTMLDetailsElement>('.gm-config-details');
    if (nextDetails && prevOpen) {
      nextDetails.open = true;
    }
    bindEvents();
  };

  const applyPayload = (payload: GlobalFeedPayloadDto) => {
    if (!payload || !payload.state) return;
    currentPayload = payload;
    opts.onGlobalState?.(payload.state);
    draw();
  };

  const refresh = async () => {
    if (disposed || pollBusy) return;
    pollBusy = true;
    try {
      const data = await opts.client.getGlobalState<GlobalFeedPayloadDto>();
      if (data && data.state) {
        applyPayload(data);
      }
    } catch {
      // Keep last known state visible; UI already shows disconnected/unavailable
    } finally {
      pollBusy = false;
    }
  };

  const bindEvents = () => {
    container.querySelector<HTMLButtonElement>('[data-gm="refreshBtn"]')?.addEventListener('click', () => {
      actionMsg = '';
      void refresh();
    });

    container.querySelector<HTMLButtonElement>('[data-gm="inspectBtn"]')?.addEventListener('click', async () => {
      actionMsg = 'Inspecting UP365 authorized endpoint...';
      actionIsErr = false;
      draw();
      try {
        const res = await opts.client.inspectGlobalSource<{
          ok: boolean;
          inspection?: GlobalSourceInspectionDto;
          state?: GlobalLiveAnalytics;
        }>();
        actionMsg = res.inspection?.verdict || 'Inspection completed.';
        actionIsErr = Boolean(res.inspection && !res.inspection.globalFeedDetected);
        await refresh();
      } catch (err) {
        actionMsg = err instanceof Error ? err.message : 'Inspection failed (login required).';
        actionIsErr = true;
        draw();
      }
    });

    container.querySelector<HTMLButtonElement>('[data-gm="disconnectBtn"]')?.addEventListener('click', async () => {
      try {
        const res = await opts.client.disconnectGlobalFeed<GlobalFeedPayloadDto>();
        actionMsg = 'Global Total Reader disconnected.';
        actionIsErr = false;
        if (res && res.state) {
          applyPayload(res);
        } else {
          await refresh();
        }
      } catch (err) {
        actionMsg = err instanceof Error ? err.message : 'Disconnect failed (login required).';
        actionIsErr = true;
        draw();
      }
    });

    const form = container.querySelector<HTMLFormElement>('[data-gm="configForm"]');
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const apiKeyRaw = String(fd.get('apiKey') ?? '').trim();
      const body: Record<string, unknown> = {
        sourceOrigin: String(fd.get('sourceOrigin') ?? '').trim(),
        wsUrl: String(fd.get('wsUrl') ?? '').trim(),
        apiUrl: String(fd.get('apiUrl') ?? '').trim(),
        staleAfterMs: Number(fd.get('staleAfterMs') ?? 5000),
        pollIntervalMs: Number(fd.get('pollIntervalMs') ?? 1500),
        clearApiKey: fd.get('clearApiKey') === 'on',
      };
      if (apiKeyRaw) {
        body.apiKey = apiKeyRaw;
      }
      try {
        const res = await opts.client.saveGlobalConfig<GlobalFeedPayloadDto>(body);
        actionMsg = 'Global Feed config save ho gaya — connect/sync start ho raha hai.';
        actionIsErr = false;
        if (res && res.state) {
          applyPayload(res);
        } else {
          await refresh();
        }
      } catch (err) {
        actionMsg = err instanceof Error ? err.message : 'Config save failed.';
        actionIsErr = true;
        draw();
      }
    });
  };

  draw();

  const offSocket = opts.client.onGlobalLiveState((payload) => {
    const typed = payload as GlobalFeedPayloadDto;
    if (typed && typed.state) {
      applyPayload(typed);
    }
  });

  const pollMs = Math.max(1000, opts.pollIntervalMs ?? 2000);
  const pollId = window.setInterval(() => {
    // Avoid overwriting form input mid-typing if config <details> is open
    const active = document.activeElement;
    if (active && container.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      return;
    }
    void refresh();
  }, pollMs);

  void refresh();

  return {
    applyPayload,
    refresh,
    dispose: () => {
      disposed = true;
      window.clearInterval(pollId);
      offSocket();
    },
  };
}
