import {
  normalizeOrigin,
  type DragonTigerEngine,
} from '../engine/DragonTigerEngine.ts';
import type {SimulationSnapshot, TotalsSourceMode} from '../types.ts';
import {
  buildBookmarkletCode,
  buildInstallEndpoint,
  DEFAULT_SITE_ORIGIN,
  detectBrowserKind,
  getBrowserGuidance,
  getSiteValidationError,
  getValidSiteOrigin,
  isRunningInIframe,
} from './AutoSetupCard.ts';
import {openConfirmDialog} from './Dialog.ts';
import {EMITTER_SCRIPT, INTEGRATION_SNIPPET} from './embedKitText.ts';
import {escapeHtml, fmtMoney} from './formatters.ts';
import {
  buildPersonalizedScript,
} from './userscriptPreset.ts';
import {
  buildWizardApiUrl,
  normalizeWizardApiBase,
  probeServerHealth,
  type HealthProbeAttempt,
} from './healthProbe.ts';

export const LIVE_WIZARD_STORAGE_KEY = 'hbb_live_wizard_v1';

export type WizardStepStatus = 'done' | 'pending' | 'warn';

export interface LiveWizardPersistedState {
  siteOrigin: string;
  adminSiteOrigin?: string;
  dryRunRoundsCompleted: number;
  acknowledgedSteps: {
    step2Installed: boolean;
  };
}

export interface WizardStepViewModel {
  step: number;
  title: string;
  status: WizardStepStatus;
  badgeText: string;
  summary: string;
  nextAction: string;
}

export interface PreflightGateResult {
  id: 'fresh_core' | 'bet_controls' | 'dry_run_10' | 'bridge_connected' | 'server_key';
  label: string;
  passed: boolean;
  reason: string;
}

export interface AutoSetupItemView {
  key: string;
  label: string;
  required: boolean;
  found: boolean;
}

export interface LiveWizardEvaluation {
  steps: WizardStepViewModel[];
  completedCount: number;
  preflightGates: PreflightGateResult[];
  preflightPassedCount: number;
  preflightAllPassed: boolean;
  dryRunRounds: number;
  autoSetupItems: AutoSetupItemView[];
  missingRequiredLabels: string[];
  totalsSource: TotalsSourceMode;
  oddsOnlyDetected: boolean;
}

export {buildWizardApiUrl, normalizeWizardApiBase};

export interface LiveSetupWizardOptions {
  engine: DragonTigerEngine;
  lockSiteOrigin: (origin: string) => boolean;
  onSetDryRunGuard: (enabled: boolean) => void;
  apiBase?: string;
  fetchFn?: typeof fetch;
  fetchDeploymentHealth?: () => Promise<unknown>;
  fetchHealthz?: () => Promise<boolean>;
}

export interface LiveSetupWizardController {
  update: (snap: SimulationSnapshot, dryRunGuard: boolean) => void;
  refreshServerHealth: () => Promise<void>;
  dispose: () => void;
}

function defaultPersistedState(): LiveWizardPersistedState {
  return {
    siteOrigin: '',
    adminSiteOrigin: '',
    dryRunRoundsCompleted: 0,
    acknowledgedSteps: {
      step2Installed: false,
    },
  };
}

function sanitizePersistedState(raw: unknown): LiveWizardPersistedState {
  const base = defaultPersistedState();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  const rawOrigin = typeof obj.siteOrigin === 'string' ? obj.siteOrigin : '';
  const validOrigin = getValidSiteOrigin(rawOrigin);
  const rawAdminOrigin = typeof obj.adminSiteOrigin === 'string' ? obj.adminSiteOrigin : '';
  const validAdminOrigin = getValidSiteOrigin(rawAdminOrigin);
  const rawRounds =
    typeof obj.dryRunRoundsCompleted === 'number' && Number.isFinite(obj.dryRunRoundsCompleted)
      ? Math.max(0, Math.min(10000, Math.floor(obj.dryRunRoundsCompleted)))
      : 0;
  const ackRaw =
    obj.acknowledgedSteps && typeof obj.acknowledgedSteps === 'object'
      ? (obj.acknowledgedSteps as Record<string, unknown>)
      : {};
  return {
    siteOrigin: validOrigin,
    adminSiteOrigin: validAdminOrigin,
    dryRunRoundsCompleted: rawRounds,
    acknowledgedSteps: {
      step2Installed: ackRaw.step2Installed === true,
    },
  };
}

export function loadWizardState(
  storage?: Pick<Storage, 'getItem'> | null
): LiveWizardPersistedState {
  const target =
    storage ??
    (typeof window !== 'undefined' && window.localStorage ? window.localStorage : null);
  if (!target) return defaultPersistedState();
  try {
    const raw = target.getItem(LIVE_WIZARD_STORAGE_KEY);
    if (!raw) return defaultPersistedState();
    return sanitizePersistedState(JSON.parse(raw));
  } catch {
    return defaultPersistedState();
  }
}

export function saveWizardState(
  partial: Record<string, unknown>,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): LiveWizardPersistedState {
  const target =
    storage ??
    (typeof window !== 'undefined' && window.localStorage ? window.localStorage : null);
  const current = loadWizardState(target);
  // Strict field whitelist — passwords, IDs, tokens, secrets, and encryption keys are NEVER saved.
  const merged = sanitizePersistedState({
    siteOrigin: 'siteOrigin' in partial ? partial.siteOrigin : current.siteOrigin,
    adminSiteOrigin:
      'adminSiteOrigin' in partial ? partial.adminSiteOrigin : current.adminSiteOrigin,
    dryRunRoundsCompleted:
      'dryRunRoundsCompleted' in partial
        ? partial.dryRunRoundsCompleted
        : current.dryRunRoundsCompleted,
    acknowledgedSteps:
      partial.acknowledgedSteps && typeof partial.acknowledgedSteps === 'object'
        ? {
            ...current.acknowledgedSteps,
            ...(partial.acknowledgedSteps as Record<string, unknown>),
          }
        : current.acknowledgedSteps,
  });
  if (target) {
    try {
      target.setItem(LIVE_WIZARD_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }
  return merged;
}

function statusBadge(status: WizardStepStatus): string {
  if (status === 'done') return '✅ हो गया';
  if (status === 'warn') return '⚠️ ध्यान दो';
  return '⏳ बाकी';
}

export function evaluateLiveWizardState(input: {
  snap: SimulationSnapshot;
  persisted: LiveWizardPersistedState;
  serverEncryptionOk: boolean | null;
  nowMs?: number;
}): LiveWizardEvaluation {
  const {snap, persisted, serverEncryptionOk} = input;
  const nowMs = input.nowMs ?? Date.now();
  const rep = snap.live.autoSetupReport;
  const mf = rep?.mainFound;

  const hasValidSite = snap.live.originValid || Boolean(persisted.siteOrigin);
  const messageAgeSec =
    snap.live.lastMessageAt !== null
      ? snap.live.lastMessageAgeSec ?? Math.max(0, (nowMs - snap.live.lastMessageAt) / 1000)
      : null;

  // Step 1
  const step1Status: WizardStepStatus = snap.live.originValid
    ? 'done'
    : hasValidSite
      ? 'warn'
      : 'pending';
  const step1: WizardStepViewModel = {
    step: 1,
    title: '1. अपनी गेम साइट का पता जोड़ें',
    status: step1Status,
    badgeText: statusBadge(step1Status),
    summary: snap.live.originValid
      ? `साइट लॉक हो गई: ${snap.live.origin}`
      : 'अभी कोई https:// साइट लॉक नहीं हुई है।',
    nextAction: snap.live.originValid
      ? 'अगले चरण में फ़ोन पर Userscript जोड़ें।'
      : 'बॉक्स में https://your-site.com लिखें और "सेव करें" दबाएँ।',
  };

  // Step 2
  const step2Done = snap.live.messageCount > 0 || persisted.acknowledgedSteps.step2Installed;
  const step2Status: WizardStepStatus = step2Done ? 'done' : 'pending';
  const step2: WizardStepViewModel = {
    step: 2,
    title: '2. फ़ोन पर Userscript / Bookmarklet जोड़ें',
    status: step2Status,
    badgeText: statusBadge(step2Status),
    summary: step2Done
      ? 'Userscript जोड़ने का चरण पूरा चिह्नित है।'
      : 'गेम साइट से डैशबोर्ड को जोड़ने के लिए स्क्रिप्ट इंस्टॉल करें।',
    nextAction: step2Done
      ? 'अब गेम साइट खोलकर लॉग इन करें।'
      : 'अपने ब्राउज़र के हिसाब से Install, Download, Show script या Bookmarklet चुनें।',
  };

  // Step 3
  let step3Status: WizardStepStatus = 'pending';
  let step3Summary = 'अपनी साइट खोलकर लॉग इन करो, HBB पैनल दिखेगा।';
  let step3Next = 'गेम साइट के टैब में जाएँ, लॉग इन करें और Dragon Tiger टेबल खोलें।';
  if (!snap.live.originValid) {
    step3Status = 'pending';
    step3Summary = 'पहले चरण 1 में साइट का पता सेव व लॉक करें।';
    step3Next = 'ऊपर चरण 1 में साइट का पता भरकर सेव करें।';
  } else if (snap.live.lastMessageAt === null) {
    step3Status = 'pending';
    step3Summary = 'अपनी साइट खोलकर लॉग इन करो, HBB पैनल दिखेगा।';
    step3Next = 'गेम साइट खोलकर HBB पैनल से इस डैशबोर्ड से जुड़ें।';
  } else if (messageAgeSec !== null && messageAgeSec > 10) {
    step3Status = 'warn';
    step3Summary = `संपर्क टूटा — ${messageAgeSec.toFixed(1)}s से कोई संदेश नहीं आया।`;
    step3Next = 'साइट वाला टैब दोबारा खोलें या रीफ्रेश करके HBB पैनल जाँचें।';
  } else {
    step3Status = 'done';
    step3Summary = `लाइव जुड़ाव सक्रिय (${snap.live.messageCount} संदेश प्राप्त)।`;
    step3Next = 'कनेक्शन ठीक है — अब Auto Setup रिपोर्ट देखें।';
  }
  const step3: WizardStepViewModel = {
    step: 3,
    title: '3. लाइव कनेक्शन जाँच',
    status: step3Status,
    badgeText: statusBadge(step3Status),
    summary: step3Summary,
    nextAction: step3Next,
  };

  // Step 4: Auto Setup Report
  const amountOrChipsOk = Boolean(mf?.amountInput || mf?.chips);
  const sideTotalDetected = rep?.sideDetectedCount ?? snap.sideBetSummary.availableMarketCount;
  const sideTotalCount = rep?.sideTotalCount ?? snap.sideBetSummary.totalMarketCount ?? 35;
  const totalsSource: TotalsSourceMode =
    (snap.live.totalsSource === 'emitter' || snap.live.totalsSource === 'exposure_api'
      ? snap.live.totalsSource
      : undefined) ??
    rep?.totalsSource ??
    snap.live.totalsSource ??
    (mf?.dragon && mf?.tiger ? 'dom' : 'none');
  const oddsOnlyDetected =
    totalsSource === 'emitter' || totalsSource === 'exposure_api'
      ? false
      : Boolean(snap.live.oddsOnlyDetected ?? rep?.oddsOnlyDetected);
  const dragonFound = Boolean(
    mf?.dragon || totalsSource === 'emitter' || totalsSource === 'exposure_api'
  );
  const tigerFound = Boolean(
    mf?.tiger || totalsSource === 'emitter' || totalsSource === 'exposure_api'
  );
  const autoSetupItems: AutoSetupItemView[] = [
    {key: 'timer', label: 'timer', required: true, found: Boolean(mf?.timer)},
    {key: 'balance', label: 'balance', required: true, found: Boolean(mf?.balance)},
    {key: 'dragon', label: 'dragon', required: true, found: dragonFound},
    {key: 'tiger', label: 'tiger', required: true, found: tigerFound},
    {key: 'tie', label: 'tie', required: false, found: Boolean(mf?.tie)},
    {key: 'dragonBtn', label: 'dragonBtn', required: true, found: Boolean(mf?.dragonBtn)},
    {key: 'tigerBtn', label: 'tigerBtn', required: true, found: Boolean(mf?.tigerBtn)},
    {key: 'tieBtn', label: 'tieBtn', required: false, found: Boolean(mf?.tieBtn)},
    {key: 'amountOrChips', label: 'amountInput / chips', required: true, found: amountOrChipsOk},
    {key: 'confirmBtn', label: 'confirmBtn', required: false, found: Boolean(mf?.confirmBtn)},
    {key: 'sideBetTotals', label: `sideBetTotals (${sideTotalDetected}/${sideTotalCount})`, required: false, found: sideTotalDetected > 0},
  ];
  const missingRequiredLabels = autoSetupItems
    .filter((i) => i.required && !i.found)
    .map((i) => i.label);

  let step4Status: WizardStepStatus = 'pending';
  let step4Summary = 'साइट से Auto Setup रिपोर्ट का इंतज़ार है।';
  let step4Next = 'टेबल खुलने पर HBB पैनल में "Auto Setup" अपने-आप चलेगा।';
  if (rep) {
    if (oddsOnlyDetected && totalsSource === 'none') {
      step4Status = 'warn';
      step4Summary =
        'ग्राहक पेज पर केवल Odds दिख रहे हैं — Dragon/Tiger के कुल दांव (Total Stakes) यहाँ मौजूद नहीं हैं।';
      step4Next =
        'कुल दांव केवल साइट बैकएंड (HBBEmitter) या प्रोवाइडर Exposure API से मिलेंगे। तब तक बॉट Simulation / Dry-Run में चलेगा।';
    } else if (missingRequiredLabels.length === 0) {
      step4Status = 'done';
      step4Summary =
        totalsSource === 'emitter' || totalsSource === 'exposure_api'
          ? `कुल दांव ${totalsSource === 'emitter' ? 'HBBEmitter' : 'Exposure API'} से सक्रिय हैं (Side bets: ${sideTotalDetected}/${sideTotalCount})।`
          : `सभी ज़रूरी तत्व मिल गए (Side bets: ${sideTotalDetected}/${sideTotalCount})।`;
      step4Next = 'बढ़िया! अब Dry-Run के 10 राउंड पूरे होने दें।';
    } else {
      step4Status = 'warn';
      step4Summary = `कुछ तत्व MISSING हैं: ${missingRequiredLabels.join(', ')}`;
      step4Next = 'गेम साइट पर HBB → Setup → Pick खोलकर MISSING तत्व चुनें।';
    }
  }
  const step4: WizardStepViewModel = {
    step: 4,
    title: '4. Auto Setup रिपोर्ट (तत्व जाँच)',
    status: step4Status,
    badgeText: statusBadge(step4Status),
    summary: step4Summary,
    nextAction: step4Next,
  };

  // Step 5: Dry-Run Monitoring
  const engineRounds = snap.liveWizard?.dryRunRoundsCompleted ?? 0;
  const dryRunRounds =
    snap.live.lastMessageAt !== null
      ? engineRounds
      : Math.max(engineRounds, persisted.dryRunRoundsCompleted ?? 0);
  const step5Done = dryRunRounds >= 10;
  const step5Status: WizardStepStatus = step5Done ? 'done' : 'pending';
  const step5: WizardStepViewModel = {
    step: 5,
    title: '5. Dry-Run अभ्यास (10 सुरक्षित राउंड)',
    status: step5Status,
    badgeText: statusBadge(step5Status),
    summary: `सुरक्षित Dry-Run राउंड: ${Math.min(dryRunRounds, 10)} / 10 (कुल ${dryRunRounds})`,
    nextAction: step5Done
      ? '10 सुरक्षित Dry-Run राउंड पूरे हो गए हैं!'
      : 'Dry-Run ON रखकर 10 राउंड पूरे होने दें (कोई असली पैसा नहीं लगेगा)।',
  };

  // Step 6: 5-Point Pre-flight check
  const hasRealTotals =
    totalsSource === 'emitter' ||
    totalsSource === 'exposure_api' ||
    (Boolean(mf?.dragon && mf?.tiger) && !oddsOnlyDetected);
  const coreFresh =
    hasRealTotals &&
    snap.liveWizard?.lastCoreChangeAt !== null &&
    nowMs - snap.liveWizard.lastCoreChangeAt <= 20_000 &&
    !(rep?.readError?.length ?? 0);
  const betControlsReady = Boolean(mf?.dragonBtn && mf?.tigerBtn && amountOrChipsOk);
  const dryRun10Ok = dryRunRounds >= 10 && !(rep?.readError?.length ?? 0);
  const bridgeConnectedOk =
    snap.live.originValid &&
    snap.live.lastMessageAt !== null &&
    messageAgeSec !== null &&
    messageAgeSec <= 10;
  const serverKeyOk = serverEncryptionOk === true;

  const preflightGates: PreflightGateResult[] = [
    {
      id: 'fresh_core',
      label: '1. timer, balance, dragon, tiger पिछले 20s में बदले हैं',
      passed: coreFresh,
      reason: coreFresh
        ? totalsSource === 'emitter' || totalsSource === 'exposure_api'
          ? `ताज़ा कुल दांव ${totalsSource === 'emitter' ? 'HBBEmitter' : 'Exposure API'} से मिल रहे हैं।`
          : 'ताज़ा बदलाव मिल रहा है।'
        : !hasRealTotals && oddsOnlyDetected
          ? 'पेज पर केवल Odds दिख रहे हैं — HBBEmitter या Exposure API से कुल दांव मिलने तक Simulation / Dry-Run लागू रहेगा।'
          : 'पिछले 20 सेकंड में timer/balance/dragon/tiger में बदलाव नहीं दिखा या selector error है।',
    },
    {
      id: 'bet_controls',
      label: '2. dragonBtn, tigerBtn और amountInput/chips तैयार हैं',
      passed: betControlsReady,
      reason: betControlsReady
        ? 'बेट बटन व इनपुट/चिप्स तैयार हैं।'
        : 'HBB → Setup → Pick से dragonBtn, tigerBtn और amountInput या chips चुनें।',
    },
    {
      id: 'dry_run_10',
      label: '3. कम से कम 10 Dry-Run राउंड बिना error पूरे हुए',
      passed: dryRun10Ok,
      reason: dryRun10Ok
        ? `${dryRunRounds} सुरक्षित राउंड पूरे।`
        : `अभी ${dryRunRounds}/10 सुरक्षित राउंड पूरे हुए हैं।`,
    },
    {
      id: 'bridge_connected',
      label: '4. Bridge जुड़ा है और साइट Origin लॉक है (≤ 10s)',
      passed: bridgeConnectedOk,
      reason: bridgeConnectedOk
        ? `Origin ${snap.live.origin} से जुड़ा है।`
        : 'चरण 1 व 3 में Origin लॉक और ताज़ा कनेक्शन (≤10s) पक्का करें।',
    },
    {
      id: 'server_key',
      label: '5. सर्वर Encryption Key जाँच (ok) हरी है',
      passed: serverKeyOk,
      reason: serverKeyOk
        ? 'सर्वर Encryption Key सुरक्षित है।'
        : serverEncryptionOk === null
          ? 'सर्वर हेल्थ जाँच अभी लोड हो रही है…'
          : 'सर्वर encryption_key "ok" नहीं है — Setup टैब में सर्वर जाँच देखें।',
    },
  ];

  const preflightPassedCount = preflightGates.filter((g) => g.passed).length;
  const preflightAllPassed = preflightPassedCount === 5;
  const step6Status: WizardStepStatus = preflightAllPassed ? 'done' : 'pending';
  const step6: WizardStepViewModel = {
    step: 6,
    title: '6. Pre-flight सुरक्षा जाँच (5 में से 5)',
    status: step6Status,
    badgeText: statusBadge(step6Status),
    summary: `${preflightPassedCount} / 5 जाँच पास`,
    nextAction: preflightAllPassed
      ? 'सभी 5 सुरक्षा शर्तें पास! अब नीचे चरण 7 में LIVE चालू किया जा सकता है।'
      : 'सभी 5 बिंदु हरे होने तक LIVE बटन लॉक रहेगा।',
  };

  // Step 7: LIVE Launch
  const isLiveActive = snap.mode === 'LIVE' && snap.botEnabled && !snap.live.dryRun;
  const step7Status: WizardStepStatus = snap.liveWizard?.balanceVerificationError
    ? 'warn'
    : isLiveActive
      ? 'done'
      : 'pending';
  const step7: WizardStepViewModel = {
    step: 7,
    title: '7. LIVE लॉन्च और सुरक्षा नियंत्रण',
    status: step7Status,
    badgeText: statusBadge(step7Status),
    summary: snap.liveWizard?.balanceVerificationError
      ? snap.liveWizard.balanceVerificationError
      : isLiveActive
        ? 'LIVE मोड सक्रिय है! ज़रूरत पड़ने पर लाल KILL BOT बटन दबाएँ।'
        : preflightAllPassed
          ? 'लॉन्च के लिए तैयार (I CONFIRM LIVE लिखकर पुष्टि करें)।'
          : 'Pre-flight 5/5 पास होने पर LIVE बटन खुलेगा।',
    nextAction: preflightAllPassed
      ? '"I CONFIRM LIVE" टाइप करके LIVE शुरू करें। पहली बार starter bet cap अपने-आप लगेगा।'
      : 'पहले ऊपर के सभी 6 चरण हरे करें।',
  };

  const steps = [step1, step2, step3, step4, step5, step6, step7];
  const completedCount = steps.filter((s) => s.status === 'done').length;

  return {
    steps,
    completedCount,
    preflightGates,
    preflightPassedCount,
    preflightAllPassed,
    dryRunRounds,
    autoSetupItems,
    missingRequiredLabels,
    totalsSource,
    oddsOnlyDetected,
  };
}

export interface LiveConnectionDiagItem {
  id: 'server' | 'origin' | 'bridge' | 'stream';
  label: string;
  status: 'ok' | 'warn' | 'missing';
  tag: string;
  detail: string;
  urlStatus?: string;
  warning?: string;
}

export function buildLiveConnectionDiagnostics(input: {
  snap: SimulationSnapshot;
  serverEncryptionOk: boolean | null;
  serverHealthOk?: boolean | null;
  serverLatencyMs?: number | null;
  serverHealthReason?: string;
  serverEncryptionReason?: string;
  serverHealthUrl?: string;
  serverHealthHttpStatus?: number | null;
  serverHealthAttempts?: HealthProbeAttempt[];
  serverEncryptionWarning?: string;
  nowMs?: number;
}): LiveConnectionDiagItem[] {
  const {
    snap,
    serverEncryptionOk,
    serverHealthOk,
    serverLatencyMs,
    serverHealthReason,
    serverEncryptionReason,
    serverHealthUrl,
    serverHealthHttpStatus,
    serverHealthAttempts,
    serverEncryptionWarning,
  } = input;
  const nowMs = input.nowMs ?? Date.now();
  const ageSec =
    snap.live.lastMessageAt !== null
      ? snap.live.lastMessageAgeSec ?? Math.max(0, (nowMs - snap.live.lastMessageAt) / 1000)
      : null;

  const serverOk = serverHealthOk !== false && serverEncryptionOk === true;
  const serverWarn = serverHealthOk !== false && serverEncryptionOk === null;
  const serverLatTxt =
    typeof serverLatencyMs === 'number' && Number.isFinite(serverLatencyMs)
      ? ` (${serverLatencyMs} ms)`
      : '';

  let urlStatus = 'URL: /api/healthz · प्रतीक्षा';
  if (serverHealthAttempts && serverHealthAttempts.length > 0) {
    urlStatus =
      serverHealthAttempts.length === 1
        ? `URL: ${serverHealthAttempts[0].url} · HTTP ${serverHealthAttempts[0].httpStatus ?? 'ERR'}`
        : `URL: ${serverHealthAttempts
            .map((a) => `${a.url} (HTTP ${a.httpStatus ?? 'ERR'})`)
            .join(' → ')}`;
  } else if (serverHealthUrl) {
    urlStatus =
      typeof serverHealthHttpStatus === 'number'
        ? `URL: ${serverHealthUrl} · HTTP ${serverHealthHttpStatus}`
        : `URL: ${serverHealthUrl} · ${serverHealthOk === false ? 'नेटवर्क त्रुटि' : 'जाँचें…'}`;
  }

  const reasonParts = [
    serverHealthReason?.trim() ||
      (serverHealthOk === true && serverEncryptionReason?.trim()
        ? `${serverHealthUrl || '/api/healthz'} OK${serverLatTxt}`
        : ''),
    serverEncryptionReason?.trim(),
  ].filter(Boolean);
  const serverFailDetail =
    reasonParts.length > 0
      ? reasonParts.join(' | ')
      : 'सर्वर /api/healthz या encryption_key जाँच विफल है (server.ts व VITE_AGENT_API_BASE जांचें)।';

  const serverItem: LiveConnectionDiagItem = {
    id: 'server',
    label: 'सर्वर व WebSocket',
    status: serverOk ? 'ok' : serverWarn ? 'warn' : 'missing',
    tag: serverOk ? 'OK' : serverWarn ? 'जाँचें' : 'त्रुटि',
    urlStatus,
    detail: serverOk
      ? `सर्वर व Encryption Key सक्रिय${serverLatTxt}।`
      : serverWarn
        ? 'सर्वर हेल्थ जाँच की प्रतीक्षा है…'
        : serverFailDetail,
    warning: serverEncryptionWarning?.trim() || undefined,
  };

  const originItem: LiveConnectionDiagItem = {
    id: 'origin',
    label: 'साइट Origin लॉक',
    status: snap.live.originValid ? 'ok' : 'missing',
    tag: snap.live.originValid ? 'OK' : 'सेट नहीं',
    detail: snap.live.originValid
      ? `लॉक Origin: ${snap.live.origin}`
      : 'चरण 1 में गेम साइट का https:// पता सेव करें।',
  };

  const pingTxt =
    typeof snap.live.lastPingLatencyMs === 'number' && Number.isFinite(snap.live.lastPingLatencyMs)
      ? ` · Ping ${snap.live.lastPingLatencyMs} ms`
      : '';
  const bridgeActive = snap.live.originValid && snap.live.lastMessageAt !== null && ageSec !== null && ageSec <= 10;
  const bridgeStale = snap.live.originValid && snap.live.lastMessageAt !== null && ageSec !== null && ageSec > 10;
  const bridgeItem: LiveConnectionDiagItem = {
    id: 'bridge',
    label: 'Userscript Bridge व Ping',
    status: bridgeActive ? 'ok' : bridgeStale ? 'warn' : 'missing',
    tag: bridgeActive ? 'CONNECTED' : bridgeStale ? 'STALE' : 'प्रतीक्षा',
    detail: bridgeActive
      ? `${snap.live.messageCount} संदेश · ${ageSec!.toFixed(1)}s पहले${pingTxt}`
      : bridgeStale
        ? `${ageSec!.toFixed(1)}s से कोई संदेश नहीं आया (${snap.live.messageCount} कुल)${pingTxt}`
        : 'गेम साइट टैब में Userscript/HBB पैनल चालू होने की प्रतीक्षा।',
  };

  const hasCards = Boolean(snap.liveCards?.dragon || snap.liveCards?.tiger);
  const zeroBalObserver = snap.botBalance <= 0;
  const streamActive = snap.live.lastMessageAt !== null && (Boolean(snap.live.externalRoundId) || snap.live.messageCount > 0);
  const streamItem: LiveConnectionDiagItem = {
    id: 'stream',
    label: 'लाइव डेटा व Card Reveal',
    status: streamActive ? 'ok' : 'warn',
    tag: streamActive ? (zeroBalObserver ? '0-PTS OK' : 'LIVE') : 'प्रतीक्षा',
    detail: streamActive
      ? `Round: ${snap.live.externalRoundId || snap.roundId} · कार्ड: ${
          hasCards ? 'दिख रहे हैं' : 'इंतज़ार (0 pts पर भी दिखेंगे)'
        }`
      : 'पहले लाइव संदेश के बाद राउंड व 0-Points Card Reveal दिखेगा।',
  };

  return [serverItem, originItem, bridgeItem, streamItem];
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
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

export function createLiveSetupWizard(
  container: HTMLElement,
  opts: LiveSetupWizardOptions
): LiveSetupWizardController {
  const {engine, lockSiteOrigin, onSetDryRunGuard} = opts;
  const inIframe = isRunningInIframe();
  const dashOrigin = normalizeOrigin(
    typeof window !== 'undefined' ? window.location.origin : ''
  );
  const browserKind = detectBrowserKind(
    typeof navigator !== 'undefined' ? navigator.userAgent : '',
    typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0
  );
  const guidance = getBrowserGuidance(browserKind);

  let persisted = loadWizardState();
  let serverEncryptionOk: boolean | null = null;
  let serverHealthOk: boolean | null = null;
  let serverHealthReason = '';
  let serverEncryptionReason = '';
  let serverEncryptionWarning = '';
  let serverHealthUrl = buildWizardApiUrl('/api/healthz', opts.apiBase);
  let serverHealthHttpStatus: number | null = null;
  let serverHealthAttempts: HealthProbeAttempt[] = [];
  let serverLatencyMs: number | null = null;
  let lastSnap: SimulationSnapshot | null = null;
  let latestDryRunGuard = true;
  let cachedScript = '';
  let currentBookmarklet = '';

  container.innerHTML = `
    <div class="live-wizard" data-wiz="root">
      <div class="live-wizard-head">
        <div>
          <h3 class="live-wizard-title">फ़ोन Live Setup Wizard (7 आसान चरण)</h3>
          <p class="panel-sub">पासवर्ड या ID कभी यहाँ सेव नहीं होती — सिर्फ़ साइट पता व आपकी प्रगति सुरक्षित रहती है।</p>
        </div>
        <span class="badge badge-conn-idle" data-wiz="progressBadge">0 / 7 चरण पूरे</span>
      </div>
      <progress class="loss-progress live-wizard-progress" max="7" value="0" data-wiz="overallProgress" aria-label="Setup wizard progress"></progress>

      <div class="wiz-step-list">
        <!-- Step 1 -->
        <details class="wiz-step" open data-wiz="stepCard1">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle1">1. अपनी गेम साइट का पता जोड़ें</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge1">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <p class="wiz-summary" data-wiz="stepSummary1"></p>
            <p class="wiz-next-action" data-wiz="stepNext1"></p>
            <div class="wiz-input-row">
              <input type="url" class="text-input" placeholder="${DEFAULT_SITE_ORIGIN}" autocomplete="off" data-wiz="siteInput" aria-label="आपकी गेम साइट का पता" />
              <button type="button" class="btn btn-accent wiz-touch-btn" data-wiz="saveSiteBtn">सेव करें और लॉक करें</button>
            </div>
            <div class="wiz-input-row" style="margin-top:6px">
              <input type="url" class="text-input" placeholder="वैकल्पिक: Admin / Exposure Panel URL (जैसे https://admin.up365.pro)" autocomplete="off" data-wiz="adminSiteInput" aria-label="वैकल्पिक Admin Panel का पता" />
            </div>
            <div class="state-box hidden" data-wiz="siteMsg" role="status"></div>
          </div>
        </details>

        <!-- Step 2 -->
        <details class="wiz-step" data-wiz="stepCard2">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle2">2. फ़ोन पर Userscript / Bookmarklet जोड़ें</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge2">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <p class="wiz-summary" data-wiz="stepSummary2"></p>
            <p class="wiz-next-action" data-wiz="stepNext2"></p>
            <div class="wiz-actions-grid">
              <button type="button" class="btn btn-tie wiz-touch-btn" data-wiz="installBtn" disabled>Install script</button>
              <a class="btn btn-outline wiz-touch-btn" data-wiz="downloadLink" href="#" download="hbb-my-site.user.js" aria-disabled="true" tabindex="-1"${inIframe ? ' target="_blank" rel="noopener noreferrer"' : ''}>Download script</a>
              <button type="button" class="btn btn-outline wiz-touch-btn" data-wiz="showScriptBtn" disabled>Show script</button>
              <button type="button" class="btn btn-accent wiz-touch-btn" data-wiz="markInstalledBtn">मैंने स्क्रिप्ट जोड़ ली ✅</button>
              <button type="button" class="btn btn-tie wiz-touch-btn" data-wiz="openSiteBtn" disabled>गेम साइट खोलें (लिंक टैब)</button>
            </div>
            ${
              inIframe
                ? '<p class="setup-warn-box" data-wiz="iframeWarn">प्रीव्यू में डाउनलोड रुक सकता है। अपने डिप्लॉय किए ऐप का पता फ़ोन के ब्राउज़र में सीधे खोलो।</p>'
                : ''
            }
            <div class="setup-box hidden" data-wiz="scriptDrawer">
              <div class="setup-inline-bar">
                <strong>स्क्रिप्ट सोर्स</strong>
                <div class="control-cluster">
                  <button type="button" class="btn btn-outline btn-xs" data-wiz="selectAllBtn">Select all</button>
                  <button type="button" class="btn btn-accent btn-xs" data-wiz="copyScriptBtn">Copy</button>
                </div>
              </div>
              <textarea class="text-input mono" rows="6" readonly data-wiz="scriptArea" aria-label="Wizard userscript source"></textarea>
            </div>
            <div class="setup-box">
              <div class="setup-inline-bar">
                <strong>ब्राउज़र गाइड</strong>
                <span class="badge badge-conn-idle">${escapeHtml(guidance.badge)}</span>
              </div>
              <p class="panel-sub">${escapeHtml(guidance.headline)}</p>
              <ol class="embed-steps">${guidance.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>
            </div>
            <div class="setup-box">
              <div class="setup-inline-bar">
                <strong>Bookmarklet विकल्प (बिना एक्सटेंशन)</strong>
                <button type="button" class="btn btn-accent btn-xs" data-wiz="copyBookmarkletBtn" disabled>Copy Bookmarklet</button>
              </div>
              <p class="panel-sub">बुकमार्क URL में नीचे का कोड सेव करके साइट पर खोलें (कुछ साइटें रोक सकती हैं)।</p>
              <input type="text" class="text-input mono" readonly data-wiz="bookmarkletInput" placeholder="पहले चरण 1 में साइट सेव करें" />
            </div>
            <div class="state-box hidden" data-wiz="step2Msg" role="status"></div>
          </div>
        </details>

        <!-- Step 3 -->
        <details class="wiz-step" open data-wiz="stepCard3">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle3">3. लाइव कनेक्शन जाँच</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge3">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <div class="setup-inline-bar">
              <p class="wiz-summary" data-wiz="stepSummary3">अपनी साइट खोलकर लॉग इन करो, HBB पैनल दिखेगा।</p>
              <div class="control-cluster">
                <button type="button" class="btn btn-tie btn-xs" data-wiz="openSiteStep3Btn" disabled>गेम साइट खोलें (लिंक टैब)</button>
                <button type="button" class="btn btn-accent btn-xs" data-wiz="checkConnBtn">लाइव कनेक्शन जाँचें</button>
              </div>
            </div>
            <p class="wiz-next-action" data-wiz="stepNext3"></p>
            <div class="wiz-diag-grid" data-wiz="connDiagBox"></div>
            <div class="state-box hidden" data-wiz="connDiagMsg" role="status"></div>
          </div>
        </details>

        <!-- Step 4 -->
        <details class="wiz-step" data-wiz="stepCard4">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle4">4. Auto Setup रिपोर्ट (तत्व जाँच)</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge4">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <p class="wiz-summary" data-wiz="stepSummary4"></p>
            <p class="wiz-next-action" data-wiz="stepNext4"></p>
            <div class="setup-warn-box hidden" data-wiz="oddsNoticeBox" role="status">
              <strong>Odds-Only कस्टमर पेज (Simulation / Dry-Run सुरक्षित):</strong>
              पेज पर केवल भाव/Odds दिख रहे हैं — Dragon/Tiger के कुल दांव (Total Stakes) यहाँ मौजूद नहीं हैं, इसलिए Pick करने के लिए कोई नंबर नहीं है। साइट का कोड या Exposure API मिलने पर नीचे दिए <strong>HBBEmitter</strong> से कुल दांव भेजें।
            </div>
            <div class="wiz-checklist-grid" data-wiz="autoSetupChecklist"></div>
            <details class="setup-box" data-wiz="emitterBridgeBox">
              <summary class="setup-inline-bar">
                <strong>Backend HBBEmitter / Exposure API / Admin Tab Bridge (असली कुल दांव के लिए)</strong>
                <span class="badge badge-conn-idle" data-wiz="totalsSourceBadge">Source: Wait</span>
              </summary>
              <p class="panel-sub">LIVE मोड अनलॉक करने के लिए नीचे 3 में से किसी एक तरीके से असली Dragon/Tiger कुल दांव जोड़ें:</p>
              <ol class="embed-steps">
                <li><strong>Admin Panel Tab Bridge:</strong> अपने Admin/Exposure पैनल वाले टैब में HBB → Setup → <b>Admin / Exposure Panel</b> चुनें (उसी ब्राउज़र के Game टैब में totals अपने-आप आ जाएँगे)।</li>
                <li><strong>Exposure Relay API:</strong> इस सर्वर का लाइव GET एंडपॉइंट HBB Setup के <code>Exposure API URL</code> में डालें, और अपने बैकएंड/API से <code>POST /api/exposure/push</code> पर असली totals भेजें:</li>
              </ol>
              <div class="wiz-input-row" style="margin:6px 0">
                <input type="text" class="text-input mono" readonly data-wiz="exposureLiveUrlInput" aria-label="Exposure Live API URL" />
                <button type="button" class="btn btn-accent btn-xs" data-wiz="copyExposureUrlBtn">Copy API URL</button>
                <button type="button" class="btn btn-outline btn-xs" data-wiz="refreshExposureBtn">जाँचें</button>
              </div>
              <div class="state-box" data-wiz="exposureRelayStatus" role="status">Exposure API स्थिति: अभी कोई push नहीं आया (केवल असली totals से सक्रिय होगा)।</div>
              <p class="panel-sub" style="margin-top:6px"><strong>3. Direct Code (HBBEmitter):</strong> साइट के बैकएंड/फ़्रंटएंड कोड से सीधे डैशबोर्ड को totals भेजें:</p>
              <div class="control-cluster">
                <button type="button" class="btn btn-accent btn-xs" data-wiz="copyWizEmitterBtn">Copy HBBEmitter.js</button>
                <button type="button" class="btn btn-outline btn-xs" data-wiz="copyWizSnippetBtn">Copy Integration Snippet</button>
              </div>
              <div class="state-box hidden" data-wiz="emitterCopyMsg" role="status"></div>
            </details>
          </div>
        </details>

        <!-- Step 5 -->
        <details class="wiz-step" data-wiz="stepCard5">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle5">5. Dry-Run अभ्यास (10 सुरक्षित राउंड)</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge5">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <p class="wiz-summary" data-wiz="stepSummary5"></p>
            <progress class="loss-progress" max="10" value="0" data-wiz="dryRunProgress" aria-label="Dry-Run rounds progress"></progress>
            <p class="wiz-next-action" data-wiz="stepNext5"></p>
          </div>
        </details>

        <!-- Step 6 -->
        <details class="wiz-step" open data-wiz="stepCard6">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle6">6. Pre-flight सुरक्षा जाँच (5 में से 5)</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge6">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <div class="setup-inline-bar">
              <p class="wiz-summary" data-wiz="stepSummary6"></p>
              <button type="button" class="btn btn-outline btn-xs" data-wiz="refreshHealthBtn">सर्वर जाँच रिफ्रेश</button>
            </div>
            <ul class="wiz-preflight-list" data-wiz="preflightList"></ul>
            <p class="wiz-next-action" data-wiz="stepNext6"></p>
          </div>
        </details>

        <!-- Step 7 -->
        <details class="wiz-step" open data-wiz="stepCard7">
          <summary class="wiz-step-summary">
            <span class="wiz-step-name" data-wiz="stepTitle7">7. LIVE लॉन्च और सुरक्षा नियंत्रण</span>
            <span class="badge badge-conn-idle" data-wiz="stepBadge7">⏳ बाकी</span>
          </summary>
          <div class="wiz-step-body">
            <p class="wiz-summary" data-wiz="stepSummary7"></p>
            <p class="wiz-next-action" data-wiz="stepNext7"></p>
            <div class="state-box state-error hidden" data-wiz="balanceErrorBox" role="alert"></div>
            <div class="state-box hidden" data-wiz="starterCapBox" role="status"></div>
            <div class="wiz-launch-controls">
              <input type="text" class="text-input mono" data-wiz="confirmInput" placeholder="यहाँ लिखें: I CONFIRM LIVE" autocomplete="off" aria-label="I CONFIRM LIVE लिखें" />
              <button type="button" class="btn btn-tie wiz-touch-btn" data-wiz="liveLaunchBtn" disabled>असली LIVE शुरू करें</button>
              <button type="button" class="btn btn-kill wiz-touch-btn" data-wiz="killBtn">KILL BOT (तुरंत रोकें)</button>
            </div>
            <div class="state-box hidden" data-wiz="launchMsg" role="status"></div>
          </div>
        </details>
      </div>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-wiz="${k}"]`) as T;

  const progressBadge = q('progressBadge');
  const overallProgress = q<HTMLProgressElement>('overallProgress');
  const siteInput = q<HTMLInputElement>('siteInput');
  const adminSiteInput = q<HTMLInputElement>('adminSiteInput');
  const saveSiteBtn = q<HTMLButtonElement>('saveSiteBtn');
  const siteMsg = q('siteMsg');

  const installBtn = q<HTMLButtonElement>('installBtn');
  const downloadLink = q<HTMLAnchorElement>('downloadLink');
  const showScriptBtn = q<HTMLButtonElement>('showScriptBtn');
  const markInstalledBtn = q<HTMLButtonElement>('markInstalledBtn');
  const openSiteBtn = q<HTMLButtonElement>('openSiteBtn');
  const scriptDrawer = q('scriptDrawer');
  const selectAllBtn = q<HTMLButtonElement>('selectAllBtn');
  const copyScriptBtn = q<HTMLButtonElement>('copyScriptBtn');
  const scriptArea = q<HTMLTextAreaElement>('scriptArea');
  const copyBookmarkletBtn = q<HTMLButtonElement>('copyBookmarkletBtn');
  const bookmarkletInput = q<HTMLInputElement>('bookmarkletInput');
  const step2Msg = q('step2Msg');

  const openSiteStep3Btn = q<HTMLButtonElement>('openSiteStep3Btn');
  const checkConnBtn = q<HTMLButtonElement>('checkConnBtn');
  const connDiagBox = q('connDiagBox');
  const connDiagMsg = q('connDiagMsg');
  const oddsNoticeBox = q('oddsNoticeBox');
  const autoSetupChecklist = q('autoSetupChecklist');
  const emitterBridgeBox = q<HTMLDetailsElement>('emitterBridgeBox');
  const totalsSourceBadge = q('totalsSourceBadge');
  const exposureLiveUrlInput = q<HTMLInputElement>('exposureLiveUrlInput');
  const copyExposureUrlBtn = q<HTMLButtonElement>('copyExposureUrlBtn');
  const refreshExposureBtn = q<HTMLButtonElement>('refreshExposureBtn');
  const exposureRelayStatus = q('exposureRelayStatus');
  const copyWizEmitterBtn = q<HTMLButtonElement>('copyWizEmitterBtn');
  const copyWizSnippetBtn = q<HTMLButtonElement>('copyWizSnippetBtn');
  const emitterCopyMsg = q('emitterCopyMsg');
  let lastExposurePollAt = 0;
  const dryRunProgress = q<HTMLProgressElement>('dryRunProgress');
  const refreshHealthBtn = q<HTMLButtonElement>('refreshHealthBtn');
  const preflightList = q('preflightList');
  const balanceErrorBox = q('balanceErrorBox');
  const starterCapBox = q('starterCapBox');
  const confirmInput = q<HTMLInputElement>('confirmInput');
  const liveLaunchBtn = q<HTMLButtonElement>('liveLaunchBtn');
  const killBtn = q<HTMLButtonElement>('killBtn');
  const launchMsg = q('launchMsg');

  const showBox = (box: HTMLElement, text: string, isError = false) => {
    box.textContent = text;
    box.className = `state-box${isError ? ' state-error' : ''}`;
  };

  const getCurrentAdminOrigin = (): string =>
    getValidSiteOrigin(adminSiteInput?.value || persisted.adminSiteOrigin || '');

  const syncStep2Links = (rawOrigin: string) => {
    const valid = getValidSiteOrigin(rawOrigin);
    const validAdmin = getCurrentAdminOrigin();
    installBtn.disabled = !valid;
    showScriptBtn.disabled = !valid;
    openSiteBtn.disabled = !valid;
    openSiteStep3Btn.disabled = !valid;
    if (valid) {
      const originBase = typeof window !== 'undefined' ? window.location.origin : '';
      downloadLink.href = buildInstallEndpoint(originBase, valid, true, opts.apiBase, validAdmin);
      downloadLink.setAttribute('download', 'hbb-my-site.user.js');
      downloadLink.removeAttribute('aria-disabled');
      downloadLink.removeAttribute('tabindex');
      currentBookmarklet = buildBookmarkletCode(originBase, valid, validAdmin);
      bookmarkletInput.value = currentBookmarklet;
      copyBookmarkletBtn.disabled = false;
    } else {
      downloadLink.href = '#';
      downloadLink.setAttribute('aria-disabled', 'true');
      downloadLink.setAttribute('tabindex', '-1');
      currentBookmarklet = '';
      bookmarkletInput.value = '';
      copyBookmarkletBtn.disabled = true;
    }
  };

  const fetchScriptSource = async (validOrigin: string): Promise<string> => {
    const originBase = typeof window !== 'undefined' ? window.location.origin : '';
    const validAdmin = getCurrentAdminOrigin();
    const primaryEndpoint = buildInstallEndpoint(originBase, validOrigin, false, opts.apiBase, validAdmin);
    const adminParam = validAdmin && validAdmin !== validOrigin ? `&admin=${encodeURIComponent(validAdmin)}` : '';
    const legacyEndpoint = `${originBase}/install/hbb.user.js?site=${encodeURIComponent(validOrigin)}${adminParam}`;
    for (const endpoint of [primaryEndpoint, legacyEndpoint]) {
      try {
        const res = await fetch(endpoint);
        if (res.ok) {
          const text = await res.text();
          if (text.includes('__HBB_PRESET__')) return text;
        }
      } catch {
        // Fallback below
      }
    }
    const baseRes = await fetch('/hbb-mobile.user.js');
    if (!baseRes.ok) throw new Error(`HTTP ${baseRes.status}`);
    const built = buildPersonalizedScript(await baseRes.text(), validOrigin, dashOrigin, validAdmin);
    if (!built.ok) throw new Error(built.error);
    return built.script;
  };

  const renderEvaluation = (snap: SimulationSnapshot, _dryRunGuard: boolean) => {
    lastSnap = snap;
    latestDryRunGuard = _dryRunGuard;
    const engineDryRounds = snap.liveWizard?.dryRunRoundsCompleted ?? 0;
    if (engineDryRounds > persisted.dryRunRoundsCompleted) {
      persisted = saveWizardState({dryRunRoundsCompleted: engineDryRounds});
    }
    if (snap.live.originValid && snap.live.origin !== persisted.siteOrigin) {
      persisted = saveWizardState({siteOrigin: snap.live.origin});
    }

    const evalRes = evaluateLiveWizardState({
      snap,
      persisted,
      serverEncryptionOk,
    });

    progressBadge.textContent = `${evalRes.completedCount} / 7 चरण पूरे`;
    progressBadge.className = `badge ${
      evalRes.completedCount === 7 ? 'badge-conn-ok' : 'badge-conn-idle'
    }`;
    overallProgress.value = evalRes.completedCount;

    for (const s of evalRes.steps) {
      const badge = q(`stepBadge${s.step}`);
      const summaryEl = q(`stepSummary${s.step}`);
      const nextEl = q(`stepNext${s.step}`);
      const card = q(`stepCard${s.step}`);
      if (badge) {
        badge.textContent = s.badgeText;
        badge.className = `badge ${
          s.status === 'done'
            ? 'badge-conn-ok'
            : s.status === 'warn'
              ? 'badge-conn-stale'
              : 'badge-conn-idle'
        }`;
      }
      if (summaryEl) summaryEl.textContent = s.summary;
      if (nextEl) nextEl.textContent = `अब क्या करूँ: ${s.nextAction}`;
      if (card) {
        card.classList.toggle('is-done', s.status === 'done');
        card.classList.toggle('is-warn', s.status === 'warn');
      }
    }

    const diagItems = buildLiveConnectionDiagnostics({
      snap,
      serverEncryptionOk,
      serverHealthOk,
      serverLatencyMs,
      serverHealthReason,
      serverEncryptionReason,
      serverHealthUrl,
      serverHealthHttpStatus,
      serverHealthAttempts,
      serverEncryptionWarning,
    });
    connDiagBox.innerHTML = diagItems
      .map((item) => {
        const cls =
          item.status === 'ok'
            ? 'wiz-item-ok'
            : item.status === 'warn'
              ? 'wiz-item-opt'
              : 'wiz-item-missing';
        return `
          <div class="wiz-diag-card ${cls}" data-wiz-diag="${escapeHtml(item.id)}">
            <div class="wiz-diag-head">
              <span>${escapeHtml(item.label)}</span>
              <strong>${escapeHtml(item.tag)}</strong>
            </div>
            ${
              item.urlStatus
                ? `<div class="wiz-diag-url" data-wiz-diag-url="${escapeHtml(item.id)}">${escapeHtml(item.urlStatus)}</div>`
                : ''
            }
            <div class="wiz-diag-detail">${escapeHtml(item.detail)}</div>
            ${
              item.warning
                ? `<div class="wiz-diag-warn" data-wiz-diag-warn="${escapeHtml(item.id)}" role="status">⚠️ ${escapeHtml(item.warning)}</div>`
                : ''
            }
          </div>
        `;
      })
      .join('');

    const showOddsGuide = evalRes.oddsOnlyDetected && evalRes.totalsSource === 'none';
    oddsNoticeBox.classList.toggle('hidden', !showOddsGuide);
    if (showOddsGuide && emitterBridgeBox) {
      emitterBridgeBox.open = true;
    }

    const srcLabels: Record<TotalsSourceMode, string> = {
      dom: 'Source: Table DOM',
      exposure_api: 'Source: Exposure API',
      emitter: 'Source: HBBEmitter',
      none: evalRes.oddsOnlyDetected ? 'Odds-Only · Dry-Run' : 'Source: Waiting',
    };
    totalsSourceBadge.textContent = srcLabels[evalRes.totalsSource];
    totalsSourceBadge.className = `badge ${
      evalRes.totalsSource === 'none'
        ? evalRes.oddsOnlyDetected
          ? 'badge-conn-stale'
          : 'badge-conn-idle'
        : 'badge-conn-ok'
    }`;

    if (evalRes.totalsSource !== 'dom' && Date.now() - lastExposurePollAt >= 4000) {
      lastExposurePollAt = Date.now();
      void refreshExposureStatus();
    }

    autoSetupChecklist.innerHTML = evalRes.autoSetupItems
      .map((item) => {
        const cls = item.found
          ? 'wiz-item-ok'
          : item.required
            ? 'wiz-item-missing'
            : 'wiz-item-opt';
        const tag = item.found ? 'OK' : item.required ? 'MISSING' : 'Optional';
        return `<div class="wiz-check-chip ${cls}"><span>${escapeHtml(item.label)}</span><strong>${tag}</strong></div>`;
      })
      .join('');

    dryRunProgress.value = Math.min(10, evalRes.dryRunRounds);

    preflightList.innerHTML = evalRes.preflightGates
      .map(
        (g) => `
          <li class="wiz-gate-item ${g.passed ? 'is-ok' : 'is-pending'}">
            <span class="wiz-gate-icon">${g.passed ? '✅' : '⏳'}</span>
            <div>
              <div class="wiz-gate-label">${escapeHtml(g.label)}</div>
              <div class="wiz-gate-reason">${escapeHtml(g.reason)}</div>
            </div>
          </li>
        `
      )
      .join('');

    liveLaunchBtn.disabled = !evalRes.preflightAllPassed;

    const balErr = snap.liveWizard?.balanceVerificationError;
    if (balErr) {
      balanceErrorBox.textContent = balErr;
      balanceErrorBox.classList.remove('hidden');
    } else {
      balanceErrorBox.classList.add('hidden');
    }

    if (snap.liveWizard?.liveStarterCapActive) {
      starterCapBox.textContent = `पहली LIVE सुरक्षा सीमा लागू है: अधिकतम शर्त = ${fmtMoney(snap.liveWizard.starterCapAmount)} (Settings से कभी भी बढ़ा सकते हैं)।`;
      starterCapBox.classList.remove('hidden');
    } else {
      starterCapBox.classList.add('hidden');
    }
  };

  const probeHealthz = async () => {
    const started = Date.now();
    serverHealthUrl = buildWizardApiUrl('/api/healthz', opts.apiBase);
    serverHealthHttpStatus = null;
    serverHealthAttempts = [];

    if (opts.fetchHealthz) {
      try {
        const ok = await opts.fetchHealthz();
        serverHealthOk = ok;
        serverHealthHttpStatus = ok ? 200 : 500;
        serverHealthAttempts = [
          {
            url: serverHealthUrl,
            httpStatus: serverHealthHttpStatus,
            ok,
            reason: ok ? '' : `${serverHealthUrl} जाँच विफल रही।`,
          },
        ];
        serverHealthReason = ok ? '' : `${serverHealthUrl} जाँच विफल रही।`;
      } catch (err) {
        serverHealthOk = false;
        serverHealthHttpStatus = null;
        const msg = err instanceof Error ? err.message : 'Network error';
        serverHealthAttempts = [
          {
            url: serverHealthUrl,
            httpStatus: null,
            ok: false,
            reason: `${serverHealthUrl} error: ${msg}`,
          },
        ];
        serverHealthReason = `${serverHealthUrl} error: ${msg}`;
      }
      serverLatencyMs = Math.max(1, Date.now() - started);
      if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
      return;
    }

    if (opts.fetchDeploymentHealth && !opts.fetchFn) {
      return;
    }

    const result = await probeServerHealth({
      apiBase: opts.apiBase,
      fetchFn: opts.fetchFn,
    });
    serverHealthOk = result.ok;
    serverHealthUrl = result.checkedUrl;
    serverHealthHttpStatus = result.httpStatus;
    serverHealthAttempts = result.attempts;
    serverLatencyMs = result.latencyMs;
    serverHealthReason = result.reason;
    if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
  };

  const refreshServerHealth = async () => {
    await probeHealthz();
    const healthEndpoint = buildWizardApiUrl('/api/setup/deployment-health', opts.apiBase);
    const activeFetch = opts.fetchFn ?? fetch;
    try {
      let payload: unknown = null;
      if (opts.fetchDeploymentHealth) {
        payload = await opts.fetchDeploymentHealth();
      } else {
        const res = await activeFetch(healthEndpoint, {cache: 'no-store'});
        const rawText = await res.text();
        if (!res.ok) {
          serverEncryptionOk = false;
          serverEncryptionWarning = '';
          serverEncryptionReason = `deployment-health HTTP ${res.status} (${healthEndpoint})`;
          if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
          return;
        }
        try {
          payload = JSON.parse(rawText);
        } catch {
          const isHtml = /^\s*</.test(rawText);
          serverEncryptionOk = false;
          serverEncryptionWarning = '';
          serverEncryptionReason = isHtml
            ? `deployment-health ने JSON की जगह HTML लौटाया (बैकएंड ${healthEndpoint} उपलब्ध नहीं है)`
            : `deployment-health से अमान्य JSON मिला (${healthEndpoint})`;
          if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
          return;
        }
      }

      const obj = payload && typeof payload === 'object' ? (payload as {checks?: unknown[]; items?: unknown[]}) : null;
      const list = Array.isArray(obj?.items)
        ? (obj!.items as Array<{id?: string; key?: string; status?: string; detail?: string; instruction?: string}>)
        : Array.isArray(obj?.checks)
          ? (obj!.checks as Array<{id?: string; key?: string; status?: string; detail?: string; instruction?: string}>)
          : [];
      const keyCheck = list.find((c) => (c.key ?? c.id) === 'encryption_key');
      if (!keyCheck) {
        serverEncryptionOk = false;
        serverEncryptionWarning = '';
        serverEncryptionReason = 'deployment-health में encryption_key रिपोर्ट नहीं मिली।';
      } else if (keyCheck.status === 'ok') {
        serverEncryptionOk = true;
        serverEncryptionReason = '';
        serverEncryptionWarning = keyCheck.instruction?.trim() || '';
      } else {
        serverEncryptionOk = false;
        serverEncryptionWarning = '';
        serverEncryptionReason =
          [keyCheck.detail, keyCheck.instruction].filter(Boolean).join(' — ') ||
          `encryption_key स्थिति: ${keyCheck.status}`;
      }
    } catch (err) {
      serverEncryptionOk = false;
      serverEncryptionWarning = '';
      serverEncryptionReason = `deployment-health नेटवर्क त्रुटि: ${
        err instanceof Error ? err.message : 'Server unreachable'
      }`;
    }
    if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
  };

  saveSiteBtn.addEventListener('click', () => {
    const valid = getValidSiteOrigin(siteInput.value);
    if (!valid) {
      showBox(siteMsg, getSiteValidationError(siteInput.value), true);
      syncStep2Links('');
      return;
    }
    const rawAdmin = adminSiteInput.value.trim();
    const validAdmin = rawAdmin ? getValidSiteOrigin(rawAdmin) : '';
    if (rawAdmin && !validAdmin) {
      showBox(siteMsg, `Admin URL अमान्य है: ${getSiteValidationError(rawAdmin)}`, true);
      return;
    }
    siteInput.value = valid;
    adminSiteInput.value = validAdmin;
    cachedScript = '';
    persisted = saveWizardState({siteOrigin: valid, adminSiteOrigin: validAdmin});
    const locked = lockSiteOrigin(valid);
    syncStep2Links(valid);
    showBox(
      siteMsg,
      locked
        ? `साइट ${valid}${validAdmin ? ` (+ Admin ${validAdmin})` : ''} सेव व लॉक हो गई। अब चरण 2 से Userscript जोड़ें।`
        : 'साइट लॉक करने में समस्या आई। कृपया पूरा https:// पता जाँचें।',
      !locked
    );
    if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
  });

  siteInput.addEventListener('input', () => {
    cachedScript = '';
    syncStep2Links(siteInput.value);
  });

  adminSiteInput.addEventListener('input', () => {
    cachedScript = '';
    syncStep2Links(siteInput.value || persisted.siteOrigin);
  });

  installBtn.addEventListener('click', () => {
    const valid = getValidSiteOrigin(siteInput.value || persisted.siteOrigin);
    if (!valid) {
      showBox(step2Msg, getSiteValidationError(siteInput.value), true);
      return;
    }
    const url = buildInstallEndpoint(
      typeof window !== 'undefined' ? window.location.origin : '',
      valid,
      false,
      opts.apiBase,
      getCurrentAdminOrigin()
    );
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    showBox(step2Msg, 'Install लिंक खोला गया। एक्सटेंशन में Confirm Installation दबाएँ।');
  });

  markInstalledBtn.addEventListener('click', () => {
    persisted = saveWizardState({acknowledgedSteps: {step2Installed: true}});
    showBox(step2Msg, 'चरण 2 पूरा चिह्नित हो गया। अब नीचे "गेम साइट खोलें (लिंक टैब)" दबाकर लॉग इन करें।');
    if (lastSnap) renderEvaluation(lastSnap, latestDryRunGuard);
  });

  const openLinkedGameSite = (feedbackBox: HTMLElement) => {
    const valid = getValidSiteOrigin(siteInput.value || persisted.siteOrigin);
    if (!valid) {
      showBox(feedbackBox, getSiteValidationError(siteInput.value), true);
      return;
    }
    lockSiteOrigin(valid);
    const opened = typeof window !== 'undefined' ? window.open(valid, 'hbb_game_tab') : null;
    if (opened) {
      engine.setLiveWindow(opened);
      engine.pingLiveBridge();
      showBox(
        feedbackBox,
        `${valid} लिंक टैब में खुल गया। वहाँ लॉग इन करें — HBB पैनल अपने-आप डेटा इस डैशबोर्ड पर भेजेगा।`
      );
    } else {
      showBox(
        feedbackBox,
        'ब्राउज़र ने नया टैब ब्लॉक कर दिया (Popup blocked) — कृपया ब्राउज़र में Popup अनुमति दें या गेम टैब से HBB → Dashboard → "Open in new tab" दबाएँ।',
        true
      );
    }
  };

  openSiteBtn.addEventListener('click', () => {
    openLinkedGameSite(step2Msg);
  });

  openSiteStep3Btn.addEventListener('click', () => {
    openLinkedGameSite(connDiagMsg);
  });

  showScriptBtn.addEventListener('click', () => {
    const valid = getValidSiteOrigin(siteInput.value || persisted.siteOrigin);
    if (!valid) {
      showBox(step2Msg, getSiteValidationError(siteInput.value), true);
      return;
    }
    if (!scriptDrawer.classList.contains('hidden')) {
      scriptDrawer.classList.add('hidden');
      return;
    }
    void (async () => {
      showScriptBtn.disabled = true;
      try {
        if (!cachedScript) cachedScript = await fetchScriptSource(valid);
        scriptArea.value = cachedScript;
        const blob = new Blob([cachedScript], {type: 'text/javascript;charset=utf-8'});
        const blobUrl = URL.createObjectURL(blob);
        downloadLink.href = blobUrl;
        downloadLink.setAttribute('download', 'hbb-my-site.user.js');
        downloadLink.removeAttribute('target');
        downloadLink.removeAttribute('rel');
        scriptDrawer.classList.remove('hidden');
      } catch (err) {
        showBox(
          step2Msg,
          `स्क्रिप्ट लोड नहीं हो सकी: ${err instanceof Error ? err.message : 'त्रुटि'}`,
          true
        );
      } finally {
        showScriptBtn.disabled = false;
      }
    })();
  });

  selectAllBtn.addEventListener('click', () => {
    scriptArea.focus();
    scriptArea.select();
    scriptArea.setSelectionRange(0, scriptArea.value.length);
  });

  copyScriptBtn.addEventListener('click', () => {
    void copyTextSafe(scriptArea.value).then((ok) =>
      showBox(
        step2Msg,
        ok ? 'स्क्रिप्ट कॉपी हो गई।' : 'क्लिपबोर्ड ब्लॉक है; Select all से मैन्युअल कॉपी करें।',
        !ok
      )
    );
  });

  copyBookmarkletBtn.addEventListener('click', () => {
    if (!currentBookmarklet) return;
    void copyTextSafe(currentBookmarklet).then((ok) =>
      showBox(
        step2Msg,
        ok ? 'Bookmarklet कॉपी हो गया। नए बुकमार्क के URL में पेस्ट करें।' : 'नीचे बॉक्स से मैन्युअल कॉपी करें।',
        !ok
      )
    );
  });

  copyWizEmitterBtn.addEventListener('click', () => {
    void copyTextSafe(EMITTER_SCRIPT).then((ok) =>
      showBox(
        emitterCopyMsg,
        ok ? 'HBBEmitter.js कॉपी हो गया।' : 'क्लिपबोर्ड ब्लॉक है; Live → Embed Kit से कॉपी करें।',
        !ok
      )
    );
  });

  copyWizSnippetBtn.addEventListener('click', () => {
    void copyTextSafe(INTEGRATION_SNIPPET).then((ok) =>
      showBox(
        emitterCopyMsg,
        ok ? 'HBBEmitter Integration Snippet कॉपी हो गया।' : 'क्लिपबोर्ड ब्लॉक है; Live → Embed Kit से कॉपी करें।',
        !ok
      )
    );
  });

  const resolveAbsoluteWizardApiUrl = (routePath: string): string => {
    const built = buildWizardApiUrl(routePath, opts.apiBase);
    if (/^https?:\/\//i.test(built)) return built;
    if (typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin)) {
      try {
        return new URL(built, window.location.origin).toString();
      } catch {
        return `${window.location.origin}${built.startsWith('/') ? '' : '/'}${built}`;
      }
    }
    return built;
  };

  if (exposureLiveUrlInput) {
    exposureLiveUrlInput.value = resolveAbsoluteWizardApiUrl('/api/exposure/live');
  }
  copyExposureUrlBtn?.addEventListener('click', () => {
    void copyTextSafe(exposureLiveUrlInput.value).then((ok) =>
      showBox(
        emitterCopyMsg,
        ok ? `Exposure API URL कॉपी हो गया (${exposureLiveUrlInput.value}) — इसे HBB Mobile → Setup → Exposure API URL में पेस्ट करें।` : 'URL मैन्युअल कॉपी करें।',
        !ok
      )
    );
  });
  refreshExposureBtn?.addEventListener('click', () => {
    void refreshExposureStatus();
  });

  refreshHealthBtn.addEventListener('click', () => {
    void refreshServerHealth();
  });

  checkConnBtn.addEventListener('click', () => {
    void (async () => {
      if (checkConnBtn.disabled) return;
      checkConnBtn.disabled = true;
      showBox(connDiagMsg, 'सर्वर और लाइव Bridge की जाँच चल रही है…');

      await refreshServerHealth();

      const snapBefore = engine.getSnapshot();
      const prevPongAt = snapBefore.live.lastPongAt ?? 0;
      const pingRes = engine.pingLiveBridge();
      if (pingRes.sent) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }

      const snapAfter = engine.getSnapshot();
      renderEvaluation(snapAfter, latestDryRunGuard);

      const pongReceived =
        pingRes.sent &&
        snapAfter.live.lastPongAt !== null &&
        snapAfter.live.lastPongAt !== undefined &&
        snapAfter.live.lastPongAt > prevPongAt;

      const serverHealthy = serverHealthOk !== false && serverEncryptionOk === true;
      const failReasons = [serverHealthReason, serverEncryptionReason].filter(Boolean).join(' | ');

      if (!serverHealthy) {
        showBox(
          connDiagMsg,
          `सर्वर जाँच विफल: ${failReasons || 'सर्वर /api/healthz या encryption_key उपलब्ध नहीं है।'}`,
          true
        );
      } else if (!snapAfter.live.originValid) {
        showBox(
          connDiagMsg,
          `सर्वर ठीक (${serverLatencyMs ?? 1} ms), लेकिन चरण 1 में साइट Origin अभी सेट नहीं है।`,
          true
        );
      } else if (pongReceived) {
        showBox(
          connDiagMsg,
          `दोनों तरफ़ लाइव कनेक्शन OK! सर्वर ${serverLatencyMs ?? 1} ms · Userscript Ping ${snapAfter.live.lastPingLatencyMs ?? 0} ms।`
        );
      } else if (pingRes.sent) {
        showBox(
          connDiagMsg,
          'Ping भेजा गया लेकिन गेम टैब से Pong नहीं मिला — कृपया गेम टैब को एक्टिव रखें या रीफ्रेश करें।',
          true
        );
      } else if (snapAfter.live.connected) {
        showBox(
          connDiagMsg,
          `सर्वर (${serverLatencyMs ?? 1} ms) व स्ट्रीम सक्रिय हैं (${snapAfter.live.messageCount} संदेश प्राप्त)।`
        );
      } else {
        showBox(
          connDiagMsg,
          `सर्वर जाँच OK (${serverLatencyMs ?? 1} ms) — अब गेम साइट खोलकर HBB पैनल जोड़ें।`
        );
      }

      checkConnBtn.disabled = false;
    })();
  });

  liveLaunchBtn.addEventListener('click', () => {
    void (async () => {
      if (liveLaunchBtn.disabled) return;
      if (confirmInput.value.trim() !== 'I CONFIRM LIVE') {
        showBox(
          launchMsg,
          'कृपया पहले ऊपर बॉक्स में बिल्कुल "I CONFIRM LIVE" लिखें, फिर LIVE बटन दबाएँ।',
          true
        );
        confirmInput.focus();
        return;
      }
      const ok = await openConfirmDialog({
        title: 'असली LIVE मोड शुरू करें?',
        message:
          'यह आपकी साइट पर असली शर्तें चलाएगा। पहली बार सुरक्षा के लिए starter maxBet सीमा अपने-आप लागू होगी।',
        confirmLabel: 'हाँ, LIVE चालू करें',
        cancelLabel: 'Dry-Run में रहें',
        danger: true,
      });
      if (!ok) {
        showBox(launchMsg, 'Dry-Run अभी भी चालू है (सुरक्षित)।');
        return;
      }
      const starterCap = engine.armLiveStarterCap();
      engine.setLiveDryRun(false);
      onSetDryRunGuard(false);
      engine.setMode('LIVE');
      engine.setBotEnabled(true);
      confirmInput.value = '';
      showBox(
        launchMsg,
        `LIVE मोड चालू हो गया! शुरुआती सुरक्षा सीमा maxBet = ${fmtMoney(starterCap)} लागू है।`
      );
    })();
  });

  killBtn.addEventListener('click', () => {
    engine.killBot();
    engine.setLiveDryRun(true);
    onSetDryRunGuard(true);
    showBox(launchMsg, 'KILL BOT लागू — बॉट तुरंत रोक दिया गया और Dry-Run सुरक्षित है।', true);
  });

  // Restore saved site origin or pre-lock default https://up365.pro (no passwords/secrets)
  if (persisted.adminSiteOrigin && adminSiteInput) {
    adminSiteInput.value = persisted.adminSiteOrigin;
  }
  const engineSnap = engine.getSnapshot();
  const existingEngineOrigin = engineSnap.live.originValid ? engineSnap.live.origin : '';
  const initialOrigin = persisted.siteOrigin || existingEngineOrigin || DEFAULT_SITE_ORIGIN;
  if (initialOrigin) {
    if (!persisted.siteOrigin && !existingEngineOrigin) {
      persisted = saveWizardState({siteOrigin: initialOrigin});
    }
    siteInput.value = initialOrigin;
    syncStep2Links(initialOrigin);
    if (initialOrigin !== existingEngineOrigin) {
      lockSiteOrigin(initialOrigin);
    }
  } else {
    syncStep2Links('');
  }

  const refreshExposureStatus = async () => {
    if (opts.fetchDeploymentHealth && !opts.fetchFn) return;
    try {
      const res = await (opts.fetchFn ?? fetch)(
        buildWizardApiUrl('/api/exposure/status', opts.apiBase),
        {cache: 'no-store'}
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        hasTotals?: boolean;
        dragonTotal?: number | null;
        tigerTotal?: number | null;
        roundId?: string | null;
        ageMs?: number | null;
      };
      if (exposureRelayStatus) {
        if (data.hasTotals) {
          exposureRelayStatus.textContent = `Exposure API सक्रिय (${data.roundId || 'LIVE'}): Dragon ${data.dragonTotal} | Tiger ${data.tigerTotal} (${Math.round((data.ageMs || 0) / 1000)}s पहले)`;
          exposureRelayStatus.className = 'state-box wiz-item-ok';
        } else {
          exposureRelayStatus.textContent = `Exposure API स्थिति: अभी कोई push नहीं आया। Push URL: ${resolveAbsoluteWizardApiUrl('/api/exposure/push')}`;
          exposureRelayStatus.className = 'state-box';
        }
      }
    } catch {
      // Ignore transient status poll error
    }
  };

  void refreshServerHealth();
  void refreshExposureStatus();

  return {
    update(snap: SimulationSnapshot, dryRunGuard: boolean) {
      renderEvaluation(snap, dryRunGuard);
    },
    refreshServerHealth,
    dispose() {
      // Event listeners are scoped to container elements replaced on dispose.
    },
  };
}
