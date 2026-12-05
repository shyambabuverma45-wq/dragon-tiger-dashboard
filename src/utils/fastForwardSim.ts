import {decideBet} from '../engine/DragonTigerEngine.ts';
import type {Side, SideStakes, SimulationSettings} from '../types.ts';
import type {FastForwardPoint} from './chartRenderer.ts';

export interface FastForwardSummary {
  rounds: number;
  points: FastForwardPoint[];
  finalPnLWithoutBot: number;
  finalPnLWithBot: number;
  maxDrawdownWithoutBot: number;
  maxDrawdownWithBot: number;
  avgGapWithoutBot: number;
  avgGapWithBot: number;
  botBetsPlaced: number;
  realizedEdgeWithoutBotPct: number;
}

const SAMPLE_AMOUNTS = [25, 50, 100, 150, 250, 400, 500] as const;

function cryptoInt(maxExclusive: number): number {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  let val = 0;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= limit);
  return val % maxExclusive;
}

function computeGap(
  totals: SideStakes,
  settings: Pick<SimulationSettings, 'payouts' | 'safety'>
): number {
  if (settings.safety.strategy === 'exposure') {
    const pool = totals.Dragon + totals.Tiger + totals.Tie;
    const netD = pool - settings.payouts.Dragon * totals.Dragon;
    const netT = pool - settings.payouts.Tiger * totals.Tiger;
    return Math.abs(netD - netT);
  }
  return Math.abs(totals.Dragon - totals.Tiger);
}

export function runFastForwardSimulation(
  settings: SimulationSettings,
  rounds = 1000,
  startingBotBalance = 10000
): FastForwardSummary {
  let cumPnLWithout = 0;
  let cumPnLWith = 0;
  let peakPnLWithout = 0;
  let peakPnLWith = 0;
  let maxDdWithout = 0;
  let maxDdWith = 0;
  let totalGapWithout = 0;
  let totalGapWith = 0;
  let totalPlayerStaked = 0;
  let botBetsPlaced = 0;
  let botBalance = startingBotBalance;

  const points: FastForwardPoint[] = [];
  const sampleEvery = Math.max(1, Math.floor(rounds / 100));
  const tieRefund = Math.min(1, Math.max(0, settings.safety.dtTieRefund));

  for (let r = 1; r <= rounds; r++) {
    const playerStakes: SideStakes = {Dragon: 0, Tiger: 0, Tie: 0};
    const betCount = 3 + cryptoInt(4);
    for (let i = 0; i < betCount; i++) {
      const roll = cryptoInt(100);
      const side: Side = roll < 45 ? 'Dragon' : roll < 90 ? 'Tiger' : 'Tie';
      const raw = SAMPLE_AMOUNTS[cryptoInt(SAMPLE_AMOUNTS.length)];
      playerStakes[side] += side === 'Tie' ? Math.min(raw, 150) : raw;
    }

    totalPlayerStaked += playerStakes.Dragon + playerStakes.Tiger + playerStakes.Tie;
    const gapWithout = computeGap(playerStakes, settings);
    totalGapWithout += gapWithout;

    // Evaluate bot decision on player stakes using the real decideBet()
    const totalStakes: SideStakes = {...playerStakes};
    const dailyLossUsed = Math.max(0, -cumPnLWithout);
    const lossStopped =
      settings.safety.maxDailyLoss > 0 && dailyLossUsed >= settings.safety.maxDailyLoss;

    if (!lossStopped && botBalance > settings.safety.minBalance) {
      const decision = decideBet(totalStakes, settings, botBalance);
      if (decision) {
        botBalance -= decision.amount;
        totalStakes[decision.side] += decision.amount;
        botBetsPlaced += 1;
      }
    }

    const gapWith = computeGap(totalStakes, settings);
    totalGapWith += gapWith;

    // Fair RNG card draw
    const dRank = cryptoInt(13) + 1;
    const tRank = cryptoInt(13) + 1;
    const winner: Side = dRank > tRank ? 'Dragon' : tRank > dRank ? 'Tiger' : 'Tie';

    const payoutMult = settings.payouts[winner];
    const pPool = playerStakes.Dragon + playerStakes.Tiger + playerStakes.Tie;
    let pReturn = playerStakes[winner] * payoutMult;
    if (winner === 'Tie' && tieRefund > 0) {
      pReturn += tieRefund * (playerStakes.Dragon + playerStakes.Tiger);
    }
    const roundPnLWithout = pPool - pReturn;

    // With-bot table outcome (for table-book risk swings)
    const tPool = totalStakes.Dragon + totalStakes.Tiger + totalStakes.Tie;
    let tReturn = totalStakes[winner] * payoutMult;
    if (winner === 'Tie' && tieRefund > 0) {
      tReturn += tieRefund * (totalStakes.Dragon + totalStakes.Tiger);
    }
    const botStakeTotal =
      totalStakes.Dragon -
      playerStakes.Dragon +
      (totalStakes.Tiger - playerStakes.Tiger) +
      (totalStakes.Tie - playerStakes.Tie);
    const botReturn =
      (totalStakes[winner] - playerStakes[winner]) * payoutMult +
      (winner === 'Tie' && tieRefund > 0
        ? tieRefund *
          (totalStakes.Dragon -
            playerStakes.Dragon +
            (totalStakes.Tiger - playerStakes.Tiger))
        : 0);
    if (botReturn > 0) {
      botBalance += botReturn;
    }

    const roundPnLWith = tPool - tReturn;
    // Also track standalone player PnL vs table PnL
    void botStakeTotal;

    cumPnLWithout += roundPnLWithout;
    cumPnLWith += roundPnLWith;

    peakPnLWithout = Math.max(peakPnLWithout, cumPnLWithout);
    peakPnLWith = Math.max(peakPnLWith, cumPnLWith);
    maxDdWithout = Math.max(maxDdWithout, peakPnLWithout - cumPnLWithout);
    maxDdWith = Math.max(maxDdWith, peakPnLWith - cumPnLWith);

    if (r === 1 || r % sampleEvery === 0 || r === rounds) {
      points.push({
        round: r,
        pnlWithBot: Math.round(cumPnLWith),
        pnlWithoutBot: Math.round(cumPnLWithout),
        exposureWithBot: Math.round(gapWith),
        exposureWithoutBot: Math.round(gapWithout),
      });
    }
  }

  return {
    rounds,
    points,
    finalPnLWithoutBot: Math.round(cumPnLWithout),
    finalPnLWithBot: Math.round(cumPnLWith),
    maxDrawdownWithoutBot: Math.round(maxDdWithout),
    maxDrawdownWithBot: Math.round(maxDdWith),
    avgGapWithoutBot: Math.round(totalGapWithout / rounds),
    avgGapWithBot: Math.round(totalGapWith / rounds),
    botBetsPlaced,
    realizedEdgeWithoutBotPct:
      totalPlayerStaked > 0
        ? Number(((cumPnLWithout / totalPlayerStaked) * 100).toFixed(2))
        : 0,
  };
}
