import {normalizeOrigin} from '../engine/DragonTigerEngine.ts';
import {escapeHtml} from './formatters.ts';
import {buildWizardApiUrl} from './healthProbe.ts';
import {createSettingTooltip} from './Tooltip.ts';
import {buildPersonalizedScript} from './userscriptPreset.ts';

export const DEFAULT_SITE_ORIGIN = 'https://up365.pro';
const SITE_ORIGIN_STORAGE_KEY = 'hbb_site_origin';

export type MobileBrowserKind =
  | 'android_chrome'
  | 'firefox_android'
  | 'ios_safari'
  | 'desktop';

export function getValidSiteOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*')) return '';
  const origin = normalizeOrigin(trimmed);
  if (!origin) return '';
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'https:') return origin;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return origin;
    }
    return '';
  } catch {
    return '';
  }
}

export function getSiteValidationError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'साइट का पता खाली है। पहले https://your-site.com जैसा सही पता डालें।';
  }
  if (trimmed.includes('*')) {
    return 'साइट के पते में wildcard (*) मान्य नहीं है। पूरा https:// पता लिखें।';
  }
  return 'गलत पता: कृपया सही https:// साइट पता लिखें (http केवल localhost के लिए मान्य है)।';
}

function readSavedSiteOrigin(): string {
  try {
    return getValidSiteOrigin(window.localStorage.getItem(SITE_ORIGIN_STORAGE_KEY) ?? '');
  } catch {
    return '';
  }
}

function writeSavedSiteOrigin(origin: string): void {
  try {
    if (origin) {
      window.localStorage.setItem(SITE_ORIGIN_STORAGE_KEY, origin);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function isRunningInIframe(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

export function detectBrowserKind(
  userAgent: string,
  maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0
): MobileBrowserKind {
  const ua = userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua) || (maxTouchPoints > 1 && /Macintosh/i.test(ua))) {
    return 'ios_safari';
  }
  const isAndroidOrTouchLinux =
    /Android/i.test(ua) || (maxTouchPoints > 0 && /Linux|X11/i.test(ua));
  if (isAndroidOrTouchLinux && /Firefox/i.test(ua)) {
    return 'firefox_android';
  }
  if (isAndroidOrTouchLinux) {
    return 'android_chrome';
  }
  return 'desktop';
}

export function getBrowserGuidance(kind: MobileBrowserKind): {
  badge: string;
  headline: string;
  steps: string[];
} {
  switch (kind) {
    case 'android_chrome':
      return {
        badge: 'Android Chrome पहचाना गया',
        headline:
          'Chrome पर userscript मैनेजर नहीं चलता। Firefox (Android) में Violentmonkey जोड़ो, या नीचे Bookmarklet इस्तेमाल करो।',
        steps: [
          '1. ऊपर साइट का पता डालकर Auto setup (1 tap) दबाएँ।',
          '2. आसान रास्ता: नीचे दिए "Copy Bookmarklet" से टेक्स्ट कॉपी करें।',
          '3. या Play Store से Firefox (Android) में Violentmonkey जोड़कर Install / Download दबाएँ।',
          '4. अपनी साइट पर लॉगिन करके HBB पैनल में अपना ID/पासवर्ड खुद डालें (स्क्रिप्ट में पासवर्ड नहीं जाता)।',
        ],
      };
    case 'firefox_android':
      return {
        badge: 'Firefox Android पहचाना गया',
        headline: 'Violentmonkey या Tampermonkey जोड़ो, फिर Install बटन दबाओ।',
        steps: [
          '1. Firefox Add-ons से Violentmonkey या Tampermonkey एक्सटेंशन चालू करें।',
          '2. अपनी साइट का पता भरकर "Install script" (या "Download script") दबाएँ।',
          '3. Confirm Installation चुनें — स्क्रिप्ट अपने-आप आपकी साइट से जुड़ जाएगी।',
        ],
      };
    case 'ios_safari':
      return {
        badge: 'iOS Safari पहचाना गया',
        headline:
          "App Store से 'Userscripts' ऐप जोड़ो, Safari एक्सटेंशन चालू करो, फिर स्क्रिप्ट जोड़ो।",
        steps: [
          "1. App Store से 'Userscripts' ऐप इंस्टॉल करें और Settings -> Safari -> Extensions में चालू करें।",
          '2. "Download script" से फ़ाइल सेव करें या "Show script" -> "Copy" से स्क्रिप्ट कॉपी करें।',
          "3. 'Userscripts' ऐप के फ़ोल्डर में नई .user.js स्क्रिप्ट जोड़ें (या नीचे Bookmarklet उपयोग करें)।",
        ],
      };
    default:
      return {
        badge: 'Desktop ब्राउज़र पहचाना गया',
        headline:
          'Tampermonkey या Violentmonkey एक्सटेंशन जोड़कर Install script या Download script दबाएँ।',
        steps: [
          '1. साइट का https:// पता भरें और Auto setup (1 tap) दबाएँ।',
          '2. "Install script" दबाकर एक्सटेंशन में Confirm करें (या "Download script" / "Show script" उपयोग करें)।',
          '3. अपनी साइट खोलकर लॉगिन करें; ID और पासवर्ड सिर्फ़ ब्राउज़र के HBB पैनल में रहेंगी।',
        ],
      };
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea fallback
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.className = 'sr-only';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function openInstallLink(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function buildInstallEndpoint(
  baseOrigin: string,
  validSiteOrigin: string,
  forDownload: boolean,
  apiBaseOverride?: string,
  validAdminOrigin?: string
): string {
  const dl = forDownload ? '&download=1' : '';
  const adm = validAdminOrigin && validAdminOrigin !== validSiteOrigin
    ? `&admin=${encodeURIComponent(validAdminOrigin)}`
    : '';
  const pathAndQuery = `/api/install/hbb.user.js?site=${encodeURIComponent(validSiteOrigin)}${adm}${dl}`;
  const envOrOverride = buildWizardApiUrl(pathAndQuery, apiBaseOverride);
  if (/^https?:\/\//i.test(envOrOverride)) {
    return envOrOverride;
  }
  const origin = baseOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
  return `${origin}${pathAndQuery}`;
}

export function buildBookmarkletCode(
  baseOrigin: string,
  validSiteOrigin: string,
  validAdminOrigin?: string
): string {
  const sourceUrl = buildInstallEndpoint(baseOrigin, validSiteOrigin, false, undefined, validAdminOrigin);
  return `javascript:(function(){var s=document.createElement('script');s.src=${JSON.stringify(sourceUrl)}+'&t='+Date.now();(document.head||document.documentElement).appendChild(s);})();`;
}

export function createAutoSetupCard(
  container: HTMLElement,
  lockSiteOrigin: (origin: string) => boolean,
  getFallbackOrigin?: () => string
): void {
  const dashOrigin = normalizeOrigin(window.location.origin);
  const inIframe = isRunningInIframe();
  const browserKind = detectBrowserKind(
    typeof navigator !== 'undefined' ? navigator.userAgent : '',
    typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0
  );
  const guidance = getBrowserGuidance(browserKind);

  container.innerHTML = `
    <div class="panel-head">
      <div class="control-cluster">
        <h3>Auto Setup Wizard</h3>
        ${createSettingTooltip('Auto Setup Wizard', 'Enter your game site address once and tap Auto setup (1 tap). It locks Feed A, prepares your personalised userscript, and enables direct mobile or desktop installation.')}
      </div>
      <span class="badge badge-conn-idle">Dry-Run stays ON</span>
    </div>
    <p class="panel-sub">Only your site address is needed here. Your ID and password are typed once in the userscript panel on your own device and are never put in this dashboard, script URL, or script file.</p>
    <div class="field">
      <div class="field-label-row"><label for="as-site">Your site address</label></div>
      <input id="as-site" type="url" class="text-input" placeholder="${DEFAULT_SITE_ORIGIN}" autocomplete="off" data-as="site" />
    </div>
    <div class="control-cluster">
      <button type="button" class="btn btn-accent" data-as="generate">Auto setup (1 tap)</button>
      <button type="button" class="btn btn-tie" data-as="install" disabled>Install script</button>
      <a class="btn btn-outline" data-as="download" href="#" download="hbb-my-site.user.js" aria-disabled="true" tabindex="-1"${inIframe ? ' target="_blank" rel="noopener noreferrer"' : ''}>Download script</a>
      <button type="button" class="btn btn-outline" data-as="copy" disabled>Copy script</button>
      <button type="button" class="btn btn-outline" data-as="showScript" disabled>Show script</button>
    </div>
    ${
      inIframe
        ? `<p class="setup-warn-box" data-as="iframeNotice">प्रीव्यू में डाउनलोड रुक सकता है। अपने डिप्लॉय किए ऐप का पता फ़ोन के ब्राउज़र में सीधे खोलो।</p>`
        : ''
    }
    <div class="state-box hidden" data-as="msg" role="status"></div>
    <div class="setup-box hidden" data-as="scriptDrawer">
      <div class="setup-inline-bar">
        <strong>Userscript Source (फ़ोन पर मैन्युअल कॉपी के लिए)</strong>
        <div class="control-cluster">
          <button type="button" class="btn btn-outline btn-xs" data-as="selectAllScript">Select all</button>
          <button type="button" class="btn btn-accent btn-xs" data-as="copyDrawerScript">Copy</button>
          <button type="button" class="btn btn-outline btn-xs" data-as="closeDrawer">Close</button>
        </div>
      </div>
      <textarea class="text-input mono" rows="8" readonly data-as="scriptPreview" aria-label="Personalized userscript source"></textarea>
    </div>
    <div class="setup-box" data-as="browserGuide">
      <div class="setup-inline-bar">
        <strong>फ़ोन / ब्राउज़र गाइड</strong>
        <span class="badge badge-conn-idle">${escapeHtml(guidance.badge)}</span>
      </div>
      <p class="panel-sub">${escapeHtml(guidance.headline)}</p>
      <ol class="embed-steps">
        ${guidance.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}
      </ol>
    </div>
    <div class="setup-box" data-as="bookmarkletBox">
      <div class="setup-inline-bar">
        <strong>Bookmarklet विकल्प (बिना Extension के)</strong>
        <div class="control-cluster">
          <a class="btn btn-outline btn-xs" data-as="bookmarkletLink" href="#" aria-disabled="true" tabindex="-1">HBB Bookmarklet</a>
          <button type="button" class="btn btn-accent btn-xs" data-as="copyBookmarklet" disabled>Copy Bookmarklet</button>
        </div>
      </div>
      <p class="panel-sub">फ़ोन के ब्राउज़र में नया बुकमार्क बनाओ, पता वह टेक्स्ट रखो, फिर अपनी साइट पर जाकर उस बुकमार्क को खोलो। कुछ साइटें इसे रोक सकती हैं।</p>
      <input type="text" class="text-input mono" readonly data-as="bookmarkletText" aria-label="Bookmarklet javascript URL" placeholder="पहले ऊपर सही साइट पता भरें" />
    </div>
    <p class="panel-sub">This dashboard is hosted at <code>${escapeHtml(dashOrigin || 'no usable origin in this preview')}</code>${dashOrigin ? '' : '. Deploy it over https so the script can reach it.'}</p>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-as="${k}"]`) as T;
  const siteInput = q<HTMLInputElement>('site');
  const generateBtn = q<HTMLButtonElement>('generate');
  const installBtn = q<HTMLButtonElement>('install');
  const downloadLink = q<HTMLAnchorElement>('download');
  const copyBtn = q<HTMLButtonElement>('copy');
  const showScriptBtn = q<HTMLButtonElement>('showScript');
  const scriptDrawer = q<HTMLDivElement>('scriptDrawer');
  const scriptPreview = q<HTMLTextAreaElement>('scriptPreview');
  const selectAllScriptBtn = q<HTMLButtonElement>('selectAllScript');
  const copyDrawerScriptBtn = q<HTMLButtonElement>('copyDrawerScript');
  const closeDrawerBtn = q<HTMLButtonElement>('closeDrawer');
  const bookmarkletLink = q<HTMLAnchorElement>('bookmarkletLink');
  const copyBookmarkletBtn = q<HTMLButtonElement>('copyBookmarklet');
  const bookmarkletText = q<HTMLInputElement>('bookmarkletText');
  const msg = q('msg');
  let current = '';
  let currentBookmarklet = '';

  const show = (text: string, isError = false) => {
    msg.textContent = text;
    msg.className = `state-box${isError ? ' state-error' : ''}`;
  };

  const fetchPersonalizedScript = async (validOrigin: string): Promise<string> => {
    const primaryEndpoint = buildInstallEndpoint(window.location.origin, validOrigin, false);
    const legacyEndpoint = `${window.location.origin}/install/hbb.user.js?site=${encodeURIComponent(validOrigin)}`;
    for (const endpoint of [primaryEndpoint, legacyEndpoint]) {
      try {
        const serverRes = await fetch(endpoint);
        if (serverRes.ok) {
          const text = await serverRes.text();
          if (text.includes('__HBB_PRESET__')) {
            return text;
          }
        }
      } catch {
        // Fall through to next endpoint or static base file
      }
    }

    const res = await fetch('/hbb-mobile.user.js');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const built = buildPersonalizedScript(
      await res.text(),
      validOrigin,
      dashOrigin
    );
    if (!built.ok) {
      throw new Error(built.error);
    }
    return built.script;
  };

  const syncActionStates = () => {
    const raw = siteInput.value;
    const valid = getValidSiteOrigin(raw);
    installBtn.disabled = !valid;
    showScriptBtn.disabled = !valid;

    if (valid) {
      const dlHref = buildInstallEndpoint(window.location.origin, valid, true);
      downloadLink.href = dlHref;
      downloadLink.setAttribute('download', 'hbb-my-site.user.js');
      downloadLink.removeAttribute('aria-disabled');
      downloadLink.removeAttribute('tabindex');
      if (inIframe) {
        downloadLink.setAttribute('target', '_blank');
        downloadLink.setAttribute('rel', 'noopener noreferrer');
      } else {
        downloadLink.removeAttribute('target');
        downloadLink.removeAttribute('rel');
      }

      currentBookmarklet = buildBookmarkletCode(window.location.origin, valid);
      bookmarkletLink.href = currentBookmarklet;
      bookmarkletLink.removeAttribute('aria-disabled');
      bookmarkletLink.removeAttribute('tabindex');
      copyBookmarkletBtn.disabled = false;
      bookmarkletText.value = currentBookmarklet;
    } else {
      downloadLink.href = '#';
      downloadLink.setAttribute('aria-disabled', 'true');
      downloadLink.setAttribute('tabindex', '-1');

      current = '';
      copyBtn.disabled = true;
      currentBookmarklet = '';
      bookmarkletLink.href = '#';
      bookmarkletLink.setAttribute('aria-disabled', 'true');
      bookmarkletLink.setAttribute('tabindex', '-1');
      copyBookmarkletBtn.disabled = true;
      bookmarkletText.value = '';
      scriptDrawer.classList.add('hidden');
      scriptPreview.value = '';

      if (raw.trim()) {
        show(getSiteValidationError(raw), true);
      } else {
        msg.className = 'state-box hidden';
        msg.textContent = '';
      }
    }
    return valid;
  };

  const runAutoSetup = async () => {
    current = '';
    copyBtn.disabled = true;

    const raw = siteInput.value.trim();
    const validOrigin = syncActionStates();

    if (!validOrigin) {
      show(getSiteValidationError(raw), true);
      return;
    }

    writeSavedSiteOrigin(validOrigin);
    siteInput.value = validOrigin;
    syncActionStates();
    const locked = lockSiteOrigin(validOrigin);

    try {
      const script = await fetchPersonalizedScript(validOrigin);
      current = script;
      copyBtn.disabled = false;
      const blob = new Blob([script], {type: 'text/javascript;charset=utf-8'});
      const blobUrl = URL.createObjectURL(blob);
      downloadLink.href = blobUrl;
      downloadLink.setAttribute('download', 'hbb-my-site.user.js');
      downloadLink.removeAttribute('target');
      downloadLink.removeAttribute('rel');
      if (!scriptDrawer.classList.contains('hidden')) {
        scriptPreview.value = current;
      }
      show(
        `One-tap setup ready for ${validOrigin}. ` +
          (locked
            ? 'Feed A origin is locked. Tap "Install script", "Download script", or use Bookmarklet below.'
            : 'Could not lock Feed A automatically. Lock the origin above.')
      );
    } catch (err) {
      show(
        `Origin ${locked ? 'locked' : 'saved'} for ${validOrigin}, but could not load the script (${err instanceof Error ? err.message : 'unknown error'}). Use "Install script" or "Download script" directly.`,
        !locked
      );
    }
  };

  generateBtn.addEventListener('click', () => {
    void runAutoSetup();
  });

  siteInput.addEventListener('input', () => {
    syncActionStates();
  });

  siteInput.addEventListener('change', () => {
    if (getValidSiteOrigin(siteInput.value)) {
      void runAutoSetup();
    } else {
      syncActionStates();
    }
  });

  siteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runAutoSetup();
    }
  });

  installBtn.addEventListener('click', () => {
    const validOrigin = syncActionStates();
    if (!validOrigin) {
      show(getSiteValidationError(siteInput.value), true);
      return;
    }
    writeSavedSiteOrigin(validOrigin);
    lockSiteOrigin(validOrigin);
    const installUrl = buildInstallEndpoint(window.location.origin, validOrigin, false);
    openInstallLink(installUrl);
    show(`Opened one-tap install link for ${validOrigin}. Confirm installation in Tampermonkey, Violentmonkey, or Userscripts.`);
  });

  downloadLink.addEventListener('click', (e) => {
    const validOrigin = syncActionStates();
    if (!validOrigin) {
      e.preventDefault();
      show(getSiteValidationError(siteInput.value), true);
      return;
    }
    writeSavedSiteOrigin(validOrigin);
    lockSiteOrigin(validOrigin);
    show(`Downloading hbb-my-site.user.js for ${validOrigin}…`);
  });

  copyBtn.addEventListener('click', () => {
    if (!current) {
      show(getSiteValidationError(siteInput.value), true);
      return;
    }
    void copyText(current).then((ok) =>
      show(
        ok
          ? 'Script copied. Paste it into a new userscript.'
          : 'Clipboard blocked. Use "Show script" or "Download script" instead.',
        !ok
      )
    );
  });

  showScriptBtn.addEventListener('click', () => {
    const validOrigin = syncActionStates();
    if (!validOrigin) {
      show(getSiteValidationError(siteInput.value), true);
      return;
    }
    if (!scriptDrawer.classList.contains('hidden')) {
      scriptDrawer.classList.add('hidden');
      return;
    }
    void (async () => {
      showScriptBtn.disabled = true;
      try {
        if (!current) {
          current = await fetchPersonalizedScript(validOrigin);
          copyBtn.disabled = false;
        }
        scriptPreview.value = current;
        scriptDrawer.classList.remove('hidden');
      } catch (err) {
        show(
          `Could not load script (${err instanceof Error ? err.message : 'unknown error'}).`,
          true
        );
      } finally {
        showScriptBtn.disabled = false;
      }
    })();
  });

  selectAllScriptBtn.addEventListener('click', () => {
    scriptPreview.focus();
    scriptPreview.select();
    scriptPreview.setSelectionRange(0, scriptPreview.value.length);
  });

  copyDrawerScriptBtn.addEventListener('click', () => {
    void copyText(scriptPreview.value).then((ok) =>
      show(
        ok
          ? 'Script copied from viewer.'
          : 'Clipboard blocked. Tap "Select all" and copy manually.',
        !ok
      )
    );
  });

  closeDrawerBtn.addEventListener('click', () => {
    scriptDrawer.classList.add('hidden');
  });

  bookmarkletLink.addEventListener('click', (e) => {
    const validOrigin = syncActionStates();
    if (!validOrigin) {
      e.preventDefault();
      show(getSiteValidationError(siteInput.value), true);
      return;
    }
    e.preventDefault();
    void copyText(currentBookmarklet).then((ok) =>
      show(
        ok
          ? 'Bookmarklet copied! इसे ब्राउज़र के नए बुकमार्क URL में सेव करें।'
          : 'नीचे दिए टेक्स्ट बॉक्स से Bookmarklet कॉपी करें।',
        !ok
      )
    );
  });

  copyBookmarkletBtn.addEventListener('click', () => {
    if (!currentBookmarklet) {
      show(getSiteValidationError(siteInput.value), true);
      return;
    }
    void copyText(currentBookmarklet).then((ok) =>
      show(
        ok
          ? 'Bookmarklet copied. नया बुकमार्क बनाकर URL में पेस्ट करें।'
          : 'Clipboard blocked. ऊपर के बॉक्स से मैन्युअल कॉपी करें।',
        !ok
      )
    );
  });

  const fallbackOrigin = getValidSiteOrigin(getFallbackOrigin?.() ?? '');
  const savedOrigin = readSavedSiteOrigin() || fallbackOrigin || DEFAULT_SITE_ORIGIN;
  if (savedOrigin) {
    siteInput.value = savedOrigin;
    syncActionStates();
    void runAutoSetup();
  } else {
    syncActionStates();
  }
}
