import {decideBet} from '../engine/DragonTigerEngine.ts';
import type {SimulationSnapshot} from '../types.ts';
import {fmtMoney} from './formatters.ts';

export interface LearnPanelController {
  update: (snap: SimulationSnapshot) => void;
}

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['♠', '♥', '♦', '♣'];

function drawSampleCard(): {rank: number; text: string} {
  const buf = new Uint32Array(2);
  crypto.getRandomValues(buf);
  const rank = (buf[0] % 13) + 1;
  const suit = SUITS[buf[1] % 4];
  return {rank, text: `${RANKS[rank - 1]}${suit}`};
}

export function createLearnPanel(
  container: HTMLElement,
  onOpenFastForward: () => void
): LearnPanelController {
  container.innerHTML = `
    <div class="panel-head">
      <h2>Learn Risk Management (5 Lessons)</h2>
      <span class="panel-sub">Interactive mini labs</span>
    </div>
    <div class="learn-list">
      <article class="learn-item">
        <h3>1. Rules &amp; Payouts</h3>
        <p>Dragon and Tiger each draw one card (Ace = 1 &hellip; King = 13). Higher rank wins (2x total return); equal ranks Tie (9x return).</p>
        <div class="control-cluster">
          <button type="button" class="btn btn-outline" data-ln="dealBtn">Deal Mini Round</button>
          <span class="mono" data-ln="dealOut">Click to deal 2 crypto-RNG cards.</span>
        </div>
      </article>
      <article class="learn-item">
        <h3>2. What Exposure Means</h3>
        <p>Exposure is the dollar difference between the house's net outcome if Dragon wins vs if Tiger wins.</p>
        <div class="settings-grid">
          <label class="field">
            <span>Dragon Stake (<span class="mono" data-ln="dVal">$800</span>)</span>
            <input type="range" min="0" max="2000" step="50" value="800" data-ln="dRange" />
          </label>
          <label class="field">
            <span>Tiger Stake (<span class="mono" data-ln="tVal">$300</span>)</span>
            <input type="range" min="0" max="2000" step="50" value="300" data-ln="tRange" />
          </label>
        </div>
        <div class="explainer-box mono" data-ln="expOut"></div>
      </article>
      <article class="learn-item">
        <h3>3. Strategies: Lowest vs Exposure</h3>
        <p><b>lowest</b> matches stake totals (|D &minus; T|). <b>exposure</b> adjusts by payout multiplier (gap / payout) when payouts differ from 2x.</p>
        <label class="field">
          <span>Sample Dragon Payout (<span class="mono" data-ln="pVal">1.9x</span>)</span>
          <input type="range" min="1.5" max="2.1" step="0.05" value="1.9" data-ln="pRange" />
        </label>
        <div class="explainer-box" data-ln="stratOut"></div>
      </article>
      <article class="learn-item">
        <h3>4. Safety Limits &amp; Why They Exist</h3>
        <p>Limits stop runaway hedging: <b>threshold</b> skips noise, <b>maxBetPerRound</b> caps single-round risk, <b>minBalance</b> preserves reserve, and <b>maxDailyLoss</b> stops losing streaks.</p>
        <div class="panel-sub mono" data-ln="limitsOut">Current guardrails: Threshold $0 · Max/Round $1,200 · Daily Loss $2,500</div>
      </article>
      <article class="learn-item">
        <h3>5. House Edge Over Time</h3>
        <p>Hedging reduces short-term swing variance, but it cannot change card probabilities or eliminate the underlying house edge.</p>
        <div>
          <button type="button" class="btn btn-accent" data-ln="ffLinkBtn">Run Fast-Forward 1,000 Rounds</button>
        </div>
      </article>
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-ln="${k}"]`) as T;

  const dealBtn = q<HTMLButtonElement>('dealBtn');
  const dealOut = q('dealOut');
  const dRange = q<HTMLInputElement>('dRange');
  const tRange = q<HTMLInputElement>('tRange');
  const dVal = q('dVal');
  const tVal = q('tVal');
  const expOut = q('expOut');
  const pRange = q<HTMLInputElement>('pRange');
  const pVal = q('pVal');
  const stratOut = q('stratOut');
  const limitsOut = q('limitsOut');
  const ffLinkBtn = q<HTMLButtonElement>('ffLinkBtn');

  let latestSnap: SimulationSnapshot | null = null;

  const refreshExposureLesson = () => {
    const d = Number(dRange.value);
    const t = Number(tRange.value);
    dVal.textContent = fmtMoney(d);
    tVal.textContent = fmtMoney(t);
    const netIfD = d + t - 2 * d;
    const netIfT = d + t - 2 * t;
    expOut.textContent = `Net if Dragon wins: ${fmtMoney(netIfD, true)} · Net if Tiger wins: ${fmtMoney(netIfT, true)} · Exposure Gap: ${fmtMoney(Math.abs(netIfD - netIfT))}`;
  };

  const refreshStrategyLesson = () => {
    const pD = Number(pRange.value);
    pVal.textContent = `${pD.toFixed(2)}x`;
    const totals = {Dragon: 900, Tiger: 400, Tie: 0};
    const baseSafety = latestSnap?.settings.safety ?? {
      strategy: 'lowest' as const,
      threshold: 0,
      fixedBet: 0,
      betStep: 1,
      maxBetPerRound: 1200,
      maxBetsPerRound: 1,
      maxDailyLoss: 2500,
      lastNSeconds: 8,
      minBalance: 500,
      dtTieRefund: 0.5,
      tieBetOnEqual: false,
      tieBetAmount: 50,
      maxTieBet: 200,
    };
    const lowestDec = decideBet(
      totals,
      {payouts: {Dragon: pD, Tiger: 2, Tie: 9}, safety: {...baseSafety, strategy: 'lowest'}},
      10000
    );
    const expDec = decideBet(
      totals,
      {payouts: {Dragon: pD, Tiger: 2, Tie: 9}, safety: {...baseSafety, strategy: 'exposure'}},
      10000
    );
    stratOut.textContent =
      `On D=$900 vs T=$400 (Dragon ${pD.toFixed(2)}x, Tiger 2.00x): ` +
      `lowest -> ${lowestDec ? `${fmtMoney(lowestDec.amount)} on ${lowestDec.side}` : 'Skip'} | ` +
      `exposure -> ${expDec ? `${fmtMoney(expDec.amount)} on ${expDec.side}` : 'Skip'}`;
  };

  dealBtn.addEventListener('click', () => {
    const d = drawSampleCard();
    const t = drawSampleCard();
    const winner = d.rank > t.rank ? 'Dragon (2x)' : t.rank > d.rank ? 'Tiger (2x)' : 'Tie (9x)';
    dealOut.textContent = `D ${d.text} vs T ${t.text} -> ${winner}`;
  });
  dRange.addEventListener('input', refreshExposureLesson);
  tRange.addEventListener('input', refreshExposureLesson);
  pRange.addEventListener('input', refreshStrategyLesson);
  ffLinkBtn.addEventListener('click', onOpenFastForward);

  refreshExposureLesson();
  refreshStrategyLesson();

  return {
    update(snap: SimulationSnapshot) {
      latestSnap = snap;
      const s = snap.settings.safety;
      limitsOut.textContent = `Active guardrails: Threshold ${fmtMoney(s.threshold)} · Max/Round ${fmtMoney(s.maxBetPerRound)} · Max Bets ${s.maxBetsPerRound} · Min Balance ${fmtMoney(s.minBalance)} · Max Daily Loss ${fmtMoney(s.maxDailyLoss)}`;
      ffLinkBtn.disabled = snap.mode === 'LIVE';
      refreshStrategyLesson();
    },
  };
}
