import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dirs } from './paths.js';
import { summarizeEvent, type StreamEvent } from './livelog.js';

/**
 * Environment for a Claude Code session: the runner's environment with cloud
 * and GitHub credentials hidden.
 *
 * - CLOUDSDK_CONFIG, XDG_CONFIG_HOME and DOCKER_CONFIG point at empty
 *   folders, so gcloud (~/.config/gcloud), gh (~/.config/gh/hosts.yml, also
 *   the git credential helper), firebase-tools (~/.config/configstore) and
 *   docker (~/.docker) find no login.
 * - GOOGLE_APPLICATION_CREDENTIALS, FIREBASE_TOKEN, GH_TOKEN, GITHUB_TOKEN
 *   and CLAUDE_CODE_MESSAGING_TOKEN are removed, and so are the Telegram
 *   variables the runner itself may hold.
 */
export const HIDDEN_ENV_VARS = [
  'GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID',
] as const;

export function sessionEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of HIDDEN_ENV_VARS) delete env[k];
  const empty = path.join(dirs.logs, '.session-config');
  for (const [k, sub] of [['CLOUDSDK_CONFIG', 'gcloud'], ['XDG_CONFIG_HOME', 'xdg'], ['DOCKER_CONFIG', 'docker']] as const) {
    const dir = path.join(empty, sub);
    fs.mkdirSync(dir, { recursive: true });
    env[k] = dir;
  }
  return env;
}

/**
 * Flags shared by every headless session. stream-json (which needs --verbose
 * in print mode) gives one JSON line per event, so the runner can write a
 * live log and print heartbeats; its final `result` line is the same object
 * `--output-format json` prints.
 */
const COMMON = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--strict-mcp-config', '--disable-slash-commands'];

/** Fresh implementer session: may edit files, permissions bypassed. */
export function implementerArgs(): string[] {
  return [...COMMON, '--permission-mode', 'bypassPermissions'];
}

/** Follow-up: the same implementer session resumed. */
export function followUpArgs(sessionId: string): string[] {
  return [...COMMON, '--permission-mode', 'bypassPermissions', '--resume', sessionId];
}

export const VERIFIER_SCHEMA = {
  type: 'object',
  properties: {
    pass: { type: 'boolean' },
    reasons: { type: 'array', items: { type: 'string' } },
    followUp: { type: 'string' },
  },
  required: ['pass', 'reasons', 'followUp'],
  additionalProperties: false,
};

/** Fresh verifier session: read and search tools only, nothing may prompt. */
export function verifierArgs(): string[] {
  return [
    ...COMMON,
    '--restricted',
    '--tools', 'Read,Grep,Glob',
    '--permission-mode', 'dontAsk',
    '--no-session-persistence',
    '--json-schema', JSON.stringify(VERIFIER_SCHEMA),
  ];
}

export interface ClaudeJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  num_turns?: number;
  total_cost_usd?: number;
  structured_output?: unknown;
  api_error_status?: number | null;
  [k: string]: unknown;
}

export interface SessionResult {
  /** True when Claude Code ran to completion and reported success. */
  ok: boolean;
  /** Why the session counts as a Claude Code failure, when it does. */
  failure?: string;
  /** A failure that is worth waiting out (usage limit, rate limit, API outage, network). */
  temporary?: boolean;
  json: ClaudeJson | null;
  result: string;
  sessionId: string | null;
  status: number | null;
  stdout: string;
  stderr: string;
  seconds: number;
  command: string;
  /** Tool calls seen in the stream. */
  toolCalls: number;
  liveLog: string;
}

export interface SessionOptions {
  cwd: string;
  prompt: string;
  args: string[];
  timeoutMs: number;
  /**
   * Files written: `<logBase>-prompt.md`, `<logBase>-command.txt`,
   * `<logBase>.jsonl` (every event), `<logBase>.json` (the result event),
   * `<logBase>.stderr.txt` and `<logBase>.live.log` (readable, one line per event).
   */
  logBase: string;
  env?: NodeJS.ProcessEnv;
  claudeBin?: string;
  /** Seconds between heartbeat lines; 0 disables them. */
  heartbeatSeconds?: number;
  /** Called with a heartbeat line while the session runs. */
  onHeartbeat?: (line: string) => void;
}

const RETRIABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
const RETRIABLE_TEXT = /usage limit|rate[ _-]?limit|too many requests|\b429\b|overloaded|\b5(?:00|02|03|04|29)\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network error|service unavailable|internal server error|temporarily unavailable|server error|capacity|try again later/i;

/** True for a Claude Code failure that a later retry is likely to get past. */
export function isTemporaryFailure(json: ClaudeJson | null, text: string, rateLimited: boolean): boolean {
  if (rateLimited) return true;
  if (json && typeof json.api_error_status === 'number' && RETRIABLE_STATUS.has(json.api_error_status)) return true;
  return RETRIABLE_TEXT.test(text);
}

/**
 * Run one headless Claude Code session with the prompt on stdin, writing a
 * live log as events arrive, and return its parsed result. Any outcome other
 * than a complete, successful result (not logged in, usage limit, crash,
 * timeout, bad output) is a Claude Code failure, reported in `failure`.
 */
export function runClaude(o: SessionOptions): Promise<SessionResult> {
  const bin = o.claudeBin ?? 'claude';
  fs.mkdirSync(path.dirname(o.logBase), { recursive: true });
  fs.writeFileSync(`${o.logBase}-prompt.md`, o.prompt);
  const command = `${bin} ${o.args.map(shellQuote).join(' ')}`;
  fs.writeFileSync(`${o.logBase}-command.txt`, `# cwd: ${o.cwd}\n${command}\n`);
  const liveLog = `${o.logBase}.live.log`;
  const live = fs.openSync(liveLog, 'w');
  const events = fs.openSync(`${o.logBase}.jsonl`, 'w');
  const started = Date.now();
  const stamp = () => new Date().toISOString().slice(11, 19);
  const writeLive = (line: string) => fs.writeSync(live, `${stamp()}  ${line}\n`);
  writeLive(`session starting in ${o.cwd}`);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let buffered = '';
    let resultJson: ClaudeJson | null = null;
    let toolCalls = 0;
    let lastSummary = '';
    let rateLimited = false;
    let timedOut = false;
    let spawnError: Error | null = null;

    const child = spawn(bin, o.args, { cwd: o.cwd, env: o.env ?? sessionEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', (e) => { spawnError = e; });
    child.stdin.on('error', () => { /* the child may exit before reading the prompt */ });
    child.stdin.end(o.prompt);

    const handleLine = (line: string) => {
      const t = line.trim();
      if (!t) return;
      fs.writeSync(events, `${t}\n`);
      let ev: StreamEvent | null = null;
      try {
        ev = JSON.parse(t) as StreamEvent;
      } catch {
        writeLive(`(not JSON) ${t.slice(0, 200)}`);
        return;
      }
      if (ev.type === 'result') resultJson = ev as ClaudeJson;
      if (ev.type === 'rate_limit_event') {
        const info = (ev as { rate_limit_info?: { status?: string } }).rate_limit_info;
        if (info && info.status && info.status !== 'allowed') rateLimited = true;
      }
      const summaries = summarizeEvent(ev, o.cwd);
      for (const s of summaries) {
        if (s.toolCall) toolCalls++;
        if (s.toolCall || s.text.startsWith('text')) lastSummary = s.text;
        writeLive(s.text);
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      const s = chunk.toString('utf8');
      stdout += s;
      buffered += s;
      let i: number;
      while ((i = buffered.indexOf('\n')) >= 0) {
        handleLine(buffered.slice(0, i));
        buffered = buffered.slice(i + 1);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    const timer = setTimeout(() => {
      timedOut = true;
      writeLive(`timeout after ${(o.timeoutMs / 60000).toFixed(0)} min: sending SIGTERM`);
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 10_000).unref();
    }, o.timeoutMs);

    const hb = o.heartbeatSeconds && o.heartbeatSeconds > 0 && o.onHeartbeat
      ? setInterval(() => {
        const minutes = ((Date.now() - started) / 60000);
        const elapsed = minutes >= 1 ? `${minutes.toFixed(0)} min` : `${((Date.now() - started) / 1000).toFixed(0)}s`;
        const line = `still running (${elapsed}, ${toolCalls} tool call(s)${lastSummary ? `, last: ${lastSummary.slice(0, 100)}` : ''})`;
        writeLive(`heartbeat: ${line}`);
        o.onHeartbeat!(line);
      }, o.heartbeatSeconds * 1000)
      : null;

    child.on('close', (status, signal) => {
      clearTimeout(timer);
      if (hb) clearInterval(hb);
      if (buffered.trim()) handleLine(buffered);
      const seconds = (Date.now() - started) / 1000;
      fs.writeFileSync(`${o.logBase}.stderr.txt`, `${stderr}\n# exit: ${status ?? `signal ${signal}`} after ${seconds.toFixed(1)}s\n`);
      const json = resultJson ?? parseResultJson(stdout);
      fs.writeFileSync(`${o.logBase}.json`, json ? JSON.stringify(json, null, 2) + '\n' : stdout);
      writeLive(`exit ${status ?? `signal ${signal}`} after ${seconds.toFixed(0)}s`);
      fs.closeSync(live);
      fs.closeSync(events);

      const base = { json: null, result: '', sessionId: null, status, stdout, stderr, seconds, command, toolCalls, liveLog };
      if (timedOut) {
        resolve({ ...base, ok: false, failure: `session timed out after ${(o.timeoutMs / 60000).toFixed(0)} min and was killed` });
        return;
      }
      if (spawnError) {
        resolve({ ...base, ok: false, failure: `could not start ${bin}: ${spawnError.message}` });
        return;
      }
      if (!json) {
        const tail = (stderr.trim() || stdout.trim()).split('\n').slice(-5).join('\n');
        const failure = `claude exited ${status ?? `by signal ${signal}`} without a JSON result${tail ? `: ${tail}` : ''}`;
        resolve({ ...base, ok: false, failure, temporary: isTemporaryFailure(null, tail, rateLimited) });
        return;
      }
      const result = typeof json.result === 'string' ? json.result : '';
      const sessionId = typeof json.session_id === 'string' ? json.session_id : null;
      if (status !== 0 || json.is_error || (json.subtype && json.subtype !== 'success')) {
        const why = result.trim() || stderr.trim().split('\n').slice(-3).join('\n') || `exit ${status}`;
        const failure = `claude reported ${json.subtype ?? 'an error'}: ${why.slice(0, 500)}`;
        resolve({ ...base, json, result, sessionId, ok: false, failure, temporary: isTemporaryFailure(json, `${result}\n${stderr}`, rateLimited) });
        return;
      }
      resolve({ ...base, json, result, sessionId, ok: true });
    });
  });
}

/** The result object: the whole stdout, or its last `result` JSON line when the output is a stream. */
function parseResultJson(stdout: string): ClaudeJson | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as ClaudeJson;
  } catch {
    // fall through
  }
  const lines = text.split('\n').reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object' && v.type === 'result') return v as ClaudeJson;
    } catch {
      // keep looking
    }
  }
  return null;
}

export interface Verdict {
  pass: boolean;
  reasons: string[];
  followUp: string;
}

/** The verifier's answer: structured output when present, else the JSON object in the result text. */
export function parseVerdict(json: ClaudeJson): Verdict | null {
  const candidates: unknown[] = [];
  if (json.structured_output !== undefined) candidates.push(json.structured_output);
  if (typeof json.result === 'string') {
    const text = json.result.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    for (const t of [text, fenced?.[1] ?? '']) {
      if (!t) continue;
      try {
        candidates.push(JSON.parse(t));
        continue;
      } catch {
        // try the outermost braces
      }
      const a = t.indexOf('{');
      const b = t.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          candidates.push(JSON.parse(t.slice(a, b + 1)));
        } catch {
          // not JSON
        }
      }
    }
  }
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const v = c as Record<string, unknown>;
    if (typeof v.pass !== 'boolean') continue;
    const reasons = Array.isArray(v.reasons) ? v.reasons.map(String) : [];
    const followUp = typeof v.followUp === 'string' ? v.followUp : '';
    return { pass: v.pass, reasons, followUp };
  }
  return null;
}

/**
 * The PR note from the implementer's final message: the text from the last
 * `## PR note` heading to the end (the whole message when the heading is
 * missing), without any "Generated with Claude Code" line.
 */
export function extractPrNote(result: string): string {
  const lines = result.replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  lines.forEach((l, i) => {
    if (/^#{1,3}\s*PR note\s*:?\s*$/i.test(l.trim())) start = i;
  });
  const kept = (start >= 0 ? lines.slice(start) : lines).filter((l) => !/generated with \[?claude code/i.test(l));
  return kept.join('\n').trim();
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
