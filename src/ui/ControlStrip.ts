import type {Side, SimulationSnapshot} from '../types.ts';

export interface ControlStripCallbacks {
  onKill: () => void;
  onToggleBot: () => void;
  onToggleSim: () => void;
  onQuickBet: (side: Side, amount: number) => void;
  onJumpWindow: () => void;
  onNextPhase: () => void;
  onResetAll: () => void;
  onToggleFullView?: () => void;
  onEnterSimulator?: () => void;
}

export interface ControlStripController {
  update: (snap: SimulationSnapshot) => void;
}

export function createControlStrip(
  container: HTMLElement,
  callbacks: ControlStripCallbacks
): ControlStripController {
  container.innerHTML = `
    <div class="control-cluster">
      <button type="button" class="btn btn-kill" data-cs="killBtn">KILL BOT</button>
      <button type="button" class="toggle-btn" data-cs="botToggleBtn" aria-pressed="true">Bot: ON</button>
      <span class="badge" data-cs="botStatusBadge">ARMED</span>
      <button type="button" class="btn btn-3d-header" data-cs="enter3dBtn" title="Launch 3D XR Table Full View">🎮 3D Full View</button>
      <button type="button" class="btn btn-view-toggle" data-cs="fullViewBtn" title="Toggle Fullscreen Full View">⛶ Full View</button>
    </div>
    <div class="control-cluster">
      <button type="button" class="toggle-btn" data-cs="simToggleBtn" aria-pressed="true">Simulate Players</button>
      <span class="feed-note" data-cs="feedNote">Waiting for bets...</span>
    </div>
    <div class="control-cluster">
      <button type="button" class="btn btn-dragon" data-cs="betDragon">+$500 Dragon</button>
      <button type="button" class="btn btn-tiger" data-cs="betTiger">+$500 Tiger</button>
      <button type="button" class="btn btn-tie" data-cs="betTie">+$200 Tie</button>
      <button type="button" class="btn btn-outline" data-cs="jumpBtn">Last Ns</button>
      <button type="button" class="btn btn-outline" data-cs="nextBtn">Settle Now</button>
      <button type="button" class="btn btn-ghost" data-cs="resetBtn">Reset</button>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-cs="${k}"]`) as T;

  const killBtn = q<HTMLButtonElement>('killBtn');
  const botToggleBtn = q<HTMLButtonElement>('botToggleBtn');
  const botStatusBadge = q('botStatusBadge');
  const enter3dBtn = q<HTMLButtonElement>('enter3dBtn');
  const fullViewBtn = q<HTMLButtonElement>('fullViewBtn');
  const simToggleBtn = q<HTMLButtonElement>('simToggleBtn');
  const feedNote = q('feedNote');
  const betDragon = q<HTMLButtonElement>('betDragon');
  const betTiger = q<HTMLButtonElement>('betTiger');
  const betTie = q<HTMLButtonElement>('betTie');
  const jumpBtn = q<HTMLButtonElement>('jumpBtn');
  const nextBtn = q<HTMLButtonElement>('nextBtn');
  const resetBtn = q<HTMLButtonElement>('resetBtn');

  killBtn.addEventListener('click', callbacks.onKill);
  botToggleBtn.addEventListener('click', callbacks.onToggleBot);
  enter3dBtn?.addEventListener('click', () => callbacks.onEnterSimulator?.());
  fullViewBtn?.addEventListener('click', () => callbacks.onToggleFullView?.());
  simToggleBtn.addEventListener('click', callbacks.onToggleSim);
  betDragon.addEventListener('click', () => callbacks.onQuickBet('Dragon', 500));
  betTiger.addEventListener('click', () => callbacks.onQuickBet('Tiger', 500));
  betTie.addEventListener('click', () => callbacks.onQuickBet('Tie', 200));
  jumpBtn.addEventListener('click', callbacks.onJumpWindow);
  nextBtn.addEventListener('click', callbacks.onNextPhase);
  resetBtn.addEventListener('click', callbacks.onResetAll);

  return {
    update(snap: SimulationSnapshot) {
      const isLive = snap.mode === 'LIVE';
      const locked =
        snap.dailyLossLimitHit || (snap.lowBalanceHalted && !(isLive && snap.live.dryRun));

      botToggleBtn.classList.toggle('is-on', snap.botEnabled);
      botToggleBtn.setAttribute('aria-pressed', String(snap.botEnabled));
      botToggleBtn.disabled = locked;
      botToggleBtn.textContent = snap.botEnabled ? 'Bot: ON' : 'Bot: OFF';

      botStatusBadge.textContent = snap.botStatusText;
      botStatusBadge.className = `badge ${
        snap.botStatusKind === 'active'
          ? 'badge-betting'
          : snap.botStatusKind === 'armed'
            ? 'badge-conn-idle'
            : snap.botStatusKind === 'halted' || snap.botStatusKind === 'killed'
              ? 'badge-conn-stale'
              : ''
      }`;

      simToggleBtn.classList.toggle('is-on', snap.simulatePlayers && !isLive);
      simToggleBtn.setAttribute('aria-pressed', String(snap.simulatePlayers && !isLive));
      simToggleBtn.disabled = isLive;

      feedNote.textContent = isLive
        ? `External feed (${snap.live.messageCount} msgs)`
        : snap.lastPlayerBetFeed;

      const bettingOpen = !isLive && snap.phase === 'BETTING';
      betDragon.disabled = !bettingOpen;
      betTiger.disabled = !bettingOpen;
      betTie.disabled = !bettingOpen;
      jumpBtn.disabled =
        !bettingOpen || snap.timeRemaining <= snap.settings.safety.lastNSeconds;
      nextBtn.disabled = isLive;
      nextBtn.textContent =
        snap.phase === 'BETTING' ? 'Settle Now' : 'Next Round';
    },
  };
}
