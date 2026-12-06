import crypto from 'node:crypto';
import type {Express, Request, Response} from 'express';
import type {ProjectMemoryState} from './types.ts';

export interface OpenClawConfig {
  gatewayUrl?: string;
  secretKey?: string;
  enabled: boolean;
}

export function getOpenClawConfig(): OpenClawConfig {
  const gatewayUrl = process.env.OPENCLAW_GATEWAY_URL?.trim();
  const secretKey = process.env.OPENCLAW_SECRET_KEY?.trim();
  return {
    gatewayUrl: gatewayUrl || undefined,
    secretKey: secretKey || undefined,
    enabled: Boolean(gatewayUrl),
  };
}

export function computeOpenClawSignature(bodyString: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(bodyString, 'utf8').digest('hex');
}

export function verifyOpenClawSignature(
  bodyString: string,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = computeOpenClawSignature(bodyString, secret);
  const cleanHeader = signatureHeader.replace(/^sha256=/i, '').trim();
  try {
    const expectedBuf = Buffer.from(expected, 'hex');
    const headerBuf = Buffer.from(cleanHeader, 'hex');
    if (expectedBuf.length !== headerBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, headerBuf);
  } catch {
    return false;
  }
}

export async function dispatchOpenClawTelemetry(
  payload: unknown,
  gatewayUrl?: string,
  secretKey?: string
): Promise<{ok: boolean; status?: number; error?: string}> {
  const url = gatewayUrl || process.env.OPENCLAW_GATEWAY_URL?.trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return {ok: false, error: 'OpenClaw gateway URL is not configured.'};
  }
  const secret = secretKey || process.env.OPENCLAW_SECRET_KEY?.trim() || '';
  const bodyString = JSON.stringify({
    source: 'dragon-tiger-exposure-bot',
    timestamp: new Date().toISOString(),
    payload,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'HBB-OpenClaw-Bridge/1.0',
  };

  if (secret) {
    headers['X-OpenClaw-Signature'] = `sha256=${computeOpenClawSignature(bodyString, secret)}`;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: bodyString,
    });
    return {ok: res.ok, status: res.status};
  } catch (err) {
    return {ok: false, error: err instanceof Error ? err.message : String(err)};
  }
}

import type {AgentOrchestrator} from './orchestrator.ts';
import type {AgentSSEEvent} from './types.ts';

export function registerOpenClawRoutes(
  app: Express,
  getMemorySnapshot: () => ProjectMemoryState,
  orchestrator?: AgentOrchestrator
): void {
  app.get('/api/agent/openclaw/status', (_req: Request, res: Response) => {
    const cfg = getOpenClawConfig();
    res.json({
      connected: cfg.enabled,
      gatewayUrl: cfg.gatewayUrl ? cfg.gatewayUrl.replace(/\/\/[^@]+@/, '//***@') : null,
      hasSecret: Boolean(cfg.secretKey),
      canExecuteChanges: Boolean(orchestrator),
      timestamp: new Date().toISOString(),
    });
  });

  app.post('/api/agent/openclaw/test-sync', async (_req: Request, res: Response) => {
    const cfg = getOpenClawConfig();
    if (!cfg.enabled || !cfg.gatewayUrl) {
      res.status(400).json({
        ok: false,
        error: 'OpenClaw gateway URL not configured. Set OPENCLAW_GATEWAY_URL in server environment.',
      });
      return;
    }
    const snap = getMemorySnapshot();
    const result = await dispatchOpenClawTelemetry(
      {
        action: 'test_sync',
        summary: 'OpenClaw connectivity test ping from Dragon Tiger Exposure Bot',
        tasksCount: snap.tasks.length,
        apiUsage: snap.apiUsage,
      },
      cfg.gatewayUrl,
      cfg.secretKey
    );
    res.json({
      ok: result.ok,
      status: result.status,
      error: result.error,
      gatewayUrl: cfg.gatewayUrl.replace(/\/\/[^@]+@/, '//***@'),
    });
  });

  app.post('/api/agent/openclaw/webhook', async (req: Request, res: Response) => {
    const cfg = getOpenClawConfig();
    const sigHeader = req.get('x-openclaw-signature');
    const rawBody = JSON.stringify(req.body ?? {});

    // Webhook can run agent prompts (file edits), so it must never be open without a secret.
    if (!cfg.secretKey || !verifyOpenClawSignature(rawBody, sigHeader, cfg.secretKey)) {
      res.status(401).json({error: 'Invalid OpenClaw webhook HMAC signature.'});
      return;
    }

    const command = req.body?.command || req.body?.action;
    const prompt =
      typeof req.body?.prompt === 'string' && req.body.prompt.trim()
        ? req.body.prompt.trim()
        : typeof req.body?.message === 'string' && req.body.message.trim()
          ? req.body.message.trim()
          : typeof req.body?.text === 'string' && req.body.text.trim()
            ? req.body.text.trim()
            : '';

    if (prompt && orchestrator) {
      let finalEvent: Extract<AgentSSEEvent, {type: 'done'}> | null = null;
      let errorEvent: Extract<AgentSSEEvent, {type: 'error'}> | null = null;

      await orchestrator.runPromptStream({
        prompt,
        emitEvent: (evt) => {
          if (evt.type === 'done') finalEvent = evt;
          else if (evt.type === 'error') errorEvent = evt;
        },
      });

      if (errorEvent) {
        const errEvt = errorEvent as Extract<AgentSSEEvent, {type: 'error'}>;
        res.status(502).json({
          ok: false,
          error: errEvt.error,
          task: errEvt.task,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (finalEvent) {
        const doneEvt = finalEvent as Extract<AgentSSEEvent, {type: 'done'}>;
        res.json({
          ok: true,
          command: command || 'chat',
          response: doneEvt.message.content,
          toolTraces: doneEvt.message.toolTraces,
          task: doneEvt.task,
          timestamp: new Date().toISOString(),
        });
        return;
      }
    }

    res.json({
      ok: true,
      receivedCommand: command || 'ping',
      timestamp: new Date().toISOString(),
    });
  });
}
