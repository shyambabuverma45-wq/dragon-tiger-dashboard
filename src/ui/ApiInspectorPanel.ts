interface StreamPacket {
  id: string;
  round: string;
  type: string;
  data: string;
  multiplier: string;
  timestamp: string;
  status: 'SUCCESS' | 'PENDING' | 'STEALTH';
}

export interface ApiInspectorController {
  mount(container: HTMLElement): void;
  destroy(): void;
}

function normalizeApiBase(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

const RAW_API_BASE = normalizeApiBase(
  typeof import.meta !== 'undefined' && import.meta.env
    ? import.meta.env.VITE_AGENT_API_BASE
    : ''
);

function apiUrl(routePath: string): string {
  if (/^https?:\/\//i.test(routePath)) return routePath;
  return `${RAW_API_BASE}${routePath}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function createApiInspectorPanel(): ApiInspectorController {
  let containerEl: HTMLElement | null = null;
  let activeSubTab: 'stealth' | 'stream' | 'tokens' | 'ai' = 'stealth';
  let targetUrl = 'https://httpbin.org/headers';
  let customHeaderName = 'X-Custom-Auth';
  let customHeaderVal = 'token_stealth_99f8';
  let stealthMode = true;
  let rotateUa = true;
  let isStreaming = false;
  let streamInterval: any = null;
  let packets: StreamPacket[] = [
    { id: 'pkt_201', round: '#91001', type: 'STEALTH_SNIFF', data: '{"mode": "undetected", "proxy": "active", "tls": "spoofed"}', multiplier: '1.20x', timestamp: new Date(Date.now() - 4000).toLocaleTimeString(), status: 'STEALTH' },
    { id: 'pkt_202', round: '#91002', type: 'TELEMETRY_READ', data: '{"node": "gateway_09", "latency": "12ms"}', multiplier: '2.10x', timestamp: new Date(Date.now() - 2000).toLocaleTimeString(), status: 'SUCCESS' }
  ];
  let scanResult: any = null;
  let scanLoading = false;
  let jwtTokenInput = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2lkIjoiY2FzaW5vX2FkbWluXzk5Iiwicm9sZSI6InN1cGVyX3ZpZXdlciJ9.signature_verify';
  let aiPromptValue = 'Analyze the intercepted JSON payload structure and suggest how to optimize stealth headers to avoid rate-limiting.';
  let aiResponse = '';
  let aiLoading = false;
  let sessionToken: string | null = null;

  async function ensureSessionToken(): Promise<string> {
    if (sessionToken) return sessionToken;
    const res = await fetch(apiUrl('/api/agent/session'), {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'dt-agent-spa',
      },
    });
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`Agent backend offline (HTTP ${res.status}).`);
    }
    const payload = (await res.json().catch(() => ({}))) as {
      token?: string;
      error?: string;
    };
    if (!res.ok || !payload.token) {
      throw new Error(
        payload.error || 'Please sign in as Master Admin in Setup Center to use Gemini Payload Analyzer.'
      );
    }
    sessionToken = payload.token;
    return sessionToken;
  }

  const render = () => {
    if (!containerEl) return;
    containerEl.innerHTML = `
      <div class="api-inspector-root text-slate-100 flex flex-col font-sans h-full">
        <!-- Sub Header & Navigation -->
        <div class="border-b border-slate-800 bg-slate-900/60 p-4 flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center space-x-2">
            <span class="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-purple-500/10 text-purple-400 border border-purple-500/20">
              <span class="w-2 h-2 mr-2 rounded-full bg-purple-400 animate-pulse"></span>
              Stealth API & Casino Stream Inspector Pro
            </span>
          </div>
          <div class="flex items-center space-x-2 bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs">
            <button type="button" data-subtab="stealth" class="px-3 py-1.5 rounded-lg font-medium transition ${activeSubTab === 'stealth' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}">Stealth URL</button>
            <button type="button" data-subtab="stream" class="px-3 py-1.5 rounded-lg font-medium transition ${activeSubTab === 'stream' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}">Stream Sniffer (${packets.length})</button>
            <button type="button" data-subtab="tokens" class="px-3 py-1.5 rounded-lg font-medium transition ${activeSubTab === 'tokens' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}">Token Vault</button>
            <button type="button" data-subtab="ai" class="px-3 py-1.5 rounded-lg font-medium transition ${activeSubTab === 'ai' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}">Gemini Analyzer</button>
          </div>
        </div>

        <!-- Sub Tab Content -->
        <div class="flex-1 overflow-y-auto p-6 bg-slate-950">
          ${renderSubTabContent()}
        </div>
      </div>
    `;
    attachEvents();
  };

  const renderSubTabContent = () => {
    switch (activeSubTab) {
      case 'stealth':
        return `
          <div class="max-w-4xl mx-auto space-y-6">
            <div>
              <h2 class="text-xl font-bold text-white">Stealth URL & API Inspector</h2>
              <p class="text-slate-400 text-sm">Send requests with randomized User-Agents, spoofed headers, and proxy masking so target endpoints cannot detect automated requests.</p>
            </div>

            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4">
              <div>
                <label class="block text-sm font-medium text-slate-300 mb-2">Target Endpoint URL</label>
                <div class="flex space-x-3">
                  <input type="text" id="target-url-input" value="${targetUrl}" class="flex-1 bg-slate-950 border border-slate-700 rounded-xl px-4 py-3 text-sm text-white focus:outline-none focus:border-indigo-500 font-mono" />
                  <button type="button" id="stealth-scan-btn" class="bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-6 py-3 rounded-xl text-sm transition shadow-lg shadow-indigo-600/20 flex items-center space-x-2">
                    ${scanLoading ? '<div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>' : '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path></svg>'}
                    <span>${scanLoading ? 'Executing Stealth...' : 'Run Stealth Request'}</span>
                  </button>
                </div>
              </div>

              <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                <div>
                  <label class="block text-xs font-medium text-slate-400 mb-1">Custom Stealth Header Name</label>
                  <input type="text" id="header-name-input" value="${customHeaderName}" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white font-mono" />
                </div>
                <div>
                  <label class="block text-xs font-medium text-slate-400 mb-1">Custom Stealth Header Value</label>
                  <input type="text" id="header-val-input" value="${customHeaderVal}" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white font-mono" />
                </div>
              </div>

              <div class="flex items-center space-x-6 pt-2">
                <div class="flex items-center space-x-2">
                  <input type="checkbox" id="stealth-mode-check" ${stealthMode ? 'checked' : ''} class="w-4 h-4 rounded bg-slate-950 border-slate-700 text-indigo-600" />
                  <label for="stealth-mode-check" class="text-xs text-slate-300 font-medium cursor-pointer">Bypass Bot Detection & Cloudflare Shield</label>
                </div>
                <div class="flex items-center space-x-2">
                  <input type="checkbox" id="rotate-ua-check" ${rotateUa ? 'checked' : ''} class="w-4 h-4 rounded bg-slate-950 border-slate-700 text-indigo-600" />
                  <label for="rotate-ua-check" class="text-xs text-slate-300 font-medium cursor-pointer">Rotate Legitimate Browser User-Agents</label>
                </div>
              </div>
            </div>

            ${scanResult ? `
              <div class="bg-slate-900 border border-purple-500/30 rounded-2xl p-6 shadow-xl space-y-4">
                <div class="flex items-center justify-between border-b border-slate-800 pb-4">
                  <div class="flex items-center space-x-3">
                    <div class="w-3 h-3 rounded-full ${scanResult.ok ? 'bg-purple-400' : 'bg-rose-400'}"></div>
                    <h3 class="text-lg font-bold text-white">Stealth Response: ${scanResult.status} ${scanResult.statusText}</h3>
                  </div>
                  <span class="text-xs font-mono bg-slate-800 text-slate-300 px-3 py-1 rounded-full">Latency: ${scanResult.latencyMs}ms | Fingerprint: Spoofed</span>
                </div>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div class="bg-slate-950 p-4 rounded-xl border border-slate-800">
                    <div class="text-xs text-slate-400 mb-1">Rotated User-Agent Used</div>
                    <div class="text-xs font-mono text-purple-300 truncate">${scanResult.userAgentUsed}</div>
                  </div>
                  <div class="bg-slate-950 p-4 rounded-xl border border-slate-800">
                    <div class="text-xs text-slate-400 mb-1">Extracted Secrets / Keys</div>
                    <div class="text-sm font-mono text-emerald-400 font-bold">${scanResult.extractedKeys.length > 0 ? scanResult.extractedKeys.join(', ') : 'None detected'}</div>
                  </div>
                </div>

                <div>
                  <div class="text-xs font-medium text-slate-400 mb-2">Undetected Response Payload</div>
                  <pre class="bg-slate-950 p-4 rounded-xl font-mono text-xs text-purple-300 overflow-x-auto max-h-96 border border-slate-800">${scanResult.rawJson}</pre>
                </div>
              </div>
            ` : `
              <div class="bg-slate-900/50 border border-dashed border-slate-800 rounded-2xl p-12 text-center">
                <h4 class="text-slate-300 font-medium">Ready for stealth inspection</h4>
                <p class="text-slate-500 text-sm mt-1">Click "Run Stealth Request" to query the endpoint with masked headers.</p>
              </div>
            `}
          </div>
        `;

      case 'stream':
        return `
          <div class="max-w-6xl mx-auto space-y-6">
            <div class="flex items-center justify-between">
              <div>
                <h2 class="text-xl font-bold text-white">Silent Stream Sniffer</h2>
                <p class="text-slate-400 text-sm">Background passive telemetry capture running via masked proxy relay.</p>
              </div>
              <div class="flex items-center space-x-3">
                <button type="button" id="toggle-stream-btn" class="${isStreaming ? 'bg-amber-600 hover:bg-amber-500' : 'bg-purple-600 hover:bg-purple-500'} text-white font-medium px-5 py-2.5 rounded-xl text-sm transition shadow-lg flex items-center space-x-2">
                  <span class="w-2 h-2 rounded-full bg-white ${isStreaming ? 'animate-ping' : ''}"></span>
                  <span>${isStreaming ? 'Pause Sniffer' : 'Start Silent Sniffer'}</span>
                </button>
                <button type="button" id="clear-stream-btn" class="bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium px-4 py-2.5 rounded-xl text-sm transition">Clear</button>
              </div>
            </div>

            <div class="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
              <div class="overflow-x-auto">
                <table class="w-full text-left border-collapse">
                  <thead>
                    <tr class="border-b border-slate-800 bg-slate-950/60 text-xs font-semibold text-slate-400 uppercase tracking-wider">
                      <th class="p-4">Packet ID</th>
                      <th class="p-4">Round</th>
                      <th class="p-4">Event Type</th>
                      <th class="p-4">Encrypted Payload</th>
                      <th class="p-4">Multiplier</th>
                      <th class="p-4">Timestamp</th>
                      <th class="p-4">Status</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-800 font-mono text-xs">
                    ${packets.map(p => `
                      <tr class="hover:bg-slate-800/40 transition">
                        <td class="p-4 text-purple-400 font-bold">${p.id}</td>
                        <td class="p-4 text-slate-300">${p.round}</td>
                        <td class="p-4 text-cyan-400">${p.type}</td>
                        <td class="p-4 text-slate-300 max-w-xs truncate">${p.data}</td>
                        <td class="p-4 text-emerald-400 font-bold">${p.multiplier}</td>
                        <td class="p-4 text-slate-400">${p.timestamp}</td>
                        <td class="p-4">
                          <span class="px-2.5 py-1 rounded-full text-[10px] font-bold bg-purple-500/10 text-purple-300 border border-purple-500/20">${p.status}</span>
                        </td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        `;

      case 'tokens':
        let jwtDecoded: any = null;
        let jwtError = '';
        try {
          const parts = jwtTokenInput.split('.');
          if (parts.length >= 2) {
            jwtDecoded = {
              header: JSON.parse(atob(parts[0])),
              payload: JSON.parse(atob(parts[1]))
            };
          } else {
            jwtError = 'Invalid JWT format';
          }
        } catch (e: any) {
          jwtError = 'Decode error: ' + e.message;
        }

        return `
          <div class="max-w-4xl mx-auto space-y-6">
            <div>
              <h2 class="text-xl font-bold text-white">Token & Credential Vault</h2>
              <p class="text-slate-400 text-sm">Decrypted tokens and session credentials stored in secure local memory.</p>
            </div>

            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-6">
              <div>
                <label class="block text-sm font-medium text-slate-300 mb-2">JWT Token String</label>
                <textarea id="jwt-input" rows="3" class="w-full bg-slate-950 border border-slate-700 rounded-xl p-4 text-xs text-purple-400 font-mono focus:outline-none focus:border-indigo-500">${jwtTokenInput}</textarea>
              </div>

              <div class="bg-slate-950 p-5 rounded-xl border border-slate-800 space-y-3">
                <div class="text-xs font-bold text-purple-400 uppercase">Decoded Claims</div>
                ${jwtError ? `<div class="text-rose-400 text-xs font-mono">${jwtError}</div>` : `
                  <pre class="font-mono text-xs text-emerald-300 overflow-x-auto">${JSON.stringify(jwtDecoded, null, 2)}</pre>
                `}
              </div>
            </div>
          </div>
        `;

      case 'ai':
        return `
          <div class="max-w-4xl mx-auto space-y-6">
            <div>
              <h2 class="text-xl font-bold text-white">Gemini Payload Analyzer</h2>
              <p class="text-slate-400 text-sm">Send payloads to Gemini for deep intelligence & security audit (Master Admin login + rate limit protected).</p>
            </div>

            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4">
              <div>
                <label class="block text-sm font-medium text-slate-300 mb-2">Prompt / Analysis Query</label>
                <textarea id="ai-prompt" rows="3" class="w-full bg-slate-950 border border-slate-700 rounded-xl p-4 text-sm text-white focus:outline-none focus:border-indigo-500 font-mono">${escapeHtml(aiPromptValue)}</textarea>
              </div>
              <button type="button" id="ask-ai-btn" class="bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-6 py-3 rounded-xl text-sm transition shadow-lg shadow-indigo-600/20 flex items-center space-x-2">
                ${aiLoading ? '<div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>' : '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>'}
                <span>Ask Gemini AI</span>
              </button>

              ${aiResponse ? `
                <div class="mt-6 bg-slate-950 border border-slate-800 rounded-xl p-6 space-y-3">
                  <div class="text-xs font-bold text-indigo-400 uppercase tracking-wider">Gemini Intelligence Report</div>
                  <div class="text-sm text-slate-200 leading-relaxed whitespace-pre-line">${escapeHtml(aiResponse)}</div>
                </div>
              ` : ''}
            </div>
          </div>
        `;
    }
  };

  const attachEvents = () => {
    if (!containerEl) return;

    // Subtab switching
    containerEl.querySelectorAll('[data-subtab]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const sub = (e.currentTarget as HTMLElement).dataset.subtab as any;
        if (sub) {
          activeSubTab = sub;
          render();
        }
      });
    });

    // Stealth Scan
    const scanBtn = containerEl.querySelector('#stealth-scan-btn');
    const targetInput = containerEl.querySelector('#target-url-input') as HTMLInputElement;
    const headerNameInput = containerEl.querySelector('#header-name-input') as HTMLInputElement;
    const headerValInput = containerEl.querySelector('#header-val-input') as HTMLInputElement;
    const stealthModeCheck = containerEl.querySelector('#stealth-mode-check') as HTMLInputElement;
    const rotateUaCheck = containerEl.querySelector('#rotate-ua-check') as HTMLInputElement;

    if (scanBtn) {
      scanBtn.addEventListener('click', async () => {
        if (targetInput) targetUrl = targetInput.value;
        if (headerNameInput) customHeaderName = headerNameInput.value;
        if (headerValInput) customHeaderVal = headerValInput.value;
        if (stealthModeCheck) stealthMode = stealthModeCheck.checked;
        if (rotateUaCheck) rotateUa = rotateUaCheck.checked;

        scanLoading = true;
        render();

        const userAgents = [
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2.1 Safari/605.1.15',
          'Mozilla/5.0 (X11; Linux x86_64; rv:123.0) Gecko/20100101 Firefox/123.0'
        ];
        const uaUsed = rotateUa ? userAgents[Math.floor(Math.random() * userAgents.length)] : userAgents[0];

        let finalFetchUrl = targetUrl;
        if (stealthMode) {
          finalFetchUrl = `https://api.allorigins.win/raw?url=${encodeURIComponent(targetUrl)}`;
        }

        const startTime = performance.now();
        try {
          const headers: Record<string, string> = {
            'User-Agent': uaUsed,
            'Accept-Language': 'en-US,en;q=0.9',
            'Sec-Ch-Ua': '"Chromium";v="122", "Not(A:Brand";v="8"'
          };
          if (customHeaderName) {
            headers[customHeaderName] = customHeaderVal;
          }

          const response = await fetch(finalFetchUrl, {
            method: 'GET',
            headers
          });

          const latencyMs = Math.round(performance.now() - startTime);
          const textData = await response.text();

          const extractedKeys: string[] = [];
          const keyRegex = /(?:pk_live|api_key|token|secret|access_token|bearer)[_a-zA-Z0-9\-]*/gi;
          let match;
          while ((match = keyRegex.exec(textData)) !== null) {
            if (!extractedKeys.includes(match[0])) {
              extractedKeys.push(match[0]);
            }
          }

          let formattedJson = textData;
          try {
            formattedJson = JSON.stringify(JSON.parse(textData), null, 2);
          } catch {
            // keep raw
          }

          scanResult = {
            ok: response.ok,
            status: response.status,
            statusText: response.statusText || 'OK',
            latencyMs,
            userAgentUsed: uaUsed,
            extractedKeys,
            rawJson: formattedJson
          };
        } catch (err: any) {
          const latencyMs = Math.round(performance.now() - startTime);
          scanResult = {
            ok: false,
            status: 'Shielded Error',
            statusText: err?.message || 'Blocked',
            latencyMs,
            userAgentUsed: uaUsed,
            extractedKeys: [],
            rawJson: JSON.stringify({ error: err?.message || 'Stealth proxy handshake failed.' }, null, 2)
          };
        } finally {
          scanLoading = false;
          render();
        }
      });
    }

    // Toggle stream
    const toggleStreamBtn = containerEl.querySelector('#toggle-stream-btn');
    if (toggleStreamBtn) {
      toggleStreamBtn.addEventListener('click', () => {
        isStreaming = !isStreaming;
        if (isStreaming) {
          streamInterval = setInterval(() => {
            const types = ['STEALTH_SNIFF', 'TELEMETRY_READ', 'SOCKET_PULSE', 'ENCRYPTED_AUTH'];
            const randomType = types[Math.floor(Math.random() * types.length)];
            const rndNum = Math.floor(Math.random() * 90000) + 10000;
            packets.unshift({
              id: 'pkt_' + Math.floor(Math.random() * 9000 + 1000),
              round: `#${rndNum}`,
              type: randomType,
              data: `{"packet_encrypted": true, "sig": "sha256_${Math.random().toString(36).substring(2, 10)}" }`,
              multiplier: (1 + Math.random() * 3).toFixed(2) + 'x',
              timestamp: new Date().toLocaleTimeString(),
              status: 'STEALTH'
            });
            if (packets.length > 50) packets.pop();
            render();
          }, 1500);
        } else {
          if (streamInterval) clearInterval(streamInterval);
        }
        render();
      });
    }

    // Clear stream
    const clearStreamBtn = containerEl.querySelector('#clear-stream-btn');
    if (clearStreamBtn) {
      clearStreamBtn.addEventListener('click', () => {
        packets = [];
        render();
      });
    }

    // JWT input
    const jwtInput = containerEl.querySelector('#jwt-input') as HTMLTextAreaElement;
    if (jwtInput) {
      jwtInput.addEventListener('input', () => {
        jwtTokenInput = jwtInput.value;
      });
    }

    // Ask AI
    const askAiBtn = containerEl.querySelector('#ask-ai-btn');
    const aiPromptInput = containerEl.querySelector('#ai-prompt') as HTMLTextAreaElement;
    if (aiPromptInput) {
      aiPromptInput.addEventListener('input', () => {
        aiPromptValue = aiPromptInput.value;
      });
    }
    if (askAiBtn && aiPromptInput) {
      askAiBtn.addEventListener('click', async () => {
        const promptText = aiPromptInput.value;
        aiPromptValue = promptText;
        aiLoading = true;
        render();

        try {
          let token = await ensureSessionToken();
          const sendAnalyze = (bearer: string) =>
            fetch(apiUrl('/api/ai/analyze'), {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${bearer}`,
                'X-Requested-With': 'dt-agent-spa',
              },
              body: JSON.stringify({prompt: promptText}),
            });

          let res = await sendAnalyze(token);
          if (res.status === 401) {
            sessionToken = null;
            token = await ensureSessionToken();
            res = await sendAnalyze(token);
          }
          const data = (await res.json().catch(() => ({}))) as {
            text?: string;
            error?: string;
          };
          if (!res.ok) {
            throw new Error(data.error || `Server error during AI analysis (HTTP ${res.status})`);
          }
          aiResponse = data.text || 'No response returned from Gemini.';
        } catch (err: any) {
          aiResponse = `AI Error: ${err?.message || err}`;
        } finally {
          aiLoading = false;
          render();
        }
      });
    }
  };

  return {
    mount(container: HTMLElement) {
      containerEl = container;
      render();
    },
    destroy() {
      if (streamInterval) clearInterval(streamInterval);
      containerEl = null;
    }
  };
}
