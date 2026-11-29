import type {RoundExposureRecord} from '../types.ts';

export interface LiveExposurePoint {
  roundId: number | string;
  peakExposure: number;
  currentExposure: number;
}

function formatCompactDollar(value: number): string {
  if (value >= 1000) {
    const k = value / 1000;
    return `$${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return `$${Math.round(value)}`;
}

export function renderExposureChart(
  canvas: HTMLCanvasElement,
  history: RoundExposureRecord[],
  livePoint: LiveExposurePoint,
  threshold: number,
  cssWidth?: number,
  cssHeight?: number
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const width = cssWidth ?? canvas.clientWidth ?? canvas.width;
  const height = cssHeight ?? canvas.clientHeight ?? canvas.height;
  if (width <= 0 || height <= 0) return;

  const targetW = Math.round(width * (cssWidth !== undefined ? dpr : 1));
  const targetH = Math.round(height * (cssHeight !== undefined ? dpr : 1));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.save();
  if (cssWidth !== undefined) {
    ctx.scale(dpr, dpr);
  }

  // Clear background
  ctx.fillStyle = '#0d111a';
  ctx.fillRect(0, 0, width, height);

  const padLeft = 52;
  const padRight = 16;
  const padTop = 34;
  const padBottom = 30;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  // Show up to last 11 settled rounds + 1 live round = 12 slots max
  const visibleHistory = history.slice(-11);
  const items: Array<{
    label: string;
    peak: number;
    finalVal: number;
    isLive: boolean;
  }> = visibleHistory.map((r) => ({
    label: `R${r.roundId}`,
    peak: r.peakExposure,
    finalVal: r.finalExposure,
    isLive: false,
  }));

  items.push({
    label: `R${livePoint.roundId}*`,
    peak: livePoint.peakExposure,
    finalVal: livePoint.currentExposure,
    isLive: true,
  });

  let maxVal = Math.max(threshold * 1.35, 300);
  for (const item of items) {
    maxVal = Math.max(maxVal, item.peak * 1.15, item.finalVal * 1.15);
  }
  // Round maxVal up nicely
  const stepUnit = maxVal > 2000 ? 500 : 100;
  maxVal = Math.ceil(maxVal / stepUnit) * stepUnit;

  // Legend
  ctx.font = '500 11px "Google Sans", "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';
  const legendY = 14;
  let lx = padLeft;

  const drawLegendItem = (color: string, text: string, dashed = false) => {
    if (dashed) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(lx, legendY);
      ctx.lineTo(lx + 14, legendY);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(lx, legendY - 5, 10, 10, 2);
      ctx.fill();
    }
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'left';
    ctx.fillText(text, lx + (dashed ? 18 : 14), legendY);
    lx += ctx.measureText(text).width + (dashed ? 32 : 28);
  };

  drawLegendItem('rgba(129, 140, 248, 0.45)', 'Pre-Bot Peak');
  drawLegendItem('#10b981', 'Final / Hedged');
  drawLegendItem('#f59e0b', `Threshold (${formatCompactDollar(threshold)})`, true);

  // Horizontal grid lines + Y-axis labels
  const gridSteps = 4;
  ctx.font = '500 11px "Google Sans", "Segoe UI", sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';

  for (let i = 0; i <= gridSteps; i++) {
    const ratio = i / gridSteps;
    const y = padTop + plotH - ratio * plotH;
    const val = ratio * maxVal;

    ctx.strokeStyle =
      i === 0 ? 'rgba(148, 163, 184, 0.28)' : 'rgba(148, 163, 184, 0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + plotW, y);
    ctx.stroke();

    ctx.fillStyle = '#64748b';
    ctx.fillText(formatCompactDollar(val), padLeft - 8, y);
  }

  // Bars
  const slotW = plotW / items.length;
  const groupW = Math.min(44, slotW * 0.72);
  const singleBarW = Math.max(5, Math.floor((groupW - 3) / 2));

  items.forEach((item, idx) => {
    const cx = padLeft + slotW * idx + slotW / 2;
    const peakH = Math.max(2, (item.peak / maxVal) * plotH);
    const finalH = Math.max(2, (item.finalVal / maxVal) * plotH);

    const x1 = cx - singleBarW - 1.5;
    const x2 = cx + 1.5;

    // Pre-bot peak bar
    ctx.fillStyle = item.isLive
      ? 'rgba(129, 140, 248, 0.38)'
      : 'rgba(129, 140, 248, 0.5)';
    ctx.beginPath();
    ctx.roundRect(x1, padTop + plotH - peakH, singleBarW, peakH, [3, 3, 0, 0]);
    ctx.fill();

    // Final/settled exposure bar
    const overThreshold = item.finalVal > threshold;
    ctx.fillStyle = overThreshold
      ? item.isLive
        ? '#f97316'
        : '#ef4444'
      : item.isLive
        ? '#38bdf8'
        : '#10b981';
    ctx.beginPath();
    ctx.roundRect(x2, padTop + plotH - finalH, singleBarW, finalH, [3, 3, 0, 0]);
    ctx.fill();

    // X-axis label
    ctx.fillStyle = item.isLive ? '#38bdf8' : '#94a3b8';
    ctx.font = item.isLive
      ? '700 11px "Google Sans", "Segoe UI", sans-serif'
      : '500 11px "Google Sans", "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(item.label, cx, padTop + plotH + 8);
  });

  // Threshold dashed reference line
  if (threshold <= maxVal) {
    const threshY = padTop + plotH - (threshold / maxVal) * plotH;
    ctx.save();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.75;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(padLeft, threshY);
    ctx.lineTo(padLeft + plotW, threshY);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}
