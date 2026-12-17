import fs from 'node:fs';
import path from 'node:path';
import { loadEnvFile } from './env.js';
import { dirs } from './paths.js';

/** Telegram bot API base; tests point it at a fake server. */
export function telegramApiBase(): string {
  return (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/+$/, '');
}

export interface TelegramCreds {
  token: string;
  chatId: string;
}

/** Replace the bot token wherever it appears, so it never reaches a log. */
export function scrubToken(text: string, token: string | undefined): string {
  if (!token) return text;
  return text.split(token).join('<token>');
}

/** One Telegram bot API call. Throws on a network or API error, with the token scrubbed. */
export async function telegramCall(token: string, method: string, body: Record<string, unknown>): Promise<unknown> {
  const url = `${telegramApiBase()}/bot${token}/${method}`;
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    throw new Error(scrubToken(`telegram ${method}: ${(e as Error).message}`, token));
  }
  const text = await res.text();
  let json: { ok?: boolean; description?: string; result?: unknown } = {};
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  if (!res.ok || json.ok === false) {
    throw new Error(scrubToken(`telegram ${method}: HTTP ${res.status}${json.description ? `: ${json.description}` : ''}`, token));
  }
  return json.result;
}

export async function sendTelegram(creds: TelegramCreds, text: string): Promise<void> {
  await telegramCall(creds.token, 'sendMessage', { chat_id: creds.chatId, text, disable_web_page_preview: true });
}

/**
 * Notifier for one run. Reads `.env` once; a missing file means one warning
 * and no messages. A failed send is logged and never breaks the run.
 */
export class Notifier {
  private creds: TelegramCreds | null = null;
  private warned = false;
  readonly sent: string[] = [];

  constructor(
    private readonly enabled: boolean,
    private readonly roadmap: string,
    private readonly log: (msg: string) => void = (m) => console.log(m),
  ) {}

  private load(): TelegramCreds | null {
    if (this.creds) return this.creds;
    const env = loadEnvFile();
    if (!env || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      if (!this.warned) {
        this.warned = true;
        this.log(env ? 'notifications skipped: .env has no TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID (run `autopilot telegram-setup`)' : 'notifications skipped: no .env file (run `autopilot telegram-setup`)');
      }
      return null;
    }
    this.creds = { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID };
    return this.creds;
  }

  /** Send one message; never throws. */
  async send(text: string): Promise<boolean> {
    if (!this.enabled) return false;
    const creds = this.load();
    if (!creds) return false;
    this.record(text);
    try {
      await sendTelegram(creds, text);
      return true;
    } catch (e) {
      this.log(`notification failed: ${scrubToken((e as Error).message, creds.token)}`);
      return false;
    }
  }

  private record(text: string): void {
    this.sent.push(text);
    try {
      const dir = path.join(dirs.logs, this.roadmap);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'notifications.log'), `--- ${new Date().toISOString()}\n${text}\n`);
    } catch {
      // logging must never break the run
    }
  }
}
