/** News-calendar time handling (DECISIONS.md A15).
 *  - Event times are published in US Eastern time; ET → UTC uses the IANA zone America/New_York (DST-aware, via Intl/ICU tzdata),
 *    never a fixed −5/−4 offset. The Python builder (scripts/build-news-calendar.py) uses zoneinfo('America/New_York'); tests
 *    check every stored `ts` against this function.
 *  - Display in Tehran uses a FIXED UTC+03:30 (Iran abolished DST in 2022; IANA Asia/Tehran has no DST after 2022), so the
 *    display never depends on the host's tzdata. */
export const ET_ZONE = 'America/New_York';
export const TEHRAN_OFFSET_MS = 3.5 * 3_600_000;

const etParts = new Intl.DateTimeFormat('en-US', { timeZone: ET_ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
/** Offset of America/New_York from UTC at instant `ts` (ms; −4 h in EDT, −5 h in EST). */
export function etOffsetMs(ts: number): number {
  const p = Object.fromEntries(etParts.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return wall - Math.floor(ts / 1000) * 1000;
}
/** 'YYYY-MM-DD' + 'HH:MM' Eastern wall time → UTC ms. Throws on malformed input or a wall time that does not exist (spring-forward gap). */
export function etToUtcMs(dateEt: string, timeEt: string): number {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateEt), t = /^(\d{2}):(\d{2})$/.exec(timeEt);
  if (!d || !t) throw new Error(`bad ET date/time: ${dateEt} ${timeEt}`);
  const wall = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2]);
  // two candidates; EDT first so an ambiguous fall-back wall time resolves to the FIRST occurrence (= Python zoneinfo fold=0)
  for (const off of [-4 * 3_600_000, -5 * 3_600_000]) { const ts = wall - off; if (etOffsetMs(ts) === off) return ts; }
  throw new Error(`nonexistent ET wall time (DST gap): ${dateEt} ${timeEt}`);
}
const p2 = (n: number) => String(n).padStart(2, '0');
/** Tehran wall time at fixed UTC+03:30: 'YYYY-MM-DD HH:MM'. */
export function tehranWall(ts: number): string {
  const d = new Date(ts + TEHRAN_OFFSET_MS);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}
/** Display text for an event whose date/time is not confirmed by its official source (A16). */
export const UNCONFIRMED_FA = 'تأییدنشده';
