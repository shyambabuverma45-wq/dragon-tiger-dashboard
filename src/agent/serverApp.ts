import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, {type Express, type NextFunction, type Request, type Response} from 'express';
import {Server as SocketIOServer} from 'socket.io';
import {
  getEncryptionKeyStatus,
  initializeAutoEncryptionKey,
  markEncryptionDbUnavailable,
  tryDecodeExact32ByteKey,
} from '../setup/crypto.ts';
import {SetupDatabase} from '../setup/database.ts';
import {createRateLimiter} from '../setup/rateLimit.ts';
import {createSetupRouter, type SetupRouterContext} from '../setup/router.ts';
import {SetupBotController} from '../setup/runner.ts';
import {applyDriverMigrations, MysqlSqlDriver} from '../setup/sqlDriver.ts';
import {
  createSessionToken,
  LocalAgentBridgeChannel,
  verifySessionToken,
} from './bridgeChannel.ts';
import {buildInstallScript} from './installScript.ts';
import {ExposureRelayStore} from './exposureRelay.ts';
import {GlobalFeedService} from './globalFeedService.ts';
import {AgentOrchestrator} from './orchestrator.ts';
import {ProjectMemoryStore} from './projectMemory.ts';
import {providerCircuitMonitor} from './providerResilience.ts';
import {getProviderStatuses, ResilientProviderRouter} from './providers.ts';
import {redactSecrets, resolveSafeWorkspacePath} from './securityPolicy.ts';
import {AutonomousTaskManager} from './taskManager.ts';
import {AGENT_TOOLS, ToolExecutionEngine} from './toolEngine.ts';
import {registerOpenClawRoutes} from './openClawBridge.ts';
import type {AgentBootstrapPayload, AgentSSEEvent} from './types.ts';
import {buildProjectZipBuffer} from './zipExporter.ts';
import {GoogleGenAI} from '@google/genai';

export interface AgentServerContext {
  app: Express;
  memory: ProjectMemoryStore;
  bridge: LocalAgentBridgeChannel;
  tools: ToolExecutionEngine;
  tasks: AutonomousTaskManager;
  orchestrator: AgentOrchestrator;
  setup: SetupRouterContext;
  exposureRelay: ExposureRelayStore;
  globalFeed: GlobalFeedService;
}

const FULLY_FUNCTIONAL_RULES = [
  'Fully functional multi-currency and live trading funds enabled — supports deposits, balance top-ups, withdrawals, and currency switching.',
  'External site tracking and automated hedging controls are fully active.',
  'Passwords, cookies, and API keys never leave the local machine or get sent to Cloud AI.',
  'Every code/file edit creates an automatic pre-edit backup for instant 1-click Rollback.',
  'Production deploy, destructive DB reset, user/permission changes, and sensitive configs require explicit Human Approval.',
];

function sendSse(res: Response, event: AgentSSEEvent): void {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function normalizeHostHeader(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/:(80|443)$/, '');
}

function isLoopbackHost(host: string): boolean {
  return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)(:\d+)?$/i.test(
    host.trim()
  );
}

function parseForwardedHost(forwardedHeader: string | undefined): string {
  if (!forwardedHeader) return '';
  const match = forwardedHeader.match(/host=([^;,\s]+)/i);
  return match ? match[1].replace(/^"|"$/g, '').trim() : '';
}

function getAllowedAgentOrigins(): Set<string> {
  const raw = process.env.ALLOWED_AGENT_ORIGINS || '';
  const set = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      set.add(new URL(trimmed).origin);
    } catch {
      // Ignore malformed origin entry
    }
  }
  return set;
}

export function validateSessionOrigin(req: Request): {ok: true} | {ok: false; reason: string} {
  const originHeader = req.get('origin')?.trim();
  const secFetchSite = req.get('sec-fetch-site')?.trim().toLowerCase();
  const allowedOrigins = getAllowedAgentOrigins();

  if (!originHeader) {
    if (secFetchSite === 'cross-site') {
      return {ok: false, reason: 'Cross-site session request denied.'};
    }
    return {ok: true};
  }

  if (originHeader === 'null') {
    return {
      ok: false,
      reason: 'Sandboxed "null" origin is not allowed for agent session requests.',
    };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return {ok: false, reason: 'Invalid Origin header.'};
  }

  if (allowedOrigins.has(parsedOrigin.origin)) {
    return {ok: true};
  }

  if (secFetchSite === 'cross-site') {
    return {
      ok: false,
      reason: `Cross-origin session request denied (Sec-Fetch-Site=cross-site, origin=${parsedOrigin.origin}).`,
    };
  }

  const hostHeader = req.get('host')?.trim() || '';
  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim() || '';
  const rfcForwardedHost = parseForwardedHost(req.get('forwarded'));

  const candidateHosts = [hostHeader, forwardedHost, rfcForwardedHost]
    .filter(Boolean)
    .map(normalizeHostHeader);
  const originHost = normalizeHostHeader(parsedOrigin.host);

  if (candidateHosts.includes(originHost)) {
    return {ok: true};
  }

  // Handle reverse-proxy environments (Cloud Run / nginx / Vite) where upstream
  // connects over loopback Host (127.0.0.1 / localhost) without forwarding X-Forwarded-Host.
  if (hostHeader && isLoopbackHost(hostHeader)) {
    if (secFetchSite === 'same-origin') {
      return {ok: true};
    }
    const requestedWith = req.get('x-requested-with')?.trim();
    if (requestedWith === 'dt-agent-spa') {
      return {ok: true};
    }
  }

  return {
    ok: false,
    reason: `Cross-origin session request denied (origin "${parsedOrigin.host}" does not match host "${forwardedHost || hostHeader || 'unknown'}").`,
  };
}

function getRequestHostOrigin(req: Request): string {
  const originHeader = req.get('origin');
  if (originHeader && originHeader !== 'null') return originHeader;
  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || req.get('host') || 'localhost:3000';
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http';
  return `${proto}://${host}`;
}

export function createAgentExpressApp(opts?: {
  workspaceRoot?: string;
  dataSubDir?: string;
  persistentDiskDir?: string;
  router?: ResilientProviderRouter;
  setupDbPath?: string;
  setupAllowLoopback?: boolean;
  aiAnalyzeRunner?: (prompt: string) => Promise<string>;
  aiRateLimitMax?: number;
}): AgentServerContext {
  const workspaceRoot = path.resolve(opts?.workspaceRoot || process.cwd());
  const dataSubDir = opts?.dataSubDir || '.agent-data';
  const persistentDiskDir = opts?.persistentDiskDir ?? path.join(workspaceRoot, dataSubDir);
  const memory = new ProjectMemoryStore(workspaceRoot, dataSubDir);
  const bridge = new LocalAgentBridgeChannel();
  const tools = new ToolExecutionEngine(workspaceRoot, memory, bridge);
  const tasks = new AutonomousTaskManager(memory, tools);
  const orchestrator = new AgentOrchestrator(memory, tools, tasks, {
    router: opts?.router,
  });

  let setupDb: SetupDatabase;
  try {
    setupDb = new SetupDatabase({
      workspaceRoot,
      dbPath: opts?.setupDbPath,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (rawMsg.includes('SETUP_ENCRYPTION_KEY is invalid in production')) {
      throw err;
    }
    markEncryptionDbUnavailable(redactSecrets(rawMsg));
    setupDb = new SetupDatabase({
      workspaceRoot,
      dbPath: ':memory:',
      skipAutoKeyInit: true,
    });
  }

  const emergencyResetUser = process.env.EMERGENCY_2FA_RESET_USER?.trim() || '';
  const emergencyResetId = process.env.EMERGENCY_2FA_RESET_ID?.trim() || '';
  if (emergencyResetUser && emergencyResetId) {
    const resetResult = setupDb.emergencyResetTotpByUsername(
      emergencyResetUser,
      emergencyResetId
    );
    if (resetResult.status === 'reset') {
      console.warn(
        `[SECURITY] 2FA reset for user ${resetResult.username} via EMERGENCY_2FA_RESET_USER. Remove this env var now.`
      );
    } else if (resetResult.status === 'already_used') {
      console.warn(
        '[SECURITY] EMERGENCY_2FA_RESET_ID already used — remove both env vars.'
      );
    }
  }

  const setupController = new SetupBotController(setupDb, {
    workspaceRoot,
    persistentDiskDir,
    allowLoopbackForTest: opts?.setupAllowLoopback,
  });
  if (process.env.RENDER_DISK_MOUNTED === 'true') {
    setupController.verifyPersistentDiskAtStartup();
  }
  const setup = createSetupRouter({
    db: setupDb,
    controller: setupController,
    workspaceRoot,
    validateOrigin: validateSessionOrigin,
  });
  const exposureRelay = new ExposureRelayStore({
    dataDir: path.join(workspaceRoot, opts?.dataSubDir || '.agent-data'),
  });
  const globalFeed = new GlobalFeedService({
    db: setupDb,
    allowLoopback: opts?.setupAllowLoopback,
  });
  setupController.setExternalExposureProvider(() => exposureRelay.getLivePayload());

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({limit: '2mb'}));

  app.use((req, res, next) => {
    const reqOrigin = req.get('origin')?.trim();
    if (reqOrigin && getAllowedAgentOrigins().has(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, X-Requested-With');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  const sendHealthz = (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      uptime: Math.round(process.uptime()),
      time: new Date().toISOString(),
    });
  };
  app.get('/healthz', sendHealthz);
  app.get('/api/healthz', sendHealthz);

  app.use('/api/setup', setup.router);

  const isAllowedExposureCorsOrigin = (rawOrigin: string | undefined): string => {
    if (!rawOrigin || rawOrigin.includes('*') || rawOrigin === 'null') return '';
    try {
      const parsed = new URL(rawOrigin.trim());
      if (parsed.protocol === 'https:') return parsed.origin;
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      ) {
        return parsed.origin;
      }
      return '';
    } catch {
      return '';
    }
  };

  const getSetupSession = (req: Request) => {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(/(?:^|;\s*)hbb_setup_sid=([^;]+)/);
    if (!match) return null;
    let sid = match[1];
    try {
      sid = decodeURIComponent(sid);
    } catch {
      // ignore malformed URI sequence
    }
    return setupDb.getSession(sid);
  };

  const getAuthenticatedSetupOperator = (req: Request) => {
    const sess = getSetupSession(req);
    if (!sess) return null;
    if (sess.user.role !== 'master_admin' && sess.user.role !== 'operator') return null;
    return sess;
  };

  // Agent Bearer token must belong to the CURRENT Master Admin login session:
  // logout, expiry, disabling the user or a role change all invalidate it at once.
  const requireAgentAuth = (req: Request, res: Response, next: NextFunction) => {
    const match = (req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
    const sess = getSetupSession(req);
    if (!match || !sess || sess.user.role !== 'master_admin' || !verifySessionToken(match[1], sess.sessionId)) {
      res.status(401).json({
        error: 'Unauthorized: agent token invalid/expired or your Setup Center login ended. Sign in again as Master Admin.',
        code: 'AUTH_INVALID',
      });
      return;
    }
    next();
  };

  // OpenClaw: webhook stays HMAC-signed (no login); test-sync needs the Master Admin agent login.
  app.post('/api/agent/openclaw/test-sync', requireAgentAuth);
  registerOpenClawRoutes(app, () => memory.getSnapshot(), orchestrator);

  app.options('/api/exposure/live', (req, res) => {
    const allowedOrigin = isAllowedExposureCorsOrigin(req.get('origin'));
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(204).end();
  });

  app.get('/api/exposure/live', (req, res) => {
    const allowedOrigin = isAllowedExposureCorsOrigin(req.get('origin'));
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(exposureRelay.getLivePayload());
  });

  app.get('/api/exposure/status', (req, res) => {
    const check = validateSessionOrigin(req);
    if (!check.ok) {
      res.status(403).json({error: check.reason, code: 'FORBIDDEN_ORIGIN'});
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const sess = getAuthenticatedSetupOperator(req);
    const live = exposureRelay.getLivePayload();
    res.json({
      ok: true,
      livePath: '/api/exposure/live',
      pushPath: '/api/exposure/push',
      hasTotals: live.hasTotals,
      dragonTotal: live.dragonTotal,
      tigerTotal: live.tigerTotal,
      tieTotal: live.tieTotal,
      roundId: live.roundId,
      ageMs: live.ageMs,
      authenticated: Boolean(sess),
      ...(sess ? {ingestToken: exposureRelay.getIngestToken()} : {}),
    });
  });

  app.post('/api/exposure/push', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const headerKey = req.get('x-hbb-exposure-key')?.trim();
    const authHeader = req.get('authorization')?.trim() || '';
    const bearerKey = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const tokenOk =
      exposureRelay.verifyToken(headerKey) || exposureRelay.verifyToken(bearerKey);

    let pushedBy = 'exposure_key';
    if (!tokenOk) {
      const originCheck = validateSessionOrigin(req);
      const sess = getAuthenticatedSetupOperator(req);
      const csrf = req.get('x-csrf-token')?.trim() || '';
      if (!originCheck.ok || !sess || !csrf || csrf !== sess.csrfToken) {
        res.status(401).json({
          error: 'Valid X-HBB-Exposure-Key or authenticated Setup Center operator session required.',
          code: 'EXPOSURE_AUTH_REQUIRED',
        });
        return;
      }
      pushedBy = `operator:${sess.user.username}`;
    }

    const result = exposureRelay.pushTotals(req.body, pushedBy);
    if (!result.ok) {
      res.status(400).json({ok: false, error: result.error});
      return;
    }
    const live = exposureRelay.getLivePayload();
    setupController.onExternalExposurePushed(live);
    // Only forward to GOD MODE Global Reader when the sender explicitly certifies scope === 'global_aggregate'.
    let globalIngest: {accepted: boolean; reason: string} | null = null;
    if (
      req.body &&
      typeof req.body === 'object' &&
      String((req.body as Record<string, unknown>).scope ?? '').trim().toLowerCase() === 'global_aggregate'
    ) {
      const g = globalFeed.ingestRelayPayload(req.body, pushedBy);
      globalIngest = {accepted: g.accepted, reason: g.reason};
    }
    res.json({
      ok: true,
      live,
      ...(globalIngest ? {globalIngest} : {}),
    });
  });

  // GOD MODE – UP365 Global Dragon Tiger Live Total Reader routes
  app.get('/api/global/state', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(globalFeed.getFullPayload());
  });

  app.get('/api/global/history', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    res.json({
      ok: true,
      history: globalFeed.getHistory(limit),
    });
  });

  app.post('/api/global/inspect', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const originCheck = validateSessionOrigin(req);
    const sess = getAuthenticatedSetupOperator(req);
    const csrf = req.get('x-csrf-token')?.trim() || '';
    if (!originCheck.ok || !sess || !csrf || csrf !== sess.csrfToken) {
      res.status(401).json({
        error: 'Authenticated Setup Center operator session + CSRF token required.',
        code: 'GLOBAL_AUTH_REQUIRED',
      });
      return;
    }
    const targetUrl =
      req.body && typeof req.body === 'object' && typeof (req.body as Record<string, unknown>).targetUrl === 'string'
        ? String((req.body as Record<string, unknown>).targetUrl)
        : undefined;
    const inspection = await globalFeed.inspectSource(targetUrl, sess.user.username);
    res.json({ok: true, inspection, state: globalFeed.getState()});
  });

  app.post('/api/global/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const originCheck = validateSessionOrigin(req);
    const sess = getSetupSession(req);
    const csrf = req.get('x-csrf-token')?.trim() || '';
    if (!originCheck.ok || !sess || sess.user.role !== 'master_admin' || !csrf || csrf !== sess.csrfToken) {
      res.status(403).json({
        error: 'Master Admin session + CSRF token required to update global feed config.',
        code: 'GLOBAL_ADMIN_REQUIRED',
      });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const saved = globalFeed.saveConfigAndReconnect(
      {
        sourceOrigin: typeof body.sourceOrigin === 'string' ? body.sourceOrigin : undefined,
        wsUrl: typeof body.wsUrl === 'string' ? body.wsUrl : undefined,
        apiUrl: typeof body.apiUrl === 'string' ? body.apiUrl : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        clearApiKey: body.clearApiKey === true,
        staleAfterMs: typeof body.staleAfterMs === 'number' ? body.staleAfterMs : undefined,
        pollIntervalMs: typeof body.pollIntervalMs === 'number' ? body.pollIntervalMs : undefined,
        fieldMapping:
          body.fieldMapping && typeof body.fieldMapping === 'object'
            ? (body.fieldMapping as Record<string, string>)
            : undefined,
      },
      sess.user.username
    );
    if (!saved.ok) {
      res.status(400).json({ok: false, error: saved.error});
      return;
    }
    res.json(globalFeed.getFullPayload());
  });

  app.post('/api/global/disconnect', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const originCheck = validateSessionOrigin(req);
    const sess = getAuthenticatedSetupOperator(req);
    const csrf = req.get('x-csrf-token')?.trim() || '';
    if (!originCheck.ok || !sess || !csrf || csrf !== sess.csrfToken) {
      res.status(401).json({
        error: 'Authenticated Setup Center operator session + CSRF token required.',
        code: 'GLOBAL_AUTH_REQUIRED',
      });
      return;
    }
    globalFeed.disconnect(sess.user.username);
    res.json(globalFeed.getFullPayload());
  });

  const serveInstallUserscript = (req: Request, res: Response) => {
    const site = typeof req.query.site === 'string' ? req.query.site : '';
    const admin = typeof req.query.admin === 'string' ? req.query.admin : '';
    const publicScriptPath = path.join(workspaceRoot, 'public', 'hbb-mobile.user.js');
    const distScriptPath = path.join(workspaceRoot, 'dist', 'hbb-mobile.user.js');
    const scriptPath = fs.existsSync(publicScriptPath)
      ? publicScriptPath
      : fs.existsSync(distScriptPath)
        ? distScriptPath
        : '';

    if (!scriptPath) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(404).type('text/plain').send('Userscript source file not found.');
      return;
    }

    const baseScript = fs.readFileSync(scriptPath, 'utf8');
    const rawProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() || req.protocol || 'http';
    const rawHost = req.get('x-forwarded-host')?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
    const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'https';
    const dashboardOrigin = `${proto}://${rawHost}`;

    const built = buildInstallScript(baseScript, site, dashboardOrigin, admin);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (!built.ok) {
      res.status(400).type('text/plain').send(built.error);
      return;
    }

    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="hbb-my-site.user.js"');
    }
    res.status(200).send(built.script);
  };
  app.get('/install/hbb.user.js', serveInstallUserscript);
  app.get('/api/install/hbb.user.js', serveInstallUserscript);

  // Explicit allowlisted CORS only (never wildcard on authenticated routes)
  app.use('/api/agent', (req, res, next) => {
    const originHeader = req.get('origin')?.trim();
    const allowedOrigins = getAllowedAgentOrigins();
    if (originHeader && allowedOrigins.has(originHeader)) {
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, X-Requested-With'
      );
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.get('/api/agent/health', (_req, res) => {
    const providerHealth = orchestrator.getProviderHealth();
    const providers = getProviderStatuses(providerCircuitMonitor).map((p) => {
      const liveHealth = providerHealth.find((h) => h.provider === p.id) ?? p.health;
      return {
        id: p.id,
        configured: p.configured,
        health: liveHealth,
      };
    });
    res.json({
      ok: true,
      mode: 'fully-functional',
      bridge: 'aes-256-gcm',
      providers,
      providerHealth,
    });
  });

  // Issue same-origin short-lived HMAC Bearer session token (never stored in localStorage).
  // The token unlocks terminal / file-write / ZIP export, so it requires a Setup Center
  // master_admin login. No localhost or dev exemption in any environment.
  app.post('/api/agent/session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const check = validateSessionOrigin(req);
    if (!check.ok) {
      res.status(403).json({error: check.reason, code: 'FORBIDDEN_ORIGIN'});
      return;
    }
    const sess = getSetupSession(req);
    if (!sess) {
      res.status(401).json({
        error: 'Please sign in to Setup Center as Master Admin to use the AI Agent.',
        code: 'AUTH_REQUIRED',
      });
      return;
    }
    if (sess.user.role !== 'master_admin') {
      res.status(403).json({
        error: `Role "${sess.user.role}" cannot use the AI Agent (terminal / code edits). Master Admin only.`,
        code: 'FORBIDDEN_ROLE',
      });
      return;
    }
    const token = createSessionToken(getRequestHostOrigin(req), sess.sessionId);
    res.json({
      token,
      algorithm: 'aes-256-gcm+hmac-sha256',
    });
  });

  // Protect all remaining /api/agent/* endpoints with a login-bound Bearer token
  app.use('/api/agent', (req, res, next) => {
    if (req.path === '/health' || req.path === '/session') {
      next();
      return;
    }
    requireAgentAuth(req, res, next);
  });

  app.get('/api/agent/bootstrap', (_req, res) => {
    const providerHealth = orchestrator.getProviderHealth();
    const providers = getProviderStatuses(providerCircuitMonitor).map((p) => ({
      ...p,
      health: providerHealth.find((h) => h.provider === p.id) ?? p.health,
    }));
    const payload: AgentBootstrapPayload = {
      providers,
      providerHealth,
      memory: memory.getSnapshot(),
      tools: AGENT_TOOLS,
      vpPolicy: FULLY_FUNCTIONAL_RULES,
      bridgeChannel: {
        algorithm: 'AES-256-GCM + HMAC-SHA256',
        authenticated: true,
        mode: 'Cloud AI Planner <-> Encrypted Local Project Agent',
      },
    };
    res.json(payload);
  });

  app.post('/api/agent/config', (req, res) => {
    const updated = memory.updateAIConfig(req.body ?? {});
    res.json({
      aiConfig: updated,
      providers: getProviderStatuses(),
      memory: memory.getSnapshot(),
    });
  });

  app.post('/api/agent/conversations', (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const conversation = memory.createConversation(title);
    res.json({conversation, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/conversations/:id/activate', (req, res) => {
    const conversation = memory.setActiveConversation(req.params.id);
    if (!conversation) {
      res.status(404).json({error: 'Conversation not found.'});
      return;
    }
    res.json({conversation, memory: memory.getSnapshot()});
  });

  const aiAnalyzeRateLimiter = createRateLimiter({
    windowMs: 60_000,
    max: opts?.aiRateLimitMax ?? 15,
    keyPrefix: 'ai-analyze',
  });

  app.use('/api/ai', (req, res, next) => {
    const originHeader = req.get('origin')?.trim();
    const allowedOrigins = getAllowedAgentOrigins();
    if (originHeader && allowedOrigins.has(originHeader)) {
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, X-Requested-With'
      );
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.post(
    '/api/ai/analyze',
    (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      const originCheck = validateSessionOrigin(req);
      if (!originCheck.ok) {
        res.status(403).json({error: originCheck.reason, code: 'FORBIDDEN_ORIGIN'});
        return;
      }
      next();
    },
    requireAgentAuth,
    aiAnalyzeRateLimiter,
    async (req, res) => {
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
      if (!prompt.trim()) {
        res.status(400).json({error: 'Prompt cannot be empty.'});
        return;
      }
      if (prompt.length > 16_000) {
        res.status(400).json({error: 'Prompt too large (max 16,000 characters).'});
        return;
      }
      try {
        if (opts?.aiAnalyzeRunner) {
          const text = await opts.aiAnalyzeRunner(prompt);
          res.json({text: text || 'No response returned from Gemini.'});
          return;
        }
        const apiKey = process.env.GEMINI_API_KEY?.trim();
        if (!apiKey || apiKey === 'AIStudioAutoConfiguredKey') {
          res.status(503).json({
            error: 'GEMINI_API_KEY is not configured in the server environment (check Settings > Secrets).',
            code: 'GEMINI_NOT_CONFIGURED',
          });
          return;
        }
        const ai = new GoogleGenAI({apiKey});
        const modelsToTry = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
        let lastErr: unknown = null;
        for (const model of modelsToTry) {
          try {
            const response = await ai.models.generateContent({
              model,
              contents: prompt,
            });
            res.json({
              text: response.text || 'No response returned from Gemini.',
              model,
            });
            return;
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr;
      } catch (err: unknown) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        res.status(502).json({error: msg});
      }
    }
  );

  app.post('/api/agent/chat', async (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const conversationId =
      typeof req.body?.conversationId === 'string' ? req.body.conversationId : undefined;

    if (!prompt.trim()) {
      res.status(400).json({error: 'Prompt cannot be empty.'});
      return;
    }

    let finalEvent: Extract<AgentSSEEvent, {type: 'done'}> | null = null;
    let errorEvent: Extract<AgentSSEEvent, {type: 'error'}> | null = null;

    await orchestrator.runPromptStream({
      conversationId,
      prompt,
      emitEvent: (evt) => {
        if (evt.type === 'done') finalEvent = evt;
        else if (evt.type === 'error') errorEvent = evt;
      },
    });

    if (errorEvent) {
      const errEvt = errorEvent as Extract<AgentSSEEvent, {type: 'error'}>;
      res.status(502).json({
        error: errEvt.error,
        task: errEvt.task,
        memory: memory.getSnapshot(),
      });
      return;
    }
    if (finalEvent) {
      const doneEvt = finalEvent as Extract<AgentSSEEvent, {type: 'done'}>;
      res.json({
        message: doneEvt.message,
        task: doneEvt.task,
        memory: doneEvt.memory,
      });
      return;
    }
    res.status(500).json({error: 'Chat execution terminated unexpectedly.'});
  });

  app.post('/api/agent/chat/stream', async (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const conversationId =
      typeof req.body?.conversationId === 'string' ? req.body.conversationId : undefined;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    req.on('close', () => {
      closed = true;
    });

    await orchestrator.runPromptStream({
      conversationId,
      prompt,
      emitEvent: (evt) => {
        if (!closed) sendSse(res, evt);
      },
    });
    if (!res.writableEnded) res.end();
  });

  app.post('/api/agent/tasks/start', (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const conversationId =
      typeof req.body?.conversationId === 'string' ? req.body.conversationId : undefined;
    if (!prompt.trim()) {
      res.status(400).json({error: 'Prompt cannot be empty.'});
      return;
    }

    let startedTaskId = '';
    let startedConvId = '';
    let responded = false;

    void orchestrator.runPromptStream({
      conversationId,
      prompt,
      emitEvent: (evt) => {
        if (evt.type === 'start' && !responded) {
          startedTaskId = evt.taskId;
          startedConvId = evt.conversationId;
          responded = true;
          res.status(202).json({
            taskId: startedTaskId,
            conversationId: startedConvId,
            status: 'running',
            memory: memory.getSnapshot(),
          });
        } else if (evt.type === 'done' && !responded) {
          responded = true;
          res.status(200).json({
            taskId: evt.task.id,
            conversationId: evt.task.conversationId,
            status: evt.task.status,
            memory: evt.memory,
          });
        } else if (evt.type === 'error' && !responded) {
          responded = true;
          res.status(400).json({error: evt.error, memory: memory.getSnapshot()});
        }
      },
    });
  });

  app.get('/api/agent/tasks/:id', (req, res) => {
    const task = memory.getTask(req.params.id);
    if (!task) {
      res.status(404).json({error: 'Task not found.'});
      return;
    }
    res.json({task, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/tasks/:id/approve', async (req, res) => {
    try {
      const stepId = typeof req.body?.stepId === 'string' ? req.body.stepId : '';
      const approved = Boolean(req.body?.approved);
      const outcome = await orchestrator.resolveApproval(req.params.id, stepId, approved);
      res.json(outcome);
    } catch (err) {
      res.status(400).json({error: err instanceof Error ? err.message : String(err)});
    }
  });

  app.post('/api/agent/tasks/:id/cancel', (req, res) => {
    const task = tasks.cancelTask(req.params.id);
    if (!task) {
      res.status(404).json({error: 'Task not found.'});
      return;
    }
    res.json({task, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/tasks/clear', (_req, res) => {
    memory.clearTasks();
    res.json({ok: true, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/tasks/:id/delete', (req, res) => {
    const ok = memory.deleteTask(req.params.id);
    res.json({ok, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/tasks/:id/resume', async (req, res) => {
    const existing = memory.getTask(req.params.id);
    if (!existing) {
      res.status(404).json({error: 'Task not found.'});
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    req.on('close', () => {
      closed = true;
    });

    await orchestrator.runPromptStream({
      conversationId: existing.conversationId,
      prompt: existing.prompt,
      taskToResumeId: existing.id,
      retrySummaryOnly: Boolean(req.body?.retrySummaryOnly),
      emitEvent: (evt) => {
        if (!closed) sendSse(res, evt);
      },
    });
    if (!res.writableEnded) res.end();
  });

  app.post('/api/agent/tasks/:id/retry-summary', async (req, res) => {
    const existing = memory.getTask(req.params.id);
    if (!existing) {
      res.status(404).json({error: 'Task not found.'});
      return;
    }

    if (req.query.mode === 'json' || req.body?.stream === false) {
      let finalEvent: Extract<AgentSSEEvent, {type: 'done'}> | null = null;
      let errorEvent: Extract<AgentSSEEvent, {type: 'error'}> | null = null;
      await orchestrator.runPromptStream({
        conversationId: existing.conversationId,
        prompt: existing.prompt,
        taskToResumeId: existing.id,
        retrySummaryOnly: true,
        emitEvent: (evt) => {
          if (evt.type === 'done') finalEvent = evt;
          else if (evt.type === 'error') errorEvent = evt;
        },
      });
      if (errorEvent) {
        const errEvt = errorEvent as Extract<AgentSSEEvent, {type: 'error'}>;
        res.status(502).json({
          error: errEvt.error,
          task: errEvt.task,
          memory: memory.getSnapshot(),
        });
        return;
      }
      if (finalEvent) {
        const doneEvt = finalEvent as Extract<AgentSSEEvent, {type: 'done'}>;
        res.json({
          message: doneEvt.message,
          task: doneEvt.task,
          memory: doneEvt.memory,
        });
        return;
      }
      res.status(500).json({error: 'Summary retry terminated unexpectedly.'});
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    req.on('close', () => {
      closed = true;
    });

    await orchestrator.runPromptStream({
      conversationId: existing.conversationId,
      prompt: existing.prompt,
      taskToResumeId: existing.id,
      retrySummaryOnly: true,
      emitEvent: (evt) => {
        if (!closed) sendSse(res, evt);
      },
    });
    if (!res.writableEnded) res.end();
  });

  // Cloud Workspace File Manager, Code Editor, Mobile Upload & Safe Terminal Runner
  app.get('/api/agent/files', async (req, res) => {
    const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
    const result = await tools.execute({
      id: `ls-${Date.now()}`,
      name: 'list_project_files',
      args: {directory: dir},
    });
    if (!result.ok) {
      res.status(400).json({error: result.error || result.summary});
      return;
    }
    res.json(result.output);
  });

  app.get('/api/agent/file', (req, res) => {
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    const resolved = resolveSafeWorkspacePath(workspaceRoot, filePath);
    if (!resolved.ok) {
      res.status(403).json({error: resolved.error});
      return;
    }
    if (!fs.existsSync(resolved.absolutePath)) {
      res.status(404).json({error: `File not found: ${resolved.relativePath}`});
      return;
    }
    const raw = fs.readFileSync(resolved.absolutePath, 'utf8');
    res.json({
      filePath: resolved.relativePath,
      content: redactSecrets(raw),
      bytes: Buffer.byteLength(raw, 'utf8'),
    });
  });

  app.post('/api/agent/file/save', async (req, res) => {
    const filePath = typeof req.body?.filePath === 'string' ? req.body.filePath : '';
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const summary =
      typeof req.body?.summary === 'string' ? req.body.summary : `Mobile editor save: ${filePath}`;

    const result = await tools.execute({
      id: `save-${Date.now()}`,
      name: 'write_project_file',
      args: {filePath, content, summary},
    });
    if (result.approvalRequired) {
      const conv = memory.getConversation();
      const task = tasks.createTask(conv.id, `Save sensitive file ${filePath}`);
      const outcome = await tasks.addAndRunStep(task, {
        id: `step-save-${Date.now()}`,
        name: 'write_project_file',
        args: {filePath, content, summary},
      });
      res.status(202).json({
        approvalRequired: true,
        task: outcome.task,
        step: outcome.step,
        memory: memory.getSnapshot(),
      });
      return;
    }
    if (!result.ok) {
      res.status(result.permission === 'blocked' ? 403 : 400).json({
        error: result.error || result.summary,
        result,
      });
      return;
    }
    res.json({result, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/upload', async (req, res) => {
    const rawName = typeof req.body?.fileName === 'string' ? req.body.fileName : '';
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const targetDir =
      typeof req.body?.targetDir === 'string' && req.body.targetDir.trim()
        ? req.body.targetDir.trim().replace(/^\/+|\/+$/g, '')
        : 'public/uploads';

    const safeBaseName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeBaseName || safeBaseName.startsWith('.')) {
      res.status(400).json({error: 'Invalid filename for mobile upload.'});
      return;
    }
    if (targetDir !== 'public/uploads' && !targetDir.startsWith('src/') && !targetDir.startsWith('public/')) {
      res.status(403).json({error: 'Uploads are restricted to public/uploads, public/, or src/.'});
      return;
    }

    const filePath = `${targetDir}/${safeBaseName}`;
    const result = await tools.execute({
      id: `upl-${Date.now()}`,
      name: 'write_project_file',
      args: {
        filePath,
        content,
        summary: `Mobile upload: ${filePath}`,
      },
    });
    if (!result.ok) {
      res.status(result.permission === 'blocked' ? 403 : 400).json({
        error: result.error || result.summary,
        result,
      });
      return;
    }
    res.json({filePath, result, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/terminal', async (req, res) => {
    const command = typeof req.body?.command === 'string' ? req.body.command : '';
    const args = Array.isArray(req.body?.args) ? req.body.args.map(String) : [];
    const result = await tools.execute({
      id: `term-${Date.now()}`,
      name: 'run_terminal_command',
      args: {command, args},
    });
    if (result.approvalRequired) {
      const conv = memory.getConversation();
      const task = tasks.createTask(conv.id, `Terminal: ${command} ${args.join(' ')}`);
      const outcome = await tasks.addAndRunStep(task, {
        id: `step-term-${Date.now()}`,
        name: 'run_terminal_command',
        args: {command, args},
      });
      res.status(202).json({
        approvalRequired: true,
        task: outcome.task,
        step: outcome.step,
        memory: memory.getSnapshot(),
      });
      return;
    }
    if (!result.ok) {
      res.status(400).json({error: result.error || result.summary, result});
      return;
    }
    res.json({result, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/rollback/:changeId', async (req, res) => {
    const result = await tools.execute(
      {
        id: `rb-${Date.now()}`,
        name: 'rollback_project_file',
        args: {changeId: req.params.changeId},
      },
      true
    );
    if (!result.ok) {
      res.status(400).json({error: result.error || result.summary, result});
      return;
    }
    res.json({result, memory: memory.getSnapshot()});
  });

  app.post('/api/agent/run-checks', async (_req, res) => {
    const lintBuild = await tools.execute({
      id: `chk-build-${Date.now()}`,
      name: 'run_build_and_lint',
      args: {mode: 'both'},
    });
    const tests = await tools.execute({
      id: `chk-test-${Date.now()}`,
      name: 'run_project_tests',
      args: {},
    });
    res.json({
      lintBuild,
      tests,
      memory: memory.getSnapshot(),
    });
  });

  app.post('/api/agent/inspect-url', async (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    const html = typeof req.body?.html === 'string' ? req.body.html : '';
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const saveProfile = Boolean(req.body?.saveProfile);

    let inspectResult = null;
    if (url.trim()) {
      inspectResult = await tools.execute({
        id: `insp-${Date.now()}`,
        name: 'inspect_website_url',
        args: {url},
      });
    }

    const domResult = await tools.execute({
      id: `dom-${Date.now()}`,
      name: 'analyze_dom_selectors',
      args: html.trim() ? {html} : {url},
    });

    let profileResult = null;
    if (saveProfile && url.trim()) {
      profileResult = await tools.execute({
        id: `prof-${Date.now()}`,
        name: 'manage_website_profile',
        args: {action: 'upsert', url, name: name || undefined},
      });
    }

    res.json({
      inspectResult,
      domResult,
      profileResult,
      memory: memory.getSnapshot(),
    });
  });

  app.post('/api/agent/export-zip', (_req, res) => {
    const {buffer, fileCount} = buildProjectZipBuffer(workspaceRoot);
    memory.logActivity('tool', 'Exported Project ZIP', `${fileCount} files (${buffer.length} bytes)`);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="dragon-tiger-exposure-bot.zip"'
    );
    res.setHeader('X-Zip-File-Count', String(fileCount));
    res.send(buffer);
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({error: 'API route not found.'});
  });

  app.use('/assets/aistudio', (_req, res) => {
    res.status(404).end();
  });

  return {app, memory, bridge, tools, tasks, orchestrator, setup, exposureRelay, globalFeed};
}

function resolveServerPort(explicitPort?: number): number {
  if (typeof explicitPort === 'number' && Number.isFinite(explicitPort) && explicitPort > 0) {
    return explicitPort;
  }
  const envPort = Number(process.env.PORT);
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  const portArgIdx = process.argv.indexOf('--port');
  if (portArgIdx >= 0 && process.argv[portArgIdx + 1]) {
    const parsed = Number(process.argv[portArgIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const isProdMode =
    process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV !== 'development' && Boolean(process.env.K_SERVICE));
  if (!isProdMode) {
    return 3000;
  }
  return 8080;
}

export async function startAgentServer(port?: number): Promise<void> {
  // Ignore malformed SETUP_ENCRYPTION_KEY instead of crashing or using derived-weak;
  // SetupDatabase / MySQL will use the auto-persistent 32-byte key in app_secrets.
  if (
    process.env.SETUP_ENCRYPTION_KEY?.trim() &&
    !tryDecodeExact32ByteKey(process.env.SETUP_ENCRYPTION_KEY)
  ) {
    console.warn(
      '[SECURITY WARNING] SETUP_ENCRYPTION_KEY has an invalid format and will be ignored in favor of the auto-persistent app_secrets database key.'
    );
  }


  if (process.env.RENDER && process.env.RENDER_DISK_MOUNTED !== 'true') {
    console.warn(
      '[DATA WARNING] Users, passwords and 2FA are stored in SQLite on a temporary disk and will be lost on restart. Add a Render Persistent Disk at /opt/render/project/src/.agent-data and set RENDER_DISK_MOUNTED=true.'
    );
  }

  const listenPort = resolveServerPort(port);
  const workspaceRoot = process.cwd();
  const {app, setup, globalFeed} = createAgentExpressApp({workspaceRoot});

  const rawMysqlUrl = process.env.MYSQL_URL?.trim();
  if (rawMysqlUrl) {
    let mysqlUrl = rawMysqlUrl;
    if (!/^[a-zA-Z0-9+\-]+:\/\//.test(mysqlUrl)) {
      mysqlUrl = `mysql://${mysqlUrl}`;
    }
    try {
      const mysqlDriver = new MysqlSqlDriver(mysqlUrl);
      try {
        await mysqlDriver.init();
        await applyDriverMigrations(mysqlDriver, workspaceRoot);
        if (getEncryptionKeyStatus(process.env) !== 'env-strong') {
          await initializeAutoEncryptionKey(mysqlDriver, process.env);
        }
        setup.controller.setMysqlHealth({
          configured: true,
          connected: true,
          migrationsApplied: true,
        });
      } finally {
        await mysqlDriver.close();
      }
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
      const isNetworkError = /\b(ETIMEDOUT|ECONNREFUSED|ENOTFOUND|timeout)\b/i.test(safeErr);
      if (isNetworkError) {
        console.warn('[NOTICE] MySQL unreachable (%s); seamlessly using local SQLite/ephemeral fallback storage.', safeErr);
      } else {
        console.error('[SECURITY WARNING] MySQL setup initialization failed; using fallback storage:', safeErr);
      }
      setup.controller.setMysqlHealth({
        configured: true,
        connected: false,
        migrationsApplied: false,
        error: safeErr,
      });
    }
  }
  const httpServer = http.createServer(app);
  const allowedOrigins = Array.from(getAllowedAgentOrigins());
  const io = new SocketIOServer(httpServer, {
    path: '/socket.io/',
    cors: allowedOrigins.length > 0 ? {origin: allowedOrigins, credentials: true} : undefined,
  });
  setup.controller.attachSocketServer(io);
  globalFeed.attachSocketServer(io);
  globalFeed.start();
  setup.setSocketReady(true);
  io.on('connection', (socket) => {
    socket.emit('setup:live_strip', setup.controller.getLiveStrip());
    socket.emit('global:live_state', globalFeed.getFullPayload());
  });

  const distIndexPath = path.join(workspaceRoot, 'dist/index.html');
  const isProd =
    process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV !== 'development' &&
      Boolean(process.env.K_SERVICE && fs.existsSync(distIndexPath)));

  if (isProd && fs.existsSync(distIndexPath)) {
    const distDir = path.join(workspaceRoot, 'dist');
    app.use('/assets/aistudio', (_req, res) => {
      res.status(404).end();
    });
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      if (!fs.existsSync(distIndexPath)) {
        res.status(503).setHeader('Retry-After', '2').send('Production bundle is rebuilding; retry shortly.');
        return;
      }
      res.sendFile(distIndexPath, (err) => {
        if (err && !res.headersSent) {
          res.status(503).setHeader('Retry-After', '2').send('Production bundle temporarily unavailable.');
        }
      });
    });
  } else {
    try {
      const {createServer} = await import('vite');
      const vite = await createServer({
        server: {middlewareMode: true, hmr: false, ws: false},
        appType: 'spa',
      });
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const transformed = await vite.transformRequest('/@vite/client');
          if (transformed?.code) {
            const safeCode = transformed.code.replace(
              'transport.connect(createHMRHandler(handleMessage));',
              '/* HMR WebSocket disabled */'
            );
            res
              .status(200)
              .setHeader('Content-Type', 'application/javascript; charset=utf-8')
              .setHeader('Cache-Control', 'no-cache')
              .send(safeCode);
            return;
          }
        } catch {
          // Fall through to Vite middlewares
        }
        next();
      });
      app.use('/assets/aistudio', (_req, res) => {
        res.status(404).end();
      });
      app.use(vite.middlewares);
    } catch (err) {
      console.error('Vite dev middleware warning:', err instanceof Error ? err.message : String(err));
    }
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(listenPort, '0.0.0.0', () => {
      httpServer.removeListener('error', reject);
      console.log(`Dragon Tiger Exposure Bot + Cloud AI Agent listening on http://0.0.0.0:${listenPort}`);
      resolve();
    });
  });
}
