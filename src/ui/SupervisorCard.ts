import {
  AutoSupervisor,
  DEFAULT_SUPERVISOR_CONFIG,
  type SupervisorConfig,
  type SupervisorEngine,
  type SupervisorStatus,
} from '../engine/supervisor.ts';
import type {SimulationSnapshot} from '../types.ts';
import {escapeHtml} from './formatters.ts';

export interface SupervisorCardController {
  update: (snap: SimulationSnapshot) => void;
  /** Tell the supervisor a live command came from the USER (blocks auto-resume after a user stop). */
  noteUserCommand: (type: 'start' | 'stop' | 'kill') => void;
  dispose: () => void;
}

const STORAGE_KEY = 'hbb.supervisor.config';

const TOGGLES: Array<{key: keyof SupervisorConfig; label: string}> = [
  {key: 'enabled', label: 'Supervisor ON'},
  {key: 'autoReconnect', label: 'Auto-reconnect (ping)'},
  {key: 'pauseOnStale', label: 'Data purana ho to bot roko'},
  {key: 'autoResume', label: 'Data aane par khud dobara Start'},
  {key: 'pauseOnCriticalAnomaly', label: 'Critical anomaly par bot roko'},
];

function loadConfig(): Partial<SupervisorConfig> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Partial<SupervisorConfig>) : {};
  } catch {
    return {};
  }
}

function saveConfig(cfg: SupervisorConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* storage unavailable */
  }
}

const STATE_LABEL: Record<SupervisorStatus['state'], [string, string]> = {
  off: ['OFF', 'ap-idle'],
  watching: ['WATCHING', 'ap-ok'],
  reconnecting: ['RECONNECTING', 'ap-wait'],
  'paused-stale': ['PAUSED · NO DATA', 'ap-blocked'],
  'paused-anomaly': ['PAUSED · ANOMALY', 'ap-blocked'],
};

export function createSupervisorCard(container: HTMLElement, engine: SupervisorEngine): SupervisorCardController {
  const supervisor = new AutoSupervisor(engine, {...DEFAULT_SUPERVISOR_CONFIG, ...loadConfig()});

  container.classList.add('autopilot-card');
  container.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Auto-Supervisor</h2>
        <span class="panel-sub" data-sv="sub">Starting…</span>
      </div>
      <span class="ap-badge" data-sv="badge">—</span>
    </div>
    <p class="ap-verdict" data-sv="headline" role="status" aria-live="polite"></p>
    <details class="sv-settings">
      <summary>Supervisor settings</summary>
      <div class="sv-toggles" data-sv="toggles"></div>
      <label class="sv-num">Kitne second data na aaye to roke
        <input type="number" min="4" max="120" step="1" class="text-input" data-sv="staleSec" />
      </label>
    </details>
    <h3 style="margin-top:12px">Anomalies</h3>
    <ul class="sv-list" data-sv="anoms"></ul>
    <div class="control-cluster" style="margin-top:6px">
      <button type="button" class="btn btn-outline" data-sv="resetBtn">Reset anomaly data</button>
    </div>
    <h3 style="margin-top:12px">Activity</h3>
    <ul class="sv-list sv-events" data-sv="events"></ul>
  `;

  const q = <T extends HTMLElement>(k: string): T => container.querySelector(`[data-sv="${k}"]`) as T;
  const sub = q('sub');
  const badge = q('badge');
  const headline = q('headline');
  const anoms = q('anoms');
  const events = q('events');
  const togglesEl = q('toggles');
  const staleSec = q<HTMLInputElement>('staleSec');

  togglesEl.innerHTML = TOGGLES.map(
    (t) => `<label class="sv-toggle"><input type="checkbox" data-key="${t.key}" /> ${t.label}</label>`,
  ).join('');
  const syncControls = () => {
    togglesEl.querySelectorAll<HTMLInputElement>('input[data-key]').forEach((el) => {
      el.checked = Boolean(supervisor.config[el.dataset.key as keyof SupervisorConfig]);
    });
    staleSec.value = String(supervisor.config.staleStopAfterSec);
  };
  syncControls();

  togglesEl.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    if (!el.dataset.key) return;
    supervisor.setConfig({[el.dataset.key]: el.checked} as Partial<SupervisorConfig>);
    saveConfig(supervisor.config);
    render(supervisor.tick(Date.now()));
  });
  staleSec.addEventListener('change', () => {
    const v = Math.min(120, Math.max(4, Math.round(Number(staleSec.value) || 10)));
    staleSec.value = String(v);
    supervisor.setConfig({staleStopAfterSec: v});
    saveConfig(supervisor.config);
  });
  q<HTMLButtonElement>('resetBtn').addEventListener('click', () => {
    supervisor.resetAnomalies();
    render(supervisor.tick(Date.now()));
  });

  let lastKey = '';
  const render = (st: SupervisorStatus) => {
    const key = JSON.stringify([st.state, st.headline, st.anomalies.map((a) => a.id + a.detail), st.events[0]?.at, st.samples]);
    if (key === lastKey) return;
    lastKey = key;
    const [label, cls] = STATE_LABEL[st.state];
    badge.textContent = label;
    badge.className = `ap-badge ${cls}`;
    headline.textContent = st.headline;
    headline.className = `ap-verdict ${cls}`;
    sub.textContent = `${st.samples} results jaanche · ${st.pings} reconnect pings`;
    anoms.innerHTML = st.anomalies.length
      ? st.anomalies
          .map(
            (a) => `<li class="sv-${a.severity}"><strong>${a.severity === 'critical' ? 'CRITICAL' : 'WARN'}:</strong>
              ${escapeHtml(a.title)}<br /><small>${escapeHtml(a.detail)}</small></li>`,
          )
          .join('')
      : `<li class="sv-ok">Koi gadbad nahi mili${st.samples < 200 ? ' (200+ results ke baad frequency checks shuru honge)' : ''}.</li>`;
    events.innerHTML = st.events
      .slice(0, 12)
      .map(
        (ev) =>
          `<li class="sv-ev-${ev.level}"><span class="mono">${new Date(ev.at).toLocaleTimeString()}</span> ${escapeHtml(ev.text)}</li>`,
      )
      .join('');
  };

  const timer = window.setInterval(() => render(supervisor.tick(Date.now())), 1000);
  render(supervisor.tick(Date.now()));

  return {
    update(snap) {
      supervisor.observe(snap);
    },
    noteUserCommand(type) {
      supervisor.noteUserCommand(type);
    },
    dispose() {
      window.clearInterval(timer);
    },
  };
}
