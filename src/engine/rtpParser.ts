/**
 * Published-RTP parser (merged from casino-rtp-scraper-xr).
 * Extracts REAL game/RTP records from JSON or HTML. Never invents values:
 * if a page has no RTP data, it returns an empty list.
 */

export interface GameRecord {
  name: string;
  rtp: number; // percent, e.g. 96.5
  houseEdge: number; // percent, always 100 - rtp
  source: string;
  scrapedAt: string; // ISO time
}

const NAME_KEYS = ['name', 'game', 'gameName', 'game_name', 'title', 'label'];
const RTP_KEYS = ['rtp', 'RTP', 'returnToPlayer', 'return_to_player', 'payout', 'payoutPercent'];
const EDGE_KEYS = ['houseEdge', 'house_edge', 'edge'];

/** Parse "96.5%", "96,5", 0.965, 96.5 -> 96.5 (percent). Returns NaN if invalid. */
export function toPercent(value: unknown): number {
  if (value === null || value === undefined) return NaN;
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else {
    const cleaned = String(value).replace(',', '.').replace(/[^0-9.\-]/g, '');
    n = cleaned ? Number.parseFloat(cleaned) : NaN;
  }
  if (!Number.isFinite(n)) return NaN;
  if (n > 0 && n <= 1) n *= 100; // 0.965 -> 96.5
  return n > 0 && n <= 100 ? Math.round(n * 100) / 100 : NaN;
}

function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (k in obj) return obj[k];
  return undefined;
}

function makeRecord(name: string, rtp: number, source: string): GameRecord {
  return {
    name: name.trim().slice(0, 80),
    rtp,
    houseEdge: Math.round((100 - rtp) * 100) / 100,
    source,
    scrapedAt: new Date().toISOString(),
  };
}

/** Walks any JSON shape and collects objects that have a name + RTP (or house edge). */
export function parseJson(data: unknown, source: string): GameRecord[] {
  const out: GameRecord[] = [];
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((n) => walk(n, depth + 1));
      return;
    }
    const obj = node as Record<string, unknown>;
    const name = pick(obj, NAME_KEYS);
    let rtp = toPercent(pick(obj, RTP_KEYS));
    if (Number.isNaN(rtp)) {
      const edge = toPercent(pick(obj, EDGE_KEYS));
      if (!Number.isNaN(edge) && edge < 50) rtp = 100 - edge;
    }
    if (typeof name === 'string' && name && !Number.isNaN(rtp)) {
      out.push(makeRecord(name, rtp, source));
    }
    Object.values(obj).forEach((v) => walk(v, depth + 1));
  };
  walk(data, 0);
  return out;
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * HTML: first tries table rows (<tr>) containing an RTP %, then falls back to
 * text patterns like "Lightning Roulette RTP: 97.30%".
 */
export function parseHtml(html: string, source: string): GameRecord[] {
  const out: GameRecord[] = [];
  const rows = html.match(/<tr[\s\S]*?<\/tr>/gi) ?? [];
  for (const row of rows) {
    const cells = (row.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) ?? []).map(stripTags);
    if (cells.length < 2) continue;
    const pctCell = cells.find((c, i) => i > 0 && /\d{2}(?:[.,]\d+)?\s*%/.test(c));
    const rtp = pctCell ? toPercent(pctCell.match(/\d{2}(?:[.,]\d+)?/)?.[0]) : NaN;
    if (cells[0] && !Number.isNaN(rtp) && !/^\d/.test(cells[0])) {
      out.push(makeRecord(cells[0], rtp, source));
    }
  }
  if (out.length) return out;

  const text = stripTags(html);
  const re = /([A-Z][A-Za-z0-9'&\- ]{2,40}?)\s*(?:[-–:|]\s*)?RTP\s*(?:of|is|:)?\s*(\d{2}(?:[.,]\d+)?)\s*%/g;
  for (const m of text.matchAll(re)) {
    const rtp = toPercent(m[2]);
    if (!Number.isNaN(rtp)) out.push(makeRecord(m[1], rtp, source));
  }
  return out;
}

export function parseResponse(body: string, contentType: string, source: string): GameRecord[] {
  const looksJson = contentType.includes('json') || /^\s*[\[{]/.test(body);
  if (looksJson) {
    try {
      return parseJson(JSON.parse(body), source);
    } catch {
      /* not valid JSON, fall through to HTML */
    }
  }
  return parseHtml(body, source);
}

/** Merge new records, replacing older ones with the same name+source. */
export function mergeRecords(existing: GameRecord[], incoming: GameRecord[]): GameRecord[] {
  const map = new Map(existing.map((r) => [`${r.source}|${r.name.toLowerCase()}`, r]));
  for (const r of incoming) map.set(`${r.source}|${r.name.toLowerCase()}`, r);
  return [...map.values()];
}

export interface Stats {
  count: number;
  avgRtp: number;
  minRtp: GameRecord | null;
  maxRtp: GameRecord | null;
  belowThreshold: GameRecord[];
}

export function computeStats(records: GameRecord[], threshold: number): Stats {
  if (!records.length) {
    return { count: 0, avgRtp: NaN, minRtp: null, maxRtp: null, belowThreshold: [] };
  }
  const sorted = [...records].sort((a, b) => a.rtp - b.rtp);
  const avg = records.reduce((s, r) => s + r.rtp, 0) / records.length;
  return {
    count: records.length,
    avgRtp: Math.round(avg * 100) / 100,
    minRtp: sorted[0],
    maxRtp: sorted[sorted.length - 1],
    belowThreshold: sorted.filter((r) => r.rtp < threshold),
  };
}

function csvCell(v: string | number): string {
  const s = String(v);
  // Quote and escape; also neutralise spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(records: GameRecord[]): string {
  const header = ['GameName', 'RTP%', 'HouseEdge%', 'SourceURL', 'ScrapedAt'];
  const lines = records.map((r) =>
    [r.name, r.rtp.toFixed(2), r.houseEdge.toFixed(2), r.source, r.scrapedAt].map(csvCell).join(','),
  );
  return '﻿' + [header.map(csvCell).join(','), ...lines].join('\r\n');
}
