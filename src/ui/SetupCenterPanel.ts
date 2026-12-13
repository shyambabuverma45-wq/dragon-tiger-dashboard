import {
  hasVerifiedLiveSideBetSelectors,
  LIVE_SIDE_BET_UNVERIFIED_WARNING,
} from '../config/sideBetSelectors.ts';
import type {
  BetLimitPreset,
  SetupBootstrapState,
  SetupStepStatus,
  SetupStrategyRiskSettings,
  SetupUserRole,
} from '../setup/types.ts';
import type {SimulationSnapshot} from '../types.ts';
import {DEFAULT_SITE_ORIGIN} from './AutoSetupCard.ts';
import {SetupApiError, SetupClient} from './setupClient.ts';
import {createSetupDoctorCard} from './SetupDoctorCard.ts';

export interface SetupCenterPanelOptions {
  onOpenLiveBridge?: (siteUrl?: string, openLinkedTab?: boolean) => void;
  client?: SetupClient;
  onOpenAIWithReport?: (reportText: string) => void;
}

export interface SetupCenterController {
  onActivated: () => void;
  ensureInitialized: () => void;
  updateLiveSnapshot: (snap: SimulationSnapshot) => void;
  dispose: () => void;
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isWafOrBlockError(text: string): boolean {
  return /Cloudflare\/WAF|HTTP 403|datacenter IP|firewall block/i.test(text);
}

function statusBadgeMeta(status: SetupStepStatus): {label: string; cls: string} {
  switch (status) {
    case 'ok':
      return {label: 'OK', cls: 'is-ok'};
    case 'failed':
      return {label: 'Failed', cls: 'is-failed'};
    case 'pending':
      return {label: 'Pending', cls: 'is-pending'};
    default:
      return {label: 'Not started', cls: 'is-idle'};
  }
}

function formatNum(val: number | null): string {
  return val === null || !Number.isFinite(val) ? '—' : val.toLocaleString();
}

export function createSetupCenterPanel(
  container: HTMLElement,
  opts?: SetupCenterPanelOptions
): SetupCenterController {
  const client = opts?.client ?? new SetupClient();
  const setupDoctor = createSetupDoctorCard({
    client,
    getSnapshot: () => latestLiveSnap || ({
      mode: 'SIMULATION',
      timeRemaining: 30,
      phase: 'BETTING',
      balance: 10000,
      roundId: '-',
      dryRun: true,
      playerStakes: {Dragon: 0, Tiger: 0, Tie: 0},
      liveCards: {dragon: null, tiger: null},
      live: {
        connected: false,
        stale: true,
        lastMessageAt: 0,
        externalRoundId: '-',
        timer: null,
        siteUrl: state?.connection.siteUrl || DEFAULT_SITE_ORIGIN,
        externalOrigin: '',
        originLocked: false,
        killed: false,
        autoSetupReport: null,
      },
      settings: {
        strategy: 'lowest',
        threshold: 0,
        lastNSeconds: 8,
        maxEntriesPerRound: 1,
        tieBetOnEqual: false,
        tieBetAmount: 50,
        maxTieBet: 200,
        payouts: {Dragon: 2, Tiger: 2, Tie: 9},
        safety: {
          maxBetPerRound: 1000,
          maxDailyLoss: 2500,
          minBalance: 500,
          exposureThreshold: 0,
          circuitBreakerEnabled: true,
          duplicateEntryProtection: true,
          staleDataSeconds: 2,
          betStep: 1,
          dtTieRefund: 0.5,
        },
      },
      history: [],
      activeBet: null,
    } as unknown as SimulationSnapshot),
    onOpenAIWithReport: opts?.onOpenAIWithReport,
  });
  let state: SetupBootstrapState | null = null;
  let latestLiveSnap: SimulationSnapshot | null = null;
  let bannerMsg: {kind: 'ok' | 'err'; text: string} | null = null;
  let totpRequiredOnLogin = false;
  let pendingTotpSetup: {secret: string; otpauthUri: string} | null = null;
  let customPresetSelected = false;
  let confirmTestEntryOpen = false;
  let lastTestEntryResponse: string | null = null;
  let confirmRestoreId: string | null = null;
  let confirmReset2faUserId: number | null = null;
  let busy = false;
  let initialized = false;
  let lastPushedBridgeAt = 0;
  let lastPushedBridgeSig = '';

  container.classList.add('setup-center-host');

  function setBanner(kind: 'ok' | 'err', text: string): void {
    bannerMsg = {kind, text};
  }

  function getBridgeState() {
    const snap = latestLiveSnap;
    const live = snap?.live;
    const bridgeActive = Boolean(
      live && live.connected && !live.stale && live.lastMessageAt !== null
    );
    const totalsSource =
      live?.totalsSource ?? live?.autoSetupReport?.totalsSource ?? 'none';
    const bridgeOddsOnly = Boolean(
      bridgeActive &&
        (live?.oddsOnlyDetected || live?.autoSetupReport?.oddsOnlyDetected) &&
        totalsSource === 'none'
    );
    return {snap, live, bridgeActive, totalsSource, bridgeOddsOnly};
  }

  function maybeSyncBridgeExposureToServer(): void {
    if (!state || !state.authenticated) return;
    if (state.user?.role !== 'master_admin' && state.user?.role !== 'operator') return;
    if (typeof client.pushExposure !== 'function') return;

    const {snap, live, bridgeActive, totalsSource, bridgeOddsOnly} = getBridgeState();
    if (!snap || !live || !bridgeActive || bridgeOddsOnly) return;
    if (snap.mode !== 'LIVE') return;
    if (totalsSource === 'exposure_api' && !live.viaPostMessage) {
      return;
    }
    if (totalsSource !== 'dom' && totalsSource !== 'emitter' && totalsSource !== 'exposure_api') {
      return;
    }

    const dragonTotal = snap.playerStakes.Dragon;
    const tigerTotal = snap.playerStakes.Tiger;
    const tieTotal = snap.playerStakes.Tie;
    if (!Number.isFinite(dragonTotal) || !Number.isFinite(tigerTotal)) return;

    const timer =
      snap.phase === 'BETTING' && snap.timeRemaining > 0 ? snap.timeRemaining : null;
    const roundId = live.externalRoundId || 'LIVE';
    const dCard = snap.liveCards.dragon;
    const tCard = snap.liveCards.tiger;
    const dSig = dCard ? `${dCard.rank}${dCard.suit}` : '';
    const tSig = tCard ? `${tCard.rank}${tCard.suit}` : '';
    const sig = `${roundId}:${dragonTotal}:${tigerTotal}:${tieTotal}:${timer ?? 'x'}:${dSig}:${tSig}`;
    const now = Date.now();
    if (sig === lastPushedBridgeSig && now - lastPushedBridgeAt < 4000) return;
    if (now - lastPushedBridgeAt < 1000) return;

    lastPushedBridgeSig = sig;
    lastPushedBridgeAt = now;
    void client
      .pushExposure({
        dragonTotal,
        tigerTotal,
        tieTotal,
        roundId,
        timer,
        ...(dCard ? {dragonCard: {rank: dCard.rank, suit: dCard.suit}} : {}),
        ...(tCard ? {tigerCard: {rank: tCard.rank, suit: tCard.suit}} : {}),
      })
      .catch(() => {
        // Ignore transient network hiccups; polling/socket continues independently
      });
  }

  async function runAction(
    fn: () => Promise<SetupBootstrapState | void>,
    successMsg?: string
  ): Promise<void> {
    if (busy) return;
    busy = true;
    render();
    try {
      const next = await fn();
      if (next) state = next;
      if (successMsg) setBanner('ok', successMsg);
    } catch (err) {
      if (err instanceof SetupApiError) {
        if (err.requiresTotp) totpRequiredOnLogin = true;
        if (err.state) state = err.state;
        setBanner('err', err.message);
      } else {
        setBanner('err', err instanceof Error ? err.message : String(err));
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function loadBootstrap(): Promise<void> {
    try {
      state = await client.bootstrap();
      customPresetSelected = state.settingsBundle.betLimitPreset === 'custom';
      client.setCsrfToken(state.csrfToken);
      client.connectLiveSocket((strip) => {
        if (state) {
          state = {...state, liveStrip: strip};
          updateLiveStripDom();
          updateBannerDom();
        }
      });
    } catch (err) {
      setBanner('err', err instanceof Error ? err.message : 'Could not load Setup Center.');
    }
    render();
  }

  function updateLiveStripDom(): void {
    const stripEl = container.querySelector<HTMLElement>('[data-setup-strip]');
    if (!stripEl || !state) return;
    stripEl.innerHTML = renderLiveStripInner(state);
  }

  function updateBannerDom(): void {
    const bannerHost = container.querySelector<HTMLElement>('[data-setup-banner]');
    if (!bannerHost || !state) return;
    bannerHost.innerHTML = renderBannerAndHandoffInner(state);
  }

  function renderLiveStripInner(s: SetupBootstrapState): string {
    const l = s.liveStrip;
    const {snap, live, bridgeActive, bridgeOddsOnly} = getBridgeState();
    const isLiveBridgeMode = Boolean(bridgeActive && snap?.mode === 'LIVE');

    const roundId =
      l.dragonTotal !== null
        ? l.roundId || '—'
        : bridgeActive && live?.externalRoundId
          ? live.externalRoundId
          : l.roundId || '—';

    const timerVal =
      l.timer !== null
        ? l.timer
        : isLiveBridgeMode && snap && snap.phase === 'BETTING' && snap.timeRemaining > 0
          ? snap.timeRemaining
          : null;

    const dragonTotal =
      l.dragonTotal !== null
        ? l.dragonTotal
        : isLiveBridgeMode && snap && !bridgeOddsOnly
          ? snap.playerStakes.Dragon
          : null;

    const tigerTotal =
      l.tigerTotal !== null
        ? l.tigerTotal
        : isLiveBridgeMode && snap && !bridgeOddsOnly
          ? snap.playerStakes.Tiger
          : null;

    const tieTotal =
      l.tieTotal !== null
        ? l.tieTotal
        : isLiveBridgeMode && snap && !bridgeOddsOnly
          ? snap.playerStakes.Tie
          : null;

    const balanceVal =
      l.balance !== null
        ? l.balance
        : isLiveBridgeMode && snap
          ? snap.botBalance
          : null;

    const rawNote = l.lastError || l.blockedReason || '';
    const wafNote = isWafOrBlockError(rawNote);

    let connCls = 'is-idle';
    let connLabel = l.connection.toUpperCase();
    if (l.connection === 'connected') {
      connCls = 'is-ok';
      connLabel = 'CONNECTED';
    } else if (bridgeActive) {
      connCls = bridgeOddsOnly ? 'is-pending' : 'is-ok';
      connLabel = bridgeOddsOnly ? 'BRIDGE (ODDS-ONLY)' : 'BRIDGE CONNECTED';
    } else if (wafNote) {
      connCls = 'is-pending';
      connLabel = 'WAF 403 · BRIDGE';
    } else if (l.connection === 'error') {
      connCls = 'is-failed';
    }

    const runBadge = l.killed
      ? '<span class="setup-pill is-failed">KILLED</span>'
      : l.running
        ? '<span class="setup-pill is-ok">RUNNING</span>'
        : '<span class="setup-pill is-idle">STOPPED</span>';
    const modeBadge = l.dryRun
      ? '<span class="setup-pill is-pending">DRY RUN</span>'
      : '<span class="setup-pill is-failed">LIVE</span>';

    let noteHtml = '';
    if (bridgeActive) {
      const bridgeNote = bridgeOddsOnly
        ? 'Browser Bridge connected (customer page shows odds only — connect Admin Tab or Exposure Relay API for pool totals).'
        : snap?.mode === 'SIMULATION'
          ? 'Browser Bridge connected. Switch dashboard mode to Live to stream real table totals into Setup Center.'
          : 'Browser Bridge connected — live table totals streaming from your open gaming tab.';
      noteHtml = `<p class="setup-strip-note">${esc(bridgeNote)}</p>`;
    } else if (rawNote && !wafNote && !(bannerMsg && bannerMsg.text === rawNote)) {
      noteHtml = `<p class="setup-strip-note">${esc(rawNote)}</p>`;
    }

    return `
      <div class="setup-strip-grid">
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Connection</span>
          <span class="setup-pill ${connCls}">${esc(connLabel)}</span>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Round</span>
          <strong>${esc(roundId)}</strong>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Timer</span>
          <strong>${timerVal === null ? '—' : `${esc(timerVal)}s`}</strong>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Dragon</span>
          <strong>${esc(formatNum(dragonTotal))}</strong>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Tiger</span>
          <strong>${esc(formatNum(tigerTotal))}</strong>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Tie</span>
          <strong>${esc(formatNum(tieTotal))}</strong>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">Balance</span>
          <strong>${esc(formatNum(balanceVal))}</strong>
        </div>
        <div class="setup-strip-cell">
          <span class="setup-strip-label">State / Mode</span>
          <div class="setup-strip-badges">${runBadge} ${modeBadge}</div>
        </div>
      </div>
      ${noteHtml}
    `;
  }

  function renderBannerAndHandoffInner(s: SetupBootstrapState): string {
    const {bridgeActive} = getBridgeState();
    const bannerText = bannerMsg?.text ?? '';
    const bannerIsWaf = Boolean(bannerMsg && bannerMsg.kind === 'err' && isWafOrBlockError(bannerText));
    const stripOrConnErr = s.liveStrip.lastError || s.connection.lastError || '';
    const hasWafError = bannerIsWaf || isWafOrBlockError(stripOrConnErr);

    const parts: string[] = [];

    if (s.user?.role === 'master_admin' && s.ephemeralDiskWarning) {
      parts.push(
        `<div class="setup-banner is-failed" data-setup-ephemeral-disk-warn>${esc(s.ephemeralDiskWarning)}</div>`
      );
    }

    if (!hasVerifiedLiveSideBetSelectors()) {
      parts.push(
        `<div class="setup-warn-box" data-setup-sidebet-warn>${esc(LIVE_SIDE_BET_UNVERIFIED_WARNING)}</div>`
      );
    }

    if (bannerMsg && !bannerIsWaf) {
      parts.push(
        `<div class="setup-banner ${bannerMsg.kind === 'ok' ? 'is-ok' : 'is-failed'}">${esc(bannerMsg.text)}</div>`
      );
    }

    if (hasWafError && !bridgeActive) {
      const displayMsg = bannerIsWaf ? bannerText : stripOrConnErr;
      parts.push(`
        <div class="setup-bridge-handoff" data-setup-handoff>
          <div class="setup-bridge-handoff-title">Browser Bridge Required (Cloudflare / WAF HTTP 403)</div>
          <p class="setup-bridge-handoff-msg">${esc(displayMsg)}</p>
          <p class="setup-help-xs">Lowest-side auto-bet works directly through your browser tab: open the game site in a linked tab, let HBB read live Dragon/Tiger load, and auto-bet the lower-load side.</p>
          <div class="setup-actions-row">
            <button type="button" class="btn btn-accent btn-sm" data-action="open-live-linked-tab" ${busy ? 'disabled' : ''}>Open Game Site (Linked Tab)</button>
            <button type="button" class="btn btn-outline btn-sm" data-action="open-live-bridge" ${busy ? 'disabled' : ''}>Userscript &amp; Exposure API (Live Tab)</button>
          </div>
        </div>
      `);
    }

    return parts.join('');
  }

  function renderStepCardShell(
    stepNumber: number,
    description: string,
    bodyHtml: string,
    s: SetupBootstrapState
  ): string {
    const meta = s.steps.find((st) => st.step === stepNumber) ?? {
      step: stepNumber,
      key: `step-${stepNumber}`,
      title: `Step ${stepNumber}`,
      status: 'not_started' as SetupStepStatus,
      reason: '',
    };
    const badge = statusBadgeMeta(meta.status);
    return `
      <article class="setup-step-card ${badge.cls}" data-step-card="${stepNumber}">
        <div class="setup-step-head">
          <div class="setup-step-title-wrap">
            <span class="setup-step-num">${stepNumber}</span>
            <div>
              <h3 class="setup-step-title">${esc(meta.title)}</h3>
              <p class="setup-step-desc">${esc(description)}</p>
            </div>
          </div>
          <div class="setup-step-head-actions">
            <span class="setup-pill ${badge.cls}">${esc(badge.label)}</span>
            ${
              s.authenticated
                ? `<button type="button" class="btn btn-outline btn-sm" data-test-step="${stepNumber}" ${busy ? 'disabled' : ''}>Test this step</button>`
                : ''
            }
          </div>
        </div>
        <p class="setup-step-reason">${esc(meta.reason)}</p>
        <div class="setup-step-body">${bodyHtml}</div>
      </article>
    `;
  }

  function renderStep1(s: SetupBootstrapState): string {
    if (s.needsMasterAdmin) {
      return `
        <form class="setup-form" data-form="bootstrap-admin">
          <p class="setup-help">First-time setup: create your Customer account (Master Admin) and optionally enter your website link to connect and auto-start the bot immediately without needing a separate House ID.</p>
          <div class="setup-form-grid">
            <label class="setup-field">
              <span>Customer ID / Username</span>
              <input class="text-input" name="username" required minlength="3" autocomplete="username" placeholder="e.g. customer_01 or user@site.com" />
            </label>
            <label class="setup-field">
              <span>Password</span>
              <input class="text-input" type="password" name="password" required minlength="10" autocomplete="new-password" placeholder="Min 10 chars, Aa1!" />
            </label>
            <label class="setup-field setup-field-optional">
              <span>Website Link (optional — Auto-Start Bot)</span>
              <input class="text-input" type="url" name="siteUrl" value="${esc(s.connection.siteUrl || DEFAULT_SITE_ORIGIN)}" placeholder="${DEFAULT_SITE_ORIGIN}" />
            </label>
            ${
              s.setupTokenRequired
                ? `<label class="setup-field">
              <span>Setup Token</span>
              <input class="text-input" type="password" name="setupToken" required autocomplete="off" placeholder="Server MASTER_ADMIN_SETUP_TOKEN" />
            </label>`
                : ''
            }
          </div>
          <div class="setup-checks-row">
            <label class="setup-check">
              <input type="checkbox" name="liveAutoBet" checked />
              <span>Auto-Bet Live on Website after login (uncheck for Dry Run)</span>
            </label>
          </div>
          <div class="setup-actions-row">
            <button type="submit" class="btn btn-accent" ${busy ? 'disabled' : ''}>Create Customer Account &amp; Auto-Start Bot</button>
          </div>
        </form>
      `;
    }

    if (!s.authenticated) {
      return `
        <form class="setup-form" data-form="login">
          <p class="setup-help">Sign in with your Customer ID &amp; Password. Optionally enter your website link to auto-connect and place bets without a separate House ID/password.</p>
          <div class="setup-form-grid">
            <label class="setup-field">
              <span>Customer ID / Username</span>
              <input class="text-input" name="username" required autocomplete="username" placeholder="customer_01" />
            </label>
            <label class="setup-field">
              <span>Password</span>
              <input class="text-input" type="password" name="password" required autocomplete="current-password" />
            </label>
            <label class="setup-field setup-field-optional">
              <span>Website Link (Auto-Start Bot after login)</span>
              <input class="text-input" type="url" name="siteUrl" value="${esc(s.connection.siteUrl || DEFAULT_SITE_ORIGIN)}" placeholder="${DEFAULT_SITE_ORIGIN}" />
            </label>
            <label class="setup-field ${totpRequiredOnLogin ? '' : 'setup-field-optional'}">
              <span>2FA Code (if enabled)</span>
              <input class="text-input" name="totpCode" inputmode="numeric" maxlength="6" placeholder="123456" />
            </label>
          </div>
          <div class="setup-checks-row">
            <label class="setup-check">
              <input type="checkbox" name="liveAutoBet" checked />
              <span>Auto-Bet Live on Website after login (place real bets)</span>
            </label>
          </div>
          <div class="setup-actions-row">
            <button type="submit" class="btn btn-accent" ${busy ? 'disabled' : ''}>Sign In &amp; Auto-Start Bot</button>
          </div>
        </form>
      `;
    }

    const u = s.user!;
    const isAdmin = u.role === 'master_admin';

    return `
      <div class="setup-stack">
        <div class="setup-inline-bar">
          <div>
            <strong>Signed in as ${esc(u.username)}</strong>
            <span class="setup-pill is-ok">${esc(u.role)}</span>
            <span class="setup-pill ${u.totpEnabled ? 'is-ok' : 'is-idle'}">${u.totpEnabled ? '2FA Enabled' : '2FA Off'}</span>
          </div>
          <button type="button" class="btn btn-outline btn-sm" data-action="logout" ${busy ? 'disabled' : ''}>Logout</button>
        </div>

        <details class="setup-details">
          <summary>Change Password &amp; Two-Factor Authentication (2FA)</summary>
          <div class="setup-details-body">
            <form class="setup-form" data-form="change-password">
              <div class="setup-form-grid">
                <label class="setup-field">
                  <span>Current Password</span>
                  <input class="text-input" type="password" name="currentPassword" required />
                </label>
                <label class="setup-field">
                  <span>New Strong Password</span>
                  <input class="text-input" type="password" name="newPassword" required minlength="10" />
                </label>
              </div>
              <button type="submit" class="btn btn-outline btn-sm" ${busy ? 'disabled' : ''}>Update Password</button>
            </form>

            <div class="setup-divider"></div>
            ${
              u.totpEnabled
                ? `
                  <form class="setup-form" data-form="disable-2fa">
                    <div class="setup-form-grid">
                      <label class="setup-field">
                        <span>Confirm Password to Disable 2FA</span>
                        <input class="text-input" type="password" name="password" required />
                      </label>
                    </div>
                    <button type="submit" class="btn btn-danger btn-sm" ${busy ? 'disabled' : ''}>Disable 2FA</button>
                  </form>
                `
                : `
                  <div class="setup-stack">
                    <div class="setup-actions-row">
                      <button type="button" class="btn btn-outline btn-sm" data-action="begin-2fa" ${busy ? 'disabled' : ''}>Enable Optional 2FA (TOTP)</button>
                    </div>
                    ${
                      pendingTotpSetup
                        ? `
                          <div class="setup-box">
                            <p class="setup-help">Add this secret key in Google Authenticator / Authy, then enter the 6-digit code:</p>
                            <code class="setup-code">${esc(pendingTotpSetup.secret)}</code>
                            <p class="setup-help-xs">${esc(pendingTotpSetup.otpauthUri)}</p>
                            <form class="setup-inline-form" data-form="confirm-2fa">
                              <input class="text-input" name="code" inputmode="numeric" maxlength="6" placeholder="6-digit code" required />
                              <button type="submit" class="btn btn-accent btn-sm">Confirm 2FA</button>
                            </form>
                          </div>
                        `
                        : ''
                    }
                  </div>
                `
            }
          </div>
        </details>

        ${
          isAdmin
            ? (() => {
                const resetTarget =
                  confirmReset2faUserId !== null
                    ? s.users.find((u) => u.id === confirmReset2faUserId) ?? null
                    : null;
                return `
          <details class="setup-details" ${resetTarget ? 'open' : ''}>
            <summary>Users &amp; Roles (${s.users.length})</summary>
            <div class="setup-details-body">
              <form class="setup-form" data-form="create-user">
                <div class="setup-form-grid">
                  <label class="setup-field">
                    <span>Username</span>
                    <input class="text-input" name="username" required minlength="3" />
                  </label>
                  <label class="setup-field">
                    <span>Strong Password</span>
                    <input class="text-input" type="password" name="password" required minlength="10" />
                  </label>
                  <label class="setup-field">
                    <span>Role</span>
                    <select class="select-input" name="role">
                      <option value="operator">operator</option>
                      <option value="auditor">auditor (read-only)</option>
                      <option value="master_admin">master_admin</option>
                    </select>
                  </label>
                </div>
                <button type="submit" class="btn btn-outline btn-sm">Create User</button>
              </form>
              <div class="setup-table-wrap">
                <table class="setup-table">
                  <thead><tr><th>Username</th><th>Role</th><th>Status</th><th>2FA</th><th>Action</th></tr></thead>
                  <tbody>
                    ${s.users
                      .map(
                        (usr) => `
                      <tr>
                        <td>${esc(usr.username)}</td>
                        <td>${esc(usr.role)}</td>
                        <td>${usr.disabled ? 'Disabled' : usr.lockedUntil ? 'Locked' : 'Active'}</td>
                        <td>${usr.totpEnabled ? 'ON' : 'OFF'}</td>
                        <td>
                          <div class="setup-actions-row">
                            <button type="button" class="btn btn-outline btn-xs" data-toggle-user="${usr.id}" data-next-disabled="${!usr.disabled}" ${busy ? 'disabled' : ''}>
                              ${usr.disabled ? 'Enable' : 'Disable'}
                            </button>
                            <button type="button" class="btn btn-outline btn-xs" data-reset-user-2fa="${usr.id}" ${busy || usr.id === s.user?.id ? 'disabled' : ''} title="${usr.id === s.user?.id ? 'Cannot reset your own 2FA here' : 'Reset 2FA for this user'}">
                              Reset 2FA
                            </button>
                          </div>
                        </td>
                      </tr>
                    `
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
              ${
                resetTarget
                  ? `
                <form class="setup-confirm-box setup-form" data-form="confirm-reset-user-2fa">
                  <input type="hidden" name="userId" value="${esc(resetTarget.id)}" />
                  <p>Confirm 2FA reset for <strong>${esc(resetTarget.username)}</strong> (${esc(resetTarget.role)}). All active sessions for this user will be revoked and they will scan a new QR on next login. Enter your own Master Admin password and 6-digit authenticator code:</p>
                  <div class="setup-form-grid">
                    <label class="setup-field">
                      <span>Your Current Password</span>
                      <input class="text-input" type="password" name="password" required autocomplete="current-password" />
                    </label>
                    <label class="setup-field">
                      <span>Your 6-Digit 2FA Code</span>
                      <input class="text-input" type="text" name="totpCode" inputmode="numeric" maxlength="6" pattern="\\d{6}" required autocomplete="one-time-code" placeholder="123456" />
                    </label>
                  </div>
                  <div class="setup-actions-row">
                    <button type="submit" class="btn btn-accent btn-sm" ${busy ? 'disabled' : ''}>Confirm Reset 2FA</button>
                    <button type="button" class="btn btn-outline btn-sm" data-action="cancel-reset-user-2fa" ${busy ? 'disabled' : ''}>Cancel</button>
                  </div>
                </form>
              `
                  : ''
              }
            </div>
          </details>
        `;
              })()
            : ''
        }

        <details class="setup-details">
          <summary>Bot Accounts — All IDs Supported (${s.houseAccounts.length})</summary>
          <div class="setup-details-body">
            ${
              isAdmin
                ? `
              <form class="setup-form" data-form="create-house-account">
                <div class="setup-form-grid">
                  <label class="setup-field">
                    <span>Account Label</span>
                    <input class="text-input" name="label" required placeholder="Account A" />
                  </label>
                  <label class="setup-field">
                    <span>Account Username / ID</span>
                    <input class="text-input" name="houseUsername" required placeholder="account_id_1" />
                  </label>
                  <label class="setup-field">
                    <span>Role</span>
                    <select class="select-input" name="role">
                      <option value="operator">operator</option>
                      <option value="auditor">auditor</option>
                      <option value="master_admin">master_admin</option>
                    </select>
                  </label>
                  <label class="setup-field">
                    <span>Currency</span>
                    <input class="text-input" name="currency" value="USD" maxlength="8" />
                  </label>
                  <label class="setup-field">
                    <span>Balance</span>
                    <input class="text-input" type="number" name="balance" min="0" step="any" value="0" />
                  </label>
                </div>
                <button type="submit" class="btn btn-outline btn-sm">Add Account</button>
              </form>
            `
                : ''
            }
            <div class="setup-table-wrap">
              <table class="setup-table">
                <thead><tr><th>Label</th><th>Account ID</th><th>Role</th><th>Currency</th><th>Balance</th><th>Status</th><th>Action</th></tr></thead>
                <tbody>
                  ${
                    s.houseAccounts.length === 0
                      ? '<tr><td colspan="7">No accounts added yet.</td></tr>'
                      : s.houseAccounts
                          .map(
                            (acc) => `
                      <tr>
                        <td>${esc(acc.label)}</td>
                        <td>${esc(acc.houseUsername)}</td>
                        <td>${esc(acc.role)}</td>
                        <td>${esc(acc.currency)}</td>
                        <td>${esc(formatNum(acc.balance))}</td>
                        <td>${acc.active ? 'Active' : 'Disabled'}</td>
                        <td>
                          <button type="button" class="btn btn-outline btn-xs" data-toggle-house="${acc.id}" data-next-active="${!acc.active}">
                            ${acc.active ? 'Disable' : 'Enable'}
                          </button>
                        </td>
                      </tr>
                    `
                          )
                          .join('')
                  }
                </tbody>
              </table>
            </div>
          </div>
        </details>

        <details class="setup-details">
          <summary>Recent Login History (${s.loginHistory.length})</summary>
          <div class="setup-details-body">
            <div class="setup-table-wrap">
              <table class="setup-table">
                <thead><tr><th>Time</th><th>User</th><th>Result</th><th>Detail</th></tr></thead>
                <tbody>
                  ${s.loginHistory
                    .slice(0, 12)
                    .map(
                      (row) => `
                    <tr>
                      <td>${esc(row.createdAt.slice(0, 19).replace('T', ' '))}</td>
                      <td>${esc(row.username)}</td>
                      <td>${row.success ? 'OK' : 'Failed'}</td>
                      <td>${esc(row.reason)}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        </details>
      </div>
    `;
  }

  function renderStep2(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to configure website credentials.</p>';
    }
    const c = s.connection;
    return `
      <form class="setup-form" data-form="connection">
        <p class="setup-help">House / Site Username &amp; Password are <strong>OPTIONAL</strong> — leave blank to run with Website Link + Customer login only. (यदि साइट सर्वर-साइड जाँच पर HTTP 403 दे, तो <strong>Live / Import</strong> टैब के Userscript / Bookmarklet से अपने ब्राउज़र के ज़रिए जोड़ें।)</p>
        <div class="setup-form-grid">
          <label class="setup-field">
            <span>Website URL</span>
            <input class="text-input" name="siteUrl" type="url" required value="${esc(c.siteUrl || DEFAULT_SITE_ORIGIN)}" placeholder="${DEFAULT_SITE_ORIGIN}" />
          </label>
          <label class="setup-field">
            <span>House / Site Username (optional) ${c.hasHouseUsername ? '(saved encrypted)' : ''}</span>
            <input class="text-input" name="houseUsername" autocomplete="off" placeholder="${c.hasHouseUsername ? 'Leave blank to keep stored' : 'Optional — leave blank if using Customer login'}" />
          </label>
          <label class="setup-field">
            <span>House / Site Password (optional) ${c.hasHousePassword ? '(saved encrypted)' : ''}</span>
            <input class="text-input" type="password" name="housePassword" autocomplete="new-password" placeholder="${c.hasHousePassword ? '•••••••• (saved encrypted)' : 'Optional'}" />
          </label>
          <label class="setup-field">
            <span>Admin Panel Login URL (optional)</span>
            <input class="text-input" name="adminLoginUrl" type="url" value="${esc(c.adminLoginUrl)}" placeholder="https://admin.example.com/login" />
          </label>
          <label class="setup-field">
            <span>Admin Username (optional)</span>
            <input class="text-input" name="adminUsername" autocomplete="off" placeholder="${c.hasAdminCredentials ? 'Saved encrypted' : 'Optional'}" />
          </label>
          <label class="setup-field">
            <span>Admin Password (optional)</span>
            <input class="text-input" type="password" name="adminPassword" autocomplete="new-password" placeholder="${c.hasAdminCredentials ? '••••••••' : 'Optional'}" />
          </label>
          <label class="setup-field">
            <span>API Key (optional) ${c.hasApiKey ? '(saved encrypted)' : ''}</span>
            <input class="text-input" type="password" name="apiKey" autocomplete="off" placeholder="${c.hasApiKey ? '•••••••• (saved encrypted)' : 'Optional bearer/X-API-Key'}" />
          </label>
        </div>
        <div class="setup-actions-row">
          <button type="submit" class="btn btn-accent" ${busy ? 'disabled' : ''}>Connect</button>
          <button type="button" class="btn btn-outline" data-action="open-live-linked-tab" ${busy ? 'disabled' : ''}>Open via Browser Bridge (Linked Tab)</button>
          <button type="button" class="btn btn-outline" data-action="test-connection" ${busy ? 'disabled' : ''}>Test connection</button>
          <button type="button" class="btn btn-danger" data-action="disconnect-site" ${busy ? 'disabled' : ''}>Disconnect</button>
        </div>
      </form>
    `;
  }

  function renderStep3(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to run read-only API discovery.</p>';
    }
    const d = s.discovery;
    return `
      <div class="setup-stack">
        <div class="setup-actions-row">
          <button type="button" class="btn btn-accent" data-action="auto-detect-api" ${busy ? 'disabled' : ''}>Auto-detect API</button>
          <button type="button" class="btn btn-outline" data-action="verify-discovery" ${busy ? 'disabled' : ''}>Verify 5 Polls (Read-Only)</button>
        </div>

        <form class="setup-form" data-form="save-mapping">
          <p class="setup-help">Read-only discovery never places a bet. Edit endpoints or JSON dot-paths if needed and click Save &amp; Verify:</p>
          <div class="setup-form-grid">
            <label class="setup-field"><span>Totals URL (GET)</span><input class="text-input" name="totalsUrl" value="${esc(d.endpoints.totalsUrl)}" /></label>
            <label class="setup-field"><span>Round URL (GET)</span><input class="text-input" name="roundUrl" value="${esc(d.endpoints.roundUrl)}" /></label>
            <label class="setup-field"><span>Balance URL (GET)</span><input class="text-input" name="balanceUrl" value="${esc(d.endpoints.balanceUrl)}" /></label>
            <label class="setup-field"><span>Bet Submit URL (POST)</span><input class="text-input" name="betUrl" value="${esc(d.endpoints.betUrl)}" /></label>
            <label class="setup-field"><span>WebSocket / Socket.IO URL</span><input class="text-input" name="wsUrl" value="${esc(d.endpoints.wsUrl)}" /></label>
          </div>
          <div class="setup-table-wrap">
            <table class="setup-table">
              <thead><tr><th>Field</th><th>JSON Path</th><th>Confidence</th></tr></thead>
              <tbody>
                ${(
                  [
                    ['roundId', 'Round ID'],
                    ['timer', 'Timer'],
                    ['dragonTotal', 'Dragon Total'],
                    ['tigerTotal', 'Tiger Total'],
                    ['tieTotal', 'Tie Total'],
                    ['balance', 'Balance'],
                    ['betSide', 'Bet Side Key'],
                    ['betAmount', 'Bet Amount Key'],
                  ] as const
                )
                  .map(
                    ([key, label]) => `
                  <tr>
                    <td>${esc(label)}</td>
                    <td><input class="text-input text-input-sm" name="map_${key}" value="${esc(d.fieldMapping[key])}" /></td>
                    <td><span class="setup-pill ${d.confidence[key] === 'high' ? 'is-ok' : d.confidence[key] === 'unmapped' ? 'is-idle' : 'is-pending'}">${esc(d.confidence[key])}</span></td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
          <div class="setup-actions-row">
            <button type="submit" class="btn btn-outline btn-sm" ${busy ? 'disabled' : ''}>Save Mapping &amp; Verify</button>
          </div>
        </form>

        ${
          d.pollSamples.length > 0
            ? `
          <details class="setup-details" open>
            <summary>5-Poll Verification Samples (${d.pollSamples.length})</summary>
            <div class="setup-details-body">
              <div class="setup-table-wrap">
                <table class="setup-table">
                  <thead><tr><th>#</th><th>Round</th><th>Timer</th><th>Dragon</th><th>Tiger</th><th>Tie</th><th>Status</th></tr></thead>
                  <tbody>
                    ${d.pollSamples
                      .map(
                        (p, idx) => `
                      <tr>
                        <td>${idx + 1}</td>
                        <td>${esc(p.roundId ?? '—')}</td>
                        <td>${p.timer === null ? '—' : esc(p.timer)}</td>
                        <td>${esc(formatNum(p.dragonTotal))}</td>
                        <td>${esc(formatNum(p.tigerTotal))}</td>
                        <td>${esc(formatNum(p.tieTotal))}</td>
                        <td>${esc(p.note)}</td>
                      </tr>
                    `
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        `
            : ''
        }

        <div class="setup-fallback-grid">
          <form class="setup-form setup-box" data-form="capture-network">
            <label class="setup-field">
              <span>Fallback 1: Paste request copied from browser Network tab</span>
              <textarea class="import-textarea" name="snippet" rows="3" placeholder="Paste fetch('https://...') or cURL command (auth tokens are stripped)"></textarea>
            </label>
            <button type="submit" class="btn btn-outline btn-sm" ${busy ? 'disabled' : ''}>Parse &amp; Apply Request</button>
          </form>

          <form class="setup-form setup-box" data-form="house-totals">
            <label class="setup-field">
              <span>Fallback 2: Direct totals endpoint</span>
              <input class="text-input" name="url" type="url" value="${esc(d.houseOnlyTotalsUrl)}" placeholder="https://site.example.com/api/totals" />
            </label>
            <button type="submit" class="btn btn-outline btn-sm" ${busy ? 'disabled' : ''}>Verify Totals Endpoint</button>
          </form>
        </div>
      </div>
    `;
  }

  function renderStep4(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to choose Bet Limit presets.</p>';
    }
    const b = s.settingsBundle;
    const presets: BetLimitPreset[] = ['200', '500', '1000', '2000', '5000', '10000', 'custom'];
    const isCustom = customPresetSelected || b.betLimitPreset === 'custom';

    return `
      <div class="setup-stack">
        <p class="setup-help">Rule enforced automatically: <strong>amount = min(difference, limit)</strong>. Tie bets are also capped by this limit.</p>
        <div class="setup-preset-grid">
          ${presets
            .map(
              (p) => `
            <button type="button" class="setup-preset-btn ${b.betLimitPreset === p && (!isCustom || p === 'custom') ? 'is-selected' : ''}" data-preset="${p}" ${busy ? 'disabled' : ''}>
              ${p === 'custom' ? 'Custom' : esc(p)}
            </button>
          `
            )
            .join('')}
        </div>
        ${
          isCustom
            ? `
          <form class="setup-inline-form" data-form="custom-preset">
            <input class="text-input" type="number" name="customLimit" min="1" step="1" value="${esc(b.betLimit)}" required />
            <button type="submit" class="btn btn-accent btn-sm" ${busy ? 'disabled' : ''}>Save Custom Limit</button>
          </form>
        `
            : ''
        }
        ${
          b.dailyLossWarning
            ? `<div class="setup-warn-box">${esc(b.dailyLossWarning)}</div>`
            : ''
        }
      </div>
    `;
  }

  function renderStep5(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to configure strategy and risk limits.</p>';
    }
    const cfg = s.settingsBundle.settings;
    return `
      <form class="setup-form" data-form="strategy-risk">
        <div class="setup-form-grid">
          <label class="setup-field">
            <span>Strategy</span>
            <select class="select-input" name="strategy">
              <option value="lowest" ${cfg.strategy === 'lowest' ? 'selected' : ''}>Lowest Side (follow smaller pool)</option>
              <option value="exposure" ${cfg.strategy === 'exposure' ? 'selected' : ''}>Exposure Hedge (balance payout risk)</option>
            </select>
            <small class="setup-field-help">Lowest bets on the smaller pool; Exposure hedges worst-case house payout.</small>
          </label>
          <label class="setup-field">
            <span>Difference Threshold</span>
            <input class="text-input" type="number" name="threshold" min="0" step="1" value="${esc(cfg.threshold)}" />
            <small class="setup-field-help">Minimum Dragon vs Tiger difference before placing an entry.</small>
          </label>
          <label class="setup-field">
            <span>Last N Seconds Window</span>
            <input class="text-input" type="number" name="lastNSeconds" min="1" max="60" value="${esc(cfg.lastNSeconds)}" />
            <small class="setup-field-help">Bot enters only when countdown timer is at or below this value.</small>
          </label>
          <label class="setup-field">
            <span>Max Entries Per Round</span>
            <input class="text-input" type="number" name="maxEntriesPerRound" min="1" max="20" value="${esc(cfg.maxEntriesPerRound)}" />
            <small class="setup-field-help">Prevents placing extra entries in the same round.</small>
          </label>
          <label class="setup-field">
            <span>Tie Bet Amount</span>
            <input class="text-input" type="number" name="tieBetAmount" min="0" value="${esc(cfg.tieBetAmount)}" />
            <small class="setup-field-help">Amount used when Dragon and Tiger pools are equal (if enabled).</small>
          </label>
          <label class="setup-field">
            <span>Max Tie Bet</span>
            <input class="text-input" type="number" name="maxTieBet" min="0" value="${esc(cfg.maxTieBet)}" />
            <small class="setup-field-help">Hard cap on any Tie entry.</small>
          </label>
          <label class="setup-field">
            <span>Payout Dragon / Tiger / Tie</span>
            <div class="setup-triple-inputs">
              <input class="text-input" type="number" step="0.1" name="payoutDragon" value="${esc(cfg.payoutDragon)}" aria-label="Dragon payout" />
              <input class="text-input" type="number" step="0.1" name="payoutTiger" value="${esc(cfg.payoutTiger)}" aria-label="Tiger payout" />
              <input class="text-input" type="number" step="0.1" name="payoutTie" value="${esc(cfg.payoutTie)}" aria-label="Tie payout" />
            </div>
            <small class="setup-field-help">Net payout multipliers used for exposure math.</small>
          </label>
          <label class="setup-field">
            <span>Max Amount Per Round</span>
            <input class="text-input" type="number" name="maxVpPerRound" min="1" value="${esc(cfg.maxVpPerRound)}" />
            <small class="setup-field-help">Maximum total entry allowed per round.</small>
          </label>
          <label class="setup-field">
            <span>Max Daily Loss</span>
            <input class="text-input" type="number" name="maxDailyLoss" min="0" value="${esc(cfg.maxDailyLoss)}" />
            <small class="setup-field-help">Stops bot automatically if daily loss reaches this cap.</small>
          </label>
          <label class="setup-field">
            <span>Minimum Balance</span>
            <input class="text-input" type="number" name="minBalance" min="0" value="${esc(cfg.minBalance)}" />
            <small class="setup-field-help">Pauses new entries if house balance drops below this level.</small>
          </label>
          <label class="setup-field">
            <span>Exposure Threshold</span>
            <input class="text-input" type="number" name="exposureThreshold" min="0" value="${esc(cfg.exposureThreshold)}" />
            <small class="setup-field-help">Minimum house liability before Exposure Strategy triggers.</small>
          </label>
          <label class="setup-field">
            <span>Stale Data Limit (seconds)</span>
            <input class="text-input" type="number" name="staleDataSeconds" min="1" max="30" value="${esc(cfg.staleDataSeconds)}" />
            <small class="setup-field-help">Default 2s. Pauses entries if live totals feed lags behind.</small>
          </label>
        </div>
        <div class="setup-checks-row">
          <label class="setup-check"><input type="checkbox" name="tieBetOnEqual" ${cfg.tieBetOnEqual ? 'checked' : ''} /> <span>Bet on Tie when Dragon = Tiger</span></label>
          <label class="setup-check"><input type="checkbox" name="circuitBreakerEnabled" ${cfg.circuitBreakerEnabled ? 'checked' : ''} /> <span>Enable Daily Loss Circuit Breaker</span></label>
          <label class="setup-check"><input type="checkbox" name="duplicateEntryProtection" ${cfg.duplicateEntryProtection ? 'checked' : ''} /> <span>Duplicate-entry protection</span></label>
        </div>
        <div class="setup-actions-row">
          <button type="submit" class="btn btn-accent" ${busy ? 'disabled' : ''}>Save Settings</button>
          <button type="button" class="btn btn-outline" data-action="reset-safe-defaults" ${busy ? 'disabled' : ''}>Reset to safe defaults</button>
        </div>
      </form>
    `;
  }

  function renderStep6(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to run self-tests or dry runs.</p>';
    }
    const report = s.lastSelfTest;
    return `
      <div class="setup-stack">
        <div class="setup-actions-row">
          <button type="button" class="btn btn-accent" data-action="run-selftest" ${busy ? 'disabled' : ''}>Run full self-test</button>
          <label class="setup-check">
            <input type="checkbox" data-toggle-dry-run ${s.liveStrip.dryRun ? 'checked' : ''} ${busy ? 'disabled' : ''} />
            <span>Dry Run Mode (simulates entries locally without submitting live bets)</span>
          </label>
        </div>

        ${
          report
            ? `
          <div class="setup-box">
            <div class="setup-inline-bar">
              <strong>Self-Test Result (${esc(report.ranAt.slice(11, 19))} UTC)</strong>
              <span class="setup-pill ${report.overall === 'ok' ? 'is-ok' : 'is-failed'}">${report.overall === 'ok' ? 'PASS (0 bets placed)' : 'FAILED'}</span>
            </div>
            <ul class="setup-checklist">
              ${report.items
                .map(
                  (it) => `
                <li class="setup-checklist-item">
                  <span class="setup-pill ${it.status === 'pass' ? 'is-ok' : it.status === 'pending' ? 'is-pending' : 'is-failed'}">${esc(it.status.toUpperCase())}</span>
                  <span><strong>${esc(it.label)}:</strong> ${esc(it.detail)}</span>
                </li>
              `
                )
                .join('')}
            </ul>
          </div>
        `
            : ''
        }

        <div class="setup-box">
          <div class="setup-form-grid">
            <label class="setup-field">
              <span>Test Entry Side</span>
              <select class="select-input" data-test-entry-side>
                <option value="Dragon">Dragon</option>
                <option value="Tiger">Tiger</option>
                <option value="Tie">Tie</option>
              </select>
            </label>
            <label class="setup-field">
              <span>Test Entry Amount (capped by limit ${esc(s.settingsBundle.betLimit)})</span>
              <input class="text-input" type="number" data-test-entry-amount value="100" min="1" />
            </label>
          </div>
          <div class="setup-actions-row">
            <button type="button" class="btn btn-outline" data-action="open-test-entry" ${busy ? 'disabled' : ''}>Send test entry</button>
          </div>
          ${
            confirmTestEntryOpen
              ? `
            <div class="setup-confirm-box">
              <p>Confirm sending a <strong>${s.liveStrip.dryRun ? 'DRY RUN (simulated)' : 'LIVE'}</strong> test entry? Real server response will be shown and logged.</p>
              <div class="setup-actions-row">
                <button type="button" class="btn btn-accent btn-sm" data-action="confirm-test-entry" ${busy ? 'disabled' : ''}>Confirm Send Test Entry</button>
                <button type="button" class="btn btn-outline btn-sm" data-action="cancel-test-entry">Cancel</button>
              </div>
            </div>
          `
              : ''
          }
          ${
            lastTestEntryResponse
              ? `<p class="setup-help"><strong>Server Response:</strong> ${esc(lastTestEntryResponse)}</p>`
              : ''
          }
        </div>
      </div>
    `;
  }

  function renderStep7(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to control the bot.</p>';
    }
    const startDisabled = !s.startAllowed || busy;
    return `
      <div class="setup-stack">
        ${
          !s.startAllowed
            ? `<div class="setup-warn-box">Start Bot is locked until Steps 1–6 are OK. Currently blocking: <strong>Step ${esc(s.blockingStep)}</strong> — ${esc(s.blockingReason)}</div>`
            : ''
        }
        <div class="setup-actions-row">
          <button type="button" class="btn btn-outline" data-action="auto-connect" ${busy ? 'disabled' : ''}>Auto Connect</button>
          <button type="button" class="btn btn-accent" data-action="start-bot" ${startDisabled ? 'disabled' : ''} title="${s.startAllowed ? 'Start automated entries' : esc(s.blockingReason || 'Complete Steps 1-6 first')}">Start Bot</button>
          <button type="button" class="btn btn-outline" data-action="stop-bot" ${busy || !s.liveStrip.running ? 'disabled' : ''}>Stop Bot</button>
          <button type="button" class="btn btn-danger" data-action="kill-bot" ${busy ? 'disabled' : ''}>KILL BOT</button>
          <label class="setup-check">
            <input type="checkbox" data-toggle-override ${s.liveStrip.manualOverride ? 'checked' : ''} ${busy ? 'disabled' : ''} />
            <span>Manual Override</span>
          </label>
        </div>
      </div>
    `;
  }

  function renderStep8(s: SetupBootstrapState): string {
    if (!s.authenticated) {
      return '<p class="setup-help">Sign in at Step 1 to manage backups and exports.</p>';
    }
    return `
      <div class="setup-stack">
        <div class="setup-actions-row">
          <button type="button" class="btn btn-outline btn-sm" data-action="export-settings" ${busy ? 'disabled' : ''}>Export settings JSON (no passwords)</button>
          <button type="button" class="btn btn-outline btn-sm" data-action="export-audit-csv" ${busy ? 'disabled' : ''}>Download audit log CSV</button>
          <button type="button" class="btn btn-accent btn-sm" data-action="create-backup" ${busy ? 'disabled' : ''}>Backup database now</button>
        </div>

        <form class="setup-form setup-box" data-form="import-settings">
          <label class="setup-field">
            <span>Import settings JSON</span>
            <input class="text-input" type="file" accept="application/json,.json" data-import-file />
            <textarea class="import-textarea" name="jsonPayload" rows="3" placeholder="Or paste exported setup-settings.json here"></textarea>
          </label>
          <button type="submit" class="btn btn-outline btn-sm" ${busy ? 'disabled' : ''}>Import Settings</button>
        </form>

        <div class="setup-table-wrap">
          <table class="setup-table">
            <thead><tr><th>Backup ID</th><th>Created By</th><th>Created At</th><th>Action</th></tr></thead>
            <tbody>
              ${
                s.backups.length === 0
                  ? '<tr><td colspan="4">No backups created yet.</td></tr>'
                  : s.backups
                      .map(
                        (b) => `
                  <tr>
                    <td><code>${esc(b.id)}</code></td>
                    <td>${esc(b.createdBy)}</td>
                    <td>${esc(b.createdAt.slice(0, 19).replace('T', ' '))}</td>
                    <td>
                      ${
                        confirmRestoreId === b.id
                          ? `<button type="button" class="btn btn-danger btn-xs" data-confirm-restore="${esc(b.id)}">Confirm Restore</button>
                             <button type="button" class="btn btn-outline btn-xs" data-action="cancel-restore">Cancel</button>`
                          : `<button type="button" class="btn btn-outline btn-xs" data-restore-id="${esc(b.id)}">Restore</button>`
                      }
                    </td>
                  </tr>
                `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderStep9(s: SetupBootstrapState): string {
    return `
      <div class="setup-health-grid">
        ${s.deploymentHealth
          .map((item) => {
            const b = statusBadgeMeta(item.status);
            return `
            <div class="setup-deploy-item ${b.cls}">
              <div class="setup-deploy-top">
                <strong>${esc(item.label)}</strong>
                <span class="setup-pill ${b.cls}">${esc(b.label)}</span>
              </div>
              <p class="setup-step-desc">${esc(item.detail)}</p>
              ${
                item.instruction
                  ? item.status === 'ok'
                    ? `<p class="setup-warn-box">${esc(item.instruction)}</p>`
                    : `<p class="setup-help-xs">${esc(item.instruction)}</p>`
                  : ''
              }
            </div>
          `;
          })
          .join('')}
      </div>
    `;
  }

  function render(): void {
    if (!state) {
      container.innerHTML = `<div class="setup-center"><p class="setup-help">Loading Setup Center…</p></div>`;
      return;
    }

    const s = state;
    const pct = Math.round((s.completedCount / s.totalSteps) * 100);

    container.innerHTML = `
      <div class="setup-center">
        <div class="setup-top-head">
          <div>
            <h2 class="panel-title">Setup Center</h2>
            <p class="panel-sub">All account IDs supported uniformly with their active balance. Bot places entries based on totals and limits.</p>
          </div>
          <button type="button" class="btn btn-outline btn-sm" data-action="refresh-setup" ${busy ? 'disabled' : ''}>Refresh</button>
        </div>

        <div class="learn-item" data-setup-doctor-mount></div>

        <div class="setup-progress-box">
          <div class="setup-progress-top">
            <span><strong>Checklist Progress:</strong> ${s.completedCount} / ${s.totalSteps} steps complete</span>
            <span>${pct}%</span>
          </div>
          <div class="setup-progress-track">
            <div class="setup-progress-fill" data-progress-pct="${pct}"></div>
          </div>
        </div>

        <div class="setup-live-strip" data-setup-strip>
          ${renderLiveStripInner(s)}
        </div>

        <div data-setup-banner>
          ${renderBannerAndHandoffInner(s)}
        </div>

        ${
          s.authenticated && (s.user?.role === 'master_admin' || s.user?.role === 'operator')
            ? `
          <form class="setup-quickstart-box" data-form="quick-start">
            <div class="setup-inline-bar">
              <div>
                <strong>Quick Launch — Website Link Only (No House ID Needed)</strong>
                <p class="setup-help">Paste your website URL to auto-connect, verify read-only totals, run self-test, and start auto-betting on the lowest-load side right away.</p>
              </div>
              <span class="setup-pill ${s.liveStrip.running ? 'is-ok' : 'is-idle'}">${s.liveStrip.running ? 'AUTO-BET ACTIVE' : 'READY'}</span>
            </div>
            <div class="setup-form-grid">
              <label class="setup-field">
                <span>Website Link</span>
                <input class="text-input" type="url" name="siteUrl" required value="${esc(s.connection.siteUrl || DEFAULT_SITE_ORIGIN)}" placeholder="${DEFAULT_SITE_ORIGIN}" />
              </label>
              <label class="setup-field">
                <span>Bet Limit Preset</span>
                <select class="select-input" name="betLimitPreset">
                  ${(['200', '500', '1000', '2000', '5000', '10000'] as BetLimitPreset[])
                    .map(
                      (p) => `<option value="${p}" ${s.settingsBundle.betLimitPreset === p ? 'selected' : ''}>${p}</option>`
                    )
                    .join('')}
                </select>
              </label>
            </div>
            <div class="setup-actions-row">
              <label class="setup-check">
                <input type="checkbox" name="liveAutoBet" ${!s.liveStrip.dryRun ? 'checked' : ''} />
                <span>Live Auto-Bet (place real bets; uncheck for Dry Run)</span>
              </label>
              <button type="submit" class="btn btn-accent" ${busy ? 'disabled' : ''}>Connect &amp; Auto-Start Bot (No House ID Needed)</button>
              <button type="button" class="btn btn-outline" data-action="open-live-linked-tab" ${busy ? 'disabled' : ''}>Open via Browser Bridge (Linked Tab)</button>
            </div>
          </form>
        `
            : ''
        }

        <div class="setup-checklist-col">
          ${renderStepCardShell(1, 'Customer ID & admin login, 2FA, roles, and configured accounts.', renderStep1(s), s)}
          ${renderStepCardShell(2, 'Website URL (House ID & password are optional — never shown again).', renderStep2(s), s)}
          ${renderStepCardShell(3, 'Read-only API endpoint discovery, field mapping, and 5-poll verification.', renderStep3(s), s)}
          ${renderStepCardShell(4, 'Bet size presets enforcing amount = min(difference, limit).', renderStep4(s), s)}
          ${renderStepCardShell(5, 'Strategy parameters, daily loss guardrails, and stale-data protection.', renderStep5(s), s)}
          ${renderStepCardShell(6, 'Read-only self-test, Dry Run toggle, and confirmed test entry.', renderStep6(s), s)}
          ${renderStepCardShell(7, 'Gated bot start/stop, emergency KILL BOT, and manual override.', renderStep7(s), s)}
          ${renderStepCardShell(8, 'Settings JSON export/import, audit CSV download, and DB backup/restore.', renderStep8(s), s)}
          ${renderStepCardShell(9, 'Read-only server HTTPS, database, encryption, origin, cookie, and WebSocket checks.', renderStep9(s), s)}
        </div>
      </div>
    `;

    const fill = container.querySelector<HTMLElement>('.setup-progress-fill');
    if (fill) fill.style.width = `${pct}%`;
    setupDoctor.renderTo(container.querySelector('[data-setup-doctor-mount]')!);
  }

  // Event delegation on container
  container.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const btn = target.closest<HTMLElement>(
      '[data-action], [data-test-step], [data-preset], [data-toggle-user], [data-reset-user-2fa], [data-toggle-house], [data-restore-id], [data-confirm-restore]'
    );
    if (!btn) return;

    const testStepNum = btn.getAttribute('data-test-step');
    if (testStepNum) {
      const step = Number(testStepNum);
      void runAction(async () => {
        const res = await client.testStep(step);
        return res.state;
      }, `Tested Step ${step}.`);
      return;
    }

    const preset = btn.getAttribute('data-preset') as BetLimitPreset | null;
    if (preset) {
      if (preset === 'custom') {
        customPresetSelected = true;
        render();
        return;
      }
      customPresetSelected = false;
      void runAction(
        () => client.savePreset(preset),
        `Bet limit preset saved (${preset}).`
      );
      return;
    }

    const toggleUserId = btn.getAttribute('data-toggle-user');
    if (toggleUserId) {
      const nextDisabled = btn.getAttribute('data-next-disabled') === 'true';
      void runAction(
        () => client.toggleUser(Number(toggleUserId), nextDisabled),
        nextDisabled ? 'User disabled.' : 'User enabled.'
      );
      return;
    }

    const reset2faUserId = btn.getAttribute('data-reset-user-2fa');
    if (reset2faUserId) {
      confirmReset2faUserId = Number(reset2faUserId);
      render();
      return;
    }

    const toggleHouseId = btn.getAttribute('data-toggle-house');
    if (toggleHouseId) {
      const nextActive = btn.getAttribute('data-next-active') === 'true';
      void runAction(
        () => client.toggleHouseAccount(Number(toggleHouseId), nextActive),
        nextActive ? 'House account enabled.' : 'House account disabled.'
      );
      return;
    }

    const restoreId = btn.getAttribute('data-restore-id');
    if (restoreId) {
      confirmRestoreId = restoreId;
      render();
      return;
    }

    const confirmRestore = btn.getAttribute('data-confirm-restore');
    if (confirmRestore) {
      confirmRestoreId = null;
      void runAction(
        () => client.restoreBackup(confirmRestore),
        `Restored database snapshot ${confirmRestore}.`
      );
      return;
    }

    const action = btn.getAttribute('data-action');
    if (!action) return;

    if (action === 'refresh-setup') {
      void loadBootstrap();
    } else if (action === 'logout') {
      pendingTotpSetup = null;
      totpRequiredOnLogin = false;
      confirmReset2faUserId = null;
      void runAction(() => client.logout(), 'Signed out.');
    } else if (action === 'cancel-reset-user-2fa') {
      confirmReset2faUserId = null;
      render();
    } else if (action === 'begin-2fa') {
      void runAction(async () => {
        const res = await client.begin2FA();
        pendingTotpSetup = {secret: res.secret, otpauthUri: res.otpauthUri};
      }, '2FA setup secret generated. Enter the 6-digit code to activate.');
    } else if (action === 'test-connection') {
      void runAction(() => client.testConnection(), 'Connection test succeeded.');
    } else if (action === 'disconnect-site') {
      void runAction(() => client.disconnectSite(), 'Disconnected and cleared stored credentials.');
    } else if (action === 'auto-detect-api') {
      void runAction(() => client.autoDetectApi(), 'Read-only API auto-detection completed.');
    } else if (action === 'verify-discovery') {
      void runAction(() => client.verifyDiscovery(), '5-poll verification completed.');
    } else if (action === 'reset-safe-defaults') {
      void runAction(() => client.resetSettings(), 'Settings reset to safe defaults.');
    } else if (action === 'run-selftest') {
      void runAction(() => client.runSelfTest(), 'Full self-test completed (0 bets placed).');
    } else if (action === 'open-test-entry') {
      confirmTestEntryOpen = true;
      render();
    } else if (action === 'cancel-test-entry') {
      confirmTestEntryOpen = false;
      render();
    } else if (action === 'confirm-test-entry') {
      confirmTestEntryOpen = false;
      const side = (container.querySelector<HTMLSelectElement>('[data-test-entry-side]')?.value ??
        'Dragon') as 'Dragon' | 'Tiger' | 'Tie';
      const amount = Number(
        container.querySelector<HTMLInputElement>('[data-test-entry-amount]')?.value ?? 100
      );
      void runAction(async () => {
        const res = await client.sendTestEntry({side, amount, confirmed: true});
        lastTestEntryResponse = res.outcome.serverResponse;
        return res.state;
      }, 'Test entry processed.');
    } else if (action === 'auto-connect') {
      void runAction(() => client.autoConnect(), 'Auto Connect complete.');
    } else if (action === 'start-bot') {
      void runAction(() => client.startBot(), 'Bot started.');
    } else if (action === 'stop-bot') {
      void runAction(() => client.stopBot(), 'Bot stopped.');
    } else if (action === 'kill-bot') {
      void runAction(() => client.killBot(), 'Emergency KILL BOT triggered.');
    } else if (action === 'export-settings') {
      void runAction(async () => {
        await client.downloadSettingsJson();
      }, 'Settings JSON downloaded (passwords excluded).');
    } else if (action === 'export-audit-csv') {
      void runAction(async () => {
        await client.downloadAuditCsv();
      }, 'Audit log CSV downloaded.');
    } else if (action === 'create-backup') {
      void runAction(() => client.createBackup(), 'Database backup created.');
    } else if (action === 'cancel-restore') {
      confirmRestoreId = null;
      render();
    } else if (action === 'open-live-linked-tab' || action === 'open-live-bridge') {
      const quickUrl =
        container.querySelector<HTMLInputElement>('[data-form="quick-start"] input[name="siteUrl"]')?.value?.trim() || '';
      const step2Url =
        container.querySelector<HTMLInputElement>('[data-form="connection"] input[name="siteUrl"]')?.value?.trim() || '';
      const targetUrl = quickUrl || step2Url || state?.connection.siteUrl || DEFAULT_SITE_ORIGIN;
      opts?.onOpenLiveBridge?.(targetUrl, action === 'open-live-linked-tab');
    }
  });

  container.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.hasAttribute('data-toggle-dry-run')) {
      void runAction(
        () => client.setDryRun(target.checked),
        `Dry Run ${target.checked ? 'enabled' : 'disabled'}.`
      );
    } else if (target.hasAttribute('data-toggle-override')) {
      void runAction(
        () => client.setManualOverride(target.checked),
        `Manual Override ${target.checked ? 'enabled' : 'disabled'}.`
      );
    } else if (target.hasAttribute('data-import-file') && target.files?.[0]) {
      const file = target.files[0];
      void file.text().then((txt) => {
        const textarea = container.querySelector<HTMLTextAreaElement>(
          '[data-form="import-settings"] textarea[name="jsonPayload"]'
        );
        if (textarea) textarea.value = txt;
      });
    }
  });

  container.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const formName = form.getAttribute('data-form');
    if (!formName) return;
    const fd = new FormData(form);
    const val = (k: string) => String(fd.get(k) ?? '');

    if (formName === 'bootstrap-admin') {
      const siteUrl = val('siteUrl').trim();
      const setupToken = val('setupToken').trim();
      const pwInput = form.querySelector<HTMLInputElement>('input[name="password"]');
      const tokenInput = form.querySelector<HTMLInputElement>('input[name="setupToken"]');
      if (pwInput) pwInput.value = '';
      if (tokenInput) tokenInput.value = '';
      const liveAutoBet =
        form.querySelector<HTMLInputElement>('input[name="liveAutoBet"]')?.checked ?? true;
      void runAction(async () => {
        const next = await client.createMasterAdmin(val('username'), val('password'), {
          siteUrl: siteUrl || undefined,
          liveAutoBet,
          setupToken: setupToken || undefined,
        });
        if (next.quickStartError) {
          setBanner(
            'err',
            `Customer account created, but website auto-start paused: ${next.quickStartError}`
          );
        } else if (siteUrl) {
          setBanner(
            'ok',
            `Customer account created, website connected, and bot started (${next.liveStrip.dryRun ? 'Dry Run' : 'LIVE Auto-Bet'}).`
          );
        } else {
          setBanner('ok', 'Customer account (Master Admin) created and signed in.');
        }
        return next;
      });
    } else if (formName === 'login') {
      const siteUrl = val('siteUrl').trim();
      const liveAutoBet =
        form.querySelector<HTMLInputElement>('input[name="liveAutoBet"]')?.checked ?? true;
      void runAction(async () => {
        const next = await client.login(
          val('username'),
          val('password'),
          val('totpCode') || undefined,
          {siteUrl: siteUrl || undefined, liveAutoBet}
        );
        totpRequiredOnLogin = false;
        if (next.quickStartError) {
          setBanner('err', `Signed in, but website auto-start paused: ${next.quickStartError}`);
        } else if (siteUrl) {
          setBanner(
            'ok',
            `Signed in, website connected, and bot started (${next.liveStrip.dryRun ? 'Dry Run' : 'LIVE Auto-Bet'}).`
          );
        } else {
          setBanner('ok', 'Signed in.');
        }
        return next;
      });
    } else if (formName === 'quick-start') {
      const siteUrl = val('siteUrl').trim();
      const betLimitPreset = val('betLimitPreset') as BetLimitPreset;
      const liveAutoBet =
        form.querySelector<HTMLInputElement>('input[name="liveAutoBet"]')?.checked ?? true;
      void runAction(async () => {
        const next = await client.quickStart({
          siteUrl,
          betLimitPreset,
          liveAutoBet,
        });
        setBanner(
          'ok',
          `Connected to website and bot started (${next.liveStrip.dryRun ? 'Dry Run' : 'LIVE Auto-Bet'}).`
        );
        return next;
      });
    } else if (formName === 'change-password') {
      void runAction(async () => {
        const res = await client.changePassword(val('currentPassword'), val('newPassword'));
        return res.state;
      }, 'Password updated.');
    } else if (formName === 'confirm-2fa') {
      void runAction(async () => {
        const next = await client.confirm2FA(val('code'));
        pendingTotpSetup = null;
        return next;
      }, 'Two-factor authentication enabled.');
    } else if (formName === 'disable-2fa') {
      void runAction(() => client.disable2FA(val('password')), 'Two-factor authentication disabled.');
    } else if (formName === 'create-user') {
      void runAction(
        () =>
          client.createUser(
            val('username'),
            val('password'),
            val('role') as SetupUserRole
          ),
        'User created.'
      );
    } else if (formName === 'confirm-reset-user-2fa') {
      const targetUserId = Number(val('userId'));
      const adminPassword = val('password');
      const adminTotpCode = val('totpCode').trim();
      const pwInput = form.querySelector<HTMLInputElement>('input[name="password"]');
      const codeInput = form.querySelector<HTMLInputElement>('input[name="totpCode"]');
      if (pwInput) pwInput.value = '';
      if (codeInput) codeInput.value = '';
      void runAction(async () => {
        const next = await client.resetUser2FA(targetUserId, adminPassword, adminTotpCode);
        confirmReset2faUserId = null;
        return next;
      }, '2FA reset for user. Their active sessions were revoked.');
    } else if (formName === 'create-house-account') {
      void runAction(
        () =>
          client.createHouseAccount({
            label: val('label'),
            houseUsername: val('houseUsername'),
            role: val('role') as SetupUserRole,
            currency: val('currency') || 'USD',
            balance: Number(val('balance') || 0),
            notes: '',
          }),
        'Account added.'
      );
    } else if (formName === 'connection') {
      void runAction(
        () =>
          client.saveConnection({
            siteUrl: val('siteUrl'),
            houseUsername: val('houseUsername') || undefined,
            housePassword: val('housePassword') || undefined,
            adminLoginUrl: val('adminLoginUrl') || undefined,
            adminUsername: val('adminUsername') || undefined,
            adminPassword: val('adminPassword') || undefined,
            apiKey: val('apiKey') || undefined,
            connectNow: true,
          }),
        'Website connection verified and saved (credentials encrypted).'
      );
    } else if (formName === 'save-mapping') {
      void runAction(
        () =>
          client.saveDiscoveryMapping({
            endpoints: {
              totalsUrl: val('totalsUrl'),
              roundUrl: val('roundUrl'),
              balanceUrl: val('balanceUrl'),
              betUrl: val('betUrl'),
              wsUrl: val('wsUrl'),
            },
            fieldMapping: {
              roundId: val('map_roundId'),
              timer: val('map_timer'),
              dragonTotal: val('map_dragonTotal'),
              tigerTotal: val('map_tigerTotal'),
              tieTotal: val('map_tieTotal'),
              balance: val('map_balance'),
              betSide: val('map_betSide'),
              betAmount: val('map_betAmount'),
            },
            verifyAfterSave: true,
          }),
        'Mapping saved and verified.'
      );
    } else if (formName === 'capture-network') {
      void runAction(
        () => client.captureNetworkRequest(val('snippet')),
        'Network request parsed and applied.'
      );
    } else if (formName === 'house-totals') {
      void runAction(
        () => client.setHouseOnlyTotalsUrl(val('url')),
        'Direct totals endpoint verified.'
      );
    } else if (formName === 'custom-preset') {
      void runAction(
        () => client.savePreset('custom', Number(val('customLimit'))),
        'Custom bet limit saved.'
      );
    } else if (formName === 'strategy-risk') {
      const settings: Partial<SetupStrategyRiskSettings> = {
        strategy: val('strategy') as 'lowest' | 'exposure',
        threshold: Number(val('threshold')),
        lastNSeconds: Number(val('lastNSeconds')),
        maxEntriesPerRound: Number(val('maxEntriesPerRound')),
        tieBetAmount: Number(val('tieBetAmount')),
        maxTieBet: Number(val('maxTieBet')),
        payoutDragon: Number(val('payoutDragon')),
        payoutTiger: Number(val('payoutTiger')),
        payoutTie: Number(val('payoutTie')),
        maxVpPerRound: Number(val('maxVpPerRound')),
        maxDailyLoss: Number(val('maxDailyLoss')),
        minBalance: Number(val('minBalance')),
        exposureThreshold: Number(val('exposureThreshold')),
        staleDataSeconds: Number(val('staleDataSeconds')),
        tieBetOnEqual: form.querySelector<HTMLInputElement>('input[name="tieBetOnEqual"]')?.checked ?? false,
        circuitBreakerEnabled:
          form.querySelector<HTMLInputElement>('input[name="circuitBreakerEnabled"]')?.checked ?? true,
        duplicateEntryProtection:
          form.querySelector<HTMLInputElement>('input[name="duplicateEntryProtection"]')?.checked ?? true,
      };
      void runAction(() => client.saveSettings(settings), 'Strategy & risk settings saved.');
    } else if (formName === 'import-settings') {
      const raw = val('jsonPayload').trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        setBanner('err', 'Invalid JSON format for settings import.');
        render();
        return;
      }
      void runAction(() => client.importSettingsJson(parsed), 'Settings imported.');
    }
  });

  render();

  return {
    onActivated() {
      if (!initialized) {
        initialized = true;
      }
      void loadBootstrap();
    },
    ensureInitialized() {
      if (!initialized) {
        initialized = true;
        void loadBootstrap();
      }
    },
    updateLiveSnapshot(snap: SimulationSnapshot) {
      latestLiveSnap = snap;
      updateLiveStripDom();
      updateBannerDom();
      maybeSyncBridgeExposureToServer();
    },
    dispose() {
      client.disconnectSocket();
      setupDoctor.dispose();
    },
  };
}
