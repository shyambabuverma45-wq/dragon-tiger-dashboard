import {normalizeOrigin} from '../engine/DragonTigerEngine.ts';

export interface PresetResult {
  ok: boolean;
  error: string;
  siteOrigin: string;
  script: string;
}

const MATCH_LINE = /^\/\/ @match\s+.*$/m;
const PRESET_LINE = /^\s*var PRESET = .*\/\/ __HBB_PRESET__\s*$/m;

/**
 * Turns the generic hbb-mobile.user.js into a script for ONE site: sets the
 * @match line, pre-fills the dashboard address, and turns on Auto Setup.
 * No password is ever written into the script.
 */
export function buildPersonalizedScript(
  baseScript: string,
  siteUrl: string,
  dashboardUrl: string,
  adminUrl = ''
): PresetResult {
  const siteOrigin = normalizeOrigin(siteUrl);
  const fail = (error: string): PresetResult => ({
    ok: false,
    error,
    siteOrigin: '',
    script: '',
  });

  if (!siteOrigin) {
    return fail('Enter your site address like https://your-site.com');
  }
  const siteHost = new URL(siteOrigin);
  const isLocal = siteHost.hostname === 'localhost' || siteHost.hostname === '127.0.0.1';
  if (siteHost.protocol !== 'https:' && !isLocal) {
    return fail('Your site must use https:// (http is only allowed for localhost).');
  }

  let adminOrigin = '';
  if (typeof adminUrl === 'string' && adminUrl.trim()) {
    adminOrigin = normalizeOrigin(adminUrl);
    if (!adminOrigin) {
      return fail('Enter a valid admin panel address like https://admin.your-site.com');
    }
    const adminHost = new URL(adminOrigin);
    const adminLocal = adminHost.hostname === 'localhost' || adminHost.hostname === '127.0.0.1';
    if (adminHost.protocol !== 'https:' && !adminLocal) {
      return fail('Admin panel URL must use https:// (http is only allowed for localhost).');
    }
  }

  if (!MATCH_LINE.test(baseScript) || !PRESET_LINE.test(baseScript)) {
    return fail('The base userscript is missing its @match or PRESET line.');
  }

  const dash = dashboardUrl ? normalizeOrigin(dashboardUrl) : '';
  const preset = {dashboardUrl: dash ? `${dash}/` : '', autoSetup: true};
  const matchLine =
    adminOrigin && adminOrigin !== siteOrigin
      ? `// @match        ${siteOrigin}/*\n// @match        ${adminOrigin}/*`
      : `// @match        ${siteOrigin}/*`;
  const presetLine = `  var PRESET = ${JSON.stringify(preset)}; // __HBB_PRESET__`;
  const script = baseScript
    .replace(MATCH_LINE, () => matchLine)
    .replace(PRESET_LINE, () => presetLine);
  return {ok: true, error: '', siteOrigin, script};
}

