export type SetupStepStatus = 'not_started' | 'ok' | 'failed' | 'pending';

export type SetupUserRole = 'master_admin' | 'operator' | 'auditor';

export interface SetupUserPublic {
  id: number;
  username: string;
  role: SetupUserRole;
  disabled: boolean;
  totpEnabled: boolean;
  failedAttempts: number;
  lockedUntil: string | null;
  createdAt: string;
}

export interface LoginHistoryRow {
  id: number;
  username: string;
  userId: number | null;
  success: boolean;
  reason: string;
  ip: string;
  createdAt: string;
}

export interface HouseAccountRecord {
  id: number;
  label: string;
  houseUsername: string;
  role: SetupUserRole;
  currency: string;
  balance: number;
  active: boolean;
  notes: string;
  createdBy: string;
  createdAt: string;
}

export interface SiteConnectionPublic {
  siteUrl: string;
  adminLoginUrl: string;
  hasHouseUsername: boolean;
  hasHousePassword: boolean;
  hasAdminCredentials: boolean;
  hasApiKey: boolean;
  status: 'disconnected' | 'connected' | 'error';
  lastTestedAt: string | null;
  lastError: string;
  updatedAt: string;
}

export interface DiscoveryEndpoints {
  loginUrl: string;
  roundUrl: string;
  totalsUrl: string;
  balanceUrl: string;
  betUrl: string;
  wsUrl: string;
  openApiUrl: string;
}

export interface DiscoveryFieldMapping {
  roundId: string;
  timer: string;
  dragonTotal: string;
  tigerTotal: string;
  tieTotal: string;
  balance: string;
  betSide: string;
  betAmount: string;
}

export type FieldConfidence = 'high' | 'medium' | 'low' | 'unmapped';

export interface DiscoveryPollSample {
  polledAt: string;
  roundId: string | null;
  timer: number | null;
  dragonTotal: number | null;
  tigerTotal: number | null;
  tieTotal: number | null;
  balance: number | null;
  ok: boolean;
  note: string;
}

export interface ApiDiscoveryState {
  siteUrl: string;
  endpoints: DiscoveryEndpoints;
  fieldMapping: DiscoveryFieldMapping;
  confidence: Record<keyof DiscoveryFieldMapping, FieldConfidence>;
  pollSamples: DiscoveryPollSample[];
  verified: boolean;
  totalsAvailable: boolean;
  houseOnlyTotalsUrl: string;
  capturedRequestNotes: string;
  blockedReason: string;
  updatedAt: string;
}

export type BetLimitPreset =
  | '200'
  | '500'
  | '1000'
  | '2000'
  | '5000'
  | '10000'
  | 'custom';

export interface SetupStrategyRiskSettings {
  strategy: 'lowest' | 'exposure';
  threshold: number;
  lastNSeconds: number;
  maxEntriesPerRound: number;
  tieBetOnEqual: boolean;
  tieBetAmount: number;
  maxTieBet: number;
  payoutDragon: number;
  payoutTiger: number;
  payoutTie: number;
  maxVpPerRound: number;
  maxDailyLoss: number;
  minBalance: number;
  exposureThreshold: number;
  circuitBreakerEnabled: boolean;
  duplicateEntryProtection: boolean;
  staleDataSeconds: number;
  betStep: number;
  dtTieRefund: number;
}

export interface SetupSettingsBundle {
  betLimitPreset: BetLimitPreset;
  betLimit: number;
  settings: SetupStrategyRiskSettings;
  dailyLossWarning: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface SelfTestItemResult {
  key: string;
  label: string;
  status: 'pass' | 'fail' | 'pending';
  detail: string;
}

export interface SelfTestReport {
  ranAt: string;
  overall: SetupStepStatus;
  items: SelfTestItemResult[];
  plannedSide: 'Dragon' | 'Tiger' | 'Tie' | null;
  plannedAmount: number;
  betPlaced: false;
}

export interface LiveStatusStripState {
  connection: 'connected' | 'disconnected' | 'error';
  roundId: string;
  timer: number | null;
  dragonTotal: number | null;
  tigerTotal: number | null;
  tieTotal: number | null;
  balance: number | null;
  running: boolean;
  dryRun: boolean;
  manualOverride: boolean;
  killed: boolean;
  lastError: string;
  blockedReason: string | null;
  updatedAt: string;
}

export interface SetupAuditRow {
  id: number;
  actor: string;
  action: string;
  category: string;
  detail: string;
  createdAt: string;
}

export interface BackupMeta {
  id: string;
  createdBy: string;
  createdAt: string;
}

export interface DeploymentHealthCheckItem {
  key: string;
  label: string;
  status: SetupStepStatus;
  detail: string;
  instruction?: string;
}

export interface StepSummary {
  step: number;
  key: string;
  title: string;
  status: SetupStepStatus;
  reason: string;
}

export interface SetupBootstrapState {
  needsMasterAdmin: boolean;
  setupTokenRequired: boolean;
  require2fa: boolean;
  aiAvailable: boolean;
  ephemeralDiskWarning?: string | null;
  authenticated: boolean;
  user: SetupUserPublic | null;
  csrfToken: string;
  steps: StepSummary[];
  completedCount: number;
  totalSteps: number;
  startAllowed: boolean;
  blockingStep: number | null;
  blockingReason: string | null;
  connection: SiteConnectionPublic;
  discovery: ApiDiscoveryState;
  settingsBundle: SetupSettingsBundle;
  lastSelfTest: SelfTestReport | null;
  liveStrip: LiveStatusStripState;
  deploymentHealth: DeploymentHealthCheckItem[];
  users: SetupUserPublic[];
  houseAccounts: HouseAccountRecord[];
  loginHistory: LoginHistoryRow[];
  auditLog: SetupAuditRow[];
  backups: BackupMeta[];
  quickStartError?: string;
}
