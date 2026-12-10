/** High-impact news calendar (spec §7) from the bundled JSON (data/news/usd-high-impact.json; bundled into the Worker at build). */
import type { NewsEvent } from './veto.js';
export function newsFromJson(j: { events: { ts: number; currency: string; impact: string; title: string }[] }): NewsEvent[] {
  return j.events.map((e) => ({ ts: e.ts, currency: e.currency, impact: e.impact, title: e.title })).sort((a, b) => a.ts - b.ts);
}
