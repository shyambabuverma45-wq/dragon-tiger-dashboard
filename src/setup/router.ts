import crypto from 'node:crypto';
import express, {type NextFunction, type Request, type Response, type Router} from 'express';
import {validateExternalUrl} from './crypto.ts';
import type {SessionRecord, SetupDatabase} from './database.ts';
import {parseCapturedNetworkRequest} from './discovery.ts';
import {createRateLimiter} from './rateLimit.ts';
import {type DeploymentContext, loadBackendVersion, SetupBotController} from './runner.ts';
import type {
  BetLimitPreset,
  DiscoveryEndpoints,
  DiscoveryFieldMapping,
  SetupUserRole,
} from './types.ts';

const COOKIE_NAME = 'hbb_setup_sid';

export interface SetupRouterContext {
  router: Router;
  db: SetupDatabase;
  controller: SetupBotController;
  setSocketReady: (ready: boolean) => void;
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isRequestHttps(req: Request): boolean {
  const fwd = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (fwd === 'https') return true;
  if (fwd === 'http') return false;
  return Boolean(req.secure || req.protocol === 'https');
}

function buildCookieHeader(token: string, isHttps: boolean, clear = false): string {
  const attrs = [
    `${COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    clear ? 'Max-Age=0' : 'Max-Age=43200',
  ];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function timingSafeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createSetupRouter(opts: {
  db: SetupDatabase;
  controller: SetupBotController;
  workspaceRoot: string;
  validateOrigin: (req: Request) => {ok: true} | {ok: false; reason: string};
}): SetupRouterContext {
  const {db, controller, workspaceRoot, validateOrigin} = opts;
  const router = express.Router();
  const backendVersion = loadBackendVersion(workspaceRoot);
  let webSocketReady = false;

  const setSocketReady = (ready: boolean) => {
    webSocketReady = ready;
  };

  const getDeployCtx = (req: Request): DeploymentContext => {
    const isHttps = isRequestHttps(req);
    const rawOrigins = (process.env.ALLOWED_AGENT_ORIGINS || '').trim();
    return {
      isHttps,
      allowedOriginsConfigured: Boolean(rawOrigins && rawOrigins !== '*'),
      allowedOriginSummary: rawOrigins || 'same-origin only',
      sessionSecureCookie: isHttps,
      rateLimitingActive: true,
      webSocketReady,
      backendVersion,
    };
  };

  const authRateLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    keyPrefix: 'setup-auth',
  });
  const generalRateLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 240,
    keyPrefix: 'setup-api',
  });

  router.use(generalRateLimiter);

  const attachSession = (
    req: Request & {setupSession?: SessionRecord | null},
    _res: Response,
    next: NextFunction
  ) => {
    const cookies = parseCookies(req);
    req.setupSession = db.getSession(cookies[COOKIE_NAME]);
    next();
  };

  router.use(attachSession);

  const verifyOriginAndCsrf = (
    req: Request & {setupSession?: SessionRecord | null},
    res: Response,
    requireSessionCsrf = true
  ): boolean => {
    const originCheck = validateOrigin(req);
    if (!originCheck.ok) {
      res.status(403).json({error: originCheck.reason, code: 'FORBIDDEN_ORIGIN'});
      return false;
    }
    if (requireSessionCsrf) {
      const sess = req.setupSession;
      if (!sess) {
        res.status(401).json({error: 'Authentication required.', code: 'AUTH_REQUIRED'});
        return false;
      }
      const headerCsrf = req.get('x-csrf-token')?.trim() || '';
      if (!timingSafeEquals(headerCsrf, sess.csrfToken)) {
        res.status(403).json({error: 'Invalid CSRF token. Refresh Setup Center and retry.', code: 'CSRF_INVALID'});
        return false;
      }
    }
    return true;
  };

  const requireAuth = (
    allowedRoles?: SetupUserRole[]
  ) => {
    return (
      req: Request & {setupSession?: SessionRecord | null},
      res: Response,
      next: NextFunction
    ): void => {
      const sess = req.setupSession;
      if (!sess) {
        res.status(401).json({error: 'Please sign in to Setup Center first.', code: 'AUTH_REQUIRED'});
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (!verifyOriginAndCsrf(req, res, true)) return;
      }
      if (allowedRoles && !allowedRoles.includes(sess.user.role)) {
        res.status(403).json({
          error: `Role "${sess.user.role}" does not have permission for this action.`,
          code: 'FORBIDDEN_ROLE',
        });
        return;
      }
      next();
    };
  };

  // Public bootstrap & health endpoints (returns zero secrets / zero user lists when signed out)
  router.get('/bootstrap', (req: Request & {setupSession?: SessionRecord | null}, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const sess = req.setupSession ?? null;
    const state = controller.buildBootstrapState(
      sess?.user ?? null,
      sess?.csrfToken ?? '',
      getDeployCtx(req)
    );
    res.json(state);
  });

  router.get('/deployment-health', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      items: controller.getDeploymentHealth(getDeployCtx(req)),
    });
  });

  // Step 1: First-run Customer Admin creation (with optional Website Link quick-start)
  router.post('/auth/bootstrap-admin', authRateLimiter, async (req, res) => {
    if (!verifyOriginAndCsrf(req, res, false)) return;

    if (process.env.NODE_ENV === 'production') {
      const expectedSetupToken = (process.env.MASTER_ADMIN_SETUP_TOKEN ?? '').trim();
      if (!expectedSetupToken) {
        res.status(403).json({
          error: 'Set MASTER_ADMIN_SETUP_TOKEN on the server to create the first Master Admin.',
        });
        return;
      }
      const providedSetupToken =
        typeof req.body?.setupToken === 'string' ? req.body.setupToken.trim() : '';
      if (!providedSetupToken || !timingSafeEquals(providedSetupToken, expectedSetupToken)) {
        res.status(403).json({
          error: 'Invalid or missing Setup Token for Master Admin creation.',
        });
        return;
      }
    }

    const username = typeof req.body?.username === 'string' ? req.body.username : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const siteUrl = typeof req.body?.siteUrl === 'string' ? req.body.siteUrl.trim() : '';
    const liveAutoBet = req.body?.liveAutoBet === true;
    const ip = req.ip || req.socket.remoteAddress || 'unknown';

    const created = db.createMasterAdmin(username, password, ip);
    if (!created.ok) {
      res.status(400).json({error: created.error});
      return;
    }

    const session = db.createSessionForUser(created.user.id);
    const isHttps = isRequestHttps(req);
    const deployCtx = getDeployCtx(req);

    let quickStartError: string | undefined;
    if (siteUrl) {
      const qs = await controller.quickStartWithWebsite(
        created.user.username,
        {
          siteUrl,
          customerUsername: username,
          customerPassword: password,
          liveAutoBet,
        },
        deployCtx
      );
      if (!qs.ok) quickStartError = qs.error;
    }

    res.setHeader('Set-Cookie', buildCookieHeader(session.sessionToken, isHttps, false));
    const state = controller.buildBootstrapState(created.user, session.csrfToken, deployCtx);
    res.status(201).json(quickStartError ? {...state, quickStartError} : state);
  });

  // Step 1: Customer ID + Password Login (with optional Website Link quick-start)
  router.post('/auth/login', authRateLimiter, async (req, res) => {
    if (!verifyOriginAndCsrf(req, res, false)) return;
    const username = typeof req.body?.username === 'string' ? req.body.username : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const totpCode = typeof req.body?.totpCode === 'string' ? req.body.totpCode : undefined;
    const siteUrl = typeof req.body?.siteUrl === 'string' ? req.body.siteUrl.trim() : '';
    const liveAutoBet = req.body?.liveAutoBet === true;
    const ip = req.ip || req.socket.remoteAddress || 'unknown';

    const result = db.login(username, password, totpCode, ip);
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        requiresTotp: Boolean(result.requiresTotp),
      });
      return;
    }

    const isHttps = isRequestHttps(req);
    const deployCtx = getDeployCtx(req);

    let quickStartError: string | undefined;
    if (siteUrl && (result.user.role === 'master_admin' || result.user.role === 'operator')) {
      const qs = await controller.quickStartWithWebsite(
        result.user.username,
        {
          siteUrl,
          customerUsername: username,
          customerPassword: password,
          liveAutoBet,
        },
        deployCtx
      );
      if (!qs.ok) quickStartError = qs.error;
    }

    res.setHeader('Set-Cookie', buildCookieHeader(result.sessionToken, isHttps, false));
    const state = controller.buildBootstrapState(result.user, result.csrfToken, deployCtx);
    res.json(quickStartError ? {...state, quickStartError} : state);
  });

  // Step 1: Logout
  router.post(
    '/auth/logout',
    requireAuth(),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const cookies = parseCookies(req);
      db.revokeSession(cookies[COOKIE_NAME], req.setupSession?.user.username || 'system');
      res.setHeader('Set-Cookie', buildCookieHeader('', isRequestHttps(req), true));
      res.json(controller.buildBootstrapState(null, '', getDeployCtx(req)));
    }
  );

  // Step 1: Password change & 2FA
  router.post(
    '/auth/password',
    requireAuth(),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const currentPassword =
        typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      const outcome = db.changePassword(
        sess.user.id,
        currentPassword,
        newPassword,
        sess.sessionId
      );
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json({
        ok: true,
        state: controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)),
      });
    }
  );

  router.post(
    '/auth/2fa/begin',
    requireAuth(),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.beginTotpSetup(sess.user.id);
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(outcome);
    }
  );

  router.post(
    '/auth/2fa/confirm',
    requireAuth(),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const outcome = db.confirmTotpSetup(sess.user.id, code);
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      const updatedUser = db.getSession(parseCookies(req)[COOKIE_NAME])?.user ?? sess.user;
      res.json(controller.buildBootstrapState(updatedUser, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/auth/2fa/disable',
    requireAuth(),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const outcome = db.disableTotp(sess.user.id, password);
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      const updatedUser = db.getSession(parseCookies(req)[COOKIE_NAME])?.user ?? sess.user;
      res.json(controller.buildBootstrapState(updatedUser, sess.csrfToken, getDeployCtx(req)));
    }
  );

  // Step 1: User & House Account management
  router.post(
    '/users',
    requireAuth(['master_admin']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.createUser(sess.user.username, {
        username: String(req.body?.username ?? ''),
        password: String(req.body?.password ?? ''),
        role: req.body?.role as SetupUserRole,
      });
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.status(201).json(
        controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req))
      );
    }
  );

  router.post(
    '/users/:id/toggle',
    requireAuth(['master_admin']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const id = Number(req.params.id);
      const disabled = Boolean(req.body?.disabled);
      const outcome = db.setUserDisabled(sess.user.username, id, disabled);
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/users/:id/2fa/reset',
    requireAuth(['master_admin']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const targetId = Number(req.params.id);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const totpCode =
        typeof req.body?.totpCode === 'string'
          ? req.body.totpCode
          : typeof req.body?.code === 'string'
            ? req.body.code
            : '';
      const outcome = db.adminResetUserTotp(
        sess.user.id,
        sess.user.username,
        targetId,
        password,
        totpCode
      );
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/house-accounts',
    requireAuth(['master_admin']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.createHouseAccount(sess.user.username, {
        label: String(req.body?.label ?? ''),
        houseUsername: String(req.body?.houseUsername ?? ''),
        role: (req.body?.role ?? 'operator') as SetupUserRole,
        currency: typeof req.body?.currency === 'string' ? req.body.currency : 'USD',
        balance: Number(req.body?.balance ?? 0),
        notes: typeof req.body?.notes === 'string' ? req.body.notes : '',
      });
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.status(201).json(
        controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req))
      );
    }
  );

  router.post(
    '/house-accounts/:id/toggle',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.toggleHouseAccount(
        sess.user.username,
        Number(req.params.id),
        Boolean(req.body?.active)
      );
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  // Step 2: Website Connection
  router.post(
    '/connection',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = await controller.saveAndTestConnection(sess.user.username, {
        siteUrl: String(req.body?.siteUrl ?? ''),
        houseUsername:
          typeof req.body?.houseUsername === 'string' ? req.body.houseUsername : undefined,
        housePassword:
          typeof req.body?.housePassword === 'string' ? req.body.housePassword : undefined,
        adminLoginUrl:
          typeof req.body?.adminLoginUrl === 'string' ? req.body.adminLoginUrl : undefined,
        adminUsername:
          typeof req.body?.adminUsername === 'string' ? req.body.adminUsername : undefined,
        adminPassword:
          typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : undefined,
        apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
        connectNow: req.body?.connectNow !== false,
      });
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error, state});
        return;
      }
      res.json(state);
    }
  );

  router.post(
    '/connection/test',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = await controller.testSiteConnection(sess.user.username);
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error, state});
        return;
      }
      res.json(state);
    }
  );

  router.post(
    '/connection/disconnect',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      controller.disconnectSite(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  // Step 3: Read-only Auto Integration
  router.post(
    '/discovery/auto',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const siteUrl = typeof req.body?.siteUrl === 'string' ? req.body.siteUrl : undefined;
      await controller.runAutoDiscovery(sess.user.username, siteUrl);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/discovery/verify',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      await controller.verifyCurrentDiscovery(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/discovery/mapping',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const endpoints = (req.body?.endpoints ?? {}) as Partial<DiscoveryEndpoints>;
      for (const [k, rawVal] of Object.entries(endpoints)) {
        if (typeof rawVal === 'string' && rawVal.trim()) {
          const check = validateExternalUrl(rawVal.trim(), {
            allowLoopback: controller.allowLoopbackForTest,
            allowWs: k === 'wsUrl',
          });
          if (!check.ok) {
            res.status(400).json({error: `Endpoint "${k}" invalid: ${check.error}`});
            return;
          }
        }
      }
      const fieldMapping = (req.body?.fieldMapping ?? {}) as Partial<DiscoveryFieldMapping>;
      db.saveDiscovery(
        sess.user.username,
        {
          endpoints: endpoints as DiscoveryEndpoints,
          fieldMapping: fieldMapping as DiscoveryFieldMapping,
        },
        'discovery_mapping_edited'
      );
      if (req.body?.verifyAfterSave !== false) {
        await controller.verifyCurrentDiscovery(sess.user.username);
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/discovery/capture-network',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const snippet = typeof req.body?.snippet === 'string' ? req.body.snippet : '';
      const parsed = parseCapturedNetworkRequest(snippet, {
        allowLoopback: controller.allowLoopbackForTest,
      });
      if (!parsed.ok) {
        res.status(400).json({error: parsed.error});
        return;
      }

      const cur = db.getDiscovery();
      const nextEndpoints: DiscoveryEndpoints = {
        ...cur.endpoints,
        [parsed.targetField]: parsed.detectedUrl,
      };
      db.saveDiscovery(
        sess.user.username,
        {
          endpoints: nextEndpoints,
          capturedRequestNotes: parsed.sanitizedNote,
        },
        'discovery_network_captured'
      );
      if (parsed.targetField === 'totalsUrl' || parsed.targetField === 'roundUrl') {
        await controller.verifyCurrentDiscovery(sess.user.username);
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/discovery/house-totals',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const valid = validateExternalUrl(rawUrl, {
        allowLoopback: controller.allowLoopbackForTest,
      });
      if (!valid.ok) {
        res.status(400).json({error: valid.error});
        return;
      }

      const cur = db.getDiscovery();
      db.saveDiscovery(
        sess.user.username,
        {
          houseOnlyTotalsUrl: valid.url.toString(),
          endpoints: {...cur.endpoints, totalsUrl: valid.url.toString()},
        },
        'discovery_house_totals_set'
      );
      await controller.verifyCurrentDiscovery(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  // Step 4 & 5: Bet Limit Presets & Strategy / Risk Settings
  router.post(
    '/settings/preset',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.saveSettingsBundle(sess.user.username, {
        betLimitPreset: req.body?.betLimitPreset as BetLimitPreset,
        betLimit:
          req.body?.betLimit !== undefined ? Number(req.body.betLimit) : undefined,
      });
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      db.logAudit(
        sess.user.username,
        'preset_saved',
        'settings',
        `Bet limit set to ${outcome.bundle.betLimitPreset} (${outcome.bundle.betLimit})`
      );
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/settings',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.saveSettingsBundle(sess.user.username, {
        settings: req.body?.settings ?? req.body,
      });
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/settings/reset',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      db.resetSafeDefaults(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  // Step 6: Self-Test & Test Entry
  router.post(
    '/selftest',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      await controller.runFullSelfTest(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/test-entry',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const side = req.body?.side;
      if (side !== 'Dragon' && side !== 'Tiger' && side !== 'Tie') {
        res.status(400).json({error: 'Side must be Dragon, Tiger, or Tie.'});
        return;
      }
      const outcome = await controller.sendTestEntry(sess.user.username, {
        side,
        amount: Number(req.body?.amount ?? 0),
        confirmed: Boolean(req.body?.confirmed),
      });
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error, outcome, state});
        return;
      }
      res.json({outcome, state});
    }
  );

  // Step 7: Bot Controls (Start is gated behind Steps 1-6 OK)
  router.post(
    '/bot/auto-connect',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = await controller.autoConnect(sess.user.username);
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error, state});
        return;
      }
      res.json(state);
    }
  );

  router.post(
    '/bot/quick-start',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const siteUrl =
        typeof req.body?.siteUrl === 'string' && req.body.siteUrl.trim()
          ? req.body.siteUrl.trim()
          : db.getConnectionPublic().siteUrl;
      const betLimitPreset = req.body?.betLimitPreset as BetLimitPreset | undefined;
      const liveAutoBet = req.body?.liveAutoBet === true;

      const outcome = await controller.quickStartWithWebsite(
        sess.user.username,
        {
          siteUrl,
          customerUsername: sess.user.username,
          betLimitPreset,
          liveAutoBet,
        },
        getDeployCtx(req)
      );
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      if (!outcome.ok) {
        res.status(400).json({
          error: outcome.error,
          blockingStep: outcome.blockingStep,
          state,
        });
        return;
      }
      res.json(state);
    }
  );

  router.post(
    '/bot/start',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = controller.startBot(sess.user.username, getDeployCtx(req));
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      if (!outcome.ok) {
        res.status(400).json({
          error: outcome.error,
          blockingStep: outcome.blockingStep,
          state,
        });
        return;
      }
      res.json(state);
    }
  );

  router.post(
    '/bot/stop',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      controller.stopBot(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/bot/kill',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      controller.killBot(sess.user.username);
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/bot/dry-run',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      controller.setDryRun(sess.user.username, Boolean(req.body?.dryRun));
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/bot/override',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      controller.setManualOverride(sess.user.username, Boolean(req.body?.manualOverride));
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.post(
    '/steps/:step/test',
    requireAuth(['master_admin', 'operator']),
    async (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const stepNum = Number(req.params.step);
      if (!Number.isInteger(stepNum) || stepNum < 1 || stepNum > 9) {
        res.status(400).json({error: 'Step number must be between 1 and 9.'});
        return;
      }
      const tested = await controller.testStep(stepNum, sess.user.username, getDeployCtx(req));
      const state = controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req));
      res.json({tested, state});
    }
  );

  // Step 8: Backup & Export
  router.get(
    '/export/settings',
    requireAuth(['master_admin', 'operator', 'auditor']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const payload = db.exportSettingsJson();
      db.logAudit(sess.user.username, 'settings_exported', 'backup', 'Exported settings JSON (secrets excluded)');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="setup-settings.json"');
      res.send(JSON.stringify(payload, null, 2));
    }
  );

  router.post(
    '/import/settings',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.importSettingsJson(sess.user.username, req.body?.payload ?? req.body);
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  router.get(
    '/export/audit.csv',
    requireAuth(['master_admin', 'operator', 'auditor']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      db.logAudit(sess.user.username, 'audit_csv_exported', 'backup', 'Downloaded setup audit CSV');
      const csv = db.exportAuditCsv();
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="setup-audit-log.csv"');
      res.send(csv);
    }
  );

  router.post(
    '/backup',
    requireAuth(['master_admin', 'operator']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      db.createDbBackup(sess.user.username);
      res.status(201).json(
        controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req))
      );
    }
  );

  router.post(
    '/backup/:id/restore',
    requireAuth(['master_admin']),
    (req: Request & {setupSession?: SessionRecord | null}, res) => {
      const sess = req.setupSession!;
      const outcome = db.restoreDbBackup(sess.user.username, String(req.params.id));
      if (!outcome.ok) {
        res.status(400).json({error: outcome.error});
        return;
      }
      res.json(controller.buildBootstrapState(sess.user, sess.csrfToken, getDeployCtx(req)));
    }
  );

  return {router, db, controller, setSocketReady};
}
