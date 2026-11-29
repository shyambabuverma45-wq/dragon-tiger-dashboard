import {
  normalizeOrigin,
  type DragonTigerEngine,
} from '../engine/DragonTigerEngine.ts';
import type {AppMode, PlayingCard, SimulationSnapshot} from '../types.ts';
import {renderExposureChart} from '../utils/chartRenderer.ts';

function fmtMoney(val: number, signed = false): string {
  const abs = Math.abs(Math.round(val * 100) / 100);
  const s = `$${abs.toLocaleString('en-US', {maximumFractionDigits: 2})}`;
  if (val < 0) return `-${s}`;
  if (signed && val > 0) return `+${s}`;
  return s;
}

function escapeHtml(raw: string | number): string {
  return String(raw)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderCardHTML(
  card: PlayingCard | null,
  side: 'Dragon' | 'Tiger',
  isWinner: boolean
): string {
  const sideClass = side === 'Dragon' ? 'card-dragon' : 'card-tiger';
  const winClass = isWinner ? 'card-winner' : '';
  if (!card) {
    return `
      <div class="playing-card card-back ${sideClass}">
        <span class="card-side-label">${side.toUpperCase()}</span>
        <span class="card-back-sub">BETTING</span>
      </div>
    `;
  }
  const isRed = card.suit === '♥' || card.suit === '♦';
  return `
    <div class="playing-card card-face ${sideClass} ${winClass} ${isRed ? 'ink-red' : 'ink-dark'}">
      <div class="card-corner">
        <span>${escapeHtml(card.label)}</span>
        <span>${escapeHtml(card.suit)}</span>
      </div>
      <div class="card-center-suit">${escapeHtml(card.suit)}</div>
      <div class="card-footer-tag">${isWinner ? `${side.toUpperCase()} WINS` : side.toUpperCase()}</div>
    </div>
  `;
}

export interface DashboardCallbacks {
  onEnterSimulator: () => void;
  onEnterXR?: () => void;
}

export class DashboardView {
  private root: HTMLElement;
  private engine: DragonTigerEngine;
  private callbacks: DashboardCallbacks;
  private unsubscribe: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private latestSnapshot: SimulationSnapshot | null = null;
  private visible = true;

  private modeSimBtn!: HTMLButtonElement;
  private modeLiveBtn!: HTMLButtonElement;
  private dryRunBadge!: HTMLElement;
  private liveConnBadge!: HTMLElement;
  private roundBadge!: HTMLElement;
  private phaseBadge!: HTMLElement;
  private timerText!: HTMLElement;
  private timerProgress!: HTMLElement;
  private botToggleBtn!: HTMLButtonElement;
  private simToggleBtn!: HTMLButtonElement;
  private killBtn!: HTMLButtonElement;
  private botStatusPill!: HTMLElement;
  private resetLockBtn!: HTMLButtonElement;
  private playerFeedEl!: HTMLElement;
  private haltBanner!: HTMLElement;
  private haltBannerText!: HTMLElement;

  private kpiBalanceVal!: HTMLElement;
  private kpiBalanceSub!: HTMLElement;
  private kpiExposureVal!: HTMLElement;
  private kpiExposureSub!: HTMLElement;
  private kpiDailyPnLVal!: HTMLElement;
  private kpiDailyPnLSub!: HTMLElement;
  private kpiCompareVal!: HTMLElement;
  private kpiCompareSub!: HTMLElement;

  private honestPnlStripEl!: HTMLElement;
  private liveBridgeSection!: HTMLElement;
  private originInput!: HTMLInputElement;
  private originStatusEl!: HTMLElement;
  private liveStatusLineEl!: HTMLElement;
  private manualImportTextarea!: HTMLTextAreaElement;
  private manualImportMsgEl!: HTMLElement;

  private cardsStageEl!: HTMLElement;
  private lastResultBannerEl!: HTMLElement;
  private tableBodyEl!: HTMLElement;
  private chartCanvas!: HTMLCanvasElement;
  private auditBodyEl!: HTMLElement;
  private auditCountEl!: HTMLElement;

  private dragonBetBtn!: HTMLButtonElement;
  private tigerBetBtn!: HTMLButtonElement;
  private tieBetBtn!: HTMLButtonElement;
  private jumpWindowBtn!: HTMLButtonElement;
  private nextPhaseBtn!: HTMLButtonElement;
  private quickSimGroup!: HTMLElement;
  private rngNoticeEl!: HTMLElement;

  // Settings inputs
  private inputStrategy!: HTMLSelectElement;
  private inputPayoutDragon!: HTMLInputElement;
  private inputPayoutTiger!: HTMLInputElement;
  private inputPayoutTie!: HTMLInputElement;
  private inputThreshold!: HTMLInputElement;
  private inputFixedBet!: HTMLInputElement;
  private inputBetStep!: HTMLInputElement;
  private inputMaxBet!: HTMLInputElement;
  private inputMaxBetsPerRound!: HTMLInputElement;
  private inputMaxDailyLoss!: HTMLInputElement;
  private inputLastN!: HTMLInputElement;
  private inputMinBalance!: HTMLInputElement;
  private inputTieRefund!: HTMLInputElement;
  private inputTieOnEqual!: HTMLInputElement;
  private inputTieBetAmount!: HTMLInputElement;
  private inputMaxTieBet!: HTMLInputElement;

  private floatingReturnBtn!: HTMLButtonElement;
  private xrBtn!: HTMLButtonElement;

  constructor(
    root: HTMLElement,
    engine: DragonTigerEngine,
    callbacks: DashboardCallbacks
  ) {
    this.root = root;
    this.engine = engine;
    this.callbacks = callbacks;

    this.buildDOM();
    this.wireEvents();
    this.unsubscribe = this.engine.subscribe((snap) => this.render(snap));
  }

  private buildDOM(): void {
    this.root.innerHTML = `
      <div class="dash-shell">
        <header class="dash-header">
          <div class="header-brand">
            <div class="brand-title-row">
              <h1>Dragon Tiger · House Exposure Bot</h1>
              <div class="mode-switch" role="group" aria-label="Operating mode">
                <button type="button" class="mode-pill is-active" data-ref="modeSimBtn">Simulation</button>
                <button type="button" class="mode-pill" data-ref="modeLiveBtn">Live</button>
              </div>
              <span class="dry-run-badge hidden" data-ref="dryRunBadge">DRY-RUN</span>
              <span class="conn-badge hidden" data-ref="liveConnBadge">Awaiting feed</span>
            </div>
            <p class="brand-sub">Strategy-parity hedging desk, bot bankroll controller &amp; origin-verified Live bridge</p>
          </div>
          <div class="header-actions">
            <div class="round-clock-pill">
              <span class="round-badge" data-ref="roundBadge">Round #1</span>
              <span class="phase-badge" data-ref="phaseBadge">BETTING</span>
              <span class="timer-val" data-ref="timerText">30s</span>
            </div>
            <button type="button" class="btn btn-accent" data-ref="enterSimBtn">3D / XR View</button>
            <button type="button" class="btn btn-outline hidden" data-ref="enterXrBtn">Enter XR</button>
          </div>
        </header>

        <div class="timer-bar-track">
          <div class="timer-bar-fill" data-ref="timerProgress"></div>
        </div>

        <div class="halt-banner hidden" data-ref="haltBanner">
          <div data-ref="haltBannerText">Safety Circuit Breaker Triggered.</div>
          <button type="button" class="btn btn-danger-outline" data-ref="resetLockBannerBtn">Reset Risk Lock</button>
        </div>

        <section class="control-strip">
          <div class="control-group">
            <button type="button" class="btn btn-kill" data-ref="killBtn">KILL BOT</button>
            <button type="button" class="toggle-btn" data-ref="botToggleBtn">
              <span class="toggle-dot"></span>
              <span>Bot Running</span>
            </button>
            <span class="status-pill" data-ref="botStatusPill">ARMED</span>
            <button type="button" class="btn btn-xs btn-outline hidden" data-ref="resetLockBtn">Unlock / Reset</button>
          </div>

          <div class="control-group" data-ref="quickSimGroup">
            <button type="button" class="toggle-btn" data-ref="simToggleBtn">
              <span class="toggle-dot"></span>
              <span>Simulate Players</span>
            </button>
            <span class="feed-text" data-ref="playerFeedEl">Waiting for bets...</span>
          </div>

          <div class="control-group quick-actions">
            <button type="button" class="btn btn-xs btn-dragon" data-ref="dragonBetBtn">+$500 Dragon</button>
            <button type="button" class="btn btn-xs btn-tiger" data-ref="tigerBetBtn">+$500 Tiger</button>
            <button type="button" class="btn btn-xs btn-tie" data-ref="tieBetBtn">+$200 Tie</button>
            <button type="button" class="btn btn-xs btn-outline" data-ref="jumpWindowBtn">Last Ns</button>
            <button type="button" class="btn btn-xs btn-outline" data-ref="nextPhaseBtn">Settle Now</button>
            <button type="button" class="btn btn-xs btn-ghost" data-ref="resetAllBtn">Reset</button>
          </div>
        </section>

        <section class="kpi-grid">
          <div class="kpi-card">
            <span class="kpi-label">Bot Bankroll</span>
            <strong class="kpi-value text-cyan" data-ref="kpiBalanceVal">$10,000</strong>
            <span class="kpi-sub" data-ref="kpiBalanceSub">Min $500 · Round $0 / $1,200</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">Exposure Gap &amp; Next Planned Bet</span>
            <strong class="kpi-value" data-ref="kpiExposureVal">$0</strong>
            <span class="kpi-sub" data-ref="kpiExposureSub">Next planned: Skip</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">Net House P&amp;L (Players Only)</span>
            <strong class="kpi-value" data-ref="kpiDailyPnLVal">$0</strong>
            <span class="kpi-sub" data-ref="kpiDailyPnLSub">Daily Loss Used: $0 / $2,500</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">Table P&amp;L vs Bot Account P&amp;L</span>
            <strong class="kpi-value" data-ref="kpiCompareVal">$0 / $0</strong>
            <span class="kpi-sub" data-ref="kpiCompareSub">Exposure w/o Bot: $0 vs w/ Bot: $0</span>
          </div>
        </section>

        <section class="honest-pnl-strip" data-ref="honestPnlStripEl">
          <span>Honest P&amp;L comparison will populate as rounds settle.</span>
        </section>

        <section class="panel-card panel-live-bridge hidden" data-ref="liveBridgeSection">
          <div class="panel-head">
            <h2>Live Userscript Bridge &amp; Manual Feed Import</h2>
            <span class="formula-hint" data-ref="liveStatusLineEl">Configure exact Game site origin (no credentials stored)</span>
          </div>
          <div class="bridge-grid">
            <div class="bridge-col">
              <h3>Feed A · Origin-Verified postMessage Bridge (source: 'HBB')</h3>
              <div class="origin-row">
                <input
                  type="url"
                  class="text-input"
                  placeholder="https://game-site.example.com"
                  data-ref="originInput"
                  aria-label="Game site origin"
                />
                <button type="button" class="btn btn-accent" data-ref="setOriginBtn">Lock Origin</button>
              </div>
              <div class="origin-status" data-ref="originStatusEl">
                Origin not locked. Incoming postMessage events are ignored until a valid http(s) origin is set. Userscript embeds this dashboard or opens it via &ldquo;Open in new tab&rdquo; if CSP blocks iframes.
              </div>
              <div class="bridge-cmds">
                <button type="button" class="btn btn-xs btn-tie" data-ref="cmdStartBtn">Send START</button>
                <button type="button" class="btn btn-xs btn-outline" data-ref="cmdStopBtn">Send STOP</button>
                <button type="button" class="btn btn-xs btn-accent" data-ref="cmdSettingsBtn">Push Whitelisted Settings</button>
                <button type="button" class="btn btn-xs btn-kill" data-ref="cmdKillBtn">Send KILL</button>
              </div>
            </div>
            <div class="bridge-col">
              <h3>Feed B · Manual State JSON or Userscript CSV Import</h3>
              <textarea
                class="import-textarea"
                rows="3"
                placeholder='Paste state JSON {"timer":6,"balance":9500,"dragonTotal":1200,"tigerTotal":400,"tieTotal":50,"dryRun":true} or userscript CSV (time,roundId,side,amount,reason,totalsBefore,verification)'
                data-ref="manualImportTextarea"
                aria-label="Manual state JSON or CSV import"
              ></textarea>
              <div class="import-actions">
                <button type="button" class="btn btn-xs btn-outline" data-ref="importBtn">Import JSON / CSV</button>
                <span class="import-msg" data-ref="manualImportMsgEl"></span>
              </div>
            </div>
          </div>
        </section>

        <main class="main-grid">
          <section class="panel-card panel-live">
            <div class="panel-head">
              <h2>Live Dragon Tiger Table</h2>
              <span class="formula-hint">House P&amp;L = Total Stake − Winner Return</span>
            </div>

            <div class="cards-arena">
              <div class="cards-stage" data-ref="cardsStageEl"></div>
              <div class="result-banner" data-ref="lastResultBannerEl">
                Betting window open — place or simulate bets before cards deal.
              </div>
            </div>

            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Side</th>
                    <th>Payout</th>
                    <th>Player Stake</th>
                    <th>Bot Stake</th>
                    <th>Total Stake</th>
                    <th>House P&amp;L if Wins</th>
                  </tr>
                </thead>
                <tbody data-ref="tableBodyEl"></tbody>
              </table>
            </div>

            <div class="rng-notice" data-ref="rngNoticeEl">
              <span class="rng-icon">RNG</span>
              <div>
                <strong>Provably Independent Fair RNG:</strong> Every round outcome is drawn via <code>crypto.getRandomValues()</code> uniform card comparison, completely independent of player stakes, bot bets, or house P&amp;L.
              </div>
            </div>
          </section>

          <section class="panel-card panel-chart">
            <div class="panel-head">
              <h2>Exposure Per Round</h2>
              <span class="formula-hint">Pre-Bot Peak vs Final / Hedged Exposure</span>
            </div>
            <div class="chart-box">
              <canvas data-ref="chartCanvas"></canvas>
            </div>
          </section>

          <section class="panel-card panel-settings">
            <div class="panel-head">
              <h2>Strategy, Multipliers &amp; Safety Limits</h2>
              <span class="formula-hint">Shared with decideBet() &amp; Live bridge</span>
            </div>
            <div class="settings-grid">
              <div class="settings-section">
                <h3>Payout Multipliers (Total Return) &amp; Strategy</h3>
                <div class="fields-grid-4">
                  <label class="field">
                    <span>Strategy</span>
                    <select data-ref="inputStrategy">
                      <option value="lowest">lowest</option>
                      <option value="exposure">exposure</option>
                    </select>
                  </label>
                  <label class="field">
                    <span>Dragon (x)</span>
                    <input type="number" step="0.05" min="1.05" data-ref="inputPayoutDragon" />
                  </label>
                  <label class="field">
                    <span>Tiger (x)</span>
                    <input type="number" step="0.05" min="1.05" data-ref="inputPayoutTiger" />
                  </label>
                  <label class="field">
                    <span>Tie (x)</span>
                    <input type="number" step="0.5" min="1.5" data-ref="inputPayoutTie" />
                  </label>
                </div>
              </div>

              <div class="settings-section">
                <h3>Safety Limits &amp; Sizing Controls</h3>
                <div class="fields-grid-3">
                  <label class="field">
                    <span>Threshold ($)</span>
                    <input type="number" step="25" min="0" data-ref="inputThreshold" />
                  </label>
                  <label class="field">
                    <span>Fixed Bet (0 = gap)</span>
                    <input type="number" step="25" min="0" data-ref="inputFixedBet" />
                  </label>
                  <label class="field">
                    <span>Bet Step ($)</span>
                    <input type="number" step="1" min="1" data-ref="inputBetStep" />
                  </label>
                  <label class="field">
                    <span>Max Bet / Round ($)</span>
                    <input type="number" step="50" min="0" data-ref="inputMaxBet" />
                  </label>
                  <label class="field">
                    <span>Max Bets / Round</span>
                    <input type="number" step="1" min="1" max="10" data-ref="inputMaxBetsPerRound" />
                  </label>
                  <label class="field">
                    <span>Last N Seconds</span>
                    <input type="number" step="1" min="1" max="30" data-ref="inputLastN" />
                  </label>
                  <label class="field">
                    <span>Min Balance ($)</span>
                    <input type="number" step="50" min="0" data-ref="inputMinBalance" />
                  </label>
                  <label class="field">
                    <span>Max Daily Loss ($)</span>
                    <input type="number" step="100" min="1" data-ref="inputMaxDailyLoss" />
                  </label>
                  <label class="field">
                    <span>DT Tie Refund (0..1)</span>
                    <input type="number" step="0.1" min="0" max="1" data-ref="inputTieRefund" />
                  </label>
                </div>
              </div>

              <div class="settings-section">
                <h3>Equal-Totals Tie Rule (Optional)</h3>
                <div class="fields-grid-3 align-center">
                  <label class="checkbox-field">
                    <input type="checkbox" data-ref="inputTieOnEqual" />
                    <span>Bet Tie if D == T</span>
                  </label>
                  <label class="field">
                    <span>Tie Bet Amount ($)</span>
                    <input type="number" step="10" min="0" data-ref="inputTieBetAmount" />
                  </label>
                  <label class="field">
                    <span>Max Tie Bet ($)</span>
                    <input type="number" step="25" min="0" data-ref="inputMaxTieBet" />
                  </label>
                </div>
              </div>
            </div>
          </section>

          <section class="panel-card panel-audit">
            <div class="panel-head">
              <h2>Bot Audit Log</h2>
              <span class="formula-hint" data-ref="auditCountEl">0 bets logged</span>
            </div>
            <div class="table-wrap audit-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Round</th>
                    <th>Side</th>
                    <th>Amount</th>
                    <th>Exp Before</th>
                    <th>Exp After</th>
                    <th>Reason</th>
                    <th>Verify</th>
                  </tr>
                </thead>
                <tbody data-ref="auditBodyEl"></tbody>
              </table>
            </div>
          </section>
        </main>
      </div>
    `;

    this.floatingReturnBtn = document.createElement('button');
    this.floatingReturnBtn.type = 'button';
    this.floatingReturnBtn.className = 'floating-return-btn hidden';
    this.floatingReturnBtn.textContent = '2D Dashboard';
    document.body.appendChild(this.floatingReturnBtn);

    const q = <T extends HTMLElement>(ref: string): T =>
      this.root.querySelector(`[data-ref="${ref}"]`) as T;

    this.modeSimBtn = q<HTMLButtonElement>('modeSimBtn');
    this.modeLiveBtn = q<HTMLButtonElement>('modeLiveBtn');
    this.dryRunBadge = q('dryRunBadge');
    this.liveConnBadge = q('liveConnBadge');
    this.roundBadge = q('roundBadge');
    this.phaseBadge = q('phaseBadge');
    this.timerText = q('timerText');
    this.timerProgress = q('timerProgress');
    this.botToggleBtn = q<HTMLButtonElement>('botToggleBtn');
    this.simToggleBtn = q<HTMLButtonElement>('simToggleBtn');
    this.killBtn = q<HTMLButtonElement>('killBtn');
    this.botStatusPill = q('botStatusPill');
    this.resetLockBtn = q<HTMLButtonElement>('resetLockBtn');
    this.playerFeedEl = q('playerFeedEl');
    this.haltBanner = q('haltBanner');
    this.haltBannerText = q('haltBannerText');

    this.kpiBalanceVal = q('kpiBalanceVal');
    this.kpiBalanceSub = q('kpiBalanceSub');
    this.kpiExposureVal = q('kpiExposureVal');
    this.kpiExposureSub = q('kpiExposureSub');
    this.kpiDailyPnLVal = q('kpiDailyPnLVal');
    this.kpiDailyPnLSub = q('kpiDailyPnLSub');
    this.kpiCompareVal = q('kpiCompareVal');
    this.kpiCompareSub = q('kpiCompareSub');

    this.honestPnlStripEl = q('honestPnlStripEl');
    this.liveBridgeSection = q('liveBridgeSection');
    this.originInput = q<HTMLInputElement>('originInput');
    this.originStatusEl = q('originStatusEl');
    this.liveStatusLineEl = q('liveStatusLineEl');
    this.manualImportTextarea = q<HTMLTextAreaElement>('manualImportTextarea');
    this.manualImportMsgEl = q('manualImportMsgEl');

    this.cardsStageEl = q('cardsStageEl');
    this.lastResultBannerEl = q('lastResultBannerEl');
    this.tableBodyEl = q('tableBodyEl');
    this.chartCanvas = q<HTMLCanvasElement>('chartCanvas');
    this.auditBodyEl = q('auditBodyEl');
    this.auditCountEl = q('auditCountEl');

    this.dragonBetBtn = q<HTMLButtonElement>('dragonBetBtn');
    this.tigerBetBtn = q<HTMLButtonElement>('tigerBetBtn');
    this.tieBetBtn = q<HTMLButtonElement>('tieBetBtn');
    this.jumpWindowBtn = q<HTMLButtonElement>('jumpWindowBtn');
    this.nextPhaseBtn = q<HTMLButtonElement>('nextPhaseBtn');
    this.quickSimGroup = q('quickSimGroup');
    this.rngNoticeEl = q('rngNoticeEl');

    this.inputStrategy = q<HTMLSelectElement>('inputStrategy');
    this.inputPayoutDragon = q<HTMLInputElement>('inputPayoutDragon');
    this.inputPayoutTiger = q<HTMLInputElement>('inputPayoutTiger');
    this.inputPayoutTie = q<HTMLInputElement>('inputPayoutTie');
    this.inputThreshold = q<HTMLInputElement>('inputThreshold');
    this.inputFixedBet = q<HTMLInputElement>('inputFixedBet');
    this.inputBetStep = q<HTMLInputElement>('inputBetStep');
    this.inputMaxBet = q<HTMLInputElement>('inputMaxBet');
    this.inputMaxBetsPerRound = q<HTMLInputElement>('inputMaxBetsPerRound');
    this.inputMaxDailyLoss = q<HTMLInputElement>('inputMaxDailyLoss');
    this.inputLastN = q<HTMLInputElement>('inputLastN');
    this.inputMinBalance = q<HTMLInputElement>('inputMinBalance');
    this.inputTieRefund = q<HTMLInputElement>('inputTieRefund');
    this.inputTieOnEqual = q<HTMLInputElement>('inputTieOnEqual');
    this.inputTieBetAmount = q<HTMLInputElement>('inputTieBetAmount');
    this.inputMaxTieBet = q<HTMLInputElement>('inputMaxTieBet');

    this.xrBtn = q<HTMLButtonElement>('enterXrBtn');
  }

  private wireEvents(): void {
    const q = (ref: string) => this.root.querySelector(`[data-ref="${ref}"]`);

    const switchMode = (mode: AppMode) => this.engine.setMode(mode);
    this.modeSimBtn.addEventListener('click', () => switchMode('SIMULATION'));
    this.modeLiveBtn.addEventListener('click', () => switchMode('LIVE'));

    this.killBtn.addEventListener('click', () => this.engine.killBot());
    this.botToggleBtn.addEventListener('click', () => this.engine.toggleBot());
    this.simToggleBtn.addEventListener('click', () =>
      this.engine.toggleSimulatePlayers()
    );
    this.resetLockBtn.addEventListener('click', () =>
      this.engine.resetDailyRisk()
    );
    q('resetLockBannerBtn')?.addEventListener('click', () =>
      this.engine.resetDailyRisk()
    );

    this.dragonBetBtn.addEventListener('click', () =>
      this.engine.placeManualPlayerBet('Dragon', 500)
    );
    this.tigerBetBtn.addEventListener('click', () =>
      this.engine.placeManualPlayerBet('Tiger', 500)
    );
    this.tieBetBtn.addEventListener('click', () =>
      this.engine.placeManualPlayerBet('Tie', 200)
    );
    this.jumpWindowBtn.addEventListener('click', () =>
      this.engine.jumpToBotWindow()
    );
    this.nextPhaseBtn.addEventListener('click', () =>
      this.engine.forceNextPhase()
    );
    q('resetAllBtn')?.addEventListener('click', () =>
      this.engine.resetSimulation()
    );

    // Live bridge actions
    const lockOrigin = () => {
      const normalized = normalizeOrigin(this.originInput.value);
      const ok = this.engine.setLiveOrigin(this.originInput.value);
      if (ok) {
        this.originInput.value = normalized;
        this.originStatusEl.textContent = `Origin locked to ${normalized}. Listening for source: 'HBB'.`;
        this.originStatusEl.className = 'origin-status text-green';
      } else {
        this.originStatusEl.textContent =
          'Invalid origin. Enter a full http:// or https:// origin (no wildcard *).';
        this.originStatusEl.className = 'origin-status text-red';
      }
    };
    q('setOriginBtn')?.addEventListener('click', lockOrigin);
    this.originInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        lockOrigin();
      }
    });

    q('cmdStartBtn')?.addEventListener('click', () => {
      const sent = this.engine.sendLiveCommand('start');
      this.manualImportMsgEl.textContent = sent
        ? 'Sent START to userscript.'
        : 'No connected userscript window yet.';
    });
    q('cmdStopBtn')?.addEventListener('click', () => {
      const sent = this.engine.sendLiveCommand('stop');
      this.manualImportMsgEl.textContent = sent
        ? 'Sent STOP to userscript.'
        : 'No connected userscript window yet.';
    });
    q('cmdSettingsBtn')?.addEventListener('click', () => {
      const sent = this.engine.sendLiveSettings();
      this.manualImportMsgEl.textContent = sent
        ? 'Pushed whitelisted settings to userscript.'
        : 'No connected userscript window yet.';
    });
    q('cmdKillBtn')?.addEventListener('click', () => {
      this.engine.killBot();
      this.manualImportMsgEl.textContent = 'KILL issued.';
    });

    q('importBtn')?.addEventListener('click', () => {
      const res = this.engine.importManualData(this.manualImportTextarea.value);
      this.manualImportMsgEl.textContent = res.message;
      this.manualImportMsgEl.className = `import-msg ${res.ok ? 'text-green' : 'text-red'}`;
    });

    q('enterSimBtn')?.addEventListener('click', () => {
      this.setVisible(false);
      this.callbacks.onEnterSimulator();
    });

    this.xrBtn.addEventListener('click', () => {
      this.callbacks.onEnterXR?.();
    });

    this.floatingReturnBtn.addEventListener('click', () => {
      this.setVisible(true);
    });

    const bindNumericInput = (
      el: HTMLInputElement,
      onValid: (val: number) => void
    ) => {
      const handle = () => {
        if (el.value.trim() === '') return;
        const val = Number(el.value);
        if (Number.isFinite(val)) onValid(val);
      };
      el.addEventListener('change', handle);
      el.addEventListener('input', handle);
    };

    this.inputStrategy.addEventListener('change', () => {
      const val =
        this.inputStrategy.value === 'exposure' ? 'exposure' : 'lowest';
      this.engine.updateSafety({strategy: val});
    });

    bindNumericInput(this.inputPayoutDragon, (v) =>
      this.engine.updatePayouts({Dragon: v})
    );
    bindNumericInput(this.inputPayoutTiger, (v) =>
      this.engine.updatePayouts({Tiger: v})
    );
    bindNumericInput(this.inputPayoutTie, (v) =>
      this.engine.updatePayouts({Tie: v})
    );
    bindNumericInput(this.inputThreshold, (v) =>
      this.engine.updateSafety({threshold: v})
    );
    bindNumericInput(this.inputFixedBet, (v) =>
      this.engine.updateSafety({fixedBet: v})
    );
    bindNumericInput(this.inputBetStep, (v) =>
      this.engine.updateSafety({betStep: v})
    );
    bindNumericInput(this.inputMaxBet, (v) =>
      this.engine.updateSafety({maxBetPerRound: v})
    );
    bindNumericInput(this.inputMaxBetsPerRound, (v) =>
      this.engine.updateSafety({maxBetsPerRound: v})
    );
    bindNumericInput(this.inputMaxDailyLoss, (v) =>
      this.engine.updateSafety({maxDailyLoss: v})
    );
    bindNumericInput(this.inputLastN, (v) =>
      this.engine.updateSafety({lastNSeconds: v})
    );
    bindNumericInput(this.inputMinBalance, (v) =>
      this.engine.updateSafety({minBalance: v})
    );
    bindNumericInput(this.inputTieRefund, (v) =>
      this.engine.updateSafety({dtTieRefund: v})
    );
    this.inputTieOnEqual.addEventListener('change', () => {
      this.engine.updateSafety({tieBetOnEqual: this.inputTieOnEqual.checked});
    });
    bindNumericInput(this.inputTieBetAmount, (v) =>
      this.engine.updateSafety({tieBetAmount: v})
    );
    bindNumericInput(this.inputMaxTieBet, (v) =>
      this.engine.updateSafety({maxTieBet: v})
    );

    this.resizeObserver = new ResizeObserver(() => {
      if (this.latestSnapshot && this.visible) {
        this.drawChart(this.latestSnapshot);
      }
    });
    this.resizeObserver.observe(this.chartCanvas);
  }

  setXRSupported(supported: boolean): void {
    this.xrBtn.classList.toggle('hidden', !supported);
  }

  setXRBusy(busy: boolean): void {
    this.xrBtn.disabled = busy;
    this.xrBtn.textContent = busy ? 'Entering XR…' : 'Enter XR';
  }

  setVisible(visible: boolean, showReturnPill = true): void {
    this.visible = visible;
    this.root.classList.toggle('hidden', !visible);
    this.floatingReturnBtn.classList.toggle('hidden', visible || !showReturnPill);
    if (visible && this.latestSnapshot) {
      this.drawChart(this.latestSnapshot);
    }
  }

  private drawChart(s: SimulationSnapshot): void {
    const rect = this.chartCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    renderExposureChart(
      this.chartCanvas,
      s.exposureHistory,
      {
        roundId: s.roundId,
        peakExposure: s.peakExposureThisRound,
        currentExposure: s.currentExposure,
      },
      s.settings.safety.threshold,
      rect.width,
      rect.height
    );
  }

  private syncInputValue(el: HTMLInputElement, val: number): void {
    if (document.activeElement === el) return;
    const str = String(val);
    if (el.value !== str) el.value = str;
  }

  private render(s: SimulationSnapshot): void {
    this.latestSnapshot = s;
    const isLive = s.mode === 'LIVE';
    const sec = Math.ceil(s.timeRemaining);
    const inBotWindow =
      s.phase === 'BETTING' && s.timeRemaining <= s.settings.safety.lastNSeconds;

    // Mode Switch & Badges
    this.modeSimBtn.classList.toggle('is-active', !isLive);
    this.modeLiveBtn.classList.toggle('is-active', isLive);
    this.liveBridgeSection.classList.toggle('hidden', !isLive);
    this.dryRunBadge.classList.toggle('hidden', !(isLive && s.live.dryRun));
    this.liveConnBadge.classList.toggle('hidden', !isLive);

    if (isLive) {
      if (s.live.lastMessageAt === null) {
        this.liveConnBadge.textContent = s.live.originValid
          ? `Waiting for ${s.live.origin}`
          : 'Origin not set';
        this.liveConnBadge.className = 'conn-badge conn-idle';
      } else if (s.live.stale) {
        this.liveConnBadge.textContent = `STALE (${s.live.lastMessageAgeSec}s ago)`;
        this.liveConnBadge.className = 'conn-badge conn-stale';
      } else {
        this.liveConnBadge.textContent = `LIVE · ${s.live.lastMessageAgeSec}s ago`;
        this.liveConnBadge.className = 'conn-badge conn-ok';
      }
      this.liveStatusLineEl.textContent = s.live.externalStatusText;
    }

    // Header & Clock
    this.roundBadge.textContent = `Round #${s.roundId}`;
    this.phaseBadge.textContent = isLive ? 'LIVE FEED' : s.phase;
    this.phaseBadge.className = `phase-badge ${
      s.phase === 'BETTING'
        ? inBotWindow
          ? 'phase-window'
          : 'phase-betting'
        : 'phase-result'
    }`;
    this.timerText.textContent = `${sec}s`;
    this.timerText.className = `timer-val ${inBotWindow ? 'timer-urgent' : ''}`;

    const pct = Math.max(
      0,
      Math.min(100, (s.timeRemaining / Math.max(1, s.phaseDuration)) * 100)
    );
    this.timerProgress.style.width = `${pct}%`;
    this.timerProgress.className = `timer-bar-fill ${
      s.phase === 'RESULT'
        ? 'fill-result'
        : inBotWindow
          ? 'fill-window'
          : 'fill-betting'
    }`;

    // Halt / Kill Banners
    const isHalted =
      s.dailyLossLimitHit || s.lowBalanceHalted || s.killEngaged;
    this.haltBanner.classList.toggle('hidden', !isHalted);
    if (s.killEngaged) {
      this.haltBannerText.textContent =
        'EMERGENCY KILL ENGAGED — Bot execution stopped. Click Reset Risk Lock to re-arm.';
    } else if (s.lowBalanceHalted) {
      this.haltBannerText.textContent = `LOW BALANCE HALT — Bot bankroll (${fmtMoney(s.botBalance)}) reached minBalance (${fmtMoney(s.settings.safety.minBalance)}).`;
    } else if (s.dailyLossLimitHit) {
      this.haltBannerText.textContent = `DAILY LOSS LIMIT HIT — Daily loss (${fmtMoney(s.dailyLossUsed)}) reached Max Daily Loss (${fmtMoney(s.settings.safety.maxDailyLoss)}).`;
    }

    this.resetLockBtn.classList.toggle('hidden', !isHalted);
    this.botToggleBtn.classList.toggle('is-on', s.botEnabled);
    this.botToggleBtn.disabled = s.dailyLossLimitHit || s.lowBalanceHalted;
    this.botStatusPill.textContent = s.botStatusText;
    this.botStatusPill.className = `status-pill pill-${s.botStatusKind}`;

    this.simToggleBtn.classList.toggle('is-on', s.simulatePlayers && !isLive);
    this.simToggleBtn.disabled = isLive;
    this.quickSimGroup.classList.toggle('is-disabled', isLive);
    this.playerFeedEl.textContent = isLive
      ? `External feed active (${s.live.messageCount} msgs)`
      : s.lastPlayerBetFeed;

    const simBettingOpen = !isLive && s.phase === 'BETTING';
    this.dragonBetBtn.disabled = !simBettingOpen;
    this.tigerBetBtn.disabled = !simBettingOpen;
    this.tieBetBtn.disabled = !simBettingOpen;
    this.jumpWindowBtn.disabled =
      !simBettingOpen || s.timeRemaining <= s.settings.safety.lastNSeconds;
    this.nextPhaseBtn.disabled = isLive;
    this.nextPhaseBtn.textContent =
      s.phase === 'BETTING' ? 'Settle Now' : 'Next Round';

    // KPI Cards
    this.kpiBalanceVal.textContent = fmtMoney(s.botBalance);
    this.kpiBalanceVal.className = `kpi-value ${
      s.lowBalanceHalted ? 'text-red' : 'text-cyan'
    }`;
    this.kpiBalanceSub.textContent = `Min ${fmtMoney(s.settings.safety.minBalance)} · Round ${fmtMoney(s.botBetThisRound)} / ${fmtMoney(s.settings.safety.maxBetPerRound)} (${s.botBetsCountThisRound}/${s.settings.safety.maxBetsPerRound} bets)`;

    const overThreshold = s.currentExposure > s.settings.safety.threshold;
    this.kpiExposureVal.textContent = fmtMoney(s.currentExposure);
    this.kpiExposureVal.className = `kpi-value ${
      overThreshold ? 'text-amber' : 'text-green'
    }`;
    this.kpiExposureSub.textContent = s.plannedBet
      ? `Next Planned: ${s.plannedBet.side} ${fmtMoney(s.plannedBet.amount)} (${s.plannedBet.reason})`
      : 'Next Planned: Skip (balanced or capped)';

    this.kpiDailyPnLVal.textContent = fmtMoney(s.dailyPlayersOnlyPnL, true);
    this.kpiDailyPnLVal.className = `kpi-value ${
      s.dailyPlayersOnlyPnL >= 0 ? 'text-green' : 'text-red'
    }`;
    this.kpiDailyPnLSub.textContent = `Loss Used: ${fmtMoney(s.dailyLossUsed)} / ${fmtMoney(s.settings.safety.maxDailyLoss)}`;

    this.kpiCompareVal.textContent = `${fmtMoney(s.dailyTablePnL, true)} / ${fmtMoney(s.dailyHouseAccountPnL, true)}`;
    this.kpiCompareSub.textContent = `Cum Exp w/o Bot ${fmtMoney(s.cumulativeExposureWithoutBot)} vs w/ Bot ${fmtMoney(s.cumulativeExposureWithBot)}`;

    // Honest P&L Strip
    if (s.lastResult) {
      const r = s.lastResult;
      const saved = r.exposureWithoutBot - r.exposureWithBot;
      this.honestPnlStripEl.innerHTML = `
        <div class="honest-row">
          <span><b>Last Round #${r.roundId} (${r.winner}):</b> Players-Only Net <b class="${r.playersOnlyPnL >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(r.playersOnlyPnL, true)}</b> · Table Book <b class="${r.tablePnL >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(r.tablePnL, true)}</b> · Bot Acct <b class="${r.houseAccountPnL >= 0 ? 'text-cyan' : 'text-red'}">${fmtMoney(r.houseAccountPnL, true)}</b></span>
          <span><b>With vs Without Bot:</b> Exposure <b>${fmtMoney(r.exposureWithoutBot)}</b> → <b class="text-green">${fmtMoney(r.exposureWithBot)}</b> (${saved >= 0 ? `−${fmtMoney(saved)} reduced` : `+${fmtMoney(-saved)}`})</span>
        </div>
        <div class="honest-note">Note: Bot bets are internal to the house account (so Players-Only Net = Table P&amp;L + Bot Account P&amp;L) unless the real platform accounts the House Account separately.</div>
      `;
    } else {
      this.honestPnlStripEl.innerHTML = `
        <div class="honest-row">
          <span><b>Honest P&amp;L Tracker:</b> Cumulative Players-Only Net <b class="${s.dailyPlayersOnlyPnL >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(s.dailyPlayersOnlyPnL, true)}</b> · Table Book <b>${fmtMoney(s.dailyTablePnL, true)}</b> · Bot Acct <b>${fmtMoney(s.dailyHouseAccountPnL, true)}</b></span>
        </div>
        <div class="honest-note">Note: Bot bets are internal to the house account unless the real platform accounts them separately.</div>
      `;
    }

    // Cards Stage
    if (isLive) {
      this.cardsStageEl.innerHTML =
        renderCardHTML(null, 'Dragon', false) +
        `<div class="vs-badge">LIVE</div>` +
        renderCardHTML(null, 'Tiger', false);
      this.lastResultBannerEl.textContent = `Live feed active · Strategy: ${s.settings.safety.strategy} · Pool: ${fmtMoney(s.totalTableStake)}`;
      this.rngNoticeEl.classList.add('hidden');
    } else {
      this.rngNoticeEl.classList.remove('hidden');
      if (s.phase === 'RESULT' && s.lastResult) {
        const r = s.lastResult;
        this.cardsStageEl.innerHTML =
          renderCardHTML(r.dragonCard, 'Dragon', r.winner === 'Dragon') +
          `<div class="vs-badge ${r.winner === 'Tie' ? 'vs-tie' : ''}">${r.winner === 'Tie' ? 'TIE' : 'VS'}</div>` +
          renderCardHTML(r.tigerCard, 'Tiger', r.winner === 'Tiger');

        this.lastResultBannerEl.innerHTML = `
          <strong>Round #${r.roundId} Result: ${r.winner.toUpperCase()} WINS (${r.payoutMultiplier}x)</strong>
          <span>Players-Only Net: <b class="${r.playersOnlyPnL >= 0 ? 'text-green' : 'text-red'}">${fmtMoney(r.playersOnlyPnL, true)}</b> · Table: <b>${fmtMoney(r.tablePnL, true)}</b> · Bot: <b>${fmtMoney(r.houseAccountPnL, true)}</b> · RNG #${r.rngNonce}</span>
        `;
      } else {
        this.cardsStageEl.innerHTML =
          renderCardHTML(null, 'Dragon', false) +
          `<div class="vs-badge">VS</div>` +
          renderCardHTML(null, 'Tiger', false);
        this.lastResultBannerEl.textContent = s.lastResult
          ? `Prev Round #${s.lastResult.roundId}: ${s.lastResult.winner} (${s.lastResult.dragonCard.label}${s.lastResult.dragonCard.suit} vs ${s.lastResult.tigerCard.label}${s.lastResult.tigerCard.suit})`
          : 'Betting open — bot evaluates decideBet() in the last N seconds.';
      }
    }

    // Live Table
    this.tableBodyEl.innerHTML = s.rows
      .map((row) => {
        const sideLower = row.side.toLowerCase();
        const isWinner =
          !isLive && s.phase === 'RESULT' && s.lastResult?.winner === row.side;
        const pnlClass = row.housePnLIfWins >= 0 ? 'text-green' : 'text-red';
        return `
          <tr class="${isWinner ? 'row-winner' : ''}">
            <td><span class="side-tag tag-${sideLower}">${row.side}</span></td>
            <td class="mono">${row.payout}x</td>
            <td class="mono">${fmtMoney(row.playerStake)}</td>
            <td class="mono ${row.botStake > 0 ? 'text-cyan' : 'text-muted'}">${fmtMoney(row.botStake)}</td>
            <td class="mono strong">${fmtMoney(row.totalStake)}</td>
            <td class="mono strong ${pnlClass}">${fmtMoney(row.housePnLIfWins, true)}</td>
          </tr>
        `;
      })
      .join('');

    // Settings Inputs
    if (document.activeElement !== this.inputStrategy) {
      this.inputStrategy.value = s.settings.safety.strategy;
    }
    this.syncInputValue(this.inputPayoutDragon, s.settings.payouts.Dragon);
    this.syncInputValue(this.inputPayoutTiger, s.settings.payouts.Tiger);
    this.syncInputValue(this.inputPayoutTie, s.settings.payouts.Tie);
    this.syncInputValue(this.inputThreshold, s.settings.safety.threshold);
    this.syncInputValue(this.inputFixedBet, s.settings.safety.fixedBet);
    this.syncInputValue(this.inputBetStep, s.settings.safety.betStep);
    this.syncInputValue(this.inputMaxBet, s.settings.safety.maxBetPerRound);
    this.syncInputValue(
      this.inputMaxBetsPerRound,
      s.settings.safety.maxBetsPerRound
    );
    this.syncInputValue(this.inputMaxDailyLoss, s.settings.safety.maxDailyLoss);
    this.inputLastN.max = isLive
      ? '60'
      : String(s.settings.bettingDurationSeconds);
    this.syncInputValue(this.inputLastN, s.settings.safety.lastNSeconds);
    this.syncInputValue(this.inputMinBalance, s.settings.safety.minBalance);
    this.syncInputValue(this.inputTieRefund, s.settings.safety.dtTieRefund);
    if (document.activeElement !== this.inputTieOnEqual) {
      this.inputTieOnEqual.checked = s.settings.safety.tieBetOnEqual;
    }
    this.syncInputValue(this.inputTieBetAmount, s.settings.safety.tieBetAmount);
    this.syncInputValue(this.inputMaxTieBet, s.settings.safety.maxTieBet);

    if (this.visible) {
      this.drawChart(s);
    }

    // Audit Log Table (escaped safely)
    this.auditCountEl.textContent = `${s.auditLog.length} bot bet${s.auditLog.length === 1 ? '' : 's'} logged`;
    if (s.auditLog.length === 0) {
      this.auditBodyEl.innerHTML = `
        <tr>
          <td colspan="8" class="empty-cell">
            No bot bets placed yet. Strategy "${escapeHtml(s.settings.safety.strategy)}" acts in the last ${s.settings.safety.lastNSeconds}s when gap &gt; ${fmtMoney(s.settings.safety.threshold)}.
          </td>
        </tr>
      `;
    } else {
      this.auditBodyEl.innerHTML = s.auditLog
        .map(
          (entry) => `
          <tr>
            <td class="mono">${escapeHtml(entry.timestamp)}</td>
            <td class="mono">#${escapeHtml(entry.roundId)}</td>
            <td><span class="side-tag tag-${entry.side.toLowerCase()}">${escapeHtml(entry.side)}</span></td>
            <td class="mono strong text-cyan">${fmtMoney(entry.amount)}</td>
            <td class="mono text-amber">${fmtMoney(entry.exposureBefore)}</td>
            <td class="mono ${entry.exposureAfter <= s.settings.safety.threshold ? 'text-green' : 'text-amber'}">${fmtMoney(entry.exposureAfter)}</td>
            <td>${escapeHtml(entry.reason)}</td>
            <td class="mono text-muted">${escapeHtml(entry.verification)}</td>
          </tr>
        `
        )
        .join('');
    }
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.floatingReturnBtn.remove();
  }
}
