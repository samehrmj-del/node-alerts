// Builds docs/step2-nodes.html (lightweight-charts from CDN) with the nodes computed at the last CLOSED 15m bar,
// then renders docs/step2-nodes.png with headless Chromium (playwright).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { atr, ema } from '../src/core/indicators.js';
import { computeNodesAt } from '../src/core/nodes.js';
import { iso } from '../src/core/time.js';
const cfg: any = loadConfig(); const db = openDb(cfg.data.db_path);
const SHOW = 288;
const assets = ['BTCUSDT', cfg.data.gold_asset ?? 'PAXGUSDT'];
const data = assets.map((asset) => {
  const c15 = getCandles(db, asset, '15m'), c1h = getCandles(db, asset, '1h');
  const a = atr(c15, cfg.indicators.atr_len), i = c15.length - 1;
  const r = computeNodesAt(c15, i, a, c1h, cfg.nodes, cfg.node_detail);
  const e20 = ema(c15.map((k) => k.c), 20);
  const view = c15.slice(-SHOW);
  return {
    asset, asOf: iso(r.asOf), close: r.close, atr: r.atr, profile: r.profile,
    nodes: r.nodes.map((z) => ({ low: z.low, high: z.high, strength: Math.round(z.strength), touches: z.touches, volRatio: +z.volRatio.toFixed(2), origin1h: z.origin1h, sources: z.sources, parts: z.parts })),
    rejected: r.all.length - r.nodes.length,
    candles: view.map((k) => ({ time: k.ts / 1000, open: k.o, high: k.h, low: k.l, close: k.c })),
    ema20: view.map((k, j) => ({ time: k.ts / 1000, value: e20[c15.length - SHOW + j] })),
  };
});
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Step 2 — trading nodes (15m)</title>
<script src="https://unpkg.com/lightweight-charts@4.2.3/dist/lightweight-charts.standalone.production.js"></script>
<style>body{font:13px system-ui,sans-serif;margin:12px;background:#0f1115;color:#ddd}h2{margin:14px 0 4px;font-size:15px}.c{height:460px;border:1px solid #333}
.n{color:#aaa;margin:4px 0 6px}table{border-collapse:collapse;font-size:12px;margin:4px 0 14px}td,th{border:1px solid #333;padding:2px 6px;text-align:right}</style></head><body>
<div>Step 2 nodes — computed at the last closed 15m candle, no lookahead. Bands = kept nodes (strength ≥ ${cfg.nodes.min_strength}, ≤ ${cfg.nodes.max_distance_atr}×ATR15 from price), label = strength. Lines: POC (yellow), VAH/VAL (blue dashed). Last ${SHOW} candles (3 days). Times UTC.</div>
<div id="root"></div>
<script>
const DATA = ${JSON.stringify(data)};
const root = document.getElementById('root');
for (const d of DATA) {
  const h = document.createElement('h2'); h.textContent = d.asset + ' 15m — as of ' + d.asOf + ' · close ' + d.close + ' · ATR15 ' + d.atr.toFixed(2); root.appendChild(h);
  const n = document.createElement('div'); n.className = 'n'; n.textContent = d.nodes.length + ' nodes kept, ' + d.rejected + ' rejected (weak or far)'; root.appendChild(n);
  const el = document.createElement('div'); el.className = 'c'; root.appendChild(el);
  const ch = LightweightCharts.createChart(el, { autoSize: true, layout: { background: { color: '#0f1115' }, textColor: '#ccc' },
    grid: { vertLines: { color: '#1c1f26' }, horzLines: { color: '#1c1f26' } }, timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 4 },
    localization: { timeFormatter: (t) => new Date(t * 1000).toISOString().slice(5, 16).replace('T', ' ') } });
  const t0 = d.candles[0].time, t1 = d.candles[d.candles.length - 1].time;
  for (const z of d.nodes) {
    const a = Math.min(0.45, 0.12 + z.strength / 250);
    const s = ch.addBaselineSeries({ baseValue: { type: 'price', price: z.low }, topFillColor1: 'rgba(255,140,0,' + a + ')', topFillColor2: 'rgba(255,140,0,' + a + ')',
      topLineColor: 'rgba(255,140,0,0.9)', bottomLineColor: 'rgba(0,0,0,0)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    const pts = d.candles.map((k) => ({ time: k.time, value: z.high })); s.setData(pts);
    s.createPriceLine({ price: z.high, color: 'rgba(255,140,0,0.9)', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'S' + z.strength + (z.origin1h ? ' 1h' : '') });
    s.createPriceLine({ price: z.low, color: 'rgba(255,140,0,0.5)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
  }
  const cs = ch.addCandlestickSeries({ upColor: '#26a69a', downColor: '#ef5350', wickUpColor: '#26a69a', wickDownColor: '#ef5350', borderVisible: false });
  cs.setData(d.candles);
  const e = ch.addLineSeries({ color: 'rgba(200,200,255,0.6)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }); e.setData(d.ema20);
  if (d.profile) {
    cs.createPriceLine({ price: d.profile.poc, color: '#f5d742', lineWidth: 2, lineStyle: 0, axisLabelVisible: true, title: 'POC' });
    cs.createPriceLine({ price: d.profile.vah, color: '#4aa3ff', lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: 'VAH' });
    cs.createPriceLine({ price: d.profile.val, color: '#4aa3ff', lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: 'VAL' });
  }
  ch.timeScale().fitContent();
  const tb = document.createElement('table');
  tb.innerHTML = '<tr><th>low</th><th>high</th><th>strength</th><th>vol</th><th>touch</th><th>1h</th><th>fresh</th><th>vol ratio</th><th>touches</th><th>source</th></tr>' +
    d.nodes.slice().reverse().map((z) => '<tr><td>' + z.low.toFixed(2) + '</td><td>' + z.high.toFixed(2) + '</td><td><b>' + z.strength + '</b></td><td>' + z.parts.volume.toFixed(1) + '</td><td>' + z.parts.touches.toFixed(1) +
      '</td><td>' + z.parts.origin_1h + '</td><td>' + z.parts.fresh + '</td><td>' + z.volRatio + '</td><td>' + z.touches + '</td><td>' + z.sources.join('+') + '</td></tr>').join('');
  root.appendChild(tb);
}
window.__ready = true;
</script></body></html>`;
const out = path.join(ROOT, '..', 'docs', 'step2-nodes.html'); writeFileSync(out, html);
console.log(JSON.stringify(data.map((d) => ({ asset: d.asset, asOf: d.asOf, close: d.close, atr: d.atr, profile: d.profile, nodes: d.nodes.map((z) => [z.low.toFixed(2), z.high.toFixed(2), z.strength, z.sources.join('+')]), rejected: d.rejected }))));
const { chromium } = await import('playwright');
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1400, height: 1200 }, deviceScaleFactor: 1 });
// The sandbox browser has no direct internet: serve the same CDN file from the local npm copy (identical version).
await p.route('https://unpkg.com/**', (r) => r.fulfill({ path: path.join(ROOT, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js'), contentType: 'application/javascript' }));
await p.goto('file://' + out); await p.waitForFunction(() => (window as any).__ready === true, null, { timeout: 30000 }); await p.waitForTimeout(1500);
await p.screenshot({ path: path.join(ROOT, '..', 'docs', 'step2-nodes.png'), fullPage: true }); await b.close();
