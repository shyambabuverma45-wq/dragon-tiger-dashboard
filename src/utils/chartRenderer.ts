import type {RoundExposureRecord} from '../types.ts';

export interface LiveExposurePoint {
  roundId: number | string;
  peakExposure: number;
  currentExposure: number;
}

export interface FastForwardPoint {
  round: number;
  pnlWithBot: number;
  pnlWithoutBot: number;
  exposureWithBot: number;
  exposureWithoutBot: number;
}

function formatCompactDollar(value: number): string {
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs >= 1000) {
    const k = abs / 1000;
    return `${sign}$${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return `${sign}$${Math.round(abs)}`;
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

  ctx.fillStyle = '#0a0f18';
  ctx.fillRect(0, 0, width, height);

  const padLeft = 52;
  const padRight = 16;
  const padTop = 34;
  const padBottom = 36;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  const visibleHistory = history.slice(-11);
  const items: Array<{
    label: string;
    sublabel: string;
    peak: number;
    finalVal: number;
    isLive: boolean;
  }> = visibleHistory.map((r) => ({
    label: `R${r.roundId}`,
    sublabel: r.winner === 'Unknown' ? 'Unknown' : '',
    peak: r.peakExposure,
    finalVal: r.finalExposure,
    isLive: false,
  }));

  items.push({
    label: `R${livePoint.roundId}*`,
    sublabel: '',
    peak: livePoint.peakExposure,
    finalVal: livePoint.currentExposure,
    isLive: true,
  });

  let maxVal = Math.max(threshold * 1.35, 300);
  for (const item of items) {
    maxVal = Math.max(maxVal, item.peak * 1.15, item.finalVal * 1.15);
  }
  const stepUnit = maxVal > 2000 ? 500 : 100;
  maxVal = Math.ceil(maxVal / stepUnit) * stepUnit;

  ctx.font = '600 11px "Sora", system-ui, sans-serif';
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
    lx += ctx.measureText(text).width + (dashed ? 30 : 24);
  };

  drawLegendItem('rgba(129, 140, 248, 0.5)', 'Pre-Bot Peak');
  drawLegendItem('#10b981', 'Final / Hedged');
  drawLegendItem('#f59e0b', `Threshold (${formatCompactDollar(threshold)})`, true);

  const gridSteps = 4;
  ctx.font = '500 11px "JetBrains Mono", monospace';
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

    ctx.fillStyle = '#7c8ca3';
    ctx.fillText(formatCompactDollar(val), padLeft - 8, y);
  }

  const slotW = plotW / items.length;
  const groupW = Math.min(44, slotW * 0.72);
  const singleBarW = Math.max(5, Math.floor((groupW - 3) / 2));

  items.forEach((item, idx) => {
    const cx = padLeft + slotW * idx + slotW / 2;
    const peakH = Math.max(2, (item.peak / maxVal) * plotH);
    const finalH = Math.max(2, (item.finalVal / maxVal) * plotH);

    const x1 = cx - singleBarW - 1.5;
    const x2 = cx + 1.5;

    ctx.fillStyle = item.isLive
      ? 'rgba(129, 140, 248, 0.38)'
      : 'rgba(129, 140, 248, 0.5)';
    ctx.beginPath();
    ctx.roundRect(x1, padTop + plotH - peakH, singleBarW, peakH, [3, 3, 0, 0]);
    ctx.fill();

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

    ctx.fillStyle = item.isLive ? '#38bdf8' : '#94a3b8';
    ctx.font = item.isLive
      ? '700 10px "JetBrains Mono", monospace'
      : '500 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(item.label, cx, padTop + plotH + 6);
    if (item.sublabel) {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillText(item.sublabel, cx, padTop + plotH + 19);
    }
  });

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

export function renderFastForwardChart(
  canvas: HTMLCanvasElement,
  points: FastForwardPoint[],
  metric: 'pnl' | 'exposure',
  cssWidth?: number,
  cssHeight?: number
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx || points.length === 0) return;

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

  ctx.fillStyle = '#0a0f18';
  ctx.fillRect(0, 0, width, height);

  const padLeft = 58;
  const padRight = 16;
  const padTop = 34;
  const padBottom = 30;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  let minVal = metric === 'exposure' ? 0 : 0;
  let maxVal = metric === 'exposure' ? 200 : 200;

  for (const pt of points) {
    const a = metric === 'pnl' ? pt.pnlWithoutBot : pt.exposureWithoutBot;
    const b = metric === 'pnl' ? pt.pnlWithBot : pt.exposureWithBot;
    minVal = Math.min(minVal, a, b);
    maxVal = Math.max(maxVal, a, b);
  }

  if (metric === 'pnl') {
    const span = Math.max(400, maxVal - minVal);
    minVal -= span * 0.08;
    maxVal += span * 0.08;
  } else {
    maxVal = Math.ceil((maxVal * 1.15) / 100) * 100;
  }

  const range = Math.max(1, maxVal - minVal);
  const toY = (v: number) => padTop + plotH - ((v - minVal) / range) * plotH;
  const toX = (idx: number) =>
    padLeft + (points.length === 1 ? 0 : (idx / (points.length - 1)) * plotW);

  // Legend
  ctx.font = '600 11px "Sora", system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  let lx = padLeft;
  const legendItems = [
    {color: '#f59e0b', label: 'Without Bot (Players Only)'},
    {color: '#38bdf8', label: 'With Bot (Hedged)'},
  ];
  for (const item of legendItems) {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(lx, 14);
    ctx.lineTo(lx + 16, 14);
    ctx.stroke();
    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'left';
    ctx.fillText(item.label, lx + 20, 14);
    lx += ctx.measureText(item.label).width + 38;
  }

  // Grid & Y labels
  ctx.font = '500 11px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const ratio = i / 4;
    const val = minVal + ratio * range;
    const y = padTop + plotH - ratio * plotH;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + plotW, y);
    ctx.stroke();

    ctx.fillStyle = '#7c8ca3';
    ctx.fillText(formatCompactDollar(val), padLeft - 8, y);
  }

  if (minVal < 0 && maxVal > 0) {
    const zy = toY(0);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padLeft, zy);
    ctx.lineTo(padLeft + plotW, zy);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const drawSeries = (color: string, pick: (p: FastForwardPoint) => number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    points.forEach((p, idx) => {
      const x = toX(idx);
      const y = toY(pick(p));
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };

  drawSeries('#f59e0b', (p) =>
    metric === 'pnl' ? p.pnlWithoutBot : p.exposureWithoutBot
  );
  drawSeries('#38bdf8', (p) =>
    metric === 'pnl' ? p.pnlWithBot : p.exposureWithBot
  );

  // X-axis markers
  ctx.fillStyle = '#7c8ca3';
  ctx.font = '500 10px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  [0, 0.25, 0.5, 0.75, 1].forEach((r) => {
    const idx = Math.min(points.length - 1, Math.round(r * (points.length - 1)));
    ctx.fillText(`R${points[idx].round}`, toX(idx), padTop + plotH + 8);
  });

  ctx.restore();
}
