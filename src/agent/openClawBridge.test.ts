import test from 'node:test';
import assert from 'node:assert';
import {
  computeOpenClawSignature,
  verifyOpenClawSignature,
  getOpenClawConfig,
} from './openClawBridge.ts';

test('OpenClaw HMAC signature computation and verification', () => {
  const secret = 'test-claw-secret';
  const body = JSON.stringify({ping: true});
  const sig = computeOpenClawSignature(body, secret);

  assert.ok(verifyOpenClawSignature(body, `sha256=${sig}`, secret));
  assert.ok(verifyOpenClawSignature(body, sig, secret));
  assert.strictEqual(verifyOpenClawSignature(body, 'sha256=wrongsig', secret), false);
  assert.strictEqual(verifyOpenClawSignature(body, undefined, secret), false);
});

test('OpenClaw config detection from environment variables', () => {
  const prevUrl = process.env.OPENCLAW_GATEWAY_URL;
  const prevSec = process.env.OPENCLAW_SECRET_KEY;
  try {
    process.env.OPENCLAW_GATEWAY_URL = 'https://gateway.openclaw.ai/webhook';
    process.env.OPENCLAW_SECRET_KEY = 'my-secret';
    const cfg = getOpenClawConfig();
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.gatewayUrl, 'https://gateway.openclaw.ai/webhook');
    assert.strictEqual(cfg.secretKey, 'my-secret');
  } finally {
    if (prevUrl === undefined) delete process.env.OPENCLAW_GATEWAY_URL;
    else process.env.OPENCLAW_GATEWAY_URL = prevUrl;
    if (prevSec === undefined) delete process.env.OPENCLAW_SECRET_KEY;
    else process.env.OPENCLAW_SECRET_KEY = prevSec;
  }
});

test('registerOpenClawRoutes serves status and executes chat webhook prompt', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const app = express();
  app.use(express.json());

  const mockMemoryState = {tasks: [], apiUsage: {totalTokens: 0}} as unknown as any;
  let receivedPrompt = '';
  const mockOrchestrator = {
    runPromptStream: async (opts: any) => {
      receivedPrompt = opts.prompt;
      opts.emitEvent({
        type: 'done',
        message: {content: `Processed: ${opts.prompt}`, toolTraces: []},
        task: {id: 'mock-task-1', status: 'completed'},
        memory: mockMemoryState,
      });
    },
  } as unknown as any;

  const {registerOpenClawRoutes} = await import('./openClawBridge.ts');
  registerOpenClawRoutes(app, () => mockMemoryState, mockOrchestrator);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as {port: number};
  const base = `http://127.0.0.1:${addr.port}`;

  const prevSecret = process.env.OPENCLAW_SECRET_KEY;
  try {
    const statusRes = await fetch(`${base}/api/agent/openclaw/status`);
    assert.strictEqual(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.strictEqual(statusData.canExecuteChanges, true);

    const hookBody = JSON.stringify({prompt: 'Fix bet limits and update config'});

    // No secret configured -> webhook must refuse to run prompts
    delete process.env.OPENCLAW_SECRET_KEY;
    const openRes = await fetch(`${base}/api/agent/openclaw/webhook`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: hookBody,
    });
    assert.strictEqual(openRes.status, 401);
    assert.strictEqual(receivedPrompt, '');

    process.env.OPENCLAW_SECRET_KEY = 'hook-secret';
    const unsignedRes = await fetch(`${base}/api/agent/openclaw/webhook`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: hookBody,
    });
    assert.strictEqual(unsignedRes.status, 401);

    const hookRes = await fetch(`${base}/api/agent/openclaw/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OpenClaw-Signature': `sha256=${computeOpenClawSignature(hookBody, 'hook-secret')}`,
      },
      body: hookBody,
    });
    assert.strictEqual(hookRes.status, 200);
    const hookData = await hookRes.json();
    assert.strictEqual(hookData.ok, true);
    assert.strictEqual(hookData.response, 'Processed: Fix bet limits and update config');
    assert.strictEqual(receivedPrompt, 'Fix bet limits and update config');
  } finally {
    if (prevSecret === undefined) delete process.env.OPENCLAW_SECRET_KEY;
    else process.env.OPENCLAW_SECRET_KEY = prevSecret;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

