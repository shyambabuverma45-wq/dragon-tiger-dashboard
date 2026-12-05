import type {BotAuditEntry, RoundResult, SideStakes, SimulationSnapshot} from '../types.ts';

export interface LiveBetSideComparison {
  dragonAmount: number;
  tigerAmount: number;
  tieAmount: number;
  highestSide: 'Dragon' | 'Tiger' | null;
  lowestSide: 'Dragon' | 'Tiger' | null;
  highestAmount: number;
  lowestAmount: number;
  isEqual: boolean;
  hasMainBets: boolean;
  difference: number;
}

export function getLiveBetSideComparison(totalStakes: SideStakes): LiveBetSideComparison {
  const dragonAmount = Number.isFinite(totalStakes.Dragon) ? Math.max(0, totalStakes.Dragon) : 0;
  const tigerAmount = Number.isFinite(totalStakes.Tiger) ? Math.max(0, totalStakes.Tiger) : 0;
  const tieAmount = Number.isFinite(totalStakes.Tie) ? Math.max(0, totalStakes.Tie) : 0;
  const hasMainBets = dragonAmount > 0 || tigerAmount > 0;
  const difference = Math.abs(dragonAmount - tigerAmount);

  if (dragonAmount > tigerAmount) {
    return {
      dragonAmount,
      tigerAmount,
      tieAmount,
      highestSide: 'Dragon',
      lowestSide: 'Tiger',
      highestAmount: dragonAmount,
      lowestAmount: tigerAmount,
      isEqual: false,
      hasMainBets,
      difference,
    };
  }
  if (tigerAmount > dragonAmount) {
    return {
      dragonAmount,
      tigerAmount,
      tieAmount,
      highestSide: 'Tiger',
      lowestSide: 'Dragon',
      highestAmount: tigerAmount,
      lowestAmount: dragonAmount,
      isEqual: false,
      hasMainBets,
      difference,
    };
  }
  return {
    dragonAmount,
    tigerAmount,
    tieAmount,
    highestSide: null,
    lowestSide: null,
    highestAmount: dragonAmount,
    lowestAmount: tigerAmount,
    isEqual: true,
    hasMainBets,
    difference: 0,
  };
}

export function fmtMoney(val: number, signed = false): string {
  const abs = Math.abs(Math.round(val * 100) / 100);
  const formatted = `$${abs.toLocaleString('en-US', {maximumFractionDigits: 2})}`;
  if (val < 0) return `-${formatted}`;
  if (signed && val > 0) return `+${formatted}`;
  return formatted;
}

export function escapeHtml(raw: string | number): string {
  return String(raw)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function explainLastRound(
  result: RoundResult | null,
  auditLog: BotAuditEntry[],
  snapshot?: SimulationSnapshot
): string {
  if (!result) {
    if (snapshot && snapshot.mode === 'LIVE') {
      const cmp = getLiveBetSideComparison(snapshot.totalStakes);
      const sideSummary = cmp.hasMainBets
        ? cmp.isEqual
          ? `Equal bets on Dragon & Tiger (${fmtMoney(cmp.dragonAmount)} each)`
          : `Highest bet: ${cmp.highestSide} (${fmtMoney(cmp.highestAmount)}) · Lowest bet: ${cmp.lowestSide} (${fmtMoney(cmp.lowestAmount)})`
        : 'Waiting for Dragon/Tiger bets';
      return `Live feed active on Round #${snapshot.roundId}. ${sideSummary} (gap ${fmtMoney(snapshot.currentExposure)}).`;
    }
    return 'Betting is open. Once cards are dealt, this box explains the stakes, the gap, what the bot bet, and the round outcome.';
  }

  const roundBets = auditLog.filter(
    (entry) => String(entry.roundId) === String(result.roundId)
  );
  const botSummary =
    roundBets.length === 0
      ? 'Bot skipped betting (gap within threshold, equal totals, off, or halted).'
      : roundBets
          .map(
            (b) =>
              `Bot bet ${fmtMoney(b.amount)} on ${b.side} because ${b.reason} (gap ${fmtMoney(b.exposureBefore)} -> ${fmtMoney(b.exposureAfter)})`
          )
          .join('; ') + '.';

  const tieNote =
    result.winner === 'Tie'
      ? `Tie (${result.dragonCard.label}${result.dragonCard.suit} = ${result.tigerCard.label}${result.tigerCard.suit})`
      : `${result.winner} wins (${result.dragonCard.label}${result.dragonCard.suit} vs ${result.tigerCard.label}${result.tigerCard.suit})`;

  return (
    `Round #${result.roundId}: Exposure without bot was ${fmtMoney(result.exposureWithoutBot)}, with bot was ${fmtMoney(result.exposureWithBot)}. ` +
    `${botSummary} ` +
    `Result: ${tieNote}. Players-only net ${fmtMoney(result.playersOnlyPnL, true)}, table book ${fmtMoney(result.tablePnL, true)}, bot account ${fmtMoney(result.houseAccountPnL, true)}.`
  );
}

function csvCell(val: string | number): string {
  const s = String(val).replaceAll('"', '""');
  return `"${s}"`;
}

export function auditLogToCsv(entries: BotAuditEntry[]): string {
  const header = [
    'time',
    'roundId',
    'side',
    'amount',
    'expBefore',
    'expAfter',
    'reason',
    'verification',
  ]
    .map(csvCell)
    .join(',');

  const rows = entries.map((e) =>
    [
      e.timestamp,
      e.roundId,
      e.side,
      e.amount,
      e.exposureBefore,
      e.exposureAfter,
      e.reason,
      e.verification,
    ]
      .map(csvCell)
      .join(',')
  );

  return [header, ...rows].join('\n');
}

export function downloadCsvFile(filename: string, csvText: string): void {
  const blob = new Blob([csvText], {type: 'text/csv;charset=utf-8;'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
