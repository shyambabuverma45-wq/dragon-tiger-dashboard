import {registerSW} from 'virtual:pwa-register';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{outcome: 'accepted' | 'dismissed'; platform: string}>;
}

export interface PwaStatusSnapshot {
  isInstalled: boolean;
  isInstallable: boolean;
  isIOS: boolean;
  isOnline: boolean;
  swRegistered: boolean;
}

export interface PwaController {
  getStatus: () => PwaStatusSnapshot;
  triggerInstall: () => Promise<boolean>;
  dispose: () => void;
}

export function initPwaSupport(
  installMount: HTMLElement,
  offlineMount: HTMLElement,
  onStatusChange?: (status: PwaStatusSnapshot) => void
): PwaController {
  let deferredPrompt: BeforeInstallPromptEvent | null = null;
  let isInstalled =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as {standalone?: boolean}).standalone === true;
  const ua = window.navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);
  let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  let swRegistered = false;
  let showIosModal = false;

  if (import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      registerSW({
        immediate: true,
        onRegisteredSW: () => {
          swRegistered = true;
          render();
        },
      });
    } catch {
      // Safe fallback if SW registration is unavailable in environment
    }
  } else if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    // In dev mode, unregister any stale service workers to prevent cached bundles / HMR conflicts
    navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const reg of registrations) {
        void reg.unregister();
      }
    }).catch(() => {});
  }

  installMount.innerHTML = `
    <button type="button" class="btn btn-accent pwa-install-btn hidden" data-pwa="installBtn">Install App</button>
    <div class="pwa-ios-backdrop hidden" data-pwa="iosModal" role="dialog" aria-modal="true" aria-label="Install on iOS">
      <div class="pwa-ios-sheet">
        <h3>Install on iPhone / iPad</h3>
        <p class="panel-sub">1. Tap the <strong>Share</strong> icon in Safari toolbar.<br/>2. Tap <strong>Add to Home Screen</strong>.</p>
        <button type="button" class="btn btn-outline" data-pwa="closeIosBtn">Close</button>
      </div>
    </div>
  `;

  offlineMount.innerHTML = `
    <div class="pwa-offline-banner hidden" data-pwa="offlineBanner" role="status">
      <span class="pwa-offline-dot"></span>
      <span>Offline Mode — Cached UI active. Reconnecting automatically…</span>
    </div>
  `;

  const installBtn = installMount.querySelector<HTMLButtonElement>('[data-pwa="installBtn"]')!;
  const iosModal = installMount.querySelector<HTMLElement>('[data-pwa="iosModal"]')!;
  const closeIosBtn = installMount.querySelector<HTMLButtonElement>('[data-pwa="closeIosBtn"]')!;
  const offlineBanner = offlineMount.querySelector<HTMLElement>('[data-pwa="offlineBanner"]')!;

  const getStatus = (): PwaStatusSnapshot => ({
    isInstalled,
    isInstallable: Boolean(deferredPrompt),
    isIOS,
    isOnline,
    swRegistered,
  });

  const render = () => {
    offlineBanner.classList.toggle('hidden', isOnline);
    if (isInstalled) {
      installBtn.classList.add('hidden');
      iosModal.classList.add('hidden');
    } else if (deferredPrompt) {
      installBtn.textContent = 'Install App';
      installBtn.classList.remove('hidden');
    } else if (isIOS) {
      installBtn.textContent = 'Add to Home';
      installBtn.classList.remove('hidden');
    } else {
      installBtn.classList.add('hidden');
    }
    iosModal.classList.toggle('hidden', !showIosModal);
    onStatusChange?.(getStatus());
  };

  const triggerInstall = async (): Promise<boolean> => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const {outcome} = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        isInstalled = true;
        deferredPrompt = null;
        render();
        return true;
      }
      render();
      return false;
    }
    if (isIOS && !isInstalled) {
      showIosModal = true;
      render();
    }
    return false;
  };

  const onBeforeInstall = (e: Event) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    render();
  };
  const onAppInstalled = () => {
    isInstalled = true;
    deferredPrompt = null;
    showIosModal = false;
    render();
  };
  const onOnline = () => {
    isOnline = true;
    render();
  };
  const onOffline = () => {
    isOnline = false;
    render();
  };

  installBtn.addEventListener('click', () => void triggerInstall());
  closeIosBtn.addEventListener('click', () => {
    showIosModal = false;
    render();
  });

  window.addEventListener('beforeinstallprompt', onBeforeInstall);
  window.addEventListener('appinstalled', onAppInstalled);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  render();

  return {
    getStatus,
    triggerInstall,
    dispose: () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    },
  };
}
