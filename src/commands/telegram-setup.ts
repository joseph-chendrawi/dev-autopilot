import fs from 'node:fs';
import { envFile, loadEnvFile, writeEnvFile } from '../env.js';
import { UsageError } from '../load.js';
import { scrubToken, sendTelegram, telegramCall } from '../notify.js';

/** Read one line from stdin without echoing it (raw mode on a TTY; a plain line otherwise). */
export function readSecret(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c: string) => { data += c; });
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0].trim()));
      stdin.on('error', reject);
      return;
    }
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          reject(new UsageError('cancelled'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.on('data', onData);
  });
}

interface Update {
  update_id: number;
  message?: { chat: { id: number; type: string; title?: string; username?: string; first_name?: string } };
  edited_message?: Update['message'];
  channel_post?: Update['message'];
  my_chat_member?: { chat: { id: number; type: string; title?: string; username?: string; first_name?: string } };
}

/** The chat of the latest update, whatever kind it is. */
export function latestChat(updates: Update[]): { id: number; label: string } | null {
  const sorted = [...updates].sort((a, b) => b.update_id - a.update_id);
  for (const u of sorted) {
    const chat = u.message?.chat ?? u.edited_message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat;
    if (chat) return { id: chat.id, label: chat.title ?? chat.username ?? chat.first_name ?? chat.type };
  }
  return null;
}

/**
 * `telegram-setup`: asks for the bot token without echoing it, finds the chat
 * id from the bot's latest update, writes .env with mode 600 and sends a test
 * message. The token is never printed.
 */
export async function telegramSetupCommand(args: string[]): Promise<number> {
  if (args.length) throw new UsageError('usage: autopilot telegram-setup');
  console.log('Telegram setup. First create a bot with @BotFather (/newbot) and send your new bot any message from your Telegram account.');
  const token = await readSecret('Bot token (not echoed): ');
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new UsageError('that does not look like a bot token (expected <digits>:<letters>)');
  try {
    const me = (await telegramCall(token, 'getMe', {})) as { username?: string };
    console.log(`bot: @${me.username ?? '?'}`);
    const updates = (await telegramCall(token, 'getUpdates', { limit: 100 })) as Update[];
    const chat = latestChat(updates ?? []);
    if (!chat) throw new UsageError('the bot has no messages yet: open Telegram, send the bot a message, then run telegram-setup again');
    const chatId = String(chat.id);
    const existing = loadEnvFile();
    writeEnvFile({ TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId });
    console.log(`${existing ? 'updated' : 'wrote'} ${envFile} (mode ${(fs.statSync(envFile).mode & 0o777).toString(8)}) with the token and chat id ${chatId} (${chat.label})`);
    await sendTelegram({ token, chatId }, `autopilot: Telegram notifications are set up on this machine (${new Date().toISOString()}).`);
    console.log('test message sent');
    return 0;
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(scrubToken((e as Error).message, token));
  }
}
