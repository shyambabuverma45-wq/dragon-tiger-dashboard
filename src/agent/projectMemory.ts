import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActivityLogEntry,
  AgentTask,
  AIConfig,
  ChatMessageRecord,
  CloudAIProviderId,
  ConversationRecord,
  ErrorReportEntry,
  FileChangeRecord,
  ProjectMemoryState,
  TestStatusSummary,
  TokenUsage,
  WebsiteProfile,
} from './types.ts';

function scanWorkspaceModules(workspaceRoot: string): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    for (const entry of entries) {
      if (
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === '.git' ||
        entry.name === '.agent-data'
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|js|css|html|json)$/i.test(entry.name)) {
        results.push(path.relative(workspaceRoot, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(path.join(workspaceRoot, 'src'));
  if (fs.existsSync(path.join(workspaceRoot, 'public/hbb-mobile.user.js'))) {
    results.push('public/hbb-mobile.user.js');
  }
  if (fs.existsSync(path.join(workspaceRoot, 'server.ts'))) {
    results.push('server.ts');
  }
  return results.sort();
}

function createInitialConversation(): ConversationRecord {
  const now = new Date().toISOString();
  return {
    id: `conv-${crypto.randomUUID().slice(0, 8)}`,
    title: 'Primary Agent Session',
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function buildDefaultMemory(workspaceRoot: string): ProjectMemoryState {
  const initialConv = createInitialConversation();
  return {
    version: 1,
    architecture:
      'Full-stack Dragon Tiger House Exposure Bot: Express + Vite Node 22 backend (server.ts + src/agent/*) hosting Cloud AI Orchestrator & Encrypted Local Project Agent, paired with Vanilla TypeScript + XR Blocks + Three.js frontend (src/engine/DragonTigerEngine.ts, src/ui/*, src/xr/*) and HBB Mobile Userscript (public/hbb-mobile.user.js).',
    techStack: [
      'Node.js 22 (native strip-types)',
      'TypeScript 7 (strict)',
      'Express 5 + Vite 8',
      '@google/genai + OpenAI-Compatible Provider Adapter',
      'Three.js + XR Blocks',
      'Tampermonkey / Violentmonkey Userscript (v1.2.0)',
    ],
    modules: scanWorkspaceModules(workspaceRoot),
    completedFeatures: [
      'Dragon Tiger House Exposure Simulation & Live Mode Engine',
      'Lowest-Side & Exposure-Gap Hedging Strategies with Safety Limits',
      'Origin-Verified HBB postMessage Live Bridge & Self-Test Feed',
      'Live Card Reveal & Round P&L Settlement',
      '35 Side Bet Markets (Dragon/Tiger Even/Odd/Red/Black, Pair, Rank A-K)',
      'Cloud AI Autonomous Agent, Tool Engine, Task Manager & Encrypted Bridge',
    ],
    pendingTasks: [
      'Verify Side Bet selectors against an authorized live table DOM when URL is provided',
    ],
    decisions: [
      'VP-Only policy strictly enforced: Virtual Points only, no real money, deposits, withdrawals, or unauthorized external side-bet wagers.',
      'API keys stay exclusively in server-side process.env; never exposed to browser.',
      'No inline styles in src/ui/; all dashboard styles reside in src/styles/*.css.',
    ],
    currentBugs: [],
    websiteProfiles: [],
    testingStatus: {
      lastRunAt: null,
      testsPassed: null,
      testsFailed: null,
      lintPassed: null,
      buildPassed: null,
      lastOutput: 'Not run yet in this session.',
    },
    aiConfig: {
      ...(process.env.ANTHROPIC_API_KEY?.trim()
        ? {provider: 'claude' as const, model: 'claude-opus-5-5'}
        : {provider: 'gemini' as const, model: 'gemini-4-hydrogen'}),
      thinkingDepth: 'medium',
      maxStepsPerTask: 8,
      autoRunSafeTools: true,
      customOpenAIModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    },
    apiUsage: {
      totalRequests: 0,
      failedRequests: 0,
      totalRetries: 0,
      totalFallbacks: 0,
      rateLimitHits429: 0,
      serviceUnavailable503: 0,
      recentRequestsPerMinute: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      lastLatencyMs: null,
      lastProvider: null,
      lastModel: null,
      byModel: {},
    },
    conversations: [initialConv],
    activeConversationId: initialConv.id,
    tasks: [],
    fileChanges: [],
    activityLog: [],
    errorReports: [],
  };
}

/** Keeps a model saved for one provider from being sent to another. */
export function modelForProvider(provider: CloudAIProviderId, model: string): string {
  if (provider === 'gemini') return model.startsWith('gemini-') ? model : 'gemini-3.1-flash-lite';
  if (provider === 'claude') return model.startsWith('claude-') ? model : 'claude-opus-5-5';
  return /^(gemini|claude)-/.test(model) ? 'gpt-4o-mini' : model;
}

export class ProjectMemoryStore {
  private workspaceRoot: string;
  private dataDir: string;
  private backupsDir: string;
  private memoryPath: string;
  private state: ProjectMemoryState;

  constructor(workspaceRoot: string, dataSubDir = '.agent-data') {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.dataDir = path.join(this.workspaceRoot, dataSubDir);
    this.backupsDir = path.join(this.dataDir, 'backups');
    this.memoryPath = path.join(this.dataDir, 'memory.json');
    fs.mkdirSync(this.backupsDir, {recursive: true});
    this.state = this.loadOrInit();
  }

  private loadOrInit(): ProjectMemoryState {
    if (fs.existsSync(this.memoryPath)) {
      try {
        const raw = fs.readFileSync(this.memoryPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<ProjectMemoryState>;
        const defaults = buildDefaultMemory(this.workspaceRoot);
        const merged: ProjectMemoryState = {
          ...defaults,
          ...parsed,
          aiConfig: {...defaults.aiConfig, ...(parsed.aiConfig ?? {})},
          apiUsage: {...defaults.apiUsage, ...(parsed.apiUsage ?? {})},
          testingStatus: {...defaults.testingStatus, ...(parsed.testingStatus ?? {})},
          modules: scanWorkspaceModules(this.workspaceRoot),
        };
        if (!Array.isArray(merged.conversations) || merged.conversations.length === 0) {
          const conv = createInitialConversation();
          merged.conversations = [conv];
          merged.activeConversationId = conv.id;
        }
        return merged;
      } catch {
        // Fallback to clean defaults if corrupted
      }
    }
    const fresh = buildDefaultMemory(this.workspaceRoot);
    this.state = fresh;
    this.persist();
    return fresh;
  }

  private persist(): void {
    fs.mkdirSync(this.dataDir, {recursive: true});
    fs.writeFileSync(this.memoryPath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  getSnapshot(): ProjectMemoryState {
    this.state.modules = scanWorkspaceModules(this.workspaceRoot);
    return structuredClone(this.state);
  }

  refreshModules(): string[] {
    this.state.modules = scanWorkspaceModules(this.workspaceRoot);
    this.persist();
    return [...this.state.modules];
  }

  updateAIConfig(partial: Partial<AIConfig>): AIConfig {
    const next: AIConfig = {...this.state.aiConfig};
    if (
      partial.provider === 'gemini' ||
      partial.provider === 'openai-compatible' ||
      partial.provider === 'claude'
    ) {
      next.provider = partial.provider;
    }
    if (typeof partial.model === 'string' && partial.model.trim()) {
      next.model = partial.model.trim().slice(0, 80);
    }
    next.model = modelForProvider(next.provider, next.model);
    if (
      partial.thinkingDepth === 'low' ||
      partial.thinkingDepth === 'medium' ||
      partial.thinkingDepth === 'high'
    ) {
      next.thinkingDepth = partial.thinkingDepth;
    }
    if (typeof partial.maxStepsPerTask === 'number' && Number.isFinite(partial.maxStepsPerTask)) {
      next.maxStepsPerTask = Math.min(16, Math.max(1, Math.round(partial.maxStepsPerTask)));
    }
    if (typeof partial.autoRunSafeTools === 'boolean') {
      next.autoRunSafeTools = partial.autoRunSafeTools;
    }
    if (typeof partial.customOpenAIModel === 'string') {
      const cleanCustom = partial.customOpenAIModel.trim().slice(0, 80);
      next.customOpenAIModel = cleanCustom === '123456' ? '' : cleanCustom;
    }
    this.state.aiConfig = next;
    this.persist();
    return {...next};
  }

  recordUsage(
    provider: CloudAIProviderId,
    model: string,
    usage: TokenUsage,
    latencyMs: number,
    failed = false,
    metrics?: {
      retries?: number;
      fallbacks?: number;
      rateLimitHits429?: number;
      serviceUnavailable503?: number;
      recentRequestsPerMinute?: number;
    }
  ): void {
    const u = this.state.apiUsage;
    u.totalRequests += 1;
    if (failed) u.failedRequests += 1;
    u.totalRetries = (u.totalRetries ?? 0) + (metrics?.retries ?? 0);
    u.totalFallbacks = (u.totalFallbacks ?? 0) + (metrics?.fallbacks ?? 0);
    u.rateLimitHits429 = (u.rateLimitHits429 ?? 0) + (metrics?.rateLimitHits429 ?? 0);
    u.serviceUnavailable503 = (u.serviceUnavailable503 ?? 0) + (metrics?.serviceUnavailable503 ?? 0);
    if (typeof metrics?.recentRequestsPerMinute === 'number') {
      u.recentRequestsPerMinute = metrics.recentRequestsPerMinute;
    }
    u.promptTokens += usage.promptTokens;
    u.completionTokens += usage.completionTokens;
    u.totalTokens += usage.totalTokens;
    u.lastLatencyMs = Math.round(latencyMs);
    u.lastProvider = provider;
    u.lastModel = model;
    const key = `${provider}:${model}`;
    const existing = u.byModel[key] ?? {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };
    existing.requests += 1;
    existing.promptTokens += usage.promptTokens;
    existing.completionTokens += usage.completionTokens;
    existing.totalTokens += usage.totalTokens;
    u.byModel[key] = existing;
    this.persist();
  }

  createConversation(title?: string): ConversationRecord {
    const now = new Date().toISOString();
    const conv: ConversationRecord = {
      id: `conv-${crypto.randomUUID().slice(0, 8)}`,
      title: (title || 'New Agent Task').trim().slice(0, 60),
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.state.conversations.unshift(conv);
    if (this.state.conversations.length > 30) {
      this.state.conversations.length = 30;
    }
    this.state.activeConversationId = conv.id;
    this.persist();
    return structuredClone(conv);
  }

  setActiveConversation(conversationId: string): ConversationRecord | null {
    const found = this.state.conversations.find((c) => c.id === conversationId);
    if (!found) return null;
    this.state.activeConversationId = found.id;
    this.persist();
    return structuredClone(found);
  }

  getConversation(conversationId?: string): ConversationRecord {
    const id = conversationId || this.state.activeConversationId;
    const found = this.state.conversations.find((c) => c.id === id);
    if (found) return found;
    return this.state.conversations[0];
  }

  appendMessage(conversationId: string, msg: ChatMessageRecord): void {
    const conv = this.getConversation(conversationId);
    conv.messages.push(msg);
    if (conv.messages.length === 1 && msg.role === 'user') {
      conv.title = msg.content.slice(0, 48).replace(/\s+/g, ' ').trim() || conv.title;
    }
    conv.updatedAt = new Date().toISOString();
    if (conv.messages.length > 80) {
      conv.messages = conv.messages.slice(-80);
    }
    this.persist();
  }

  upsertTask(task: AgentTask): void {
    const idx = this.state.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      this.state.tasks[idx] = structuredClone(task);
    } else {
      this.state.tasks.unshift(structuredClone(task));
    }
    if (this.state.tasks.length > 40) {
      this.state.tasks.length = 40;
    }
    this.persist();
  }

  getTask(taskId: string): AgentTask | null {
    const found = this.state.tasks.find((t) => t.id === taskId);
    return found ? structuredClone(found) : null;
  }

  deleteTask(taskId: string): boolean {
    const prevLen = this.state.tasks.length;
    this.state.tasks = this.state.tasks.filter((t) => t.id !== taskId);
    this.state.errorReports = this.state.errorReports.filter((e) => !e.source.includes(taskId));
    if (this.state.tasks.length !== prevLen) {
      this.persist();
      return true;
    }
    return false;
  }

  clearTasks(): void {
    this.state.tasks = this.state.tasks.filter((t) => t.status === 'running');
    this.state.errorReports = [];
    this.persist();
  }

  saveBackupForFile(relativePath: string, absolutePath: string): string | null {
    if (!fs.existsSync(absolutePath)) return null;
    const backupId = `bk-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const backupPath = path.join(this.backupsDir, `${backupId}.json`);
    const content = fs.readFileSync(absolutePath, 'utf8');
    fs.writeFileSync(
      backupPath,
      JSON.stringify({backupId, relativePath, content, createdAt: new Date().toISOString()}),
      'utf8'
    );
    return backupId;
  }

  readBackup(backupId: string): {relativePath: string; content: string} | null {
    if (!/^[a-zA-Z0-9\-_]+$/.test(backupId)) return null;
    const backupPath = path.join(this.backupsDir, `${backupId}.json`);
    if (!fs.existsSync(backupPath)) return null;
    return JSON.parse(fs.readFileSync(backupPath, 'utf8')) as {
      relativePath: string;
      content: string;
    };
  }

  recordFileChange(entry: Omit<FileChangeRecord, 'id' | 'timestamp'>): FileChangeRecord {
    const rec: FileChangeRecord = {
      id: `chg-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.state.fileChanges.unshift(rec);
    if (this.state.fileChanges.length > 60) {
      this.state.fileChanges.length = 60;
    }
    this.persist();
    return rec;
  }

  markFileChangeRolledBack(changeId: string): void {
    const found = this.state.fileChanges.find((c) => c.id === changeId);
    if (found) {
      found.rolledBack = true;
      this.persist();
    }
  }

  logActivity(
    kind: ActivityLogEntry['kind'],
    title: string,
    detail: string
  ): void {
    this.state.activityLog.unshift({
      id: `act-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      kind,
      title: title.slice(0, 80),
      detail: detail.slice(0, 300),
    });
    if (this.state.activityLog.length > 100) {
      this.state.activityLog.length = 100;
    }
    this.persist();
  }

  recordError(source: string, message: string): void {
    this.state.errorReports.unshift({
      id: `err-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      source,
      message: message.slice(0, 500),
      resolved: false,
    });
    if (this.state.errorReports.length > 40) {
      this.state.errorReports.length = 40;
    }
    this.persist();
  }

  updateTestingStatus(update: Partial<TestStatusSummary>): void {
    this.state.testingStatus = {
      ...this.state.testingStatus,
      ...update,
      lastRunAt: new Date().toISOString(),
    };
    this.persist();
  }

  upsertWebsiteProfile(profile: WebsiteProfile): WebsiteProfile {
    const idx = this.state.websiteProfiles.findIndex(
      (p) => p.id === profile.id || p.origin === profile.origin
    );
    if (idx >= 0) {
      this.state.websiteProfiles[idx] = profile;
    } else {
      this.state.websiteProfiles.unshift(profile);
    }
    this.persist();
    return profile;
  }

  deleteWebsiteProfile(idOrOrigin: string): boolean {
    const before = this.state.websiteProfiles.length;
    this.state.websiteProfiles = this.state.websiteProfiles.filter(
      (p) => p.id !== idOrOrigin && p.origin !== idOrOrigin
    );
    if (this.state.websiteProfiles.length !== before) {
      this.persist();
      return true;
    }
    return false;
  }

  addMemoryNotes(update: {
    completedFeature?: string;
    pendingTask?: string;
    decision?: string;
    bug?: string;
    resolveBug?: string;
  }): void {
    if (update.completedFeature && !this.state.completedFeatures.includes(update.completedFeature)) {
      this.state.completedFeatures.push(update.completedFeature);
    }
    if (update.pendingTask && !this.state.pendingTasks.includes(update.pendingTask)) {
      this.state.pendingTasks.push(update.pendingTask);
    }
    if (update.decision && !this.state.decisions.includes(update.decision)) {
      this.state.decisions.push(update.decision);
    }
    if (update.bug && !this.state.currentBugs.includes(update.bug)) {
      this.state.currentBugs.push(update.bug);
    }
    if (update.resolveBug) {
      this.state.currentBugs = this.state.currentBugs.filter((b) => b !== update.resolveBug);
    }
    this.persist();
  }

  createStoreBackup(): string {
    const backupId = `store-${Date.now()}`;
    const backupPath = path.join(this.backupsDir, `${backupId}.json`);
    fs.writeFileSync(backupPath, JSON.stringify(this.state, null, 2), 'utf8');
    return backupId;
  }

  resetVolatileStoreWithBackup(): string {
    const backupId = this.createStoreBackup();
    const fresh = buildDefaultMemory(this.workspaceRoot);
    fresh.aiConfig = this.state.aiConfig;
    this.state = fresh;
    this.persist();
    return backupId;
  }
}
