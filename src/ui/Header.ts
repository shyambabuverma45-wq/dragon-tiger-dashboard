import type {SetupUserPublic} from '../setup/types.ts';
import type {AppMode, SimulationSnapshot} from '../types.ts';
import type {AgentConnectionState} from './AICommandCenter.ts';

export type HeaderAuthUser = Pick<SetupUserPublic, 'username' | 'role' | 'totpEnabled'>;

export interface HeaderElements {
  root: HTMLElement;
  update: (snap: SimulationSnapshot, effectiveDryRun: boolean) => void;
  setAIStatus: (state: AgentConnectionState, label: string) => void;
  setFullViewState: (isFullView: boolean) => void;
  setUser: (user: HeaderAuthUser | null) => void;
  setRequire2fa: (require2fa: boolean) => void;
}

export interface HeaderCallbacks {
  onModeChange: (mode: AppMode) => void;
  onOpenAIAssistant?: () => void;
  onEnterSimulator?: () => void;
  onToggleFullView?: () => void;
  onLogout?: () => void | Promise<void>;
  user?: HeaderAuthUser | null;
  require2fa?: boolean;
}

export function createHeader(
  container: HTMLElement,
  modeChangeOrCallbacks: ((mode: AppMode) => void) | HeaderCallbacks,
  onOpenAIAssistant?: () => void
): HeaderElements {
  const callbacks: HeaderCallbacks =
    typeof modeChangeOrCallbacks === 'function'
      ? {
          onModeChange: modeChangeOrCallbacks,
          onOpenAIAssistant,
        }
      : modeChangeOrCallbacks;

  container.innerHTML = `
    <div class="header-inner">
      <div class="header-brand">
        <h1 class="header-title">Dragon Tiger · Exposure Desk</h1>
        <div class="mode-switch" role="group" aria-label="Operating mode">
          <button type="button" class="mode-btn is-active" data-h="simBtn" aria-pressed="true">Simulation</button>
          <button type="button" class="mode-btn" data-h="liveBtn" aria-pressed="false">Live</button>
        </div>
        <button type="button" class="btn-3d-header" data-h="enter3dBtn" title="Launch 3D XR Table & Spatial Cards Full View">
          <span>🎮 3D Full View</span>
        </button>
        <button type="button" class="btn-view-toggle" data-h="fullViewBtn" title="Toggle Fullscreen Full View Mode">
          <span data-h="fullViewIcon">⛶</span>
          <span data-h="fullViewLabel">Full View</span>
        </button>
      </div>
      <div class="header-meta">
        <div class="clock-readout" aria-live="polite">
          <span class="strong" data-h="roundText">R#1</span>
          <span class="badge badge-betting" data-h="phaseBadge">BETTING</span>
          <span class="mono strong" data-h="timerText">30s</span>
        </div>
        <span class="badge badge-dry hidden" data-h="dryRunBadge">DRY-RUN</span>
        <span class="badge badge-conn-idle hidden" data-h="connBadge">Origin not locked</span>
        <button type="button" class="btn btn-ai-header" data-h="aiAssistantBtn" aria-label="Open AI Assistant Chatbot">
          <span class="ai-status-dot" data-h="aiStatusDot"></span>
          <span>AI ASSISTANT</span>
        </button>
        <span data-h="pwaInstallMount"></span>
        <div class="header-user-chip hidden" data-h="userChip">
          <span class="header-user-name" data-h="userName"></span>
          <span class="badge header-user-role" data-h="userRole"></span>
          <span class="badge badge-2fa-on hidden" data-h="user2faBadge">2FA ON</span>
          <button type="button" class="btn btn-outline btn-xs header-logout-btn" data-h="logoutBtn">Logout</button>
        </div>
      </div>
    </div>
    <div class="header-2fa-off-banner hidden" role="status" data-h="twoFaOffBanner">2FA is OFF (test mode) — set REQUIRE_2FA=true before live use.</div>
    <progress class="timer-progress" max="100" value="100" aria-label="Round timer remaining" data-h="timerProgress"></progress>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-h="${k}"]`) as T;

  const simBtn = q<HTMLButtonElement>('simBtn');
  const liveBtn = q<HTMLButtonElement>('liveBtn');
  const enter3dBtn = q<HTMLButtonElement>('enter3dBtn');
  const fullViewBtn = q<HTMLButtonElement>('fullViewBtn');
  const fullViewIcon = q('fullViewIcon');
  const fullViewLabel = q('fullViewLabel');
  const roundText = q('roundText');
  const phaseBadge = q('phaseBadge');
  const timerText = q('timerText');
  const dryRunBadge = q('dryRunBadge');
  const connBadge = q('connBadge');
  const aiAssistantBtn = q<HTMLButtonElement>('aiAssistantBtn');
  const aiStatusDot = q('aiStatusDot');
  const timerProgress = q<HTMLProgressElement>('timerProgress');
  const userChip = q('userChip');
  const userName = q('userName');
  const userRole = q('userRole');
  const user2faBadge = q('user2faBadge');
  const logoutBtn = q<HTMLButtonElement>('logoutBtn');
  const twoFaOffBanner = q('twoFaOffBanner');

  let currentUser: HeaderAuthUser | null = callbacks.user ?? null;
  let currentRequire2fa = callbacks.require2fa !== false;

  const updateTwoFaOffBanner = () => {
    if (!twoFaOffBanner) return;
    const show = !currentRequire2fa && currentUser?.role === 'master_admin';
    twoFaOffBanner.classList.toggle('hidden', !show);
  };

  const applyUser = (user: HeaderAuthUser | null) => {
    currentUser = user;
    if (userChip) {
      if (!user) {
        userChip.classList.add('hidden');
        userName.textContent = '';
        userRole.textContent = '';
        user2faBadge.classList.add('hidden');
      } else {
        userChip.classList.remove('hidden');
        userName.textContent = user.username;
        userRole.textContent = user.role;
        user2faBadge.classList.toggle('hidden', !user.totpEnabled);
      }
    }
    updateTwoFaOffBanner();
  };

  applyUser(currentUser);

  simBtn.addEventListener('click', () => callbacks.onModeChange('SIMULATION'));
  liveBtn.addEventListener('click', () => callbacks.onModeChange('LIVE'));
  enter3dBtn?.addEventListener('click', () => callbacks.onEnterSimulator?.());
  fullViewBtn?.addEventListener('click', () => callbacks.onToggleFullView?.());
  aiAssistantBtn.addEventListener('click', () => callbacks.onOpenAIAssistant?.());
  logoutBtn?.addEventListener('click', () => {
    if (!callbacks.onLogout) return;
    logoutBtn.disabled = true;
    logoutBtn.textContent = 'Logging out…';
    void Promise.resolve(callbacks.onLogout()).finally(() => {
      logoutBtn.disabled = false;
      logoutBtn.textContent = 'Logout';
    });
  });

  return {
    root: container,
    setUser: applyUser,
    setRequire2fa(require2fa: boolean) {
      currentRequire2fa = require2fa !== false;
      updateTwoFaOffBanner();
    },
    setFullViewState(isFullView: boolean) {
      if (fullViewIcon && fullViewLabel) {
        fullViewIcon.textContent = isFullView ? '🗗' : '⛶';
        fullViewLabel.textContent = isFullView ? 'Exit Full View' : 'Full View';
      }
      fullViewBtn?.classList.toggle('is-active', isFullView);
    },
    setAIStatus(state: AgentConnectionState, label: string) {
      aiAssistantBtn.title = label;
      aiStatusDot.className = `ai-status-dot ${
        state === 'connected'
          ? 'is-ready'
          : state === 'api_key_missing'
            ? 'is-warn'
            : 'is-offline'
      }`;
    },
    update(snap: SimulationSnapshot, effectiveDryRun: boolean) {
      const isLive = snap.mode === 'LIVE';
      const sec = Math.ceil(snap.timeRemaining);
      const inWindow =
        snap.phase === 'BETTING' &&
        snap.timeRemaining <= snap.settings.safety.lastNSeconds;

      simBtn.classList.toggle('is-active', !isLive);
      simBtn.setAttribute('aria-pressed', String(!isLive));
      liveBtn.classList.toggle('is-active', isLive);
      liveBtn.setAttribute('aria-pressed', String(isLive));

      roundText.textContent = `R#${snap.roundId}`;
      phaseBadge.textContent = isLive ? 'LIVE FEED' : snap.phase;
      phaseBadge.className = `badge ${
        snap.phase === 'BETTING'
          ? inWindow
            ? 'badge-window'
            : 'badge-betting'
          : 'badge-result'
      }`;

      timerText.textContent = `${sec}s`;
      timerText.className = `mono strong ${inWindow ? 'timer-urgent' : ''}`;

      const pct = Math.max(
        0,
        Math.min(
          100,
          (snap.timeRemaining / Math.max(1, snap.phaseDuration)) * 100
        )
      );
      timerProgress.value = Math.round(pct);
      timerProgress.className = `timer-progress ${
        snap.phase === 'RESULT'
          ? 'is-result'
          : inWindow
            ? 'is-window'
            : ''
      }`;

      dryRunBadge.classList.toggle('hidden', !isLive);
      if (isLive) {
        dryRunBadge.textContent = effectiveDryRun ? 'DRY-RUN' : 'LIVE REAL';
        dryRunBadge.className = `badge ${
          effectiveDryRun ? 'badge-dry' : 'badge-live-real'
        }`;
      }

      connBadge.classList.toggle('hidden', !isLive);
      if (isLive) {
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
      }
    },
  };
}
