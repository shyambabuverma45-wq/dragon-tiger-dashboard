import {normalizeOrigin} from '../engine/DragonTigerEngine.ts';
import type {PlayingCard} from '../types.ts';
import {escapeHtml} from './formatters.ts';
import {
  ROUND_DURATION_SEC,
  applySelfTestSettings,
  createDefaultSelfTestSettings,
  evaluateSelfTestRoundHedge,
  randomCard,
} from './selfTestHelpers.ts';
import {createSettingTooltip} from './Tooltip.ts';

export interface SelfTestFeedController {
  dispose: () => void;
}

export function createSelfTestFeedCard(
  container: HTMLElement,
  onLockSelfOrigin: (origin: string) => boolean,
  onEnsureLiveMode: () => void
): SelfTestFeedController {
  container.innerHTML = `
    <div class="panel-head">
      <div class="control-cluster">
        <h3>Self-Test Feed (No External Site Needed)</h3>
        ${createSettingTooltip('Self-test feed', 'Locks this page origin and posts simulated HBB state and dry-run hedge bets to window every second, while logging inbound HBB-DASH commands.')}
      </div>
      <span class="badge badge-conn-idle" data-stf="statusChip">Stopped</span>
    </div>
    <p class="panel-sub">
      Tests the live postMessage bridge locally using 30s simulated rounds and dry-run hedge bets in the last <span data-stf="windowSecText">8</span>s.
    </p>
    <div class="control-cluster">
      <button type="button" class="btn btn-accent" data-stf="toggleBtn" aria-pressed="false">Start self-test feed</button>
    </div>
    <div class="state-box hidden" data-stf="noticeBox" role="status"></div>
    <div>
      <div class="panel-head">
        <span class="kpi-label">Inbound HBB-DASH Command Log</span>
        <span class="panel-sub mono" data-stf="logCount">0 commands</span>
      </div>
      <div class="state-box" data-stf="logEmpty">
        No HBB-DASH commands received yet. Use Send START, STOP, KILL, or Push Settings above to verify.
      </div>
      <ul class="cmd-log-list hidden" data-stf="logList" aria-live="polite"></ul>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-stf="${k}"]`) as T;

  const statusChip = q('statusChip');
  const windowSecText = q('windowSecText');
  const toggleBtn = q<HTMLButtonElement>('toggleBtn');
  const noticeBox = q('noticeBox');
  const logCount = q('logCount');
  const logEmpty = q('logEmpty');
  const logList = q('logList');

  let active = false;
  let paused = false;
  let intervalId: number | null = null;
  let activeOrigin = '';
  let roundNum = 1;
  let timer = ROUND_DURATION_SEC;
  let roundStartedAtMs = Date.now();
  let pausedAtMs: number | null = null;
  let lastWholeElapsed = 0;
  let dragonTotal = 450;
  let tigerTotal = 180;
  let tieTotal = 50;
  let betsThisRound = 0;
  let roundSpent = 0;
  let dragonCard: PlayingCard = randomCard();
  let tigerCard: PlayingCard = randomCard();
  const cmdLogs: string[] = [];
  const simSettings = createDefaultSelfTestSettings();

  const renderCmdLogs = () => {
    logCount.textContent = `${cmdLogs.length} command${cmdLogs.length === 1 ? '' : 's'}`;
    logEmpty.classList.toggle('hidden', cmdLogs.length > 0);
    logList.classList.toggle('hidden', cmdLogs.length === 0);
    logList.innerHTML = cmdLogs
      .map((line) => `<li class="mono">${escapeHtml(line)}</li>`)
      .join('');
  };

  const updateChip = () => {
    toggleBtn.setAttribute('aria-pressed', String(active));
    if (!active) {
      toggleBtn.textContent = 'Start self-test feed';
      statusChip.textContent = 'Stopped';
      statusChip.className = 'badge badge-conn-idle';
    } else if (paused) {
      toggleBtn.textContent = 'Stop self-test feed';
      statusChip.textContent = 'Self-test paused';
      statusChip.className = 'badge badge-conn-stale';
    } else {
      toggleBtn.textContent = 'Stop self-test feed';
      statusChip.textContent = 'Self-test running';
      statusChip.className = 'badge badge-conn-ok';
    }
  };

  const resetRound = (startMs: number, initialElapsed = 0) => {
    roundStartedAtMs = startMs;
    lastWholeElapsed = initialElapsed;
    timer = Math.max(0, ROUND_DURATION_SEC - initialElapsed);
    dragonTotal = 150 + Math.floor(Math.random() * 5) * 100;
    tigerTotal = 100 + Math.floor(Math.random() * 5) * 100;
    tieTotal = 50;
    betsThisRound = 0;
    roundSpent = 0;
    dragonCard = randomCard();
    tigerCard = randomCard();
  };

  const postState = (running: boolean, statusText: string) => {
    if (!activeOrigin) return;
    window.postMessage(
      {
        source: 'HBB',
        type: 'state',
        roundId: `SELF-${roundNum}`,
        timer,
        balance: 10000,
        dragonTotal,
        tigerTotal,
        tieTotal,
        running,
        dryRun: true,
        statusText,
        dragonCard: timer <= 3 ? dragonCard : null,
        tigerCard: timer <= 3 ? tigerCard : null,
      },
      activeOrigin
    );
  };

  const tick = () => {
    if (!active || paused || !activeOrigin) return;

    const nowMs = Date.now();
    const elapsedSec = Math.max(0, Math.round((nowMs - roundStartedAtMs) / 1000));

    if (elapsedSec > ROUND_DURATION_SEC) {
      const roundsPassed = Math.floor((elapsedSec - 1) / ROUND_DURATION_SEC);
      const remainderSec = (elapsedSec - 1) % ROUND_DURATION_SEC;
      roundNum += roundsPassed;
      resetRound(nowMs - remainderSec * 1000, remainderSec);
    } else {
      for (let s = lastWholeElapsed + 1; s <= elapsedSec; s++) {
        if (ROUND_DURATION_SEC - s > simSettings.lastNSeconds) {
          const add = [50, 100, 150, 200][Math.floor(Math.random() * 4)];
          const roll = Math.random();
          if (roll < 0.46) dragonTotal += add;
          else if (roll < 0.92) tigerTotal += add;
          else tieTotal += 25;
        }
      }
      lastWholeElapsed = elapsedSec;
      timer = Math.max(0, ROUND_DURATION_SEC - elapsedSec);
    }

    const bet = evaluateSelfTestRoundHedge(
      {Dragon: dragonTotal, Tiger: tigerTotal, Tie: tieTotal},
      timer,
      betsThisRound,
      roundSpent,
      simSettings
    );
    if (bet) {
      betsThisRound += 1;
      roundSpent = Number((roundSpent + bet.amount).toFixed(6));
      window.postMessage(
        {
          source: 'HBB',
          type: 'bet',
          side: bet.side,
          amount: bet.amount,
          roundId: `SELF-${roundNum}`,
          time: new Date().toTimeString().slice(0, 8),
          reason: 'self-test hedge',
          verification: 'dry-run',
        },
        activeOrigin
      );
      if (bet.side === 'Dragon') dragonTotal += bet.amount;
      else tigerTotal += bet.amount;
    }

    postState(true, 'Self-test feed');
  };

  const onMessage = (ev: MessageEvent) => {
    if (!active || !activeOrigin || ev.origin !== activeOrigin) return;
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.source !== 'HBB-DASH') return;

    const ts = new Date().toTimeString().slice(0, 8);
    if (data.type === 'start') {
      if (paused && pausedAtMs !== null) {
        roundStartedAtMs += Date.now() - pausedAtMs;
        pausedAtMs = null;
      }
      paused = false;
      cmdLogs.unshift(`${ts} · HBB-DASH start (resumed)`);
      postState(true, 'Self-test feed');
    } else if (data.type === 'stop') {
      if (!paused) pausedAtMs = Date.now();
      paused = true;
      cmdLogs.unshift(`${ts} · HBB-DASH stop (paused)`);
      postState(false, 'Self-test paused');
    } else if (data.type === 'kill') {
      if (!paused) pausedAtMs = Date.now();
      paused = true;
      cmdLogs.unshift(`${ts} · HBB-DASH kill (paused)`);
      postState(false, 'Self-test killed');
    } else if (data.type === 'settings') {
      const p = (data.payload ?? {}) as Record<string, unknown>;
      applySelfTestSettings(simSettings, p);
      windowSecText.textContent = String(simSettings.lastNSeconds);
      if (activeOrigin) {
        noticeBox.className = 'state-box';
        noticeBox.textContent = `Posting simulated HBB state every 1s to ${activeOrigin} (Dry-Run ON · last ${simSettings.lastNSeconds}s · threshold $${simSettings.threshold}).`;
      }
      cmdLogs.unshift(
        `${ts} · HBB-DASH settings (strategy=${simSettings.strategy}, thr=$${simSettings.threshold}, max=$${simSettings.maxBetPerRound}, last=${simSettings.lastNSeconds}s)`
      );
    }

    if (cmdLogs.length > 20) cmdLogs.length = 20;
    updateChip();
    renderCmdLogs();
  };

  window.addEventListener('message', onMessage);

  const stopFeed = (notify = false) => {
    active = false;
    paused = false;
    pausedAtMs = null;
    if (intervalId !== null) {
      window.clearInterval(intervalId);
      intervalId = null;
    }
    if (notify) postState(false, 'Self-test stopped');
    updateChip();
  };

  const showOriginError = () => {
    noticeBox.className = 'state-box state-error';
    noticeBox.textContent =
      'This preview has no usable origin. Deploy the app or run it on localhost, or use Feed B (manual JSON import).';
    stopFeed(false);
  };

  const startFeed = () => {
    const normalized = normalizeOrigin(window.location.origin);
    if (!normalized) return showOriginError();
    activeOrigin = normalized;
    if (!onLockSelfOrigin(normalized)) return showOriginError();

    onEnsureLiveMode();
    active = true;
    paused = false;
    pausedAtMs = null;
    roundNum = 1;
    const nowMs = Date.now();
    resetRound(nowMs);
    noticeBox.className = 'state-box';
    noticeBox.textContent = `Posting simulated HBB state every 1s to ${normalized} (Dry-Run ON · last ${simSettings.lastNSeconds}s · threshold $${simSettings.threshold}).`;
    updateChip();
    postState(true, 'Self-test feed');
    intervalId = window.setInterval(tick, 1000);
  };

  toggleBtn.addEventListener('click', () => {
    if (active) {
      stopFeed(true);
      noticeBox.className = 'state-box';
      noticeBox.textContent = 'Self-test feed stopped.';
    } else {
      startFeed();
    }
  });

  updateChip();
  renderCmdLogs();

  return {
    dispose() {
      stopFeed(false);
      window.removeEventListener('message', onMessage);
    },
  };
}
