import fs from 'node:fs';
import path from 'node:path';
import type {Server as SocketIOServer} from 'socket.io';
import {
  getAutoPersistedKeyDriver,
  getEncryptionKeyStatus,
  initializeAutoEncryptionKeySync,
  isCloudRunRuntime,
  isPersistentEncryptionConfigured,
  tryDecodeExact32ByteKey,
  validateExternalUrl,
} from './crypto.ts';
import type {SetupDatabase} from './database.ts';
import type {LiveExposurePayload} from '../agent/exposureRelay.ts';
import {
  pollLiveSnapshotOnce,
  runReadOnlyAutoDiscovery,
  verifyEndpointsReadOnly,
} from './discovery.ts';
import type {
  BetLimitPreset,
  DeploymentHealthCheckItem,
  LiveStatusStripState,
  SelfTestItemResult,
  SelfTestReport,
  SetupBootstrapState,
  SetupStrategyRiskSettings,
  SetupUserPublic,
  StepSummary,
} from './types.ts';

export function capBetByLimit(
  rawAmount: number,
  betLimit: number,
  isTie = false,
  maxTieBet = betLimit
): number {
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) return 0;
  if (!Number.isFinite(betLimit) || betLimit <= 0) return 0;
  if (isTie) {
    const tieCap = Number.isFinite(maxTieBet) && maxTieBet >= 0 ? Math.min(betLimit, maxTieBet) : betLimit;
    return Math.max(0, Math.min(rawAmount, tieCap));
  }
  return Math.max(0, Math.min(rawAmount, betLimit));
}

export function computeCappedStrategyDecision(input: {
  dragonTotal: number;
  tigerTotal: number;
  tieTotal: number;
  timer: number | null;
  settings: SetupStrategyRiskSettings;
  betLimit: number;
}): {side: 'Dragon' | 'Tiger' | 'Tie' | null; amount: number; reason: string} {
  const {dragonTotal, tigerTotal, tieTotal, timer, settings, betLimit} = input;
  if (timer !== null && timer > settings.lastNSeconds) {
    return {side: null, amount: 0, reason: `Waiting for last ${settings.lastNSeconds}s window (timer=${timer}s).`};
  }

  const diff = Math.abs(dragonTotal - tigerTotal);
  if (diff === 0) {
    if (settings.tieBetOnEqual && settings.tieBetAmount > 0) {
      const capped = capBetByLimit(settings.tieBetAmount, betLimit, true, settings.maxTieBet);
      return {
        side: capped > 0 ? 'Tie' : null,
        amount: capped,
        reason: `Dragon and Tiger equal (${dragonTotal}); Tie bet capped at ${capped}.`,
      };
    }
    return {side: null, amount: 0, reason: 'Dragon and Tiger pools are equal.'};
  }

  if (settings.strategy === 'lowest') {
    if (diff < settings.threshold) {
      return {
        side: null,
        amount: 0,
        reason: `Pool difference (${diff}) is below threshold (${settings.threshold}).`,
      };
    }
    const side = dragonTotal < tigerTotal ? 'Dragon' : 'Tiger';
    const capped = capBetByLimit(diff, betLimit, false, settings.maxTieBet);
    return {
      side,
      amount: capped,
      reason: `Lowest Strategy: ${side} by min(${diff}, ${betLimit}) = ${capped}.`,
    };
  }

  // Exposure strategy: check worst-case house exposure across outcomes
  const payoutD = settings.payoutDragon;
  const payoutT = settings.payoutTiger;
  const dExposure = dragonTotal * (1 + payoutD) - (dragonTotal + tigerTotal + tieTotal);
  const tExposure = tigerTotal * (1 + payoutT) - (dragonTotal + tigerTotal + tieTotal);
  const maxExp = Math.max(dExposure, tExposure);
  if (maxExp < settings.exposureThreshold) {
    return {
      side: null,
      amount: 0,
      reason: `Max exposure (${maxExp.toFixed(0)}) is below threshold (${settings.exposureThreshold}).`,
    };
  }

  const side = dExposure > tExposure ? 'Tiger' : 'Dragon';
  const capped = capBetByLimit(diff, betLimit, false, settings.maxTieBet);
  return {
    side,
    amount: capped,
    reason: `Exposure Strategy: hedge ${side} by min(${diff}, ${betLimit}) = ${capped}.`,
  };
}

export interface DeploymentContext {
  isHttps: boolean;
  allowedOriginsConfigured: boolean;
  allowedOriginSummary: string;
  sessionSecureCookie: boolean;
  rateLimitingActive: boolean;
  webSocketReady: boolean;
  backendVersion: string;
}

export function checkPersistentDiskWritable(diskDir: string): {ok: boolean; error?: string} {
  const checkFile = path.join(diskDir, '.disk-check');
  const marker = `disk-check:${process.pid}:${Date.now()}`;
  try {
    fs.mkdirSync(diskDir, {recursive: true});
    fs.writeFileSync(checkFile, marker, 'utf8');
    const readBack = fs.readFileSync(checkFile, 'utf8');
    if (readBack !== marker) {
      return {ok: false, error: 'Disk check read-back content mismatch.'};
    }
    try {
      fs.unlinkSync(checkFile);
    } catch {
      // Write and read succeeded; ignore cleanup error
    }
    return {ok: true};
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export class SetupBotController {
  readonly db: SetupDatabase;
  readonly allowLoopbackForTest: boolean;
  readonly persistentDiskDir: string;
  private diskCheckFailed = false;
  private io: SocketIOServer | null = null;
  private lastSelfTest: SelfTestReport | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private tickInFlight = false;
  private roundEntriesCount = new Map<string, number>();
  private dailyLossAccumulated = 0;
  private lastLiveSampleAt = 0;
  private siteAuthToken = '';
  private siteCookie = '';
  private externalExposureProvider: (() => LiveExposurePayload) | null = null;

  private liveStrip: LiveStatusStripState = {
    connection: 'disconnected',
    roundId: '-',
    timer: null,
    dragonTotal: null,
    tigerTotal: null,
    tieTotal: null,
    balance: null,
    running: false,
    dryRun: true,
    manualOverride: false,
    killed: false,
    lastError: '',
    blockedReason: 'Complete Steps 1-6 before starting.',
    updatedAt: new Date().toISOString(),
  };

  private mysqlHealth: {
    configured: boolean;
    connected: boolean;
    migrationsApplied: boolean;
    error: string;
  } = {
    configured: Boolean(process.env.MYSQL_URL?.trim()),
    connected: false,
    migrationsApplied: false,
    error: '',
  };

  constructor(
    db: SetupDatabase,
    opts?: {allowLoopbackForTest?: boolean; workspaceRoot?: string; persistentDiskDir?: string}
  ) {
    this.db = db;
    this.allowLoopbackForTest = Boolean(opts?.allowLoopbackForTest);
    this.persistentDiskDir = path.resolve(
      opts?.persistentDiskDir || path.join(opts?.workspaceRoot || process.cwd(), '.agent-data')
    );
    const conn = this.db.getConnectionPublic();
    this.liveStrip.connection = conn.status;
  }

  verifyPersistentDiskAtStartup(): boolean {
    if (process.env.RENDER_DISK_MOUNTED !== 'true') {
      this.diskCheckFailed = false;
      return true;
    }
    const res = checkPersistentDiskWritable(this.persistentDiskDir);
    if (!res.ok) {
      this.diskCheckFailed = true;
      console.warn('[DATA WARNING] Persistent disk not writable at .agent-data');
      return false;
    }
    this.diskCheckFailed = false;
    return true;
  }

  setMysqlHealth(health: {
    configured: boolean;
    connected: boolean;
    migrationsApplied: boolean;
    error?: string;
  }): void {
    this.mysqlHealth = {
      configured: health.configured,
      connected: health.connected,
      migrationsApplied: health.migrationsApplied,
      error: health.error ?? '',
    };
  }

  attachSocketServer(io: SocketIOServer): void {
    this.io = io;
  }

  setExternalExposureProvider(provider: () => LiveExposurePayload): void {
    this.externalExposureProvider = provider;
  }

  private getFreshExternalExposure(): LiveExposurePayload | null {
    const payload = this.externalExposureProvider?.();
    if (!payload || !payload.ok || !payload.hasTotals || payload.stale) return null;
    if (payload.dragonTotal === null || payload.tigerTotal === null) return null;
    return payload;
  }

  onExternalExposurePushed(payload: LiveExposurePayload): void {
    if (!payload.ok || !payload.hasTotals || payload.dragonTotal === null || payload.tigerTotal === null) {
      return;
    }
    this.liveStrip.roundId = payload.roundId || 'LIVE';
    this.liveStrip.timer = payload.timer;
    this.liveStrip.dragonTotal = payload.dragonTotal;
    this.liveStrip.tigerTotal = payload.tigerTotal;
    this.liveStrip.tieTotal = payload.tieTotal;
    this.lastLiveSampleAt = payload.ts ?? Date.now();
    if (this.liveStrip.connection === 'error' || this.liveStrip.connection === 'disconnected') {
      this.liveStrip.connection = 'connected';
    }
    if (/HTTP 403|Cloudflare\/WAF|datacenter IP|Totals unavailable|Awaiting real pool totals/i.test(this.liveStrip.lastError)) {
      this.liveStrip.lastError = '';
    }
    this.emitLiveUpdate();
  }

  private emitLiveUpdate(): void {
    this.liveStrip.updatedAt = new Date().toISOString();
    this.io?.emit('setup:live_strip', this.liveStrip);
  }

  getLiveStrip(): LiveStatusStripState {
    const strip = {...this.liveStrip};
    const ext = this.getFreshExternalExposure();
    if (ext && (strip.dragonTotal === null || strip.tigerTotal === null)) {
      strip.roundId = ext.roundId || strip.roundId;
      strip.timer = ext.timer;
      strip.dragonTotal = ext.dragonTotal;
      strip.tigerTotal = ext.tigerTotal;
      strip.tieTotal = ext.tieTotal;
      if (strip.connection !== 'connected') {
        strip.connection = 'connected';
      }
      if (/HTTP 403|Cloudflare\/WAF|datacenter IP|Totals unavailable|Awaiting real pool totals/i.test(strip.lastError)) {
        strip.lastError = '';
      }
    }
    return strip;
  }

  getLastSelfTest(): SelfTestReport | null {
    return this.lastSelfTest;
  }

  private hasStepConfirmedInAudit(actions: string[]): boolean {
    const logs = this.db.listAuditLog(400);
    return logs.some((row) => actions.includes(row.action));
  }

  evaluateSteps(
    authenticated: boolean,
    deploymentHealth: DeploymentHealthCheckItem[]
  ): {
    steps: StepSummary[];
    completedCount: number;
    startAllowed: boolean;
    blockingStep: number | null;
    blockingReason: string | null;
  } {
    const needsMaster = this.db.needsMasterAdmin();
    const conn = this.db.getConnectionPublic();
    const discovery = this.db.getDiscovery();
    const bundle = this.db.getSettingsBundle();
    const backups = this.db.listBackups();
    const auditLogs = this.db.listAuditLog(200);

    const step1: StepSummary = needsMaster
      ? {
          step: 1,
          key: 'login',
          title: 'Login and Admin',
          status: 'not_started',
          reason: 'Create your Master Admin account first.',
        }
      : authenticated
        ? {
            step: 1,
            key: 'login',
            title: 'Login and Admin',
            status: 'ok',
            reason: 'Authenticated and session active.',
          }
        : {
            step: 1,
            key: 'login',
            title: 'Login and Admin',
            status: 'pending',
            reason: 'Sign in with Master Admin or Operator credentials.',
          };

    const extExposure = this.getFreshExternalExposure();

    const step2: StepSummary =
      conn.status === 'connected'
        ? {
            step: 2,
            key: 'connection',
            title: 'Website Connection',
            status: 'ok',
            reason: `Connected to ${conn.siteUrl}.`,
          }
        : extExposure
          ? {
              step: 2,
              key: 'connection',
              title: 'Website Connection',
              status: 'ok',
              reason: `Connected via Exposure Relay API (${conn.siteUrl || 'Browser Bridge'}).`,
            }
          : conn.status === 'error'
            ? {
                step: 2,
                key: 'connection',
                title: 'Website Connection',
                status: 'failed',
                reason: conn.lastError || 'Connection test failed.',
              }
            : {
                step: 2,
                key: 'connection',
                title: 'Website Connection',
                status: 'not_started',
                reason: 'Enter website URL and house credentials, then Connect or Test connection.',
              };

    const step3: StepSummary =
      discovery.verified && discovery.totalsAvailable
        ? {
            step: 3,
            key: 'discovery',
            title: 'Auto Integration (Read-Only)',
            status: 'ok',
            reason: 'Read-only endpoints mapped and verified across 5 polls.',
          }
        : extExposure
          ? {
              step: 3,
              key: 'discovery',
              title: 'Auto Integration (Read-Only)',
              status: 'ok',
              reason: `Live pool totals verified via Exposure Relay API (${extExposure.roundId || 'LIVE'}).`,
            }
          : discovery.pollSamples.length > 0 || (discovery.siteUrl && discovery.blockedReason)
            ? {
                step: 3,
                key: 'discovery',
                title: 'Auto Integration (Read-Only)',
                status: discovery.totalsAvailable ? 'pending' : 'failed',
                reason: discovery.blockedReason || 'Discovery verification did not pass.',
              }
            : {
                step: 3,
                key: 'discovery',
                title: 'Auto Integration (Read-Only)',
                status: 'not_started',
                reason: 'Run Auto-detect API or paste a request from your browser Network tab.',
              };

    const limitConfirmed =
      bundle.updatedBy !== 'system' ||
      this.hasStepConfirmedInAudit(['preset_saved', 'settings_saved', 'settings_imported']);
    const step4: StepSummary = limitConfirmed
      ? {
          step: 4,
          key: 'bet_limit',
          title: 'Bet Limit Presets',
          status: 'ok',
          reason: `Preset ${bundle.betLimitPreset} (${bundle.betLimit}) active.${bundle.dailyLossWarning ? ' Daily loss warning shown.' : ''}`,
        }
      : {
          step: 4,
          key: 'bet_limit',
          title: 'Bet Limit Presets',
          status: 'not_started',
          reason: 'Select and save a Bet Limit preset (200 to 10000 or Custom).',
        };

    const strategyConfirmed =
      bundle.updatedBy !== 'system' ||
      this.hasStepConfirmedInAudit([
        'settings_saved',
        'settings_reset_defaults',
        'settings_imported',
      ]);
    const step5: StepSummary = strategyConfirmed
      ? {
          step: 5,
          key: 'strategy_risk',
          title: 'Strategy & Risk Settings',
          status: 'ok',
          reason: `${bundle.settings.strategy === 'lowest' ? 'Lowest' : 'Exposure'} strategy, threshold ${bundle.settings.threshold}, max daily loss ${bundle.settings.maxDailyLoss}.`,
        }
      : {
          step: 5,
          key: 'strategy_risk',
          title: 'Strategy & Risk Settings',
          status: 'not_started',
          reason: 'Save or reset strategy and risk guardrails.',
        };

    const step6: StepSummary = this.lastSelfTest
      ? {
          step: 6,
          key: 'self_test',
          title: 'Test & Dry Run',
          status: this.lastSelfTest.overall,
          reason:
            this.lastSelfTest.overall === 'ok'
              ? `Self-test passed (${this.lastSelfTest.items.length} checks, 0 bets placed).`
              : 'One or more self-test checks failed. Review details below.',
        }
      : {
          step: 6,
          key: 'self_test',
          title: 'Test & Dry Run',
          status: 'not_started',
          reason: 'Run full self-test before starting the bot.',
        };

    const prerequisiteSteps = [step1, step2, step3, step4, step5, step6];
    const firstBlocker = prerequisiteSteps.find((s) => s.status !== 'ok') ?? null;
    const startAllowed = firstBlocker === null;

    const step7: StepSummary = this.liveStrip.killed
      ? {
          step: 7,
          key: 'control',
          title: 'Start & Control',
          status: 'failed',
          reason: 'KILL BOT activated. Clear/reset by clicking Auto Connect or Start Bot once ready.',
        }
      : this.liveStrip.running
        ? {
            step: 7,
            key: 'control',
            title: 'Start & Control',
            status: 'ok',
            reason: `Bot running in ${this.liveStrip.dryRun ? 'Dry Run' : 'Live'} mode.`,
          }
        : startAllowed
          ? {
              step: 7,
              key: 'control',
              title: 'Start & Control',
              status: 'ok',
              reason: 'Ready to start.',
            }
          : authenticated
            ? {
                step: 7,
                key: 'control',
                title: 'Start & Control',
                status: 'pending',
                reason: `Blocked at Step ${firstBlocker.step} (${firstBlocker.title}): ${firstBlocker.reason}`,
              }
            : {
                step: 7,
                key: 'control',
                title: 'Start & Control',
                status: 'not_started',
                reason: `Sign in at Step 1 to unlock Bot Control (${firstBlocker.reason})`,
              };

    const hasExportOrBackup =
      backups.length > 0 ||
      auditLogs.some((a) =>
        ['db_backup_created', 'settings_exported', 'audit_csv_exported', 'settings_imported'].includes(
          a.action
        )
      );
    const step8: StepSummary = hasExportOrBackup
      ? {
          step: 8,
          key: 'backup',
          title: 'Backup & Export',
          status: 'ok',
          reason: `${backups.length} DB backup(s) stored.`,
        }
      : {
          step: 8,
          key: 'backup',
          title: 'Backup & Export',
          status: 'not_started',
          reason: 'Export settings JSON, download audit CSV, or create a DB backup.',
        };

    const hasDeployFailure = deploymentHealth.some((h) => h.status === 'failed');
    const hasDeployPending = deploymentHealth.some((h) => h.status === 'pending');
    const step9: StepSummary = hasDeployFailure
      ? {
          step: 9,
          key: 'deployment',
          title: 'Deployment Health',
          status: 'failed',
          reason: 'A deployment security check failed.',
        }
      : hasDeployPending
        ? {
            step: 9,
            key: 'deployment',
            title: 'Deployment Health',
            status: 'pending',
            reason: 'Some production deployment checks are Pending (see instructions).',
          }
        : {
            step: 9,
            key: 'deployment',
            title: 'Deployment Health',
            status: 'ok',
            reason: 'All deployment health checks are green.',
          };

    const steps = [step1, step2, step3, step4, step5, step6, step7, step8, step9];
    const completedCount = steps.filter((s) => s.status === 'ok').length;
    this.liveStrip.blockedReason = firstBlocker
      ? `Step ${firstBlocker.step} (${firstBlocker.title}): ${firstBlocker.reason}`
      : null;

    return {
      steps,
      completedCount,
      startAllowed,
      blockingStep: firstBlocker ? firstBlocker.step : null,
      blockingReason: firstBlocker ? firstBlocker.reason : null,
    };
  }

  getDeploymentHealth(ctx: DeploymentContext): DeploymentHealthCheckItem[] {
    const dbOk = this.db.ping();
    const mysqlConfigured = Boolean(process.env.MYSQL_URL?.trim()) || this.mysqlHealth.configured;
    const mysqlOk = this.mysqlHealth.connected && this.mysqlHealth.migrationsApplied;
    const isCloudRun = isCloudRunRuntime();
    const sqliteFileOnCloudRun = isCloudRun && !mysqlOk && this.db.dbPath !== ':memory:';
    const rawEnvKey = (process.env.SETUP_ENCRYPTION_KEY ?? '').trim();
    const hasInvalidEnvKey = Boolean(rawEnvKey) && !tryDecodeExact32ByteKey(rawEnvKey);

    // Auto-persist into writable SQLite app_secrets whenever SETUP_ENCRYPTION_KEY is empty OR invalid.
    if (dbOk && this.db.dbPath !== ':memory:') {
      const initialStatus = getEncryptionKeyStatus();
      if (initialStatus !== 'env-strong' || hasInvalidEnvKey) {
        initializeAutoEncryptionKeySync(this.db.sqlDriver, process.env, true);
      }
    }

    const keyStatus = getEncryptionKeyStatus();
    const persistentKey = isPersistentEncryptionConfigured();
    const persistedDriver = getAutoPersistedKeyDriver();

    let encryptionBadgeStatus: 'ok' | 'failed' | 'pending' = 'pending';
    let encryptionDetail = '';
    let encryptionInstruction: string | undefined;

    const invalidKeyWarning =
      'SETUP_ENCRYPTION_KEY galat format mein hai aur ignore ki gayi; AI Studio Secrets se ise hata dein.';

    if (hasInvalidEnvKey && persistedDriver) {
      encryptionBadgeStatus = 'ok';
      encryptionDetail = `Status: auto-persistent — 32-byte key auto-generated and saved in ${persistedDriver === 'mysql' ? 'MySQL' : 'SQLite'} app_secrets table.`;
      encryptionInstruction = invalidKeyWarning;
    } else {
      switch (keyStatus) {
        case 'env-strong':
          encryptionBadgeStatus = 'ok';
          encryptionDetail =
            'Status: env-strong — 32-byte key (64-hex or base64) active from SETUP_ENCRYPTION_KEY environment variable.';
          break;
        case 'auto-persistent':
          encryptionBadgeStatus = 'ok';
          encryptionDetail = `Status: auto-persistent — 32-byte key auto-generated and saved in ${persistedDriver === 'mysql' ? 'MySQL' : 'SQLite'} app_secrets table.`;
          if (hasInvalidEnvKey) {
            encryptionInstruction = invalidKeyWarning;
          } else if (sqliteFileOnCloudRun && persistedDriver !== 'mysql') {
            encryptionInstruction =
              'पीली चेतावनी: Cloud Run पर SQLite फ़ाइल रीस्टार्ट पर मिट सकती है; स्थायी key और डेटा के लिए MYSQL_URL जोड़ें।';
          }
          break;
        case 'derived-weak':
        case 'ephemeral':
          encryptionBadgeStatus = 'failed';
          encryptionDetail =
            'Status: ephemeral — database unavailable, using temporary in-memory key (secrets will reset on restart).';
          encryptionInstruction = hasInvalidEnvKey
            ? invalidKeyWarning
            : 'ठीक कैसे करें: लिखने योग्य .agent-data डेटाबेस सुनिश्चित करें या 64 hex / 32-byte base64 की SETUP_ENCRYPTION_KEY सेट करें।';
          break;
        case 'dev':
        default:
          encryptionBadgeStatus = 'pending';
          encryptionDetail =
            'Status: dev — development per-boot ephemeral key active (not persistent across restarts).';
          encryptionInstruction = hasInvalidEnvKey
            ? invalidKeyWarning
            : 'ठीक कैसे करें: SETUP_ENCRYPTION_KEY खाली रखकर लिखने योग्य SQLite DB (.agent-data/setup-center.db) इस्तेमाल करें या 64 hex / 32-byte base64 key सेट करें।';
          break;
      }
    }

    const sqliteStatus = !dbOk
      ? 'failed'
      : sqliteFileOnCloudRun
        ? 'pending'
        : 'ok';
    const sqliteDetail = !dbOk
      ? 'SQLite health query failed.'
      : sqliteFileOnCloudRun
        ? `Connected (${path.basename(this.db.dbPath)}), migration ${this.db.getMigrationName()} applied — Cloud Run पर रीस्टार्ट से SQLite फ़ाइल मिट सकती है।`
        : `Connected (${this.db.dbPath === ':memory:' ? 'in-memory' : path.basename(this.db.dbPath)}), migration ${this.db.getMigrationName()} applied.`;
    const sqliteInstruction = sqliteFileOnCloudRun
      ? 'चेतावनी: Cloud Run कंटेनर रीस्टार्ट होने पर लोकल SQLite फ़ाइल मिट सकती है। स्थायी स्टोरेज के लिए MYSQL_URL सेट करें।'
      : undefined;

    const mysqlOptionalOk = !mysqlConfigured && dbOk && !sqliteFileOnCloudRun;
    const mysqlStatus: 'ok' | 'pending' = mysqlOk || mysqlOptionalOk ? 'ok' : 'pending';
    const mysqlDetail = !mysqlConfigured
      ? mysqlOptionalOk
        ? 'Optional: MYSQL_URL not configured (using active embedded SQLite database).'
        : sqliteFileOnCloudRun
          ? 'MYSQL_URL is not configured (Cloud Run SQLite is ephemeral across restarts).'
          : 'MYSQL_URL is not configured.'
      : mysqlOk
        ? 'MySQL connected; schema_migrations and app_secrets verified.'
        : `${this.mysqlHealth.error || 'MySQL connection failed'} (using SQLite local database fallback).`;
    const mysqlInstruction =
      mysqlOk || mysqlOptionalOk
        ? undefined
        : 'Set MYSQL_URL in your server environment to use persistent external MySQL.';

    const wildcardOriginBlocked = !ctx.allowedOriginsConfigured && ctx.allowedOriginSummary === '*';

    return [
      {
        key: 'https',
        label: 'HTTPS Transport',
        status: ctx.isHttps ? 'ok' : 'pending',
        detail: ctx.isHttps
          ? 'Request arrived over HTTPS.'
          : 'Plain HTTP detected (expected on local development; HTTPS required for production).',
        instruction: ctx.isHttps
          ? undefined
          : 'Terminate TLS/HTTPS at your reverse proxy or Cloud Run domain before live deployment.',
      },
      {
        key: 'database_sqlite',
        label: 'Active SQLite Database',
        status: sqliteStatus,
        detail: sqliteDetail,
        instruction: sqliteInstruction,
      },
      {
        key: 'database_mysql',
        label: 'External MySQL Database',
        status: mysqlStatus,
        detail: mysqlDetail,
        instruction: mysqlInstruction,
      },
      {
        key: 'encryption_key',
        label: 'Encryption key',
        status: encryptionBadgeStatus,
        detail: `${encryptionDetail}${persistentKey ? '' : ' (not persistent)'}`,
        instruction: encryptionInstruction,
      },
      {
        key: 'backend_version',
        label: 'Backend Version',
        status: 'ok',
        detail: `Node ${process.version} • App v${ctx.backendVersion}`,
      },
      {
        key: 'allowed_origin',
        label: 'Allowed Origins (CORS / CSRF)',
        status: wildcardOriginBlocked ? 'pending' : 'ok',
        detail: ctx.allowedOriginsConfigured
          ? `Configured: ${ctx.allowedOriginSummary}`
          : wildcardOriginBlocked
            ? 'Wildcard "*" is ignored for security; only same-origin requests are accepted.'
            : 'Strict same-origin mode active (cross-origin requests blocked; ALLOWED_AGENT_ORIGINS is optional).',
        instruction: ctx.allowedOriginsConfigured
          ? undefined
          : wildcardOriginBlocked
            ? 'Set ALLOWED_AGENT_ORIGINS to explicit HTTPS origins (not "*") or leave unset for same-origin mode.'
            : undefined,
      },
      {
        key: 'session_security',
        label: 'Session & Cookie Security',
        status: ctx.sessionSecureCookie ? 'ok' : 'pending',
        detail: ctx.sessionSecureCookie
          ? 'HttpOnly, Secure, SameSite=None, Partitioned cookies + CSRF token validation active.'
          : 'HttpOnly cookie + CSRF token validation active; Secure flag waiting for HTTPS.',
        instruction: ctx.sessionSecureCookie
          ? undefined
          : 'Cookies automatically upgrade to Secure + SameSite=None + Partitioned behind HTTPS.',
      },
      {
        key: 'rate_limiting',
        label: 'API Rate Limiting',
        status: ctx.rateLimitingActive ? 'ok' : 'failed',
        detail: ctx.rateLimitingActive
          ? 'Auth & Setup route rate limiters active (with 5-try / 5-min login lockout).'
          : 'Rate limiter disabled.',
      },
      {
        key: 'websocket',
        label: 'WebSocket / Socket.IO Live Stream',
        status: ctx.webSocketReady ? 'ok' : 'pending',
        detail: ctx.webSocketReady
          ? 'Socket.IO server attached for live status updates.'
          : 'Socket.IO server not attached in test/CLI mode.',
        instruction: ctx.webSocketReady
          ? undefined
          : 'Start the HTTP server via node server.ts to enable live Socket.IO transport.',
      },
    ];
  }

  buildBootstrapState(
    user: SetupUserPublic | null,
    csrfToken: string,
    deployCtx: DeploymentContext
  ): SetupBootstrapState {
    const authenticated = Boolean(user);
    const needsMasterAdmin = this.db.needsMasterAdmin();
    const setupTokenRequired = process.env.NODE_ENV === 'production' && needsMasterAdmin;
    const require2fa = (process.env.REQUIRE_2FA ?? '').trim().toLowerCase() !== 'false';
    const aiAvailable = Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY);
    const diskMounted = process.env.RENDER_DISK_MOUNTED === 'true';
    const renderEphemeral = Boolean(process.env.RENDER) && !diskMounted;
    let ephemeralDiskWarning: string | null = null;
    if (authenticated && user?.role === 'master_admin') {
      if (diskMounted) {
        ephemeralDiskWarning = this.diskCheckFailed
          ? '[DATA WARNING] Persistent disk not writable at .agent-data'
          : null;
      } else if (renderEphemeral) {
        ephemeralDiskWarning =
          '[DATA WARNING] Users, passwords and 2FA are stored in SQLite on a temporary disk and will be lost on restart. Add a Render Persistent Disk at /opt/render/project/src/.agent-data and set RENDER_DISK_MOUNTED=true.';
      }
    }
    const deploymentHealth = this.getDeploymentHealth(deployCtx);
    const evalRes = this.evaluateSteps(authenticated, deploymentHealth);

    // Unauthenticated visitors only see minimal auth bootstrap + deployment health metadata
    if (!authenticated) {
      return {
        needsMasterAdmin,
        setupTokenRequired,
        require2fa,
        aiAvailable,
        ephemeralDiskWarning: null,
        authenticated: false,
        user: null,
        csrfToken,
        steps: evalRes.steps,
        completedCount: evalRes.completedCount,
        totalSteps: evalRes.steps.length,
        startAllowed: false,
        blockingStep: 1,
        blockingReason: needsMasterAdmin
          ? 'Create Master Admin first.'
          : 'Please sign in to access Setup Center.',
        connection: {
          siteUrl: '',
          adminLoginUrl: '',
          hasHouseUsername: false,
          hasHousePassword: false,
          hasAdminCredentials: false,
          hasApiKey: false,
          status: 'disconnected',
          lastTestedAt: null,
          lastError: '',
          updatedAt: new Date().toISOString(),
        },
        discovery: this.db.getDiscovery(),
        settingsBundle: this.db.getSettingsBundle(),
        lastSelfTest: this.lastSelfTest,
        liveStrip: this.getLiveStrip(),
        deploymentHealth,
        users: [],
        houseAccounts: [],
        loginHistory: [],
        auditLog: [],
        backups: [],
      };
    }

    return {
      needsMasterAdmin,
      setupTokenRequired,
      require2fa,
      aiAvailable,
      ephemeralDiskWarning,
      authenticated: true,
      user,
      csrfToken,
      steps: evalRes.steps,
      completedCount: evalRes.completedCount,
      totalSteps: evalRes.steps.length,
      startAllowed: evalRes.startAllowed,
      blockingStep: evalRes.blockingStep,
      blockingReason: evalRes.blockingReason,
      connection: this.db.getConnectionPublic(),
      discovery: this.db.getDiscovery(),
      settingsBundle: this.db.getSettingsBundle(),
      lastSelfTest: this.lastSelfTest,
      liveStrip: this.getLiveStrip(),
      deploymentHealth,
      users: user?.role === 'master_admin' ? this.db.listUsers() : [],
      houseAccounts: this.db.listHouseAccounts(),
      loginHistory: this.db.listLoginHistory(30),
      auditLog: this.db.listAuditLog(80),
      backups: this.db.listBackups(),
    };
  }

  // ---------------------------------------------------------------------------
  // Step 2 Actions: Connect / Test / Disconnect (never exposes secrets)
  // ---------------------------------------------------------------------------

  async saveAndTestConnection(
    actor: string,
    input: {
      siteUrl: string;
      houseUsername?: string;
      housePassword?: string;
      adminLoginUrl?: string;
      adminUsername?: string;
      adminPassword?: string;
      apiKey?: string;
      connectNow?: boolean;
    }
  ): Promise<{ok: boolean; connection: ReturnType<SetupDatabase['getConnectionPublic']>; error?: string}> {
    const valid = validateExternalUrl(input.siteUrl, {
      allowLoopback: this.allowLoopbackForTest,
    });
    if (!valid.ok) {
      return {ok: false, connection: this.db.getConnectionPublic(), error: valid.error};
    }

    if (input.adminLoginUrl?.trim()) {
      const adminValid = validateExternalUrl(input.adminLoginUrl, {
        allowLoopback: this.allowLoopbackForTest,
      });
      if (!adminValid.ok) {
        return {
          ok: false,
          connection: this.db.getConnectionPublic(),
          error: `Admin panel URL invalid: ${adminValid.error}`,
        };
      }
    }

    this.db.saveConnection(actor, {
      siteUrl: valid.url.toString(),
      houseUsername: input.houseUsername,
      housePassword: input.housePassword,
      adminLoginUrl: input.adminLoginUrl,
      adminUsername: input.adminUsername,
      adminPassword: input.adminPassword,
      apiKey: input.apiKey,
      status: 'disconnected',
      lastError: '',
    });

    if (input.connectNow === false) {
      return {ok: true, connection: this.db.getConnectionPublic()};
    }

    return this.testSiteConnection(actor);
  }

  async testSiteConnection(actor: string): Promise<{
    ok: boolean;
    connection: ReturnType<SetupDatabase['getConnectionPublic']>;
    error?: string;
  }> {
    const secrets = this.db.getConnectionSecrets();
    if (!secrets.siteUrl) {
      const conn = this.db.updateConnectionStatus('error', 'Website URL is not configured.');
      this.liveStrip.connection = 'error';
      this.liveStrip.lastError = conn.lastError;
      this.emitLiveUpdate();
      return {ok: false, connection: conn, error: conn.lastError};
    }

    const valid = validateExternalUrl(secrets.siteUrl, {
      allowLoopback: this.allowLoopbackForTest,
    });
    if (!valid.ok) {
      const conn = this.db.updateConnectionStatus('error', valid.error);
      this.liveStrip.connection = 'error';
      this.liveStrip.lastError = valid.error;
      this.emitLiveUpdate();
      return {ok: false, connection: conn, error: valid.error};
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      };
      if (secrets.apiKey) {
        headers['X-API-Key'] = secrets.apiKey;
        headers.Authorization = `Bearer ${secrets.apiKey}`;
      }
      const res = await fetch(valid.url.toString(), {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (res.status >= 500 || res.status === 401 || res.status === 403) {
        let msg = `Website responded with HTTP ${res.status}. Check URL or house credentials/API key.`;
        if (res.status === 403) {
          const cfMitigated = (res.headers.get('cf-mitigated') || '').toLowerCase();
          const serverHdr = (res.headers.get('server') || '').toLowerCase();
          const hasCfRay = Boolean(res.headers.get('cf-ray'));
          let bodySample = '';
          try {
            bodySample = (await res.text()).slice(0, 4000).toLowerCase();
          } catch {
            bodySample = '';
          }
          const isWafChallenge =
            cfMitigated.includes('challenge') ||
            hasCfRay ||
            serverHdr.includes('cloudflare') ||
            /cf-browser-verification|just a moment|attention required|cloudflare|captcha|ddos-guard|akamai|incapsula/.test(
              bodySample
            );
          if (isWafChallenge) {
            msg =
              'Website Cloudflare/WAF (HTTP 403) server-side requests ko block kar rahi hai (yeh House ID/API key ki galti nahi hai). Live / Import tab me "गेम साइट खोलें (लिंक टैब)" + Userscript ya Exposure Relay API (/api/exposure/push) use karein.';
          } else if (!secrets.apiKey && !secrets.housePassword) {
            msg =
              'Website responded with HTTP 403 (datacenter IP ya firewall block ho sakta hai). Agar site browser se khulti hai to Live / Import tab me Linked Tab + Userscript ya Exposure Relay API use karein; warna API key/credentials jaanchein.';
          }
        }
        const conn = this.db.updateConnectionStatus('error', msg);
        this.liveStrip.connection = 'error';
        this.liveStrip.lastError = msg;
        this.emitLiveUpdate();
        this.db.logAudit(actor, 'connection_test_failed', 'connection', msg);
        return {ok: false, connection: conn, error: msg};
      }

      const conn = this.db.updateConnectionStatus('connected', '');
      this.liveStrip.connection = 'connected';
      this.liveStrip.lastError = '';
      this.emitLiveUpdate();
      this.db.logAudit(actor, 'connection_test_ok', 'connection', `Reachable HTTP ${res.status}`);
      return {ok: true, connection: conn};
    } catch (err) {
      const msg = `Connection failed: ${err instanceof Error ? err.message : String(err)}`;
      const conn = this.db.updateConnectionStatus('error', msg);
      this.liveStrip.connection = 'error';
      this.liveStrip.lastError = msg;
      this.emitLiveUpdate();
      this.db.logAudit(actor, 'connection_test_failed', 'connection', msg);
      return {ok: false, connection: conn, error: msg};
    } finally {
      clearTimeout(timer);
    }
  }

  disconnectSite(actor: string) {
    this.stopBot(actor, 'Disconnected from website.');
    this.siteAuthToken = '';
    this.siteCookie = '';
    const conn = this.db.disconnectConnection(actor);
    this.liveStrip.connection = 'disconnected';
    this.liveStrip.lastError = '';
    this.emitLiveUpdate();
    return conn;
  }

  private async trySiteLogin(
    loginUrl: string,
    username: string,
    password: string
  ): Promise<boolean> {
    if (!loginUrl || !username || !password) return false;
    const valid = validateExternalUrl(loginUrl, {
      allowLoopback: this.allowLoopbackForTest,
    });
    if (!valid.ok) return false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(valid.url.toString(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({username, customerId: username, password}),
        signal: controller.signal,
      });
      if (!res.ok) return false;
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        this.siteCookie = setCookie.split(';')[0];
      }
      const text = await res.text();
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        const dataObj =
          json.data && typeof json.data === 'object'
            ? (json.data as Record<string, unknown>)
            : null;
        const tok =
          json.token ??
          json.accessToken ??
          json.jwt ??
          dataObj?.token ??
          dataObj?.accessToken;
        if (typeof tok === 'string' && tok.trim()) {
          this.siteAuthToken = tok.trim();
        }
      } catch {
        // Cookie-only login response is also valid
      }
      return Boolean(this.siteAuthToken || this.siteCookie);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Step 3 Actions: Read-Only Auto-Detect & Mapping Verification
  // ---------------------------------------------------------------------------

  async runAutoDiscovery(actor: string, explicitSiteUrl?: string) {
    const conn = this.db.getConnectionSecrets();
    const targetUrl = (explicitSiteUrl || conn.siteUrl || '').trim();
    const discovered = await runReadOnlyAutoDiscovery(targetUrl, {
      allowLoopback: this.allowLoopbackForTest,
      pollIntervalMs: this.allowLoopbackForTest ? 20 : 250,
      secrets: conn,
      siteAuthToken: this.siteAuthToken,
      siteCookie: this.siteCookie,
    });
    const saved = this.db.saveDiscovery(actor, discovered, 'auto_discovery_run');
    return saved;
  }

  async verifyCurrentDiscovery(actor: string) {
    const cur = this.db.getDiscovery();
    const secrets = this.db.getConnectionSecrets();
    const res = await verifyEndpointsReadOnly(cur.endpoints, cur.fieldMapping, {
      allowLoopback: this.allowLoopbackForTest,
      pollIntervalMs: this.allowLoopbackForTest ? 20 : 250,
      secrets,
      siteAuthToken: this.siteAuthToken,
      siteCookie: this.siteCookie,
    });
    return this.db.saveDiscovery(
      actor,
      {
        pollSamples: res.samples,
        verified: res.verified,
        totalsAvailable: res.totalsAvailable,
        blockedReason: res.blockedReason,
      },
      'discovery_verified'
    );
  }

  // ---------------------------------------------------------------------------
  // Step 6: Full Self-Test (NO bet placed) & Test Entry
  // ---------------------------------------------------------------------------

  async runFullSelfTest(actor: string): Promise<SelfTestReport> {
    const items: SelfTestItemResult[] = [];
    const conn = this.db.getConnectionPublic();
    const secrets = this.db.getConnectionSecrets();
    const discovery = this.db.getDiscovery();
    const bundle = this.db.getSettingsBundle();

    items.push({
      key: 'db',
      label: 'Database & Persistence',
      status: this.db.ping() ? 'pass' : 'fail',
      detail: this.db.ping() ? 'SQLite database responsive.' : 'SQLite ping failed.',
    });

    const extExposure = this.getFreshExternalExposure();

    items.push({
      key: 'connection',
      label: 'Website Connection',
      status: conn.status === 'connected' || Boolean(extExposure) ? 'pass' : 'fail',
      detail:
        conn.status === 'connected'
          ? `Connected to ${conn.siteUrl}`
          : extExposure
            ? `Connected via Exposure Relay API (/api/exposure/push)`
            : conn.lastError || 'Website connection is not verified yet (Step 2).',
    });

    // Read-only live poll check (strictly places NO bet)
    let plannedSide: 'Dragon' | 'Tiger' | 'Tie' | null = null;
    let plannedAmount = 0;

    if ((discovery.verified && discovery.totalsAvailable) || extExposure) {
      const snap =
        discovery.verified && discovery.totalsAvailable
          ? await pollLiveSnapshotOnce(discovery, {
              allowLoopback: this.allowLoopbackForTest,
              secrets,
              siteAuthToken: this.siteAuthToken,
              siteCookie: this.siteCookie,
            })
          : {
              ok: true,
              roundId: extExposure!.roundId || 'LIVE',
              timer: extExposure!.timer,
              dragonTotal: extExposure!.dragonTotal,
              tigerTotal: extExposure!.tigerTotal,
              tieTotal: extExposure!.tieTotal,
              balance: null,
            };
      if (snap.ok && snap.dragonTotal !== null && snap.tigerTotal !== null) {
        this.liveStrip.roundId = snap.roundId;
        this.liveStrip.timer = snap.timer;
        this.liveStrip.dragonTotal = snap.dragonTotal;
        this.liveStrip.tigerTotal = snap.tigerTotal;
        this.liveStrip.tieTotal = snap.tieTotal;
        this.liveStrip.balance = snap.balance;
        this.lastLiveSampleAt = Date.now();
        this.emitLiveUpdate();

        items.push({
          key: 'totals_poll',
          label: 'Read-Only Totals Poll',
          status: 'pass',
          detail: `Round ${snap.roundId}: Dragon=${snap.dragonTotal}, Tiger=${snap.tigerTotal}, Tie=${snap.tieTotal ?? 0}`,
        });

        const decision = computeCappedStrategyDecision({
          dragonTotal: snap.dragonTotal,
          tigerTotal: snap.tigerTotal,
          tieTotal: snap.tieTotal ?? 0,
          timer: null,
          settings: bundle.settings,
          betLimit: bundle.betLimit,
        });
        plannedSide = decision.side;
        plannedAmount = decision.amount;

        items.push({
          key: 'cap_check',
          label: 'Bet Limit & Risk Cap',
          status: plannedAmount <= bundle.betLimit ? 'pass' : 'fail',
          detail: `${decision.reason} (Max cap=${bundle.betLimit}, No bet placed)`,
        });

        if (snap.balance !== null && snap.balance < bundle.settings.minBalance) {
          items.push({
            key: 'min_balance',
            label: 'Minimum Balance Guard',
            status: 'fail',
            detail: `Current balance (${snap.balance}) is below minBalance (${bundle.settings.minBalance}).`,
          });
        } else {
          items.push({
            key: 'min_balance',
            label: 'Minimum Balance Guard',
            status: 'pass',
            detail:
              snap.balance !== null
                ? `Balance ${snap.balance} meets minBalance ${bundle.settings.minBalance}.`
                : 'Balance field not returned by totals endpoint; skipped threshold trip.',
          });
        }
      } else {
        items.push({
          key: 'totals_poll',
          label: 'Read-Only Totals Poll',
          status: 'fail',
          detail: snap.error || 'Could not read Dragon/Tiger totals.',
        });
      }
    } else {
      items.push({
        key: 'totals_poll',
        label: 'Read-Only Totals Poll',
        status: 'fail',
        detail: discovery.blockedReason || 'Complete Step 3 Auto Integration first.',
      });
    }

    const overall = items.some((i) => i.status === 'fail')
      ? 'failed'
      : items.some((i) => i.status === 'pending')
        ? 'pending'
        : 'ok';

    const report: SelfTestReport = {
      ranAt: new Date().toISOString(),
      overall,
      items,
      plannedSide,
      plannedAmount,
      betPlaced: false,
    };

    this.lastSelfTest = report;
    this.db.logAudit(actor, 'self_test_ran', 'test', `Self-test ${overall} (0 bets placed)`);
    return report;
  }

  async sendTestEntry(
    actor: string,
    input: {side: 'Dragon' | 'Tiger' | 'Tie'; amount: number; confirmed: boolean}
  ): Promise<{
    ok: boolean;
    dryRun: boolean;
    cappedAmount: number;
    serverResponse: string;
    error?: string;
  }> {
    if (!input.confirmed) {
      return {
        ok: false,
        dryRun: this.liveStrip.dryRun,
        cappedAmount: 0,
        serverResponse: '',
        error: 'Explicit confirmation is required before sending a test entry.',
      };
    }

    const bundle = this.db.getSettingsBundle();
    const capped = capBetByLimit(
      Number(input.amount),
      bundle.betLimit,
      input.side === 'Tie',
      bundle.settings.maxTieBet
    );
    if (capped <= 0) {
      return {
        ok: false,
        dryRun: this.liveStrip.dryRun,
        cappedAmount: 0,
        serverResponse: '',
        error: 'Entry amount must be greater than 0 after applying bet limits.',
      };
    }

    const roundId = this.liveStrip.roundId || 'test-round';
    if (this.liveStrip.dryRun) {
      const msg = `DRY RUN: Simulated ${input.side} entry of ${capped} for round ${roundId} (not sent to external site).`;
      this.db.recordBotEntry({
        roundId,
        side: input.side,
        amount: capped,
        dryRun: true,
        status: 'dry_run_simulated',
        serverResponse: msg,
        createdBy: actor,
      });
      return {ok: true, dryRun: true, cappedAmount: capped, serverResponse: msg};
    }

    const discovery = this.db.getDiscovery();
    const secrets = this.db.getConnectionSecrets();
    if (!discovery.endpoints.betUrl) {
      return {
        ok: false,
        dryRun: false,
        cappedAmount: capped,
        serverResponse: '',
        error: 'No bet endpoint (Step 3) configured for live test entry.',
      };
    }
    const valid = validateExternalUrl(discovery.endpoints.betUrl, {
      allowLoopback: this.allowLoopbackForTest,
    });
    if (!valid.ok) {
      return {
        ok: false,
        dryRun: false,
        cappedAmount: capped,
        serverResponse: '',
        error: valid.error,
      };
    }

    const payload = {
      [discovery.fieldMapping.betSide || 'side']: input.side,
      [discovery.fieldMapping.betAmount || 'amount']: capped,
      roundId,
    };

    const headers: Record<string, string> = {'Content-Type': 'application/json'};
    if (secrets.apiKey) {
      headers['X-API-Key'] = secrets.apiKey;
      headers.Authorization = `Bearer ${secrets.apiKey}`;
    } else if (this.siteAuthToken) {
      headers.Authorization = `Bearer ${this.siteAuthToken}`;
    }
    if (this.siteCookie) {
      headers.Cookie = this.siteCookie;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(valid.url.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const responseText = (await res.text()).slice(0, 800);
      this.db.recordBotEntry({
        roundId,
        side: input.side,
        amount: capped,
        dryRun: false,
        status: res.ok ? `http_${res.status}` : `error_${res.status}`,
        serverResponse: responseText || `HTTP ${res.status}`,
        createdBy: actor,
      });
      return {
        ok: res.ok,
        dryRun: false,
        cappedAmount: capped,
        serverResponse: responseText || `HTTP ${res.status}`,
        error: res.ok ? undefined : `Server returned HTTP ${res.status}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.recordBotEntry({
        roundId,
        side: input.side,
        amount: capped,
        dryRun: false,
        status: 'network_error',
        serverResponse: msg,
        createdBy: actor,
      });
      return {ok: false, dryRun: false, cappedAmount: capped, serverResponse: msg, error: msg};
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Step 7: Auto Connect, Gated Start, Stop, KILL BOT, Manual Override
  // ---------------------------------------------------------------------------

  async autoConnect(actor: string) {
    this.liveStrip.killed = false;
    const connRes = await this.testSiteConnection(actor);
    if (!connRes.ok) return {ok: false, error: connRes.error};
    const disc = await this.runAutoDiscovery(actor);
    if (!disc.verified || !disc.totalsAvailable) {
      return {ok: false, error: disc.blockedReason || 'Auto discovery did not verify.'};
    }
    const test = await this.runFullSelfTest(actor);
    return {ok: test.overall === 'ok', selfTest: test};
  }

  /**
   * 1-step launch using only Website Link + Customer ID & Password (no House ID/password required).
   */
  async quickStartWithWebsite(
    actor: string,
    input: {
      siteUrl: string;
      customerUsername?: string;
      customerPassword?: string;
      betLimitPreset?: BetLimitPreset;
      liveAutoBet?: boolean;
    },
    deployCtx: DeploymentContext
  ): Promise<{
    ok: boolean;
    blockingStep: number | null;
    error?: string;
    started: boolean;
  }> {
    this.liveStrip.killed = false;
    const connRes = await this.saveAndTestConnection(actor, {
      siteUrl: input.siteUrl,
      houseUsername: input.customerUsername,
      housePassword: input.customerPassword,
      connectNow: true,
    });
    if (!connRes.ok && !this.getFreshExternalExposure()) {
      return {
        ok: false,
        blockingStep: 2,
        error: connRes.error || 'Website URL connection failed.',
        started: false,
      };
    }

    if (!this.getFreshExternalExposure()) {
      let disc = await this.runAutoDiscovery(actor, input.siteUrl);
      if (
        (!disc.verified || !disc.totalsAvailable) &&
        disc.endpoints.loginUrl &&
        input.customerUsername &&
        input.customerPassword
      ) {
        const loggedIn = await this.trySiteLogin(
          disc.endpoints.loginUrl,
          input.customerUsername,
          input.customerPassword
        );
        if (loggedIn) {
          disc = await this.runAutoDiscovery(actor, input.siteUrl);
        }
      }

      if (!disc.verified || !disc.totalsAvailable) {
        return {
          ok: false,
          blockingStep: 3,
          error: disc.blockedReason || 'Could not verify totals endpoint on the website.',
          started: false,
        };
      }
    }

    const curBundle = this.db.getSettingsBundle();
    const presetRes = this.db.saveSettingsBundle(actor, {
      betLimitPreset: input.betLimitPreset ?? curBundle.betLimitPreset,
      betLimit:
        input.betLimitPreset && input.betLimitPreset !== 'custom'
          ? undefined
          : curBundle.betLimit,
      settings: curBundle.settings,
    });
    if (!presetRes.ok) {
      return {ok: false, blockingStep: 4, error: presetRes.error, started: false};
    }
    this.db.logAudit(
      actor,
      'preset_saved',
      'settings',
      `Quick Start confirmed preset ${presetRes.bundle.betLimitPreset} (${presetRes.bundle.betLimit})`
    );

    const test = await this.runFullSelfTest(actor);
    if (test.overall !== 'ok') {
      return {
        ok: false,
        blockingStep: 6,
        error: 'Self-test checks did not pass for this website.',
        started: false,
      };
    }

    if (input.liveAutoBet !== undefined) {
      this.setDryRun(actor, !input.liveAutoBet);
    }

    const started = this.startBot(actor, deployCtx);
    if (!started.ok) {
      return {
        ok: false,
        blockingStep: started.blockingStep,
        error: started.error,
        started: false,
      };
    }

    await this.tickBotLoop();
    return {ok: true, blockingStep: null, started: true};
  }

  startBot(
    actor: string,
    deployCtx: DeploymentContext
  ): {ok: true; liveStrip: LiveStatusStripState} | {ok: false; blockingStep: number | null; error: string} {
    const deploymentHealth = this.getDeploymentHealth(deployCtx);
    const evalRes = this.evaluateSteps(true, deploymentHealth);
    if (!evalRes.startAllowed) {
      return {
        ok: false,
        blockingStep: evalRes.blockingStep,
        error: `Cannot start bot. Blocked at Step ${evalRes.blockingStep}: ${evalRes.blockingReason}`,
      };
    }

    this.liveStrip.killed = false;
    this.liveStrip.running = true;
    this.liveStrip.lastError = '';
    this.db.logAudit(
      actor,
      'bot_started',
      'bot',
      `Started bot (${this.liveStrip.dryRun ? 'Dry Run' : 'Live'} mode)`
    );
    this.startPollingLoop();
    this.emitLiveUpdate();
    return {ok: true, liveStrip: this.getLiveStrip()};
  }

  stopBot(actor: string, reason = 'Stopped by operator'): LiveStatusStripState {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.liveStrip.running) {
      this.db.logAudit(actor, 'bot_stopped', 'bot', reason);
    }
    this.liveStrip.running = false;
    this.emitLiveUpdate();
    return this.getLiveStrip();
  }

  killBot(actor: string): LiveStatusStripState {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.liveStrip.running = false;
    this.liveStrip.killed = true;
    this.liveStrip.lastError = 'Emergency KILL BOT engaged.';
    this.db.logAudit(actor, 'bot_killed', 'bot', 'Emergency KILL BOT activated');
    this.emitLiveUpdate();
    return this.getLiveStrip();
  }

  setDryRun(actor: string, dryRun: boolean): LiveStatusStripState {
    this.liveStrip.dryRun = Boolean(dryRun);
    this.db.logAudit(actor, 'dry_run_toggled', 'bot', `Dry Run=${this.liveStrip.dryRun}`);
    this.emitLiveUpdate();
    return this.getLiveStrip();
  }

  setManualOverride(actor: string, enabled: boolean): LiveStatusStripState {
    this.liveStrip.manualOverride = Boolean(enabled);
    this.db.logAudit(
      actor,
      'manual_override_toggled',
      'bot',
      `Manual Override=${this.liveStrip.manualOverride}`
    );
    this.emitLiveUpdate();
    return this.getLiveStrip();
  }

  private startPollingLoop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      // A poll can take up to ~5s; don't stack overlapping ticks every second.
      if (this.tickInFlight) return;
      this.tickInFlight = true;
      void this.tickBotLoop().finally(() => {
        this.tickInFlight = false;
      });
    }, 1000);
  }

  async tickBotLoop(): Promise<void> {
    if (!this.liveStrip.running || this.liveStrip.killed) return;

    const discovery = this.db.getDiscovery();
    const secrets = this.db.getConnectionSecrets();
    const bundle = this.db.getSettingsBundle();
    let snap = await pollLiveSnapshotOnce(discovery, {
      allowLoopback: this.allowLoopbackForTest,
      secrets,
      siteAuthToken: this.siteAuthToken,
      siteCookie: this.siteCookie,
    });
    if (!snap.ok || snap.dragonTotal === null || snap.tigerTotal === null) {
      const extExposure = this.getFreshExternalExposure();
      if (extExposure) {
        snap = {
          ok: true,
          roundId: extExposure.roundId || 'LIVE',
          timer: extExposure.timer,
          dragonTotal: extExposure.dragonTotal,
          tigerTotal: extExposure.tigerTotal,
          tieTotal: extExposure.tieTotal,
          balance: null,
        };
      }
    }
    // STOP / KILL BOT may have been pressed while the poll was in flight.
    if (!this.liveStrip.running || this.liveStrip.killed) return;

    const nowMs = Date.now();
    if (!snap.ok || snap.dragonTotal === null || snap.tigerTotal === null) {
      this.liveStrip.lastError = snap.error || 'Totals unavailable during live poll.';
      if (
        this.lastLiveSampleAt > 0 &&
        nowMs - this.lastLiveSampleAt > bundle.settings.staleDataSeconds * 1000
      ) {
        this.liveStrip.lastError = `Stale data (>${bundle.settings.staleDataSeconds}s) — entries paused.`;
      }
      this.emitLiveUpdate();
      return;
    }

    this.lastLiveSampleAt = nowMs;
    this.liveStrip.roundId = snap.roundId;
    this.liveStrip.timer = snap.timer;
    this.liveStrip.dragonTotal = snap.dragonTotal;
    this.liveStrip.tigerTotal = snap.tigerTotal;
    this.liveStrip.tieTotal = snap.tieTotal;
    this.liveStrip.balance = snap.balance;
    this.liveStrip.lastError = '';

    if (this.liveStrip.manualOverride) {
      this.emitLiveUpdate();
      return;
    }

    if (
      bundle.settings.circuitBreakerEnabled &&
      this.dailyLossAccumulated >= bundle.settings.maxDailyLoss &&
      bundle.settings.maxDailyLoss > 0
    ) {
      this.stopBot('system', 'Circuit breaker: max daily loss reached.');
      this.liveStrip.lastError = 'Circuit breaker tripped: Max Daily Loss reached.';
      this.emitLiveUpdate();
      return;
    }

    if (snap.balance !== null && snap.balance < bundle.settings.minBalance) {
      this.emitLiveUpdate();
      return;
    }

    const roundCount = this.roundEntriesCount.get(snap.roundId) ?? 0;
    if (bundle.settings.duplicateEntryProtection && roundCount >= bundle.settings.maxEntriesPerRound) {
      this.emitLiveUpdate();
      return;
    }

    const decision = computeCappedStrategyDecision({
      dragonTotal: snap.dragonTotal,
      tigerTotal: snap.tigerTotal,
      tieTotal: snap.tieTotal ?? 0,
      timer: snap.timer,
      settings: bundle.settings,
      betLimit: bundle.betLimit,
    });

    if (decision.side && decision.amount > 0) {
      const capped = Math.min(decision.amount, bundle.settings.maxVpPerRound);
      this.roundEntriesCount.set(snap.roundId, roundCount + 1);
      await this.sendTestEntry('bot', {
        side: decision.side,
        amount: capped,
        confirmed: true,
      });
    }

    this.emitLiveUpdate();
  }

  async testStep(
    step: number,
    actor: string,
    deployCtx: DeploymentContext
  ): Promise<{step: number; summary: StepSummary}> {
    if (step === 2) {
      await this.testSiteConnection(actor);
    } else if (step === 3) {
      const disc = this.db.getDiscovery();
      if (disc.siteUrl || disc.endpoints.totalsUrl || disc.houseOnlyTotalsUrl) {
        await this.verifyCurrentDiscovery(actor);
      } else if (this.db.getConnectionPublic().siteUrl) {
        await this.runAutoDiscovery(actor);
      }
    } else if (step === 4) {
      const cur = this.db.getSettingsBundle();
      this.db.saveSettingsBundle(actor, {
        betLimitPreset: cur.betLimitPreset,
        betLimit: cur.betLimit,
      });
      this.db.logAudit(actor, 'preset_saved', 'settings', `Verified preset ${cur.betLimitPreset}`);
    } else if (step === 5) {
      const cur = this.db.getSettingsBundle();
      this.db.saveSettingsBundle(actor, {settings: cur.settings});
    } else if (step === 6) {
      await this.runFullSelfTest(actor);
    }

    const health = this.getDeploymentHealth(deployCtx);
    const evalRes = this.evaluateSteps(true, health);
    const summary = evalRes.steps.find((s) => s.step === step) ?? evalRes.steps[0];
    this.db.logAudit(actor, 'step_tested', 'setup', `Tested Step ${step}: ${summary.status}`);
    return {step, summary};
  }

  dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

export function loadBackendVersion(workspaceRoot: string): string {
  try {
    const pkgPath = path.join(workspaceRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {version?: string};
      return pkg.version || '0.0.0';
    }
  } catch {
    // Ignore
  }
  return '0.0.0';
}
