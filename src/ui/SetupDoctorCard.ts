import {decideBet} from '../engine/DragonTigerEngine.ts';
import type {SetupBootstrapState} from '../setup/types.ts';
import type {SimulationSnapshot} from '../types.ts';
import {SetupClient} from './setupClient.ts';

export interface SetupDoctorOptions {
  client?: SetupClient;
  getSnapshot: () => SimulationSnapshot;
  onOpenAIWithReport?: (reportText: string) => void;
  timerCheckDelayMs?: number;
}

export interface SetupDoctorController {
  renderTo: (container: HTMLElement) => void;
  runChecks: () => Promise<DoctorReport>;
  dispose: () => void;
}

export interface CheckResult {
  id: string;
  title: string;
  status: 'ok' | 'warn' | 'fail';
  reason: string;
  fix: string;
}

export interface DoctorReport {
  results: CheckResult[];
  okCount: number;
  totalCount: number;
  isReady: boolean;
  plainText: string;
  isSimulation?: boolean;
}

function getSupervisorState(): 'enabled' | 'disabled' {
  try {
    const storage =
      typeof localStorage !== 'undefined'
        ? localStorage
        : typeof window !== 'undefined'
        ? window.localStorage
        : undefined;
    if (!storage) return 'enabled';
    const raw = storage.getItem('hbb.supervisor.config');
    if (!raw) return 'enabled';
    const parsed = JSON.parse(raw) as {enabled?: boolean};
    return parsed.enabled === false ? 'disabled' : 'enabled';
  } catch {
    return 'enabled';
  }
}

export function createSetupDoctorCard(options: SetupDoctorOptions): SetupDoctorController {
  const client = options.client ?? new SetupClient();
  let latestReport: DoctorReport | null = null;
  let running = false;
  let mountedContainer: HTMLElement | null = null;
  let lastBootstrapState: SetupBootstrapState | null = null;

  const runChecks = async (): Promise<DoctorReport> => {
    running = true;
    if (mountedContainer) {
      const activeRunBtn = mountedContainer.querySelector<HTMLButtonElement>('[data-doc="runBtn"]');
      const activeRecheckBtn = mountedContainer.querySelector<HTMLButtonElement>('[data-doc="recheckBtn"]');
      if (activeRunBtn) {
        activeRunBtn.disabled = true;
        activeRunBtn.textContent = 'Checking...';
      }
      if (activeRecheckBtn) {
        activeRecheckBtn.disabled = true;
        activeRecheckBtn.textContent = 'Checking...';
      }
      renderDOM(mountedContainer);
    }

    const snap1 = options.getSnapshot();
    const timer1 = snap1.timeRemaining;
    const roundId1 = snap1.live?.externalRoundId || (snap1.mode === 'SIMULATION' ? String(snap1.roundId) : '');

    const delayMs = typeof options.timerCheckDelayMs === 'number' ? options.timerCheckDelayMs : 2000;

    // Fetch bootstrap state & healthz in parallel with the 2-second timer check wait
    let bootstrapState: SetupBootstrapState | null = null;
    let healthOk = false;
    try {
      const [bootRes, healthRes] = await Promise.all([
        client.bootstrap().catch(() => null),
        fetch('/healthz').catch(() => null),
        new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
      ]);
      bootstrapState = bootRes;
      lastBootstrapState = bootRes;
      if (healthRes && healthRes.ok) {
        const json = (await healthRes.json().catch(() => ({}))) as {status?: string};
        healthOk = json.status === 'ok';
      }
    } catch {
      healthOk = false;
    }

    const snap = options.getSnapshot();
    const timer2 = snap.timeRemaining;
    const roundId2 = snap.live?.externalRoundId || (snap.mode === 'SIMULATION' ? String(snap.roundId) : '');
    const roundId = roundId2 || roundId1;

    const results: CheckResult[] = [];

    // Check (a) Server Health
    results.push({
      id: 'server',
      title: '(a) Server Health',
      status: healthOk ? 'ok' : 'fail',
      reason: healthOk
        ? 'Server /healthz endpoint status ok hai.'
        : 'Server /healthz unreachable ya error.',
      fix: healthOk ? '' : 'Kya karein: Node server chalu hai ya nahi check karein (npm start).',
    });

    // Check (b) Login & 2FA
    const authed = Boolean(bootstrapState?.authenticated && bootstrapState.user);
    const role = bootstrapState?.user?.role || 'guest';
    const totpOn = Boolean(bootstrapState?.user?.totpEnabled);
    const require2fa = bootstrapState?.require2fa !== false;
    results.push({
      id: 'login',
      title: '(b) Login & 2FA State',
      status: authed ? 'ok' : 'fail',
      reason: authed
        ? `User authenticated (Role: ${role}, 2FA: ${totpOn ? 'ON' : 'OFF'}, REQUIRE_2FA: ${require2fa ? 'true' : 'false'}).`
        : 'User authenticated nahi hai.',
      fix: authed ? '' : 'Kya karein: Setup Center ya Home Login se sign in karein.',
    });

    // Check (c) Storage & Render Disk
    const diskWarn = bootstrapState?.ephemeralDiskWarning;
    results.push({
      id: 'storage',
      title: '(c) Storage & Render Disk',
      status: diskWarn ? 'warn' : 'ok',
      reason: diskWarn ? diskWarn : 'Storage safely configured hai (.agent-data persistent).',
      fix: diskWarn ? 'Kya karein: Render dashboard me Persistent Disk attach karein aur RENDER_DISK_MOUNTED=true set karein.' : '',
    });

    // Check (d) Site URL saved
    const siteUrl = snap.live?.origin || bootstrapState?.connection.siteUrl || '';
    const isHttps = siteUrl.startsWith('https://');
    results.push({
      id: 'siteUrl',
      title: '(d) Site URL Saved',
      status: isHttps ? 'ok' : siteUrl ? 'warn' : 'fail',
      reason: isHttps
        ? `Saved site origin: ${siteUrl} (HTTPS valid).`
        : siteUrl
        ? `Site origin "${siteUrl}" HTTPS nahi hai.`
        : 'Site origin set nahi hai.',
      fix: isHttps ? '' : 'Kya karein: Live tab me HTTPS site origin daal kar Lock Origin karein.',
    });

    // Check (e) Userscript installed (handshake within 60s)
    if (snap.mode === 'SIMULATION') {
      results.push({
        id: 'userscript',
        title: '(e) Userscript Handshake',
        status: 'warn',
        reason: 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.',
        fix: '',
      });
    } else {
      const lastMsg = snap.live?.lastMessageAt || 0;
      const handshakeOk = lastMsg > 0 && Date.now() - lastMsg < 60000;
      results.push({
        id: 'userscript',
        title: '(e) Userscript Handshake',
        status: handshakeOk ? 'ok' : 'fail',
        reason: handshakeOk
          ? 'Userscript se handshake / ping mil chuka hai.'
          : 'Tampermonkey me script install karein aur Linked Tab se dt20 table kholein.',
        fix: handshakeOk ? '' : 'Kya karein: Tampermonkey me script install karein aur Linked Tab se dt20 table kholein.',
      });
    }

    // Check (f) Origin lock
    const originLocked = Boolean(snap.live?.originValid && snap.live?.origin && snap.live.origin !== '*');
    results.push({
      id: 'originLock',
      title: '(f) Origin Lock',
      status: originLocked ? 'ok' : 'fail',
      reason: originLocked
        ? `Origin verified aur locked hai: ${snap.live?.origin} (never '*').`
        : 'Origin lock active nahi hai.',
      fix: originLocked ? '' : 'Kya karein: Exact site origin lock karein.',
    });

    // Check (g) Live data fresh (<5s)
    if (snap.mode === 'SIMULATION') {
      results.push({
        id: 'freshness',
        title: '(g) Live Data Freshness',
        status: 'warn',
        reason: 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.',
        fix: '',
      });
    } else {
      const lastMsg = snap.live?.lastMessageAt || 0;
      const fresh = !snap.live?.stale && lastMsg > 0 && (Date.now() - lastMsg < 5000 || (snap.live?.lastMessageAgeSec !== null && (snap.live?.lastMessageAgeSec ?? 99) <= 5));
      results.push({
        id: 'freshness',
        title: '(g) Live Data Freshness',
        status: fresh ? 'ok' : 'warn',
        reason: fresh
          ? 'Live data fresh hai (<5s).'
          : 'Live data stale hai (>5s se purana).',
        fix: fresh ? '' : 'Kya karein: Game table active rakhein taaki live feed regular aati rahe.',
      });
    }

    // Check (h) Round & Timer
    if (snap.mode === 'SIMULATION') {
      results.push({
        id: 'roundTimer',
        title: '(h) Round & Timer',
        status: 'warn',
        reason: 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.',
        fix: '',
      });
    } else {
      const isLivePlaceholder = snap.mode === 'LIVE' && (roundId === 'LIVE-1' || snap.live?.externalRoundId === 'LIVE-1' || String(snap.roundId) === 'LIVE-1');
      const hasRoundId = Boolean(roundId && roundId !== '-' && !isLivePlaceholder);
      const timerChanged = Number.isFinite(timer1) && Number.isFinite(timer2) && timer1 !== timer2;

      if (!hasRoundId || !Number.isFinite(timer2) || timer2 < 0) {
        results.push({
          id: 'roundTimer',
          title: '(h) Round & Timer',
          status: 'warn',
          reason: 'Round ID ya timer read nahi ho raha.',
          fix: 'Kya karein: Table par active betting round start hone ka wait karein.',
        });
      } else if (!timerChanged) {
        results.push({
          id: 'roundTimer',
          title: '(h) Round & Timer',
          status: 'warn',
          reason: 'Timer atka hua hai — site tab active rakhein',
          fix: 'Kya karein: Site tab active rakhein taaki timer update hota rahe.',
        });
      } else {
        results.push({
          id: 'roundTimer',
          title: '(h) Round & Timer',
          status: 'ok',
          reason: `Round ${roundId}, Timer ${timer2}s active read ho raha hai.`,
          fix: '',
        });
      }
    }

    const d = snap.playerStakes.Dragon;
    const t = snap.playerStakes.Tiger;
    const tie = snap.playerStakes.Tie;
    const balance = snap.botBalance;
    const minBal = snap.settings.safety.minBalance;

    // Check (i) Totals
    if (snap.mode === 'SIMULATION') {
      results.push({
        id: 'totals',
        title: '(i) Totals Read',
        status: 'warn',
        reason: 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.',
        fix: '',
      });
    } else {
      const hasTotals = Number.isFinite(d) && Number.isFinite(t) && (d > 0 || t > 0 || tie > 0);
      results.push({
        id: 'totals',
        title: '(i) Totals Read',
        status: hasTotals ? 'ok' : 'warn',
        reason: hasTotals
          ? `Dragon: ${d}, Tiger: ${t}, Tie: ${tie} totals read ho rahe hain.`
          : 'Abhi table par bet nahi hai (totals 0 hain).',
        fix: hasTotals ? '' : 'Kya karein: Table par player bets aane dein.',
      });
    }

    // Check (j) Balance
    if (snap.mode === 'SIMULATION') {
      results.push({
        id: 'balance',
        title: '(j) Balance vs minBalance',
        status: 'warn',
        reason: 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.',
        fix: '',
      });
    } else {
      const balanceOk = Number.isFinite(balance) && balance >= minBal;
      results.push({
        id: 'balance',
        title: '(j) Balance vs minBalance',
        status: balanceOk ? 'ok' : 'fail',
        reason: balanceOk
          ? `Balance (${balance.toLocaleString()}) minBalance (${minBal}) se upar hai.`
          : `Balance (${balance.toLocaleString()}) minBalance (${minBal}) se kam hai.`,
        fix: balanceOk ? '' : 'Kya karein: Balance badhayein ya minBalance limit adjust karein.',
      });
    }

    // Check (k) Main bet selectors
    if (snap.mode === 'SIMULATION') {
      results.push({
        id: 'selectors',
        title: '(k) Main Bet Selectors',
        status: 'warn',
        reason: 'Simulation mode — ye check sirf Live mode me hota hai. Upar Live dabayein.',
        fix: '',
      });
    } else {
      const autoReport = snap.live?.autoSetupReport;
      const missing = autoReport?.missing || [];
      const mainFound = autoReport?.mainFound;
      const missingMain: string[] = [];
      if (mainFound) {
        if (!mainFound.dragonBtn) missingMain.push('Dragon button');
        if (!mainFound.tigerBtn) missingMain.push('Tiger button');
        if (!mainFound.tieBtn) missingMain.push('Tie button');
        if (!mainFound.chips && !mainFound.amountInput) missingMain.push('Chips/Amount selector');
      }
      const selectorsOk = Boolean(autoReport) && missingMain.length === 0 && missing.length === 0;
      results.push({
        id: 'selectors',
        title: '(k) Main Bet Selectors',
        status: selectorsOk ? 'ok' : 'warn',
        reason: selectorsOk
          ? 'Dragon/Tiger/Tie bet buttons aur chip selector autoSetup se detect ho gaye.'
          : `Missing selectors: ${missingMain.concat(missing).join(', ') || 'report pending'}.`,
        fix: selectorsOk ? '' : 'Kya karein: Game table par Auto-Setup dobara run karein ya selectors configure karein.',
      });
    }

    // Check (l) Side bets
    results.push({
      id: 'sideBets',
      title: '(l) Side Bets Status',
      status: 'warn',
      reason: 'unverified — live side-bets disabled',
      fix: 'Kya karein: Side-bet selectors verify hone tak simulation mode me test karein (expected warning).',
    });

    // Check (m) Bot decision dry check
    let decisionReason = 'Bot is round me koi bet nahi lagata (conditions met nahi).';
    try {
      const decision = decideBet(
        {Dragon: d, Tiger: t, Tie: tie},
        snap.settings,
        balance
      );
      if (decision && decision.side && decision.amount > 0) {
        decisionReason = `Bot is round me ${decision.side} par ${decision.amount} lagata`;
      } else if (decision && decision.reason) {
        decisionReason = `Bot decision: ${decision.reason}`;
      }
    } catch {
      decisionReason = 'Bot decision evaluation error.';
    }
    results.push({
      id: 'decision',
      title: '(m) Bot Decision Dry Check',
      status: 'ok',
      reason: decisionReason,
      fix: '',
    });

    // Check (n) Safety
    const isSim = snap.mode === 'SIMULATION';
    const dryRunSafe = isSim ? true : Boolean(snap.live?.dryRun);
    const dryRunText = isSim
      ? 'Simulation (no real bets)'
      : snap.live?.dryRun
      ? 'ON (Safe)'
      : 'OFF (LIVE)';
    const killed = snap.killEngaged;
    const supervisorState = getSupervisorState();
    const safetyOk = dryRunSafe && !killed;
    results.push({
      id: 'safety',
      title: '(n) Safety Status',
      status: safetyOk ? 'ok' : 'fail',
      reason: `Dry-Run: ${dryRunText}, maxBetPerRound: ${snap.settings.safety.maxBetPerRound}, maxDailyLoss: ${snap.settings.safety.maxDailyLoss}, minBalance: ${minBal}, KILL: ${killed ? 'ENGAGED' : 'OFF'}, Supervisor: ${supervisorState}.`,
      fix: safetyOk ? '' : 'Kya karein: Safety settings review karein aur Dry-Run ON rakhein.',
    });

    // Check (o) Idle logout
    results.push({
      id: 'idleLogout',
      title: '(o) Idle Logout Warning',
      status: 'warn',
      reason: '30-minute idle auto-logout stops the bot if no user activity occurs.',
      fix: 'Kya karein: Desk par regular activity rakhein ya warning aane par Stay signed in dabayein.',
    });

    // Compute readiness (a-k and n must be 'ok')
    const blockingIds = ['server', 'login', 'storage', 'siteUrl', 'userscript', 'originLock', 'freshness', 'roundTimer', 'totals', 'balance', 'selectors', 'safety'];
    const okCount = results.filter((r) => r.status === 'ok').length;
    const isReady = !isSim && blockingIds.every((id) => {
      const item = results.find((r) => r.id === id);
      return item?.status === 'ok';
    });

    const plainLines: string[] = [];
    plainLines.push('=== SETUP DOCTOR REPORT ===');
    if (isSim) {
      plainLines.push('Dashboard abhi SIMULATION mode me hai — ye report up365 ki nahi hai.');
    }
    results.forEach((r) => {
      const icon = r.status === 'ok' ? '✅' : r.status === 'warn' ? '⚠️' : '❌';
      plainLines.push(`${icon} ${r.title}: ${r.reason}`);
      if (r.fix) plainLines.push(`   ${r.fix}`);
    });
    plainLines.push('');
    plainLines.push(isReady ? `${okCount}/15 OK — Live ke liye taiyaar` : 'Live ke liye abhi taiyaar nahi — pehle ❌ wale theek karein');

    const plainText = plainLines.join('\n');
    latestReport = {
      results,
      okCount,
      totalCount: results.length,
      isReady,
      plainText,
      isSimulation: isSim,
    };
    running = false;
    if (mountedContainer) {
      renderDOM(mountedContainer);
    }
    return latestReport;
  };

  const renderDOM = (container: HTMLElement) => {
    mountedContainer = container;
    const rep = latestReport;

    container.innerHTML = `
      <div class="panel-card setup-doctor-card">
        <div class="panel-head">
          <div>
            <h3>🩺 Setup Doctor · Self-Check Agent</h3>
            <p class="panel-sub">15-point automated check for live readiness without placing any bets.</p>
          </div>
          <div class="control-cluster">
            <button type="button" class="btn btn-accent" data-doc="runBtn" ${running ? 'disabled' : ''}>
              ${running ? 'Checking...' : '🩺 Setup Doctor — Poora Check Karo'}
            </button>
          </div>
        </div>

        ${
          rep
            ? `
          ${
            rep.isSimulation
              ? `
          <div class="doctor-sim-banner text-red" style="color: #ef4444; font-weight: 700; margin-top: 12px; margin-bottom: 12px; padding: 10px 14px; background: rgba(239, 68, 68, 0.12); border: 1px solid #ef4444; border-radius: 8px;">
            ⚠️ Dashboard abhi SIMULATION mode me hai — ye report up365 ki nahi hai.
          </div>
          `
              : ''
          }
          <div class="doctor-summary-box ${rep.isReady ? 'state-ok' : 'state-warn'}">
            <strong>${rep.isReady ? `${rep.okCount}/15 OK — Live ke liye taiyaar` : 'Live ke liye abhi taiyaar nahi — pehle ❌ wale theek karein'}</strong>
          </div>

          <div class="doctor-results-list">
            ${rep.results
              .map((r) => {
                const badge =
                  r.status === 'ok'
                    ? '<span class="badge badge-betting">✅ OK</span>'
                    : r.status === 'warn'
                    ? '<span class="badge badge-conn-idle" style="color:#fcd34d;">⚠️ Warning</span>'
                    : '<span class="badge badge-conn-idle" style="color:#f87171;">❌ Fail</span>';
                return `
                <div class="doctor-item">
                  <div class="doctor-item-head">
                    <strong>${r.title}</strong>
                    ${badge}
                  </div>
                  <p class="doctor-reason">${r.reason}</p>
                  ${r.fix ? `<p class="doctor-fix text-red">${r.fix}</p>` : ''}
                </div>
              `;
              })
              .join('')}
          </div>

          <div class="control-cluster" style="margin-top:16px;">
            <button type="button" class="btn btn-outline" data-doc="recheckBtn" ${running ? 'disabled' : ''}>
              ${running ? 'Checking...' : 'Dobara check karo'}
            </button>
            <button type="button" class="btn btn-tie" data-doc="copyBtn">Report copy karo</button>
            ${
              lastBootstrapState?.aiAvailable
                ? `<button type="button" class="btn btn-accent" data-doc="aiBtn">🤖 AI se samjhao</button>`
                : ''
            }
          </div>
        `
            : `
          <div class="state-box" style="margin-top:12px;">
            <p class="panel-sub">Click above to run all 15 system and connection checks instantly.</p>
          </div>
        `
        }
      </div>
    `;

    const runBtn = container.querySelector('[data-doc="runBtn"]');
    const recheckBtn = container.querySelector('[data-doc="recheckBtn"]');
    const copyBtn = container.querySelector('[data-doc="copyBtn"]');
    const aiBtn = container.querySelector('[data-doc="aiBtn"]');

    const triggerRun = () => {
      void runChecks();
    };

    runBtn?.addEventListener('click', triggerRun);
    recheckBtn?.addEventListener('click', triggerRun);

    copyBtn?.addEventListener('click', () => {
      if (!latestReport) return;
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (nav?.clipboard?.writeText) {
        void nav.clipboard.writeText(latestReport.plainText).then(() => {
          copyBtn.textContent = 'Copied!';
          setTimeout(() => {
            copyBtn.textContent = 'Report copy karo';
          }, 2000);
        });
      }
    });

    aiBtn?.addEventListener('click', () => {
      if (!latestReport) return;
      options.onOpenAIWithReport?.(latestReport.plainText);
    });
  };

  return {
    renderTo: (container: HTMLElement) => {
      renderDOM(container);
    },
    runChecks,
    dispose: () => {
      mountedContainer = null;
    },
  };
}
