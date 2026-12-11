/**
 * Forward paper log (DECISIONS.md R3). NODE-ONLY, deterministic, idempotent; safe to run any number of times a day.
 * Per source set (one shared signal manager + breaker per set, as in the backtest) and per track (config-v1 = 'v1'):
 *   new CLOSED 15m bars since the last run → for each bar T (time order): its 1m bars + the D1-sized windows ending at T
 *   (cfg.live.windows 3000/3000/1000; 1h/4h aggregated from 15m) → liveTick (the locked live engine path, JSON state).
 * Signals are appended to paper-log.jsonl when detected (detectedAt = close of the trigger bar; only bars ≤ T are read),
 * before any outcome is known; outcomes are appended later as separate records when the sim (sim.ts) closes the trade.
 * Append-only; duplicates are prevented by record key (read back from the log at start), so a crash between the append
 * and the state write is harmless. Bars before startTs only warm the engine (signals not opened, not logged).
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { liveTick, windowsAt, type AssetFeed } from '../core/live.js';
import { aggregate } from '../core/aggregate.js';
import type { Candle } from '../core/types.js';
import type { NewsEvent } from '../core/veto.js';
import type { Trade } from '../core/sim.js';
import { MS } from '../core/time.js';
import { preCostR } from './gate.js';

const Q = 15 * MS.minute;
export interface PaperAsset { asset: string; src: string }
export interface PaperSet { name: string; assets: PaperAsset[] }
export interface Fetchers {
  /** closed 15m bars with open time in [from, to] (from = 0: full seed history) */
  c15(src: string, asset: string, from: number, to: number, now: number): Promise<Candle[]>;
  /** closed 1m bars with open time in [from, to] */
  m1(src: string, asset: string, from: number, to: number, now: number): Promise<Candle[]>;
}
export interface PaperOpts {
  dir: string; logFile: string; track: string; sets: PaperSet[]; cfg: any; news: NewsEvent[];
  startTs: number; warmBars: number; seedFrom: number; now: number; configHash: string; commit: string; fetchers: Fetchers;
  wallClock?: () => string;
}
interface SetState { v: 1; lastTs: number; live: string | null; startedAt: string; gaps: { asset: string; ts: number }[]; fallback1m: number }

const storeFile = (o: PaperOpts, a: PaperAsset, tf: string) => path.join(o.dir, 'store', `${a.src}_${a.asset}-${tf}.json`);
function readJson<T>(f: string, d: T): T { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d; }
function writeAtomic(f: string, s: string) { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f + '.tmp', s); renameSync(f + '.tmp', f); }
function merge(old: Candle[], add: Candle[]): Candle[] {
  const m = new Map<number, Candle>(); for (const k of old) m.set(k.ts, k); for (const k of add) m.set(k.ts, k);
  return [...m.values()].sort((a, b) => a.ts - b.ts);
}
export function recordKey(r: any): string { return `${r.track}|${r.set}|${r.type}|${r.id}`; }
export function readLogKeys(file: string): Set<string> {
  const s = new Set<string>(); if (!existsSync(file)) return s;
  for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) s.add(recordKey(JSON.parse(line)));
  return s;
}
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
function signalRecord(o: PaperOpts, set: string, t: Trade, ev: any) {
  return { type: 'signal', track: o.track, set, id: t.id, asset: t.asset, src: o.sets.find((s) => s.name === set)!.assets.find((a) => a.asset === t.asset)!.src,
    setup: t.setup, dir: t.dir, score: r6(t.score), detectedAt: new Date(t.signalTs).toISOString(), triggerBarOpen: new Date(t.signalTs - Q).toISOString(),
    validUntil: new Date(t.validUntil).toISOString(), entries: t.entries.map(r6), weights: t.weights, sl: r6(t.sl0), tp: t.tp.map(r6), riskPx: r6(t.riskPx),
    tpR: ev.levels.tpR.map(r6), config_hash: o.configHash, commit: o.commit, loggedAt: o.wallClock?.() ?? new Date().toISOString() };
}
function outcomeRecord(o: PaperOpts, set: string, t: Trade) {
  const filled = t.activatedTs !== null;
  return { type: 'outcome', track: o.track, set, id: t.id, asset: t.asset, exit: t.exit, filled, nFilled: t.filled.filter(Boolean).length,
    tp1: t.tpHit[0], tp2: t.tpHit[1], tp3: t.tpHit[2], rNet: filled ? r6(t.rNet!) : 0, rPre: filled ? r6(preCostR(t)) : 0, fees: r6(t.fees),
    activatedAt: t.activatedTs ? new Date(t.activatedTs).toISOString() : null, closedAt: new Date(t.closedTs!).toISOString(),
    rule: 'sim.ts (config-v1 sim section; 1m bars of the same source; SL-first ties)', config_hash: o.configHash, commit: o.commit,
    loggedAt: o.wallClock?.() ?? new Date().toISOString() };
}

/** Bring the per-asset 15m / 1m stores up to `now` (closed bars only). */
async function updateStores(o: PaperOpts, a: PaperAsset, firstM1: number) {
  const f15 = storeFile(o, a, '15m'), f1 = storeFile(o, a, '1m');
  let c15: Candle[] = readJson(f15, [] as Candle[]);
  const last15 = c15.length ? c15[c15.length - 1].ts : 0, lastClosed = Math.floor(o.now / Q) * Q - Q;
  if (lastClosed > last15) c15 = merge(c15, (await o.fetchers.c15(a.src, a.asset, last15 ? last15 + Q : o.seedFrom, lastClosed, o.now)).filter((k) => k.ts + Q <= o.now));
  writeAtomic(f15, JSON.stringify(c15));
  let m1: Candle[] = readJson(f1, [] as Candle[]);
  const last1 = m1.length ? m1[m1.length - 1].ts : firstM1 - MS.minute, lastM1 = Math.floor(o.now / MS.minute) * MS.minute - MS.minute;
  if (lastM1 > last1) m1 = merge(m1, (await o.fetchers.m1(a.src, a.asset, last1 + MS.minute, lastM1, o.now)).filter((k) => k.ts + MS.minute <= o.now));
  writeAtomic(f1, JSON.stringify(m1));
  return { c15, m1 };
}

export interface PaperRunOut { set: string; processedBars: number; lastBar: string | null; newSignals: number; newOutcomes: number; openTrades: number; gaps: number; fallback1m: number }
export async function runPaper(o: PaperOpts): Promise<PaperRunOut[]> {
  mkdirSync(o.dir, { recursive: true });
  const keys = readLogKeys(o.logFile), outs: PaperRunOut[] = [];
  const append = (r: any) => { const k = recordKey(r); if (keys.has(k)) return false; appendFileSync(o.logFile, JSON.stringify(r) + '\n'); keys.add(k); return true; };
  const warmFrom = o.startTs - o.warmBars * Q;
  for (const set of o.sets) {
    const sf = path.join(o.dir, `state-${o.track}-${set.name}.json`);
    const S: SetState = readJson(sf, { v: 1, lastTs: warmFrom - Q, live: null, startedAt: new Date(o.startTs).toISOString(), gaps: [], fallback1m: 0 } as SetState);
    const data = new Map<string, { c15: Candle[]; c1h: Candle[]; c4h: Candle[]; idx: Map<number, number>; m1: Map<number, Candle>; cost: any }>();
    for (const a of set.assets) {
      const { c15, m1 } = await updateStores(o, a, o.startTs);
      const wm = c15.length ? c15[c15.length - 1].ts + Q : 0, c1h = aggregate(c15, '15m', '1h', wm), c4h = aggregate(c1h, '1h', '4h', wm);
      const idx = new Map<number, number>(); c15.forEach((k, i) => idx.set(k.ts, i));
      data.set(a.asset, { c15, c1h, c4h, idx, m1: new Map(m1.map((k) => [k.ts, k])), cost: o.cfg.sim.cost_profiles[a.src] });
    }
    // process bars up to the last bar closed on EVERY asset of the set
    const lastCommon = Math.min(...set.assets.map((a) => { const c = data.get(a.asset)!.c15; return c.length ? c[c.length - 1].ts : -Infinity; }));
    let processed = 0, newSig = 0, newOut = 0;
    for (let T = S.lastTs + Q; T <= lastCommon; T += Q) {
      const feeds: AssetFeed[] = [];
      for (const a of set.assets) {
        const d = data.get(a.asset)!, i15 = d.idx.get(T);
        const m1: Candle[] = []; for (let m = T; m < T + Q; m += MS.minute) { const k = d.m1.get(m); if (k) m1.push(k); }
        if (T >= o.startTs && m1.length < 15) S.fallback1m += m1.length ? 0 : 1;
        const f: AssetFeed = { asset: a.asset, cost: d.cost, m1 };
        if (i15 === undefined) { S.gaps.push({ asset: a.asset, ts: T }); }
        else f.closed15 = windowsAt(d.c15, i15, d.c1h, d.c4h, o.cfg.live.windows);
        feeds.push(f);
      }
      const r = liveTick(S.live, feeds, o.cfg, o.news, { mode: 'backtest', openSignals: T >= o.startTs });
      S.live = r.stateJson; S.lastTs = T; processed++;
      if (T >= o.startTs) {
        r.opened.forEach((t, k) => { if (append(signalRecord(o, set.name, t, r.signals[k]))) newSig++; });
        for (const t of r.closed) if (append(outcomeRecord(o, set.name, t))) newOut++;
      }
    }
    writeAtomic(sf, JSON.stringify(S));
    const open = S.live ? JSON.parse(S.live).mgr.trades.length : 0;
    outs.push({ set: set.name, processedBars: processed, lastBar: S.lastTs >= warmFrom ? new Date(S.lastTs).toISOString() : null, newSignals: newSig, newOutcomes: newOut, openTrades: open, gaps: S.gaps.length, fallback1m: S.fallback1m });
  }
  return outs;
}

/** Markdown summary regenerated from the log (the log is the source of truth). */
export function paperSummary(logFile: string, meta: { start: string; configHash: string; commit: string; runs: PaperRunOut[]; ranAt: string }): string {
  const recs = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const sig = recs.filter((r) => r.type === 'signal'), outc = new Map(recs.filter((r) => r.type === 'outcome').map((r) => [`${r.track}|${r.set}|${r.id}`, r]));
  const L: string[] = ['# لاگ پیپر رو به جلو', '', `این فایل هر بار با \`npm run paper\` از روی \`code/data/paper/paper-log.jsonl\` (فقط‌افزودنی) دوباره ساخته می‌شود. شروع: **${meta.start}**. آخرین اجرا: ${meta.ranAt} (UTC).`,
    `config_hash (SHA256 config.yaml): \`${meta.configHash}\` — commit: \`${meta.commit}\``, '',
    'ترک‌ها: `v1` = config-v1 قفل‌شده (**ترک مقایسه**؛ دروازه ۱ رد شد و فرضیه پژوهشی ثبت نشد، پس فعلاً ترک پژوهشی وجود ندارد). مجموعه‌ها: `live` = BTC از OKX + PAXG از KuCoin، `binance` = هر دو از data-api.binance.vision (مقایسه).', '',
    '| ترک/مجموعه | آخرین کندل پردازش‌شده (open, UTC) | سیگنال | بسته‌شده | پرشده | امید R قبل از هزینه | امید R بعد از هزینه | باز | حفره 15m | کندل بدون 1m |', '|---|---|---|---|---|---|---|---|---|---|'];
  const tracks = [...new Set(sig.map((s) => `${s.track}|${s.set}`)), ...meta.runs.map((r) => `v1|${r.set}`)];
  for (const k of [...new Set(tracks)]) {
    const [tr, st] = k.split('|'), ss = sig.filter((s) => s.track === tr && s.set === st), oo = ss.map((s) => outc.get(`${tr}|${st}|${s.id}`)).filter(Boolean);
    const f = oo.filter((x: any) => x.filled && x.exit !== 'END'), m = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : '—';
    const run = meta.runs.find((r) => r.set === st);
    L.push(`| ${tr}/${st} | ${run?.lastBar ?? '—'} | ${ss.length} | ${oo.length} | ${f.length} | ${m(f.map((x: any) => x.rPre))} | ${m(f.map((x: any) => x.rNet))} | ${run?.openTrades ?? '—'} | ${run?.gaps ?? '—'} | ${run?.fallback1m ?? '—'} |`);
  }
  L.push('', '## سیگنال‌ها (جدیدترین بالا)', '', '| زمان تشخیص (UTC) | ترک/مجموعه | دارایی | ستاپ | جهت | امتیاز | E1 / E2 / E3 | SL | TP1 / TP2 / TP3 | نتیجه | R بعد از هزینه |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const s of [...sig].reverse().slice(0, 50)) {
    const oc: any = outc.get(`${s.track}|${s.set}|${s.id}`), fx = (x: number) => x.toFixed(2);
    L.push(`| ${s.detectedAt} | ${s.track}/${s.set} | ${s.asset} | ${s.setup} | ${s.dir > 0 ? 'Long' : 'Short'} | ${s.score.toFixed(1)} | ${s.entries.map(fx).join(' / ')} | ${fx(s.sl)} | ${s.tp.map(fx).join(' / ')} | ${oc ? oc.exit : 'باز/در انتظار'} | ${oc ? oc.rNet.toFixed(3) : '—'} |`);
  }
  if (!sig.length) L.push('| — | — | — | — | — | — | — | — | — | هنوز سیگنالی نیست | — |');
  L.push('', 'قواعد: زمان تشخیص = بسته‌شدن کندل ماشه (هیچ کندل بعدی خوانده نمی‌شود)؛ هر سیگنال قبل از دانستن نتیجه ثبت می‌شود؛ نتیجه رکورد جدا با sim.ts (همان قواعد پله‌ای بک‌تست). این لاگ تحلیل است، نه پیشنهاد سرمایه‌گذاری.');
  return L.join('\n') + '\n';
}
