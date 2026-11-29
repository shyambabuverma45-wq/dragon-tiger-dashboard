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
      return await navigator.xr!.isSessionSupported(mode);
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

  const {arSupported, vrSupported} = await detectSupportedModes();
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

  let startingXR = false;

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

  const dashboard = new DashboardView(dashboardRoot, engine, {
    onEnterSimulator: () => {
      void launchSimulator();
    },
    onEnterXR: () => {
      void startSafeXRSession();
    },
  });

  const xrScene = new DragonTigerXRScene(engine, {
    onXRStart: () => {
      dashboard.setVisible(false, false);
    },
    onXREnd: () => {
      dashboard.setVisible(true, true);
    },
  });
  xb.add(xrScene);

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
}

document.addEventListener('DOMContentLoaded', () => {
  void bootstrap();
});
