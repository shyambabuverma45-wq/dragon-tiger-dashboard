export interface InstallScriptResult {
  ok: boolean;
  error: string;
  siteOrigin: string;
  script: string;
}

const MATCH_LINE = /^\/\/ @match\s+.*$/m;
const PRESET_LINE = /^\s*var PRESET = .*\/\/ __HBB_PRESET__\s*$/m;

function normalizeSafeOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes('*')) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function isAllowedSiteUrl(siteOrigin: string): boolean {
  if (!siteOrigin) return false;
  try {
    const parsed = new URL(siteOrigin);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Pure helper that personalizes hbb-mobile.user.js for one authorized site:
 * updates @match, sets PRESET {dashboardUrl, autoSetup: true}, and uses function
 * replacers in String.replace so "$" in URLs or scripts is never treated as a pattern.
 */
export function buildInstallScript(
  baseScript: string,
  siteUrl: string,
  dashboardOrigin: string,
  adminUrl = ''
): InstallScriptResult {
  const fail = (error: string): InstallScriptResult => ({
    ok: false,
    error,
    siteOrigin: '',
    script: '',
  });

  const siteOrigin = normalizeSafeOrigin(siteUrl);
  if (!siteOrigin) {
    return fail('Enter a valid site address like https://your-site.com');
  }
  if (!isAllowedSiteUrl(siteOrigin)) {
    return fail('Site address must use https:// (http is only allowed for localhost).');
  }

  let adminOrigin = '';
  if (typeof adminUrl === 'string' && adminUrl.trim()) {
    adminOrigin = normalizeSafeOrigin(adminUrl);
    if (!adminOrigin) {
      return fail('Enter a valid admin panel address like https://admin.your-site.com');
    }
    if (!isAllowedSiteUrl(adminOrigin)) {
      return fail('Admin panel address must use https:// (http is only allowed for localhost).');
    }
  }

  if (!MATCH_LINE.test(baseScript) || !PRESET_LINE.test(baseScript)) {
    return fail('The base userscript is missing its @match or PRESET line.');
  }

  const dashOrigin = dashboardOrigin ? normalizeSafeOrigin(dashboardOrigin) : '';
  const preset = {
    dashboardUrl: dashOrigin ? `${dashOrigin}/` : '',
    autoSetup: true,
  };
  const matchReplacement =
    adminOrigin && adminOrigin !== siteOrigin
      ? `// @match        ${siteOrigin}/*\n// @match        ${adminOrigin}/*`
      : `// @match        ${siteOrigin}/*`;
  const presetReplacement = `  var PRESET = ${JSON.stringify(preset)}; // __HBB_PRESET__`;

  const script = baseScript
    .replace(MATCH_LINE, () => matchReplacement)
    .replace(PRESET_LINE, () => presetReplacement);

  return {
    ok: true,
    error: '',
    siteOrigin,
    script,
  };
}

