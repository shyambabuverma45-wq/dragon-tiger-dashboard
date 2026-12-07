export type CloudAIProviderId = 'gemini' | 'openai-compatible' | 'claude';

export type ThinkingDepth = 'low' | 'medium' | 'high';

export interface AIConfig {
  provider: CloudAIProviderId;
  model: string;
  thinkingDepth: ThinkingDepth;
  maxStepsPerTask: number;
  autoRunSafeTools: boolean;
  customOpenAIModel: string;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface ProviderHealthSnapshot {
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
  recentRequestsPerMinute: number;
  lastErrorCode?: number;
  lastError?: string;
  openedAt?: string;
  nextProbeAt?: string;
  cooldownRemainingMs: number;
}

export interface ProviderStatus {
  id: CloudAIProviderId;
  label: string;
  configured: boolean;
  defaultModel: string;
  availableModels: string[];
  notes: string;
  health?: ProviderHealthSnapshot;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface APIUsageStats {
  totalRequests: number;
  failedRequests: number;
  totalRetries?: number;
  totalFallbacks?: number;
  rateLimitHits429?: number;
  serviceUnavailable503?: number;
  recentRequestsPerMinute?: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  lastLatencyMs: number | null;
  lastProvider: CloudAIProviderId | null;
  lastModel: string | null;
  byModel: Record<
    string,
    {
      requests: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    }
  >;
}

export type PermissionDecision = 'autonomous' | 'approval_required' | 'blocked';

export interface PermissionClassification {
  decision: PermissionDecision;
  category:
    | 'safe_read'
    | 'safe_code_edit'
    | 'safe_check'
    | 'production_deploy'
    | 'database_destructive'
    | 'user_account_change'
    | 'permission_change'
    | 'external_financial'
    | 'sensitive_config'
    | 'vp_policy_violation'
    | 'security_violation';
  reason: string;
}

export interface AgentToolParameterProperty {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description: string;
  enum?: string[];
}

export interface AgentToolDefinition {
  name: string;
  displayName: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, AgentToolParameterProperty>;
    required: string[];
  };
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface NormalizedToolResult {
  callId: string;
  name: string;
  ok: boolean;
  permission: PermissionDecision;
  summary: string;
  output: unknown;
  approvalRequired?: boolean;
  error?: string;
}

export interface ChatToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  permission: PermissionDecision;
  ok: boolean;
  summary: string;
  outputPreview: string;
  timestamp: string;
}

export interface ChatMessageRecord {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  model?: string;
  provider?: CloudAIProviderId;
  usage?: TokenUsage;
  toolTraces?: ChatToolTrace[];
  taskId?: string;
  error?: string;
  retryCount?: number;
  fallbackUsed?: boolean;
}

export interface ConversationRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessageRecord[];
}

export type TaskStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'awaiting_approval'
  | 'cancelled';

export interface TaskStep {
  id: string;
  title: string;
  toolName: string;
  args: Record<string, unknown>;
  dependsOn: string[];
  status: TaskStepStatus;
  permission: PermissionDecision;
  permissionReason: string;
  retries: number;
  maxRetries: number;
  resultSummary?: string;
  output?: unknown;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export type AgentTaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskRecoveryStatus =
  | 'none'
  | 'awaiting_summary_retry'
  | 'resumed'
  | 'recovered'
  | 'circuit_open';

export type TaskCheckpointPhase =
  | 'planning'
  | 'tools_executed'
  | 'summarizing'
  | 'completed';

export interface FallbackRecord {
  fromProvider: CloudAIProviderId;
  fromModel: string;
  toProvider: CloudAIProviderId;
  toModel: string;
  reason: string;
  timestamp: string;
}

export interface AgentTask {
  id: string;
  conversationId: string;
  title: string;
  prompt: string;
  status: AgentTaskStatus;
  createdAt: string;
  updatedAt: string;
  steps: TaskStep[];
  pendingApprovalStepId?: string;
  finalSummary?: string;
  error?: string;
  recoveryStatus?: TaskRecoveryStatus;
  checkpointPhase?: TaskCheckpointPhase;
  retryCount?: number;
  activeProvider?: CloudAIProviderId;
  activeModel?: string;
  fallbackUsed?: boolean;
  fallbackHistory?: FallbackRecord[];
  partialAssistantText?: string;
  executedStepKeys?: string[];
}

export interface FileChangeRecord {
  id: string;
  timestamp: string;
  filePath: string;
  action: 'create' | 'update' | 'patch' | 'rollback';
  backupId: string | null;
  summary: string;
  rolledBack: boolean;
}

export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  kind: 'chat' | 'tool' | 'approval' | 'task' | 'browser' | 'memory' | 'error';
  title: string;
  detail: string;
}

export interface ErrorReportEntry {
  id: string;
  timestamp: string;
  source: string;
  message: string;
  resolved: boolean;
}

export interface WebsiteProfile {
  id: string;
  name: string;
  origin: string;
  url: string;
  status: 'unverified' | 'inspected' | 'connected';
  verifiedMainSelectors: Record<string, string>;
  verifiedSideBetSelectors: Record<string, string>;
  notes: string;
  lastInspectedAt: string;
}

export interface TestStatusSummary {
  lastRunAt: string | null;
  testsPassed: number | null;
  testsFailed: number | null;
  lintPassed: boolean | null;
  buildPassed: boolean | null;
  lastOutput: string;
}

export interface ProjectMemoryState {
  version: number;
  architecture: string;
  techStack: string[];
  modules: string[];
  completedFeatures: string[];
  pendingTasks: string[];
  decisions: string[];
  currentBugs: string[];
  websiteProfiles: WebsiteProfile[];
  testingStatus: TestStatusSummary;
  aiConfig: AIConfig;
  apiUsage: APIUsageStats;
  conversations: ConversationRecord[];
  activeConversationId: string;
  tasks: AgentTask[];
  fileChanges: FileChangeRecord[];
  activityLog: ActivityLogEntry[];
  errorReports: ErrorReportEntry[];
}

export interface AgentBootstrapPayload {
  providers: ProviderStatus[];
  providerHealth?: ProviderHealthSnapshot[];
  memory: ProjectMemoryState;
  tools: AgentToolDefinition[];
  vpPolicy: string[];
  bridgeChannel: {
    algorithm: string;
    authenticated: boolean;
    mode: string;
  };
}

export type AgentSSEEvent =
  | {type: 'start'; conversationId: string; taskId: string; provider: CloudAIProviderId; model: string}
  | {type: 'delta'; text: string}
  | {type: 'task_update'; task: AgentTask}
  | {type: 'tool_start'; callId: string; name: string; args: Record<string, unknown>; permission: PermissionDecision}
  | {type: 'tool_result'; result: NormalizedToolResult}
  | {type: 'approval_required'; taskId: string; step: TaskStep}
  | {
      type: 'retry';
      provider: CloudAIProviderId;
      model: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      statusCode?: number;
    }
  | {
      type: 'fallback';
      fromProvider: CloudAIProviderId;
      fromModel: string;
      toProvider: CloudAIProviderId;
      toModel: string;
      reason: string;
    }
  | {type: 'circuit_state'; snapshot: ProviderHealthSnapshot}
  | {type: 'recovery_checkpoint'; taskId: string; phase: TaskCheckpointPhase; completedSteps: number}
  | {type: 'usage'; usage: TokenUsage; stats: APIUsageStats}
  | {type: 'done'; message: ChatMessageRecord; task: AgentTask; memory: ProjectMemoryState}
  | {type: 'error'; error: string; task?: AgentTask};
