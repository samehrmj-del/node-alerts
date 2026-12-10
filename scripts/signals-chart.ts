// docs/step3-signals.html (lightweight-charts) + docs/step3-signals.png: the most recent step-3 signals per asset on 15m candles,
// with the node zone (orange band), breakout bar (setup A), signal bar, entries E1–E3 (blue), SL (red), TP1–3 (green).
// Candles after the signal are shown ONLY for visual context (the engine never saw them). Input: data/step3/<ASSET>-0.json
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { iso } from '../src/core/time.js';
const cfg: any = loadConfig(); const db = openDb(cfg.data.db_path);
const PER = Number(process.argv[2] ?? 4), BEFORE = 70, AFTER = 30, Q = 900_000;
const panels: any[] = [], summary: any[] = [];
for (const asset of ['BTCUSDT', 'PAXGUSDT']) {
  const d = JSON.parse(readFileSync(path.join(ROOT, 'data', 'step3', `${asset}-0.json`), 'utf8'));
  const sig = d.evaluated.filter((e: any) => e.signal);
  summary.push({ asset, signals: sig.length, A: sig.filter((e: any) => e.setup === 'A').length, B: sig.filter((e: any) => e.setup === 'B').length });
  const c15 = getCandles(db, asset, '15m');
  for (const s of sig.slice(-PER)) {
    const view = c15.filter((k) => k.ts >= s.ts - BEFORE * Q && k.ts <= s.ts + AFTER * Q);
    panels.push({ asset, ts: s.ts, when: iso(s.ts), setup: s.setup, dir: s.dir, score: s.score, threshold: s.threshold, zone: s.zone, bo: s.bo, lv: s.lv, parts: s.parts,
      candles: view.map((k) => ({ time: k.ts / 1000, open: k.o, high: k.h, low: k.l, close: k.c })) });
  }
}
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Step 3 — recent signals (15m)</title>
<script src="https://unpkg.com/lightweight-charts@4.2.3/dist/lightweight-charts.standalone.production.js"></script>
<style>body{font:12px system-ui,sans-serif;margin:10px;background:#0f1115;color:#ddd}.g{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.p{border:1px solid #333;padding:4px}.h{font-weight:600;margin:2px 0}.s{color:#aaa;margin-bottom:3px;font-size:11px}.c{height:330px}</style></head><body>
<div><b>Step 3 — setups A/B, veto, score</b> · Binance 15m, 24 months, detection only (no trade simulation). Summary: ${summary.map((x) => `${x.asset} ${x.signals} signals (A ${x.A}, B ${x.B})`).join(' · ')}.
Orange band = node zone used; ▲/▼ = signal bar (close = signal time); ◆ = breakout bar (A). Blue = E1/E2/E3, red = SL, green = TP1–3. Bars right of the signal are context only. Times UTC.</div>
<div class="g" id="g"></div>
<script>
const P = ${JSON.stringify(panels)};
const g = document.getElementById('g');
for (const p of P) {
  const box = document.createElement('div'); box.className = 'p'; g.appendChild(box);
  box.innerHTML = '<div class="h">' + p.asset + ' · setup ' + p.setup + ' · ' + (p.dir > 0 ? 'LONG' : 'SHORT') + ' · score ' + p.score.toFixed(1) + ' (≥' + p.threshold + ') · ' + p.when + '</div>' +
    '<div class="s">node ' + p.zone[0].toFixed(2) + '–' + p.zone[1].toFixed(2) + ' (S' + p.zone[2] + ') · risk ' + p.lv.riskAtr + '×ATR · TP R ' + p.lv.tpR.join('/') + ' · parts ' +
    Object.entries(p.parts).map(([k, v]) => k + ' ' + v).join(', ') + '</div>';
  const el = document.createElement('div'); el.className = 'c'; box.appendChild(el);
  const ch = LightweightCharts.createChart(el, { autoSize: true, layout: { background: { color: '#0f1115' }, textColor: '#ccc' },
    grid: { vertLines: { color: '#1c1f26' }, horzLines: { color: '#1c1f26' } }, timeScale: { timeVisible: true, secondsVisible: false } });
  const t0 = (p.bo ?? p.ts) / 1000 - 8 * 900, t1 = p.ts / 1000 + 8 * 900;
  const band = ch.addBaselineSeries({ baseValue: { type: 'price', price: p.zone[0] }, topFillColor1: 'rgba(255,140,0,0.35)', topFillColor2: 'rgba(255,140,0,0.35)',
    topLineColor: 'rgba(255,140,0,0.9)', bottomLineColor: 'rgba(0,0,0,0)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
  band.setData(p.candles.filter((k) => k.time >= t0 && k.time <= t1).map((k) => ({ time: k.time, value: p.zone[1] })));
  const cs = ch.addCandlestickSeries({ upColor: '#26a69a', downColor: '#ef5350', wickUpColor: '#26a69a', wickDownColor: '#ef5350', borderVisible: false });
  cs.setData(p.candles);
  const L = (price, color, title, style = 2) => cs.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title });
  p.lv.e.forEach((x, k) => L(x, '#4aa3ff', 'E' + (k + 1)));
  L(p.lv.sl, '#ff4d4d', 'SL', 0);
  p.lv.tp.forEach((x, k) => L(x, '#3ddc84', 'TP' + (k + 1)));
  const m = [{ time: p.ts / 1000, position: p.dir > 0 ? 'belowBar' : 'aboveBar', color: '#ffe14d', shape: p.dir > 0 ? 'arrowUp' : 'arrowDown', text: p.setup + ' ' + p.score.toFixed(0) }];
  if (p.bo) m.unshift({ time: p.bo / 1000, position: p.dir > 0 ? 'aboveBar' : 'belowBar', color: '#ff9f1a', shape: 'circle', text: 'BO' });
  cs.setMarkers(m);
  ch.timeScale().fitContent();
}
window.__ready = true;
</script></body></html>`;
const out = path.join(ROOT, '..', 'docs', 'step3-signals.html'); writeFileSync(out, html);
const { chromium } = await import('playwright');
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 1 });
await p.route('https://unpkg.com/**', (r) => r.fulfill({ path: path.join(ROOT, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js'), contentType: 'application/javascript' }));
await p.goto('file://' + out); await p.waitForFunction(() => (window as any).__ready === true, null, { timeout: 30000 }); await p.waitForTimeout(1500);
await p.screenshot({ path: path.join(ROOT, '..', 'docs', 'step3-signals.png'), fullPage: true }); await b.close();
console.log(JSON.stringify(summary), panels.map((x) => `${x.asset} ${x.setup} ${x.dir} ${x.when} ${x.score}`).join(' | '));
