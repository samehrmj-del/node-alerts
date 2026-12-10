/** Structured JSON log line; console works in Node and Cloudflare Workers. */
export function log(level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: Date.now(), level, msg, ...extra });
  if (level === 'error') console.error(line); else if (level === 'warn') console.warn(line); else console.log(line);
}
