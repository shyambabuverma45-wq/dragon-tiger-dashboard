import * as xb from 'xrblocks';

import {DragonTigerEngine} from './engine/DragonTigerEngine.ts';
import {DashboardView} from './ui/DashboardView.ts';
import {DragonTigerXRScene} from './xr/DragonTigerXRScene.ts';

async function bootstrap(): Promise<void> {
  const engine = new DragonTigerEngine();
  engine.start();

  const dashboardRoot = document.getElementById('dashboard-root');
  if (!dashboardRoot) {
    throw new Error('Missing #dashboard-root container.');
  }

  const dashboard = new DashboardView(dashboardRoot, engine, {
    onEnterSimulator: () => {
      void xb.core.startSimulator();
    },
    onEnterXR: () => {
      xb.core.webXRSessionManager?.startSession();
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

  const options = new xb.Options();
  options.setAppTitle('Dragon Tiger House Exposure Bot');
  options.setAppDescription(
    'Real-time Dragon Tiger exposure balancing bot & risk simulation.'
  );
  options.reticles.enabled = true;
  options.xrButton.showEnterSimulatorButton = true;

  await xb.init(options);

  const sessionMgr = xb.core.webXRSessionManager;
  if (sessionMgr) {
    dashboard.setXRSupported(Boolean(sessionMgr.isXRSupported()));
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void bootstrap();
});
