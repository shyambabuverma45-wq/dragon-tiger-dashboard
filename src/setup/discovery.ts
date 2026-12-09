import {redactSecrets} from '../agent/securityPolicy.ts';
import {validateExternalUrl} from './crypto.ts';
import {
  EMPTY_CONFIDENCE,
  EMPTY_DISCOVERY_ENDPOINTS,
  EMPTY_FIELD_MAPPING,
  type SiteConnectionSecrets,
} from './database.ts';
import type {
  ApiDiscoveryState,
  DiscoveryEndpoints,
  DiscoveryFieldMapping,
  DiscoveryPollSample,
  FieldConfidence,
} from './types.ts';

export interface DiscoveryFetchOptions {
  allowLoopback?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  secrets?: SiteConnectionSecrets;
  siteAuthToken?: string;
  siteCookie?: string;
}

const DISALLOWED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function getValueByPath(obj: unknown, dotPath: string): unknown {
  if (!obj || typeof obj !== 'object' || !dotPath.trim()) return undefined;
  const parts = dotPath.trim().split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (!part || DISALLOWED_PATH_SEGMENTS.has(part)) return undefined;
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val.replace(/,/g, ''));
    if (Number.isFinite(num)) return num;
  }
  return null;
}

function toStringOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s ? s : null;
}

interface CandidateMatch {
  path: string;
  confidence: FieldConfidence;
}

const FIELD_CANDIDATES: Record<keyof DiscoveryFieldMapping, Array<{keys: string[]; conf: FieldConfidence}>> = {
  roundId: [
    {keys: ['roundId', 'round_id', 'currentRoundId', 'gameId'], conf: 'high'},
    {keys: ['round.id', 'data.roundId', 'data.round_id', 'state.roundId'], conf: 'high'},
    {keys: ['matchId', 'handId', 'id'], conf: 'medium'},
  ],
  timer: [
    {keys: ['timer', 'secondsLeft', 'countdown', 'timeRemaining'], conf: 'high'},
    {keys: ['data.timer', 'data.secondsLeft', 'round.timer', 'state.timer'], conf: 'high'},
    {keys: ['remaining', 'seconds', 'ttl'], conf: 'medium'},
  ],
  dragonTotal: [
    {keys: ['dragonTotal', 'dragon_total', 'totals.dragon', 'pool.dragon', 'bets.dragon'], conf: 'high'},
    {keys: ['data.dragonTotal', 'data.totals.dragon', 'round.dragonTotal'], conf: 'high'},
    {keys: ['dragon', 'dTotal'], conf: 'medium'},
  ],
  tigerTotal: [
    {keys: ['tigerTotal', 'tiger_total', 'totals.tiger', 'pool.tiger', 'bets.tiger'], conf: 'high'},
    {keys: ['data.tigerTotal', 'data.totals.tiger', 'round.tigerTotal'], conf: 'high'},
    {keys: ['tiger', 'tTotal'], conf: 'medium'},
  ],
  tieTotal: [
    {keys: ['tieTotal', 'tie_total', 'totals.tie', 'pool.tie', 'bets.tie'], conf: 'high'},
    {keys: ['data.tieTotal', 'data.totals.tie', 'round.tieTotal'], conf: 'high'},
    {keys: ['tie'], conf: 'medium'},
  ],
  balance: [
    {keys: ['balance', 'houseBalance', 'availableBalance', 'wallet.balance', 'data.balance'], conf: 'high'},
    {keys: ['credits', 'wallet', 'funds'], conf: 'medium'},
  ],
  betSide: [
    {keys: ['side', 'betSide', 'target'], conf: 'medium'},
  ],
  betAmount: [
    {keys: ['amount', 'stake', 'betAmount'], conf: 'medium'},
  ],
};

function flattenKeys(
  obj: unknown,
  prefix = '',
  depth = 0,
  out: Array<{path: string; value: unknown}> = []
): Array<{path: string; value: unknown}> {
  if (!obj || typeof obj !== 'object' || depth > 4) return out;
  if (Array.isArray(obj)) return out;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (DISALLOWED_PATH_SEGMENTS.has(key)) continue;
    const nextPath = prefix ? `${prefix}.${key}` : key;
    out.push({path: nextPath, value});
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenKeys(value, nextPath, depth + 1, out);
    }
  }
  return out;
}

export function inferFieldMapping(samplePayloads: unknown[]): {
  mapping: DiscoveryFieldMapping;
  confidence: Record<keyof DiscoveryFieldMapping, FieldConfidence>;
} {
  const mapping: DiscoveryFieldMapping = {...EMPTY_FIELD_MAPPING};
  const confidence: Record<keyof DiscoveryFieldMapping, FieldConfidence> = {...EMPTY_CONFIDENCE};

  const mergedFlat: Array<{path: string; value: unknown}> = [];
  for (const payload of samplePayloads) {
    flattenKeys(payload, '', 0, mergedFlat);
  }

  for (const field of Object.keys(FIELD_CANDIDATES) as Array<keyof DiscoveryFieldMapping>) {
    let best: CandidateMatch | null = null;
    for (const group of FIELD_CANDIDATES[field]) {
      for (const candidateKey of group.keys) {
        const directHit = mergedFlat.find(
          (entry) =>
            entry.path === candidateKey ||
            entry.path.toLowerCase() === candidateKey.toLowerCase() ||
            entry.path.toLowerCase().endsWith(`.${candidateKey.toLowerCase()}`)
        );
        if (directHit && directHit.value !== undefined && typeof directHit.value !== 'object') {
          best = {path: directHit.path, confidence: group.conf};
          break;
        }
      }
      if (best) break;
    }

    if (best) {
      mapping[field] = best.path;
      confidence[field] = best.confidence;
    } else if (field === 'betSide' || field === 'betAmount') {
      confidence[field] = 'low';
    }
  }

  return {mapping, confidence};
}

export const BROWSER_COMPAT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/html, application/xhtml+xml;q=0.9, */*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

function buildAuthHeaders(options?: DiscoveryFetchOptions): Record<string, string> {
  const headers: Record<string, string> = {
    ...BROWSER_COMPAT_HEADERS,
  };
  if (options?.secrets?.apiKey) {
    headers['X-API-Key'] = options.secrets.apiKey;
    headers.Authorization = `Bearer ${options.secrets.apiKey}`;
  } else if (options?.siteAuthToken) {
    headers.Authorization = `Bearer ${options.siteAuthToken}`;
  }
  if (options?.siteCookie) {
    headers.Cookie = options.siteCookie;
  }
  return headers;
}

async function safeGetText(
  url: string,
  options: DiscoveryFetchOptions
): Promise<{ok: boolean; status: number; contentType: string; text: string; error?: string}> {
  const valid = validateExternalUrl(url, {allowLoopback: options.allowLoopback});
  if (!valid.ok) {
    return {ok: false, status: 0, contentType: '', text: '', error: valid.error};
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4000);
  try {
    const res = await fetch(valid.url.toString(), {
      method: 'GET',
      headers: buildAuthHeaders(options),
      signal: controller.signal,
      redirect: 'manual',
    });
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    return {ok: res.ok, status: res.status, contentType, text: text.slice(0, 200_000)};
  } catch (err) {
    return {
      ok: false,
      status: 0,
      contentType: '',
      text: '',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function safeGetJson(
  url: string,
  options: DiscoveryFetchOptions
): Promise<{ok: boolean; status: number; json: unknown; error?: string}> {
  const res = await safeGetText(url, options);
  if (!res.ok) return {ok: false, status: res.status, json: null, error: res.error};
  try {
    return {ok: true, status: res.status, json: JSON.parse(res.text)};
  } catch {
    return {ok: false, status: res.status, json: null, error: 'Response was not valid JSON.'};
  }
}

function extractEndpointsFromText(baseOrigin: string, text: string): Partial<DiscoveryEndpoints> {
  const found: Partial<DiscoveryEndpoints> = {};
  const pathMatches = text.match(/["'`]((?:https?:\/\/[^"'`\s]+)?\/[a-zA-Z0-9_\-./]+)["'`]/g) || [];
  const urls = pathMatches.map((m) => m.slice(1, -1));

  const toAbs = (raw: string): string => {
    try {
      return new URL(raw, baseOrigin).toString();
    } catch {
      return '';
    }
  };

  for (const raw of urls) {
    const lower = raw.toLowerCase();
    if (!found.openApiUrl && /(openapi|swagger|api-docs)/.test(lower)) found.openApiUrl = toAbs(raw);
    if (!found.loginUrl && /(auth\/login|\/login|signin)/.test(lower)) found.loginUrl = toAbs(raw);
    if (!found.totalsUrl && /(totals|pool|exposure|bets\/totals|table\/totals)/.test(lower)) {
      found.totalsUrl = toAbs(raw);
    }
    if (!found.roundUrl && /(round|game\/state|table\/state|current-round)/.test(lower)) {
      found.roundUrl = toAbs(raw);
    }
    if (!found.balanceUrl && /(balance|wallet|credits)/.test(lower)) {
      found.balanceUrl = toAbs(raw);
    }
    if (!found.betUrl && /(place-?bet|\/bet\b|wager|entry)/.test(lower)) {
      found.betUrl = toAbs(raw);
    }
  }

  const wsMatches = text.match(/wss?:\/\/[^\s"'`<>]+/gi) || [];
  if (wsMatches[0]) {
    const wsCheck = validateExternalUrl(wsMatches[0], {allowWs: true, allowLoopback: true});
    if (wsCheck.ok) found.wsUrl = wsCheck.url.toString();
  }
  return found;
}

const COMMON_OPENAPI_PATHS = ['/openapi.json', '/swagger.json', '/v3/api-docs', '/api/openapi.json'];
const COMMON_ROUND_PATHS = ['/api/round', '/api/game/state', '/api/table/state', '/api/dragon-tiger/round'];
const COMMON_TOTALS_PATHS = ['/api/totals', '/api/round/totals', '/api/bets/totals', '/api/pool', '/api/table/totals'];
const COMMON_BALANCE_PATHS = ['/api/balance', '/api/house/balance', '/api/wallet'];
const COMMON_LOGIN_PATHS = ['/api/auth/login', '/api/login'];
const COMMON_BET_PATHS = ['/api/bet', '/api/bets', '/api/place-bet'];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function verifyEndpointsReadOnly(
  endpoints: DiscoveryEndpoints,
  mapping: DiscoveryFieldMapping,
  options: DiscoveryFetchOptions
): Promise<{
  samples: DiscoveryPollSample[];
  verified: boolean;
  totalsAvailable: boolean;
  blockedReason: string;
}> {
  const totalsTarget = endpoints.totalsUrl || endpoints.roundUrl;
  if (!totalsTarget) {
    return {
      samples: [],
      verified: false,
      totalsAvailable: false,
      blockedReason:
        'No round/totals GET endpoint discovered. Paste a Network request or provide a house-only totals endpoint.',
    };
  }

  const samples: DiscoveryPollSample[] = [];
  const pollDelay = options.pollIntervalMs ?? 250;

  for (let i = 0; i < 5; i++) {
    if (i > 0 && pollDelay > 0) {
      await sleep(pollDelay);
    }

    const fetched = await safeGetJson(totalsTarget, options);
    let roundPayload: Record<string, unknown> = {};
    if (fetched.ok && fetched.json && typeof fetched.json === 'object') {
      roundPayload = {...(fetched.json as Record<string, unknown>)};
    }

    if (endpoints.roundUrl && endpoints.roundUrl !== totalsTarget) {
      const rJson = await safeGetJson(endpoints.roundUrl, options);
      if (rJson.ok && rJson.json && typeof rJson.json === 'object') {
        roundPayload = {...(rJson.json as Record<string, unknown>), ...roundPayload};
      }
    }

    if (endpoints.balanceUrl && endpoints.balanceUrl !== totalsTarget) {
      const bJson = await safeGetJson(endpoints.balanceUrl, options);
      if (bJson.ok && bJson.json && typeof bJson.json === 'object') {
        roundPayload = {...roundPayload, ...(bJson.json as Record<string, unknown>)};
      }
    }

    const roundId = toStringOrNull(getValueByPath(roundPayload, mapping.roundId));
    const timer = toFiniteNumber(getValueByPath(roundPayload, mapping.timer));
    const dragonTotal = toFiniteNumber(getValueByPath(roundPayload, mapping.dragonTotal));
    const tigerTotal = toFiniteNumber(getValueByPath(roundPayload, mapping.tigerTotal));
    const tieTotal = toFiniteNumber(getValueByPath(roundPayload, mapping.tieTotal));
    const balance = toFiniteNumber(getValueByPath(roundPayload, mapping.balance));

    samples.push({
      polledAt: new Date().toISOString(),
      roundId,
      timer,
      dragonTotal,
      tigerTotal,
      tieTotal,
      balance,
      ok: fetched.ok && dragonTotal !== null && tigerTotal !== null,
      note: fetched.ok
        ? dragonTotal !== null && tigerTotal !== null
          ? 'OK'
          : 'Missing Dragon/Tiger totals fields'
        : fetched.error || `HTTP ${fetched.status}`,
    });
  }

  const validSamples = samples.filter((s) => s.ok);
  if (validSamples.length < 2) {
    return {
      samples,
      verified: false,
      totalsAvailable: false,
      blockedReason:
        'Dragon/Tiger totals were unavailable across 5 read-only polls. Bot start is blocked until totals are readable.',
    };
  }

  // Check timer non-increasing & totals non-decreasing within the same round
  let monotonicIssues: string[] = [];
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (!prev.ok || !curr.ok) continue;
    const sameRound = prev.roundId && curr.roundId ? prev.roundId === curr.roundId : true;
    if (!sameRound) continue;

    if (prev.timer !== null && curr.timer !== null && curr.timer > prev.timer) {
      monotonicIssues.push(`Poll ${i + 1}: timer increased (${prev.timer} -> ${curr.timer})`);
    }
    if (
      prev.dragonTotal !== null &&
      curr.dragonTotal !== null &&
      curr.dragonTotal < prev.dragonTotal
    ) {
      monotonicIssues.push(
        `Poll ${i + 1}: Dragon total decreased within round (${prev.dragonTotal} -> ${curr.dragonTotal})`
      );
    }
    if (
      prev.tigerTotal !== null &&
      curr.tigerTotal !== null &&
      curr.tigerTotal < prev.tigerTotal
    ) {
      monotonicIssues.push(
        `Poll ${i + 1}: Tiger total decreased within round (${prev.tigerTotal} -> ${curr.tigerTotal})`
      );
    }
  }

  if (monotonicIssues.length > 0) {
    return {
      samples,
      verified: false,
      totalsAvailable: true,
      blockedReason: `Verification failed: ${monotonicIssues[0]}`,
    };
  }

  return {
    samples,
    verified: true,
    totalsAvailable: true,
    blockedReason: '',
  };
}

/**
 * Read-only auto discovery: NEVER sends any bet-placement POST/PUT requests.
 */
export async function runReadOnlyAutoDiscovery(
  siteUrl: string,
  options: DiscoveryFetchOptions
): Promise<ApiDiscoveryState> {
  const valid = validateExternalUrl(siteUrl, {allowLoopback: options.allowLoopback});
  if (!valid.ok) {
    return {
      siteUrl,
      endpoints: {...EMPTY_DISCOVERY_ENDPOINTS},
      fieldMapping: {...EMPTY_FIELD_MAPPING},
      confidence: {...EMPTY_CONFIDENCE},
      pollSamples: [],
      verified: false,
      totalsAvailable: false,
      houseOnlyTotalsUrl: '',
      capturedRequestNotes: '',
      blockedReason: valid.error,
      updatedAt: new Date().toISOString(),
    };
  }

  const baseOrigin = valid.url.origin;
  const endpoints: DiscoveryEndpoints = {...EMPTY_DISCOVERY_ENDPOINTS};
  const payloads: unknown[] = [];

  // 1. Inspect site entry document & linked JS scripts (GET only)
  const rootRes = await safeGetText(valid.url.toString(), options);
  if (rootRes.ok && rootRes.text) {
    if (rootRes.contentType.includes('application/json')) {
      try {
        payloads.push(JSON.parse(rootRes.text));
      } catch {
        // Ignore malformed json
      }
    } else {
      Object.assign(endpoints, extractEndpointsFromText(baseOrigin, rootRes.text));
      const scriptSrcs = [...rootRes.text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)]
        .map((m) => m[1])
        .slice(0, 4);
      for (const src of scriptSrcs) {
        try {
          const abs = new URL(src, valid.url.toString());
          if (abs.origin !== baseOrigin) continue;
          const jsRes = await safeGetText(abs.toString(), options);
          if (jsRes.ok && jsRes.text) {
            Object.assign(endpoints, extractEndpointsFromText(baseOrigin, jsRes.text));
          }
        } catch {
          // Ignore invalid script URL
        }
      }
    }
  }

  // 2. Check OpenAPI / Swagger spec paths (GET only)
  for (const relPath of COMMON_OPENAPI_PATHS) {
    if (endpoints.openApiUrl) break;
    const probeUrl = `${baseOrigin}${relPath}`;
    const spec = await safeGetJson(probeUrl, options);
    if (spec.ok && spec.json && typeof spec.json === 'object') {
      const pathsObj = (spec.json as {paths?: Record<string, unknown>}).paths;
      if (pathsObj && typeof pathsObj === 'object') {
        endpoints.openApiUrl = probeUrl;
        for (const p of Object.keys(pathsObj)) {
          const lower = p.toLowerCase();
          if (!endpoints.totalsUrl && /(totals|pool)/.test(lower)) endpoints.totalsUrl = `${baseOrigin}${p}`;
          if (!endpoints.roundUrl && /(round|state)/.test(lower)) endpoints.roundUrl = `${baseOrigin}${p}`;
          if (!endpoints.balanceUrl && /(balance|wallet)/.test(lower)) endpoints.balanceUrl = `${baseOrigin}${p}`;
          if (!endpoints.loginUrl && /login/.test(lower)) endpoints.loginUrl = `${baseOrigin}${p}`;
          if (!endpoints.betUrl && /(bet|wager)/.test(lower)) endpoints.betUrl = `${baseOrigin}${p}`;
        }
      }
    }
  }

  // 3. Probe common read-only GET paths for totals / round / balance (NEVER call bet/login)
  if (!endpoints.totalsUrl) {
    for (const relPath of COMMON_TOTALS_PATHS) {
      const url = `${baseOrigin}${relPath}`;
      const res = await safeGetJson(url, options);
      if (res.ok && res.json) {
        endpoints.totalsUrl = url;
        payloads.push(res.json);
        break;
      }
    }
  } else {
    const res = await safeGetJson(endpoints.totalsUrl, options);
    if (res.ok && res.json) payloads.push(res.json);
  }

  if (!endpoints.roundUrl) {
    for (const relPath of COMMON_ROUND_PATHS) {
      const url = `${baseOrigin}${relPath}`;
      const res = await safeGetJson(url, options);
      if (res.ok && res.json) {
        endpoints.roundUrl = url;
        payloads.push(res.json);
        break;
      }
    }
  } else {
    const res = await safeGetJson(endpoints.roundUrl, options);
    if (res.ok && res.json) payloads.push(res.json);
  }

  if (!endpoints.balanceUrl) {
    for (const relPath of COMMON_BALANCE_PATHS) {
      const url = `${baseOrigin}${relPath}`;
      const res = await safeGetJson(url, options);
      if (res.ok && res.json) {
        endpoints.balanceUrl = url;
        payloads.push(res.json);
        break;
      }
    }
  } else {
    const res = await safeGetJson(endpoints.balanceUrl, options);
    if (res.ok && res.json) payloads.push(res.json);
  }

  // Record metadata paths from HTML hints or defaults WITHOUT invoking them
  if (!endpoints.loginUrl && rootRes.ok && rootRes.text) {
    for (const relPath of COMMON_LOGIN_PATHS) {
      if (rootRes.text.includes(relPath)) {
        endpoints.loginUrl = `${baseOrigin}${relPath}`;
        break;
      }
    }
  }
  if (!endpoints.betUrl && rootRes.ok && rootRes.text) {
    for (const relPath of COMMON_BET_PATHS) {
      if (rootRes.text.includes(relPath)) {
        endpoints.betUrl = `${baseOrigin}${relPath}`;
        break;
      }
    }
  }

  // Check Socket.IO presence via GET handshake if wsUrl not yet found
  if (!endpoints.wsUrl) {
    const sioProbe = await safeGetText(`${baseOrigin}/socket.io/?EIO=4&transport=polling`, options);
    if (sioProbe.ok && sioProbe.text.includes('sid')) {
      endpoints.wsUrl = `${baseOrigin.replace(/^http/, 'ws')}/socket.io/`;
    }
  }

  const {mapping, confidence} = inferFieldMapping(payloads);
  const verification = await verifyEndpointsReadOnly(endpoints, mapping, options);

  return {
    siteUrl: valid.url.toString(),
    endpoints,
    fieldMapping: mapping,
    confidence,
    pollSamples: verification.samples,
    verified: verification.verified,
    totalsAvailable: verification.totalsAvailable,
    houseOnlyTotalsUrl: '',
    capturedRequestNotes: '',
    blockedReason: verification.blockedReason,
    updatedAt: new Date().toISOString(),
  };
}

export function parseCapturedNetworkRequest(
  snippet: string,
  options?: {allowLoopback?: boolean}
): {
  ok: true;
  detectedUrl: string;
  method: string;
  targetField: 'totalsUrl' | 'roundUrl' | 'balanceUrl' | 'betUrl' | 'loginUrl';
  sanitizedNote: string;
} | {ok: false; error: string} {
  const raw = String(snippet ?? '').trim();
  if (!raw) {
    return {ok: false, error: 'Paste a request URL, fetch(...), or cURL snippet from your browser Network tab.'};
  }

  const urlMatch = raw.match(/https?:\/\/[^\s"'`)\\]+/i);
  if (!urlMatch) {
    return {ok: false, error: 'Could not find a valid http:// or https:// URL in the pasted snippet.'};
  }

  const valid = validateExternalUrl(urlMatch[0], {allowLoopback: options?.allowLoopback});
  if (!valid.ok) return valid;

  const methodMatch =
    raw.match(/-X\s+(GET|POST|PUT|PATCH)/i) ||
    raw.match(/method\s*:\s*["'](GET|POST|PUT|PATCH)["']/i);
  const method = methodMatch ? methodMatch[1].toUpperCase() : 'GET';
  const lower = valid.url.pathname.toLowerCase();

  let targetField: 'totalsUrl' | 'roundUrl' | 'balanceUrl' | 'betUrl' | 'loginUrl' = 'totalsUrl';
  if (/(login|signin|auth)/.test(lower)) targetField = 'loginUrl';
  else if (/(balance|wallet)/.test(lower)) targetField = 'balanceUrl';
  else if (/(bet|wager|place)/.test(lower) || method === 'POST') targetField = 'betUrl';
  else if (/(round|state)/.test(lower) && !/(total|pool)/.test(lower)) targetField = 'roundUrl';

  const sanitizedNote = redactSecrets(
    `Captured ${method} ${valid.url.toString()} -> mapped to ${targetField}`
  ).slice(0, 400);

  return {
    ok: true,
    detectedUrl: valid.url.toString(),
    method,
    targetField,
    sanitizedNote,
  };
}

export async function pollLiveSnapshotOnce(
  discovery: ApiDiscoveryState,
  options: DiscoveryFetchOptions
): Promise<{
  ok: boolean;
  roundId: string;
  timer: number | null;
  dragonTotal: number | null;
  tigerTotal: number | null;
  tieTotal: number | null;
  balance: number | null;
  error?: string;
}> {
  const target = discovery.houseOnlyTotalsUrl || discovery.endpoints.totalsUrl || discovery.endpoints.roundUrl;
  if (!target) {
    return {
      ok: false,
      roundId: '-',
      timer: null,
      dragonTotal: null,
      tigerTotal: null,
      tieTotal: null,
      balance: null,
      error: 'No totals endpoint configured.',
    };
  }

  const fetched = await safeGetJson(target, options);
  if (!fetched.ok || !fetched.json || typeof fetched.json !== 'object') {
    return {
      ok: false,
      roundId: '-',
      timer: null,
      dragonTotal: null,
      tigerTotal: null,
      tieTotal: null,
      balance: null,
      error: fetched.error || `HTTP ${fetched.status}`,
    };
  }

  let payload = {...(fetched.json as Record<string, unknown>)};
  if (discovery.endpoints.roundUrl && discovery.endpoints.roundUrl !== target) {
    const r = await safeGetJson(discovery.endpoints.roundUrl, options);
    if (r.ok && r.json && typeof r.json === 'object') {
      payload = {...(r.json as Record<string, unknown>), ...payload};
    }
  }
  if (discovery.endpoints.balanceUrl && discovery.endpoints.balanceUrl !== target) {
    const b = await safeGetJson(discovery.endpoints.balanceUrl, options);
    if (b.ok && b.json && typeof b.json === 'object') {
      payload = {...payload, ...(b.json as Record<string, unknown>)};
    }
  }

  const m = discovery.fieldMapping;
  return {
    ok: true,
    roundId: toStringOrNull(getValueByPath(payload, m.roundId)) ?? 'unknown',
    timer: toFiniteNumber(getValueByPath(payload, m.timer)),
    dragonTotal: toFiniteNumber(getValueByPath(payload, m.dragonTotal)),
    tigerTotal: toFiniteNumber(getValueByPath(payload, m.tigerTotal)),
    tieTotal: toFiniteNumber(getValueByPath(payload, m.tieTotal)),
    balance: toFiniteNumber(getValueByPath(payload, m.balance)),
  };
}
