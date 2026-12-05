import crypto from 'node:crypto';
import type {ProjectMemoryStore} from './projectMemory.ts';
import {classifyToolAction} from './securityPolicy.ts';
import type {ToolExecutionEngine} from './toolEngine.ts';
import type {
  AgentTask,
  CloudAIProviderId,
  FallbackRecord,
  NormalizedToolCall,
  NormalizedToolResult,
  TaskCheckpointPhase,
  TaskRecoveryStatus,
  TaskStep,
} from './types.ts';

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(',')}}`;
}

export function computeToolExecutionKey(
  toolName: string,
  args: Record<string, unknown>
): string {
  return crypto
    .createHash('sha256')
    .update(`${toolName}:${stableSerialize(args)}`)
    .digest('hex')
    .slice(0, 16);
}

const MUTATING_FILE_TOOLS = new Set([
  'write_project_file',
  'patch_project_file',
  'generate_code_module',
  'rollback_project_file',
]);

export class AutonomousTaskManager {
  private memory: ProjectMemoryStore;
  private tools: ToolExecutionEngine;
  private activeControllers = new Map<string, AbortController>();

  constructor(memory: ProjectMemoryStore, tools: ToolExecutionEngine) {
    this.memory = memory;
    this.tools = tools;
  }

  createTask(
    conversationId: string,
    prompt: string,
    title?: string,
    meta?: {provider?: CloudAIProviderId; model?: string}
  ): AgentTask {
    const now = new Date().toISOString();
    const task: AgentTask = {
      id: `task-${crypto.randomUUID().slice(0, 8)}`,
      conversationId,
      title: (title || prompt).replace(/\s+/g, ' ').trim().slice(0, 72) || 'Agent Task',
      prompt,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      steps: [],
      recoveryStatus: 'none',
      checkpointPhase: 'planning',
      retryCount: 0,
      activeProvider: meta?.provider,
      activeModel: meta?.model,
      fallbackUsed: false,
      fallbackHistory: [],
      executedStepKeys: [],
    };
    this.memory.upsertTask(task);
    this.memory.logActivity('task', 'Task started', task.title);
    return task;
  }

  registerSignal(taskId: string, controller: AbortController): void {
    this.activeControllers.set(taskId, controller);
  }

  clearSignal(taskId: string): void {
    this.activeControllers.delete(taskId);
  }

  isCancelled(taskId: string): boolean {
    const task = this.memory.getTask(taskId);
    return task?.status === 'cancelled';
  }

  updateCheckpoint(
    task: AgentTask,
    patch: {
      checkpointPhase?: TaskCheckpointPhase;
      recoveryStatus?: TaskRecoveryStatus;
      retryCount?: number;
      activeProvider?: CloudAIProviderId;
      activeModel?: string;
      fallbackUsed?: boolean;
      fallbackHistory?: FallbackRecord[];
      partialAssistantText?: string;
    }
  ): AgentTask {
    if (patch.checkpointPhase !== undefined) task.checkpointPhase = patch.checkpointPhase;
    if (patch.recoveryStatus !== undefined) task.recoveryStatus = patch.recoveryStatus;
    if (patch.retryCount !== undefined) task.retryCount = patch.retryCount;
    if (patch.activeProvider !== undefined) task.activeProvider = patch.activeProvider;
    if (patch.activeModel !== undefined) task.activeModel = patch.activeModel;
    if (patch.fallbackUsed !== undefined) task.fallbackUsed = patch.fallbackUsed;
    if (patch.fallbackHistory !== undefined) task.fallbackHistory = [...patch.fallbackHistory];
    if (patch.partialAssistantText !== undefined) {
      task.partialAssistantText = patch.partialAssistantText.slice(0, 4000);
    }
    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);
    return task;
  }

  cancelTask(taskId: string): AgentTask | null {
    const task = this.memory.getTask(taskId);
    if (!task) return null;
    this.activeControllers.get(taskId)?.abort();
    this.activeControllers.delete(taskId);

    task.status = 'cancelled';
    task.updatedAt = new Date().toISOString();
    for (const step of task.steps) {
      if (step.status === 'pending' || step.status === 'running' || step.status === 'awaiting_approval') {
        step.status = 'cancelled';
      }
    }
    this.memory.upsertTask(task);
    this.memory.logActivity('task', 'Task cancelled', task.title);
    return task;
  }

  private findReusableCompletedStep(
    task: AgentTask,
    call: NormalizedToolCall,
    stepKey: string
  ): TaskStep | null {
    const idx = [...task.steps]
      .reverse()
      .findIndex(
        (s) =>
          s.status === 'completed' &&
          computeToolExecutionKey(s.toolName, s.args) === stepKey
      );
    if (idx < 0) return null;

    const actualIndex = task.steps.length - 1 - idx;
    const matched = task.steps[actualIndex];

    // If a file was modified AFTER a previous read_project_file step, allow re-reading fresh content
    if (call.name === 'read_project_file' && typeof call.args.filePath === 'string') {
      const targetPath = call.args.filePath;
      const modifiedAfterRead = task.steps.slice(actualIndex + 1).some(
        (later) =>
          later.status === 'completed' &&
          MUTATING_FILE_TOOLS.has(later.toolName) &&
          later.args.filePath === targetPath
      );
      if (modifiedAfterRead) return null;
    }

    return matched;
  }

  addAndRunStep(
    task: AgentTask,
    call: NormalizedToolCall,
    dependsOn: string[] = []
  ): Promise<{
    task: AgentTask;
    step: TaskStep;
    result: NormalizedToolResult;
    deduplicated?: boolean;
  }> {
    return this.executeStep(task, call, dependsOn, false);
  }

  private async executeStep(
    task: AgentTask,
    call: NormalizedToolCall,
    dependsOn: string[],
    approvedByUser: boolean
  ): Promise<{
    task: AgentTask;
    step: TaskStep;
    result: NormalizedToolResult;
    deduplicated?: boolean;
  }> {
    // Check dependencies
    for (const depId of dependsOn) {
      const dep = task.steps.find((s) => s.id === depId);
      if (dep && dep.status !== 'completed') {
        throw new Error(`Step dependency "${dep.title}" is not completed.`);
      }
    }

    const stepKey = computeToolExecutionKey(call.name, call.args);
    const existingCompleted = this.findReusableCompletedStep(task, call, stepKey);
    if (existingCompleted) {
      const dedupResult: NormalizedToolResult = {
        callId: call.id || existingCompleted.id,
        name: call.name,
        ok: true,
        permission: existingCompleted.permission,
        summary: `[Skipped duplicate execution] ${existingCompleted.resultSummary || existingCompleted.toolName}`,
        output: existingCompleted.output,
      };
      return {
        task,
        step: existingCompleted,
        result: dedupResult,
        deduplicated: true,
      };
    }

    const perm = classifyToolAction(call.name, call.args);
    const step: TaskStep = {
      id: call.id || `step-${task.steps.length + 1}`,
      title: `${call.name}`,
      toolName: call.name,
      args: call.args,
      dependsOn,
      status: 'running',
      permission: perm.decision,
      permissionReason: perm.reason,
      retries: 0,
      maxRetries: 1,
      startedAt: new Date().toISOString(),
    };
    task.steps.push(step);
    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);

    const result = await this.runWithRetry(step, call, approvedByUser);
    if (result.approvalRequired) {
      step.status = 'awaiting_approval';
      step.resultSummary = result.summary;
      task.status = 'awaiting_approval';
      task.pendingApprovalStepId = step.id;
    } else if (result.ok) {
      step.status = 'completed';
      step.resultSummary = result.summary;
      step.output = result.output;
      step.completedAt = new Date().toISOString();
      const keys = new Set(task.executedStepKeys ?? []);
      keys.add(stepKey);
      task.executedStepKeys = [...keys];
      task.checkpointPhase = 'tools_executed';
    } else {
      step.status = 'failed';
      step.resultSummary = result.summary;
      step.error = result.error || result.summary;
      step.output = result.output;
      step.completedAt = new Date().toISOString();
    }

    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);
    return {task, step, result, deduplicated: false};
  }

  private async runWithRetry(
    step: TaskStep,
    call: NormalizedToolCall,
    approvedByUser: boolean
  ): Promise<NormalizedToolResult> {
    let result = await this.tools.execute(call, approvedByUser);
    while (!result.ok && !result.approvalRequired && result.permission !== 'blocked' && step.retries < step.maxRetries) {
      const isTransient = /\b(ETIMEDOUT|ECONNRESET|timeout|temporarily)\b/i.test(result.error || '');
      if (!isTransient) break;
      step.retries += 1;
      await new Promise((r) => setTimeout(r, 250 * step.retries));
      result = await this.tools.execute(call, approvedByUser);
    }
    return result;
  }

  async resolveApproval(
    taskId: string,
    stepId: string,
    approved: boolean
  ): Promise<{task: AgentTask; step: TaskStep; result: NormalizedToolResult | null}> {
    const task = this.memory.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    const step = task.steps.find((s) => s.id === stepId);
    if (!step) throw new Error('Task step not found.');
    if (step.status !== 'awaiting_approval') {
      throw new Error('This step is not awaiting approval.');
    }

    if (!approved) {
      step.status = 'cancelled';
      step.resultSummary = 'Rejected by user.';
      step.completedAt = new Date().toISOString();
      task.status = 'cancelled';
      task.pendingApprovalStepId = undefined;
      task.updatedAt = new Date().toISOString();
      this.memory.upsertTask(task);
      this.memory.logActivity('approval', `Rejected: ${step.toolName}`, task.title);
      return {task, step, result: null};
    }

    this.memory.logActivity('approval', `Approved: ${step.toolName}`, task.title);
    step.status = 'running';
    task.status = 'running';
    task.pendingApprovalStepId = undefined;
    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);

    const call: NormalizedToolCall = {id: step.id, name: step.toolName, args: step.args};
    const result = await this.runWithRetry(step, call, true);

    step.status = result.ok ? 'completed' : 'failed';
    step.resultSummary = result.summary;
    step.output = result.output;
    step.error = result.error;
    step.completedAt = new Date().toISOString();
    if (result.ok) {
      const keys = new Set(task.executedStepKeys ?? []);
      keys.add(computeToolExecutionKey(step.toolName, step.args));
      task.executedStepKeys = [...keys];
      task.checkpointPhase = 'completed';
    }
    task.status = result.ok ? 'completed' : 'failed';
    task.finalSummary = result.summary;
    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);

    return {task, step, result};
  }

  markCompleted(
    task: AgentTask,
    summary: string,
    meta?: {
      activeProvider?: CloudAIProviderId;
      activeModel?: string;
      retryCount?: number;
      fallbackUsed?: boolean;
      fallbackHistory?: FallbackRecord[];
    }
  ): AgentTask {
    task.status = 'completed';
    task.error = undefined;
    task.finalSummary = summary.slice(0, 600);
    task.checkpointPhase = 'completed';
    if (meta?.activeProvider) task.activeProvider = meta.activeProvider;
    if (meta?.activeModel) task.activeModel = meta.activeModel;
    if (typeof meta?.retryCount === 'number') task.retryCount = meta.retryCount;
    if (typeof meta?.fallbackUsed === 'boolean') task.fallbackUsed = meta.fallbackUsed;
    if (meta?.fallbackHistory) task.fallbackHistory = [...meta.fallbackHistory];

    const recoveredFromIssue =
      task.recoveryStatus === 'resumed' ||
      (task.retryCount ?? 0) > 0 ||
      Boolean(task.fallbackUsed);
    task.recoveryStatus = recoveredFromIssue ? 'recovered' : 'none';
    task.partialAssistantText = undefined;
    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);
    this.memory.logActivity('task', 'Task completed', task.title);
    return task;
  }

  markFailed(
    task: AgentTask,
    error: string,
    meta?: {
      activeProvider?: CloudAIProviderId;
      activeModel?: string;
      retryCount?: number;
      fallbackUsed?: boolean;
      fallbackHistory?: FallbackRecord[];
      partialAssistantText?: string;
      circuitOpen?: boolean;
    }
  ): AgentTask {
    task.status = 'failed';
    task.error = error.slice(0, 500);
    if (meta?.activeProvider) task.activeProvider = meta.activeProvider;
    if (meta?.activeModel) task.activeModel = meta.activeModel;
    if (typeof meta?.retryCount === 'number') task.retryCount = meta.retryCount;
    if (typeof meta?.fallbackUsed === 'boolean') task.fallbackUsed = meta.fallbackUsed;
    if (meta?.fallbackHistory) task.fallbackHistory = [...meta.fallbackHistory];
    if (meta?.partialAssistantText) {
      task.partialAssistantText = meta.partialAssistantText.slice(0, 4000);
    }

    const hasCompletedTools = task.steps.some((s) => s.status === 'completed');
    task.recoveryStatus = meta?.circuitOpen
      ? 'circuit_open'
      : hasCompletedTools
        ? 'awaiting_summary_retry'
        : 'none';
    task.updatedAt = new Date().toISOString();
    this.memory.upsertTask(task);
    this.memory.recordError(`task:${task.id}`, error);
    return task;
  }
}
