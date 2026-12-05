import type {SimulationSnapshot} from '../types.ts';
import {fmtMoney} from './formatters.ts';

export interface AlertBannerController {
  update: (snap: SimulationSnapshot, effectiveDryRun: boolean) => void;
}

export function createAlertBanner(
  container: HTMLElement,
  onResetRiskLock: () => void,
  onEnableDryRun: () => void
): AlertBannerController {
  container.setAttribute('aria-live', 'assertive');
  container.innerHTML = `
    <div class="alert-banner alert-banner-live hidden" role="alert" data-ab="liveBanner">
      <span>LIVE MODE ACTIVE — DRY-RUN IS OFF. Real-table commands are armed. Use only on tables you own or have permission to operate.</span>
      <button type="button" class="btn btn-outline" data-ab="enableDryBtn">Re-enable Dry-Run</button>
    </div>
    <div class="alert-banner hidden" role="alert" data-ab="haltBanner">
      <span data-ab="haltText">Safety limit reached.</span>
      <button type="button" class="btn btn-danger" data-ab="resetLockBtn">Reset Risk Lock</button>
    </div>
  `;

  const liveBanner = container.querySelector<HTMLElement>('[data-ab="liveBanner"]')!;
  const haltBanner = container.querySelector<HTMLElement>('[data-ab="haltBanner"]')!;
  const haltText = container.querySelector<HTMLElement>('[data-ab="haltText"]')!;

  container
    .querySelector('[data-ab="resetLockBtn"]')
    ?.addEventListener('click', onResetRiskLock);
  container
    .querySelector('[data-ab="enableDryBtn"]')
    ?.addEventListener('click', onEnableDryRun);

  return {
    update(snap: SimulationSnapshot, effectiveDryRun: boolean) {
      const showLiveAlert = snap.mode === 'LIVE' && !effectiveDryRun;
      liveBanner.classList.toggle('hidden', !showLiveAlert);

      const hasBalanceError = Boolean(snap.liveWizard?.balanceVerificationError);
      const isHalted =
        snap.killEngaged || snap.lowBalanceHalted || snap.dailyLossLimitHit || hasBalanceError;
      haltBanner.classList.toggle('hidden', !isHalted);

      if (snap.killEngaged) {
        haltText.textContent =
          'EMERGENCY KILL ENGAGED — Bot execution halted. Click Reset Risk Lock to re-arm.';
      } else if (hasBalanceError) {
        haltText.textContent = snap.liveWizard.balanceVerificationError;
      } else if (snap.lowBalanceHalted) {
        haltText.textContent = `LOW BALANCE HALT — Bankroll (${fmtMoney(snap.botBalance)}) reached minBalance (${fmtMoney(snap.settings.safety.minBalance)}). Live Card Reveal & Table Tracking remain ACTIVE in observer mode.`;
      } else if (snap.dailyLossLimitHit) {
        haltText.textContent = `DAILY LOSS LIMIT HIT — Combined daily loss (${fmtMoney(snap.dailyLossUsed)}) reached Max Daily Loss (${fmtMoney(snap.settings.safety.maxDailyLoss)}).`;
      }
    },
  };
}
