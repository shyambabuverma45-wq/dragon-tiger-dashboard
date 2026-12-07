import type {
  AgentBootstrapPayload,
  AgentSSEEvent,
  AgentTask,
  ChatMessageRecord,
  CloudAIProviderId,
  ProjectMemoryState,
  ProviderHealthSnapshot,
  ProviderStatus,
  TaskStep,
  ThinkingDepth,
} from '../agent/types.ts';
import {escapeHtml} from './formatters.ts';
import type {PwaController} from './pwaSupport.ts';

export type AgentConnectionState =
  | 'connected'
  | 'api_key_missing'
  | 'auth_failed'
  | 'offline';

export interface AICommandCenterController {
  onActivated: () => void;
  preloadStatus: () => void;
  setPwaController: (pwa: PwaController) => void;
  dispose: () => void;
}

export interface AICommandCenterOptions {
  onStatusChange?: (state: AgentConnectionState, label: string) => void;
}

type AgentSubTab = 'chat' | 'workspace' | 'context' | 'browser' | 'config';

const ACTIVE_TASK_SESSION_KEY = 'dt_agent_last_task_id';

function normalizeApiBase(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return '';
  }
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

class AgentHttpError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'AgentHttpError';
    this.status = status;
    this.code = code;
  }
}

export function createAICommandCenter(
  container: HTMLElement,
  options?: AICommandCenterOptions
): AICommandCenterController {
  container.innerHTML = `
    <div class="agent-shell">
      <div class="panel-head">
        <div>
          <h2>Mobile Cloud AI Autonomous Platform</h2>
          <p class="panel-sub" data-ag="bridgeBadge">Encrypted Bridge: AES-256-GCM + HMAC-SHA256 | VP-Only Policy</p>
        </div>
        <div class="control-cluster">
          <span class="badge badge-conn-idle" data-ag="providerBadge">Connecting…</span>
          <span class="badge badge-circuit-closed" data-ag="circuitBadge">Circuit: CLOSED</span>
          <span class="badge" data-ag="tokenBadge">0 tokens</span>
          <button type="button" class="btn btn-outline" data-ag="downloadZipBtn">Download ZIP</button>
        </div>
      </div>

      <div class="agent-subtabs" role="tablist" aria-label="AI Agent views">
        <button type="button" class="tab-btn is-active" data-ag-tab="chat" aria-selected="true">Chat &amp; Tasks</button>
        <button type="button" class="tab-btn" data-ag-tab="workspace" aria-selected="false">Workspace IDE</button>
        <button type="button" class="tab-btn" data-ag-tab="context" aria-selected="false">Context &amp; Logs</button>
        <button type="button" class="tab-btn" data-ag-tab="browser" aria-selected="false">Browser Agent</button>
        <button type="button" class="tab-btn" data-ag-tab="config" aria-selected="false">AI &amp; PWA</button>
      </div>

      <div class="state-box hidden" data-ag="statusBanner" role="status"></div>

      <!-- SUBTAB 1: CHAT, VOICE INPUT & BACKGROUND TASKS -->
      <section class="agent-pane" data-ag-pane="chat">
        <div class="agent-config-notice" data-ag="configNotice" role="status">
          <div class="agent-config-notice-body">
            <strong data-ag="configNoticeTitle">Checking Cloud AI Backend…</strong>
            <p class="panel-sub" data-ag="configNoticeText">Connecting to encrypted local agent session…</p>
          </div>
          <button type="button" class="btn btn-ghost agent-chip" data-ag="openConfigTabBtn">AI &amp; PWA Status</button>
        </div>

        <div class="agent-resilience-bar" data-ag="resilienceBar">
          <span>Model: --</span>
          <span>Circuit: CLOSED</span>
          <span>Retries: 0</span>
          <span>Fallbacks: 0</span>
        </div>

        <div class="agent-conv-bar">
          <select class="select-input agent-conv-select" aria-label="Conversation history" data-ag="convSelect"></select>
          <button type="button" class="btn btn-outline" data-ag="newConvBtn">+ New Chat</button>
        </div>

        <div class="agent-quick-chips" aria-label="Quick prompts">
          <button type="button" class="btn btn-ghost agent-chip" data-ag-prompt="Side Bet Module जोड़ो और existing SideBetPanel, LiveBridgePanel aur tests ko verify karo.">Side Bet Module जोड़ो</button>
          <button type="button" class="btn btn-ghost agent-chip" data-ag-prompt="Project architecture aur current test status check karo.">Inspect &amp; Test</button>
          <button type="button" class="btn btn-ghost agent-chip" data-ag-prompt="LiveBridgePanel aur SideBetPanel ki current files inspect karke koi bug ho to diagnose karo.">Diagnose Live &amp; Side Bets</button>
          <button type="button" class="btn btn-ghost agent-chip" data-ag-prompt="Verify TypeScript lint, Vite build aur unit tests pass ho rahe hain ya nahi.">Run Lint + Build</button>
        </div>

        <div class="agent-chat-log" data-ag="chatLog" aria-live="polite"></div>

        <div class="agent-approval-card hidden" data-ag="approvalCard">
          <div class="panel-head">
            <strong data-ag="approvalTitle">Human Approval Required</strong>
            <span class="badge badge-window">Awaiting Approval</span>
          </div>
          <p class="panel-sub" data-ag="approvalReason"></p>
          <pre class="agent-code-preview" data-ag="approvalArgs"></pre>
          <div class="control-cluster">
            <button type="button" class="btn btn-tie" data-ag="approveBtn">Approve &amp; Execute</button>
            <button type="button" class="btn btn-kill" data-ag="rejectBtn">Reject</button>
          </div>
        </div>

        <form class="agent-prompt-form" data-ag="promptForm">
          <textarea class="import-textarea agent-prompt-input" rows="3" data-ag="promptInput" placeholder="Mobile se Hindi, Hinglish ya English me likhein ya mic dabakar bolein..."></textarea>
          <div class="control-cluster agent-prompt-actions">
            <button type="submit" class="btn btn-accent" data-ag="sendBtn">Send to Cloud AI</button>
            <button type="button" class="btn btn-outline" data-ag="runBgBtn" title="Run in background even if mobile screen locks">Run Background</button>
            <button type="button" class="btn btn-outline" data-ag="voiceBtn">Voice Input</button>
            <select class="select-input agent-voice-lang" aria-label="Voice input language" data-ag="voiceLangSelect">
              <option value="hi-IN">Hindi (hi-IN)</option>
              <option value="en-IN">Hinglish / IN (en-IN)</option>
              <option value="en-US">English (en-US)</option>
            </select>
            <button type="button" class="btn btn-kill hidden" data-ag="cancelTaskBtn">Cancel Task</button>
            <button type="button" class="btn btn-outline hidden" data-ag="resumeTaskBtn">Resume Task</button>
          </div>
        </form>

        <div class="learn-item">
          <div class="panel-head">
            <h3>Autonomous Task Progress</h3>
            <div class="control-cluster">
              <span class="panel-sub" data-ag="taskSummaryText">No tasks run yet</span>
              <button type="button" class="btn btn-outline agent-chip" data-ag="clearTasksBtn">Clear History</button>
            </div>
          </div>
          <div class="agent-list" data-ag="taskList"></div>
        </div>
      </section>

      <!-- SUBTAB 2: CLOUD WORKSPACE IDE (FILES, EDITOR, MOBILE UPLOAD, TERMINAL) -->
      <section class="agent-pane hidden" data-ag-pane="workspace">
        <div class="learn-item">
          <div class="panel-head">
            <h3>Cloud File Manager</h3>
            <div class="control-cluster">
              <select class="select-input" aria-label="Workspace directory filter" data-ag="wsDirSelect">
                <option value="src">src/</option>
                <option value="public">public/</option>
                <option value="">All Workspace Files</option>
              </select>
              <button type="button" class="btn btn-outline" data-ag="wsRefreshBtn">Refresh</button>
            </div>
          </div>
          <div class="agent-file-chips agent-scroll-list" data-ag="wsFileList"></div>
        </div>

        <div class="learn-item">
          <div class="panel-head">
            <h3>Mobile Code Editor</h3>
            <span class="panel-sub" data-ag="wsActiveFileLabel">Select a file above to inspect or edit</span>
          </div>
          <textarea class="import-textarea agent-code-editor" rows="10" spellcheck="false" data-ag="wsEditorArea" placeholder="Selected file content loads here..."></textarea>
          <div class="control-cluster">
            <button type="button" class="btn btn-accent" data-ag="wsSaveFileBtn">Save File (Auto-Backup)</button>
          </div>
        </div>

        <div class="learn-item">
          <h3>Mobile File Upload to Cloud Workspace</h3>
          <p class="panel-sub">Select a text/code/config file from Android storage to upload directly into the cloud project.</p>
          <div class="agent-form-grid">
            <input type="file" class="text-input agent-file-input" data-ag="wsUploadInput" aria-label="Choose file from device" />
            <label class="agent-field">
              <span>Target Cloud Folder</span>
              <select class="select-input" data-ag="wsUploadDirSelect">
                <option value="public/uploads">public/uploads/</option>
                <option value="public">public/</option>
                <option value="src/addons">src/addons/</option>
              </select>
            </label>
            <div class="control-cluster">
              <button type="button" class="btn btn-outline" data-ag="wsUploadBtn">Upload to Cloud</button>
            </div>
          </div>
        </div>

        <div class="learn-item">
          <div class="panel-head">
            <h3>Cloud Terminal Runner</h3>
            <span class="panel-sub">Safe allowlisted commands: node, npm, npx, git</span>
          </div>
          <div class="agent-terminal-bar">
            <select class="select-input" aria-label="Terminal binary" data-ag="wsTermCmdSelect">
              <option value="npm">npm</option>
              <option value="node">node</option>
              <option value="npx">npx</option>
              <option value="git">git</option>
            </select>
            <input type="text" class="text-input agent-term-args" data-ag="wsTermArgsInput" placeholder="test (or run lint, status, --version)" aria-label="Terminal arguments" />
            <button type="button" class="btn btn-accent" data-ag="wsTermRunBtn">Run</button>
          </div>
          <div class="agent-quick-chips">
            <button type="button" class="btn btn-ghost agent-chip" data-ag-term="npm|test">npm test</button>
            <button type="button" class="btn btn-ghost agent-chip" data-ag-term="npm|run lint">npm run lint</button>
            <button type="button" class="btn btn-ghost agent-chip" data-ag-term="git|status --short">git status</button>
          </div>
          <pre class="agent-code-preview hidden" data-ag="wsTermOutput"></pre>
        </div>
      </section>

      <!-- SUBTAB 3: PROJECT CONTEXT, FILE HISTORY/ROLLBACK, LOGS, ERRORS -->
      <section class="agent-pane hidden" data-ag-pane="context">
        <div class="learn-item">
          <h3>Project Memory &amp; Architecture</h3>
          <div class="agent-memory-box" data-ag="memoryBox"></div>
        </div>

        <div class="learn-item">
          <div class="panel-head">
            <h3>File Change History &amp; Rollback</h3>
            <span class="panel-sub">Every edit stores an automatic pre-edit backup</span>
          </div>
          <div class="agent-list" data-ag="fileChangeList"></div>
        </div>

        <div class="learn-item">
          <h3>AI Activity &amp; Audit Log</h3>
          <div class="agent-list agent-scroll-list" data-ag="activityList"></div>
        </div>

        <div class="learn-item">
          <h3>Error Reports</h3>
          <div class="agent-list agent-scroll-list" data-ag="errorList"></div>
        </div>
      </section>

      <!-- SUBTAB 4: BROWSER & WEBSITE INSPECTOR -->
      <section class="agent-pane hidden" data-ag-pane="browser">
        <div class="sb-diag-note">
          Cloud Browser Agent (VP-Only): Inspections run server-side so mobile browser doesn't need to stay open. Cookies, passwords, and session tokens are stripped automatically and never sent to Cloud AI. Loopback/private IPs are blocked.
        </div>

        <div class="learn-item">
          <h3>Inspect Authorized URL / Analyze DOM Selectors</h3>
          <div class="agent-form-grid">
            <input type="url" class="text-input" data-ag="inspectUrlInput" placeholder="https://example.com/table" aria-label="Authorized website URL" />
            <input type="text" class="text-input" data-ag="siteNameInput" placeholder="Profile name (optional)" aria-label="Website profile name" />
            <textarea class="import-textarea" rows="3" data-ag="domHtmlInput" placeholder="Optional: paste sanitized HTML snippet to scan for Dragon/Tiger/Tie &amp; Side Bet selectors"></textarea>
            <div class="control-cluster">
              <button type="button" class="btn btn-accent" data-ag="inspectBtn">Inspect &amp; Find Selectors</button>
              <button type="button" class="btn btn-outline" data-ag="inspectSaveBtn">Inspect &amp; Save Profile</button>
            </div>
          </div>
          <pre class="agent-code-preview hidden" data-ag="inspectOutput"></pre>
        </div>

        <div class="learn-item">
          <h3>Saved Website Profiles (Read-Only)</h3>
          <div class="agent-list" data-ag="profileList"></div>
        </div>
      </section>

      <!-- SUBTAB 5: AI PROVIDER CONFIG, USAGE, TESTS & PWA STATUS -->
      <section class="agent-pane hidden" data-ag-pane="config">
        <div class="learn-item">
          <div class="panel-head">
            <h3>Android PWA &amp; Connectivity Status</h3>
            <button type="button" class="btn btn-accent hidden" data-ag="pwaCardInstallBtn">Install to Home Screen</button>
          </div>
          <div class="agent-usage-grid" data-ag="pwaStatusGrid"></div>
        </div>

        <div class="learn-item">
          <h3>Cloud AI Provider Adapter (Server-Side Env Only)</h3>
          <p class="panel-sub">API keys live exclusively in server environment variables (ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY) and are never requested or stored in the browser.</p>
          <div class="agent-provider-cards" data-ag="providerCards"></div>

          <div class="agent-form-grid">
            <label class="agent-field">
              <span>Active Provider Adapter</span>
              <select class="select-input" data-ag="providerSelect">
                <option value="gemini">Gemini Cloud AI (@google/genai)</option>
                <option value="openai-compatible">OpenAI-Compatible API</option>
                <option value="claude">Claude (Anthropic API)</option>
              </select>
            </label>
            <label class="agent-field">
              <span>Model</span>
              <select class="select-input" data-ag="modelSelect">
                <option value="gemini-4-hydrogen">gemini-4-hydrogen (Default)</option>
                <option value="gemini-3.1-flash-lite">gemini-3.1-flash-lite</option>
                <option value="gpt-4o-mini">gpt-4o-mini (OpenAI-Compatible)</option>
                <option value="gpt-4o">gpt-4o (OpenAI-Compatible)</option>
              </select>
            </label>
            <label class="agent-field">
              <span>Custom OpenAI Model (optional)</span>
              <input type="text" class="text-input" data-ag="customModelInput" placeholder="gpt-4o-mini" />
            </label>
            <label class="agent-field">
              <span>Thinking Depth</span>
              <select class="select-input" data-ag="thinkingSelect">
                <option value="low">Low (Fast)</option>
                <option value="medium">Medium (Balanced)</option>
                <option value="high">High (Deep Planning)</option>
              </select>
            </label>
            <label class="agent-field">
              <span>Max Steps Per Task</span>
              <input type="number" class="text-input" data-ag="maxStepsInput" min="1" max="16" value="8" />
            </label>
          </div>
          <div class="control-cluster">
            <button type="button" class="btn btn-accent" data-ag="saveConfigBtn">Save AI Settings</button>
          </div>
        </div>

        <div class="learn-item">
          <div class="panel-head">
            <h3>Verification &amp; Test Results</h3>
            <button type="button" class="btn btn-tie" data-ag="runChecksBtn">Run Tests + Lint + Build</button>
          </div>
          <div class="agent-usage-grid" data-ag="testSummaryGrid"></div>
          <pre class="agent-code-preview" data-ag="testOutputPre"></pre>
        </div>

        <div class="learn-item">
          <h3>API Usage &amp; Token Tracking</h3>
          <div class="agent-usage-grid" data-ag="usageGrid"></div>
        </div>

        <div class="learn-item">
          <h3>Registered Autonomous Tools (13 Categories)</h3>
          <div class="agent-list agent-scroll-list" data-ag="toolsList"></div>
        </div>
      </section>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-ag="${k}"]`) as T;

  const bridgeBadge = q('bridgeBadge');
  const providerBadge = q('providerBadge');
  const circuitBadge = q('circuitBadge');
  const tokenBadge = q('tokenBadge');
  const downloadZipBtn = q<HTMLButtonElement>('downloadZipBtn');
  const statusBanner = q('statusBanner');

  const configNotice = q('configNotice');
  const configNoticeTitle = q('configNoticeTitle');
  const configNoticeText = q('configNoticeText');
  const openConfigTabBtn = q<HTMLButtonElement>('openConfigTabBtn');
  const resilienceBar = q('resilienceBar');

  const convSelect = q<HTMLSelectElement>('convSelect');
  const newConvBtn = q<HTMLButtonElement>('newConvBtn');
  const chatLog = q('chatLog');
  const approvalCard = q('approvalCard');
  const approvalTitle = q('approvalTitle');
  const approvalReason = q('approvalReason');
  const approvalArgs = q('approvalArgs');
  const approveBtn = q<HTMLButtonElement>('approveBtn');
  const rejectBtn = q<HTMLButtonElement>('rejectBtn');

  const promptForm = q<HTMLFormElement>('promptForm');
  const promptInput = q<HTMLTextAreaElement>('promptInput');
  const sendBtn = q<HTMLButtonElement>('sendBtn');
  const runBgBtn = q<HTMLButtonElement>('runBgBtn');
  const voiceBtn = q<HTMLButtonElement>('voiceBtn');
  const voiceLangSelect = q<HTMLSelectElement>('voiceLangSelect');
  const cancelTaskBtn = q<HTMLButtonElement>('cancelTaskBtn');
  const resumeTaskBtn = q<HTMLButtonElement>('resumeTaskBtn');
  const taskSummaryText = q('taskSummaryText');
  const taskList = q('taskList');

  // Workspace IDE refs
  const wsDirSelect = q<HTMLSelectElement>('wsDirSelect');
  const wsRefreshBtn = q<HTMLButtonElement>('wsRefreshBtn');
  const wsFileList = q('wsFileList');
  const wsActiveFileLabel = q('wsActiveFileLabel');
  const wsEditorArea = q<HTMLTextAreaElement>('wsEditorArea');
  const wsSaveFileBtn = q<HTMLButtonElement>('wsSaveFileBtn');
  const wsUploadInput = q<HTMLInputElement>('wsUploadInput');
  const wsUploadDirSelect = q<HTMLSelectElement>('wsUploadDirSelect');
  const wsUploadBtn = q<HTMLButtonElement>('wsUploadBtn');
  const wsTermCmdSelect = q<HTMLSelectElement>('wsTermCmdSelect');
  const wsTermArgsInput = q<HTMLInputElement>('wsTermArgsInput');
  const wsTermRunBtn = q<HTMLButtonElement>('wsTermRunBtn');
  const wsTermOutput = q('wsTermOutput');

  const memoryBox = q('memoryBox');
  const fileChangeList = q('fileChangeList');
  const activityList = q('activityList');
  const errorList = q('errorList');

  const inspectUrlInput = q<HTMLInputElement>('inspectUrlInput');
  const siteNameInput = q<HTMLInputElement>('siteNameInput');
  const domHtmlInput = q<HTMLTextAreaElement>('domHtmlInput');
  const inspectBtn = q<HTMLButtonElement>('inspectBtn');
  const inspectSaveBtn = q<HTMLButtonElement>('inspectSaveBtn');
  const inspectOutput = q('inspectOutput');
  const profileList = q('profileList');

  const pwaCardInstallBtn = q<HTMLButtonElement>('pwaCardInstallBtn');
  const pwaStatusGrid = q('pwaStatusGrid');
  const providerCards = q('providerCards');
  const providerSelect = q<HTMLSelectElement>('providerSelect');
  const modelSelect = q<HTMLSelectElement>('modelSelect');
  const customModelInput = q<HTMLInputElement>('customModelInput');
  const thinkingSelect = q<HTMLSelectElement>('thinkingSelect');
  const maxStepsInput = q<HTMLInputElement>('maxStepsInput');
  const saveConfigBtn = q<HTMLButtonElement>('saveConfigBtn');
  const runChecksBtn = q<HTMLButtonElement>('runChecksBtn');
  const testSummaryGrid = q('testSummaryGrid');
  const testOutputPre = q('testOutputPre');
  const usageGrid = q('usageGrid');
  const toolsList = q('toolsList');

  // Keep Bearer session token strictly in memory (never localStorage)
  let sessionToken: string | null = null;
  let bootstrapData: AgentBootstrapPayload | null = null;
  let activeSubTab: AgentSubTab = 'chat';
  let isStreaming = false;
  let activeStreamAbort: AbortController | null = null;
  let currentRunningTaskId: string | null = null;
  let streamingDraftText = '';
  let streamingStatusNote = '';
  let streamingTools: Array<{name: string; status: string; summary: string}> = [];
  let bgPollTimer: number | null = null;
  let activeEditorPath = '';
  let workspaceFilesLoaded = false;
  let pwaController: PwaController | null = null;

  // Voice Recognition state
  const SpeechRecCtor =
    (window as unknown as {SpeechRecognition?: typeof SpeechRecognition}).SpeechRecognition ||
    (window as unknown as {webkitSpeechRecognition?: typeof SpeechRecognition}).webkitSpeechRecognition;
  let recognition: SpeechRecognition | null = null;
  let isListening = false;
  if (!SpeechRecCtor) {
    voiceBtn.disabled = true;
    voiceBtn.textContent = 'Voice N/A';
  }

  const subTabBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-ag-tab]')
  );
  const subPanes = Array.from(
    container.querySelectorAll<HTMLElement>('[data-ag-pane]')
  );

  const selectSubTab = (tab: AgentSubTab) => {
    activeSubTab = tab;
    for (const btn of subTabBtns) {
      const match = btn.dataset.agTab === tab;
      btn.classList.toggle('is-active', match);
      btn.setAttribute('aria-selected', String(match));
    }
    for (const pane of subPanes) {
      pane.classList.toggle('hidden', pane.dataset.agPane !== tab);
    }
    if (tab === 'workspace' && !workspaceFilesLoaded) {
      void loadWorkspaceFiles();
    }
    if (tab === 'config') {
      renderPwaStatus();
    }
  };

  for (const btn of subTabBtns) {
    btn.addEventListener('click', () => {
      const tab = (btn.dataset.agTab as AgentSubTab) || 'chat';
      selectSubTab(tab);
    });
  }

  const showBanner = (text: string, isError = false) => {
    statusBanner.className = `state-box ${isError ? 'state-error' : ''}`;
    statusBanner.textContent = text;
  };

  const hideBanner = () => {
    statusBanner.className = 'state-box hidden';
  };

  async function checkBackendHealth(): Promise<{reachable: boolean}> {
    try {
      const res = await fetch(apiUrl('/api/agent/health'), {
        headers: {'X-Requested-With': 'dt-agent-spa'},
      });
      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        return {reachable: false};
      }
      const data = (await res.json()) as {ok?: boolean};
      return {reachable: data.ok === true};
    } catch {
      return {reachable: false};
    }
  }

  async function ensureToken(): Promise<string> {
    if (sessionToken) return sessionToken;
    const res = await fetch(apiUrl('/api/agent/session'), {
      method: 'POST',
      // Token requires the Setup Center login cookie (also when the API base is another allowed origin).
      credentials: 'include',
      headers: {
        'X-Requested-With': 'dt-agent-spa',
      },
    });
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new AgentHttpError(
        `Agent backend offline (HTTP ${res.status} returned non-JSON). Run "node server.ts" or configure VITE_AGENT_API_BASE.`,
        res.status || 503,
        'NON_JSON_RESPONSE'
      );
    }
    const payload = (await res.json().catch(() => ({}))) as {
      token?: string;
      error?: string;
      code?: string;
    };
    if (!res.ok || !payload.token) {
      throw new AgentHttpError(
        payload.error || `Session authentication failed (HTTP ${res.status}).`,
        res.status,
        payload.code
      );
    }
    sessionToken = payload.token;
    return sessionToken;
  }

  async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
    const targetUrl = apiUrl(url);
    const token = await ensureToken();
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('X-Requested-With', 'dt-agent-spa');
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    // The agent token is bound to the Setup Center login cookie, so send it on every call.
    let res = await fetch(targetUrl, {...init, headers, credentials: 'include'});
    if (res.status === 401) {
      sessionToken = null;
      const freshToken = await ensureToken();
      headers.set('Authorization', `Bearer ${freshToken}`);
      res = await fetch(targetUrl, {...init, headers, credentials: 'include'});
    }
    return res;
  }

  function stopBackgroundPolling(): void {
    if (bgPollTimer !== null) {
      window.clearInterval(bgPollTimer);
      bgPollTimer = null;
    }
  }

  function startBackgroundPolling(taskId: string): void {
    stopBackgroundPolling();
    currentRunningTaskId = taskId;
    try {
      window.sessionStorage.setItem(ACTIVE_TASK_SESSION_KEY, taskId);
    } catch {
      // Ignore storage failures
    }
    showBanner(`Background task ${taskId} active on cloud server. Auto-syncing…`, false);

    bgPollTimer = window.setInterval(() => {
      void pollBackgroundTask(taskId);
    }, 1500);
    void pollBackgroundTask(taskId);
  }

  async function pollBackgroundTask(taskId: string): Promise<void> {
    try {
      const res = await apiFetch(`/api/agent/tasks/${encodeURIComponent(taskId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as {task: AgentTask; memory: ProjectMemoryState};
      if (bootstrapData) {
        bootstrapData.memory = data.memory;
        renderAll();
      }
      if (data.task.status === 'running' || data.task.status === 'queued') {
        const phase = data.task.checkpointPhase || 'running';
        const retries = data.task.retryCount ?? 0;
        const modelTag = data.task.activeModel ? ` · ${data.task.activeModel}` : '';
        showBanner(
          `Background task ${taskId}: ${phase}${modelTag}${retries > 0 ? ` · ${retries} retries` : ''}`,
          false
        );
      } else {
        stopBackgroundPolling();
        currentRunningTaskId = null;
        try {
          window.sessionStorage.removeItem(ACTIVE_TASK_SESSION_KEY);
        } catch {
          // Ignore
        }
        if (data.task.status === 'failed' && data.task.error) {
          const completedCount = data.task.steps.filter((s) => s.status === 'completed').length;
          showBanner(
            `Task ${taskId} failed (${data.task.error})${
              completedCount > 0 ? ` — ${completedCount} completed step(s) saved for Retry Summary Only.` : ''
            }`,
            true
          );
        } else {
          hideBanner();
        }
      }
    } catch {
      // Keep polling silently until network returns
    }
  }

  async function loadBootstrap(): Promise<void> {
    try {
      const res = await apiFetch('/api/agent/bootstrap');
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw new AgentHttpError(
          `Backend Offline (HTTP ${res.status} returned non-JSON). Start Node server or check VITE_AGENT_API_BASE.`,
          res.status || 503,
          'NON_JSON_RESPONSE'
        );
      }
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        throw new AgentHttpError(
          errData.error || `Bootstrap failed (HTTP ${res.status}).`,
          res.status,
          errData.code
        );
      }
      bootstrapData = (await res.json()) as AgentBootstrapPayload;
      hideBanner();
      renderAll();

      // Reconnect automatically if a background task is still running on server
      const runningTask = bootstrapData.memory.tasks.find((t) => t.status === 'running');
      let savedTaskId = '';
      try {
        savedTaskId = window.sessionStorage.getItem(ACTIVE_TASK_SESSION_KEY) || '';
      } catch {
        savedTaskId = '';
      }
      const reconnectId = runningTask?.id || savedTaskId;
      if (reconnectId && !isStreaming && bgPollTimer === null) {
        const match = bootstrapData.memory.tasks.find((t) => t.id === reconnectId);
        if (match && match.status === 'running') {
          startBackgroundPolling(reconnectId);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const httpStatus = err instanceof AgentHttpError ? err.status : 0;
      const health = await checkBackendHealth();

      if (!health.reachable) {
        const offlineMsg =
          httpStatus === 0 || err instanceof TypeError
            ? 'Node.js agent backend (/api/agent/*) unreachable. Start with "node server.ts" or configure VITE_AGENT_API_BASE.'
            : msg;
        providerBadge.textContent = 'Backend Offline';
        providerBadge.className = 'badge badge-conn-stale';
        configNotice.className = 'agent-config-notice is-offline';
        configNoticeTitle.textContent = 'Backend Offline';
        configNoticeText.textContent = offlineMsg;
        options?.onStatusChange?.('offline', 'Backend Offline');
        showBanner(offlineMsg, true);
        return;
      }

      if (httpStatus === 401 || httpStatus === 403) {
        const authTitle = `Authentication Failed (HTTP ${httpStatus})`;
        providerBadge.textContent = 'Authentication Failed';
        providerBadge.className = 'badge badge-conn-stale';
        configNotice.className = 'agent-config-notice is-offline';
        configNoticeTitle.textContent = authTitle;
        configNoticeText.textContent = msg;
        options?.onStatusChange?.('auth_failed', authTitle);
        showBanner(msg, true);
        return;
      }

      const errTitle = httpStatus ? `Backend Error (HTTP ${httpStatus})` : 'Backend Error';
      providerBadge.textContent = 'Backend Offline';
      providerBadge.className = 'badge badge-conn-stale';
      configNotice.className = 'agent-config-notice is-offline';
      configNoticeTitle.textContent = errTitle;
      configNoticeText.textContent = msg;
      options?.onStatusChange?.('offline', msg);
      showBanner(msg, true);
    }
  }

  function renderPwaStatus(): void {
    const status = pwaController?.getStatus() ?? {
      isInstalled: false,
      isInstallable: false,
      isIOS: false,
      isOnline: navigator.onLine,
      swRegistered: false,
    };
    pwaCardInstallBtn.classList.toggle(
      'hidden',
      status.isInstalled || (!status.isInstallable && !status.isIOS)
    );
    pwaCardInstallBtn.textContent = status.isIOS ? 'Install on iOS' : 'Install to Home Screen';

    pwaStatusGrid.innerHTML = `
      <div class="kpi-card"><span>Install Mode</span><strong>${
        status.isInstalled ? 'Standalone App' : status.isInstallable ? 'Ready to Install' : 'Browser Tab'
      }</strong></div>
      <div class="kpi-card"><span>Network</span><strong>${status.isOnline ? 'Online' : 'Offline Cached'}</strong></div>
      <div class="kpi-card"><span>Service Worker</span><strong>${status.swRegistered ? 'Active' : 'Checking'}</strong></div>
      <div class="kpi-card"><span>Viewport</span><strong>${window.innerWidth}×${window.innerHeight}</strong></div>
    `;
  }

  function applyCircuitBadge(health?: ProviderHealthSnapshot): void {
    const state = health?.circuitState ?? 'closed';
    if (state === 'open') {
      const secs = Math.max(1, Math.ceil((health?.cooldownRemainingMs ?? 0) / 1000));
      circuitBadge.textContent = `Circuit: OPEN (${secs}s)`;
      circuitBadge.className = 'badge badge-circuit-open';
    } else if (state === 'half_open') {
      circuitBadge.textContent = 'Circuit: HALF-OPEN';
      circuitBadge.className = 'badge badge-circuit-half';
    } else {
      circuitBadge.textContent = 'Circuit: CLOSED';
      circuitBadge.className = 'badge badge-circuit-closed';
    }
  }

  function renderAll(): void {
    if (!bootstrapData) return;
    const {memory, providers, tools, bridgeChannel, providerHealth} = bootstrapData;

    bridgeBadge.textContent = `${bridgeChannel.algorithm} | ${bridgeChannel.mode} | VP-Only`;

    const activeProvider = providers.find((p) => p.id === memory.aiConfig.provider);
    const activeHealth =
      providerHealth?.find((h) => h.provider === memory.aiConfig.provider) ??
      activeProvider?.health;
    applyCircuitBadge(activeHealth);

    const anyConfigured = providers.some((p) => p.configured);
    const latestTask = memory.tasks[0];
    const activeModelDisplay =
      latestTask?.activeModel || activeHealth?.activeModel || memory.aiConfig.model;
    const fallbackFlag = latestTask?.fallbackUsed ? ' · Fallback Active' : '';

    if (activeProvider?.configured) {
      if (activeHealth?.circuitState === 'open') {
        const secs = Math.max(1, Math.ceil((activeHealth.cooldownRemainingMs ?? 0) / 1000));
        const openLabel = `Circuit OPEN · ${activeProvider.id.toUpperCase()} (${secs}s cooldown)`;
        providerBadge.textContent = `Degraded · ${activeProvider.id.toUpperCase()}`;
        providerBadge.className = 'badge badge-window';
        configNotice.className = 'agent-config-notice is-warn';
        configNoticeTitle.textContent = openLabel;
        configNoticeText.textContent = `${
          activeHealth.lastError || 'Upstream unavailable.'
        } Cooldown active (${secs}s) — automatic fallback provider/model will be used if configured.`;
        options?.onStatusChange?.('connected', openLabel);
      } else {
        const readyLabel = `Connected · ${activeProvider.id.toUpperCase()} (${activeModelDisplay})${fallbackFlag}`;
        providerBadge.textContent = `Connected · ${activeProvider.id.toUpperCase()}${fallbackFlag}`;
        providerBadge.className = 'badge badge-betting';
        configNotice.className = 'agent-config-notice is-ready';
        configNoticeTitle.textContent = `Connected · ${activeProvider.label}`;
        configNoticeText.textContent = `Active Model: ${activeModelDisplay}${fallbackFlag}. Hindi, Hinglish ya English me prompt bhejein ya Workspace IDE use karein.`;
        options?.onStatusChange?.('connected', readyLabel);
      }
    } else {
      const warnLabel = `API Key Missing (${memory.aiConfig.provider.toUpperCase()})`;
      providerBadge.textContent = 'API Key Missing';
      providerBadge.className = 'badge badge-window';
      configNotice.className = 'agent-config-notice is-warn';
      configNoticeTitle.textContent = `API Key Missing (${memory.aiConfig.provider})`;
      configNoticeText.textContent = anyConfigured
        ? `Selected provider (${memory.aiConfig.provider}) is missing its server API key. Switch provider in AI & PWA or configure the key on the server.`
        : 'Server environment me ANTHROPIC_API_KEY ya GEMINI_API_KEY (ya OPENAI_API_KEY) configure karein taaki AI chat completions chal sakein. Workspace IDE, File Manager, Code Editor, Tests aur ZIP Export abhi bhi active hain.';
      options?.onStatusChange?.('api_key_missing', warnLabel);
    }

    const u = memory.apiUsage;
    resilienceBar.innerHTML = `
      <span class="badge">${escapeHtml(activeProvider?.id || memory.aiConfig.provider)} / ${escapeHtml(activeModelDisplay)}</span>
      <span>Retries: <strong>${escapeHtml(u.totalRetries ?? 0)}</strong></span>
      <span>Fallbacks: <strong>${escapeHtml(u.totalFallbacks ?? 0)}</strong></span>
      <span>429: <strong>${escapeHtml(u.rateLimitHits429 ?? 0)}</strong></span>
      <span>503: <strong>${escapeHtml(u.serviceUnavailable503 ?? 0)}</strong></span>
      <span>RPM: <strong>${escapeHtml(activeHealth?.recentRequestsPerMinute ?? u.recentRequestsPerMinute ?? 0)}</strong></span>
    `;

    tokenBadge.textContent = `${memory.apiUsage.totalTokens.toLocaleString('en-US')} tokens`;

    renderConversations(memory);
    renderChatMessages(memory);
    renderApprovalCard(memory);
    renderTasks(memory);
    renderMemoryContext(memory);
    renderFileChanges(memory);
    renderActivityAndErrors(memory);
    renderProfiles(memory);
    renderConfigAndUsage(memory, providers, tools, providerHealth);
    renderPwaStatus();
  }

  function renderConversations(memory: ProjectMemoryState): void {
    convSelect.innerHTML = memory.conversations
      .map(
        (c) =>
          `<option value="${escapeHtml(c.id)}" ${
            c.id === memory.activeConversationId ? 'selected' : ''
          }>${escapeHtml(c.title)} (${c.messages.length})</option>`
      )
      .join('');
  }

  function renderChatMessages(memory: ProjectMemoryState): void {
    const conv =
      memory.conversations.find((c) => c.id === memory.activeConversationId) ??
      memory.conversations[0];
    const msgs: ChatMessageRecord[] = conv ? conv.messages : [];

    let html = '';
    if (msgs.length === 0 && !isStreaming) {
      html = `
        <div class="agent-empty">
          <strong>Mobile Cloud AI Ready</strong>
          <p>Android mobile se Hindi, Hinglish ya English me likhein ya bolein — heavy tasks cloud server par run honge.</p>
        </div>
      `;
    } else {
      html = msgs
        .map((m) => {
          const tracesHtml =
            m.toolTraces && m.toolTraces.length > 0
              ? `<div class="agent-tool-traces">${m.toolTraces
                  .map(
                    (t) => `
                  <div class="agent-tool-trace ${t.ok ? 'is-ok' : 'is-fail'}">
                    <span class="agent-tool-name">${escapeHtml(t.name)}</span>
                    <span class="badge">${escapeHtml(t.permission)}</span>
                    <span class="agent-tool-summary">${escapeHtml(t.summary)}</span>
                  </div>`
                  )
                  .join('')}</div>`
              : '';
          const metaParts: string[] = [];
          if (m.role === 'assistant') {
            if (m.provider || m.model) {
              metaParts.push(`${m.provider || ''} ${m.model || ''}`.trim());
            }
            if (m.usage) metaParts.push(`${m.usage.totalTokens} tokens`);
            if (m.retryCount && m.retryCount > 0) metaParts.push(`${m.retryCount} retries`);
            if (m.fallbackUsed) metaParts.push('Fallback Used');
          }
          const meta =
            metaParts.length > 0
              ? `<div class="agent-msg-meta">${escapeHtml(metaParts.join(' · '))}</div>`
              : '';
          return `
            <article class="agent-msg ${m.role === 'user' ? 'is-user' : 'is-assistant'}">
              <div class="agent-msg-head">
                <strong>${m.role === 'user' ? 'You' : 'Cloud AI Agent'}</strong>
                <span>${escapeHtml(new Date(m.createdAt).toLocaleTimeString())}</span>
              </div>
              ${tracesHtml}
              <div class="agent-msg-body">${escapeHtml(m.content)}</div>
              ${meta}
            </article>
          `;
        })
        .join('');
    }

    if (isStreaming) {
      const liveToolsHtml = streamingTools
        .map(
          (st) => `
            <div class="agent-tool-trace">
              <span class="agent-tool-name">${escapeHtml(st.name)}</span>
              <span class="badge">${escapeHtml(st.status)}</span>
              <span class="agent-tool-summary">${escapeHtml(st.summary)}</span>
            </div>`
        )
        .join('');
      const liveStatusHtml = streamingStatusNote
        ? `<div class="agent-streaming-status">${escapeHtml(streamingStatusNote)}</div>`
        : '';
      html += `
        <article class="agent-msg is-assistant is-streaming">
          <div class="agent-msg-head">
            <strong>Cloud AI Agent</strong>
            <span>Working…</span>
          </div>
          ${liveStatusHtml}
          ${liveToolsHtml ? `<div class="agent-tool-traces">${liveToolsHtml}</div>` : ''}
          <div class="agent-msg-body">${escapeHtml(streamingDraftText || 'Planning steps…')}</div>
        </article>
      `;
    }

    chatLog.innerHTML = html;
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  function renderApprovalCard(memory: ProjectMemoryState): void {
    const pendingTask = memory.tasks.find((t) => t.status === 'awaiting_approval');
    const step: TaskStep | undefined = pendingTask?.steps.find(
      (s) => s.id === pendingTask.pendingApprovalStepId || s.status === 'awaiting_approval'
    );
    if (!pendingTask || !step) {
      approvalCard.classList.add('hidden');
      approvalCard.dataset.taskId = '';
      approvalCard.dataset.stepId = '';
      return;
    }
    approvalCard.classList.remove('hidden');
    approvalCard.dataset.taskId = pendingTask.id;
    approvalCard.dataset.stepId = step.id;
    approvalTitle.textContent = `Approval Required: ${step.toolName}`;
    approvalReason.textContent = step.permissionReason;
    approvalArgs.textContent = JSON.stringify(step.args, null, 2);
  }

  function renderTasks(memory: ProjectMemoryState): void {
    const tasks = memory.tasks;
    const latest = tasks[0];
    taskSummaryText.textContent = latest
      ? `Latest: ${latest.status.toUpperCase()} (${latest.steps.length} steps)`
      : 'No tasks run yet';

    const resumable = tasks.find((t) => t.status === 'failed' || t.status === 'cancelled');
    resumeTaskBtn.classList.toggle('hidden', isStreaming || !resumable);
    if (resumable) resumeTaskBtn.dataset.taskId = resumable.id;

    cancelTaskBtn.classList.toggle(
      'hidden',
      !isStreaming && !tasks.some((t) => t.status === 'running')
    );

    if (tasks.length === 0) {
      taskList.innerHTML = '<p class="panel-sub">Prompt bhejne par autonomous multi-step execution yahan dikhega.</p>';
      return;
    }

    taskList.innerHTML = tasks
      .slice(0, 6)
      .map((t: AgentTask) => {
        const stepsHtml = t.steps
          .map(
            (s) => `
            <div class="agent-step-row">
              <span class="badge">${escapeHtml(s.status)}</span>
              <strong>${escapeHtml(s.toolName)}</strong>
              <span class="panel-sub">${escapeHtml(s.resultSummary || s.error || '')}</span>
            </div>`
          )
          .join('');
        const hasCompletedSteps = t.steps.some((s) => s.status === 'completed');
        const metaBadges: string[] = [];
        if (t.activeProvider || t.activeModel) {
          metaBadges.push(`<span class="badge">${escapeHtml(`${t.activeProvider || ''}/${t.activeModel || ''}`)}</span>`);
        }
        if (t.checkpointPhase) {
          metaBadges.push(`<span class="badge">${escapeHtml(`checkpoint: ${t.checkpointPhase}`)}</span>`);
        }
        if (t.recoveryStatus && t.recoveryStatus !== 'none') {
          metaBadges.push(`<span class="badge badge-window">${escapeHtml(t.recoveryStatus)}</span>`);
        }
        if ((t.retryCount ?? 0) > 0) {
          metaBadges.push(`<span class="badge">${escapeHtml(`${t.retryCount} retries`)}</span>`);
        }
        if (t.fallbackUsed) {
          metaBadges.push('<span class="badge badge-result">Fallback Used</span>');
        }
        const errorBox = t.error
          ? `<div class="agent-task-error">${escapeHtml(t.error)}</div>`
          : '';
        const actionBtns = `
          <div class="control-cluster">
            ${
              t.status === 'failed' && hasCompletedSteps
                ? `<button type="button" class="btn btn-tie agent-chip" data-ag-retry-summary="${escapeHtml(
                    t.id
                  )}">Retry Summary Only</button>`
                : ''
            }
            ${
              t.status === 'failed' || t.status === 'cancelled'
                ? `<button type="button" class="btn btn-outline agent-chip" data-ag-resume-id="${escapeHtml(
                    t.id
                  )}">Resume Task</button>`
                : ''
            }
            <button type="button" class="btn btn-kill agent-chip" data-ag-dismiss-id="${escapeHtml(
              t.id
            )}">Dismiss</button>
          </div>
        `;
        return `
          <div class="agent-card-row">
            <div class="panel-head">
              <strong>${escapeHtml(t.title)}</strong>
              <span class="badge">${escapeHtml(t.status)}</span>
            </div>
            ${metaBadges.length > 0 ? `<div class="agent-task-meta">${metaBadges.join('')}</div>` : ''}
            ${errorBox}
            ${stepsHtml || '<span class="panel-sub">Direct Cloud AI response (no tool steps)</span>'}
            ${actionBtns}
          </div>
        `;
      })
      .join('');
  }

  function renderMemoryContext(memory: ProjectMemoryState): void {
    memoryBox.innerHTML = `
      <p><strong>Architecture:</strong> ${escapeHtml(memory.architecture)}</p>
      <p><strong>Stack:</strong> ${escapeHtml(memory.techStack.join(' · '))}</p>
      <p><strong>Tracked Modules (${memory.modules.length}):</strong> ${escapeHtml(memory.modules.join(', '))}</p>
      <p><strong>Completed Features:</strong> ${escapeHtml(memory.completedFeatures.join(' | '))}</p>
      <p><strong>Decisions:</strong> ${escapeHtml(memory.decisions.join(' | '))}</p>
      <p><strong>Pending Tasks:</strong> ${escapeHtml(memory.pendingTasks.join(' | ') || 'None')}</p>
      <p><strong>Current Bugs:</strong> ${escapeHtml(memory.currentBugs.join(' | ') || 'None reported')}</p>
    `;
  }

  function renderFileChanges(memory: ProjectMemoryState): void {
    if (memory.fileChanges.length === 0) {
      fileChangeList.innerHTML = '<p class="panel-sub">No agent file modifications recorded yet.</p>';
      return;
    }
    fileChangeList.innerHTML = memory.fileChanges
      .slice(0, 20)
      .map(
        (c) => `
        <div class="agent-card-row">
          <div class="panel-head">
            <strong>${escapeHtml(c.filePath)}</strong>
            <div class="control-cluster">
              <span class="badge">${escapeHtml(c.action)}</span>
              ${
                c.backupId && !c.rolledBack && c.action !== 'rollback'
                  ? `<button type="button" class="btn btn-outline" data-ag-rollback="${escapeHtml(
                      c.id
                    )}">Rollback</button>`
                  : ''
              }
            </div>
          </div>
          <span class="panel-sub">${escapeHtml(c.summary)} · ${escapeHtml(
          new Date(c.timestamp).toLocaleString()
        )}</span>
        </div>`
      )
      .join('');
  }

  function renderActivityAndErrors(memory: ProjectMemoryState): void {
    activityList.innerHTML =
      memory.activityLog.length === 0
        ? '<p class="panel-sub">No activity logged yet.</p>'
        : memory.activityLog
            .slice(0, 30)
            .map(
              (a) => `
              <div class="agent-card-row">
                <div class="panel-head">
                  <strong>[${escapeHtml(a.kind)}] ${escapeHtml(a.title)}</strong>
                  <span class="panel-sub">${escapeHtml(new Date(a.timestamp).toLocaleTimeString())}</span>
                </div>
                <span class="panel-sub">${escapeHtml(a.detail)}</span>
              </div>`
            )
            .join('');

    errorList.innerHTML =
      memory.errorReports.length === 0
        ? '<p class="panel-sub">No error reports.</p>'
        : memory.errorReports
            .slice(0, 20)
            .map(
              (e) => `
              <div class="agent-card-row">
                <div class="panel-head">
                  <strong>${escapeHtml(e.source)}</strong>
                  <span class="panel-sub">${escapeHtml(new Date(e.timestamp).toLocaleTimeString())}</span>
                </div>
                <span class="panel-sub">${escapeHtml(e.message)}</span>
              </div>`
            )
            .join('');
  }

  function renderProfiles(memory: ProjectMemoryState): void {
    if (memory.websiteProfiles.length === 0) {
      profileList.innerHTML =
        '<p class="panel-sub">No saved website profiles yet. Enter an authorized URL above and click Inspect &amp; Save Profile.</p>';
      return;
    }
    profileList.innerHTML = memory.websiteProfiles
      .map(
        (p) => `
        <div class="agent-card-row">
          <div class="panel-head">
            <strong>${escapeHtml(p.name)}</strong>
            <span class="badge">${escapeHtml(p.status)}</span>
          </div>
          <span class="panel-sub">${escapeHtml(p.origin)} · ${escapeHtml(p.notes)}</span>
        </div>`
      )
      .join('');
  }

  function syncModelOptions(provider: string, currentModel?: string): void {
    if (provider === 'gemini') {
      modelSelect.innerHTML = `
        <option value="gemini-3.1-flash-lite">gemini-3.1-flash-lite (Fast &amp; Recommended)</option>
        <option value="gemini-4-hydrogen">gemini-4-hydrogen (Advanced)</option>
        <option value="gemini-2.5-flash">gemini-2.5-flash</option>
      `;
      const valid = ['gemini-3.1-flash-lite', 'gemini-4-hydrogen', 'gemini-2.5-flash'];
      modelSelect.value = currentModel && valid.includes(currentModel) ? currentModel : 'gemini-3.1-flash-lite';
      customModelInput.disabled = true;
      customModelInput.placeholder = 'Gemini provider active (auto-managed)';
    } else if (provider === 'claude') {
      modelSelect.innerHTML = `
        <option value="claude-opus-5-5">claude-opus-5-5 (Default)</option>
        <option value="claude-sonnet-5-5">claude-sonnet-5-5 (Lower cost)</option>
        <option value="claude-haiku-5-5">claude-haiku-5-5 (Lowest cost)</option>
      `;
      const valid = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
      modelSelect.value = currentModel && valid.includes(currentModel) ? currentModel : 'claude-opus-5-5';
      customModelInput.disabled = true;
      customModelInput.placeholder = 'Claude provider active (auto-managed)';
    } else {
      modelSelect.innerHTML = `
        <option value="gpt-4o-mini">gpt-4o-mini (OpenAI-Compatible)</option>
        <option value="gpt-4o">gpt-4o (OpenAI-Compatible)</option>
        <option value="gpt-4.1-mini">gpt-4.1-mini</option>
      `;
      const valid = ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'];
      modelSelect.value = currentModel && valid.includes(currentModel) ? currentModel : 'gpt-4o-mini';
      customModelInput.disabled = false;
      customModelInput.placeholder = 'gpt-4o-mini';
    }
  }

  function renderConfigAndUsage(
    memory: ProjectMemoryState,
    providers: ProviderStatus[],
    tools: AgentBootstrapPayload['tools'],
    providerHealth?: ProviderHealthSnapshot[]
  ): void {
    providerCards.innerHTML = providers
      .map((p) => {
        const h = providerHealth?.find((x) => x.provider === p.id) ?? p.health;
        const circuitClass =
          h?.circuitState === 'open'
            ? 'badge-circuit-open'
            : h?.circuitState === 'half_open'
              ? 'badge-circuit-half'
              : 'badge-circuit-closed';
        const healthHtml = h
          ? `<div class="agent-provider-health">
              <span class="badge ${circuitClass}">Circuit: ${escapeHtml(h.circuitState.toUpperCase())}</span>
              <span>Model: <strong>${escapeHtml(h.activeModel || p.defaultModel)}</strong></span>
              <span>Attempts: <strong>${escapeHtml(h.totalAttempts)}</strong></span>
              <span>Retries: <strong>${escapeHtml(h.totalRetries)}</strong></span>
              <span>429: <strong>${escapeHtml(h.rateLimitHits429)}</strong></span>
              <span>503: <strong>${escapeHtml(h.unavailableHits503)}</strong></span>
              <span>RPM: <strong>${escapeHtml(h.recentRequestsPerMinute)}</strong></span>
            </div>`
          : '';
        return `
        <div class="agent-card-row">
          <div class="panel-head">
            <strong>${escapeHtml(p.label)}</strong>
            <span class="badge ${p.configured ? 'badge-betting' : 'badge-window'}">${
          p.configured ? 'Configured' : 'Not Configured'
        }</span>
          </div>
          <span class="panel-sub">${escapeHtml(p.notes)}</span>
          ${healthHtml}
        </div>`;
      })
      .join('');

    providerSelect.value = memory.aiConfig.provider;
    syncModelOptions(memory.aiConfig.provider, memory.aiConfig.model);
    customModelInput.value = memory.aiConfig.customOpenAIModel || '';
    thinkingSelect.value = memory.aiConfig.thinkingDepth;
    maxStepsInput.value = String(memory.aiConfig.maxStepsPerTask);

    const ts = memory.testingStatus;
    testSummaryGrid.innerHTML = `
      <div class="kpi-card"><span>Tests Passed</span><strong>${escapeHtml(ts.testsPassed ?? '-')}</strong></div>
      <div class="kpi-card"><span>Tests Failed</span><strong>${escapeHtml(ts.testsFailed ?? '-')}</strong></div>
      <div class="kpi-card"><span>TypeScript Lint</span><strong>${
        ts.lintPassed === null ? '-' : ts.lintPassed ? 'PASS' : 'FAIL'
      }</strong></div>
      <div class="kpi-card"><span>Vite Build</span><strong>${
        ts.buildPassed === null ? '-' : ts.buildPassed ? 'PASS' : 'FAIL'
      }</strong></div>
    `;
    testOutputPre.textContent = ts.lastOutput || 'Click "Run Tests + Lint + Build" to verify.';

    const u = memory.apiUsage;
    usageGrid.innerHTML = `
      <div class="kpi-card"><span>Requests</span><strong>${escapeHtml(u.totalRequests)}</strong></div>
      <div class="kpi-card"><span>Failed</span><strong>${escapeHtml(u.failedRequests)}</strong></div>
      <div class="kpi-card"><span>Retries</span><strong>${escapeHtml(u.totalRetries ?? 0)}</strong></div>
      <div class="kpi-card"><span>Fallbacks</span><strong>${escapeHtml(u.totalFallbacks ?? 0)}</strong></div>
      <div class="kpi-card"><span>429 Limits</span><strong>${escapeHtml(u.rateLimitHits429 ?? 0)}</strong></div>
      <div class="kpi-card"><span>503 Outages</span><strong>${escapeHtml(u.serviceUnavailable503 ?? 0)}</strong></div>
      <div class="kpi-card"><span>RPM</span><strong>${escapeHtml(u.recentRequestsPerMinute ?? 0)}</strong></div>
      <div class="kpi-card"><span>Total Tokens</span><strong>${escapeHtml(u.totalTokens)}</strong></div>
      <div class="kpi-card"><span>Last Latency</span><strong>${
        u.lastLatencyMs !== null ? `${escapeHtml(u.lastLatencyMs)} ms` : '-'
      }</strong></div>
    `;

    toolsList.innerHTML = tools
      .map(
        (tool) => `
        <div class="agent-card-row">
          <strong>${escapeHtml(tool.displayName)} (<code>${escapeHtml(tool.name)}</code>)</strong>
          <span class="panel-sub">${escapeHtml(tool.description)}</span>
        </div>`
      )
      .join('');
  }

  async function loadWorkspaceFiles(): Promise<void> {
    try {
      const dir = wsDirSelect.value;
      const res = await apiFetch(`/api/agent/files?dir=${encodeURIComponent(dir)}`);
      if (!res.ok) throw new Error(`File list failed (${res.status})`);
      const data = (await res.json()) as {files: string[]};
      workspaceFilesLoaded = true;
      wsFileList.innerHTML =
        data.files.length === 0
          ? '<p class="panel-sub">No files found.</p>'
          : data.files
              .map(
                (f) => `
                <button type="button" class="btn btn-ghost agent-file-btn ${
                  f === activeEditorPath ? 'is-active' : ''
                }" data-ag-open-file="${escapeHtml(f)}">${escapeHtml(f)}</button>`
              )
              .join('');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function openWorkspaceFile(filePath: string): Promise<void> {
    try {
      const res = await apiFetch(`/api/agent/file?path=${encodeURIComponent(filePath)}`);
      const data = (await res.json()) as {filePath?: string; content?: string; error?: string};
      if (!res.ok) throw new Error(data.error || 'Could not open file');
      activeEditorPath = data.filePath || filePath;
      wsActiveFileLabel.textContent = activeEditorPath;
      wsEditorArea.value = data.content || '';
      void loadWorkspaceFiles();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function consumeSseStream(url: string, bodyObj: unknown): Promise<void> {
    if (isStreaming) return;
    isStreaming = true;
    streamingDraftText = '';
    streamingStatusNote = '';
    streamingTools = [];
    sendBtn.disabled = true;
    activeStreamAbort = new AbortController();
    renderAll();

    let fellBackToBackground = false;
    let streamErrorMsg: string | null = null;

    try {
      const res = await apiFetch(url, {
        method: 'POST',
        body: JSON.stringify(bodyObj),
        signal: activeStreamAbort.signal,
      });
      if (!res.ok || !res.body) {
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          const errJson = (await res.json().catch(() => ({}))) as {error?: string; code?: string};
          throw new AgentHttpError(
            errJson.error || `Stream failed (HTTP ${res.status}).`,
            res.status,
            errJson.code
          );
        }
        throw new AgentHttpError(`Stream failed (HTTP ${res.status}).`, res.status);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream: true});
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';
        for (const chunk of chunks) {
          const line = chunk
            .split('\n')
            .find((l) => l.startsWith('data:'));
          if (!line) continue;
          const payload = JSON.parse(line.slice(5).trim()) as AgentSSEEvent;
          if (payload.type === 'error') {
            streamErrorMsg = payload.error;
          }
          handleSseEvent(payload);
        }
      }
    } catch (err) {
      if ((err as {name?: string})?.name !== 'AbortError') {
        if (currentRunningTaskId) {
          fellBackToBackground = true;
          startBackgroundPolling(currentRunningTaskId);
        } else {
          streamErrorMsg = err instanceof Error ? err.message : String(err);
          showBanner(streamErrorMsg, true);
        }
      }
    } finally {
      isStreaming = false;
      activeStreamAbort = null;
      streamingDraftText = '';
      streamingStatusNote = '';
      streamingTools = [];
      if (!fellBackToBackground) {
        currentRunningTaskId = null;
        try {
          window.sessionStorage.removeItem(ACTIVE_TASK_SESSION_KEY);
        } catch {
          // Ignore
        }
        await loadBootstrap();
        if (streamErrorMsg) {
          showBanner(streamErrorMsg, true);
        }
      }
      sendBtn.disabled = false;
    }
  }

  function handleSseEvent(evt: AgentSSEEvent): void {
    if (evt.type === 'start') {
      currentRunningTaskId = evt.taskId;
      streamingStatusNote = `Active: ${evt.provider}/${evt.model}`;
      try {
        window.sessionStorage.setItem(ACTIVE_TASK_SESSION_KEY, evt.taskId);
      } catch {
        // Ignore
      }
      cancelTaskBtn.classList.remove('hidden');
    } else if (evt.type === 'delta') {
      streamingDraftText += evt.text;
      if (bootstrapData) renderChatMessages(bootstrapData.memory);
    } else if (evt.type === 'retry') {
      const waitSec = (evt.delayMs / 1000).toFixed(1);
      streamingStatusNote = `Retrying ${evt.provider}/${evt.model} (${evt.attempt}/${evt.maxAttempts}) in ${waitSec}s — ${evt.reason}`;
      showBanner(streamingStatusNote, false);
      if (bootstrapData) renderChatMessages(bootstrapData.memory);
    } else if (evt.type === 'fallback') {
      streamingStatusNote = `Fallback switched to ${evt.toProvider}/${evt.toModel} (${evt.reason})`;
      showBanner(streamingStatusNote, false);
      providerBadge.textContent = `Connected · ${evt.toProvider.toUpperCase()} · Fallback`;
      if (bootstrapData) renderChatMessages(bootstrapData.memory);
    } else if (evt.type === 'circuit_state') {
      applyCircuitBadge(evt.snapshot);
      if (bootstrapData) {
        const list = bootstrapData.providerHealth ?? [];
        const idx = list.findIndex((h) => h.provider === evt.snapshot.provider);
        if (idx >= 0) list[idx] = evt.snapshot;
        else list.push(evt.snapshot);
        bootstrapData.providerHealth = list;
      }
    } else if (evt.type === 'recovery_checkpoint') {
      streamingStatusNote = `Checkpoint saved (${evt.phase}, ${evt.completedSteps} completed tool step(s) preserved)`;
      if (bootstrapData) renderChatMessages(bootstrapData.memory);
    } else if (evt.type === 'tool_start') {
      streamingTools.push({
        name: evt.name,
        status: evt.permission,
        summary: 'Running…',
      });
      if (bootstrapData) renderChatMessages(bootstrapData.memory);
    } else if (evt.type === 'tool_result') {
      const found = streamingTools.find((t) => t.name === evt.result.name && t.summary === 'Running…');
      if (found) {
        found.status = evt.result.ok ? 'done' : evt.result.permission;
        found.summary = evt.result.summary;
      }
      if (bootstrapData) renderChatMessages(bootstrapData.memory);
    } else if (evt.type === 'task_update' && bootstrapData) {
      const idx = bootstrapData.memory.tasks.findIndex((t) => t.id === evt.task.id);
      if (idx >= 0) bootstrapData.memory.tasks[idx] = evt.task;
      else bootstrapData.memory.tasks.unshift(evt.task);
      renderTasks(bootstrapData.memory);
      renderApprovalCard(bootstrapData.memory);
    } else if (evt.type === 'usage' && bootstrapData) {
      bootstrapData.memory.apiUsage = evt.stats;
      tokenBadge.textContent = `${evt.stats.totalTokens.toLocaleString('en-US')} tokens`;
    } else if (evt.type === 'done' && bootstrapData) {
      bootstrapData.memory = evt.memory;
      streamingDraftText = '';
      streamingStatusNote = '';
      streamingTools = [];
      isStreaming = false;
      renderAll();
    } else if (evt.type === 'error') {
      streamingDraftText = '';
      streamingStatusNote = '';
      streamingTools = [];
      isStreaming = false;
      if (evt.task && bootstrapData) {
        const idx = bootstrapData.memory.tasks.findIndex((t) => t.id === evt.task!.id);
        if (idx >= 0) bootstrapData.memory.tasks[idx] = evt.task;
        else bootstrapData.memory.tasks.unshift(evt.task);
      }
      if (bootstrapData) renderAll();
      showBanner(evt.error, true);
    }
  }

  openConfigTabBtn.addEventListener('click', () => {
    selectSubTab('config');
  });

  // Event listeners
  promptForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const prompt = promptInput.value.trim();
    if (!prompt || isStreaming) return;
    promptInput.value = '';
    void consumeSseStream('/api/agent/chat/stream', {
      conversationId: bootstrapData?.memory.activeConversationId,
      prompt,
    });
  });

  runBgBtn.addEventListener('click', () => {
    const prompt = promptInput.value.trim();
    if (!prompt || isStreaming) return;
    promptInput.value = '';
    void (async () => {
      try {
        const res = await apiFetch('/api/agent/tasks/start', {
          method: 'POST',
          body: JSON.stringify({
            conversationId: bootstrapData?.memory.activeConversationId,
            prompt,
          }),
        });
        const data = (await res.json()) as {
          taskId?: string;
          status?: string;
          memory?: ProjectMemoryState;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error || 'Background start failed');
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        if (data.taskId && data.status === 'running') {
          startBackgroundPolling(data.taskId);
        }
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  voiceBtn.addEventListener('click', () => {
    if (!SpeechRecCtor) return;
    if (isListening && recognition) {
      recognition.stop();
      return;
    }
    recognition = new SpeechRecCtor();
    recognition.lang = voiceLangSelect.value || 'hi-IN';
    recognition.interimResults = true;
    recognition.continuous = false;
    const baseText = promptInput.value ? `${promptInput.value.trim()} ` : '';

    recognition.onstart = () => {
      isListening = true;
      voiceBtn.textContent = 'Stop Voice';
      voiceBtn.classList.add('is-listening');
    };
    recognition.onresult = (event: SpeechRecognitionEvent) => {
      let transcript = '';
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      promptInput.value = `${baseText}${transcript}`.trim();
    };
    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      showBanner(`Voice input error: ${event.error}`, true);
    };
    recognition.onend = () => {
      isListening = false;
      voiceBtn.textContent = 'Voice Input';
      voiceBtn.classList.remove('is-listening');
      recognition = null;
    };
    recognition.start();
  });

  for (const chip of Array.from(container.querySelectorAll<HTMLButtonElement>('[data-ag-prompt]'))) {
    chip.addEventListener('click', () => {
      const p = chip.dataset.agPrompt || '';
      promptInput.value = p;
      promptInput.focus();
    });
  }

  newConvBtn.addEventListener('click', () => {
    void (async () => {
      const res = await apiFetch('/api/agent/conversations', {
        method: 'POST',
        body: JSON.stringify({title: 'New Agent Session'}),
      });
      if (res.ok && bootstrapData) {
        const data = (await res.json()) as {memory: ProjectMemoryState};
        bootstrapData.memory = data.memory;
        renderAll();
      }
    })();
  });

  convSelect.addEventListener('change', () => {
    void (async () => {
      const res = await apiFetch(`/api/agent/conversations/${encodeURIComponent(convSelect.value)}/activate`, {
        method: 'POST',
      });
      if (res.ok && bootstrapData) {
        const data = (await res.json()) as {memory: ProjectMemoryState};
        bootstrapData.memory = data.memory;
        renderAll();
      }
    })();
  });

  cancelTaskBtn.addEventListener('click', () => {
    const taskId =
      currentRunningTaskId ||
      bootstrapData?.memory.tasks.find((t) => t.status === 'running')?.id;
    if (!taskId) return;
    stopBackgroundPolling();
    activeStreamAbort?.abort();
    void (async () => {
      await apiFetch(`/api/agent/tasks/${encodeURIComponent(taskId)}/cancel`, {method: 'POST'});
      await loadBootstrap();
    })();
  });

  resumeTaskBtn.addEventListener('click', () => {
    const taskId = resumeTaskBtn.dataset.taskId;
    if (!taskId || isStreaming) return;
    void consumeSseStream(`/api/agent/tasks/${encodeURIComponent(taskId)}/resume`, {});
  });

  const clearTasksBtn = q<HTMLButtonElement>('clearTasksBtn');

  clearTasksBtn.addEventListener('click', () => {
    void (async () => {
      try {
        const res = await apiFetch('/api/agent/tasks/clear', {method: 'POST'});
        const data = (await res.json()) as {memory?: ProjectMemoryState};
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        showBanner('Cleared completed/failed task history.', false);
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  taskList.addEventListener('click', (e) => {
    const dismissBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ag-dismiss-id]');
    const dismissId = dismissBtn?.dataset.agDismissId;
    if (dismissId) {
      void (async () => {
        try {
          const res = await apiFetch(`/api/agent/tasks/${encodeURIComponent(dismissId)}/delete`, {method: 'POST'});
          const data = (await res.json()) as {memory?: ProjectMemoryState};
          if (data.memory && bootstrapData) {
            bootstrapData.memory = data.memory;
            renderAll();
          }
        } catch (err) {
          showBanner(err instanceof Error ? err.message : String(err), true);
        }
      })();
      return;
    }
    const retryBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ag-retry-summary]');
    const retryTaskId = retryBtn?.dataset.agRetrySummary;
    if (retryTaskId && !isStreaming) {
      void consumeSseStream(`/api/agent/tasks/${encodeURIComponent(retryTaskId)}/retry-summary`, {});
      return;
    }
    const resumeBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ag-resume-id]');
    const resumeTaskId = resumeBtn?.dataset.agResumeId;
    if (resumeTaskId && !isStreaming) {
      void consumeSseStream(`/api/agent/tasks/${encodeURIComponent(resumeTaskId)}/resume`, {});
    }
  });

  const handleApproval = (approved: boolean) => {
    const taskId = approvalCard.dataset.taskId;
    const stepId = approvalCard.dataset.stepId;
    if (!taskId || !stepId) return;
    void (async () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      try {
        const res = await apiFetch(`/api/agent/tasks/${encodeURIComponent(taskId)}/approve`, {
          method: 'POST',
          body: JSON.stringify({stepId, approved}),
        });
        const data = (await res.json()) as {memory?: ProjectMemoryState; summary?: string; error?: string};
        if (!res.ok) throw new Error(data.error || 'Approval action failed');
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        if (data.summary) showBanner(data.summary, false);
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        approveBtn.disabled = false;
        rejectBtn.disabled = false;
      }
    })();
  };

  approveBtn.addEventListener('click', () => handleApproval(true));
  rejectBtn.addEventListener('click', () => handleApproval(false));

  // Workspace IDE listeners
  wsDirSelect.addEventListener('change', () => void loadWorkspaceFiles());
  wsRefreshBtn.addEventListener('click', () => void loadWorkspaceFiles());
  wsFileList.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ag-open-file]');
    const fp = btn?.dataset.agOpenFile;
    if (fp) void openWorkspaceFile(fp);
  });

  wsSaveFileBtn.addEventListener('click', () => {
    if (!activeEditorPath) {
      showBanner('Select a file first before saving.', true);
      return;
    }
    void (async () => {
      wsSaveFileBtn.disabled = true;
      try {
        const res = await apiFetch('/api/agent/file/save', {
          method: 'POST',
          body: JSON.stringify({
            filePath: activeEditorPath,
            content: wsEditorArea.value,
            summary: `Mobile code edit: ${activeEditorPath}`,
          }),
        });
        const data = (await res.json()) as {
          approvalRequired?: boolean;
          memory?: ProjectMemoryState;
          error?: string;
        };
        if (!res.ok && res.status !== 202) throw new Error(data.error || 'Save failed');
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        showBanner(
          data.approvalRequired
            ? `Approval required to modify ${activeEditorPath}. See Chat & Tasks tab.`
            : `Saved ${activeEditorPath} with pre-edit backup.`,
          false
        );
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        wsSaveFileBtn.disabled = false;
      }
    })();
  });

  wsUploadBtn.addEventListener('click', () => {
    const file = wsUploadInput.files?.[0];
    if (!file) {
      showBanner('Choose a file from your phone first.', true);
      return;
    }
    if (file.size > 1_500_000) {
      showBanner('File size exceeds 1.5 MB text upload limit.', true);
      return;
    }
    void (async () => {
      wsUploadBtn.disabled = true;
      try {
        const content = await file.text();
        const res = await apiFetch('/api/agent/upload', {
          method: 'POST',
          body: JSON.stringify({
            fileName: file.name,
            content,
            targetDir: wsUploadDirSelect.value,
          }),
        });
        const data = (await res.json()) as {
          filePath?: string;
          memory?: ProjectMemoryState;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error || 'Upload failed');
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        wsUploadInput.value = '';
        showBanner(`Uploaded to cloud workspace: ${data.filePath}`, false);
        void loadWorkspaceFiles();
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        wsUploadBtn.disabled = false;
      }
    })();
  });

  const runTerminal = (command: string, args: string[]) => {
    void (async () => {
      wsTermRunBtn.disabled = true;
      try {
        const res = await apiFetch('/api/agent/terminal', {
          method: 'POST',
          body: JSON.stringify({command, args}),
        });
        const data = (await res.json()) as {
          approvalRequired?: boolean;
          result?: {output?: {output?: string}; summary?: string};
          memory?: ProjectMemoryState;
          error?: string;
        };
        if (!res.ok && res.status !== 202) throw new Error(data.error || 'Command failed');
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        wsTermOutput.classList.remove('hidden');
        if (data.approvalRequired) {
          wsTermOutput.textContent = 'Approval required. Approve or Reject in Chat & Tasks tab.';
        } else {
          wsTermOutput.textContent =
            data.result?.output?.output || data.result?.summary || 'Done.';
        }
      } catch (err) {
        wsTermOutput.classList.remove('hidden');
        wsTermOutput.textContent = err instanceof Error ? err.message : String(err);
      } finally {
        wsTermRunBtn.disabled = false;
      }
    })();
  };

  wsTermRunBtn.addEventListener('click', () => {
    const args = wsTermArgsInput.value
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    runTerminal(wsTermCmdSelect.value, args);
  });

  for (const chip of Array.from(container.querySelectorAll<HTMLButtonElement>('[data-ag-term]'))) {
    chip.addEventListener('click', () => {
      const [cmd, rawArgs] = (chip.dataset.agTerm || '').split('|');
      if (!cmd) return;
      wsTermCmdSelect.value = cmd;
      wsTermArgsInput.value = rawArgs || '';
      runTerminal(cmd, (rawArgs || '').split(/\s+/).filter(Boolean));
    });
  }

  fileChangeList.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ag-rollback]');
    const changeId = btn?.dataset.agRollback;
    if (!changeId) return;
    void (async () => {
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/agent/rollback/${encodeURIComponent(changeId)}`, {
          method: 'POST',
        });
        const data = (await res.json()) as {memory?: ProjectMemoryState; error?: string};
        if (!res.ok) throw new Error(data.error || 'Rollback failed');
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        showBanner('File rolled back to pre-edit backup.', false);
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        btn.disabled = false;
      }
    })();
  });

  const runInspect = (saveProfile: boolean) => {
    const url = inspectUrlInput.value.trim();
    const html = domHtmlInput.value.trim();
    if (!url && !html) {
      showBanner('Enter an authorized http(s) URL or HTML snippet first.', true);
      return;
    }
    void (async () => {
      inspectBtn.disabled = true;
      inspectSaveBtn.disabled = true;
      try {
        const res = await apiFetch('/api/agent/inspect-url', {
          method: 'POST',
          body: JSON.stringify({
            url,
            html,
            name: siteNameInput.value.trim(),
            saveProfile,
          }),
        });
        const data = (await res.json()) as {
          inspectResult?: unknown;
          domResult?: unknown;
          memory?: ProjectMemoryState;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error || 'Inspection failed');
        inspectOutput.classList.remove('hidden');
        inspectOutput.textContent = JSON.stringify(
          {inspect: data.inspectResult, dom: data.domResult},
          null,
          2
        );
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        inspectBtn.disabled = false;
        inspectSaveBtn.disabled = false;
      }
    })();
  };

  inspectBtn.addEventListener('click', () => runInspect(false));
  inspectSaveBtn.addEventListener('click', () => runInspect(true));

  pwaCardInstallBtn.addEventListener('click', () => {
    void pwaController?.triggerInstall();
  });

  providerSelect.addEventListener('change', () => {
    syncModelOptions(providerSelect.value);
  });

  saveConfigBtn.addEventListener('click', () => {
    void (async () => {
      saveConfigBtn.disabled = true;
      try {
        const res = await apiFetch('/api/agent/config', {
          method: 'POST',
          body: JSON.stringify({
            provider: providerSelect.value as CloudAIProviderId,
            model: modelSelect.value,
            customOpenAIModel: customModelInput.value.trim(),
            thinkingDepth: thinkingSelect.value as ThinkingDepth,
            maxStepsPerTask: Number(maxStepsInput.value) || 8,
          }),
        });
        const data = (await res.json()) as {
          providers: ProviderStatus[];
          memory: ProjectMemoryState;
        };
        if (res.ok && bootstrapData) {
          bootstrapData.providers = data.providers;
          bootstrapData.memory = data.memory;
          renderAll();
          showBanner('AI configuration saved.', false);
        }
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        saveConfigBtn.disabled = false;
      }
    })();
  });

  runChecksBtn.addEventListener('click', () => {
    void (async () => {
      runChecksBtn.disabled = true;
      runChecksBtn.textContent = 'Running Checks…';
      try {
        const res = await apiFetch('/api/agent/run-checks', {method: 'POST'});
        const data = (await res.json()) as {memory?: ProjectMemoryState};
        if (data.memory && bootstrapData) {
          bootstrapData.memory = data.memory;
          renderAll();
        }
        showBanner('Tests, TypeScript lint, and Vite build completed.', false);
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        runChecksBtn.disabled = false;
        runChecksBtn.textContent = 'Run Tests + Lint + Build';
      }
    })();
  });

  downloadZipBtn.addEventListener('click', () => {
    void (async () => {
      downloadZipBtn.disabled = true;
      downloadZipBtn.textContent = 'Packaging…';
      try {
        const res = await apiFetch('/api/agent/export-zip', {method: 'POST'});
        if (!res.ok) throw new Error(`ZIP export failed (${res.status})`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'dragon-tiger-exposure-bot.zip';
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1500);
        showBanner('Downloaded updated project ZIP.', false);
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), true);
      } finally {
        downloadZipBtn.disabled = false;
        downloadZipBtn.textContent = 'Download ZIP';
      }
    })();
  });

  const handleReconnect = () => {
    if (document.visibilityState === 'visible' && navigator.onLine) {
      void loadBootstrap();
    }
  };
  document.addEventListener('visibilitychange', handleReconnect);
  window.addEventListener('online', handleReconnect);

  selectSubTab(activeSubTab);

  return {
    onActivated: () => {
      void loadBootstrap();
    },
    preloadStatus: () => {
      void loadBootstrap();
    },
    setPwaController: (pwa: PwaController) => {
      pwaController = pwa;
      renderPwaStatus();
    },
    dispose: () => {
      stopBackgroundPolling();
      activeStreamAbort?.abort();
      activeStreamAbort = null;
      if (recognition) {
        try {
          recognition.stop();
        } catch {
          // Ignore
        }
      }
      document.removeEventListener('visibilitychange', handleReconnect);
      window.removeEventListener('online', handleReconnect);
    },
  };
}
