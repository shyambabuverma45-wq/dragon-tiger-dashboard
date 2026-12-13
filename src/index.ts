import * as xb from 'xrblocks';

import {DragonTigerEngine} from './engine/DragonTigerEngine.ts';
import type {SetupBootstrapState} from './setup/types.ts';
import {DashboardView} from './ui/DashboardView.ts';
import {
  createIdleMonitor,
  mountAuthGate,
  SESSION_EXPIRED_MSG,
  type AuthGateController,
  type IdleMonitorController,
} from './ui/HomeLoginPage.ts';
import {SetupClient} from './ui/setupClient.ts';
import {DragonTigerXRScene} from './xr/DragonTigerXRScene.ts';

async function detectSupportedModes(): Promise<{
  arSupported: boolean;
  vrSupported: boolean;
}> {
  if (typeof navigator === 'undefined' || !navigator.xr) {
    return {arSupported: false, vrSupported: false};
  }
  const check = async (mode: XRSessionMode): Promise<boolean> => {
    try {
      const timeoutPromise = new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), 1200);
      });
      const checkPromise = navigator.xr!.isSessionSupported(mode).catch(() => false);
      return await Promise.race([checkPromise, timeoutPromise]);
    } catch {
      return false;
    }
  };
  const [arSupported, vrSupported] = await Promise.all([
    check('immersive-ar'),
    check('immersive-vr'),
  ]);
  return {arSupported, vrSupported};
}

function startApp(): void {
  const dashboardRoot = document.getElementById('dashboard-root');
  if (!dashboardRoot) {
    throw new Error('Missing #dashboard-root container.');
  }

  const setupClient = new SetupClient();
  let sharedEngine: DragonTigerEngine | null = null;
  let activeDashboard: DashboardView | null = null;
  let activeIdleMonitor: IdleMonitorController | null = null;
  let activeGate: AuthGateController | null = null;
  let gateVisible = true;
  let xrBootstrapped = false;
  let startingXR = false;
  let arSupported = false;
  let vrSupported = false;
  let xrOptions: xb.Options | null = null;

  const launchSimulator = async (): Promise<void> => {
    activeDashboard?.setVisible(false);
    try {
      await xb.core.startSimulator();
    } catch (err) {
      console.warn('Could not start XR simulator:', err);
      activeDashboard?.setVisible(true, false);
    }
  };

  const attachXRSession = async (
    sessionMgr: xb.WebXRSessionManager,
    session: XRSession
  ): Promise<void> => {
    const onSessionEnd = () => {
      session.removeEventListener('end', onSessionEnd);
      if (sessionMgr.currentSession === session) {
        sessionMgr.currentSession = undefined;
      }
      sessionMgr.dispatchEvent({type: xb.WebXRSessionEventType.SESSION_END});
    };
    session.addEventListener('end', onSessionEnd);
    try {
      sessionMgr.dispatchEvent({
        type: xb.WebXRSessionEventType.BEFORE_SESSION_START,
        session,
      });
      await xb.core.renderer.xr.setSession(session);
      sessionMgr.currentSession = session;
      sessionMgr.dispatchEvent({
        type: xb.WebXRSessionEventType.SESSION_START,
        session,
      });
    } catch (err) {
      session.removeEventListener('end', onSessionEnd);
      await session.end().catch(() => {});
      throw err;
    }
  };

  const startSafeXRSession = async (): Promise<void> => {
    if (startingXR || !xrOptions) return;
    const sessionMgr = xb.core.webXRSessionManager;
    if (!sessionMgr || sessionMgr.currentSession || !navigator.xr) {
      await launchSimulator();
      return;
    }

    startingXR = true;
    activeDashboard?.setXRBusy(true);
    try {
      const baseOptions = sessionMgr.getSessionOptions() ?? {
        optionalFeatures: [xrOptions.referenceSpaceType],
      };
      const modesToTry: XRSessionMode[] =
        xrOptions.xrSessionMode === 'immersive-ar'
          ? vrSupported
            ? ['immersive-ar', 'immersive-vr']
            : ['immersive-ar']
          : ['immersive-vr'];

      const optionConfigs: XRSessionInit[] = [
        baseOptions,
        {optionalFeatures: ['local-floor']},
        {},
      ];

      let session: XRSession | null = null;
      let lastError: unknown = null;

      for (const mode of modesToTry) {
        for (const cfg of optionConfigs) {
          try {
            session = await navigator.xr.requestSession(mode, cfg);
            break;
          } catch (err) {
            lastError = err;
          }
        }
        if (session) break;
      }

      if (session) {
        await attachXRSession(sessionMgr, session);
        return;
      }

      console.warn(
        'WebXR session configuration unsupported on this browser; falling back to 3D XR Simulator.',
        lastError
      );
      activeDashboard?.setXRSupported(false);
      await launchSimulator();
    } catch (err) {
      console.warn('Could not initialize XR session:', err);
      activeDashboard?.setXRSupported(false);
      await launchSimulator();
    } finally {
      startingXR = false;
      activeDashboard?.setXRBusy(false);
    }
  };

  const initXROnce = async (engine: DragonTigerEngine): Promise<void> => {
    if (xrBootstrapped) {
      const sessionMgr = xb.core.webXRSessionManager;
      if (sessionMgr) {
        activeDashboard?.setXRSupported(
          Boolean(sessionMgr.isXRSupported()) || arSupported || vrSupported
        );
      }
      return;
    }
    xrBootstrapped = true;

    try {
      const modes = await detectSupportedModes();
      arSupported = modes.arSupported;
      vrSupported = modes.vrSupported;
    } catch (err) {
      console.warn('XR detection non-fatal error:', err);
    }

    const options = new xb.Options();
    options.setAppTitle('Dragon Tiger House Exposure Bot');
    options.setAppDescription(
      'Real-time Dragon Tiger exposure balancing bot & risk simulation.'
    );
    options.reticles.enabled = true;
    options.xrButton.enabled = false;
    options.xrButton.showEnterSimulatorButton = true;
    if (!arSupported && vrSupported) {
      options.enableVR();
    }
    xrOptions = options;

    const xrScene = new DragonTigerXRScene(engine, {
      onXRStart: () => {
        activeDashboard?.setVisible(false, false);
      },
      onXREnd: () => {
        activeDashboard?.setVisible(true, true);
      },
    });
    xb.add(xrScene);

    try {
      await xb.init(options);
      const sessionMgr = xb.core.webXRSessionManager;
      if (sessionMgr) {
        sessionMgr.addEventListener(xb.WebXRSessionEventType.SESSION_ERROR, () => {
          activeDashboard?.setXRSupported(false);
          void launchSimulator();
        });
        activeDashboard?.setXRSupported(
          Boolean(sessionMgr.isXRSupported()) || arSupported || vrSupported
        );
      }
    } catch (err) {
      console.warn('XRBlocks initialization non-fatal fallback:', err);
      activeDashboard?.setXRSupported(false);
    }
  };

  const teardownDashboard = (): void => {
    activeIdleMonitor?.dispose();
    activeIdleMonitor = null;
    activeDashboard?.dispose();
    activeDashboard = null;
    sharedEngine?.stop();
    setupClient.disconnectSocket();
    dashboardRoot.replaceChildren();
  };

  const returnToLogin = (message: string): void => {
    if (gateVisible) return;
    gateVisible = true;
    teardownDashboard();
    void openGate(message);
  };

  const launchDashboard = (authState: SetupBootstrapState): void => {
    gateVisible = false;
    activeGate?.dispose();
    activeGate = null;
    dashboardRoot.replaceChildren();

    if (!sharedEngine) {
      sharedEngine = new DragonTigerEngine();
    }
    sharedEngine.start();

    activeDashboard = new DashboardView(dashboardRoot, sharedEngine, {
      setupClient,
      authUser: authState.user,
      require2fa: authState.require2fa,
      onEnterSimulator: () => {
        void launchSimulator();
      },
      onEnterXR: () => {
        void startSafeXRSession();
      },
      onLogout: async () => {
        await setupClient.logout().catch(() => {});
        setupClient.disconnectSocket();
        window.location.reload();
      },
    });

    activeIdleMonitor = createIdleMonitor({
      onTimeout: () => {
        void setupClient.logout().catch(() => {});
        returnToLogin(SESSION_EXPIRED_MSG);
      },
    });

    void initXROnce(sharedEngine);
  };

  setupClient.setOnUnauthorized(() => {
    returnToLogin(SESSION_EXPIRED_MSG);
  });

  const openGate = async (bannerMessage?: string): Promise<void> => {
    gateVisible = true;
    activeGate?.dispose();
    activeGate = await mountAuthGate(dashboardRoot, {
      client: setupClient,
      bannerMessage,
      onAuthenticated: (state) => {
        if (!state.authenticated || !state.user) return;
        if (state.require2fa !== false && !state.user.totpEnabled) return;
        launchDashboard(state);
      },
    });
  };

  void openGate().catch((err) => {
    console.error('Fatal bootstrap error:', err);
    dashboardRoot.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'home-login-backdrop';
    const card = document.createElement('section');
    card.className = 'home-login-card';
    const h2 = document.createElement('h2');
    h2.className = 'hl-title';
    h2.textContent = 'Initialization Warning';
    const p = document.createElement('p');
    p.className = 'hl-subtitle';
    p.textContent = err instanceof Error ? err.message : String(err);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-accent hl-submit-btn';
    btn.textContent = 'Retry';
    btn.addEventListener('click', () => window.location.reload());
    card.appendChild(h2);
    card.appendChild(p);
    card.appendChild(btn);
    wrap.appendChild(card);
    dashboardRoot.appendChild(wrap);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startApp, {once: true});
} else {
  startApp();
}
