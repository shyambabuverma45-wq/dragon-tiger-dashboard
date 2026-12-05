import * as xb from 'xrblocks';

import {DragonTigerEngine} from './engine/DragonTigerEngine.ts';
import {DashboardView} from './ui/DashboardView.ts';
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

async function bootstrap(): Promise<void> {
  const engine = new DragonTigerEngine();
  engine.start();

  const dashboardRoot = document.getElementById('dashboard-root');
  if (!dashboardRoot) {
    throw new Error('Missing #dashboard-root container.');
  }

  let startingXR = false;
  let arSupported = false;
  let vrSupported = false;

  const launchSimulator = async (): Promise<void> => {
    dashboard.setVisible(false);
    try {
      await xb.core.startSimulator();
    } catch (err) {
      console.warn('Could not start XR simulator:', err);
      dashboard.setVisible(true, false);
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
    if (startingXR) return;
    const sessionMgr = xb.core.webXRSessionManager;
    if (!sessionMgr || sessionMgr.currentSession || !navigator.xr) {
      await launchSimulator();
      return;
    }

    startingXR = true;
    dashboard.setXRBusy(true);
    try {
      const baseOptions = sessionMgr.getSessionOptions() ?? {
        optionalFeatures: [options.referenceSpaceType],
      };
      const modesToTry: XRSessionMode[] =
        options.xrSessionMode === 'immersive-ar'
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
      dashboard.setXRSupported(false);
      await launchSimulator();
    } catch (err) {
      console.warn('Could not initialize XR session:', err);
      dashboard.setXRSupported(false);
      await launchSimulator();
    } finally {
      startingXR = false;
      dashboard.setXRBusy(false);
    }
  };

  // Mount DashboardView immediately so DOM renders in 0ms without waiting for WebXR or network
  const dashboard = new DashboardView(dashboardRoot, engine, {
    onEnterSimulator: () => {
      void launchSimulator();
    },
    onEnterXR: () => {
      void startSafeXRSession();
    },
  });

  // Asynchronously check XR capabilities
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

  const xrScene = new DragonTigerXRScene(engine, {
    onXRStart: () => {
      dashboard.setVisible(false, false);
    },
    onXREnd: () => {
      dashboard.setVisible(true, true);
    },
  });
  xb.add(xrScene);

  // Initialize XRBlocks with non-fatal fallback
  try {
    await xb.init(options);
    const sessionMgr = xb.core.webXRSessionManager;
    if (sessionMgr) {
      sessionMgr.addEventListener(xb.WebXRSessionEventType.SESSION_ERROR, () => {
        dashboard.setXRSupported(false);
        void launchSimulator();
      });
      dashboard.setXRSupported(
        Boolean(sessionMgr.isXRSupported()) || arSupported || vrSupported
      );
    }
  } catch (err) {
    console.warn('XRBlocks initialization non-fatal fallback:', err);
    dashboard.setXRSupported(false);
  }
}

function startApp(): void {
  void bootstrap().catch((err) => {
    console.error('Fatal bootstrap error:', err);
    const root = document.getElementById('dashboard-root');
    if (root) {
      root.innerHTML = `
        <div style="min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; color: #f8fafc; font-family: sans-serif;">
          <h2 style="color: #ef4444; font-size: 1.25rem;">Initialization Warning</h2>
          <p style="color: #94a3b8; max-width: 480px; font-size: 0.9rem;">${err instanceof Error ? err.message : String(err)}</p>
          <button onclick="location.reload()" style="padding: 8px 16px; border-radius: 6px; border: 1px solid #38bdf8; background: #0369a1; color: white; cursor: pointer;">Reload Application</button>
        </div>
      `;
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startApp, {once: true});
} else {
  startApp();
}
