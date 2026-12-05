import type {BotAuditEntry, RoundResult, SimulationSnapshot} from '../types.ts';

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
      return `Live feed active on Round #${snapshot.roundId}. Dragon has ${fmtMoney(snapshot.totalStakes.Dragon)}, Tiger has ${fmtMoney(snapshot.totalStakes.Tiger)} (gap ${fmtMoney(snapshot.currentExposure)}).`;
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
