import {explainBotDecision, type BotInsight} from '../engine/botInsight.ts';
import type {SimulationSnapshot} from '../types.ts';
import {escapeHtml, fmtMoney} from './formatters.ts';

export interface AutopilotCardController {
  update: (snap: SimulationSnapshot) => void;
}

/**
 * "Low-Side Autopilot" card: shows HIGH / LOW side with a live balance bar,
 * the bot's planned bet, a countdown to the bot window and every blocker.
 */
export function createAutopilotCard(container: HTMLElement): AutopilotCardController {
  container.classList.add('autopilot-card');
  container.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Low-Side Autopilot</h2>
        <span class="panel-sub" data-ap="sub">Waiting for data…</span>
      </div>
      <span class="ap-badge" data-ap="badge">IDLE</span>
    </div>
    <div class="ap-sides">
      <div class="ap-side" data-ap="dragonBox">
        <span class="ap-name">Dragon</span>
        <strong class="mono" data-ap="dragonAmt">$0</strong>
        <span class="ap-tag" data-ap="dragonTag"></span>
      </div>
      <div class="ap-side" data-ap="tigerBox">
        <span class="ap-name">Tiger</span>
        <strong class="mono" data-ap="tigerAmt">$0</strong>
        <span class="ap-tag" data-ap="tigerTag"></span>
      </div>
    </div>
    <div class="ap-bar" aria-hidden="true">
      <div class="ap-bar-dragon" data-ap="barD"></div>
      <div class="ap-bar-tiger" data-ap="barT"></div>
    </div>
    <p class="ap-verdict" data-ap="verdict" role="status" aria-live="polite"></p>
    <ul class="ap-blockers" data-ap="blockers"></ul>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-ap="${k}"]`) as T;
  const sub = q('sub');
  const badge = q('badge');
  const dragonBox = q('dragonBox');
  const tigerBox = q('tigerBox');
  const dragonAmt = q('dragonAmt');
  const tigerAmt = q('tigerAmt');
  const dragonTag = q('dragonTag');
  const tigerTag = q('tigerTag');
  const barD = q('barD');
  const barT = q('barT');
  const verdict = q('verdict');
  const blockersEl = q('blockers');

  let lastKey = '';

  const tagFor = (side: 'Dragon' | 'Tiger', i: BotInsight): string => {
    if (i.isEqual) return 'EQUAL';
    if (i.highSide === side) return 'HIGH';
    if (i.lowSide === side) return i.planned?.side === side ? 'LOW · BOT BET' : 'LOW';
    return '';
  };

  return {
    update(snap) {
      const i = explainBotDecision(snap);
      const key = JSON.stringify([i.dragon, i.tiger, i.verdict, i.blockers, i.secondsToWindow, snap.mode]);
      if (key === lastKey) return;
      lastKey = key;

      sub.textContent =
        `${snap.mode === 'LIVE' ? 'LIVE' : 'Simulation'} · Round ${snap.roundId} · ` +
        `Gap ${fmtMoney(i.gap)} · Tie ${fmtMoney(i.tie)}` +
        (i.uncoveredGap > 0 ? ` · Cap ki wajah se ${fmtMoney(i.uncoveredGap)} gap bacha rahega` : '');

      badge.textContent = {ok: 'BETTING', wait: 'ARMED', blocked: 'BLOCKED', idle: 'IDLE'}[i.level];
      badge.className = `ap-badge ap-${i.level}`;

      dragonAmt.textContent = fmtMoney(i.dragon);
      tigerAmt.textContent = fmtMoney(i.tiger);
      dragonTag.textContent = tagFor('Dragon', i);
      tigerTag.textContent = tagFor('Tiger', i);
      dragonBox.classList.toggle('is-high', i.highSide === 'Dragon');
      dragonBox.classList.toggle('is-low', i.lowSide === 'Dragon');
      tigerBox.classList.toggle('is-high', i.highSide === 'Tiger');
      tigerBox.classList.toggle('is-low', i.lowSide === 'Tiger');

      const sum = i.dragon + i.tiger;
      const dPct = sum > 0 ? (i.dragon / sum) * 100 : 50;
      barD.style.width = `${dPct}%`;
      barT.style.width = `${100 - dPct}%`;

      verdict.textContent = i.verdict;
      verdict.className = `ap-verdict ap-${i.level}`;
      blockersEl.innerHTML = i.blockers
        .slice(i.level === 'blocked' || i.level === 'idle' ? 1 : 0)
        .map((b) => `<li>${escapeHtml(b)}</li>`)
        .join('');
    },
  };
}
