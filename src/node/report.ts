import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AppCfg } from './config.js';
import { ROOT } from './config.js';
import type { DB } from './db.js';
import type { Tf } from '../core/types.js';
import { detectGaps, classifyGap } from '../core/gaps.js';
import { tfMs, iso, lastClosedOpen, monthsBack } from '../core/time.js';
const TOP_GAPS = 10;
export interface SeriesReport { asset: string; tf: Tf; source: string; unit: string; from: string; to: string; expected: number; actual: number;
  expectedClosedSlots: number; missingUnexpected: number; coveragePct: number; gapsUnexpected: number; gapsExpected: number;
  topUnexpected: { start: string; end: string; missing: number }[]; }
export function buildReport(cfg: AppCfg, db: DB, now: number): SeriesReport[] {
  const out: SeriesReport[] = [];
  const metas = db.prepare('SELECT asset,tf,source,unit FROM series_meta ORDER BY asset,tf').all() as any[];
  for (const m of metas) {
    const s = cfg.data.series.find((x) => x.asset === m.asset); if (!s) continue;
    const tf = m.tf as Tf, step = tfMs(tf);
    const ts = (db.prepare('SELECT ts FROM candles WHERE asset=? AND tf=? ORDER BY ts').all(m.asset, tf) as any[]).map((r) => r.ts as number);
    if (!ts.length) continue;
    // range: native series start at the requested backfill start (or first row if the source has a shorter retention)
    const phase = ((ts[0] % step) + step) % step;   // Nobitex bars are offset (HH:30 UTC)
    const reqStart = Math.ceil((monthsBack(now, cfg.data.backfill_months) - phase) / step) * step + phase;
    const from = Math.max(reqStart, ts[0]);
    const to = lastClosedOpen(tf, now - phase) + phase;
    const inRange = ts.filter((t) => t >= from && t <= to);
    const gaps = detectGaps(inRange, step, from, to);
    let exp = 0, unexp = 0, closedSlots = 0; const top: SeriesReport['topUnexpected'] = []; let missUnexp = 0;
    for (const g of gaps) {
      if (classifyGap(g, step, s.market, cfg.data.gaps) === 'expected_market_closed') { exp++; closedSlots += g.missing; }
      else { unexp++; missUnexp += g.missing; top.push({ start: iso(g.start), end: iso(g.end), missing: g.missing }); }
    }
    top.sort((a, b) => b.missing - a.missing);
    const expected = (to - from) / step + 1;
    out.push({ asset: m.asset, tf, source: m.source, unit: m.unit, from: iso(from), to: iso(to), expected, actual: inRange.length,
      expectedClosedSlots: closedSlots, missingUnexpected: missUnexp,
      coveragePct: +(100 * inRange.length / (expected - closedSlots)).toFixed(3), gapsUnexpected: unexp, gapsExpected: exp, topUnexpected: top.slice(0, TOP_GAPS) });
  }
  return out;
}
export function writeReport(cfg: AppCfg, db: DB, now: number): SeriesReport[] {
  const r = buildReport(cfg, db, now);
  mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  writeFileSync(path.join(ROOT, 'data/completeness.json'), JSON.stringify({ generated: iso(now), series: r }, null, 2));
  const lines = [`# گزارش کامل‌بودن داده (تولید خودکار)`, ``, `زمان تولید: ${iso(now)} (UTC)`, ``,
    `| دارایی | tf | منبع | واحد | از | تا | مورد انتظار | موجود | اسلات بسته‌بودن بازار (عادی) | کسری غیرعادی | پوشش٪ (بدون ساعات تعطیل) | تعداد حفره غیرعادی |`,
    `|---|---|---|---|---|---|---|---|---|---|---|---|`,
    ...r.map((x) => `| ${x.asset} | ${x.tf} | ${x.source} | ${x.unit} | ${x.from} | ${x.to} | ${x.expected} | ${x.actual} | ${x.expectedClosedSlots} | ${x.missingUnexpected} | ${x.coveragePct} | ${x.gapsUnexpected} |`), ``];
  for (const x of r.filter((y) => y.topUnexpected.length)) {
    lines.push(`## ${x.asset} ${x.tf} — بزرگ‌ترین حفره‌های غیرعادی`, ...x.topUnexpected.map((g) => `- ${g.start} → ${g.end} (${g.missing} کندل)`), ``);
  }
  writeFileSync(path.join(ROOT, '..', 'docs', 'data-completeness.md'), lines.join('\n'));
  console.log(JSON.stringify(r.map(({ topUnexpected, ...rest }) => ({ ...rest, top: topUnexpected.slice(0, 3) })), null, 1));
  return r;
}
