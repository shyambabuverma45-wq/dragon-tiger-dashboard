import type {CircuitState, CloudAIProviderId, ProviderHealthSnapshot} from './types.ts';

export interface ClassifiedProviderError {
  statusCode?: number;
  statusLabel?: string;
  retryable: boolean;
  isRateLimit: boolean;
  isUnavailable: boolean;
  isConfigError: boolean;
  isCancelled: boolean;
  cleanMessage: string;
  retryAfterMs?: number;
}

export function extractCleanProviderMessage(err: unknown): {
  message: string;
  statusCode?: number;
  statusLabel?: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  let trimmed = raw.trim();
  let codeNum: number | undefined;
  let statusLabel: string | undefined;

  // Already cleaned by the Claude adapter; must not be relabelled as a Gemini error below.
  const claudeError = trimmed.match(/^Claude API error \((\d{3})\)/);
  if (claudeError) return {message: trimmed, statusCode: Number(claudeError[1])};

  for (let depth = 0; depth < 3; depth++) {
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart < 0) break;
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as {
        error?: {code?: number; message?: string; status?: string};
      };
      if (!parsed?.error?.message) break;
      if (typeof parsed.error.code === 'number') codeNum = parsed.error.code;
      if (typeof parsed.error.status === 'string') statusLabel = parsed.error.status;
      trimmed = parsed.error.message.trim();
    } catch {
      break;
    }
  }

  if (codeNum === undefined) {
    const codeMatch = trimmed.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
    if (codeMatch) codeNum = Number(codeMatch[1]);
  }

  if (codeNum !== undefined || statusLabel) {
    const tag = [codeNum !== undefined ? String(codeNum) : '', statusLabel || '']
      .filter(Boolean)
      .join(' ');
    const cleaned = trimmed.replace(/^Gemini API error \([^)]+\):\s*/i, '').trim();
    return {
      message: `Gemini API error (${tag}): ${cleaned}`,
      statusCode: codeNum,
      statusLabel,
    };
  }

  return {message: trimmed, statusCode: codeNum, statusLabel};
}

export function classifyProviderError(err: unknown): ClassifiedProviderError {
  const {message, statusCode, statusLabel} = extractCleanProviderMessage(err);
  const lower = message.toLowerCase();

  const isCancelled =
    lower.includes('cancelled by user') ||
    lower.includes('request cancelled') ||
    (err instanceof Error && err.name === 'AbortError' && !lower.includes('timed out'));

  const isConfigError =
    lower.includes('is not configured') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid');

  const isRateLimit =
    statusCode === 429 ||
    /\b429\b/.test(message) ||
    /resource_exhausted|rate limit|too many requests|quota/i.test(message);

  const isUnavailable =
    statusCode === 503 ||
    /\b503\b/.test(message) ||
    /unavailable|high demand|overloaded|service unavailable/i.test(message);

  const isTemp5xx =
    statusCode === 500 ||
    statusCode === 502 ||
    statusCode === 504 ||
    /\b(500|502|504)\b/.test(message) ||
    /internal error|bad gateway|gateway timeout/i.test(message);

  const isNetworkTransient =
    /etimedout|econnreset|econnrefused|enotfound|timed out|socket hang up|fetch failed|network/i.test(
      message
    );

  const nonRetryableClient =
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 404 ||
    isConfigError ||
    isCancelled;

  const retryable =
    !nonRetryableClient &&
    (isUnavailable || isRateLimit || isTemp5xx || isNetworkTransient);

  let retryAfterMs: number | undefined;
  const retryAfterMatch = message.match(/retry[- ]after[:\s]+(\d+(?:\.\d+)?)\s*(ms|s)?/i);
  if (retryAfterMatch) {
    const val = Number(retryAfterMatch[1]);
    const unit = (retryAfterMatch[2] || 's').toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      retryAfterMs = Math.min(20_000, unit === 'ms' ? val : val * 1000);
    }
  }

  return {
    statusCode,
    statusLabel,
    retryable,
    isRateLimit,
    isUnavailable,
    isConfigError,
    isCancelled,
    cleanMessage: message,
    retryAfterMs,
  };
}

export function computeBackoffWithJitterMs(opts: {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  isRateLimit?: boolean;
  retryAfterMs?: number;
  randomFn?: () => number;
}): number {
  const attempt = Math.max(1, opts.attempt);
  const base = opts.isRateLimit
    ? Math.max(1000, opts.baseDelayMs ?? 600)
    : Math.max(10, opts.baseDelayMs ?? 600);
  const maxDelay = Math.max(base, opts.maxDelayMs ?? 8000);
  const rand = Math.min(1, Math.max(0, (opts.randomFn ?? Math.random)()));

  const exponential = Math.min(maxDelay, base * Math.pow(2, attempt - 1));
  // Equal jitter: half deterministic exponential + randomized [0, 0.75 * exponential]
  const half = exponential * 0.5;
  const jittered = Math.round(half + rand * (exponential * 0.75));
  const bounded = Math.min(maxDelay, Math.max(base * 0.5, jittered));

  if (typeof opts.retryAfterMs === 'number' && opts.retryAfterMs > 0) {
    return Math.min(maxDelay, Math.max(bounded, Math.round(opts.retryAfterMs)));
  }
  return bounded;
}

interface InternalCircuitRecord {
  provider: CloudAIProviderId;
  activeModel?: string;
  circuitState: CircuitState;
  consecutiveFailures: number;
  totalAttempts: number;
  totalSuccesses: number;
  totalRetries: number;
  totalFallbacks: number;
  rateLimitHits429: number;
  unavailableHits503: number;
  requestTimestamps: number[];
  lastErrorCode?: number;
  lastError?: string;
  openedAtMs?: number;
  halfOpenProbeInFlight: boolean;
}

export class ProviderCircuitBreakerMonitor {
  private failureThreshold: number;
  private cooldownMs: number;
  private nowFn: () => number;
  private records = new Map<CloudAIProviderId, InternalCircuitRecord>();

  constructor(opts?: {
    failureThreshold?: number;
    cooldownMs?: number;
    nowFn?: () => number;
  }) {
    this.failureThreshold = Math.max(1, opts?.failureThreshold ?? 3);
    this.cooldownMs = Math.max(100, opts?.cooldownMs ?? 20_000);
    this.nowFn = opts?.nowFn ?? (() => Date.now());
    this.reset();
  }

  reset(): void {
    this.records.clear();
    for (const provider of ['gemini', 'openai-compatible', 'claude'] as const) {
      this.records.set(provider, {
        provider,
        circuitState: 'closed',
        consecutiveFailures: 0,
        totalAttempts: 0,
        totalSuccesses: 0,
        totalRetries: 0,
        totalFallbacks: 0,
        rateLimitHits429: 0,
        unavailableHits503: 0,
        requestTimestamps: [],
        halfOpenProbeInFlight: false,
      });
    }
  }

  private getOrCreate(provider: CloudAIProviderId): InternalCircuitRecord {
    let rec = this.records.get(provider);
    if (!rec) {
      rec = {
        provider,
        circuitState: 'closed',
        consecutiveFailures: 0,
        totalAttempts: 0,
        totalSuccesses: 0,
        totalRetries: 0,
        totalFallbacks: 0,
        rateLimitHits429: 0,
        unavailableHits503: 0,
        requestTimestamps: [],
        halfOpenProbeInFlight: false,
      };
      this.records.set(provider, rec);
    }
    return rec;
  }

  private pruneWindow(rec: InternalCircuitRecord, now: number): void {
    const cutoff = now - 60_000;
    while (rec.requestTimestamps.length > 0 && rec.requestTimestamps[0] < cutoff) {
      rec.requestTimestamps.shift();
    }
  }

  canAttempt(provider: CloudAIProviderId): {
    allowed: boolean;
    circuitState: CircuitState;
    cooldownRemainingMs: number;
    reason?: string;
  } {
    const rec = this.getOrCreate(provider);
    const now = this.nowFn();

    if (rec.circuitState === 'open') {
      const openedAt = rec.openedAtMs ?? now;
      const elapsed = now - openedAt;
      if (elapsed >= this.cooldownMs) {
        rec.circuitState = 'half_open';
        return {allowed: true, circuitState: 'half_open', cooldownRemainingMs: 0};
      }
      const remaining = Math.max(0, this.cooldownMs - elapsed);
      return {
        allowed: false,
        circuitState: 'open',
        cooldownRemainingMs: remaining,
        reason: `${provider} circuit breaker is OPEN after ${rec.consecutiveFailures} consecutive upstream failures (probing again in ${Math.ceil(remaining / 1000)}s).`,
      };
    }

    if (rec.circuitState === 'half_open' && rec.halfOpenProbeInFlight) {
      return {
        allowed: false,
        circuitState: 'half_open',
        cooldownRemainingMs: 500,
        reason: `${provider} circuit breaker is HALF_OPEN with an active recovery probe in flight.`,
      };
    }

    return {allowed: true, circuitState: rec.circuitState, cooldownRemainingMs: 0};
  }

  recordAttempt(provider: CloudAIProviderId, model: string): void {
    const rec = this.getOrCreate(provider);
    const now = this.nowFn();
    if (rec.circuitState === 'half_open') {
      rec.halfOpenProbeInFlight = true;
    }
    rec.totalAttempts += 1;
    rec.activeModel = model;
    rec.requestTimestamps.push(now);
    this.pruneWindow(rec, now);
  }

  recordRetry(provider: CloudAIProviderId, classified?: ClassifiedProviderError): void {
    const rec = this.getOrCreate(provider);
    rec.totalRetries += 1;
    if (classified?.isRateLimit) rec.rateLimitHits429 += 1;
    if (classified?.isUnavailable) rec.unavailableHits503 += 1;
  }

  recordFallback(provider: CloudAIProviderId): void {
    const rec = this.getOrCreate(provider);
    rec.totalFallbacks += 1;
  }

  recordSuccess(provider: CloudAIProviderId, model: string): ProviderHealthSnapshot {
    const rec = this.getOrCreate(provider);
    rec.totalSuccesses += 1;
    rec.consecutiveFailures = 0;
    rec.circuitState = 'closed';
    rec.activeModel = model;
    rec.openedAtMs = undefined;
    rec.halfOpenProbeInFlight = false;
    rec.lastError = undefined;
    rec.lastErrorCode = undefined;
    return this.getSnapshot(provider);
  }

  recordFailure(
    provider: CloudAIProviderId,
    classified: ClassifiedProviderError,
    model?: string
  ): ProviderHealthSnapshot {
    const rec = this.getOrCreate(provider);
    const now = this.nowFn();
    if (model) rec.activeModel = model;
    rec.halfOpenProbeInFlight = false;

    if (classified.isCancelled || classified.isConfigError) {
      return this.getSnapshot(provider);
    }

    if (classified.isRateLimit) rec.rateLimitHits429 += 1;
    if (classified.isUnavailable) rec.unavailableHits503 += 1;
    rec.lastErrorCode = classified.statusCode;
    rec.lastError = classified.cleanMessage.slice(0, 300);

    // Only trip the circuit breaker on upstream transient / outage / server errors
    if (classified.retryable) {
      rec.consecutiveFailures += 1;
      if (rec.circuitState === 'half_open' || rec.consecutiveFailures >= this.failureThreshold) {
        rec.circuitState = 'open';
        rec.openedAtMs = now;
      }
    }

    return this.getSnapshot(provider);
  }

  getSnapshot(provider: CloudAIProviderId): ProviderHealthSnapshot {
    const rec = this.getOrCreate(provider);
    const now = this.nowFn();
    this.pruneWindow(rec, now);

    let state = rec.circuitState;
    let cooldownRemainingMs = 0;
    if (state === 'open' && rec.openedAtMs !== undefined) {
      const elapsed = now - rec.openedAtMs;
      if (elapsed >= this.cooldownMs) {
        state = 'half_open';
        cooldownRemainingMs = 0;
      } else {
        cooldownRemainingMs = Math.max(0, this.cooldownMs - elapsed);
      }
    }

    return {
      provider: rec.provider,
      activeModel: rec.activeModel,
      circuitState: state,
      consecutiveFailures: rec.consecutiveFailures,
      totalAttempts: rec.totalAttempts,
      totalSuccesses: rec.totalSuccesses,
      totalRetries: rec.totalRetries,
      totalFallbacks: rec.totalFallbacks,
      rateLimitHits429: rec.rateLimitHits429,
      unavailableHits503: rec.unavailableHits503,
      recentRequestsPerMinute: rec.requestTimestamps.length,
      lastErrorCode: rec.lastErrorCode,
      lastError: rec.lastError,
      openedAt: rec.openedAtMs ? new Date(rec.openedAtMs).toISOString() : undefined,
      nextProbeAt:
        state === 'open' && rec.openedAtMs
          ? new Date(rec.openedAtMs + this.cooldownMs).toISOString()
          : undefined,
      cooldownRemainingMs,
    };
  }

  getAllSnapshots(): ProviderHealthSnapshot[] {
    return (['gemini', 'openai-compatible', 'claude'] as const).map((p) => this.getSnapshot(p));
  }
}

export const providerCircuitMonitor = new ProviderCircuitBreakerMonitor();
