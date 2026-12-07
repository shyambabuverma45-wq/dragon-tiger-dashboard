import crypto from 'node:crypto';
import type {ProjectMemoryStore} from './projectMemory.ts';
import {classifyProviderError} from './providerResilience.ts';
import {
  ResilientProviderRouter,
  type ProviderConversationTurn,
} from './providers.ts';
import {checkVpOnlyCompliance, classifyToolAction, redactSecrets} from './securityPolicy.ts';
import type {AutonomousTaskManager} from './taskManager.ts';
import type {ToolExecutionEngine} from './toolEngine.ts';
import type {
  AgentSSEEvent,
  AgentTask,
  ChatMessageRecord,
  ChatToolTrace,
  CloudAIProviderId,
  FallbackRecord,
  ProjectMemoryState,
  ProviderHealthSnapshot,
  TokenUsage,
} from './types.ts';

function previewOutput(output: unknown): string {
  try {
    const raw = typeof output === 'string' ? output : JSON.stringify(output);
    return redactSecrets(raw).slice(0, 320);
  } catch {
    return '';
  }
}

export function buildAgentSystemInstruction(memory: ProjectMemoryState): string {
  const siteList =
    memory.websiteProfiles.length > 0
      ? memory.websiteProfiles
          .map((p) => `- ${p.name} (${p.origin}) [${p.status}]`)
          .join('\n')
      : '- None saved yet';

  return `You are the Cloud AI Autonomous Software Development & Control Agent embedded inside the "Dragon Tiger House Exposure Bot" project.

LANGUAGE & TONE:
- Understand and reply fluently in Hindi, Hinglish, or English matching the user's language.
- Be concise, practical, engineering-focused, and transparent about actual tool results. Never fabricate file contents, tool outputs, or test passes.

PROJECT MEMORY CONTEXT:
- Architecture: ${memory.architecture}
- Tech Stack: ${memory.techStack.join(', ')}
- Workspace Modules (${memory.modules.length}): ${memory.modules.slice(0, 40).join(', ')}
- Completed Features: ${memory.completedFeatures.join(' | ')}
- Pending Tasks: ${memory.pendingTasks.join(' | ') || 'None'}
- Architecture Decisions: ${memory.decisions.join(' | ')}
- Known Bugs: ${memory.currentBugs.join(' | ') || 'None'}
- Testing Status: testsPassed=${memory.testingStatus.testsPassed ?? 'unknown'}, testsFailed=${memory.testingStatus.testsFailed ?? 'unknown'}, lintPassed=${memory.testingStatus.lintPassed ?? 'unknown'}, buildPassed=${memory.testingStatus.buildPassed ?? 'unknown'}
- Saved Website Profiles:
${siteList}

BETTING LOGIC FACTS (read the code before quoting current settings):
- Default strategy "lowest": bet the Dragon/Tiger side with LESS money, amount = gap, limited by bet step, per-round cap, min balance and max daily loss, only in the last N seconds.
- The same decision lives in three places that must stay in sync: decideBet() in src/engine/DragonTigerEngine.ts, decide() in public/hbb-mobile.user.js, and computeCappedStrategyDecision() in src/setup/runner.ts.
- Theoretical RTP at default payouts: Dragon/Tiger 96.15%, Tie 69.23%. Cards are random: the low side does not win more often. Never promise profit or predict a winner.
- src/engine/supervisor.ts may pause the bot, but never restarts a bot the user stopped and never raises a limit. Dry-Run stays ON by default.

ENGINEERING WORKFLOW:
1. Inspect before editing: use list_project_files, search_project_code, or read_project_file first.
2. Make modular edits with write_project_file, patch_project_file, or generate_code_module (pre-edit backups are created automatically).
3. Frontend UI rules: NEVER write inline style= attributes or .style. mutations in src/ui/*.ts; place all styles in src/styles/components.css. Never add API key inputs in the browser UI.
4. Backend rules: Node 22 strip-types runs server.ts and src/agent/* directly — always use .ts extensions in relative imports, use "import type" for type-only imports, and avoid TypeScript enums.
5. Do NOT break Simulation mode math in src/engine/DragonTigerEngine.ts unless explicitly instructed and tested.
6. After editing code, run run_build_and_lint and run_project_tests to verify TypeScript, Vite build, and unit tests pass.
7. Update Project Memory via manage_configuration(action="update", target="memory_notes") when completing major features or fixing bugs.

STRICT VP-ONLY & SECURITY POLICY:
- Virtual Points (VP) ONLY. Strictly refuse and never implement real-money betting, deposits, withdrawals, cash-out, payment gateways, or unauthorized external wagers (especially never auto-wager Side Bets on external sites).
- External site integration is read-only tracking + internal exposure math + VP hedge recommendations + authorized DOM/selector inspection.
- Never transmit, log, or request site passwords, session cookies, or raw API keys.
- If a tool requires human approval (e.g., production deployment, destructive DB reset, sensitive config, git commit), pause cleanly and tell the user to click Approve or Reject in the Command Center.`;
}

function buildPreservedCheckpointContext(task: AgentTask, summaryOnly: boolean): string {
  const completedSteps = task.steps.filter((s) => s.status === 'completed');
  const stepLines = completedSteps.map((s, idx) => {
    const outStr = previewOutput(s.output ?? s.resultSummary ?? '');
    return `${idx + 1}. ${s.toolName}(${JSON.stringify(s.args)}) => summary="${s.resultSummary || 'completed'}" | output=${outStr}`;
  });
  const partialNote = task.partialAssistantText
    ? `\nPartial draft before interruption:\n${task.partialAssistantText}`
    : '';

  if (summaryOnly) {
    return `[RETRY FINAL SUMMARY ONLY - CHECKPOINT RECOVERY]
The following ${completedSteps.length} tool step(s) ALREADY executed cleanly on the server before response synthesis failed (${task.error || 'transient provider error'}).
DO NOT request any more tools or redo any file edits. Synthesize the final helpful response for the user strictly from these verified results and the original prompt.

Completed steps:
${stepLines.join('\n') || '- (No tool steps were needed)'}${partialNote}`;
  }

  return `[RESUMED TASK CHECKPOINT]
Previous attempt stopped (${task.error || 'interrupted'}). The following ${completedSteps.length} tool step(s) ALREADY completed and MUST NOT be re-executed unless genuinely modified later:
${stepLines.join('\n') || '- None'}${partialNote}

Continue cleanly from this checkpoint and provide the final result.`;
}

export class AgentOrchestrator {
  private memory: ProjectMemoryStore;
  private tools: ToolExecutionEngine;
  private tasks: AutonomousTaskManager;
  private router: ResilientProviderRouter;

  constructor(
    memory: ProjectMemoryStore,
    tools: ToolExecutionEngine,
    tasks: AutonomousTaskManager,
    opts?: {router?: ResilientProviderRouter}
  ) {
    this.memory = memory;
    this.tools = tools;
    this.tasks = tasks;
    this.router = opts?.router ?? new ResilientProviderRouter();
  }

  getProviderHealth(): ProviderHealthSnapshot[] {
    return this.router.getAllSnapshots();
  }

  async runPromptStream(opts: {
    conversationId?: string;
    prompt: string;
    emitEvent: (evt: AgentSSEEvent) => void;
    taskToResumeId?: string;
    retrySummaryOnly?: boolean;
  }): Promise<void> {
    const {emitEvent} = opts;
    const retrySummaryOnly = Boolean(opts.retrySummaryOnly);
    const snapBefore = this.memory.getSnapshot();
    const conv = this.memory.getConversation(opts.conversationId);
    const cleanPrompt = opts.prompt.trim();

    if (!cleanPrompt) {
      emitEvent({type: 'error', error: 'Prompt cannot be empty.'});
      return;
    }

    // VP-Only gate on prompt intent
    const vpCheck = checkVpOnlyCompliance(cleanPrompt);
    if (!vpCheck.ok) {
      const blockedMsg: ChatMessageRecord = {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant',
        content: `Policy Blocked: ${vpCheck.reason}\n\nYeh software sirf Virtual Points (VP) exposure modeling, read-only live bridge tracking, aur safe software development ke liye hai.`,
        createdAt: new Date().toISOString(),
        error: vpCheck.reason,
      };
      this.memory.appendMessage(conv.id, {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'user',
        content: cleanPrompt,
        createdAt: new Date().toISOString(),
      });
      this.memory.appendMessage(conv.id, blockedMsg);
      this.memory.logActivity('error', 'VP-Only policy blocked prompt', vpCheck.reason);
      const task = this.tasks.createTask(conv.id, cleanPrompt);
      this.tasks.markFailed(task, vpCheck.reason);
      emitEvent({type: 'done', message: blockedMsg, task, memory: this.memory.getSnapshot()});
      return;
    }

    const aiConfig = snapBefore.aiConfig;
    let configuredModel =
      aiConfig.provider === 'openai-compatible'
        ? aiConfig.customOpenAIModel || aiConfig.model
        : aiConfig.model || 'gemini-3.1-flash-lite';
    if (aiConfig.provider === 'gemini' && !configuredModel.startsWith('gemini-')) {
      configuredModel = 'gemini-3.1-flash-lite';
    } else if (aiConfig.provider === 'openai-compatible' && configuredModel.startsWith('gemini-')) {
      configuredModel = 'gpt-4o-mini';
    }

    const existingTask = opts.taskToResumeId ? this.memory.getTask(opts.taskToResumeId) : null;
    if (opts.taskToResumeId && !existingTask) {
      emitEvent({type: 'error', error: 'Requested task for resume was not found.'});
      return;
    }

    const task: AgentTask = existingTask
      ? existingTask
      : this.tasks.createTask(conv.id, cleanPrompt, undefined, {
          provider: aiConfig.provider,
          model: configuredModel,
        });

    let activeProvider: CloudAIProviderId = aiConfig.provider;
    let activeModel: string = configuredModel;
    let runRetries = task.retryCount ?? 0;
    let runFallbackUsed = Boolean(task.fallbackUsed);
    const runFallbackHistory: FallbackRecord[] = [...(task.fallbackHistory ?? [])];

    if (existingTask) {
      task.status = 'running';
      task.error = undefined;
      this.tasks.updateCheckpoint(task, {
        recoveryStatus: 'resumed',
        checkpointPhase: retrySummaryOnly
          ? 'summarizing'
          : existingTask.steps.some((s) => s.status === 'completed')
            ? 'tools_executed'
            : 'planning',
        activeProvider,
        activeModel,
      });
      this.memory.logActivity(
        'task',
        retrySummaryOnly ? 'Task summary retry started' : 'Task resumed',
        task.title
      );
    } else {
      this.memory.appendMessage(conv.id, {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'user',
        content: cleanPrompt,
        createdAt: new Date().toISOString(),
      });
    }

    const abortController = new AbortController();
    this.tasks.registerSignal(task.id, abortController);

    emitEvent({
      type: 'start',
      conversationId: conv.id,
      taskId: task.id,
      provider: activeProvider,
      model: activeModel,
    });
    emitEvent({type: 'task_update', task});

    // Preserve completed tool traces from prior execution when resuming
    const preservedTraces: ChatToolTrace[] = existingTask
      ? existingTask.steps
          .filter((s) => s.status === 'completed')
          .map((s) => ({
            id: s.id,
            name: s.toolName,
            args: s.args,
            permission: s.permission,
            ok: true,
            summary: s.resultSummary || `${s.toolName} completed`,
            outputPreview: previewOutput(s.output),
            timestamp: s.completedAt || s.startedAt || existingTask.updatedAt,
          }))
      : [];

    const toolTraces: ChatToolTrace[] = [...preservedTraces];
    let finalAssistantText = existingTask?.partialAssistantText || '';
    let totalUsage: TokenUsage = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };

    try {
      const freshConv = this.memory.getConversation(conv.id);
      const turns: ProviderConversationTurn[] = [];

      if (existingTask) {
        const priorMessages = freshConv.messages
          .filter((m) => !m.error && !m.content.startsWith('Agent Error:'))
          .slice(-8);
        for (const msg of priorMessages) {
          if (msg.role === 'user') turns.push({role: 'user', text: msg.content});
          else if (msg.role === 'assistant') turns.push({role: 'model', text: msg.content});
        }
        const checkpointPrompt = buildPreservedCheckpointContext(existingTask, retrySummaryOnly);
        turns.push({
          role: 'user',
          text: `${cleanPrompt}\n\n${checkpointPrompt}`,
        });
      } else {
        // Exclude current user message just appended at the end
        const priorMessages = freshConv.messages.slice(-11, -1);
        for (const msg of priorMessages) {
          if (msg.role === 'user') {
            turns.push({role: 'user', text: msg.content});
          } else if (msg.role === 'assistant' && !msg.error) {
            turns.push({role: 'model', text: msg.content});
          }
        }
        turns.push({role: 'user', text: cleanPrompt});
      }

      const maxSteps = retrySummaryOnly
        ? 1
        : Math.min(16, Math.max(1, aiConfig.maxStepsPerTask || 8));

      for (let stepIdx = 0; stepIdx < maxSteps; stepIdx++) {
        if (this.tasks.isCancelled(task.id) || abortController.signal.aborted) {
          const cancelledMsg: ChatMessageRecord = {
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            role: 'assistant',
            content: finalAssistantText
              ? `${finalAssistantText}\n\n[Task cancelled by user]`
              : 'Task cancelled by user.',
            createdAt: new Date().toISOString(),
            provider: activeProvider,
            model: activeModel,
            toolTraces,
            taskId: task.id,
            retryCount: runRetries,
            fallbackUsed: runFallbackUsed,
          };
          this.memory.appendMessage(conv.id, cancelledMsg);
          emitEvent({
            type: 'done',
            message: cancelledMsg,
            task: this.memory.getTask(task.id) || task,
            memory: this.memory.getSnapshot(),
          });
          return;
        }

        const hasExecutedTools = task.steps.some((s) => s.status === 'completed');
        if (hasExecutedTools) {
          this.tasks.updateCheckpoint(task, {checkpointPhase: 'summarizing'});
          emitEvent({
            type: 'recovery_checkpoint',
            taskId: task.id,
            phase: 'summarizing',
            completedSteps: task.steps.filter((s) => s.status === 'completed').length,
          });
        }

        const t0 = performance.now();
        let turnRetries = 0;
        let turnFallbacks = 0;
        let turn429 = 0;
        let turn503 = 0;
        let turnResponse;

        try {
          turnResponse = await this.router.executeTurn({
            primaryProvider: aiConfig.provider,
            primaryModel: configuredModel,
            fallbackOpenAIModel: aiConfig.customOpenAIModel || undefined,
            request: {
              systemInstruction: buildAgentSystemInstruction(this.memory.getSnapshot()),
              turns,
              tools: retrySummaryOnly ? [] : this.tools.getDefinitions(),
              thinkingDepth: aiConfig.thinkingDepth,
              signal: abortController.signal,
              onRetry: (info) => {
                turnRetries += 1;
                runRetries += 1;
                if (info.statusCode === 429) turn429 += 1;
                if (info.statusCode === 503) turn503 += 1;
                activeProvider = info.provider;
                activeModel = info.model;
                this.tasks.updateCheckpoint(task, {
                  retryCount: runRetries,
                  activeProvider,
                  activeModel,
                });
                emitEvent({type: 'retry', ...info});
                emitEvent({type: 'task_update', task});
              },
              onFallback: (info) => {
                turnFallbacks += 1;
                runFallbackUsed = true;
                activeProvider = info.toProvider;
                activeModel = info.toModel;
                runFallbackHistory.push({
                  ...info,
                  timestamp: new Date().toISOString(),
                });
                this.tasks.updateCheckpoint(task, {
                  fallbackUsed: true,
                  fallbackHistory: runFallbackHistory,
                  activeProvider,
                  activeModel,
                });
                emitEvent({type: 'fallback', ...info});
                emitEvent({type: 'task_update', task});
              },
              onCircuitState: (snapshot) => {
                emitEvent({type: 'circuit_state', snapshot});
              },
            },
            onDelta: (chunkText) => {
              emitEvent({type: 'delta', text: chunkText});
            },
          });
        } catch (err) {
          const classified = classifyProviderError(err);
          const rpm = this.router.getSnapshot(activeProvider).recentRequestsPerMinute;
          this.memory.recordUsage(
            activeProvider,
            activeModel,
            {promptTokens: 0, completionTokens: 0, totalTokens: 0},
            performance.now() - t0,
            true,
            {
              retries: turnRetries,
              fallbacks: turnFallbacks,
              rateLimitHits429: turn429 + (classified.isRateLimit ? 1 : 0),
              serviceUnavailable503: turn503 + (classified.isUnavailable ? 1 : 0),
              recentRequestsPerMinute: rpm,
            }
          );
          throw err;
        }

        const latency = performance.now() - t0;
        activeProvider = turnResponse.usedProvider ?? activeProvider;
        activeModel = turnResponse.usedModel ?? activeModel;
        const rpm = this.router.getSnapshot(activeProvider).recentRequestsPerMinute;

        this.memory.recordUsage(
          activeProvider,
          activeModel,
          turnResponse.usage,
          latency,
          false,
          {
            retries: turnRetries,
            fallbacks: turnFallbacks,
            rateLimitHits429: turnResponse.rateLimitHits429 ?? turn429,
            serviceUnavailable503: turnResponse.unavailableHits503 ?? turn503,
            recentRequestsPerMinute: rpm,
          }
        );

        totalUsage = {
          promptTokens: totalUsage.promptTokens + turnResponse.usage.promptTokens,
          completionTokens: totalUsage.completionTokens + turnResponse.usage.completionTokens,
          totalTokens: totalUsage.totalTokens + turnResponse.usage.totalTokens,
        };
        emitEvent({
          type: 'usage',
          usage: totalUsage,
          stats: this.memory.getSnapshot().apiUsage,
        });

        if (turnResponse.text) {
          finalAssistantText = finalAssistantText
            ? `${finalAssistantText}\n\n${turnResponse.text}`
            : turnResponse.text;
          this.tasks.updateCheckpoint(task, {
            partialAssistantText: finalAssistantText,
            activeProvider,
            activeModel,
          });
        }

        turns.push({
          role: 'model',
          text: turnResponse.text,
          rawModelContent: turnResponse.rawModelContent,
        });

        // Never execute tools during retrySummaryOnly mode
        if (retrySummaryOnly || turnResponse.toolCalls.length === 0) {
          break;
        }

        const toolResultsForProvider: Array<{
          callId: string;
          name: string;
          result: unknown;
        }> = [];

        for (const call of turnResponse.toolCalls) {
          if (this.tasks.isCancelled(task.id) || abortController.signal.aborted) {
            break;
          }
          const perm = classifyToolAction(call.name, call.args);
          emitEvent({
            type: 'tool_start',
            callId: call.id,
            name: call.name,
            args: call.args,
            permission: perm.decision,
          });

          const stepOutcome = await this.tasks.addAndRunStep(task, call);
          const {step, result} = stepOutcome;
          emitEvent({type: 'task_update', task: stepOutcome.task});
          emitEvent({type: 'tool_result', result});

          if (!stepOutcome.deduplicated) {
            toolTraces.push({
              id: call.id,
              name: call.name,
              args: call.args,
              permission: result.permission,
              ok: result.ok,
              summary: result.summary,
              outputPreview: previewOutput(result.output),
              timestamp: new Date().toISOString(),
            });
          }

          if (result.approvalRequired) {
            emitEvent({
              type: 'approval_required',
              taskId: task.id,
              step,
            });
            const pauseText = `${
              finalAssistantText ? `${finalAssistantText}\n\n` : ''
            }Approval Required: "${call.name}" ko execute karne ke liye aapki permission chahiye.\nReason: ${step.permissionReason}\nNeeche Approval card me Approve ya Reject par click karein.`;
            const pausedMsg: ChatMessageRecord = {
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              role: 'assistant',
              content: pauseText,
              createdAt: new Date().toISOString(),
              provider: activeProvider,
              model: activeModel,
              usage: totalUsage,
              toolTraces,
              taskId: task.id,
              retryCount: runRetries,
              fallbackUsed: runFallbackUsed,
            };
            this.memory.appendMessage(conv.id, pausedMsg);
            emitEvent({
              type: 'done',
              message: pausedMsg,
              task: stepOutcome.task,
              memory: this.memory.getSnapshot(),
            });
            return;
          }

          toolResultsForProvider.push({
            callId: call.id,
            name: call.name,
            result: {
              ok: result.ok,
              summary: result.summary,
              output: result.output,
              error: result.error,
            },
          });
        }

        const completedCount = task.steps.filter((s) => s.status === 'completed').length;
        if (completedCount > 0) {
          emitEvent({
            type: 'recovery_checkpoint',
            taskId: task.id,
            phase: 'tools_executed',
            completedSteps: completedCount,
          });
        }

        if (toolResultsForProvider.length > 0) {
          turns.push({
            role: 'tool_result',
            toolResults: toolResultsForProvider,
          });
        }
      }

      const completedTask = this.tasks.markCompleted(
        this.memory.getTask(task.id) || task,
        finalAssistantText || 'Completed.',
        {
          activeProvider,
          activeModel,
          retryCount: runRetries,
          fallbackUsed: runFallbackUsed,
          fallbackHistory: runFallbackHistory,
        }
      );
      const assistantMsg: ChatMessageRecord = {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant',
        content: finalAssistantText || 'Task completed.',
        createdAt: new Date().toISOString(),
        provider: activeProvider,
        model: activeModel,
        usage: totalUsage,
        toolTraces,
        taskId: completedTask.id,
        retryCount: runRetries,
        fallbackUsed: runFallbackUsed,
      };
      this.memory.appendMessage(conv.id, assistantMsg);
      this.memory.logActivity(
        'chat',
        `${activeProvider}/${activeModel} response`,
        `${toolTraces.length} tool step(s), ${totalUsage.totalTokens} tokens${
          runRetries ? `, ${runRetries} retries` : ''
        }${runFallbackUsed ? ' [fallback]' : ''}`
      );

      emitEvent({
        type: 'done',
        message: assistantMsg,
        task: completedTask,
        memory: this.memory.getSnapshot(),
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      const isCircuitOpen = /circuit breaker is open/i.test(errMsg);
      const failedTask = this.tasks.markFailed(
        this.memory.getTask(task.id) || task,
        errMsg,
        {
          activeProvider,
          activeModel,
          retryCount: runRetries,
          fallbackUsed: runFallbackUsed,
          fallbackHistory: runFallbackHistory,
          partialAssistantText: finalAssistantText,
          circuitOpen: isCircuitOpen,
        }
      );

      const completedStepsCount = failedTask.steps.filter((s) => s.status === 'completed').length;
      const recoveryHint =
        completedStepsCount > 0
          ? `\n\n[Checkpoint Saved: ${completedStepsCount} completed tool step(s) preserved. Click "Retry Summary Only" or "Resume Task" without re-executing completed tools.]`
          : '';

      this.memory.appendMessage(conv.id, {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant',
        content: `${finalAssistantText ? `${finalAssistantText}\n\n` : ''}Agent Error: ${errMsg}${recoveryHint}`,
        createdAt: new Date().toISOString(),
        provider: activeProvider,
        model: activeModel,
        toolTraces,
        taskId: failedTask.id,
        error: errMsg,
        retryCount: runRetries,
        fallbackUsed: runFallbackUsed,
      });
      emitEvent({type: 'error', error: errMsg, task: failedTask});
    } finally {
      this.tasks.clearSignal(task.id);
    }
  }

  async resolveApproval(
    taskId: string,
    stepId: string,
    approved: boolean
  ): Promise<{
    task: AgentTask;
    summary: string;
    memory: ProjectMemoryState;
  }> {
    const {task, step, result} = await this.tasks.resolveApproval(taskId, stepId, approved);
    const summary = approved
      ? result?.ok
        ? `Approved & executed "${step.toolName}": ${result.summary}`
        : `Approved "${step.toolName}" but execution failed: ${result?.error || 'Unknown error'}`
      : `Rejected "${step.toolName}" by user.`;

    this.memory.appendMessage(task.conversationId, {
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: summary,
      createdAt: new Date().toISOString(),
      taskId: task.id,
      toolTraces: result
        ? [
            {
              id: step.id,
              name: step.toolName,
              args: step.args,
              permission: 'approval_required',
              ok: result.ok,
              summary: result.summary,
              outputPreview: previewOutput(result.output),
              timestamp: new Date().toISOString(),
            },
          ]
        : [],
    });

    return {
      task,
      summary,
      memory: this.memory.getSnapshot(),
    };
  }
}
