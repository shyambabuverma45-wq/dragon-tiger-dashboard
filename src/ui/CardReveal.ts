import {resolveRoundOutcome} from '../engine/DragonTigerEngine.ts';
import type {PlayingCard, RoundResult, SimulationSnapshot} from '../types.ts';
import {escapeHtml, explainLastRound} from './formatters.ts';

export interface CardRevealController {
  update: (snap: SimulationSnapshot) => void;
}

function updateSlot(
  slot: HTMLElement,
  card: PlayingCard | null,
  side: 'Dragon' | 'Tiger',
  flipped: boolean,
  winner: boolean
): void {
  const sideCls = side === 'Dragon' ? 'card-dragon' : 'card-tiger';
  const isRed = card ? card.suit === '♥' || card.suit === '♦' : false;

  slot.className = `card-slot ${sideCls} ${flipped ? 'is-flipped' : ''} ${winner ? 'card-winner' : ''}`;
  slot.setAttribute(
    'aria-label',
    `${side} card ${card && flipped ? `${card.label}${card.suit}` : 'face down'}`
  );

  const front = slot.querySelector<HTMLElement>('.card-face-front');
  const labelEl = slot.querySelector<HTMLElement>('[data-rank]');
  const cornerSuitEl = slot.querySelector<HTMLElement>('[data-csuit]');
  const centerSuitEl = slot.querySelector<HTMLElement>('[data-suit]');
  const footEl = slot.querySelector<HTMLElement>('[data-foot]');

  if (front) {
    front.className = `card-face-front ${isRed ? 'ink-red' : 'ink-dark'}`;
  }
  if (labelEl) labelEl.textContent = card ? card.label : '?';
  if (cornerSuitEl) cornerSuitEl.textContent = card ? card.suit : '';
  if (centerSuitEl) centerSuitEl.textContent = card ? card.suit : '';
  if (footEl) {
    footEl.textContent = winner
      ? `${side.toUpperCase()} WINS`
      : side.toUpperCase();
  }
}

export function createCardReveal(container: HTMLElement): CardRevealController {
  const buildCardMarkup = (side: 'Dragon' | 'Tiger') => `
    <div class="card-slot card-${side.toLowerCase()}" data-slot="${side}" aria-label="${side} card face down">
      <div class="card-inner">
        <div class="card-face-back">
          <span class="strong">${escapeHtml(side.toUpperCase())}</span>
          <span class="panel-sub">BETTING</span>
        </div>
        <div class="card-face-front ink-dark">
          <div class="card-corner">
            <span data-rank>?</span>
            <span data-csuit></span>
          </div>
          <div class="card-suit-center" data-suit></div>
          <div class="card-foot" data-foot>${escapeHtml(side.toUpperCase())}</div>
        </div>
      </div>
    </div>
  `;

  container.innerHTML = `
    <div class="panel-head">
      <h2>Card Reveal &amp; Round Explainer</h2>
      <span class="panel-sub" data-cr="statusSub">Ace = 1 &hellip; King = 13</span>
    </div>
    <div class="cards-arena">
      <div class="cards-stage">
        ${buildCardMarkup('Dragon')}
        <span class="vs-pill" data-cr="vsPill">VS</span>
        ${buildCardMarkup('Tiger')}
      </div>
      <div class="explainer-box" data-cr="explainer" aria-live="polite">
        Betting is open. Once cards are dealt, this box explains the stakes, the gap, what the bot bet, and the outcome.
      </div>
    </div>
  `;

  const statusSub = container.querySelector<HTMLElement>('[data-cr="statusSub"]')!;
  const dragonSlot = container.querySelector<HTMLElement>('[data-slot="Dragon"]')!;
  const tigerSlot = container.querySelector<HTMLElement>('[data-slot="Tiger"]')!;
  const vsPill = container.querySelector<HTMLElement>('[data-cr="vsPill"]')!;
  const explainer = container.querySelector<HTMLElement>('[data-cr="explainer"]')!;

  return {
    update(snap: SimulationSnapshot) {
      const isLive = snap.mode === 'LIVE';
      const showFace = !isLive && snap.phase === 'RESULT' && snap.lastResult !== null;
      const res = snap.lastResult;

      if (isLive) {
        const dCard = snap.liveCards.dragon;
        const tCard = snap.liveCards.tiger;
        if (dCard && tCard) {
          const outcome = resolveRoundOutcome(
            dCard,
            tCard,
            snap.playerStakes,
            snap.botStakes,
            snap.settings.payouts,
            snap.settings.safety.dtTieRefund
          );
          statusSub.textContent = `Live Round #${snap.roundId} · ${outcome.winner === 'Tie' ? 'TIE' : `${outcome.winner} Wins`}`;
          vsPill.textContent = outcome.winner === 'Tie' ? 'TIE' : 'VS';
          vsPill.className = `vs-pill ${outcome.winner === 'Tie' ? 'is-tie' : ''}`;
          updateSlot(dragonSlot, dCard, 'Dragon', true, outcome.winner === 'Dragon');
          updateSlot(tigerSlot, tCard, 'Tiger', true, outcome.winner === 'Tiger');
          const liveResult: RoundResult = {
            roundId: snap.roundId,
            dragonCard: dCard,
            tigerCard: tCard,
            winner: outcome.winner,
            totalTableStake: outcome.totalTableStake,
            winnerTableStake: outcome.winnerTableStake,
            payoutMultiplier: outcome.payoutMultiplier,
            tablePnL: outcome.tablePnL,
            houseAccountPnL: outcome.houseAccountPnL,
            playersOnlyPnL: outcome.playersOnlyPnL,
            exposureWithoutBot: snap.peakExposureThisRound,
            exposureWithBot: snap.currentExposure,
            rngNonce: 'LIVE',
          };
          explainer.textContent = explainLastRound(liveResult, snap.auditLog, snap);
        } else {
          statusSub.textContent = `Live Round #${snap.roundId}`;
          vsPill.textContent = 'LIVE';
          vsPill.className = 'vs-pill';
          updateSlot(dragonSlot, null, 'Dragon', false, false);
          updateSlot(tigerSlot, null, 'Tiger', false, false);
          explainer.textContent = explainLastRound(snap.lastLiveResult, snap.auditLog, snap);
        }
        return;
      }

      if (showFace && res) {
        statusSub.textContent = `Round #${res.roundId} · RNG #${res.rngNonce}`;
        vsPill.textContent = res.winner === 'Tie' ? 'TIE' : 'VS';
        vsPill.className = `vs-pill ${res.winner === 'Tie' ? 'is-tie' : ''}`;
        updateSlot(dragonSlot, res.dragonCard, 'Dragon', true, res.winner === 'Dragon');
        updateSlot(tigerSlot, res.tigerCard, 'Tiger', true, res.winner === 'Tiger');
      } else {
        statusSub.textContent = `Round #${snap.roundId} · Ace = 1 … King = 13`;
        vsPill.textContent = 'VS';
        vsPill.className = 'vs-pill';
        updateSlot(dragonSlot, null, 'Dragon', false, false);
        updateSlot(tigerSlot, null, 'Tiger', false, false);
      }

      explainer.textContent = explainLastRound(res, snap.auditLog, snap);
    },
  };
}
