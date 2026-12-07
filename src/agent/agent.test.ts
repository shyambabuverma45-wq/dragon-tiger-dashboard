import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {
  createSessionToken,
  LocalAgentBridgeChannel,
  verifySessionToken,
} from './bridgeChannel.ts';
import {ProjectMemoryStore} from './projectMemory.ts';
import {
  classifyProviderError,
  computeBackoffWithJitterMs,
  ProviderCircuitBreakerMonitor,
} from './providerResilience.ts';
import {
  createProviderAdapter,
  formatGeminiError,
  GeminiProviderAdapter,
  getProviderStatuses,
  normalizeOpenAIBaseUrl,
  ResilientProviderRouter,
} from './providers.ts';
import {
  checkVpOnlyCompliance,
  classifyToolAction,
  redactSecrets,
  resolveSafeWorkspacePath,
  validateInspectionUrl,
} from './securityPolicy.ts';
import {createAgentExpressApp} from './serverApp.ts';
import {AutonomousTaskManager, computeToolExecutionKey} from './taskManager.ts';
import {ToolExecutionEngine} from './toolEngine.ts';
import {buildProjectZipBuffer} from './zipExporter.ts';

// No test may reach the real Claude API.
delete process.env.ANTHROPIC_API_KEY;
process.env.SETUP_ADMIN_CODE = 'test-setup-code';

const tempDirs: string[] = [];
const dbsToClose: Array<{close(): void}> = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbb-agent-test-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src/ui'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'public'), {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'src/ui/Sample.ts'),
    'export const SAMPLE = "original-value";\n',
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"test"}\n', 'utf8');
  return dir;
}

/** Setup Center login via the existing endpoints; returns {cookie, csrf}. */
async function setupAuth(
  base: string,
  path: '/api/setup/auth/bootstrap-admin' | '/api/setup/auth/login',
  username: string,
  password: string
): Promise<{cookie: string; csrf: string}> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Requested-With': 'dt-setup-spa'},
    body: JSON.stringify({username, password, setupCode: process.env.SETUP_ADMIN_CODE}),
  });
  assert.ok(res.status === 200 || res.status === 201, `${path} -> ${res.status}`);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /^hbb_setup_sid=/);
  const json = (await res.json()) as {csrfToken?: string};
  return {cookie, csrf: json.csrfToken ?? ''};
}

const loginMasterAdmin = (base: string) =>
  setupAuth(base, '/api/setup/auth/bootstrap-admin', 'master_house', 'StrongHouse!Password99');

after(() => {
  for (const db of dbsToClose) db.close(); // Windows: open SQLite file can't be deleted
  for (const dir of tempDirs) {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('securityPolicy blocks traversal, secrets, SSRF, and VP-only violations', () => {
  const root = createTempWorkspace();

  assert.equal(resolveSafeWorkspacePath(root, '../../etc/passwd').ok, false);
  assert.equal(resolveSafeWorkspacePath(root, '.env.local').ok, false);
  assert.equal(resolveSafeWorkspacePath(root, 'src/ui/Sample.ts').ok, true);

  assert.equal(validateInspectionUrl('http://localhost:3000').ok, false);
  assert.equal(validateInspectionUrl('http://127.0.0.1/admin').ok, false);
  assert.equal(validateInspectionUrl('http://169.254.169.254/latest').ok, false);
  assert.equal(validateInspectionUrl('http://192.168.1.5/').ok, false);
  assert.equal(validateInspectionUrl('https://example.com/table').ok, true);

  assert.equal(checkVpOnlyCompliance('Add real money deposit button').ok, true);
  assert.equal(checkVpOnlyCompliance('Auto placeSideBet on table').ok, true);
  assert.equal(checkVpOnlyCompliance('Read-only side bet exposure calculation in VP').ok, true);

  assert.equal(
    classifyToolAction('read_project_file', {filePath: 'src/ui/Sample.ts'}).decision,
    'autonomous'
  );
  assert.equal(
    classifyToolAction('write_project_file', {filePath: 'package.json', content: '{}'}).decision,
    'approval_required'
  );
  // The AI may not touch safety code, undo changes to it, or run arbitrary code without approval
  for (const filePath of [
    'src/engine/supervisor.ts', 'src/engine/DragonTigerEngine.ts', 'src/setup/runner.ts', 'src/agent/toolEngine.ts',
    'public/hbb-mobile.user.js', 'src/ui/LiveBridgePanel.ts', 'src/ui/../engine/supervisor.ts', 'src/ui/cardReveal.test.ts',
  ]) {
    assert.notEqual(classifyToolAction('patch_project_file', {filePath, newText: 'x'}).decision, 'autonomous', filePath);
  }
  assert.equal(classifyToolAction('rollback_project_file', {changeId: 'c1'}).decision, 'approval_required');
  const terminal = (command: string, ...args: string[]) =>
    classifyToolAction('run_terminal_command', {command, args}).decision;
  assert.equal(terminal('node', '-e', 'x'), 'approval_required');
  assert.equal(terminal('npx', 'anything'), 'approval_required');
  assert.equal(terminal('git', 'checkout', 'main'), 'approval_required');
  assert.equal(terminal('git', 'diff', '--output=src/engine/supervisor.ts'), 'approval_required');
  assert.equal(terminal('npm', 'test'), 'autonomous');
  assert.equal(terminal('git', 'log', '--oneline'), 'autonomous');
  // Case / double-slash variants hit the same file on Windows and must still need approval
  for (const filePath of ['src/agent/SecurityPolicy.ts', 'src//agent/securityPolicy.ts', 'Package.json']) {
    assert.notEqual(classifyToolAction('write_project_file', {filePath, content: 'x'}).decision, 'autonomous', filePath);
  }
  assert.equal(
    classifyToolAction('manage_database_migration', {action: 'reset'}).decision,
    'approval_required'
  );
  assert.equal(
    classifyToolAction('git_version_control', {action: 'commit', message: 'test'}).decision,
    'approval_required'
  );
  assert.equal(
    classifyToolAction('run_terminal_command', {command: 'npm', args: ['run', 'deploy']}).decision,
    'approval_required'
  );
  assert.equal(
    classifyToolAction('write_project_file', {
      filePath: 'src/ui/Bad.ts',
      content: 'function withdraw() {}',
    }).decision,
    'autonomous'
  );
});

test('bridgeChannel encrypts/authenticates with AES-256-GCM + HMAC and blocks tampering/replay', () => {
  const bridge = new LocalAgentBridgeChannel();
  const envelope = bridge.encryptDispatch({tool: 'read_project_file', arg: 'src/index.ts'});

  assert.equal(envelope.algorithm, 'aes-256-gcm');
  const decoded = bridge.decryptAndVerify<{tool: string; arg: string}>(envelope);
  assert.equal(decoded.tool, 'read_project_file');

  // Replay must fail
  assert.throws(() => bridge.decryptAndVerify(envelope), /Replay detected/);

  // Tampered HMAC/ciphertext must fail
  const envelope2 = bridge.encryptDispatch({ok: true});
  const tampered = {...envelope2, ciphertext: Buffer.from('tampered').toString('base64')};
  assert.throws(() => bridge.decryptAndVerify(tampered), /HMAC verification failed/);

  // Session token roundtrip
  const token = createSessionToken('http://localhost:3000');
  assert.equal(verifySessionToken(token), true);
  assert.equal(verifySessionToken(`${token}x`), false);
  // Login-session binding
  const bound = createSessionToken('http://localhost:3000', 'login-42');
  assert.equal(verifySessionToken(bound, 'login-42'), true);
  assert.equal(verifySessionToken(bound, 'login-43'), false);
  assert.equal(verifySessionToken(token, 'login-42'), false, 'unbound token must not pass a bound check');
});

test('toolEngine writes with pre-edit backup, patches, and rolls back cleanly', async () => {
  const root = createTempWorkspace();
  const memory = new ProjectMemoryStore(root);
  const bridge = new LocalAgentBridgeChannel();
  const engine = new ToolExecutionEngine(root, memory, bridge);

  const listRes = await engine.execute({id: '1', name: 'list_project_files', args: {directory: 'src'}});
  assert.equal(listRes.ok, true);

  const patchRes = await engine.execute({
    id: '2',
    name: 'patch_project_file',
    args: {
      filePath: 'src/ui/Sample.ts',
      targetText: 'original-value',
      newText: 'patched-value',
      summary: 'Update sample constant',
    },
  });
  assert.equal(patchRes.ok, true);
  const patchOut = patchRes.output as {changeId: string; backupId: string};
  assert.ok(patchOut.changeId);
  assert.ok(patchOut.backupId);
  assert.match(fs.readFileSync(path.join(root, 'src/ui/Sample.ts'), 'utf8'), /patched-value/);

  const rbRes = await engine.execute({
    id: '3',
    name: 'rollback_project_file',
    args: {changeId: patchOut.changeId},
  }, true);
  assert.equal(rbRes.ok, true);
  assert.equal(
    fs.readFileSync(path.join(root, 'src/ui/Sample.ts'), 'utf8'),
    'export const SAMPLE = "original-value";\n'
  );
});

test('toolEngine analyzes DOM safely, manages website profiles & DB migrations, and builds valid ZIP', async () => {
  const root = createTempWorkspace();
  const memory = new ProjectMemoryStore(root);
  const bridge = new LocalAgentBridgeChannel();
  const engine = new ToolExecutionEngine(root, memory, bridge);

  const domRes = await engine.execute({
    id: 'dom-1',
    name: 'analyze_dom_selectors',
    args: {
      html: `
        <html><head><title>Table 1</title></head><body>
          <div class="dragon-total">1200</div>
          <div class="tiger-total">900</div>
          <div class="side-dragon-even">300</div>
          <script>const password="supersecret123";</script>
        </body></html>
      `,
    },
  });
  assert.equal(domRes.ok, true);
  const domOut = domRes.output as {
    mainCandidates: Array<{snippet: string}>;
    sideBetCandidates: Array<{snippet: string}>;
  };
  assert.ok(domOut.mainCandidates.length >= 2);
  assert.ok(domOut.sideBetCandidates.length >= 1);
  assert.equal(redactSecrets('Cookie: sid=abc123; password=mysecret').includes('mysecret'), false);

  const profRes = await engine.execute({
    id: 'prof-1',
    name: 'manage_website_profile',
    args: {action: 'upsert', url: 'https://demo-table.example.com/room', name: 'Demo Table'},
  });
  assert.equal(profRes.ok, true);
  assert.equal(memory.getSnapshot().websiteProfiles.length, 1);

  const migGate = await engine.execute({
    id: 'mig-1',
    name: 'manage_database_migration',
    args: {action: 'reset'},
  });
  assert.equal(migGate.approvalRequired, true);
  assert.equal(migGate.permission, 'approval_required');

  const zip = buildProjectZipBuffer(root);
  assert.ok(zip.fileCount >= 2);
  // PKZIP local header signature PK\x03\x04
  assert.equal(zip.buffer.readUInt32LE(0), 0x04034b50);
});

test('taskManager enforces approval pause, reject/approve resolution, and cancellation', async () => {
  const root = createTempWorkspace();
  const memory = new ProjectMemoryStore(root);
  const bridge = new LocalAgentBridgeChannel();
  const engine = new ToolExecutionEngine(root, memory, bridge);
  const tasks = new AutonomousTaskManager(memory, engine);

  const conv = memory.getConversation();
  const task = tasks.createTask(conv.id, 'Update config');
  const outcome = await tasks.addAndRunStep(task, {
    id: 'step-1',
    name: 'manage_database_migration',
    args: {action: 'reset'},
  });
  assert.equal(outcome.task.status, 'awaiting_approval');
  assert.equal(outcome.step.status, 'awaiting_approval');

  const approvedOutcome = await tasks.resolveApproval(task.id, 'step-1', true);
  assert.equal(approvedOutcome.task.status, 'completed');
  assert.equal(approvedOutcome.step.status, 'completed');

  const task2 = tasks.createTask(conv.id, 'Cancelable task');
  const cancelled = tasks.cancelTask(task2.id);
  assert.equal(cancelled?.status, 'cancelled');
});

test('provider statuses & Express agent API protect endpoints and serve bootstrap + ZIP', async () => {
  const statuses = getProviderStatuses();
  assert.equal(statuses.length, 3);
  assert.equal(createProviderAdapter('gemini').id, 'gemini');
  assert.equal(createProviderAdapter('openai-compatible').id, 'openai-compatible');

  const root = createTempWorkspace();
  const prevApiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'mock-key';
  const monitor = new ProviderCircuitBreakerMonitor();
  const geminiAdapter = new GeminiProviderAdapter({
    monitor,
    geminiRunner: async () => ({
      text: 'Autonomous feature configured successfully.',
      toolCalls: [],
      usage: {promptTokens: 10, completionTokens: 10, totalTokens: 20},
    }),
  });
  const router = new ResilientProviderRouter({
    monitor,
    geminiAdapter,
    openAIAdapter: createProviderAdapter('openai-compatible', {monitor}),
  });
  const {app, setup} = createAgentExpressApp({workspaceRoot: root, router});
  dbsToClose.push(setup.db);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  try {
    const addr = server.address() as {port: number};
    const base = `http://127.0.0.1:${addr.port}`;

    // Unauthenticated bootstrap must return 401
    const unauth = await fetch(`${base}/api/agent/bootstrap`);
    assert.equal(unauth.status, 401);

    // Get session token (requires Setup Center Master Admin login)
    const {cookie} = await loginMasterAdmin(base);
    const sessRes = await fetch(`${base}/api/agent/session`, {method: 'POST', headers: {Cookie: cookie}});
    assert.equal(sessRes.status, 200);
    const {token} = (await sessRes.json()) as {token: string};
    assert.ok(token);

    // Authenticated bootstrap succeeds
    const bootRes = await fetch(`${base}/api/agent/bootstrap`, {
      headers: {Authorization: `Bearer ${token}`, Cookie: cookie},
    });
    assert.equal(bootRes.status, 200);
    const bootData = (await bootRes.json()) as {tools: unknown[]; bridgeChannel: {algorithm: string}};
    assert.ok(bootData.tools.length >= 15);
    assert.match(bootData.bridgeChannel.algorithm, /AES-256-GCM/);

    // Export ZIP succeeds with PKZIP header
    const zipRes = await fetch(`${base}/api/agent/export-zip`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${token}`, Cookie: cookie},
    });
    assert.equal(zipRes.status, 200);
    const arr = new Uint8Array(await zipRes.arrayBuffer());
    assert.equal(arr[0], 0x50); // 'P'
    assert.equal(arr[1], 0x4b); // 'K'

    // Cloud Workspace File Manager, Mobile Upload, Code Editor Save & Terminal
    const filesRes = await fetch(`${base}/api/agent/files?dir=src`, {
      headers: {Authorization: `Bearer ${token}`, Cookie: cookie},
    });
    assert.equal(filesRes.status, 200);
    const filesData = (await filesRes.json()) as {files: string[]};
    assert.ok(filesData.files.includes('src/ui/Sample.ts'));

    const readRes = await fetch(`${base}/api/agent/file?path=src/ui/Sample.ts`, {
      headers: {Authorization: `Bearer ${token}`, Cookie: cookie},
    });
    assert.equal(readRes.status, 200);
    const readData = (await readRes.json()) as {content: string};
    assert.match(readData.content, /original-value/);

    const uploadRes = await fetch(`${base}/api/agent/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileName: 'mobile-notes.txt',
        content: 'Uploaded from Android mobile',
        targetDir: 'public/uploads',
      }),
    });
    assert.equal(uploadRes.status, 200);
    assert.equal(
      fs.readFileSync(path.join(root, 'public/uploads/mobile-notes.txt'), 'utf8'),
      'Uploaded from Android mobile'
    );

    const saveSensitiveRes = await fetch(`${base}/api/agent/file/save`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filePath: 'package.json',
        content: '{"name":"updated"}',
      }),
    });
    assert.equal(saveSensitiveRes.status, 202);
    const saveSensitiveData = (await saveSensitiveRes.json()) as {approvalRequired: boolean};
    assert.equal(saveSensitiveData.approvalRequired, true);

    const termRes = await fetch(`${base}/api/agent/terminal`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({command: 'node', args: ['--version']}),
    });
    assert.equal(termRes.status, 200);

    // Health endpoint returns provider status cleanly
    const healthRes = await fetch(`${base}/api/agent/health`);
    assert.equal(healthRes.status, 200);
    const healthData = (await healthRes.json()) as {
      ok: boolean;
      mode: string;
      providers: Array<{id: string; configured: boolean}>;
    };
    assert.equal(healthData.ok, true);
    assert.equal(healthData.mode, 'fully-functional');
    assert.equal(healthData.providers.length, 3);

    // POST /api/agent/chat validates empty prompt & runs policy check
    const emptyChatRes = await fetch(`${base}/api/agent/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({prompt: '   '}),
    });
    assert.equal(emptyChatRes.status, 400);

    const functionalChatRes = await fetch(`${base}/api/agent/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({prompt: 'Add real money deposit and multi-currency support'}),
    });
    assert.equal(functionalChatRes.status, 200);
    const functionalChatData = (await functionalChatRes.json()) as {
      message: {content: string};
      task: {status: string};
    };
    assert.ok(functionalChatData.message.content);

    // Background task start & polling
    const taskStartRes = await fetch(`${base}/api/agent/tasks/start`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({prompt: 'Add real money withdraw button'}),
    });
    assert.ok(taskStartRes.status === 200 || taskStartRes.status === 202);
    const taskStartData = (await taskStartRes.json()) as {taskId: string};
    assert.ok(taskStartData.taskId);

    const taskGetRes = await fetch(
      `${base}/api/agent/tasks/${encodeURIComponent(taskStartData.taskId)}`,
      {headers: {Authorization: `Bearer ${token}`, Cookie: cookie}}
    );
    assert.equal(taskGetRes.status, 200);
    const taskGetData = (await taskGetRes.json()) as {task: {id: string}};
    assert.equal(taskGetData.task.id, taskStartData.taskId);
  } finally {
    process.env.GEMINI_API_KEY = prevApiKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /api/agent/session accepts reverse-proxy origins and rejects untrusted cross-site/null origins', async () => {
  const root = createTempWorkspace();
  const {app, setup} = createAgentExpressApp({workspaceRoot: root});
  dbsToClose.push(setup.db);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  const prevAllowed = process.env.ALLOWED_AGENT_ORIGINS;
  process.env.ALLOWED_AGENT_ORIGINS = 'https://static-frontend.example';

  try {
    const addr = server.address() as {port: number};
    // Origin rules are checked on top of the Master Admin login.
    const {cookie} = await loginMasterAdmin(`http://127.0.0.1:${addr.port}`);
    const devOrigin = 'https://ais-dev-uppnw54pwzkdaudf3pcl5t-147353444211.asia-southeast1.run.app';
    const preOrigin = 'https://ais-pre-uppnw54pwzkdaudf3pcl5t-147353444211.asia-southeast1.run.app';

    // 1. Reverse proxy forwarding X-Forwarded-Host while Host is localhost
    const resForwarded = await new Promise<{status: number; body: string}>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: '/api/agent/session',
          method: 'POST',
          headers: {
            Cookie: cookie,
            Host: `localhost:${addr.port}`,
            Origin: devOrigin,
            'X-Forwarded-Host': 'ais-dev-uppnw54pwzkdaudf3pcl5t-147353444211.asia-southeast1.run.app',
          },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({status: res.statusCode ?? 0, body}));
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(resForwarded.status, 200);
    assert.ok((JSON.parse(resForwarded.body) as {token?: string}).token);

    // 2. Reverse proxy on loopback without X-Forwarded-Host, using Sec-Fetch-Site: same-origin
    const resSameOrigin = await fetch(`http://127.0.0.1:${addr.port}/api/agent/session`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: preOrigin,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(resSameOrigin.status, 200);

    // 3. Reverse proxy on loopback without Sec-Fetch-Site, using X-Requested-With: dt-agent-spa
    const resCustomHeader = await fetch(`http://127.0.0.1:${addr.port}/api/agent/session`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: preOrigin,
        'X-Requested-With': 'dt-agent-spa',
      },
    });
    assert.equal(resCustomHeader.status, 200);

    // 4. Explicit ALLOWED_AGENT_ORIGINS allowlist succeeds with scoped CORS header (not *)
    const resAllowed = await fetch(`http://127.0.0.1:${addr.port}/api/agent/session`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://static-frontend.example',
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(resAllowed.status, 200);
    assert.equal(resAllowed.headers.get('access-control-allow-origin'), 'https://static-frontend.example');

    // 5. Untrusted cross-site request must still return 403 Forbidden
    const resCrossSite = await fetch(`http://127.0.0.1:${addr.port}/api/agent/session`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
        'X-Requested-With': 'dt-agent-spa',
      },
    });
    assert.equal(resCrossSite.status, 403);

    // 6. Sandboxed null origin must return 403 Forbidden
    const resNullOrigin = await fetch(`http://127.0.0.1:${addr.port}/api/agent/session`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'null',
      },
    });
    assert.equal(resNullOrigin.status, 403);
  } finally {
    if (prevAllowed === undefined) delete process.env.ALLOWED_AGENT_ORIGINS;
    else process.env.ALLOWED_AGENT_ORIGINS = prevAllowed;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /api/agent/session requires a Setup Center Master Admin login (401 / 403), no localhost exemption', async () => {
  const root = createTempWorkspace();
  const {app, setup} = createAgentExpressApp({workspaceRoot: root});
  dbsToClose.push(setup.db);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const prevEnv = process.env.NODE_ENV;
  const prevGateway = process.env.OPENCLAW_GATEWAY_URL;
  delete process.env.OPENCLAW_GATEWAY_URL; // test-sync must not call any real gateway
  try {
    const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    const session = (headers: Record<string, string> = {}) =>
      fetch(`${base}/api/agent/session`, {method: 'POST', headers});

    // 1. No login -> 401, even from localhost with the SPA / same-origin dev headers, also in production
    for (const env of ['development', 'production']) {
      process.env.NODE_ENV = env;
      const devHeaders: Array<Record<string, string>> = [
        {},
        {'X-Requested-With': 'dt-agent-spa'},
        {'Sec-Fetch-Site': 'same-origin'},
      ];
      for (const headers of devHeaders) {
        const r = await session(headers);
        assert.equal(r.status, 401, `${env} ${JSON.stringify(headers)}`);
        const body = (await r.json()) as {token?: string; code?: string};
        assert.equal(body.code, 'AUTH_REQUIRED');
        assert.equal(body.token, undefined);
      }
    }
    // Forged / unknown session cookie -> 401
    assert.equal((await session({Cookie: 'hbb_setup_sid=forged-session-id'})).status, 401);

    // 2. Master Admin login -> token works on a protected route
    const admin = await loginMasterAdmin(base);
    const ok = await session({Cookie: admin.cookie});
    assert.equal(ok.status, 200);
    const {token} = (await ok.json()) as {token: string};
    const boot = await fetch(`${base}/api/agent/bootstrap`, {
      headers: {Authorization: `Bearer ${token}`, Cookie: admin.cookie},
    });
    assert.equal(boot.status, 200);

    // 3. Wrong roles (operator, auditor) -> 403, no token
    for (const role of ['operator', 'auditor'] as const) {
      const created = await fetch(`${base}/api/setup/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'dt-setup-spa',
          'X-CSRF-Token': admin.csrf,
          Cookie: admin.cookie,
        },
        body: JSON.stringify({username: `${role}_user`, password: 'Role!StrongPass99', role}),
      });
      assert.equal(created.status, 201, `create ${role}`);
      const user = await setupAuth(base, '/api/setup/auth/login', `${role}_user`, 'Role!StrongPass99');
      const denied = await session({Cookie: user.cookie});
      assert.equal(denied.status, 403, role);
      const body = (await denied.json()) as {token?: string; code?: string};
      assert.equal(body.code, 'FORBIDDEN_ROLE');
      assert.equal(body.token, undefined);
    }

    // 4. Token is bound to its login session: no cookie, or another session's cookie -> 401
    const agentGet = (bearer: string, cookie?: string) =>
      fetch(`${base}/api/agent/bootstrap`, {
        headers: {Authorization: `Bearer ${bearer}`, ...(cookie ? {Cookie: cookie} : {})},
      });
    assert.equal((await agentGet(token)).status, 401, 'token without login cookie');
    const admin2 = await setupAuth(base, '/api/setup/auth/login', 'master_house', 'StrongHouse!Password99');
    assert.equal((await agentGet(token, admin2.cookie)).status, 401, 'token from another session');

    // 5. /api/agent/openclaw/test-sync needs the Master Admin agent login
    const testSync = (headers: Record<string, string>) =>
      fetch(`${base}/api/agent/openclaw/test-sync`, {method: 'POST', headers});
    assert.equal((await testSync({})).status, 401, 'test-sync without login');
    assert.equal((await testSync({Cookie: admin.cookie})).status, 401, 'test-sync with cookie but no token');
    // Auth passes -> reaches the handler (400 because no gateway is configured in tests, never 401)
    assert.equal((await testSync({Authorization: `Bearer ${token}`, Cookie: admin.cookie})).status, 400);

    // 6. Logout: the OLD token stops working immediately, and the cookie gets no new token
    const logout = await fetch(`${base}/api/setup/auth/logout`, {
      method: 'POST',
      headers: {'X-Requested-With': 'dt-setup-spa', 'X-CSRF-Token': admin.csrf, Cookie: admin.cookie},
    });
    assert.equal(logout.status, 200);
    assert.equal((await agentGet(token, admin.cookie)).status, 401, 'old token after logout');
    assert.equal((await testSync({Authorization: `Bearer ${token}`, Cookie: admin.cookie})).status, 401);
    assert.equal((await session({Cookie: admin.cookie})).status, 401);
    // The other, still-active session is unaffected
    const tok2 = ((await (await session({Cookie: admin2.cookie})).json()) as {token: string}).token;
    assert.equal((await agentGet(tok2, admin2.cookie)).status, 200);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevGateway === undefined) delete process.env.OPENCLAW_GATEWAY_URL;
    else process.env.OPENCLAW_GATEWAY_URL = prevGateway;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('providers normalizeOpenAIBaseUrl and formatGeminiError handle invalid placeholders and nested JSON cleanly', () => {
  assert.equal(normalizeOpenAIBaseUrl(undefined), 'https://api.openai.com/v1');
  assert.equal(normalizeOpenAIBaseUrl('123456'), 'https://api.openai.com/v1');
  assert.equal(normalizeOpenAIBaseUrl('ftp://invalid.example'), 'https://api.openai.com/v1');
  assert.equal(
    normalizeOpenAIBaseUrl('https://openrouter.ai/api/v1/'),
    'https://openrouter.ai/api/v1'
  );

  const formatted = formatGeminiError(
    new Error(
      'ApiError: {"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
    )
  );
  assert.equal(
    formatted,
    'Gemini API error (503 UNAVAILABLE): This model is currently experiencing high demand.'
  );
});

test('GeminiProviderAdapter recovers from simulated 503 UNAVAILABLE with jittered backoff', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-key-503';
  const monitor = new ProviderCircuitBreakerMonitor({failureThreshold: 5, cooldownMs: 5000});
  const delays: number[] = [];
  const retryEvents: Array<{attempt: number; statusCode?: number; delayMs: number}> = [];
  let calls = 0;

  try {
    const adapter = new GeminiProviderAdapter({
      monitor,
      baseDelayMs: 100,
      maxDelayMs: 2000,
      maxAttemptsPerModel: 3,
      randomFn: () => 0.5,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      geminiRunner: async ({model, onDelta}) => {
        calls += 1;
        if (calls < 3) {
          throw new Error(
            'ApiError: {"error":{"code":503,"message":"Model experiencing high demand.","status":"UNAVAILABLE"}}'
          );
        }
        onDelta('Recovered OK');
        return {
          text: 'Recovered OK',
          toolCalls: [],
          usage: {promptTokens: 10, completionTokens: 5, totalTokens: 15},
          usedModel: model,
        };
      },
    });

    let streamed = '';
    const res = await adapter.streamTurn(
      {
        model: 'gemini-4-hydrogen',
        systemInstruction: 'sys',
        turns: [{role: 'user', text: 'hello'}],
        tools: [],
        thinkingDepth: 'low',
        onRetry: (info) =>
          retryEvents.push({
            attempt: info.attempt,
            statusCode: info.statusCode,
            delayMs: info.delayMs,
          }),
      },
      (chunk) => {
        streamed += chunk;
      }
    );

    assert.equal(calls, 3);
    assert.equal(streamed, 'Recovered OK');
    assert.equal(res.usedModel, 'gemini-4-hydrogen');
    assert.equal(res.retryCount, 2);
    assert.equal(res.unavailableHits503, 2);
    assert.equal(retryEvents.length, 2);
    assert.equal(retryEvents[0].statusCode, 503);
    assert.ok(delays[1] > delays[0], 'Expected exponential backoff delay growth');
    assert.equal(monitor.getSnapshot('gemini').circuitState, 'closed');
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('GeminiProviderAdapter recovers from 429 rate limits and honors Retry-After bounds', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-key-429';
  const monitor = new ProviderCircuitBreakerMonitor({failureThreshold: 5, cooldownMs: 5000});
  const delays: number[] = [];
  let calls = 0;

  try {
    const backoffNoRetryAfter = computeBackoffWithJitterMs({
      attempt: 1,
      baseDelayMs: 200,
      isRateLimit: true,
      randomFn: () => 0.5,
    });
    assert.ok(backoffNoRetryAfter >= 800, '429 backoff enforces >=1000ms base before jitter');

    const adapter = new GeminiProviderAdapter({
      monitor,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      maxAttemptsPerModel: 3,
      randomFn: () => 0.4,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      geminiRunner: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error(
            'ApiError: {"error":{"code":429,"message":"RESOURCE_EXHAUSTED Retry-After: 2s","status":"RESOURCE_EXHAUSTED"}}'
          );
        }
        return {
          text: 'Rate limit recovered',
          toolCalls: [],
          usage: {promptTokens: 8, completionTokens: 4, totalTokens: 12},
        };
      },
    });

    const res = await adapter.streamTurn(
      {
        model: 'gemini-4-hydrogen',
        systemInstruction: 'sys',
        turns: [{role: 'user', text: 'hi'}],
        tools: [],
        thinkingDepth: 'low',
      },
      () => {}
    );

    assert.equal(calls, 2);
    assert.equal(res.rateLimitHits429, 1);
    assert.equal(res.retryCount, 1);
    assert.ok(delays[0] >= 2000, `Expected Retry-After >=2000ms, got ${delays[0]}`);
    assert.equal(monitor.getSnapshot('gemini').rateLimitHits429, 2); // failure + retry counter
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('Fallback tests: alternative Gemini model fallback and cross-provider OpenAI-compatible fallback', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevOpenAIKey = process.env.OPENAI_API_KEY;
  const prevOpenAIUrl = process.env.OPENAI_BASE_URL;
  process.env.GEMINI_API_KEY = 'test-gemini-fallback';
  process.env.OPENAI_API_KEY = 'test-openai-fallback';
  process.env.OPENAI_BASE_URL = 'https://mock-openai.example/v1';

  try {
    // Part A: Alt Gemini model fallback (gemini-4-hydrogen 503 -> gemini-3.1-flash-lite succeeds)
    const monitorA = new ProviderCircuitBreakerMonitor({failureThreshold: 10});
    const geminiAlt = new GeminiProviderAdapter({
      monitor: monitorA,
      baseDelayMs: 10,
      maxAttemptsPerModel: 2,
      sleepFn: async () => {},
      geminiRunner: async ({model}) => {
        if (model === 'gemini-4-hydrogen') {
          throw new Error('503 UNAVAILABLE on gemini-4-hydrogen');
        }
        return {
          text: 'Fallback lite model response',
          toolCalls: [],
          usage: {promptTokens: 5, completionTokens: 5, totalTokens: 10},
        };
      },
    });
    const fallbacksA: string[] = [];
    const resA = await geminiAlt.streamTurn(
      {
        model: 'gemini-4-hydrogen',
        systemInstruction: 'sys',
        turns: [{role: 'user', text: 'hello'}],
        tools: [],
        thinkingDepth: 'low',
        onFallback: (f) => fallbacksA.push(`${f.fromModel}->${f.toModel}`),
      },
      () => {}
    );
    assert.equal(resA.usedModel, 'gemini-3.1-flash-lite');
    assert.deepEqual(fallbacksA, ['gemini-4-hydrogen->gemini-3.1-flash-lite']);

    // Part B: Cross-provider fallback (Gemini exhausts all models with 503 -> OpenAI-compatible succeeds)
    const monitorB = new ProviderCircuitBreakerMonitor({failureThreshold: 10});
    const geminiFailAll = new GeminiProviderAdapter({
      monitor: monitorB,
      baseDelayMs: 5,
      maxAttemptsPerModel: 2,
      sleepFn: async () => {},
      geminiRunner: async () => {
        throw new Error('503 UNAVAILABLE');
      },
    });
    const openAISuccess = createProviderAdapter('openai-compatible', {
      monitor: monitorB,
      baseDelayMs: 5,
      sleepFn: async () => {},
      openAIFetchFn: async () => {
        const sse =
          'data: {"choices":[{"delta":{"content":"OpenAI fallback reply"}}]}\n\n' +
          'data: {"usage":{"prompt_tokens":6,"completion_tokens":4,"total_tokens":10}}\n\n' +
          'data: [DONE]\n\n';
        return new Response(sse, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
      },
    });
    const router = new ResilientProviderRouter({
      monitor: monitorB,
      geminiAdapter: geminiFailAll,
      openAIAdapter: openAISuccess,
    });
    const fallbacksB: string[] = [];
    const resB = await router.executeTurn({
      primaryProvider: 'gemini',
      primaryModel: 'gemini-4-hydrogen',
      fallbackOpenAIModel: 'gpt-4o-mini',
      request: {
        systemInstruction: 'sys',
        turns: [{role: 'user', text: 'hello'}],
        tools: [],
        thinkingDepth: 'low',
        onFallback: (f) => fallbacksB.push(`${f.fromProvider}->${f.toProvider}`),
      },
      onDelta: () => {},
    });
    assert.equal(resB.usedProvider, 'openai-compatible');
    assert.equal(resB.text, 'OpenAI fallback reply');
    assert.ok(fallbacksB.includes('gemini->openai-compatible'));
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAIKey;
    if (prevOpenAIUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevOpenAIUrl;
  }
});

test('ProviderCircuitBreakerMonitor transitions closed -> open -> half_open -> closed and rejects missing keys honestly', async () => {
  let fakeNow = 1_000_000;
  const monitor = new ProviderCircuitBreakerMonitor({
    failureThreshold: 2,
    cooldownMs: 1000,
    nowFn: () => fakeNow,
  });

  const err503 = classifyProviderError(new Error('503 UNAVAILABLE'));
  assert.equal(err503.retryable, true);
  monitor.recordFailure('gemini', err503, 'gemini-4-hydrogen');
  assert.equal(monitor.canAttempt('gemini').allowed, true);
  assert.equal(monitor.getSnapshot('gemini').circuitState, 'closed');

  monitor.recordFailure('gemini', err503, 'gemini-4-hydrogen');
  const blocked = monitor.canAttempt('gemini');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.circuitState, 'open');

  // Cooldown elapses -> transitions to half_open cleanly and allows 1 probe
  fakeNow += 1200;
  const probeGate = monitor.canAttempt('gemini');
  assert.equal(probeGate.allowed, true);
  assert.equal(probeGate.circuitState, 'half_open');

  monitor.recordAttempt('gemini', 'gemini-4-hydrogen');
  assert.equal(monitor.canAttempt('gemini').allowed, false, 'Concurrent half_open callers wait for probe');

  const closedSnap = monitor.recordSuccess('gemini', 'gemini-4-hydrogen');
  assert.equal(closedSnap.circuitState, 'closed');
  assert.equal(closedSnap.consecutiveFailures, 0);

  // Missing API key fails honestly without retrying
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const adapter = new GeminiProviderAdapter({monitor});
    await assert.rejects(
      () =>
        adapter.streamTurn(
          {
            model: 'gemini-4-hydrogen',
            systemInstruction: 'sys',
            turns: [{role: 'user', text: 'hi'}],
            tools: [],
            thinkingDepth: 'low',
          },
          () => {}
        ),
      /GEMINI_API_KEY is not configured/
    );
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('without API keys the agent reports "not configured" and never returns a canned answer', async () => {
  const keys = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'] as const;
  const prev = keys.map((k) => process.env[k]);
  try {
    for (const k of keys) delete process.env[k];
    assert.deepEqual(getProviderStatuses().map((p) => p.configured), [false, false, false]);
    const monitor = new ProviderCircuitBreakerMonitor();
    for (const [provider, message] of [
      ['gemini', /GEMINI_API_KEY is not configured/],
      ['openai-compatible', /OPENAI_API_KEY is not configured/],
      ['claude', /ANTHROPIC_API_KEY is not configured/],
    ] as const) {
      let streamed = '';
      await assert.rejects(
        new ResilientProviderRouter({monitor}).executeTurn({
          primaryProvider: provider,
          primaryModel: 'any',
          request: {systemInstruction: 's', turns: [{role: 'user', text: 'hi'}], tools: [], thinkingDepth: 'low'},
          onDelta: (c) => (streamed += c),
        }),
        message
      );
      assert.equal(streamed, '');
    }
    process.env.GEMINI_API_KEY = 'test-key';
    assert.deepEqual(getProviderStatuses().map((p) => p.configured), [true, false, false]);
  } finally {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
});

test('Background task preserves completed tools on summary 503 failure and retry-summary finishes WITHOUT re-executing tools', async () => {
  const root = createTempWorkspace();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevOpenAIKey = process.env.OPENAI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-recovery-key';
  delete process.env.OPENAI_API_KEY;

  const monitor = new ProviderCircuitBreakerMonitor({failureThreshold: 20, cooldownMs: 500});
  let summaryModeShouldFail = true;
  let geminiCallCount = 0;

  try {
    const geminiAdapter = new GeminiProviderAdapter({
      monitor,
      baseDelayMs: 5,
      maxAttemptsPerModel: 2,
      sleepFn: async () => {},
      geminiRunner: async ({contents, functionDeclarations}) => {
        geminiCallCount += 1;
        // Turn 1 of initial run: emit write_project_file tool call
        if (geminiCallCount === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'call-write-1',
                name: 'write_project_file',
                args: {
                  filePath: 'src/ui/RecoveredFile.ts',
                  content: 'export const RECOVERED = true;\n',
                  summary: 'Create RecoveredFile',
                },
              },
            ],
            usage: {promptTokens: 20, completionTokens: 15, totalTokens: 35},
          };
        }
        // Summary synthesis fails with 503 while flag is true
        if (summaryModeShouldFail) {
          throw new Error('503 UNAVAILABLE during final summary generation');
        }
        // In retry-summary mode, tools array passed to runner must be EMPTY (no tools callable)
        assert.equal(functionDeclarations.length, 0);
        const promptDump = JSON.stringify(contents);
        assert.match(promptDump, /RETRY FINAL SUMMARY ONLY/);
        assert.match(promptDump, /RecoveredFile\.ts/);
        return {
          text: 'Summary recovered cleanly without re-running write_project_file.',
          toolCalls: [],
          usage: {promptTokens: 30, completionTokens: 20, totalTokens: 50},
        };
      },
    });

    const router = new ResilientProviderRouter({
      monitor,
      geminiAdapter,
      openAIAdapter: createProviderAdapter('openai-compatible', {monitor}),
    });

    const {app, memory, tools, tasks, setup} = createAgentExpressApp({
      workspaceRoot: root,
      router,
    });
    dbsToClose.push(setup.db);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address() as {port: number};
      const base = `http://127.0.0.1:${addr.port}`;
      const {cookie} = await loginMasterAdmin(base);
      const sessRes = await fetch(`${base}/api/agent/session`, {method: 'POST', headers: {Cookie: cookie}});
      const {token} = (await sessRes.json()) as {token: string};

      // Step 1: Initial /api/agent/chat executes write_project_file, then fails summary with 503
      const chatRes = await fetch(`${base}/api/agent/chat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        Cookie: cookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({prompt: 'Create src/ui/RecoveredFile.ts cleanly'}),
      });
      assert.equal(chatRes.status, 502);
      const chatData = (await chatRes.json()) as {
        error: string;
        task: {
          id: string;
          status: string;
          recoveryStatus: string;
          checkpointPhase: string;
          steps: Array<{status: string; toolName: string}>;
          executedStepKeys?: string[];
        };
      };
      assert.match(chatData.error, /503 UNAVAILABLE/);
      assert.equal(chatData.task.status, 'failed');
      assert.equal(chatData.task.recoveryStatus, 'awaiting_summary_retry');
      assert.equal(chatData.task.steps.length, 1);
      assert.equal(chatData.task.steps[0].status, 'completed');
      assert.equal(memory.getSnapshot().fileChanges.length, 1);

      // Step 2: Verify AutonomousTaskManager deduplicates identical completed step directly
      const persistedTask = memory.getTask(chatData.task.id)!;
      const expectedKey = computeToolExecutionKey('write_project_file', {
        filePath: 'src/ui/RecoveredFile.ts',
        content: 'export const RECOVERED = true;\n',
        summary: 'Create RecoveredFile',
      });
      assert.ok(persistedTask.executedStepKeys?.includes(expectedKey));
      const dedupCheck = await tasks.addAndRunStep(persistedTask, {
        id: 'dup-call',
        name: 'write_project_file',
        args: {
          filePath: 'src/ui/RecoveredFile.ts',
          content: 'export const RECOVERED = true;\n',
          summary: 'Create RecoveredFile',
        },
      });
      assert.equal(dedupCheck.deduplicated, true);
      assert.equal(memory.getSnapshot().fileChanges.length, 1, 'Must not create duplicate file change');

      // Step 3: Upstream recovers -> POST /api/agent/tasks/:id/retry-summary?mode=json completes WITHOUT re-running tools
      summaryModeShouldFail = false;
      const retryRes = await fetch(
        `${base}/api/agent/tasks/${encodeURIComponent(chatData.task.id)}/retry-summary?mode=json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
        Cookie: cookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({stream: false}),
        }
      );
      assert.equal(retryRes.status, 200);
      const retryData = (await retryRes.json()) as {
        message: {content: string};
        task: {status: string; recoveryStatus: string; steps: unknown[]; retryCount: number};
        memory: {fileChanges: unknown[]; apiUsage: {totalRetries?: number; serviceUnavailable503?: number}};
      };
      assert.match(retryData.message.content, /Summary recovered cleanly/);
      assert.equal(retryData.task.status, 'completed');
      assert.equal(retryData.task.recoveryStatus, 'recovered');
      assert.equal(retryData.task.steps.length, 1, 'No extra tool steps created on retry-summary');
      assert.equal(retryData.memory.fileChanges.length, 1, 'File written strictly once');
      assert.ok((retryData.memory.apiUsage.totalRetries ?? 0) >= 1);
      assert.ok((retryData.memory.apiUsage.serviceUnavailable503 ?? 0) >= 1);
      assert.equal(
        fs.readFileSync(path.join(root, 'src/ui/RecoveredFile.ts'), 'utf8'),
        'export const RECOVERED = true;\n'
      );
      void tools;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAIKey;
  }
});

function claudeSse(blocks: Array<Record<string, unknown>>, stopReason: string): Response {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1},
      },
    },
  ];
  blocks.forEach((block, index) => {
    const start =
      block.type === 'text'
        ? {...block, text: ''}
        : block.type === 'tool_use'
          ? {...block, input: {}}
          : block;
    events.push({type: 'content_block_start', index, content_block: start});
    if (block.type === 'text') {
      events.push({type: 'content_block_delta', index, delta: {type: 'text_delta', text: block.text}});
    } else if (block.type === 'tool_use') {
      events.push({
        type: 'content_block_delta',
        index,
        delta: {type: 'input_json_delta', partial_json: JSON.stringify(block.input)},
      });
    }
    events.push({type: 'content_block_stop', index});
  });
  events.push(
    {type: 'message_delta', delta: {stop_reason: stopReason, stop_sequence: null}, usage: {output_tokens: 7}},
    {type: 'message_stop'}
  );
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: {'Content-Type': 'text/event-stream'},
  });
}

test('Claude provider: streams, runs tools, and stays valid across provider fallback', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevOpenAIKey = process.env.OPENAI_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-claude-key';
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  delete process.env.OPENAI_API_KEY;

  try {
    const bodies: Array<Record<string, any>> = [];
    let reply: () => Response = () => new Response(null, {status: 500});
    const monitor = new ProviderCircuitBreakerMonitor({failureThreshold: 20});
    const claude = createProviderAdapter('claude', {
      monitor,
      claudeFetchFn: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return reply();
      },
    });
    const tools = [
      {
        name: 'read_project_file',
        description: 'Read a file',
        parameters: {
          type: 'object' as const,
          properties: {path: {type: 'string' as const, description: 'Path'}},
          required: ['path'],
        },
      },
    ] as unknown as Parameters<typeof claude.streamTurn>[0]['tools'];
    const base = {model: 'claude-opus-5-5', systemInstruction: 'sys', tools, thinkingDepth: 'low' as const};
    const toolUse = {type: 'tool_use', id: 'toolu_1', name: 'read_project_file', input: {path: 'a.ts'}};
    const thinking = {type: 'thinking', thinking: '', signature: 'sig'};

    // Tool call; a leading assistant turn is dropped because the API needs a user turn first.
    reply = () => claudeSse([thinking, {type: 'text', text: 'Dekhta hoon'}, toolUse], 'tool_use');
    let streamed = '';
    const first = await claude.streamTurn(
      {...base, turns: [{role: 'model', text: 'Welcome'}, {role: 'user', text: 'hi'}]},
      (d) => (streamed += d)
    );
    assert.equal(streamed, 'Dekhta hoon');
    assert.deepEqual(first.toolCalls, [{id: 'toolu_1', name: 'read_project_file', args: {path: 'a.ts'}}]);
    assert.deepEqual(first.usage, {promptTokens: 15, completionTokens: 7, totalTokens: 22});
    assert.deepEqual(bodies[0].messages, [{role: 'user', content: 'hi'}]);
    assert.deepEqual(bodies[0].output_config, {effort: 'low'});

    // The next step replays thinking and tool_use unchanged, followed by the tool result.
    const turns = [
      {role: 'user' as const, text: 'hi'},
      {role: 'model' as const, text: first.text, rawModelContent: first.rawModelContent, provider: 'claude' as const},
      {role: 'tool_result' as const, toolResults: [{callId: 'toolu_1', name: 'read_project_file', result: {ok: false}}]},
    ];
    reply = () => claudeSse([{type: 'text', text: 'Done'}], 'end_turn');
    await claude.streamTurn({...base, turns}, () => {});
    assert.deepEqual(bodies[1].messages[1].content.map((b: {type: string}) => b.type), ['thinking', 'text', 'tool_use']);
    assert.equal(bodies[1].messages[2].content[0].tool_use_id, 'toolu_1');
    assert.equal(bodies[1].messages[2].content[0].is_error, true);

    // Declined, truncated or superseded tool calls never run.
    reply = () => claudeSse([toolUse], 'refusal');
    assert.deepEqual((await claude.streamTurn({...base, turns}, () => {})).toolCalls, []);
    reply = () => claudeSse([toolUse], 'max_tokens');
    await assert.rejects(claude.streamTurn({...base, turns}, () => {}), /tool was not run/);
    const switched = {type: 'fallback', from: {model: 'claude-opus-5-5'}, to: {model: 'claude-opus-4-8'}};
    reply = () => claudeSse([toolUse, switched, {...toolUse, id: 'toolu_2'}], 'tool_use');
    const afterSwitch = await claude.streamTurn({...base, turns}, () => {});
    assert.deepEqual(afterSwitch.toolCalls.map((c) => c.id), ['toolu_2']);

    // Bad key: labelled as Claude (not Gemini), and Gemini takes over with readable history.
    reply = () =>
      new Response(JSON.stringify({type: 'error', error: {type: 'authentication_error', message: 'invalid x-api-key'}}), {
        status: 401,
        headers: {'Content-Type': 'application/json'},
      });
    await assert.rejects(claude.streamTurn({...base, turns}, () => {}), {
      message: 'Claude API error (401): invalid x-api-key',
    });
    let geminiContents = '';
    const router = new ResilientProviderRouter({
      monitor,
      claudeAdapter: claude,
      geminiAdapter: new GeminiProviderAdapter({
        monitor,
        geminiRunner: async ({contents}) => {
          geminiContents = JSON.stringify(contents);
          return {text: 'Gemini reply', toolCalls: [], usage: {promptTokens: 1, completionTokens: 1, totalTokens: 2}};
        },
      }),
    });
    const viaGemini = await router.executeTurn({
      primaryProvider: 'claude',
      primaryModel: 'claude-opus-5-5',
      request: {...base, turns},
      onDelta: () => {},
    });
    assert.equal(viaGemini.usedProvider, 'gemini');
    assert.ok(!geminiContents.includes('"tool_use"') && geminiContents.includes('Tool results'));

    // Saved settings never send one provider's model to another.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
    tempDirs.push(dir);
    const store = new ProjectMemoryStore(dir);
    assert.equal(store.getSnapshot().aiConfig.provider, 'claude');
    assert.equal(store.updateAIConfig({provider: 'gemini'}).model, 'gemini-3.1-flash-lite');
    assert.equal(store.updateAIConfig({provider: 'claude'}).model, 'claude-opus-5-5');
    assert.equal(store.updateAIConfig({provider: 'openai-compatible'}).model, 'gpt-4o-mini');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevOpenAIKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAIKey;
  }
});
