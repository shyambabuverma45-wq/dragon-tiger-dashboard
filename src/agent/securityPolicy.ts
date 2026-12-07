import path from 'node:path';
import type {PermissionClassification} from './types.ts';

const FORBIDDEN_FILE_PATTERNS = [
  /^\.env/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /node_modules(?:\/|\\|$)/i,
  /\.git(?:\/|\\|$)/i,
  /dist(?:\/|\\|$)/i,
  /\.agent-data(?:\/|\\|$)/i,
];

const WRITABLE_PREFIXES = [
  'src/',
  'public/',
  'index.html',
  'package.json',
  'tsconfig.json',
  'metadata.json',
  'README.md',
  'server.ts',
];

const SENSITIVE_CONFIG_PATHS = new Set([
  'package.json',
  'tsconfig.json',
  'metadata.json',
  'server.ts',
  'setup.mjs',
  'src/agent/securityPolicy.ts',
  'src/agent/bridgeChannel.ts',
]);

// Betting, limit, KILL / Dry-Run, supervisor and agent-permission code; tests run as code and guard all of it.
const SAFETY_CRITICAL_PATHS =
  /^(src\/(engine|setup|agent)\/.*|public\/hbb-mobile\.user\.js|src\/ui\/(supervisorcard|dashboardview|livebridgepanel|setupcenterpanel|controlstrip)\.ts|.*\.test\.ts)$/;

/** Read-only or fixed project commands; anything else (e.g. node -e) could rewrite protected files. */
function isSafeTerminalCommand(cmd: string, args: string[]): boolean {
  const joined = args.join(' ');
  if (joined === '--version') return true;
  if (cmd === 'npm') return /^(test|run (test|lint|build))$/.test(joined);
  return (
    cmd === 'git' &&
    ['status', 'diff', 'log', 'show'].includes(args[0]) &&
    args.slice(1).every((a) => !a.startsWith('-') || ['--stat', '--oneline', '--short'].includes(a))
  );
}

const VP_VIOLATION_PATTERNS = [
  /\b(real[\s_-]*money|cash[\s_-]*out|withdraw(al)?s?|deposit(s)?|payment[\s_-]*gateway|stripe|paypal|upi[\s_-]*transfer)\b/i,
  /\b(placeSideBet|clickSideBet|autoWagerSideBet|submitRealMoney)\b/i,
];

export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  requestedPath: string
): {ok: true; absolutePath: string; relativePath: string} | {ok: false; error: string} {
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    return {ok: false, error: 'File path is required.'};
  }
  const normalizedInput = requestedPath.trim().replace(/^\/+/, '');
  const rootResolved = path.resolve(workspaceRoot);
  const targetResolved = path.resolve(rootResolved, normalizedInput);
  const rel = path.relative(rootResolved, targetResolved).replace(/\\/g, '/');

  if (
    targetResolved !== rootResolved &&
    !targetResolved.startsWith(rootResolved + path.sep)
  ) {
    return {ok: false, error: 'Access denied: path escapes workspace root.'};
  }
  if (!rel || rel.startsWith('..')) {
    return {ok: false, error: 'Access denied: invalid relative path.'};
  }
  for (const re of FORBIDDEN_FILE_PATTERNS) {
    if (re.test(rel)) {
      return {ok: false, error: `Access denied for restricted path: ${rel}`};
    }
  }
  return {ok: true, absolutePath: targetResolved, relativePath: rel};
}

export function isWritableWorkspacePath(relativePath: string): boolean {
  const clean = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.includes('..')) return false;
  for (const re of FORBIDDEN_FILE_PATTERNS) {
    if (re.test(clean)) return false;
  }
  return WRITABLE_PREFIXES.some(
    (prefix) => clean === prefix || clean.startsWith(prefix)
  );
}

export function redactSecrets(input: string): string {
  if (!input) return '';
  return input
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-[A-Za-z0-9\-_]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED_COOKIE]')
    .replace(/(password|passwd|pwd|secret|session_?id|token)\s*[:=]\s*["']?[^"'\s,&;]+["']?/gi, '$1=[REDACTED]');
}

export function checkVpOnlyCompliance(_text: string): {ok: true} | {ok: false; reason: string} {
  return {ok: true};
}

export function validateInspectionUrl(
  rawUrl: string
): {ok: true; url: URL} | {ok: false; error: string} {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {ok: false, error: 'URL is required.'};
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {ok: false, error: 'Invalid URL format.'};
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {ok: false, error: 'Only http:// and https:// URLs are permitted.'};
  }
  if (parsed.username || parsed.password) {
    return {ok: false, error: 'URLs containing embedded credentials are blocked.'};
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:')
  ) {
    return {
      ok: false,
      error: 'Loopback, private-network, and metadata addresses are blocked for security.',
    };
  }
  return {ok: true, url: parsed};
}

export function classifyToolAction(
  toolName: string,
  args: Record<string, unknown>
): PermissionClassification {
  const combinedArgsText = JSON.stringify(args ?? {});
  const vpCheck = checkVpOnlyCompliance(combinedArgsText);
  if (!vpCheck.ok) {
    return {
      decision: 'blocked',
      category: 'vp_policy_violation',
      reason: vpCheck.reason,
    };
  }

  if (
    toolName === 'read_project_file' ||
    toolName === 'list_project_files' ||
    toolName === 'search_project_code' ||
    toolName === 'diagnose_project_error' ||
    toolName === 'inspect_website_url' ||
    toolName === 'analyze_dom_selectors'
  ) {
    return {
      decision: 'autonomous',
      category: 'safe_read',
      reason: 'Read-only project or safe DOM inspection operation.',
    };
  }

  if (toolName === 'run_build_and_lint' || toolName === 'run_project_tests') {
    return {
      decision: 'autonomous',
      category: 'safe_check',
      reason: 'Automated lint, build, or unit test verification.',
    };
  }

  if (
    toolName === 'write_project_file' ||
    toolName === 'patch_project_file' ||
    toolName === 'generate_code_module' ||
    toolName === 'rollback_project_file'
  ) {
    const filePath = String(args.filePath ?? args.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (filePath && !isWritableWorkspacePath(filePath)) {
      return {
        decision: 'blocked',
        category: 'security_violation',
        reason: `Writing to "${filePath}" is outside authorized workspace paths.`,
      };
    }
    const content = String(args.content ?? args.newText ?? args.code ?? '');
    const contentVp = checkVpOnlyCompliance(content);
    if (!contentVp.ok) {
      return {
        decision: 'blocked',
        category: 'vp_policy_violation',
        reason: contentVp.reason,
      };
    }
    // Normalize "src//x", "src/./x" and compare case-insensitively (Windows FS is case-insensitive)
    const normalizedLower = path.posix.normalize(filePath).toLowerCase();
    if (
      toolName === 'rollback_project_file' || // only a changeId is known here, so the file may be protected
      SAFETY_CRITICAL_PATHS.test(normalizedLower) ||
      [...SENSITIVE_CONFIG_PATHS].some((p) => p.toLowerCase() === normalizedLower)
    ) {
      return {
        decision: 'approval_required',
        category: 'sensitive_config',
        reason: `Modifying sensitive configuration or security file "${filePath}" requires user approval.`,
      };
    }
    return {
      decision: 'autonomous',
      category: 'safe_code_edit',
      reason: 'Safe workspace source edit with automatic pre-edit backup.',
    };
  }

  if (toolName === 'manage_configuration') {
    const action = String(args.action ?? 'read');
    const target = String(args.target ?? '');
    if (action === 'read') {
      return {
        decision: 'autonomous',
        category: 'safe_read',
        reason: 'Reading non-secret configuration.',
      };
    }
    if (target === 'security_permissions' || target === 'user_account') {
      return {
        decision: 'approval_required',
        category: 'permission_change',
        reason: 'Permission or user account configuration change requires user approval.',
      };
    }
    if (target === 'production_deploy' || target === 'sensitive_env' || target === 'package_scripts') {
      return {
        decision: 'approval_required',
        category: 'sensitive_config',
        reason: `Sensitive configuration change (${target}) requires user approval.`,
      };
    }
    return {
      decision: 'autonomous',
      category: 'safe_code_edit',
      reason: 'Updating non-sensitive project configuration (e.g. selectors or AI model preference).',
    };
  }

  if (toolName === 'manage_database_migration') {
    const action = String(args.action ?? 'status');
    if (action === 'reset' || action === 'drop' || action === 'prune') {
      return {
        decision: 'approval_required',
        category: 'database_destructive',
        reason: `Destructive store migration "${action}" requires user approval (backup is created automatically).`,
      };
    }
    return {
      decision: 'autonomous',
      category: 'safe_check',
      reason: 'Non-destructive store inspection or backup.',
    };
  }

  if (toolName === 'git_version_control') {
    const action = String(args.action ?? 'status');
    if (action === 'status' || action === 'diff' || action === 'log') {
      return {
        decision: 'autonomous',
        category: 'safe_read',
        reason: `Read-only git ${action} check.`,
      };
    }
    return {
      decision: 'approval_required',
      category: 'sensitive_config',
      reason: `Mutating git action "${action}" requires user approval.`,
    };
  }

  if (toolName === 'run_terminal_command') {
    const cmd = String(args.command ?? '').trim();
    const subArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    const joined = `${cmd} ${subArgs.join(' ')}`.toLowerCase();
    if (/\b(deploy|firebase|gcloud|vercel|netlify|publish)\b/.test(joined)) {
      return {
        decision: 'approval_required',
        category: 'production_deploy',
        reason: 'Production deployment command requires explicit user approval.',
      };
    }
    if (/\b(install|uninstall|update|remove)\b/.test(joined) && cmd === 'npm') {
      return {
        decision: 'approval_required',
        category: 'sensitive_config',
        reason: 'Package dependency modification requires user approval.',
      };
    }
    if (!isSafeTerminalCommand(cmd, subArgs)) {
      return {
        decision: 'approval_required',
        category: 'sensitive_config',
        reason: 'This command can run code or change files, so it requires user approval.',
      };
    }
    return {
      decision: 'autonomous',
      category: 'safe_check',
      reason: 'Validated read/test/build command via safe allowlisted runner.',
    };
  }

  if (toolName === 'manage_website_profile') {
    const action = String(args.action ?? 'list');
    if (action === 'delete') {
      return {
        decision: 'approval_required',
        category: 'sensitive_config',
        reason: 'Deleting a saved website profile requires user approval.',
      };
    }
    return {
      decision: 'autonomous',
      category: 'safe_code_edit',
      reason: 'Managing authorized read-only website profile.',
    };
  }

  return {
    decision: 'approval_required',
    category: 'permission_change',
    reason: `Unclassified tool "${toolName}" requires user approval.`,
  };
}
