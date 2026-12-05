import {resolveRoundOutcome} from '../engine/DragonTigerEngine.ts';
import type {PlayingCard, RoundResult, SimulationSnapshot} from '../types.ts';
import {
  escapeHtml,
  explainLastRound,
  fmtMoney,
  getLiveBetSideComparison,
} from './formatters.ts';

export interface CardRevealController {
  update: (snap: SimulationSnapshot) => void;
}

function updateSlot(
  slot: HTMLElement,
  card: PlayingCard | null,
  side: 'Dragon' | 'Tiger',
  flipped: boolean,
  winner: boolean,
  backText = 'BETTING'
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
  const backSub = slot.querySelector<HTMLElement>(`[data-cr-back="${side}"]`);

  if (backSub) {
    backSub.textContent = backText;
  }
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
          <span class="panel-sub" data-cr-back="${side}">BETTING</span>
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
    <div class="panel-head" style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 8px;">
      <div>
        <h2>Card Reveal &amp; Round Explainer</h2>
        <span class="panel-sub" data-cr="statusSub">Ace = 1 &hellip; King = 13</span>
      </div>
      <div style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap;">
        <span class="badge badge-result" data-cr="livePill" style="display: none;">LIVE REVEAL ACTIVE</span>
        <span class="badge badge-window" data-cr="zeroPtsPill" style="display: none;">0 PTS OBSERVER</span>
      </div>
    </div>
    <div class="cards-arena">
      <div class="cards-stage">
        ${buildCardMarkup('Dragon')}
        <span class="vs-pill" data-cr="vsPill">VS</span>
        ${buildCardMarkup('Tiger')}
      </div>
      <div class="cr-live-stakes hidden" data-cr="liveStakes" aria-live="polite"></div>
      <div class="explainer-box" data-cr="explainer" aria-live="polite">
        Betting is open. Once cards are dealt, this box explains the stakes, the gap, what the bot bet, and the outcome.
      </div>
    </div>
  `;

  const statusSub = container.querySelector<HTMLElement>('[data-cr="statusSub"]')!;
  const livePill = container.querySelector<HTMLElement>('[data-cr="livePill"]')!;
  const zeroPtsPill = container.querySelector<HTMLElement>('[data-cr="zeroPtsPill"]')!;
  const dragonSlot = container.querySelector<HTMLElement>('[data-slot="Dragon"]')!;
  const tigerSlot = container.querySelector<HTMLElement>('[data-slot="Tiger"]')!;
  const vsPill = container.querySelector<HTMLElement>('[data-cr="vsPill"]')!;
  const liveStakes = container.querySelector<HTMLElement>('[data-cr="liveStakes"]')!;
  const explainer = container.querySelector<HTMLElement>('[data-cr="explainer"]')!;

  return {
    update(snap: SimulationSnapshot) {
      const isLive = snap.mode === 'LIVE';
      const showFace = !isLive && snap.phase === 'RESULT' && snap.lastResult !== null;
      const res = snap.lastResult;

      if (isLive) {
        livePill.style.display = 'inline-flex';
        const isZeroOrLowPoints = snap.botBalance <= 0 || snap.lowBalanceHalted;
        if (isZeroOrLowPoints) {
          zeroPtsPill.style.display = 'inline-flex';
          zeroPtsPill.textContent = '0 PTS (REVEAL ACTIVE)';
        } else {
          zeroPtsPill.style.display = 'none';
        }

        const cmp = getLiveBetSideComparison(snap.totalStakes);
        liveStakes.classList.remove('hidden');
        const renderSidePill = (side: 'Dragon' | 'Tiger', amount: number) => {
          const isHigh = !cmp.isEqual && cmp.highestSide === side;
          const isLow = !cmp.isEqual && cmp.lowestSide === side;
          const cls = isHigh ? 'is-highest' : isLow ? 'is-lowest' : '';
          const tagHtml = !cmp.hasMainBets
            ? '<span class="bet-rank-tag bet-tag-equal">NO BET</span>'
            : cmp.isEqual
              ? '<span class="bet-rank-tag bet-tag-equal">EQUAL</span>'
              : isHigh
                ? '<span class="bet-rank-tag bet-tag-highest">HIGHEST BET</span>'
                : '<span class="bet-rank-tag bet-tag-lowest">LOWEST BET</span>';
          return `
            <div class="cr-live-stake-pill ${cls}" data-cr-side="${side}">
              <span>
                <span class="side-tag tag-${side.toLowerCase()}">${side.toUpperCase()}</span>
                ${tagHtml}
              </span>
              <span class="mono strong">${fmtMoney(amount)}</span>
            </div>
          `;
        };
        liveStakes.innerHTML =
          renderSidePill('Dragon', cmp.dragonAmount) +
          renderSidePill('Tiger', cmp.tigerAmount);

        const dCard = snap.liveCards.dragon;
        const tCard = snap.liveCards.tiger;
        const zeroSuffix = isZeroOrLowPoints ? ' · [0 Pts / Observer Mode]' : '';

        if (dCard && tCard) {
          const outcome = resolveRoundOutcome(
            dCard,
            tCard,
            snap.playerStakes,
            snap.botStakes,
            snap.settings.payouts,
            snap.settings.safety.dtTieRefund
          );
          statusSub.textContent = `Live Round #${snap.roundId} · ${outcome.winner === 'Tie' ? 'TIE' : `${outcome.winner} Wins`}${zeroSuffix}`;
          vsPill.textContent = outcome.winner === 'Tie' ? 'TIE' : 'VS';
          vsPill.className = `vs-pill ${outcome.winner === 'Tie' ? 'is-tie' : ''}`;
          updateSlot(dragonSlot, dCard, 'Dragon', true, outcome.winner === 'Dragon', 'DEALT');
          updateSlot(tigerSlot, tCard, 'Tiger', true, outcome.winner === 'Tiger', 'DEALT');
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
        } else if (dCard && !tCard) {
          statusSub.textContent = `Live Round #${snap.roundId} · Dragon Dealt: ${dCard.label}${dCard.suit} · Dealing Tiger...${zeroSuffix}`;
          vsPill.textContent = 'DEALING';
          vsPill.className = 'vs-pill';
          updateSlot(dragonSlot, dCard, 'Dragon', true, false, 'DEALT');
          updateSlot(tigerSlot, null, 'Tiger', false, false, 'DEALING...');
          explainer.textContent = `Dragon dealt ${dCard.label}${dCard.suit} (Rank ${dCard.rank}). Dealing Tiger card...${isZeroOrLowPoints ? ' (Account ID has 0 points — Live card reveal active without betting)' : ''}`;
        } else if (!dCard && tCard) {
          statusSub.textContent = `Live Round #${snap.roundId} · Tiger Dealt: ${tCard.label}${tCard.suit} · Dealing Dragon...${zeroSuffix}`;
          vsPill.textContent = 'DEALING';
          vsPill.className = 'vs-pill';
          updateSlot(dragonSlot, null, 'Dragon', false, false, 'DEALING...');
          updateSlot(tigerSlot, tCard, 'Tiger', true, false, 'DEALT');
          explainer.textContent = `Tiger dealt ${tCard.label}${tCard.suit} (Rank ${tCard.rank}). Dealing Dragon card...${isZeroOrLowPoints ? ' (Account ID has 0 points — Live card reveal active without betting)' : ''}`;
        } else if (snap.lastLiveResult) {
          // Display last revealed cards while waiting for next round deal so cards remain visible
          const last = snap.lastLiveResult;
          statusSub.textContent = `Round #${last.roundId} Result: ${last.winner === 'Tie' ? 'TIE' : `${last.winner} Won`} · Waiting for Round #${snap.roundId} deal${zeroSuffix}`;
          vsPill.textContent = last.winner === 'Tie' ? 'TIE' : 'VS';
          vsPill.className = `vs-pill ${last.winner === 'Tie' ? 'is-tie' : ''}`;
          updateSlot(dragonSlot, last.dragonCard, 'Dragon', true, last.winner === 'Dragon', 'DEALT');
          updateSlot(tigerSlot, last.tigerCard, 'Tiger', true, last.winner === 'Tiger', 'DEALT');
          explainer.textContent =
            explainLastRound(last, snap.auditLog, snap) +
            (isZeroOrLowPoints
              ? ' (Notice: Account ID has 0 points / low balance. Betting is paused, but Live Card Reveal and game tracking remain 100% active).'
              : '');
        } else {
          statusSub.textContent = `Live Round #${snap.roundId} · Live Card Reveal Active${zeroSuffix}`;
          vsPill.textContent = 'LIVE';
          vsPill.className = 'vs-pill';
          updateSlot(dragonSlot, null, 'Dragon', false, false, 'WAITING');
          updateSlot(tigerSlot, null, 'Tiger', false, false, 'WAITING');
          explainer.textContent = (isZeroOrLowPoints ? 'Account ID has 0 points (Observer mode). ' : '') + explainLastRound(null, snap.auditLog, snap);
        }
        return;
      }

      livePill.style.display = 'none';
      zeroPtsPill.style.display = 'none';
      liveStakes.classList.add('hidden');

      if (showFace && res) {
        statusSub.textContent = `Round #${res.roundId} · RNG #${res.rngNonce}`;
        vsPill.textContent = res.winner === 'Tie' ? 'TIE' : 'VS';
        vsPill.className = `vs-pill ${res.winner === 'Tie' ? 'is-tie' : ''}`;
        updateSlot(dragonSlot, res.dragonCard, 'Dragon', true, res.winner === 'Dragon', 'DEALT');
        updateSlot(tigerSlot, res.tigerCard, 'Tiger', true, res.winner === 'Tiger', 'DEALT');
      } else {
        statusSub.textContent = `Round #${snap.roundId} · Ace = 1 … King = 13`;
        vsPill.textContent = 'VS';
        vsPill.className = 'vs-pill';
        updateSlot(dragonSlot, null, 'Dragon', false, false, 'BETTING');
        updateSlot(tigerSlot, null, 'Tiger', false, false, 'BETTING');
      }

      explainer.textContent = explainLastRound(res, snap.auditLog, snap);
    },
  };
}
