import type {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import type {SimulationSnapshot} from '../types.ts';
import {
  createAICommandCenter,
  type AgentConnectionState,
  type AICommandCenterController,
} from './AICommandCenter.ts';
import {createAlertBanner, type AlertBannerController} from './AlertBanner.ts';
import {createAuditLog, type AuditLogController} from './AuditLog.ts';
import {createCardReveal, type CardRevealController} from './CardReveal.ts';
import {createChartPanel, type ChartPanelController} from './ChartPanel.ts';
import {createControlStrip, type ControlStripController} from './ControlStrip.ts';
import {createHeader, type HeaderElements} from './Header.ts';
import {createKpiGrid, type KpiGridController} from './KpiGrid.ts';
import {createLearnPanel, type LearnPanelController} from './LearnPanel.ts';
import {
  createLiveBridgePanel,
  type LiveBridgeController,
} from './LiveBridgePanel.ts';
import {initPwaSupport, type PwaController} from './pwaSupport.ts';
import {
  createSettingsPanel,
  type SettingsPanelController,
} from './SettingsPanel.ts';
import {createSideBetPanel, type SideBetPanelController} from './SideBetPanel.ts';
import {createStakeTable, type StakeTableController} from './StakeTable.ts';
import {createHealthDashboard, type HealthDashboardController} from './HealthDashboard.ts';
import {createSetupCenterPanel, type SetupCenterController} from './SetupCenterPanel.ts';
import {createRtpReportPanel, type RtpReportPanelController} from './RtpReportPanel.ts';
import {createAutopilotCard, type AutopilotCardController} from './AutopilotCard.ts';
import {createSupervisorCard, type SupervisorCardController} from './SupervisorCard.ts';
import type {SetupUserPublic} from '../setup/types.ts';
import {SetupClient} from './setupClient.ts';
import {createApiInspectorPanel, type ApiInspectorController} from './ApiInspectorPanel.ts';
import {
  createGlobalGodModeCard,
  type GlobalGodModeCardController,
} from './GlobalGodModeCard.ts';

export interface DashboardCallbacks {
  onEnterSimulator: () => void;
  onEnterXR?: () => void;
  setupClient?: SetupClient;
  authUser?: SetupUserPublic | null;
  require2fa?: boolean;
  onLogout?: () => void | Promise<void>;
}

type TabId = 'godmode' | 'setup' | 'settings' | 'audit' | 'history' | 'rtp' | 'live' | 'learn' | 'agent' | 'health' | 'inspector';

export class DashboardView {
  private root: HTMLElement;
  private engine: DragonTigerEngine;
  private callbacks: DashboardCallbacks;
  private setupClient: SetupClient;
  private unsubscribe: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private latestSnapshot: SimulationSnapshot | null = null;
  private visible = true;
  private activeTab: TabId = 'history';
  private dryRunGuard = true;

  private header!: HeaderElements;
  private alerts!: AlertBannerController;
  private controls!: ControlStripController;
  private kpis!: KpiGridController;
  private stakeTable!: StakeTableController;
  private cardReveal!: CardRevealController;
  private sideBetPanel!: SideBetPanelController;
  private settingsPanel!: SettingsPanelController;
  private auditLog!: AuditLogController;
  private chartPanel!: ChartPanelController;
  private livePanel!: LiveBridgeController;
  private learnPanel!: LearnPanelController;
  private agentPanel!: AICommandCenterController;
  private healthPanel!: HealthDashboardController;
  private setupPanel!: SetupCenterController;
  private rtpPanel!: RtpReportPanelController;
  private autopilot!: AutopilotCardController;
  private supervisorCard!: SupervisorCardController;
  private pwaController!: PwaController;
  private inspectorPanel!: ApiInspectorController;
  private godModeCard!: GlobalGodModeCardController;

  private tabBtns = new Map<TabId, HTMLButtonElement>();
  private tabPanels = new Map<TabId, HTMLElement>();
  private enterXrBtn!: HTMLButtonElement;
  private floatingReturnBtn!: HTMLButtonElement;
  private floatingAiBtn!: HTMLButtonElement;
  private floatingAiDot!: HTMLElement;
  private aiDrawerBackdrop!: HTMLElement;
  private aiDrawerBody!: HTMLElement;
  private drawerAiDot!: HTMLElement;
  private drawerAiSubtitle!: HTMLElement;
  private agentHost!: HTMLDivElement;
  private aiDrawerOpen = false;
  private onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.aiDrawerOpen) {
      this.closeAIAssistant();
    }
  };

  private isFullViewActive = false;
  private liveExposurePollId: number | null = null;
  private liveExposurePollBusy = false;
  private onFullscreenChange = () => this.handleFullscreenChange();

  constructor(
    root: HTMLElement,
    engine: DragonTigerEngine,
    callbacks: DashboardCallbacks
  ) {
    this.root = root;
    this.engine = engine;
    this.callbacks = callbacks;
    this.setupClient = callbacks.setupClient ?? new SetupClient();
    this.buildDOM();
    this.unsubscribe = this.engine.subscribe((snap) => this.render(snap));
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', this.onFullscreenChange);
  }

  private buildDOM(): void {
    this.root.innerHTML = `
      <div class="dash-shell">
        <header class="dash-header" data-mount="header"></header>
        <div class="alert-stack" data-mount="alerts"></div>
        <section class="control-strip" data-mount="controls" aria-label="Primary bot controls"></section>
        <section class="kpi-grid" data-mount="kpis" aria-label="Key metrics"></section>
        <main class="desk-grid">
          <div class="desk-primary">
            <section class="panel-card" data-mount="autopilot"></section>
            <section class="panel-card" data-mount="supervisor"></section>
            <section class="panel-card" data-mount="stakeTable"></section>
            <section class="panel-card" data-mount="cardReveal"></section>
            <section class="panel-card" data-mount="sideBetPanel"></section>
          </div>
          <div class="desk-secondary">
            <nav class="tabs-bar" role="tablist" aria-label="Desk views">
              <button type="button" class="tab-btn" role="tab" data-tab-btn="godmode">GOD MODE</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="setup">Setup</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="settings">Settings</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="audit">Audit Log</button>
              <button type="button" class="tab-btn is-active" role="tab" data-tab-btn="history">History Chart</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="rtp">RTP Report</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="live">Live / Import</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="learn">Learn</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="agent">AI Agent</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="health">System Health</button>
              <button type="button" class="tab-btn" role="tab" data-tab-btn="inspector">API Inspector</button>
            </nav>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="godmode"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="setup"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="settings"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="audit"></section>
            <section class="panel-card" role="tabpanel" data-tab-panel="history"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="rtp"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="live"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="learn"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="agent"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="health"></section>
            <section class="panel-card hidden" role="tabpanel" data-tab-panel="inspector"></section>
          </div>
        </main>
        <footer class="dash-footer">
          <p class="edu-note">Educational tool. Simulation is not real money.</p>
          <div class="footer-actions">
            <button type="button" class="btn btn-accent" data-ref="enterSimBtn">3D / XR View</button>
            <button type="button" class="btn btn-outline hidden" data-ref="enterXrBtn">Enter XR</button>
          </div>
        </footer>
        <div data-mount="pwaOffline"></div>
        <button type="button" class="floating-ai-btn" data-ref="floatingAiBtn" aria-label="Open AI Assistant Chatbot">
          <span class="ai-status-dot" data-ref="floatingAiDot"></span>
          <span class="floating-ai-label">AI Assistant</span>
        </button>
        <div class="ai-drawer-backdrop hidden" data-ref="aiDrawerBackdrop" role="dialog" aria-modal="true" aria-label="AI Assistant Command Center">
          <div class="ai-drawer-panel" data-ref="aiDrawerPanel">
            <div class="ai-drawer-header">
              <div class="ai-drawer-title-group">
                <span class="ai-status-dot" data-ref="drawerAiDot"></span>
                <div>
                  <h2 class="ai-drawer-title">AI Assistant &amp; Cloud IDE</h2>
                  <p class="panel-sub" data-ref="drawerAiSubtitle">Checking Cloud AI backend…</p>
                </div>
              </div>
              <button type="button" class="btn btn-outline ai-drawer-close" data-ref="aiDrawerCloseBtn" aria-label="Close AI Assistant">Close</button>
            </div>
            <div class="ai-drawer-body" data-mount="aiDrawerBody"></div>
          </div>
        </div>
      </div>
    `;

    const m = (k: string) => this.root.querySelector<HTMLElement>(`[data-mount="${k}"]`)!;
    this.header = createHeader(m('header'), {
      onModeChange: (mode) => {
        this.engine.setMode(mode);
        if (mode === 'LIVE' && this.activeTab !== 'live' && this.activeTab !== 'setup') {
          this.selectTab('live');
        }
      },
      onOpenAIAssistant: () => this.openAIAssistant(),
      onEnterSimulator: () => {
        this.setVisible(false);
        this.callbacks.onEnterSimulator();
      },
      onToggleFullView: () => this.toggleFullView(),
      user: this.callbacks.authUser ?? null,
      require2fa: this.callbacks.require2fa,
      onLogout: async () => {
        if (this.callbacks.onLogout) {
          await this.callbacks.onLogout();
          return;
        }
        await this.setupClient.logout().catch(() => {});
        this.setupClient.disconnectSocket();
        window.location.reload();
      },
    });
    this.alerts = createAlertBanner(
      m('alerts'),
      () => this.engine.resetDailyRisk(),
      () => {
        this.dryRunGuard = true;
        this.engine.setLiveDryRun(true);
        if (this.latestSnapshot) this.render(this.latestSnapshot);
      }
    );
    this.controls = createControlStrip(m('controls'), {
      onKill: () => {
        this.engine.killBot();
        this.supervisorCard.noteUserCommand('kill');
      },
      onToggleBot: () => {
        this.engine.toggleBot();
        this.supervisorCard.noteUserCommand(this.engine.getSnapshot().botEnabled ? 'start' : 'stop');
      },
      onToggleSim: () => this.engine.toggleSimulatePlayers(),
      onQuickBet: (side, amount) => this.engine.placeManualPlayerBet(side, amount),
      onJumpWindow: () => this.engine.jumpToBotWindow(),
      onNextPhase: () => this.engine.forceNextPhase(),
      onResetAll: () => this.engine.resetSimulation(),
      onToggleFullView: () => this.toggleFullView(),
      onEnterSimulator: () => {
        this.setVisible(false);
        this.callbacks.onEnterSimulator();
      },
    });
    this.kpis = createKpiGrid(m('kpis'));
    this.autopilot = createAutopilotCard(m('autopilot'));
    this.supervisorCard = createSupervisorCard(m('supervisor'), this.engine);
    this.stakeTable = createStakeTable(m('stakeTable'));
    this.cardReveal = createCardReveal(m('cardReveal'));
    this.sideBetPanel = createSideBetPanel(m('sideBetPanel'), this.engine);

    const tabs: TabId[] = ['godmode', 'setup', 'settings', 'audit', 'history', 'rtp', 'live', 'learn', 'agent', 'health', 'inspector'];
    for (let i = 0; i < tabs.length; i++) {
      const id = tabs[i];
      const btn = this.root.querySelector<HTMLButtonElement>(`[data-tab-btn="${id}"]`)!;
      const panel = this.root.querySelector<HTMLElement>(`[data-tab-panel="${id}"]`)!;
      btn.addEventListener('click', () => this.selectTab(id));
      btn.addEventListener('keydown', (e) => {
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (i + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          const nextId = tabs[nextIdx];
          this.selectTab(nextId);
          this.tabBtns.get(nextId)?.focus();
        }
      });
      this.tabBtns.set(id, btn);
      this.tabPanels.set(id, panel);
    }

    const handleOpenAIReport = (reportText: string) => {
      this.selectTab('agent');
      this.openAIAssistant();
      this.agentPanel.setInitialPrompt?.(
        `Is Setup Doctor report ko Hinglish me explain karein aur bataiye kya theek karna hai:\n\n${reportText}`
      );
    };

    this.setupPanel = createSetupCenterPanel(this.tabPanels.get('setup')!, {
      client: this.setupClient,
      onOpenLiveBridge: (siteUrl, openLinkedTab) => {
        if (siteUrl) {
          this.livePanel.focusSiteOrigin(siteUrl, openLinkedTab);
        }
        this.selectTab('live');
      },
      onOpenAIWithReport: handleOpenAIReport,
    });
    this.settingsPanel = createSettingsPanel(this.tabPanels.get('settings')!, this.engine);
    this.auditLog = createAuditLog(this.tabPanels.get('audit')!);
    this.chartPanel = createChartPanel(this.tabPanels.get('history')!);
    this.rtpPanel = createRtpReportPanel(this.tabPanels.get('rtp')!);
    this.livePanel = createLiveBridgePanel(
      this.tabPanels.get('live')!,
      this.engine,
      (enabled) => {
        this.dryRunGuard = enabled;
        this.engine.setLiveDryRun(enabled);
        if (this.latestSnapshot) this.render(this.latestSnapshot);
      },
      (type) => this.supervisorCard.noteUserCommand(type),
      handleOpenAIReport
    );
    this.learnPanel = createLearnPanel(this.tabPanels.get('learn')!, () => {
      this.selectTab('history');
      this.chartPanel.triggerFastForward();
    });
    this.healthPanel = createHealthDashboard(this.tabPanels.get('health')!);
    this.inspectorPanel = createApiInspectorPanel();
    this.inspectorPanel.mount(this.tabPanels.get('inspector')!);
    this.godModeCard = createGlobalGodModeCard(this.tabPanels.get('godmode')!, {
      client: this.setupClient,
      authUser: this.callbacks.authUser ?? null,
      onGlobalState: (globalState) => {
        this.engine.ingestGlobalLiveState(globalState);
      },
    });

    this.floatingAiBtn = this.root.querySelector<HTMLButtonElement>('[data-ref="floatingAiBtn"]')!;
    this.floatingAiDot = this.root.querySelector<HTMLElement>('[data-ref="floatingAiDot"]')!;
    this.aiDrawerBackdrop = this.root.querySelector<HTMLElement>('[data-ref="aiDrawerBackdrop"]')!;
    this.aiDrawerBody = m('aiDrawerBody');
    this.drawerAiDot = this.root.querySelector<HTMLElement>('[data-ref="drawerAiDot"]')!;
    this.drawerAiSubtitle = this.root.querySelector<HTMLElement>('[data-ref="drawerAiSubtitle"]')!;

    this.agentHost = document.createElement('div');
    this.agentHost.className = 'agent-host';
    this.tabPanels.get('agent')!.appendChild(this.agentHost);
    this.agentPanel = createAICommandCenter(this.agentHost, {
      onStatusChange: (state, label) => this.updateAIStatus(state, label),
    });

    const pwaInstallMount = this.header.root.querySelector<HTMLElement>('[data-h="pwaInstallMount"]')!;
    this.pwaController = initPwaSupport(pwaInstallMount, m('pwaOffline'), () => {
      // Keep PWA status fresh when installable/installed/online changes
    });
    this.agentPanel.setPwaController(this.pwaController);
    this.agentPanel.preloadStatus();

    this.floatingAiBtn.addEventListener('click', () => this.openAIAssistant());
    this.root
      .querySelector<HTMLButtonElement>('[data-ref="aiDrawerCloseBtn"]')
      ?.addEventListener('click', () => this.closeAIAssistant());
    this.aiDrawerBackdrop.addEventListener('click', (e) => {
      if (e.target === this.aiDrawerBackdrop) {
        this.closeAIAssistant();
      }
    });
    document.addEventListener('keydown', this.onKeyDown);

    this.enterXrBtn = this.root.querySelector<HTMLButtonElement>('[data-ref="enterXrBtn"]')!;
    this.root.querySelector('[data-ref="enterSimBtn"]')?.addEventListener('click', () => {
      this.setVisible(false);
      this.callbacks.onEnterSimulator();
    });
    this.enterXrBtn.addEventListener('click', () => this.callbacks.onEnterXR?.());

    this.floatingReturnBtn = document.createElement('button');
    this.floatingReturnBtn.type = 'button';
    this.floatingReturnBtn.className = 'floating-return-btn hidden';
    this.floatingReturnBtn.textContent = '← Exit 3D Full View (Back to 2D)';
    this.floatingReturnBtn.addEventListener('click', () => this.setVisible(true));
    document.body.appendChild(this.floatingReturnBtn);

    this.resizeObserver = new ResizeObserver(() => {
      if (this.visible && this.activeTab === 'history') {
        this.chartPanel.redraw();
      }
    });
    this.resizeObserver.observe(this.tabPanels.get('history')!);
    const reqTab =
      typeof window !== 'undefined'
        ? (new URLSearchParams(window.location.search).get('tab') as TabId | null)
        : null;
    const initialTab: TabId = reqTab && tabs.includes(reqTab) ? reqTab : 'history';
    this.selectTab(initialTab);
  }

  private updateAIStatus(state: AgentConnectionState, label: string): void {
    this.header.setAIStatus(state, label);
    const dotClass = `ai-status-dot ${
      state === 'connected'
        ? 'is-ready'
        : state === 'api_key_missing'
          ? 'is-warn'
          : 'is-offline'
    }`;
    this.floatingAiDot.className = dotClass;
    this.drawerAiDot.className = dotClass;
    this.floatingAiBtn.title = label;
    this.drawerAiSubtitle.textContent = label;
  }

  private openAIAssistant(): void {
    if (this.agentHost.parentElement !== this.aiDrawerBody) {
      this.aiDrawerBody.appendChild(this.agentHost);
    }
    this.aiDrawerOpen = true;
    this.aiDrawerBackdrop.classList.remove('hidden');
    this.floatingAiBtn.classList.add('hidden');
    document.body.classList.add('ai-drawer-open');
    this.agentPanel.onActivated();
  }

  private closeAIAssistant(): void {
    if (!this.aiDrawerOpen) return;
    this.aiDrawerOpen = false;
    this.aiDrawerBackdrop.classList.add('hidden');
    this.floatingAiBtn.classList.toggle('hidden', !this.visible);
    document.body.classList.remove('ai-drawer-open');
    if (this.activeTab === 'agent') {
      const agentTabPanel = this.tabPanels.get('agent');
      if (agentTabPanel && this.agentHost.parentElement !== agentTabPanel) {
        agentTabPanel.appendChild(this.agentHost);
      }
    }
  }

  private selectTab(tab: TabId): void {
    this.activeTab = tab;
    for (const [id, btn] of this.tabBtns.entries()) {
      const active = id === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const [id, panel] of this.tabPanels.entries()) {
      panel.classList.toggle('hidden', id !== tab);
    }
    if (tab === 'history') {
      this.chartPanel.redraw();
    } else if (tab === 'rtp') {
      this.rtpPanel.redraw();
    } else if (tab === 'setup') {
      this.setupPanel.onActivated();
    } else if (tab === 'agent') {
      if (this.aiDrawerOpen) {
        this.closeAIAssistant();
      }
      const agentTabPanel = this.tabPanels.get('agent');
      if (agentTabPanel && this.agentHost.parentElement !== agentTabPanel) {
        agentTabPanel.appendChild(this.agentHost);
      }
      this.agentPanel.onActivated();
    }
  }

  setXRSupported(supported: boolean): void {
    this.enterXrBtn.classList.toggle('hidden', !supported);
  }

  setXRBusy(busy: boolean): void {
    this.enterXrBtn.disabled = busy;
    this.enterXrBtn.textContent = busy ? 'Entering XR…' : 'Enter XR';
  }

  setVisible(visible: boolean, showReturnPill = true): void {
    this.visible = visible;
    if (!visible && this.aiDrawerOpen) {
      this.closeAIAssistant();
    }
    this.root.classList.toggle('hidden', !visible);
    this.floatingAiBtn.classList.toggle('hidden', !visible || this.aiDrawerOpen);
    this.floatingReturnBtn.classList.toggle('hidden', visible || !showReturnPill);
    if (visible && this.activeTab === 'history') {
      this.chartPanel.redraw();
    }
  }

  private syncLiveExposurePolling(isLive: boolean): void {
    if (!isLive) {
      if (this.liveExposurePollId !== null) {
        window.clearInterval(this.liveExposurePollId);
        this.liveExposurePollId = null;
      }
      return;
    }
    this.setupPanel.ensureInitialized();
    if (this.liveExposurePollId !== null) return;
    const poll = () => {
      if (this.liveExposurePollBusy) return;
      const snap = this.latestSnapshot;
      if (!snap || snap.mode !== 'LIVE') return;
      if (
        snap.live.viaPostMessage &&
        snap.live.lastMessageAt !== null &&
        Date.now() - snap.live.lastMessageAt < 2500
      ) {
        return;
      }
      this.liveExposurePollBusy = true;
      void fetch('/api/exposure/live', {cache: 'no-store'})
        .then(async (res) => {
          if (!res.ok) return;
          const payload = (await res.json()) as Record<string, unknown>;
          if (payload && payload.ok && payload.hasTotals) {
            this.engine.ingestExposureApiSnapshot(payload);
          }
        })
        .catch(() => {
          // Ignore transient polling failures
        })
        .finally(() => {
          this.liveExposurePollBusy = false;
        });
    };
    poll();
    this.liveExposurePollId = window.setInterval(poll, 1200);
  }

  private render(snap: SimulationSnapshot): void {
    this.latestSnapshot = snap;
    this.syncLiveExposurePolling(snap.mode === 'LIVE');
    const effectiveDryRun = this.dryRunGuard && snap.live.dryRun;

    this.header.update(snap, effectiveDryRun);
    this.alerts.update(snap, effectiveDryRun);
    this.controls.update(snap);
    this.kpis.update(snap);
    this.autopilot.update(snap);
    this.supervisorCard.update(snap);
    this.stakeTable.update(snap);
    this.cardReveal.update(snap);
    this.sideBetPanel.update(snap);
    this.settingsPanel.update(snap);
    this.auditLog.update(snap);
    this.rtpPanel.update(snap);
    this.chartPanel.update(snap);
    this.livePanel.update(snap, effectiveDryRun);
    this.setupPanel.updateLiveSnapshot(snap);
    this.learnPanel.update(snap);
    this.healthPanel.update(snap);
  }

  private toggleFullView(): void {
    const doc = document as Document & {
      webkitFullscreenElement?: Element;
      webkitExitFullscreen?: () => Promise<void>;
    };
    const isFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
    if (!isFs) {
      const docEl = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void>;
      };
      if (docEl.requestFullscreen) {
        docEl.requestFullscreen().catch(() => {
          this.applyCssFullView(!this.isFullViewActive);
        });
      } else if (docEl.webkitRequestFullscreen) {
        docEl.webkitRequestFullscreen().catch(() => {
          this.applyCssFullView(!this.isFullViewActive);
        });
      } else {
        this.applyCssFullView(!this.isFullViewActive);
      }
    } else {
      if (doc.exitFullscreen) {
        doc.exitFullscreen().catch(() => {});
      } else if (doc.webkitExitFullscreen) {
        doc.webkitExitFullscreen().catch(() => {});
      }
      this.applyCssFullView(false);
    }
  }

  private handleFullscreenChange(): void {
    const doc = document as Document & {
      webkitFullscreenElement?: Element;
    };
    const isFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
    this.applyCssFullView(isFs);
  }

  private applyCssFullView(active: boolean): void {
    this.isFullViewActive = active;
    document.body.classList.toggle('is-full-view', active);
    this.header.setFullViewState(active);
    if (this.visible && this.activeTab === 'history') {
      this.chartPanel.redraw();
    }
  }

  dispose(): void {
    if (this.liveExposurePollId !== null) {
      window.clearInterval(this.liveExposurePollId);
      this.liveExposurePollId = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', this.onFullscreenChange);
    document.body.classList.remove('ai-drawer-open');
    document.body.classList.remove('is-full-view');
    this.setupPanel.dispose();
    this.settingsPanel.dispose();
    this.livePanel.dispose();
    this.agentPanel.dispose();
    this.healthPanel.dispose();
    this.godModeCard.dispose();
    this.supervisorCard.dispose();
    this.pwaController.dispose();
    this.floatingReturnBtn.remove();
  }
}
