import {
  hasVerifiedLiveSideBetSelectors,
  LIVE_SIDE_BET_UNVERIFIED_WARNING,
} from '../config/sideBetSelectors.ts';
import {
  normalizeOrigin,
  type DragonTigerEngine,
} from '../engine/DragonTigerEngine.ts';
import type {SimulationSnapshot} from '../types.ts';
import {openConfirmDialog} from './Dialog.ts';
import {createAutoSetupCard} from './AutoSetupCard.ts';
import {createEmbedKitCard} from './EmbedKitCard.ts';
import {createLiveSetupWizard} from './LiveSetupWizard.ts';
import {createMobileUserscriptCard} from './MobileUserscriptCard.ts';
import {createSelfTestFeedCard} from './SelfTestFeedCard.ts';
import {createSetupHealthCard} from './SetupHealthCard.ts';
import {createSetupDoctorCard} from './SetupDoctorCard.ts';
import {createSettingTooltip, wireTooltips} from './Tooltip.ts';

export interface LiveBridgeController {
  update: (snap: SimulationSnapshot, dryRunGuard: boolean) => void;
  focusSiteOrigin: (origin: string, openLinkedTab?: boolean) => boolean;
  dispose: () => void;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function createLiveBridgePanel(
  container: HTMLElement,
  engine: DragonTigerEngine,
  onSetDryRunGuard: (enabled: boolean) => void,
  onUserLiveCommand?: (type: 'start' | 'stop') => void,
  onOpenAIWithReport?: (reportText: string) => void
): LiveBridgeController {
  container.innerHTML = `
    <div class="panel-head">
      <h2>Live Userscript Bridge &amp; Manual Import</h2>
      <div class="control-cluster">
        <span class="badge badge-conn-idle" data-lb="connBadge">Origin not locked</span>
        <span class="badge badge-conn-idle" data-lb="sideBetBadge">${hasVerifiedLiveSideBetSelectors() ? 'Side bets: 0/35 detected' : LIVE_SIDE_BET_UNVERIFIED_WARNING}</span>
        <span class="panel-sub" data-lb="statusText">Awaiting userscript feed</span>
      </div>
    </div>
    ${!hasVerifiedLiveSideBetSelectors() ? `<div class="state-box state-warn" data-lb="sideBetSafetyWarn" role="status">${LIVE_SIDE_BET_UNVERIFIED_WARNING}</div>` : ''}
    <div class="learn-item" data-lb="setupDoctorMount"></div>
    <div class="learn-item live-wizard-host" data-lb="wizardMount"></div>
    <div class="learn-item" data-lb="setupHealthMount"></div>
    <div class="learn-item" data-lb="autoSetupMount"></div>
    <div class="learn-item" data-lb="autoSetupReportCard">
      <div class="panel-head">
        <h3>Auto-Setup Report &amp; Pick Fallback</h3>
        <span class="badge badge-conn-idle" data-lb="reportBadge">Awaiting script</span>
      </div>
      <div class="autosetup-report-box" data-lb="autoSetupReportBox">
        <span class="panel-sub">Waiting for the userscript to send its auto-setup report.</span>
      </div>
    </div>
    <div class="learn-item">
      <div class="panel-head">
        <h3>Feed A · Origin-Verified postMessage Bridge</h3>
        <div class="control-cluster">
          <button type="button" class="toggle-btn is-on" data-lb="dryRunToggle" aria-pressed="true">Dry-Run: ON (Safe)</button>
          ${createSettingTooltip('Dry-Run toggle', 'Keeps live execution disarmed by default. Turning Dry-Run OFF requires confirmation and activates the red LIVE banner.')}
        </div>
      </div>
      <div class="control-cluster">
        <input type="url" class="text-input" placeholder="https://game-site.example.com" aria-label="Game site origin" data-lb="originInput" />
        <button type="button" class="btn btn-accent" data-lb="lockOriginBtn">Lock Origin</button>
        <button type="button" class="btn btn-tie" data-lb="openSiteBtn">Open Game Site (Linked Tab)</button>
        ${createSettingTooltip('Lock Origin', 'Only postMessage events from this exact http(s) origin are accepted. Wildcard * is always rejected.')}
      </div>
      <p class="panel-sub" data-lb="originStatus">
        Origin not locked. Incoming postMessage events are ignored until a valid http(s) origin is set.
      </p>
      <div class="control-cluster">
        <button type="button" class="btn btn-tie" data-lb="cmdStart">Send START</button>
        <button type="button" class="btn btn-outline" data-lb="cmdStop">Send STOP</button>
        <button type="button" class="btn btn-accent" data-lb="cmdSettings">Push Settings</button>
        <button type="button" class="btn btn-kill" data-lb="cmdKill">Send KILL</button>
        ${createSettingTooltip('Live commands', 'Sends HBB-DASH start, stop, kill, or whitelisted strategy settings to the connected external window.')}
      </div>
    </div>
    <div class="learn-item" data-lb="selfTestMount"></div>
    <div class="learn-item" data-lb="mobileUserscriptMount"></div>
    <div class="learn-item" data-lb="embedKitMount"></div>
    <div class="learn-item">
      <h3>Feed B · Manual State JSON or Audit CSV Import</h3>
      <textarea class="import-textarea" rows="4" aria-label="Paste JSON or CSV" placeholder='Paste state JSON {"timer":6,"balance":9500,"dragonTotal":1200,"tigerTotal":400,"tieTotal":50,"dryRun":true} or CSV (time,roundId,side,amount,...)' data-lb="importArea"></textarea>
      <div class="control-cluster">
        <button type="button" class="btn btn-outline" data-lb="importBtn">Import JSON / CSV</button>
        <button type="button" class="btn btn-ghost" data-lb="switchLiveBtn">Switch to Live Mode</button>
      </div>
      <div class="state-box hidden" data-lb="importMsg" role="status"></div>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-lb="${k}"]`) as T;

  const connBadge = q('connBadge');
  const sideBetBadge = q('sideBetBadge');
  const statusText = q('statusText');
  const reportBadge = q('reportBadge');
  const autoSetupReportBox = q('autoSetupReportBox');
  const dryRunToggle = q<HTMLButtonElement>('dryRunToggle');
  const originInput = q<HTMLInputElement>('originInput');
  const lockOriginBtn = q<HTMLButtonElement>('lockOriginBtn');
  const openSiteBtn = q<HTMLButtonElement>('openSiteBtn');
  const originStatus = q('originStatus');
  const importArea = q<HTMLTextAreaElement>('importArea');
  const importMsg = q('importMsg');
  const switchLiveBtn = q<HTMLButtonElement>('switchLiveBtn');

  let currentDryRun = true;
  let lastReportSig = '';

  const showMsg = (text: string, isError: boolean) => {
    importMsg.className = `state-box ${isError ? 'state-error' : ''}`;
    importMsg.textContent = text;
  };

  const lockOrigin = (): boolean => {
    const normalized = normalizeOrigin(originInput.value);
    const ok = engine.setLiveOrigin(originInput.value);
    if (ok) {
      originInput.value = normalized;
      originStatus.textContent = `Origin locked to ${normalized}. Listening for source: 'HBB'.`;
      originStatus.className = 'panel-sub text-green';
    } else {
      originStatus.textContent =
        'Invalid origin. Enter a full http:// or https:// origin (no wildcard *).';
      originStatus.className = 'panel-sub text-red';
    }
    return ok;
  };

  const openSiteTab = (): boolean => {
    if (!lockOrigin()) return false;
    const normalized = normalizeOrigin(originInput.value);
    const opened = typeof window !== 'undefined' ? window.open(normalized, 'hbb_game_tab') : null;
    if (opened) {
      engine.setLiveWindow(opened);
      engine.pingLiveBridge();
      originStatus.textContent = `Opened ${normalized} in a linked tab and locked origin. Log in there to stream HBB data here.`;
      originStatus.className = 'panel-sub text-green';
      return true;
    }
    originStatus.textContent =
      'Popup blocked by browser. Allow popups for this dashboard or use HBB -> Dashboard -> Open in new tab from the game site.';
    originStatus.className = 'panel-sub text-red';
    return false;
  };

  lockOriginBtn.addEventListener('click', () => {
    lockOrigin();
  });
  openSiteBtn.addEventListener('click', () => {
    openSiteTab();
  });
  originInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      lockOrigin();
    }
  });

  dryRunToggle.addEventListener('click', () => {
    void (async () => {
      if (currentDryRun) {
        const confirmed = await openConfirmDialog({
          title: 'Disable Dry-Run Mode?',
          message:
            'Turning Dry-Run OFF arms live table execution. Confirm only on tables you own or have permission to automate.',
          confirmLabel: 'Turn Dry-Run OFF',
          cancelLabel: 'Keep Dry-Run ON',
          danger: true,
        });
        if (!confirmed) return;
        const ok = engine.setLiveDryRun(false);
        onSetDryRunGuard(false);
        showMsg(
          ok
            ? 'Dry-Run turned OFF. Red LIVE banner is active.'
            : 'Real totals unavailable yet (Odds-Only). Engine stays in Dry-Run until pool totals connect.',
          !ok
        );
      } else {
        engine.setLiveDryRun(true);
        onSetDryRunGuard(true);
        showMsg('Dry-Run re-enabled (safe mode).', false);
      }
    })();
  });

  q('cmdStart').addEventListener('click', () => {
    onUserLiveCommand?.('start');
    const sent = engine.sendLiveCommand('start');
    showMsg(
      sent ? 'Sent START command.' : 'No connected userscript window yet.',
      !sent
    );
  });
  q('cmdStop').addEventListener('click', () => {
    // Note the user's intent even if no window is connected yet, so the supervisor never auto-resumes.
    onUserLiveCommand?.('stop');
    const sent = engine.sendLiveCommand('stop');
    showMsg(
      sent ? 'Sent STOP command.' : 'No connected userscript window yet.',
      !sent
    );
  });
  q('cmdSettings').addEventListener('click', () => {
    const sent = engine.sendLiveSettings();
    showMsg(
      sent
        ? 'Pushed whitelisted settings to userscript.'
        : 'No connected userscript window yet.',
      !sent
    );
  });
  q('cmdKill').addEventListener('click', () => {
    engine.killBot();
    showMsg('KILL issued.', false);
  });
  q('importBtn').addEventListener('click', () => {
    const res = engine.importManualData(importArea.value);
    showMsg(res.message, !res.ok);
  });
  switchLiveBtn.addEventListener('click', () => engine.setMode('LIVE'));

  const wizard = createLiveSetupWizard(q('wizardMount'), {
    engine,
    lockSiteOrigin: (origin) => {
      originInput.value = origin;
      return lockOrigin();
    },
    onSetDryRunGuard,
  });
  const setupHealth = createSetupHealthCard(q('setupHealthMount'));
  const doctor = createSetupDoctorCard({
    getSnapshot: () => engine.getSnapshot(),
    onOpenAIWithReport,
  });
  doctor.renderTo(q('setupDoctorMount'));
  const selfTest = createSelfTestFeedCard(
    q('selfTestMount'),
    (origin) => {
      originInput.value = origin;
      return lockOrigin();
    },
    () => engine.setMode('LIVE')
  );
  createAutoSetupCard(
    q('autoSetupMount'),
    (origin) => {
      originInput.value = origin;
      return lockOrigin();
    },
    () => originInput.value
  );
  createMobileUserscriptCard(q('mobileUserscriptMount'));
  createEmbedKitCard(q('embedKitMount'));
  const untip = wireTooltips(container);

  return {
    update(snap: SimulationSnapshot, dryRunGuard: boolean) {
      currentDryRun = dryRunGuard;
      dryRunToggle.classList.toggle('is-on', dryRunGuard);
      dryRunToggle.setAttribute('aria-pressed', String(dryRunGuard));
      dryRunToggle.textContent = dryRunGuard
        ? 'Dry-Run: ON (Safe)'
        : 'Dry-Run: OFF (LIVE)';

      if (!snap.live.originValid) {
        connBadge.textContent = 'Origin not locked';
        connBadge.className = 'badge badge-conn-stale';
      } else if (snap.live.lastMessageAt === null) {
        connBadge.textContent = 'Waiting for first message';
        connBadge.className = 'badge badge-conn-idle';
      } else if (snap.live.stale) {
        connBadge.textContent = 'Stale (no message for >3 s)';
        connBadge.className = 'badge badge-conn-stale';
      } else {
        connBadge.textContent = `Connected (${snap.live.messageCount} msgs)`;
        connBadge.className = 'badge badge-conn-ok';
      }

      const sb = snap.sideBetSummary;
      const rep = snap.live.autoSetupReport;
      const sideDetected = Math.max(
        sb.availableMarketCount,
        rep?.sideDetectedCount ?? 0
      );
      const sideTotal = rep?.sideTotalCount || sb.totalMarketCount || 35;

      if (sideDetected === 0) {
        sideBetBadge.textContent = 'Side-bet selectors unverified — live side-bets disabled';
        sideBetBadge.className = 'badge badge-conn-stale';
      } else if (sb.timestamp === null && !rep) {
        sideBetBadge.textContent = `Side bets: 0/${sideTotal} detected`;
        sideBetBadge.className = 'badge badge-conn-idle';
      } else if (sb.stale && !rep) {
        sideBetBadge.textContent = `Side bets: ${sideDetected}/${sideTotal} detected (Stale)`;
        sideBetBadge.className = 'badge badge-conn-stale';
      } else {
        sideBetBadge.textContent = `Side bets: ${sideDetected}/${sideTotal} detected`;
        sideBetBadge.className =
          sideDetected > 0 ? 'badge badge-conn-ok' : 'badge badge-conn-idle';
      }

      const reportSig = JSON.stringify([
        rep?.timestamp ?? null,
        snap.live.settingsSynced,
        rep?.missing ?? [],
        rep?.sideMissing.length ?? 0,
        rep?.totalsSource ?? snap.live.totalsSource ?? null,
        rep?.oddsOnlyDetected ?? snap.live.oddsOnlyDetected ?? false,
      ]);
      if (reportSig !== lastReportSig) {
        lastReportSig = reportSig;
        if (!rep) {
          reportBadge.textContent = snap.live.settingsSynced
            ? 'Settings synced'
            : 'Awaiting script';
          reportBadge.className = snap.live.settingsSynced
            ? 'badge badge-conn-ok'
            : 'badge badge-conn-idle';
          autoSetupReportBox.innerHTML =
            '<span class="panel-sub">Open your game table after installing the script; Auto Setup reports found and missing selectors here automatically.</span>';
        } else {
          const tSource =
            (snap.live.totalsSource === 'emitter' ||
            snap.live.totalsSource === 'exposure_api'
              ? snap.live.totalsSource
              : undefined) ??
            rep.totalsSource ??
            snap.live.totalsSource ??
            'none';
          const isOddsOnly =
            tSource !== 'emitter' &&
            tSource !== 'exposure_api' &&
            Boolean(
              (snap.live.oddsOnlyDetected ?? rep.oddsOnlyDetected) &&
                tSource === 'none'
            );
          reportBadge.textContent = rep.readOk
            ? 'read-ok: YES'
            : isOddsOnly
              ? 'Odds-Only · Dry-Run'
              : 'read-ok: Needs Pick';
          reportBadge.className = rep.readOk ? 'badge badge-conn-ok' : 'badge badge-conn-stale';
          const missingItems = rep.missing;
          const missingSide = rep.sideMissing;
          const summaryLine = `Found ${rep.found.length} selectors · Side bets: ${rep.sideDetectedCount}/${rep.sideTotalCount} detected · Totals source: ${tSource} · read-ok: ${rep.readOk ? 'true' : 'false'}${snap.live.settingsSynced ? ' · Handshake synced' : ''}`;
          let pickHtml = '';
          if (isOddsOnly) {
            const pickableMissing = missingItems.filter((m) => m !== 'dragon' && m !== 'tiger' && m !== 'tie');
            const pickTagsHtml = pickableMissing
              .map((m) => `<span class="autosetup-missing-tag">Pick ${escapeHtml(m)}</span>`)
              .join('');
            pickHtml = `
              <div class="setup-warn-box">
                <strong>Customer Odds-Only पेज:</strong> इस पेज पर Dragon/Tiger के कुल दांव (Total Stakes) नहीं दिखते — केवल Odds दिखते हैं, इसलिए Pick करने के लिए कोई कुल दांव नंबर नहीं है। कोड या Exposure API मिलने पर <strong>HBBEmitter</strong> से कुल दांव भेजें; तब तक बॉट केवल <strong>Simulation / Dry-Run</strong> में चलेगा।
              </div>
              ${
                pickableMissing.length > 0
                  ? `<div>Optional Pick items:</div><div class="autosetup-missing-tags">${pickTagsHtml}</div>`
                  : ''
              }
            `;
          } else if (missingItems.length > 0 || missingSide.length > 0) {
            const shownTags = missingItems
              .map((m) => `<span class="autosetup-missing-tag">Pick ${escapeHtml(m)}</span>`)
              .concat(
                missingSide
                  .slice(0, 8)
                  .map((m) => `<span class="autosetup-missing-tag">Pick ${escapeHtml(m)}</span>`)
              )
              .join('');
            const extraSide =
              missingSide.length > 8
                ? `<span class="panel-sub">+${missingSide.length - 8} optional side markets missing</span>`
                : '';
            pickHtml = `
              <div><strong>Missing-only Pick fallback:</strong> Open HBB Setup on the game page and tap Pick only for the items below:</div>
              <div class="autosetup-missing-tags">${shownTags}${extraSide}</div>
            `;
          } else {
            pickHtml =
              '<div class="text-green">All main &amp; 35 side-bet selectors verified. No Pick fallback needed.</div>';
          }
          autoSetupReportBox.innerHTML = `
            <div>${escapeHtml(summaryLine)}</div>
            ${pickHtml}
          `;
        }
      }

      wizard.update(snap, dryRunGuard);
      setupHealth.update(snap, dryRunGuard);
      statusText.textContent = snap.live.externalStatusText;
      switchLiveBtn.classList.toggle('hidden', snap.mode === 'LIVE');
    },
    focusSiteOrigin(origin: string, openLinkedTab = false): boolean {
      const normalized = normalizeOrigin(origin);
      if (!normalized) return false;
      originInput.value = normalized;
      if (!openLinkedTab) {
        return lockOrigin();
      }
      return openSiteTab();
    },
    dispose() {
      wizard.dispose();
      doctor.dispose();
      selfTest.dispose();
      untip();
    },
  };
}
