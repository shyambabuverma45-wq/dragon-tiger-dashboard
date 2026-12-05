export interface HealthProbeAttempt {
  url: string;
  httpStatus: number | null;
  ok: boolean;
  reason: string;
}

export interface HealthProbeResult {
  ok: boolean;
  checkedUrl: string;
  httpStatus: number | null;
  latencyMs: number;
  reason: string;
  attempts: HealthProbeAttempt[];
  payload: {status?: string; uptime?: number; time?: string} | null;
}

export function normalizeWizardApiBase(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return '';
  }
}

export function buildWizardApiUrl(routePath: string, apiBaseOverride?: string): string {
  if (/^https?:\/\//i.test(routePath)) return routePath;
  const envBase =
    typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env as Record<string, string | undefined>).VITE_AGENT_API_BASE
      : '';
  const base = normalizeWizardApiBase(apiBaseOverride ?? envBase);
  return `${base}${routePath}`;
}

export async function probeSingleHealthUrl(
  url: string,
  fetchFn: typeof fetch = fetch
): Promise<
  HealthProbeAttempt & {
    payload: {status?: string; uptime?: number; time?: string} | null;
  }
> {
  try {
    const res = await fetchFn(url, {cache: 'no-store'});
    const rawText = await res.text();
    if (!res.ok) {
      return {
        url,
        httpStatus: res.status,
        ok: false,
        reason: `${url} HTTP ${res.status}`,
        payload: null,
      };
    }
    let parsed: {status?: string; uptime?: number; time?: string} | null = null;
    try {
      parsed = JSON.parse(rawText) as {status?: string; uptime?: number; time?: string};
    } catch {
      const isHtml = /^\s*</.test(rawText);
      return {
        url,
        httpStatus: res.status,
        ok: false,
        reason: isHtml
          ? `${url} HTTP ${res.status}: JSON की जगह HTML मिला (server.ts नहीं चल रहा या VITE_AGENT_API_BASE सेट करें)`
          : `${url} HTTP ${res.status}: अमान्य JSON मिला`,
        payload: null,
      };
    }
    if (parsed?.status === 'ok') {
      return {
        url,
        httpStatus: res.status,
        ok: true,
        reason: '',
        payload: parsed,
      };
    }
    return {
      url,
      httpStatus: res.status,
      ok: false,
      reason: `${url} HTTP ${res.status}: status=${String(parsed?.status ?? 'unknown')}`,
      payload: parsed,
    };
  } catch (err) {
    return {
      url,
      httpStatus: null,
      ok: false,
      reason: `${url} नेटवर्क त्रुटि: ${err instanceof Error ? err.message : 'Server unreachable'}`,
      payload: null,
    };
  }
}

export async function probeServerHealth(opts?: {
  apiBase?: string;
  fetchFn?: typeof fetch;
}): Promise<HealthProbeResult> {
  const started = Date.now();
  const fetchFn = opts?.fetchFn ?? fetch;
  const routes = ['/api/healthz', '/healthz'];
  const attempts: HealthProbeAttempt[] = [];

  for (const route of routes) {
    const url = buildWizardApiUrl(route, opts?.apiBase);
    const attempt = await probeSingleHealthUrl(url, fetchFn);
    attempts.push({
      url: attempt.url,
      httpStatus: attempt.httpStatus,
      ok: attempt.ok,
      reason: attempt.reason,
    });
    if (attempt.ok) {
      return {
        ok: true,
        checkedUrl: attempt.url,
        httpStatus: attempt.httpStatus,
        latencyMs: Math.max(1, Date.now() - started),
        reason: '',
        attempts,
        payload: attempt.payload,
      };
    }
  }

  const first = attempts[0];
  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    checkedUrl: first?.url ?? buildWizardApiUrl('/api/healthz', opts?.apiBase),
    httpStatus: first?.httpStatus ?? last?.httpStatus ?? null,
    latencyMs: Math.max(1, Date.now() - started),
    reason: attempts.map((a) => a.reason).filter(Boolean).join(' -> fallback: '),
    attempts,
    payload: null,
  };
}
