import WebSocket from 'ws';
import type {Server as SocketIOServer} from 'socket.io';
import {
  DEFAULT_GLOBAL_FIELD_MAPPING,
  DEFAULT_GLOBAL_SOURCE_ORIGIN,
  DEFAULT_GLOBAL_STALE_MS,
  GlobalTotalReaderEngine,
  type GlobalArchivedRound,
  type GlobalFieldMapping,
  type GlobalFeedTransport,
  type GlobalLiveAnalytics,
  type GlobalLiveRoundInput,
} from '../engine/globalTotalReader.ts';
import {validateExternalUrl} from '../setup/crypto.ts';
import type {SetupDatabase} from '../setup/database.ts';
import {getValueByPath} from '../setup/discovery.ts';
import {redactSecrets} from './securityPolicy.ts';

export interface GlobalFeedPublicConfig {
  sourceOrigin: string;
  wsUrl: string;
  apiUrl: string;
  hasApiKey: boolean;
  staleAfterMs: number;
  pollIntervalMs: number;
  fieldMapping: GlobalFieldMapping;
  updatedBy: string;
  updatedAt: string;
}

export interface GlobalSourceInspection {
  targetUrl: string;
  checkedAt: string;
  reachable: boolean;
  httpStatus: number | null;
  serverHeader: string;
  contentType: string;
  cloudflareDetected: boolean;
  globalFeedDetected: boolean;
  wsUrlHint: string | null;
  verdict: string;
}

export interface GlobalFeedServiceOptions {
  db: SetupDatabase;
  allowLoopback?: boolean;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  fetchTimeoutMs?: number;
}

function mapRawObjectToInput(
  raw: Record<string, unknown>,
  mapping: GlobalFieldMapping,
  sourceOrigin: string,
  transport: GlobalFeedTransport
): GlobalLiveRoundInput {
  const pick = (mappedPath: string, fallbackKeys: string[]): unknown => {
    if (mappedPath) {
      const v = getValueByPath(raw, mappedPath);
      if (v !== undefined) return v;
    }
    for (const k of fallbackKeys) {
      const v = getValueByPath(raw, k);
      if (v !== undefined) return v;
    }
    return undefined;
  };

  const scopeRaw = pick(mapping.scope, ['scope', 'dataScope', 'meta.scope']);
  return {
    sourceOrigin,
    transport,
    scope: typeof scopeRaw === 'string' ? scopeRaw : undefined,
    roundId: pick(mapping.roundId, ['roundId', 'round_id', 'mid', 'data.roundId']) as string | number | null,
    dragonTotal: pick(mapping.dragonTotal, ['dragonTotal', 'dragon_total', 'totals.dragon', 'data.dragonTotal']),
    tigerTotal: pick(mapping.tigerTotal, ['tigerTotal', 'tiger_total', 'totals.tiger', 'data.tigerTotal']),
    tieTotal: pick(mapping.tieTotal, ['tieTotal', 'tie_total', 'totals.tie', 'data.tieTotal']),
    dragonBets: pick(mapping.dragonBets, ['dragonBets', 'dragon_bets', 'betCounts.dragon', 'counts.dragon']),
    tigerBets: pick(mapping.tigerBets, ['tigerBets', 'tiger_bets', 'betCounts.tiger', 'counts.tiger']),
    tieBets: pick(mapping.tieBets, ['tieBets', 'tie_bets', 'betCounts.tie', 'counts.tie']),
    activePlayers: pick(mapping.activePlayers, ['activePlayers', 'active_players', 'playersCount', 'totalPlayers']),
    roundStartTime: pick(mapping.roundStartTime, ['roundStartTime', 'round_start_time', 'startedAt']) as string | number | null,
    countdown: pick(mapping.countdown, ['countdown', 'timer', 'secondsLeft', 'timeRemaining']),
    serverTimestamp: pick(mapping.serverTimestamp, ['serverTimestamp', 'server_timestamp', 'serverTime', 'ts']) as string | number | null,
    eventId: pick(mapping.eventId, ['eventId', 'event_id', 'seq', 'id']) as string | null,
  };
}

/**
 * Backend orchestrator for the GOD MODE UP365 Global Live Total Reader.
 * - Prefers authorized WebSocket feed with exponential backoff auto-reconnect.
 * - Falls back to authorized HTTP GET Official API when WS is absent or disconnected.
 * - Never bypasses Cloudflare/CAPTCHA/OTP/MFA/access controls.
 * - Archives completed rounds into SQLite/SetupDatabase & emits real-time updates on Socket.IO.
 */
export class GlobalFeedService {
  private readonly db: SetupDatabase;
  private readonly allowLoopback: boolean;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly reader: GlobalTotalReaderEngine;

  private io: SocketIOServer | null = null;
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private freshnessTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopped = true;
  private lastInspection: GlobalSourceInspection | null = null;

  constructor(opts: GlobalFeedServiceOptions) {
    this.db = opts.db;
    this.allowLoopback = Boolean(opts.allowLoopback);
    this.baseReconnectDelayMs = Math.max(50, opts.baseReconnectDelayMs ?? 1000);
    this.maxReconnectDelayMs = Math.max(this.baseReconnectDelayMs, opts.maxReconnectDelayMs ?? 30_000);
    this.fetchTimeoutMs = Math.max(1000, opts.fetchTimeoutMs ?? 5000);

    const cfg = this.getEffectiveConfig();
    this.reader = new GlobalTotalReaderEngine({
      sourceOrigin: cfg.sourceOrigin,
      staleAfterMs: cfg.staleAfterMs,
      onRoundArchived: (round) => {
        this.db.archiveGlobalRound(round);
        this.db.logAudit(
          'system',
          'global_round_archived',
          'global_reader',
          `Round ${round.roundId} archived (D=${round.dragonTotal}, T=${round.tigerTotal}, Tie=${round.tieTotal}, high=${round.highestSide ?? 'none'})`
        );
      },
    });
  }

  attachSocketServer(io: SocketIOServer): void {
    this.io = io;
  }

  private getEffectiveConfig(): GlobalFeedPublicConfig & {apiKey: string} {
    const saved = this.db.getGlobalFeedConfig();
    const envWs = process.env.UP365_GLOBAL_WS_URL?.trim() || '';
    const envApi = process.env.UP365_GLOBAL_API_URL?.trim() || '';
    const envKey = process.env.UP365_GLOBAL_API_KEY?.trim() || '';
    const envOrigin = process.env.UP365_SOURCE_ORIGIN?.trim() || '';
    const savedKey = this.db.getGlobalFeedApiKeySecret();
    return {
      ...saved,
      sourceOrigin: saved.sourceOrigin || envOrigin || DEFAULT_GLOBAL_SOURCE_ORIGIN,
      wsUrl: saved.wsUrl || envWs,
      apiUrl: saved.apiUrl || envApi,
      hasApiKey: saved.hasApiKey || Boolean(envKey),
      apiKey: savedKey || envKey,
    };
  }

  getPublicConfig(): GlobalFeedPublicConfig {
    const {apiKey: _secret, ...pub} = this.getEffectiveConfig();
    return pub;
  }

  getLastInspection(): GlobalSourceInspection | null {
    return this.lastInspection;
  }

  getState(nowMs = Date.now()): GlobalLiveAnalytics {
    return this.reader.getState(nowMs);
  }

  getHistory(limit = 50): GlobalArchivedRound[] {
    return this.db.listGlobalRoundHistory(limit);
  }

  private emitState(): void {
    const payload = this.getFullPayload();
    this.io?.emit('global:live_state', payload);
  }

  getFullPayload() {
    return {
      ok: true,
      state: this.getState(),
      config: this.getPublicConfig(),
      lastInspection: this.lastInspection,
      history: this.getHistory(25),
      serverTime: new Date().toISOString(),
    };
  }

  /**
   * Honest, read-only single GET probe against the authorized origin.
   * NEVER attempts to bypass Cloudflare, WAF, CAPTCHA, OTP, or MFA.
   */
  async inspectSource(targetUrl?: string, actor = 'system'): Promise<GlobalSourceInspection> {
    const cfg = this.getEffectiveConfig();
    const rawTarget = (targetUrl || cfg.sourceOrigin || DEFAULT_GLOBAL_SOURCE_ORIGIN).trim();
    const valid = validateExternalUrl(rawTarget, {allowLoopback: this.allowLoopback});
    const checkedAt = new Date().toISOString();

    if (!valid.ok) {
      const inspection: GlobalSourceInspection = {
        targetUrl: rawTarget,
        checkedAt,
        reachable: false,
        httpStatus: null,
        serverHeader: '',
        contentType: '',
        cloudflareDetected: false,
        globalFeedDetected: false,
        wsUrlHint: null,
        verdict: `Invalid target URL: ${valid.error}`,
      };
      this.lastInspection = inspection;
      this.db.logAudit(actor, 'global_source_inspected', 'global_reader', inspection.verdict);
      return inspection;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
      };
      if (cfg.apiKey) {
        headers.Authorization = `Bearer ${cfg.apiKey}`;
      }
      const res = await fetch(valid.url.toString(), {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });
      const serverHeader = res.headers.get('server') || '';
      const contentType = res.headers.get('content-type') || '';
      const body = (await res.text().catch(() => '')).slice(0, 50_000);
      const isCloudflare =
        /cloudflare/i.test(serverHeader) && (res.status === 403 || res.status === 503 || /challenge|cf-ray/i.test(body));
      const isJson = contentType.includes('application/json');
      let globalFeedDetected = false;
      let wsUrlHint: string | null = null;

      if (isJson) {
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          const mapped = mapRawObjectToInput(parsed, cfg.fieldMapping, valid.url.origin, 'api');
          if (mapped.dragonTotal !== undefined && mapped.tigerTotal !== undefined) {
            globalFeedDetected = true;
          }
        } catch {
          globalFeedDetected = false;
        }
      } else {
        const wsMatch = body.match(/wss:\/\/[^\s"'`<>]+/i);
        if (wsMatch) wsUrlHint = wsMatch[0];
      }

      let verdict = '';
      if (isCloudflare || res.status === 403) {
        verdict =
          `UP365 Global Aggregate Data server-side se available nahi hai (HTTP ${res.status}${isCloudflare ? ' · Cloudflare/WAF protected' : ''}). ` +
          `Access controls bypass nahi kiye jaate. Official authorized WebSocket/API URL aur key configure karein.`;
        this.reader.setConnectionState('unavailable', verdict, 'none', 'CLOUDFLARE_BLOCK');
      } else if (globalFeedDetected) {
        verdict = `Authorized JSON aggregate feed detected (HTTP ${res.status}).`;
      } else if (res.ok) {
        verdict =
          `Site reachable (HTTP ${res.status}, ${contentType || 'unknown'}), lekin direct global aggregate betting total feed JSON endpoint nahi mila.`;
        this.reader.setConnectionState('unavailable', verdict, 'none', 'UNAVAILABLE');
      } else {
        verdict = `Target returned HTTP ${res.status}. Global aggregate feed unverified.`;
      }

      const inspection: GlobalSourceInspection = {
        targetUrl: valid.url.toString(),
        checkedAt,
        reachable: true,
        httpStatus: res.status,
        serverHeader,
        contentType,
        cloudflareDetected: isCloudflare,
        globalFeedDetected,
        wsUrlHint,
        verdict,
      };
      this.lastInspection = inspection;
      this.db.logAudit(
        actor,
        'global_source_inspected',
        'global_reader',
        `Inspected ${valid.url.origin}: HTTP ${res.status}, cloudflare=${isCloudflare}, globalFeed=${globalFeedDetected}`
      );
      this.emitState();
      return inspection;
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
      const inspection: GlobalSourceInspection = {
        targetUrl: valid.url.toString(),
        checkedAt,
        reachable: false,
        httpStatus: null,
        serverHeader: '',
        contentType: '',
        cloudflareDetected: false,
        globalFeedDetected: false,
        wsUrlHint: null,
        verdict: `Connection error: ${safeErr}`,
      };
      this.lastInspection = inspection;
      this.reader.setConnectionState('error', inspection.verdict, 'none', 'CONNECTION_ERROR');
      this.db.logAudit(actor, 'global_source_inspected', 'global_reader', inspection.verdict);
      this.emitState();
      return inspection;
    } finally {
      clearTimeout(timer);
    }
  }

  saveConfigAndReconnect(
    raw: {
      sourceOrigin?: string;
      wsUrl?: string;
      apiUrl?: string;
      apiKey?: string | null;
      clearApiKey?: boolean;
      staleAfterMs?: number;
      pollIntervalMs?: number;
      fieldMapping?: Partial<GlobalFieldMapping>;
    },
    actor: string
  ): {ok: true; config: GlobalFeedPublicConfig} | {ok: false; error: string} {
    const sourceOriginRaw = (raw.sourceOrigin ?? DEFAULT_GLOBAL_SOURCE_ORIGIN).trim();
    const originCheck = validateExternalUrl(sourceOriginRaw, {allowLoopback: this.allowLoopback});
    if (!originCheck.ok) {
      return {ok: false, error: `Invalid sourceOrigin: ${originCheck.error}`};
    }

    const wsUrl = (raw.wsUrl ?? '').trim();
    if (wsUrl) {
      const wsCheck = validateExternalUrl(wsUrl, {allowWs: true, allowLoopback: this.allowLoopback});
      if (!wsCheck.ok) {
        return {ok: false, error: `Invalid WebSocket URL: ${wsCheck.error}`};
      }
      if (wsCheck.url.protocol !== 'wss:' && !(this.allowLoopback && wsCheck.url.protocol === 'ws:')) {
        return {ok: false, error: 'WebSocket URL must use wss:// (ws:// is only allowed in local tests).'};
      }
    }

    const apiUrl = (raw.apiUrl ?? '').trim();
    if (apiUrl) {
      const apiCheck = validateExternalUrl(apiUrl, {allowLoopback: this.allowLoopback});
      if (!apiCheck.ok) {
        return {ok: false, error: `Invalid Official API URL: ${apiCheck.error}`};
      }
    }

    const staleAfterMs = Math.max(1000, Math.min(60_000, Number(raw.staleAfterMs ?? DEFAULT_GLOBAL_STALE_MS)));
    const pollIntervalMs = Math.max(500, Math.min(30_000, Number(raw.pollIntervalMs ?? 1500)));

    this.db.saveGlobalFeedConfig(
      {
        sourceOrigin: originCheck.url.origin,
        wsUrl,
        apiUrl,
        apiKey: raw.apiKey,
        clearApiKey: raw.clearApiKey,
        staleAfterMs,
        pollIntervalMs,
        fieldMapping: {
          ...DEFAULT_GLOBAL_FIELD_MAPPING,
          ...(raw.fieldMapping ?? {}),
        },
      },
      actor
    );

    this.reader.configure({
      sourceOrigin: originCheck.url.origin,
      staleAfterMs,
    });

    this.start();
    return {ok: true, config: this.getPublicConfig()};
  }

  /**
   * Starts synchronization: WebSocket preferred, Official API fallback.
   */
  start(): void {
    this.stopTimersAndSocket();
    this.stopped = false;
    this.reconnectAttempt = 0;

    const cfg = this.getEffectiveConfig();
    if (!cfg.wsUrl && !cfg.apiUrl) {
      this.reader.setConnectionState(
        'unavailable',
        'Koi authorized UP365 WebSocket ya Official API feed configure nahi hai. Fake/sample data disabled hai.',
        'none'
      );
      this.emitState();
      return;
    }

    this.freshnessTimer = setInterval(() => {
      const st = this.reader.getState();
      if (st.hasGlobalTotals && st.stale) {
        this.emitState();
      }
    }, Math.max(1000, Math.floor(cfg.staleAfterMs / 2)));
    this.freshnessTimer.unref?.();

    if (cfg.wsUrl) {
      this.connectWebSocket(cfg);
    } else if (cfg.apiUrl) {
      this.startApiPolling(cfg);
    }
  }

  disconnect(actor = 'system'): void {
    this.stopped = true;
    this.stopTimersAndSocket();
    this.reader.setConnectionState(
      'disconnected',
      'Global Total Reader operator dwara disconnect kiya gaya.',
      'none',
      'DISCONNECTED'
    );
    this.db.logAudit(actor, 'global_feed_disconnected', 'global_reader', 'Global feed stopped by user.');
    this.emitState();
  }

  private stopTimersAndSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.freshnessTimer) {
      clearInterval(this.freshnessTimer);
      this.freshnessTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  private connectWebSocket(cfg: GlobalFeedPublicConfig & {apiKey: string}): void {
    if (this.stopped) return;
    const valid = validateExternalUrl(cfg.wsUrl, {allowWs: true, allowLoopback: this.allowLoopback});
    if (!valid.ok) {
      this.reader.setConnectionState('error', `Invalid WS URL: ${valid.error}`, 'websocket', 'CONNECTION_ERROR');
      this.emitState();
      return;
    }

    this.reader.setConnectionState(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      this.reconnectAttempt > 0
        ? `WebSocket reconnect attempt #${this.reconnectAttempt}...`
        : 'Authorized WebSocket se connect ho raha hai...',
      'websocket'
    );
    this.emitState();

    const headers: Record<string, string> = {};
    if (cfg.apiKey) {
      headers.Authorization = `Bearer ${cfg.apiKey}`;
    }

    const ws = new WebSocket(valid.url.toString(), {
      headers,
      handshakeTimeout: this.fetchTimeoutMs,
    });
    this.ws = ws;

    ws.on('open', () => {
      if (this.stopped || this.ws !== ws) return;
      this.reconnectAttempt = 0;
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      this.reader.setConnectionState(
        'connected',
        'Authorized WebSocket connected — live global aggregate events ka wait.',
        'websocket'
      );
      this.db.logAudit('system', 'global_ws_connected', 'global_reader', `WS connected: ${valid.url.origin}`);
      this.emitState();
    });

    ws.on('message', (data) => {
      if (this.stopped || this.ws !== ws) return;
      try {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return;
        const input = mapRawObjectToInput(parsed, cfg.fieldMapping, cfg.sourceOrigin, 'websocket');
        const outcome = this.reader.ingestEvent(input);
        if (outcome.accepted || outcome.reason === 'duplicate' || outcome.reason === 'out_of_order' || outcome.reason === 'scope_rejected') {
          this.emitState();
        }
      } catch {
        // Ignore malformed non-JSON heartbeat frames
      }
    });

    ws.on('error', (err) => {
      if (this.stopped || this.ws !== ws) return;
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.reader.setConnectionState(
        'reconnecting',
        `WebSocket error: ${safeMsg}`,
        'websocket',
        'CONNECTION_ERROR'
      );
      this.emitState();
    });

    ws.on('close', () => {
      if (this.stopped || this.ws !== ws) return;
      this.ws = null;
      if (cfg.apiUrl && !this.pollTimer) {
        this.startApiPolling(cfg);
      }
      this.scheduleReconnect(cfg);
    });
  }

  private scheduleReconnect(cfg: GlobalFeedPublicConfig & {apiKey: string}): void {
    if (this.stopped || !cfg.wsUrl) return;
    this.reconnectAttempt += 1;
    this.reader.incrementReconnectAttempts();
    const delay = Math.min(
      this.maxReconnectDelayMs,
      this.baseReconnectDelayMs * Math.pow(2, Math.min(6, this.reconnectAttempt - 1))
    );
    this.reader.setConnectionState(
      'reconnecting',
      `WebSocket disconnected — ${Math.round(delay / 1000)}s me automatic reconnect (#${this.reconnectAttempt}).`,
      cfg.apiUrl ? 'api' : 'websocket',
      'RECONNECTING'
    );
    this.emitState();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket(cfg);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startApiPolling(cfg: GlobalFeedPublicConfig & {apiKey: string}): void {
    if (this.stopped || !cfg.apiUrl) return;
    if (this.pollTimer) clearInterval(this.pollTimer);

    const pollOnce = async () => {
      if (this.stopped) return;
      const valid = validateExternalUrl(cfg.apiUrl, {allowLoopback: this.allowLoopback});
      if (!valid.ok) {
        this.reader.setConnectionState('error', `Invalid API URL: ${valid.error}`, 'api', 'CONNECTION_ERROR');
        this.emitState();
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
      try {
        const headers: Record<string, string> = {
          Accept: 'application/json',
        };
        if (cfg.apiKey) {
          headers.Authorization = `Bearer ${cfg.apiKey}`;
        }
        const res = await fetch(valid.url.toString(), {
          method: 'GET',
          headers,
          signal: controller.signal,
          redirect: 'manual',
        });
        const serverHeader = res.headers.get('server') || '';
        if (res.status === 403 || res.status === 401) {
          const isCf = /cloudflare/i.test(serverHeader);
          const msg = isCf
            ? `Official API blocked by Cloudflare/WAF (HTTP ${res.status}). Polling roka gaya hai (no bypass).`
            : `Official API unauthorized (HTTP ${res.status}). API key/permissions check karein. Polling roka gaya hai.`;
          if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          this.reader.setConnectionState('unavailable', msg, 'api', isCf ? 'CLOUDFLARE_BLOCK' : 'UNAVAILABLE');
          this.db.logAudit('system', 'global_api_blocked', 'global_reader', msg);
          this.emitState();
          return;
        }
        if (!res.ok) {
          this.reader.setConnectionState(
            'error',
            `Official API returned HTTP ${res.status}.`,
            'api',
            'CONNECTION_ERROR'
          );
          this.emitState();
          return;
        }
        const json = (await res.json()) as Record<string, unknown>;
        if (!json || typeof json !== 'object') return;
        const input = mapRawObjectToInput(json, cfg.fieldMapping, cfg.sourceOrigin, 'api');
        this.reader.ingestEvent(input);
        this.emitState();
      } catch (err) {
        const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
        this.reader.setConnectionState('error', `Official API poll error: ${safeErr}`, 'api', 'CONNECTION_ERROR');
        this.emitState();
      } finally {
        clearTimeout(timer);
      }
    };

    void pollOnce();
    this.pollTimer = setInterval(() => void pollOnce(), cfg.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  /**
   * Accepts verified global_aggregate pushes coming from the existing /api/exposure/push relay.
   * Non-global pushes are NOT accepted as global totals.
   */
  ingestRelayPayload(raw: unknown, pushedBy: string): {accepted: boolean; reason: string; state: GlobalLiveAnalytics} {
    if (!raw || typeof raw !== 'object') {
      return {accepted: false, reason: 'invalid_payload', state: this.getState()};
    }
    const obj = raw as Record<string, unknown>;
    const cfg = this.getEffectiveConfig();
    const input = mapRawObjectToInput(obj, cfg.fieldMapping, cfg.sourceOrigin, 'exposure_relay');
    const outcome = this.reader.ingestEvent(input);
    if (outcome.accepted) {
      this.db.logAudit(
        pushedBy,
        'global_relay_ingested',
        'global_reader',
        `Round ${outcome.state.roundId}: D=${outcome.state.dragonTotal}, T=${outcome.state.tigerTotal}, Tie=${outcome.state.tieTotal}`
      );
    }
    this.emitState();
    return {accepted: outcome.accepted, reason: outcome.reason, state: outcome.state};
  }

  dispose(): void {
    this.stopped = true;
    this.stopTimersAndSocket();
  }
}
