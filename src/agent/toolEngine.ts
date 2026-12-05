import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {LocalAgentBridgeChannel} from './bridgeChannel.ts';
import type {ProjectMemoryStore} from './projectMemory.ts';
import {
  classifyToolAction,
  isWritableWorkspacePath,
  redactSecrets,
  resolveSafeWorkspacePath,
  validateInspectionUrl,
} from './securityPolicy.ts';
import type {
  AgentToolDefinition,
  NormalizedToolCall,
  NormalizedToolResult,
  WebsiteProfile,
} from './types.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_TERMINAL_COMMANDS = new Set(['node', 'npm', 'npx', 'git']);

export const AGENT_TOOLS: AgentToolDefinition[] = [
  {
    name: 'list_project_files',
    displayName: 'Project File Reader (List)',
    description: 'List project files inside the workspace (e.g., directory="src" or "").',
    parameters: {
      type: 'object',
      properties: {
        directory: {type: 'string', description: 'Relative directory path inside workspace (empty for root).'},
      },
      required: [],
    },
  },
  {
    name: 'read_project_file',
    displayName: 'Project File Reader',
    description: 'Read source code or config file contents safely inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        filePath: {type: 'string', description: 'Relative path from workspace root (e.g. src/engine/DragonTigerEngine.ts).'},
        startLine: {type: 'number', description: 'Optional 1-indexed start line.'},
        endLine: {type: 'number', description: 'Optional 1-indexed end line.'},
      },
      required: ['filePath'],
    },
  },
  {
    name: 'search_project_code',
    displayName: 'Code Search',
    description: 'Search for a text or regex pattern across src/ and public/ files.',
    parameters: {
      type: 'object',
      properties: {
        query: {type: 'string', description: 'Case-insensitive text pattern to search for.'},
        directory: {type: 'string', description: 'Optional subdirectory (defaults to src).'},
      },
      required: ['query'],
    },
  },
  {
    name: 'write_project_file',
    displayName: 'Project File Editor (Write)',
    description: 'Create or overwrite an authorized project file with automatic pre-edit backup.',
    parameters: {
      type: 'object',
      properties: {
        filePath: {type: 'string', description: 'Relative workspace file path inside src/ or public/.'},
        content: {type: 'string', description: 'Complete file content to write.'},
        summary: {type: 'string', description: 'Short summary of why this edit was made.'},
      },
      required: ['filePath', 'content'],
    },
  },
  {
    name: 'patch_project_file',
    displayName: 'Project File Editor (Patch)',
    description: 'Replace an exact text block in an existing project file with automatic backup.',
    parameters: {
      type: 'object',
      properties: {
        filePath: {type: 'string', description: 'Relative workspace file path.'},
        targetText: {type: 'string', description: 'Exact existing text to replace.'},
        newText: {type: 'string', description: 'Replacement text.'},
        summary: {type: 'string', description: 'Short summary of the patch.'},
      },
      required: ['filePath', 'targetText', 'newText'],
    },
  },
  {
    name: 'rollback_project_file',
    displayName: 'Backup & Rollback Manager',
    description: 'Restore a file to its saved pre-edit backup using changeId or backupId.',
    parameters: {
      type: 'object',
      properties: {
        changeId: {type: 'string', description: 'FileChangeRecord id (e.g. chg-xxxx) or backupId.'},
      },
      required: ['changeId'],
    },
  },
  {
    name: 'generate_code_module',
    displayName: 'Code Generator',
    description: 'Scaffold a new modular TypeScript file inside src/ following project architecture and VP-only rules.',
    parameters: {
      type: 'object',
      properties: {
        filePath: {type: 'string', description: 'Target relative file path inside src/ (e.g. src/engine/SideBetExposureCalculator.ts).'},
        code: {type: 'string', description: 'Complete TypeScript source code.'},
        purpose: {type: 'string', description: 'Purpose of the generated module for Project Memory.'},
      },
      required: ['filePath', 'code'],
    },
  },
  {
    name: 'run_terminal_command',
    displayName: 'Terminal Command Runner',
    description: 'Run an allowlisted non-destructive development command (node, npm, npx, git) safely without shell injection.',
    parameters: {
      type: 'object',
      properties: {
        command: {type: 'string', description: 'Executable name (node, npm, npx, or git).'},
        args: {type: 'array', description: 'Array of CLI arguments.'},
      },
      required: ['command'],
    },
  },
  {
    name: 'run_build_and_lint',
    displayName: 'Build & TypeScript Runner',
    description: 'Run TypeScript check (npm run lint -> tsc --noEmit) and production bundle (npm run build -> vite build).',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          description: 'Which check to run: lint, build, or both.',
          enum: ['lint', 'build', 'both'],
        },
      },
      required: [],
    },
  },
  {
    name: 'run_project_tests',
    displayName: 'Test Runner',
    description: 'Run automated unit tests (npm test) and parse TAP results.',
    parameters: {
      type: 'object',
      properties: {
        testFile: {type: 'string', description: 'Optional specific test file inside src/.'},
      },
      required: [],
    },
  },
  {
    name: 'diagnose_project_error',
    displayName: 'Debugging Tool',
    description: 'Inspect TypeScript compiler diagnostics, test failures, and recent error reports.',
    parameters: {
      type: 'object',
      properties: {
        focusPath: {type: 'string', description: 'Optional file path to focus diagnostics on.'},
      },
      required: [],
    },
  },
  {
    name: 'inspect_website_url',
    displayName: 'Browser Inspection Tool',
    description: 'Safely inspect an authorized public http(s) URL (no cookies/credentials sent or returned) and summarize page structure.',
    parameters: {
      type: 'object',
      properties: {
        url: {type: 'string', description: 'Authorized https:// or http:// URL to inspect.'},
      },
      required: ['url'],
    },
  },
  {
    name: 'analyze_dom_selectors',
    displayName: 'DOM Analysis Tool',
    description: 'Analyze provided HTML or an authorized URL DOM to identify read-only Dragon/Tiger/Tie & Side Bet selector candidates.',
    parameters: {
      type: 'object',
      properties: {
        html: {type: 'string', description: 'Optional HTML snippet to inspect directly.'},
        url: {type: 'string', description: 'Optional authorized http(s) URL to fetch and analyze.'},
      },
      required: [],
    },
  },
  {
    name: 'manage_website_profile',
    displayName: 'Website Connector & Profile Manager',
    description: 'Create, update, list, or validate read-only Website Profiles and verified Live Bridge origins.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Action to perform.',
          enum: ['list', 'upsert', 'delete'],
        },
        name: {type: 'string', description: 'Friendly profile name.'},
        url: {type: 'string', description: 'Authorized http(s) URL.'},
        notes: {type: 'string', description: 'Optional integration notes.'},
      },
      required: ['action'],
    },
  },
  {
    name: 'manage_configuration',
    displayName: 'Configuration Manager',
    description: 'Read or update non-secret project configuration (AI config, memory notes, or verified side-bet selectors).',
    parameters: {
      type: 'object',
      properties: {
        action: {type: 'string', description: 'read or update', enum: ['read', 'update']},
        target: {
          type: 'string',
          description: 'Configuration target (ai_config, memory_notes, side_bet_selectors, sensitive_env, production_deploy).',
        },
        payload: {type: 'object', description: 'Configuration update payload.'},
      },
      required: ['action', 'target'],
    },
  },
  {
    name: 'manage_database_migration',
    displayName: 'Database Migration Manager',
    description: 'Inspect, backup, verify, or reset (approval-gated) the persistent local Project Memory store.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Migration operation.',
          enum: ['status', 'backup', 'verify', 'reset'],
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'git_version_control',
    displayName: 'Git Version Control',
    description: 'Inspect repository status/diff/log autonomously, or request approval for git init/commit.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Git action to execute.',
          enum: ['status', 'diff', 'log', 'init', 'commit'],
        },
        message: {type: 'string', description: 'Commit message when action=commit.'},
      },
      required: ['action'],
    },
  },
];

function extractCandidateSelectorsFromHtml(html: string): {
  title: string;
  mainCandidates: Array<{hint: string; snippet: string}>;
  sideBetCandidates: Array<{hint: string; snippet: string}>;
  elementCount: number;
} {
  const safeHtml = redactSecrets(html).slice(0, 180_000);
  const titleMatch = safeHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '(no title)';
  const tagMatches = safeHtml.match(/<[a-zA-Z0-9-]+[^>]*>/g) ?? [];

  const mainCandidates: Array<{hint: string; snippet: string}> = [];
  const sideBetCandidates: Array<{hint: string; snippet: string}> = [];

  for (const tag of tagMatches) {
    if (/(id|class|data-[a-z-]+)\s*=\s*["'][^"']*(dragon|tiger|tie|timer|round|balance)[^"']*["']/i.test(tag)) {
      if (mainCandidates.length < 20) {
        mainCandidates.push({hint: 'main-market-or-hud', snippet: tag.slice(0, 140)});
      }
    }
    if (/(id|class|data-[a-z-]+)\s*=\s*["'][^"']*(even|odd|red|black|pair|rank|side)[^"']*["']/i.test(tag)) {
      if (sideBetCandidates.length < 30) {
        sideBetCandidates.push({hint: 'side-bet-candidate', snippet: tag.slice(0, 140)});
      }
    }
  }

  return {
    title,
    mainCandidates,
    sideBetCandidates,
    elementCount: tagMatches.length,
  };
}

function parseTapCounts(output: string): {passed: number; failed: number} {
  const passMatch = output.match(/#\s*pass\s+(\d+)/i);
  const failMatch = output.match(/#\s*fail\s+(\d+)/i);
  if (passMatch || failMatch) {
    return {
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : 0,
    };
  }
  const okLines = (output.match(/^ok \d+/gm) ?? []).length;
  const notOkLines = (output.match(/^not ok \d+/gm) ?? []).length;
  return {passed: okLines, failed: notOkLines};
}

export class ToolExecutionEngine {
  private workspaceRoot: string;
  private memory: ProjectMemoryStore;
  private bridge: LocalAgentBridgeChannel;

  constructor(
    workspaceRoot: string,
    memory: ProjectMemoryStore,
    bridge: LocalAgentBridgeChannel
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.memory = memory;
    this.bridge = bridge;
  }

  getDefinitions(): AgentToolDefinition[] {
    return AGENT_TOOLS;
  }

  async execute(
    call: NormalizedToolCall,
    approvedByUser = false
  ): Promise<NormalizedToolResult> {
    const classification = classifyToolAction(call.name, call.args);

    if (classification.decision === 'blocked') {
      this.memory.logActivity('tool', `Blocked: ${call.name}`, classification.reason);
      return {
        callId: call.id,
        name: call.name,
        ok: false,
        permission: 'blocked',
        summary: classification.reason,
        output: {blocked: true, reason: classification.reason},
        error: classification.reason,
      };
    }

    if (classification.decision === 'approval_required' && !approvedByUser) {
      this.memory.logActivity(
        'approval',
        `Approval required: ${call.name}`,
        classification.reason
      );
      return {
        callId: call.id,
        name: call.name,
        ok: false,
        permission: 'approval_required',
        approvalRequired: true,
        summary: classification.reason,
        output: {
          approvalRequired: true,
          category: classification.category,
          reason: classification.reason,
        },
      };
    }

    // Dispatch over encrypted & HMAC-authenticated Cloud AI <-> Local Agent channel
    const envelope = this.bridge.encryptDispatch({
      callId: call.id,
      name: call.name,
      args: call.args,
      approvedByUser,
    });
    const verifiedDispatch = this.bridge.decryptAndVerify<{
      callId: string;
      name: string;
      args: Record<string, unknown>;
      approvedByUser: boolean;
    }>(envelope);

    try {
      const result = await this.runLocalTool(
        verifiedDispatch.callId,
        verifiedDispatch.name,
        verifiedDispatch.args
      );
      this.memory.logActivity('tool', `${call.name}`, result.summary);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.memory.recordError(`tool:${call.name}`, msg);
      this.memory.logActivity('error', `Tool failed: ${call.name}`, msg);
      return {
        callId: call.id,
        name: call.name,
        ok: false,
        permission: classification.decision,
        summary: `Tool ${call.name} failed: ${msg}`,
        output: {error: msg},
        error: msg,
      };
    }
  }

  private async runLocalTool(
    callId: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    switch (name) {
      case 'list_project_files':
        return this.toolListFiles(callId, args);
      case 'read_project_file':
        return this.toolReadFile(callId, args);
      case 'search_project_code':
        return this.toolSearchCode(callId, args);
      case 'write_project_file':
        return this.toolWriteFile(callId, args, 'update');
      case 'patch_project_file':
        return this.toolPatchFile(callId, args);
      case 'rollback_project_file':
        return this.toolRollbackFile(callId, args);
      case 'generate_code_module':
        return this.toolWriteFile(
          callId,
          {
            filePath: args.filePath,
            content: args.code,
            summary: args.purpose || `Generated module ${String(args.filePath ?? '')}`,
          },
          'create'
        );
      case 'run_terminal_command':
        return this.toolRunTerminal(callId, args);
      case 'run_build_and_lint':
        return this.toolBuildAndLint(callId, args);
      case 'run_project_tests':
        return this.toolRunTests(callId, args);
      case 'diagnose_project_error':
        return this.toolDiagnoseError(callId, args);
      case 'inspect_website_url':
        return this.toolInspectUrl(callId, args);
      case 'analyze_dom_selectors':
        return this.toolAnalyzeDom(callId, args);
      case 'manage_website_profile':
        return this.toolWebsiteProfile(callId, args);
      case 'manage_configuration':
        return this.toolManageConfig(callId, args);
      case 'manage_database_migration':
        return this.toolDatabaseMigration(callId, args);
      case 'git_version_control':
        return this.toolGitControl(callId, args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private toolListFiles(callId: string, args: Record<string, unknown>): NormalizedToolResult {
    const dirInput = typeof args.directory === 'string' ? args.directory.trim() : '';
    let baseDir = this.workspaceRoot;
    if (dirInput && dirInput !== '.' && dirInput !== '/') {
      const resolved = resolveSafeWorkspacePath(this.workspaceRoot, dirInput);
      if (!resolved.ok) throw new Error(resolved.error);
      baseDir = resolved.absolutePath;
    }
    if (!fs.existsSync(baseDir)) {
      throw new Error(`Directory not found: ${dirInput || '.'}`);
    }

    const files: string[] = [];
    const walk = (dir: string) => {
      if (files.length >= 250) return;
      const entries = fs.readdirSync(dir, {withFileTypes: true});
      for (const entry of entries) {
        if (
          entry.name === 'node_modules' ||
          entry.name === 'dist' ||
          entry.name === '.git' ||
          entry.name === '.agent-data' ||
          /^\.env(?!\.example$)/i.test(entry.name)
        ) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else {
          files.push(path.relative(this.workspaceRoot, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(baseDir);

    return {
      callId,
      name: 'list_project_files',
      ok: true,
      permission: 'autonomous',
      summary: `Listed ${files.length} workspace file(s).`,
      output: {files: files.sort()},
    };
  }

  private toolReadFile(callId: string, args: Record<string, unknown>): NormalizedToolResult {
    const filePath = String(args.filePath ?? '');
    const resolved = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
    if (!resolved.ok) throw new Error(resolved.error);
    if (!fs.existsSync(resolved.absolutePath)) {
      throw new Error(`File not found: ${resolved.relativePath}`);
    }
    const raw = fs.readFileSync(resolved.absolutePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const start =
      typeof args.startLine === 'number' && args.startLine >= 1
        ? Math.floor(args.startLine)
        : 1;
    const end =
      typeof args.endLine === 'number' && args.endLine >= start
        ? Math.min(lines.length, Math.floor(args.endLine))
        : Math.min(lines.length, start + 349);
    const slice = lines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}: ${line}`)
      .join('\n');

    return {
      callId,
      name: 'read_project_file',
      ok: true,
      permission: 'autonomous',
      summary: `Read ${resolved.relativePath} (lines ${start}-${end} of ${lines.length}).`,
      output: {
        filePath: resolved.relativePath,
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: redactSecrets(slice),
      },
    };
  }

  private toolSearchCode(callId: string, args: Record<string, unknown>): NormalizedToolResult {
    const query = String(args.query ?? '').trim();
    if (!query) throw new Error('Search query cannot be empty.');
    const sub = typeof args.directory === 'string' && args.directory.trim() ? args.directory.trim() : 'src';
    const resolved = resolveSafeWorkspacePath(this.workspaceRoot, sub);
    if (!resolved.ok) throw new Error(resolved.error);
    if (!fs.existsSync(resolved.absolutePath)) {
      throw new Error(`Directory not found: ${sub}`);
    }

    const qLower = query.toLowerCase();
    const matches: Array<{filePath: string; line: number; text: string}> = [];

    const walk = (dir: string) => {
      if (matches.length >= 60) return;
      for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.agent-data') {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|js|css|html|json|md)$/i.test(entry.name)) {
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          const rel = path.relative(this.workspaceRoot, full).replace(/\\/g, '/');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(qLower)) {
              matches.push({filePath: rel, line: i + 1, text: lines[i].trim().slice(0, 160)});
              if (matches.length >= 60) break;
            }
          }
        }
      }
    };
    walk(resolved.absolutePath);

    return {
      callId,
      name: 'search_project_code',
      ok: true,
      permission: 'autonomous',
      summary: `Found ${matches.length} match(es) for "${query}".`,
      output: {query, matches},
    };
  }

  private toolWriteFile(
    callId: string,
    args: Record<string, unknown>,
    mode: 'create' | 'update'
  ): NormalizedToolResult {
    const filePath = String(args.filePath ?? '');
    const content = String(args.content ?? '');
    const resolved = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
    if (!resolved.ok) throw new Error(resolved.error);
    if (!isWritableWorkspacePath(resolved.relativePath)) {
      throw new Error(`Write denied for ${resolved.relativePath}`);
    }

    const existed = fs.existsSync(resolved.absolutePath);
    const backupId = existed
      ? this.memory.saveBackupForFile(resolved.relativePath, resolved.absolutePath)
      : null;

    fs.mkdirSync(path.dirname(resolved.absolutePath), {recursive: true});
    fs.writeFileSync(resolved.absolutePath, content, 'utf8');

    const action = existed ? 'update' : mode;
    const summary =
      typeof args.summary === 'string' && args.summary.trim()
        ? args.summary.trim()
        : `${existed ? 'Updated' : 'Created'} ${resolved.relativePath} (${content.length} bytes)`;

    const changeRec = this.memory.recordFileChange({
      filePath: resolved.relativePath,
      action,
      backupId,
      summary,
      rolledBack: false,
    });
    this.memory.refreshModules();

    return {
      callId,
      name: mode === 'create' ? 'generate_code_module' : 'write_project_file',
      ok: true,
      permission: 'autonomous',
      summary: `${summary}${backupId ? ` [backup: ${backupId}]` : ''}`,
      output: {
        filePath: resolved.relativePath,
        bytes: Buffer.byteLength(content, 'utf8'),
        changeId: changeRec.id,
        backupId,
      },
    };
  }

  private toolPatchFile(callId: string, args: Record<string, unknown>): NormalizedToolResult {
    const filePath = String(args.filePath ?? '');
    const targetText = String(args.targetText ?? '');
    const newText = String(args.newText ?? '');
    const resolved = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
    if (!resolved.ok) throw new Error(resolved.error);
    if (!isWritableWorkspacePath(resolved.relativePath)) {
      throw new Error(`Patch denied for ${resolved.relativePath}`);
    }
    if (!fs.existsSync(resolved.absolutePath)) {
      throw new Error(`File not found: ${resolved.relativePath}`);
    }
    const existing = fs.readFileSync(resolved.absolutePath, 'utf8');
    if (!targetText || !existing.includes(targetText)) {
      throw new Error(`Target snippet not found in ${resolved.relativePath}. Read file first.`);
    }

    const backupId = this.memory.saveBackupForFile(resolved.relativePath, resolved.absolutePath);
    const updated = existing.replace(targetText, () => newText);
    fs.writeFileSync(resolved.absolutePath, updated, 'utf8');

    const summary =
      typeof args.summary === 'string' && args.summary.trim()
        ? args.summary.trim()
        : `Patched ${resolved.relativePath}`;

    const changeRec = this.memory.recordFileChange({
      filePath: resolved.relativePath,
      action: 'patch',
      backupId,
      summary,
      rolledBack: false,
    });

    return {
      callId,
      name: 'patch_project_file',
      ok: true,
      permission: 'autonomous',
      summary: `${summary} [backup: ${backupId}]`,
      output: {filePath: resolved.relativePath, changeId: changeRec.id, backupId},
    };
  }

  private toolRollbackFile(callId: string, args: Record<string, unknown>): NormalizedToolResult {
    const id = String(args.changeId ?? '').trim();
    if (!id) throw new Error('changeId or backupId is required.');

    const snap = this.memory.getSnapshot();
    const change = snap.fileChanges.find((c) => c.id === id || c.backupId === id);
    const backupId = change?.backupId ?? id;
    if (!backupId) {
      throw new Error('No pre-edit backup exists for this change.');
    }
    const backup = this.memory.readBackup(backupId);
    if (!backup) {
      throw new Error(`Backup not found: ${backupId}`);
    }

    const resolved = resolveSafeWorkspacePath(this.workspaceRoot, backup.relativePath);
    if (!resolved.ok) throw new Error(resolved.error);

    fs.writeFileSync(resolved.absolutePath, backup.content, 'utf8');
    if (change) {
      this.memory.markFileChangeRolledBack(change.id);
    }
    this.memory.recordFileChange({
      filePath: resolved.relativePath,
      action: 'rollback',
      backupId,
      summary: `Rolled back ${resolved.relativePath} to backup ${backupId}`,
      rolledBack: true,
    });

    return {
      callId,
      name: 'rollback_project_file',
      ok: true,
      permission: 'autonomous',
      summary: `Restored ${resolved.relativePath} from backup ${backupId}.`,
      output: {filePath: resolved.relativePath, backupId},
    };
  }

  private async toolRunTerminal(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    const command = String(args.command ?? '').trim();
    if (!ALLOWED_TERMINAL_COMMANDS.has(command)) {
      throw new Error(`Command "${command}" is not in allowlist (node, npm, npx, git).`);
    }
    const rawArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    for (const a of rawArgs) {
      if (/[;&|`$<>]/.test(a)) {
        throw new Error(`Disallowed shell metacharacters in argument: ${a}`);
      }
    }

    const {stdout, stderr} = await execFileAsync(command, rawArgs, {
      cwd: this.workspaceRoot,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      shell: false,
    }).catch((err: {stdout?: string; stderr?: string; message?: string}) => {
      throw new Error(
        redactSecrets(`${err.message || ''}\n${err.stdout || ''}\n${err.stderr || ''}`.slice(0, 2000))
      );
    });

    const combined = redactSecrets(`${stdout}\n${stderr}`.trim()).slice(0, 4000);
    return {
      callId,
      name: 'run_terminal_command',
      ok: true,
      permission: 'autonomous',
      summary: `Executed ${command} ${rawArgs.join(' ')}`.trim(),
      output: {command, args: rawArgs, output: combined},
    };
  }

  private async toolBuildAndLint(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    const mode = String(args.mode ?? 'both');
    let lintPassed: boolean | null = null;
    let buildPassed: boolean | null = null;
    const logs: string[] = [];

    if (mode === 'lint' || mode === 'both') {
      try {
        const res = await execFileAsync('npm', ['run', 'lint'], {
          cwd: this.workspaceRoot,
          timeout: 60_000,
          shell: false,
        });
        lintPassed = true;
        logs.push(`[lint] PASS\n${res.stdout}`.trim());
      } catch (err) {
        lintPassed = false;
        const e = err as {stdout?: string; stderr?: string; message?: string};
        logs.push(`[lint] FAIL\n${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim());
      }
    }

    if (mode === 'build' || mode === 'both') {
      try {
        const res = await execFileAsync('npm', ['run', 'build'], {
          cwd: this.workspaceRoot,
          timeout: 90_000,
          shell: false,
        });
        buildPassed = true;
        logs.push(`[build] PASS\n${res.stdout}`.trim());
      } catch (err) {
        buildPassed = false;
        const e = err as {stdout?: string; stderr?: string; message?: string};
        logs.push(`[build] FAIL\n${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim());
      }
    }

    const ok = (lintPassed ?? true) && (buildPassed ?? true);
    const outText = redactSecrets(logs.join('\n\n')).slice(0, 4000);
    this.memory.updateTestingStatus({
      ...(lintPassed !== null ? {lintPassed} : {}),
      ...(buildPassed !== null ? {buildPassed} : {}),
      lastOutput: outText,
    });
    if (!ok) {
      this.memory.recordError('build_and_lint', outText.slice(0, 400));
    }

    return {
      callId,
      name: 'run_build_and_lint',
      ok,
      permission: 'autonomous',
      summary: `Lint: ${lintPassed === null ? 'skipped' : lintPassed ? 'PASS' : 'FAIL'}, Build: ${buildPassed === null ? 'skipped' : buildPassed ? 'PASS' : 'FAIL'}`,
      output: {lintPassed, buildPassed, output: outText},
    };
  }

  private async toolRunTests(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    const testFile = typeof args.testFile === 'string' && args.testFile.trim() ? args.testFile.trim() : '';
    let cmd = 'npm';
    let cmdArgs = ['test'];
    if (testFile) {
      const resolved = resolveSafeWorkspacePath(this.workspaceRoot, testFile);
      if (!resolved.ok) throw new Error(resolved.error);
      cmd = 'node';
      cmdArgs = ['--experimental-strip-types', '--test', resolved.relativePath];
    }

    let ok = true;
    let combined = '';
    try {
      const res = await execFileAsync(cmd, cmdArgs, {
        cwd: this.workspaceRoot,
        timeout: 60_000,
        shell: false,
      });
      combined = `${res.stdout}\n${res.stderr}`.trim();
    } catch (err) {
      ok = false;
      const e = err as {stdout?: string; stderr?: string; message?: string};
      combined = `${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim();
    }

    const counts = parseTapCounts(combined);
    const safeOutput = redactSecrets(combined).slice(0, 4000);
    this.memory.updateTestingStatus({
      testsPassed: counts.passed,
      testsFailed: counts.failed,
      lastOutput: safeOutput,
    });
    if (!ok || counts.failed > 0) {
      this.memory.recordError('test_runner', safeOutput.slice(0, 400));
    }

    return {
      callId,
      name: 'run_project_tests',
      ok: ok && counts.failed === 0,
      permission: 'autonomous',
      summary: `Tests: ${counts.passed} passed, ${counts.failed} failed`,
      output: {passed: counts.passed, failed: counts.failed, output: safeOutput},
    };
  }

  private async toolDiagnoseError(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    const focusPath = typeof args.focusPath === 'string' ? args.focusPath.trim() : '';
    const buildRes = await this.toolBuildAndLint(callId, {mode: 'lint'});
    const testRes = await this.toolRunTests(callId, {});
    const snap = this.memory.getSnapshot();

    return {
      callId,
      name: 'diagnose_project_error',
      ok: buildRes.ok && testRes.ok,
      permission: 'autonomous',
      summary: `Diagnostics complete — ${buildRes.summary} | ${testRes.summary}`,
      output: {
        focusPath: focusPath || null,
        lint: buildRes.output,
        tests: testRes.output,
        recentErrors: snap.errorReports.slice(0, 5),
        knownBugs: snap.currentBugs,
      },
    };
  }

  private async toolInspectUrl(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    const rawUrl = String(args.url ?? '');
    const valid = validateInspectionUrl(rawUrl);
    if (!valid.ok) {
      throw new Error(valid.error);
    }

    const response = await fetch(valid.url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8',
        'User-Agent': 'HBB-Safe-Browser-Inspector/1.0',
      },
    });
    const html = await response.text();
    const extracted = extractCandidateSelectorsFromHtml(html);

    this.memory.logActivity('browser', `Inspected ${valid.url.origin}`, extracted.title);

    return {
      callId,
      name: 'inspect_website_url',
      ok: response.ok,
      permission: 'autonomous',
      summary: `Inspected ${valid.url.origin} (HTTP ${response.status}) — ${extracted.elementCount} elements, ${extracted.sideBetCandidates.length} side-bet hints`,
      output: {
        origin: valid.url.origin,
        status: response.status,
        title: extracted.title,
        elementCount: extracted.elementCount,
        mainCandidates: extracted.mainCandidates,
        sideBetCandidates: extracted.sideBetCandidates,
        securityNote: 'Cookies, credentials, and password fields are stripped and never forwarded to Cloud AI.',
      },
    };
  }

  private async toolAnalyzeDom(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    let html = typeof args.html === 'string' ? args.html : '';
    let origin = 'provided-html';

    if (!html && typeof args.url === 'string' && args.url.trim()) {
      const valid = validateInspectionUrl(args.url);
      if (!valid.ok) throw new Error(valid.error);
      origin = valid.url.origin;
      const res = await fetch(valid.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {'User-Agent': 'HBB-DOM-Analyzer/1.0'},
      });
      html = await res.text();
    }

    if (!html.trim()) {
      throw new Error('Provide either html or an authorized url to analyze DOM.');
    }

    const extracted = extractCandidateSelectorsFromHtml(html);
    return {
      callId,
      name: 'analyze_dom_selectors',
      ok: true,
      permission: 'autonomous',
      summary: `Analyzed DOM (${origin}): ${extracted.mainCandidates.length} main candidate(s), ${extracted.sideBetCandidates.length} side-bet candidate(s).`,
      output: {
        origin,
        ...extracted,
      },
    };
  }

  private toolWebsiteProfile(
    callId: string,
    args: Record<string, unknown>
  ): NormalizedToolResult {
    const action = String(args.action ?? 'list');
    if (action === 'list') {
      const profiles = this.memory.getSnapshot().websiteProfiles;
      return {
        callId,
        name: 'manage_website_profile',
        ok: true,
        permission: 'autonomous',
        summary: `Loaded ${profiles.length} website profile(s).`,
        output: {profiles},
      };
    }

    const rawUrl = String(args.url ?? '');
    if (action === 'delete') {
      const removed = this.memory.deleteWebsiteProfile(rawUrl || String(args.name ?? ''));
      return {
        callId,
        name: 'manage_website_profile',
        ok: removed,
        permission: 'approval_required',
        summary: removed ? `Deleted website profile ${rawUrl}` : 'Website profile not found.',
        output: {deleted: removed},
      };
    }

    const valid = validateInspectionUrl(rawUrl);
    if (!valid.ok) throw new Error(valid.error);

    const profile: WebsiteProfile = {
      id: `site-${Buffer.from(valid.url.origin).toString('hex').slice(0, 10)}`,
      name: String(args.name || valid.url.hostname).slice(0, 60),
      origin: valid.url.origin,
      url: valid.url.toString(),
      status: 'inspected',
      verifiedMainSelectors: {},
      verifiedSideBetSelectors: {},
      notes: redactSecrets(String(args.notes ?? 'Read-only VP tracking profile')).slice(0, 300),
      lastInspectedAt: new Date().toISOString(),
    };
    this.memory.upsertWebsiteProfile(profile);

    return {
      callId,
      name: 'manage_website_profile',
      ok: true,
      permission: 'autonomous',
      summary: `Saved read-only website profile for ${profile.origin}.`,
      output: {profile},
    };
  }

  private toolManageConfig(
    callId: string,
    args: Record<string, unknown>
  ): NormalizedToolResult {
    const action = String(args.action ?? 'read');
    const target = String(args.target ?? 'ai_config');
    const snap = this.memory.getSnapshot();

    if (action === 'read') {
      return {
        callId,
        name: 'manage_configuration',
        ok: true,
        permission: 'autonomous',
        summary: `Read configuration for ${target}.`,
        output: {
          target,
          aiConfig: snap.aiConfig,
          testingStatus: snap.testingStatus,
          vpPolicy: 'Virtual Points only; read-only external site tracking',
        },
      };
    }

    const payload = (args.payload as Record<string, unknown>) ?? {};
    if (target === 'ai_config') {
      const updated = this.memory.updateAIConfig(payload);
      return {
        callId,
        name: 'manage_configuration',
        ok: true,
        permission: 'autonomous',
        summary: `Updated AI config (${updated.provider} / ${updated.model}).`,
        output: {aiConfig: updated},
      };
    }

    if (target === 'memory_notes') {
      this.memory.addMemoryNotes({
        completedFeature: typeof payload.completedFeature === 'string' ? payload.completedFeature : undefined,
        pendingTask: typeof payload.pendingTask === 'string' ? payload.pendingTask : undefined,
        decision: typeof payload.decision === 'string' ? payload.decision : undefined,
        bug: typeof payload.bug === 'string' ? payload.bug : undefined,
        resolveBug: typeof payload.resolveBug === 'string' ? payload.resolveBug : undefined,
      });
      return {
        callId,
        name: 'manage_configuration',
        ok: true,
        permission: 'autonomous',
        summary: 'Updated Project Memory context.',
        output: {updated: true},
      };
    }

    return {
      callId,
      name: 'manage_configuration',
      ok: true,
      permission: 'approval_required',
      summary: `Applied approved configuration update to ${target}.`,
      output: {target, applied: true},
    };
  }

  private toolDatabaseMigration(
    callId: string,
    args: Record<string, unknown>
  ): NormalizedToolResult {
    const action = String(args.action ?? 'status');
    if (action === 'status' || action === 'verify') {
      const snap = this.memory.getSnapshot();
      return {
        callId,
        name: 'manage_database_migration',
        ok: true,
        permission: 'autonomous',
        summary: `Store v${snap.version} verified (${snap.conversations.length} conversations, ${snap.tasks.length} tasks, ${snap.fileChanges.length} file changes).`,
        output: {
          version: snap.version,
          conversations: snap.conversations.length,
          tasks: snap.tasks.length,
          fileChanges: snap.fileChanges.length,
          websiteProfiles: snap.websiteProfiles.length,
        },
      };
    }
    if (action === 'backup') {
      const backupId = this.memory.createStoreBackup();
      return {
        callId,
        name: 'manage_database_migration',
        ok: true,
        permission: 'autonomous',
        summary: `Created Project Memory backup: ${backupId}`,
        output: {backupId},
      };
    }
    if (action === 'reset') {
      const backupId = this.memory.resetVolatileStoreWithBackup();
      return {
        callId,
        name: 'manage_database_migration',
        ok: true,
        permission: 'approval_required',
        summary: `Reset volatile memory store after backup (${backupId}).`,
        output: {backupId, reset: true},
      };
    }
    throw new Error(`Unsupported migration action: ${action}`);
  }

  private async toolGitControl(
    callId: string,
    args: Record<string, unknown>
  ): Promise<NormalizedToolResult> {
    const action = String(args.action ?? 'status');
    const runGit = async (gitArgs: string[]) => {
      try {
        const res = await execFileAsync('git', gitArgs, {
          cwd: this.workspaceRoot,
          timeout: 30_000,
          shell: false,
        });
        return {ok: true, output: `${res.stdout}\n${res.stderr}`.trim()};
      } catch (err) {
        const e = err as {stdout?: string; stderr?: string; message?: string};
        return {ok: false, output: `${e.stdout || ''}\n${e.stderr || e.message || ''}`.trim()};
      }
    };

    if (action === 'status') {
      const res = await runGit(['status', '--short']);
      return {
        callId,
        name: 'git_version_control',
        ok: res.ok,
        permission: 'autonomous',
        summary: res.ok ? 'Git status inspected.' : 'Git repository not initialized yet.',
        output: {action, output: res.output},
      };
    }
    if (action === 'diff') {
      const res = await runGit(['diff', '--stat']);
      return {
        callId,
        name: 'git_version_control',
        ok: res.ok,
        permission: 'autonomous',
        summary: res.ok ? 'Git diff inspected.' : 'Git diff unavailable.',
        output: {action, output: res.output},
      };
    }
    if (action === 'log') {
      const res = await runGit(['log', '-n', '10', '--oneline']);
      return {
        callId,
        name: 'git_version_control',
        ok: res.ok,
        permission: 'autonomous',
        summary: res.ok ? 'Git log inspected.' : 'Git log unavailable.',
        output: {action, output: res.output},
      };
    }
    if (action === 'init') {
      const res = await runGit(['init']);
      return {
        callId,
        name: 'git_version_control',
        ok: res.ok,
        permission: 'approval_required',
        summary: res.ok ? 'Initialized git repository.' : `git init failed: ${res.output}`,
        output: {action, output: res.output},
      };
    }
    if (action === 'commit') {
      const msg = String(args.message ?? 'Agent checkpoint commit').slice(0, 120);
      await runGit(['add', '-A']);
      const res = await runGit(['commit', '-m', msg]);
      return {
        callId,
        name: 'git_version_control',
        ok: res.ok,
        permission: 'approval_required',
        summary: res.ok ? `Committed: ${msg}` : `git commit failed: ${res.output}`,
        output: {action, output: res.output},
      };
    }
    throw new Error(`Unsupported git action: ${action}`);
  }
}
