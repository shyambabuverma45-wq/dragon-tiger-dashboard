import {io, type Socket} from 'socket.io-client';
import type {
  BetLimitPreset,
  DiscoveryEndpoints,
  DiscoveryFieldMapping,
  LiveStatusStripState,
  SetupBootstrapState,
  SetupStrategyRiskSettings,
  SetupUserRole,
} from '../setup/types.ts';
import {
  buildWizardApiUrl,
  normalizeWizardApiBase,
  probeServerHealth,
  type HealthProbeResult,
} from './healthProbe.ts';

export class SetupApiError extends Error {
  readonly status: number;
  readonly requiresTotp?: boolean;
  readonly blockingStep?: number | null;
  readonly state?: SetupBootstrapState;

  constructor(
    message: string,
    status: number,
    extra?: {
      requiresTotp?: boolean;
      blockingStep?: number | null;
      state?: SetupBootstrapState;
    }
  ) {
    super(message);
    this.status = status;
    this.requiresTotp = extra?.requiresTotp;
    this.blockingStep = extra?.blockingStep;
    this.state = extra?.state;
  }
}

export class SetupClient {
  private csrfToken = '';
  private socket: Socket | null = null;
  private readonly apiBase?: string;
  private onUnauthorized?: () => void;

  constructor(opts?: {apiBase?: string; onUnauthorized?: () => void}) {
    this.apiBase = opts?.apiBase;
    this.onUnauthorized = opts?.onUnauthorized;
  }

  setOnUnauthorized(cb?: () => void): void {
    this.onUnauthorized = cb;
  }

  private url(routePath: string): string {
    return buildWizardApiUrl(routePath, this.apiBase);
  }

  checkHealth(fetchFn?: typeof fetch): Promise<HealthProbeResult> {
    return probeServerHealth({apiBase: this.apiBase, fetchFn});
  }

  setCsrfToken(token: string): void {
    this.csrfToken = token || '';
  }

  private notifyIfUnauthorized(url: string, status: number): void {
    if (status !== 401) return;
    const isAuthAttempt =
      url.startsWith('/auth/login') ||
      url.startsWith('/auth/bootstrap-admin') ||
      url.startsWith('/auth/logout');
    if (isAuthAttempt) return;
    this.csrfToken = '';
    this.disconnectSocket();
    this.onUnauthorized?.();
  }

  private async request<T>(
    url: string,
    opts?: {method?: string; body?: unknown}
  ): Promise<T> {
    const method = opts?.method ?? 'GET';
    const headers: Record<string, string> = {
      'X-Requested-With': 'dt-setup-spa',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
      if (this.csrfToken) {
        headers['X-CSRF-Token'] = this.csrfToken;
      }
    }

    const res = await fetch(this.url(`/api/setup${url}`), {
      method,
      credentials: 'include',
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }

    if (!res.ok) {
      this.notifyIfUnauthorized(url, res.status);
      throw new SetupApiError(
        typeof parsed.error === 'string' ? parsed.error : `Request failed (HTTP ${res.status})`,
        res.status,
        {
          requiresTotp: Boolean(parsed.requiresTotp),
          blockingStep:
            typeof parsed.blockingStep === 'number' ? parsed.blockingStep : null,
          state: parsed.state as SetupBootstrapState | undefined,
        }
      );
    }

    if (typeof parsed.csrfToken === 'string') {
      this.csrfToken = parsed.csrfToken;
    } else if (
      parsed.state &&
      typeof (parsed.state as SetupBootstrapState).csrfToken === 'string'
    ) {
      this.csrfToken = (parsed.state as SetupBootstrapState).csrfToken;
    }

    return parsed as unknown as T;
  }

  bootstrap(): Promise<SetupBootstrapState> {
    return this.request<SetupBootstrapState>('/bootstrap');
  }

  createMasterAdmin(
    username: string,
    password: string,
    opts?: {siteUrl?: string; liveAutoBet?: boolean; setupToken?: string}
  ): Promise<SetupBootstrapState> {
    return this.request<SetupBootstrapState>('/auth/bootstrap-admin', {
      method: 'POST',
      body: {
        username,
        password,
        siteUrl: opts?.siteUrl || undefined,
        liveAutoBet: opts?.liveAutoBet,
        setupToken: opts?.setupToken || undefined,
      },
    });
  }

  login(
    username: string,
    password: string,
    totpCode?: string,
    opts?: {siteUrl?: string; liveAutoBet?: boolean}
  ): Promise<SetupBootstrapState> {
    return this.request<SetupBootstrapState>('/auth/login', {
      method: 'POST',
      body: {
        username,
        password,
        totpCode,
        siteUrl: opts?.siteUrl || undefined,
        liveAutoBet: opts?.liveAutoBet,
      },
    });
  }

  quickStart(input: {
    siteUrl?: string;
    betLimitPreset?: BetLimitPreset;
    liveAutoBet?: boolean;
  }): Promise<SetupBootstrapState> {
    return this.request<SetupBootstrapState>('/bot/quick-start', {
      method: 'POST',
      body: input,
    });
  }

  logout(): Promise<SetupBootstrapState> {
    return this.request<SetupBootstrapState>('/auth/logout', {method: 'POST'});
  }

  changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<{ok: true; state: SetupBootstrapState}> {
    return this.request('/auth/password', {
      method: 'POST',
      body: {currentPassword, newPassword},
    });
  }

  begin2FA(): Promise<{ok: true; secret: string; otpauthUri: string}> {
    return this.request('/auth/2fa/begin', {method: 'POST'});
  }

  confirm2FA(code: string): Promise<SetupBootstrapState> {
    return this.request('/auth/2fa/confirm', {method: 'POST', body: {code}});
  }

  disable2FA(password: string): Promise<SetupBootstrapState> {
    return this.request('/auth/2fa/disable', {method: 'POST', body: {password}});
  }

  createUser(
    username: string,
    password: string,
    role: SetupUserRole
  ): Promise<SetupBootstrapState> {
    return this.request('/users', {
      method: 'POST',
      body: {username, password, role},
    });
  }

  toggleUser(id: number, disabled: boolean): Promise<SetupBootstrapState> {
    return this.request(`/users/${id}/toggle`, {
      method: 'POST',
      body: {disabled},
    });
  }

  resetUser2FA(
    id: number,
    password: string,
    totpCode: string
  ): Promise<SetupBootstrapState> {
    return this.request(`/users/${id}/2fa/reset`, {
      method: 'POST',
      body: {password, totpCode},
    });
  }

  createHouseAccount(input: {
    label: string;
    houseUsername: string;
    role: SetupUserRole;
    currency: string;
    balance: number;
    notes: string;
  }): Promise<SetupBootstrapState> {
    return this.request('/house-accounts', {method: 'POST', body: input});
  }

  toggleHouseAccount(id: number, active: boolean): Promise<SetupBootstrapState> {
    return this.request(`/house-accounts/${id}/toggle`, {
      method: 'POST',
      body: {active},
    });
  }

  saveConnection(input: {
    siteUrl: string;
    houseUsername?: string;
    housePassword?: string;
    adminLoginUrl?: string;
    adminUsername?: string;
    adminPassword?: string;
    apiKey?: string;
    connectNow?: boolean;
  }): Promise<SetupBootstrapState> {
    return this.request('/connection', {method: 'POST', body: input});
  }

  testConnection(): Promise<SetupBootstrapState> {
    return this.request('/connection/test', {method: 'POST'});
  }

  disconnectSite(): Promise<SetupBootstrapState> {
    return this.request('/connection/disconnect', {method: 'POST'});
  }

  autoDetectApi(siteUrl?: string): Promise<SetupBootstrapState> {
    return this.request('/discovery/auto', {
      method: 'POST',
      body: siteUrl ? {siteUrl} : {},
    });
  }

  verifyDiscovery(): Promise<SetupBootstrapState> {
    return this.request('/discovery/verify', {method: 'POST'});
  }

  saveDiscoveryMapping(input: {
    endpoints: Partial<DiscoveryEndpoints>;
    fieldMapping: Partial<DiscoveryFieldMapping>;
    verifyAfterSave?: boolean;
  }): Promise<SetupBootstrapState> {
    return this.request('/discovery/mapping', {method: 'POST', body: input});
  }

  captureNetworkRequest(snippet: string): Promise<SetupBootstrapState> {
    return this.request('/discovery/capture-network', {
      method: 'POST',
      body: {snippet},
    });
  }

  setHouseOnlyTotalsUrl(url: string): Promise<SetupBootstrapState> {
    return this.request('/discovery/house-totals', {method: 'POST', body: {url}});
  }

  savePreset(
    betLimitPreset: BetLimitPreset,
    betLimit?: number
  ): Promise<SetupBootstrapState> {
    return this.request('/settings/preset', {
      method: 'POST',
      body: {betLimitPreset, betLimit},
    });
  }

  saveSettings(
    settings: Partial<SetupStrategyRiskSettings>
  ): Promise<SetupBootstrapState> {
    return this.request('/settings', {method: 'POST', body: {settings}});
  }

  resetSettings(): Promise<SetupBootstrapState> {
    return this.request('/settings/reset', {method: 'POST'});
  }

  runSelfTest(): Promise<SetupBootstrapState> {
    return this.request('/selftest', {method: 'POST'});
  }

  sendTestEntry(input: {
    side: 'Dragon' | 'Tiger' | 'Tie';
    amount: number;
    confirmed: boolean;
  }): Promise<{
    outcome: {ok: boolean; dryRun: boolean; cappedAmount: number; serverResponse: string};
    state: SetupBootstrapState;
  }> {
    return this.request('/test-entry', {method: 'POST', body: input});
  }

  autoConnect(): Promise<SetupBootstrapState> {
    return this.request('/bot/auto-connect', {method: 'POST'});
  }

  startBot(): Promise<SetupBootstrapState> {
    return this.request('/bot/start', {method: 'POST'});
  }

  stopBot(): Promise<SetupBootstrapState> {
    return this.request('/bot/stop', {method: 'POST'});
  }

  killBot(): Promise<SetupBootstrapState> {
    return this.request('/bot/kill', {method: 'POST'});
  }

  setDryRun(dryRun: boolean): Promise<SetupBootstrapState> {
    return this.request('/bot/dry-run', {method: 'POST', body: {dryRun}});
  }

  setManualOverride(manualOverride: boolean): Promise<SetupBootstrapState> {
    return this.request('/bot/override', {
      method: 'POST',
      body: {manualOverride},
    });
  }

  testStep(step: number): Promise<{tested: unknown; state: SetupBootstrapState}> {
    return this.request(`/steps/${step}/test`, {method: 'POST'});
  }

  async pushExposure(payload: {
    dragonTotal: number;
    tigerTotal: number;
    tieTotal?: number;
    roundId?: string;
    timer?: number | null;
    dragonCard?: unknown;
    tigerCard?: unknown;
  }): Promise<{ok: boolean}> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'dt-setup-spa',
    };
    if (this.csrfToken) headers['X-CSRF-Token'] = this.csrfToken;
    const res = await fetch(this.url('/api/exposure/push'), {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new SetupApiError(`Exposure push failed (HTTP ${res.status}).`, res.status);
    return (await res.json()) as {ok: boolean};
  }

  async downloadSettingsJson(): Promise<void> {
    const res = await fetch(this.url('/api/setup/export/settings'), {
      credentials: 'include',
      headers: {'X-Requested-With': 'dt-setup-spa'},
    });
    if (!res.ok) {
      this.notifyIfUnauthorized('/export/settings', res.status);
      throw new SetupApiError('Failed to export settings.', res.status);
    }
    const blob = await res.blob();
    triggerBlobDownload(blob, 'setup-settings.json');
  }

  async downloadAuditCsv(): Promise<void> {
    const res = await fetch(this.url('/api/setup/export/audit.csv'), {
      credentials: 'include',
      headers: {'X-Requested-With': 'dt-setup-spa'},
    });
    if (!res.ok) {
      this.notifyIfUnauthorized('/export/audit.csv', res.status);
      throw new SetupApiError('Failed to export audit CSV.', res.status);
    }
    const blob = await res.blob();
    triggerBlobDownload(blob, 'setup-audit-log.csv');
  }

  importSettingsJson(payload: unknown): Promise<SetupBootstrapState> {
    return this.request('/import/settings', {method: 'POST', body: {payload}});
  }

  createBackup(): Promise<SetupBootstrapState> {
    return this.request('/backup', {method: 'POST'});
  }

  restoreBackup(id: string): Promise<SetupBootstrapState> {
    return this.request(`/backup/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
    });
  }

  connectLiveSocket(onLiveStrip: (strip: LiveStatusStripState) => void): void {
    if (this.socket) return;
    try {
      const envBase =
        typeof import.meta !== 'undefined' && import.meta.env
          ? (import.meta.env as Record<string, string | undefined>).VITE_AGENT_API_BASE
          : '';
      const base = normalizeWizardApiBase(this.apiBase ?? envBase);
      const socketOpts = {
        path: '/socket.io/',
        withCredentials: true,
        transports: ['websocket', 'polling'],
      };
      this.socket = base ? io(base, socketOpts) : io(socketOpts);
      this.socket.on('setup:live_strip', (strip: LiveStatusStripState) => {
        onLiveStrip(strip);
      });
    } catch {
      // Polling via bootstrap remains functional even if WS fails
    }
  }

  onGlobalLiveState(handler: (payload: unknown) => void): () => void {
    try {
      if (!this.socket) {
        const envBase =
          typeof import.meta !== 'undefined' && import.meta.env
            ? (import.meta.env as Record<string, string | undefined>).VITE_AGENT_API_BASE
            : '';
        const base = normalizeWizardApiBase(this.apiBase ?? envBase);
        const socketOpts = {
          path: '/socket.io/',
          withCredentials: true,
          transports: ['websocket', 'polling'],
        };
        this.socket = base ? io(base, socketOpts) : io(socketOpts);
      }
      this.socket.on('global:live_state', handler);
      return () => {
        this.socket?.off('global:live_state', handler);
      };
    } catch {
      return () => {};
    }
  }

  private async globalRequest<T>(
    subPath: string,
    opts?: {method?: string; body?: unknown}
  ): Promise<T> {
    const method = opts?.method ?? 'GET';
    const headers: Record<string, string> = {
      'X-Requested-With': 'dt-setup-spa',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
      if (this.csrfToken) {
        headers['X-CSRF-Token'] = this.csrfToken;
      }
    }
    const res = await fetch(this.url(`/api/global${subPath}`), {
      method,
      credentials: 'include',
      cache: 'no-store',
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    if (!res.ok) {
      throw new SetupApiError(
        typeof parsed.error === 'string' ? parsed.error : `Request failed (HTTP ${res.status})`,
        res.status
      );
    }
    return parsed as unknown as T;
  }

  getGlobalState<T = unknown>(): Promise<T> {
    return this.globalRequest<T>('/state');
  }

  getGlobalHistory<T = unknown>(limit = 25): Promise<T> {
    return this.globalRequest<T>(`/history?limit=${encodeURIComponent(String(limit))}`);
  }

  inspectGlobalSource<T = unknown>(targetUrl?: string): Promise<T> {
    return this.globalRequest<T>('/inspect', {
      method: 'POST',
      body: targetUrl ? {targetUrl} : {},
    });
  }

  saveGlobalConfig<T = unknown>(payload: Record<string, unknown>): Promise<T> {
    return this.globalRequest<T>('/config', {
      method: 'POST',
      body: payload,
    });
  }

  disconnectGlobalFeed<T = unknown>(): Promise<T> {
    return this.globalRequest<T>('/disconnect', {
      method: 'POST',
      body: {},
    });
  }

  disconnectSocket(): void {
    this.socket?.disconnect();
    this.socket = null;
  }
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
