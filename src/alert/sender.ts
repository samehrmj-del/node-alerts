/**
 * Telegram transport behind an interface (A5). Default = DRY-RUN (messages written to a file).
 * The real sender reads the token ONLY from the environment (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID) on the server;
 * never from the repo, chat or the Hark vault (the vault bot token belongs to the old bot and is not used).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { FetchLike } from './nobitex.js';

export interface SendResult { ok: boolean; error?: string; messageId?: number }
/** 'ingest' (A33, architecture C): nothing is sent from the runner — messages are collected and POSTed to the Worker, which fans out
 *  per user (per-user locked daily cap there, so the runner's owner-channel cap does not apply). */
export interface AlertSender { readonly mode: 'dry_run' | 'telegram' | 'ingest'; send(text: string, meta?: Record<string, unknown>): Promise<SendResult> }

export class DryRunSender implements AlertSender {
  readonly mode = 'dry_run' as const;
  constructor(private dir: string, private clock: () => number = Date.now) {}
  async send(text: string, meta: Record<string, unknown> = {}): Promise<SendResult> {
    mkdirSync(this.dir, { recursive: true });
    const at = this.clock();
    appendFileSync(path.join(this.dir, 'telegram-dryrun.jsonl'), JSON.stringify({ at, ...meta, text }) + '\n');
    appendFileSync(path.join(this.dir, 'telegram-dryrun.txt'), `──── ${new Date(at).toISOString()} ${meta.key ?? ''}\n${text}\n\n`);
    return { ok: true };
  }
}
export class TelegramSender implements AlertSender {
  readonly mode = 'telegram' as const;
  constructor(private token: string, private chatId: string, private f: FetchLike = fetch as any, private timeoutMs = 10000) {}
  async send(text: string): Promise<SendResult> {
    try {
      const res = await this.f(`https://api.telegram.org/bot${this.token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(this.timeoutMs) });
      const j = await res.json().catch(() => ({}));
      return res.ok && j.ok ? { ok: true, messageId: j.result?.message_id } : { ok: false, error: `HTTP ${res.status} ${j.description ?? ''}`.trim() };
    } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }   // never echo the token
  }
}
/** ALERTS_MODE=telegram + TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID → real sender; anything else → dry-run. */
export function makeSender(env: Record<string, string | undefined>, outboxDir: string): AlertSender {
  if (env.ALERTS_MODE === 'telegram') {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw new Error('ALERTS_MODE=telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the environment');
    return new TelegramSender(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID);
  }
  return new DryRunSender(outboxDir);
}
/** A33: collects the formatted messages of this run (no chat id, no token, no network). */
export class CollectSender implements AlertSender {
  readonly mode = 'ingest' as const; readonly items: { key: string; text: string }[] = [];
  async send(text: string, meta: Record<string, unknown> = {}): Promise<SendResult> { this.items.push({ key: String(meta.key ?? ''), text }); return { ok: true }; }
}
