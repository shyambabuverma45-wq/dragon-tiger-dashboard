import type {DragonTigerEngine} from '../engine/DragonTigerEngine.ts';
import {SIDE_BET_KEYS, SIDE_BET_LABELS} from '../engine/sideBets.ts';
import type {SimulationSnapshot} from '../types.ts';
import {createSettingTooltip, wireTooltips} from './Tooltip.ts';

export interface SettingsPanelController {
  update: (snap: SimulationSnapshot) => void;
  dispose: () => void;
}

function fieldMarkup(
  ref: string,
  label: string,
  tip: string,
  inputHtml: string
): string {
  const id = `set-${ref}`;
  return `
    <div class="field">
      <div class="field-label-row">
        <label for="${id}">${label}</label>
        ${createSettingTooltip(label, tip)}
      </div>
      ${inputHtml.replace('data-set=', `id="${id}" data-set=`)}
    </div>
  `;
}

export function createSettingsPanel(
  container: HTMLElement,
  engine: DragonTigerEngine
): SettingsPanelController {
  container.innerHTML = `
    <div class="panel-head">
      <h2>Strategy, Payouts &amp; Safety Limits</h2>
      <span class="panel-sub">Shared with decideBet() &amp; Live bridge</span>
    </div>
    <div class="state-box state-error hidden" data-set="errBox" role="alert"></div>
    <div class="settings-grid">
      ${fieldMarkup('strategy', 'Strategy', 'lowest: bet difference on lower D/T side. exposure: equalize payout-weighted net outcomes.', '<select data-set="strategy"><option value="lowest">lowest</option><option value="exposure">exposure</option></select>')}
      ${fieldMarkup('payoutDragon', 'Dragon Payout (x)', 'Total-return multiplier (stake included) when Dragon wins.', '<input type="number" step="0.05" min="1.05" data-set="payoutDragon" />')}
      ${fieldMarkup('payoutTiger', 'Tiger Payout (x)', 'Total-return multiplier (stake included) when Tiger wins.', '<input type="number" step="0.05" min="1.05" data-set="payoutTiger" />')}
      ${fieldMarkup('payoutTie', 'Tie Payout (x)', 'Total-return multiplier (stake included) when Tie wins.', '<input type="number" step="0.5" min="1.5" data-set="payoutTie" />')}
      ${fieldMarkup('threshold', 'Threshold ($)', 'Minimum exposure gap required before the bot places a bet.', '<input type="number" step="25" min="0" data-set="threshold" />')}
      ${fieldMarkup('fixedBet', 'Fixed Bet ($)', 'Set > 0 to bet a fixed amount instead of the full gap.', '<input type="number" step="25" min="0" data-set="fixedBet" />')}
      ${fieldMarkup('betStep', 'Bet Step ($)', 'Rounds calculated bet size down to multiples of this chip unit.', '<input type="number" step="1" min="1" data-set="betStep" />')}
      ${fieldMarkup('maxBetPerRound', 'Max Bet / Round ($)', 'Maximum cumulative bot stake allowed inside a single round.', '<input type="number" step="50" min="0" data-set="maxBetPerRound" />')}
      ${fieldMarkup('maxBetsPerRound', 'Max Bets / Round', 'Maximum number of hedge bets placed by the bot per round.', '<input type="number" step="1" min="1" max="10" data-set="maxBetsPerRound" />')}
      ${fieldMarkup('lastNSeconds', 'Last N Seconds', 'Bot only acts during the final N seconds of betting.', '<input type="number" step="1" min="1" max="30" data-set="lastNSeconds" />')}
      ${fieldMarkup('minBalance', 'Min Balance ($)', 'Emergency floor: bot halts if bankroll falls to or below this amount.', '<input type="number" step="50" min="0" data-set="minBalance" />')}
      ${fieldMarkup('maxDailyLoss', 'Max Daily Loss ($)', 'Daily loss circuit breaker based on players-only net loss.', '<input type="number" step="100" min="1" data-set="maxDailyLoss" />')}
      ${fieldMarkup('dtTieRefund', 'DT Tie Refund (0..1)', 'Fraction of Dragon/Tiger stakes refunded on Tie (e.g. 0.5 = 50%).', '<input type="number" step="0.1" min="0" max="1" data-set="dtTieRefund" />')}
      ${fieldMarkup('tieBetAmount', 'Tie Bet Amount ($)', 'Fixed Tie bet used when Dragon equals Tiger and Tie rule is enabled.', '<input type="number" step="10" min="0" data-set="tieBetAmount" />')}
      ${fieldMarkup('maxTieBet', 'Max Tie Bet ($)', 'Upper cap applied to equal-totals Tie bets.', '<input type="number" step="25" min="0" data-set="maxTieBet" />')}
      <div class="field">
        <div class="field-label-row">
          <span>Equal-Totals Tie</span>
          ${createSettingTooltip('Bet Tie if D == T', 'When Dragon and Tiger totals are equal, place a Tie bet if enabled.')}
        </div>
        <label class="checkbox-row">
          <input type="checkbox" data-set="tieBetOnEqual" />
          <span>Bet Tie if D == T</span>
        </label>
      </div>
    </div>
    <div class="panel-head">
      <h3>Side Bet Payouts</h3>
      <span class="panel-sub">Total-return multipliers. Payouts differ on every platform, so set yours.</span>
    </div>
    <div class="settings-grid">
      ${SIDE_BET_KEYS.map((k) => fieldMarkup(`sb-${k}`, `${SIDE_BET_LABELS[k]} (x)`, `Total-return multiplier (stake included) for ${SIDE_BET_LABELS[k]}. The side bet table shows the resulting house edge.`, `<input type="number" step="0.05" min="1.01" data-set="sb-${k}" />`)).join('')}
      ${fieldMarkup('sevenRefund', 'Card 7 refund (0..1)', 'Big and Small both lose on a 7. Enter the fraction of the stake returned instead (0 = lose, 0.5 = half back, 1 = full refund).', '<input type="number" step="0.1" min="0" max="1" data-set="sevenRefund" />')}
    </div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-set="${k}"]`) as T;

  const errBox = q('errBox');
  const strategyEl = q<HTMLSelectElement>('strategy');
  const tieOnEqualEl = q<HTMLInputElement>('tieBetOnEqual');
  const numInputs: Record<string, HTMLInputElement> = {
    payoutDragon: q('payoutDragon'),
    payoutTiger: q('payoutTiger'),
    payoutTie: q('payoutTie'),
    threshold: q('threshold'),
    fixedBet: q('fixedBet'),
    betStep: q('betStep'),
    maxBetPerRound: q('maxBetPerRound'),
    maxBetsPerRound: q('maxBetsPerRound'),
    lastNSeconds: q('lastNSeconds'),
    minBalance: q('minBalance'),
    maxDailyLoss: q('maxDailyLoss'),
    dtTieRefund: q('dtTieRefund'),
    tieBetAmount: q('tieBetAmount'),
    maxTieBet: q('maxTieBet'),
  };

  const bindNum = (el: HTMLInputElement, minVal: number, apply: (v: number) => void) => {
    const handler = () => {
      const raw = el.value.trim();
      if (!raw) return;
      const num = Number(raw);
      if (!Number.isFinite(num) || num < minVal) {
        errBox.textContent = `Enter a valid number >= ${minVal}.`;
        errBox.classList.remove('hidden');
        return;
      }
      errBox.classList.add('hidden');
      apply(num);
    };
    el.addEventListener('change', handler);
    el.addEventListener('input', handler);
  };

  strategyEl.addEventListener('change', () => {
    engine.updateSafety({
      strategy: strategyEl.value === 'exposure' ? 'exposure' : 'lowest',
    });
  });
  tieOnEqualEl.addEventListener('change', () => {
    engine.updateSafety({tieBetOnEqual: tieOnEqualEl.checked});
  });

  bindNum(numInputs.payoutDragon, 1.01, (v) => engine.updatePayouts({Dragon: v}));
  bindNum(numInputs.payoutTiger, 1.01, (v) => engine.updatePayouts({Tiger: v}));
  bindNum(numInputs.payoutTie, 1.01, (v) => engine.updatePayouts({Tie: v}));
  bindNum(numInputs.threshold, 0, (v) => engine.updateSafety({threshold: v}));
  bindNum(numInputs.fixedBet, 0, (v) => engine.updateSafety({fixedBet: v}));
  bindNum(numInputs.betStep, 0.01, (v) => engine.updateSafety({betStep: v}));
  bindNum(numInputs.maxBetPerRound, 0, (v) => engine.updateSafety({maxBetPerRound: v}));
  bindNum(numInputs.maxBetsPerRound, 1, (v) => engine.updateSafety({maxBetsPerRound: v}));
  bindNum(numInputs.lastNSeconds, 1, (v) => engine.updateSafety({lastNSeconds: v}));
  bindNum(numInputs.minBalance, 0, (v) => engine.updateSafety({minBalance: v}));
  bindNum(numInputs.maxDailyLoss, 1, (v) => engine.updateSafety({maxDailyLoss: v}));
  bindNum(numInputs.dtTieRefund, 0, (v) => engine.updateSafety({dtTieRefund: v}));
  bindNum(numInputs.tieBetAmount, 0, (v) => engine.updateSafety({tieBetAmount: v}));
  bindNum(numInputs.maxTieBet, 0, (v) => engine.updateSafety({maxTieBet: v}));

  for (const key of SIDE_BET_KEYS) {
    bindNum(q<HTMLInputElement>(`sb-${key}`), 1.01, (v) =>
      engine.updateSideBetPayouts({[key]: v})
    );
  }
  bindNum(q<HTMLInputElement>('sevenRefund'), 0, (v) =>
    engine.updateSideBetSevenRefund(v)
  );

  const untip = wireTooltips(container);

  const sync = (el: HTMLInputElement, val: number) => {
    if (document.activeElement !== el) {
      const s = String(val);
      if (el.value !== s) el.value = s;
    }
  };

  return {
    update(snap: SimulationSnapshot) {
      if (document.activeElement !== strategyEl) {
        strategyEl.value = snap.settings.safety.strategy;
      }
      if (document.activeElement !== tieOnEqualEl) {
        tieOnEqualEl.checked = snap.settings.safety.tieBetOnEqual;
      }
      numInputs.lastNSeconds.max =
        snap.mode === 'LIVE' ? '60' : String(snap.settings.bettingDurationSeconds);
      sync(numInputs.payoutDragon, snap.settings.payouts.Dragon);
      sync(numInputs.payoutTiger, snap.settings.payouts.Tiger);
      sync(numInputs.payoutTie, snap.settings.payouts.Tie);
      sync(numInputs.threshold, snap.settings.safety.threshold);
      sync(numInputs.fixedBet, snap.settings.safety.fixedBet);
      sync(numInputs.betStep, snap.settings.safety.betStep);
      sync(numInputs.maxBetPerRound, snap.settings.safety.maxBetPerRound);
      sync(numInputs.maxBetsPerRound, snap.settings.safety.maxBetsPerRound);
      sync(numInputs.lastNSeconds, snap.settings.safety.lastNSeconds);
      sync(numInputs.minBalance, snap.settings.safety.minBalance);
      sync(numInputs.maxDailyLoss, snap.settings.safety.maxDailyLoss);
      sync(numInputs.dtTieRefund, snap.settings.safety.dtTieRefund);
      sync(numInputs.tieBetAmount, snap.settings.safety.tieBetAmount);
      sync(numInputs.maxTieBet, snap.settings.safety.maxTieBet);
      for (const key of SIDE_BET_KEYS) {
        sync(q<HTMLInputElement>(`sb-${key}`), snap.sideBets.settings.payouts[key]);
      }
      sync(q<HTMLInputElement>('sevenRefund'), snap.sideBets.settings.sevenRefund);
    },
    dispose() {
      untip();
    },
  };
}
