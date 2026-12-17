import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dirs } from './paths.js';

/**
 * Environment for a Claude Code session: the runner's environment with cloud
 * and GitHub credentials hidden.
 *
 * - CLOUDSDK_CONFIG, XDG_CONFIG_HOME and DOCKER_CONFIG point at empty
 *   folders, so gcloud (~/.config/gcloud), gh (~/.config/gh/hosts.yml, also
 *   the git credential helper), firebase-tools (~/.config/configstore) and
 *   docker (~/.docker) find no login.
 * - GOOGLE_APPLICATION_CREDENTIALS, FIREBASE_TOKEN, GH_TOKEN, GITHUB_TOKEN
 *   and CLAUDE_CODE_MESSAGING_TOKEN are removed.
 */
export const HIDDEN_ENV_VARS = ['GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN'] as const;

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

/** Flags shared by every headless session. */
const COMMON = ['-p', '--output-format', 'json', '--permission-prompts', 'none', '--strict-mcp-config', '--disable-slash-commands'];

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
  [k: string]: unknown;
}

export interface SessionResult {
  /** True when Claude Code ran to completion and reported success. */
  ok: boolean;
  /** Why the session counts as a Claude Code failure, when it does. */
  failure?: string;
  json: ClaudeJson | null;
  result: string;
  sessionId: string | null;
  status: number | null;
  stdout: string;
  stderr: string;
  seconds: number;
  command: string;
}

export interface SessionOptions {
  cwd: string;
  prompt: string;
  args: string[];
  timeoutMs: number;
  /** Files written: `<logBase>-prompt.md`, `<logBase>.json`, `<logBase>.stderr.txt`. */
  logBase: string;
  env?: NodeJS.ProcessEnv;
  claudeBin?: string;
}

/**
 * Run one headless Claude Code session with the prompt on stdin and return
 * its parsed JSON result. Any outcome other than a complete, successful JSON
 * result (not logged in, usage limit, crash, timeout, bad output) is a
 * Claude Code failure, reported in `failure`.
 */
export function runClaude(o: SessionOptions): SessionResult {
  const bin = o.claudeBin ?? 'claude';
  fs.mkdirSync(path.dirname(o.logBase), { recursive: true });
  fs.writeFileSync(`${o.logBase}-prompt.md`, o.prompt);
  const command = `${bin} ${o.args.map(shellQuote).join(' ')}`;
  fs.writeFileSync(`${o.logBase}-command.txt`, `# cwd: ${o.cwd}\n${command}\n`);
  const started = Date.now();
  const r = spawnSync(bin, o.args, {
    cwd: o.cwd,
    input: o.prompt,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: o.timeoutMs,
    killSignal: 'SIGTERM',
    env: o.env ?? sessionEnv(),
  });
  const seconds = (Date.now() - started) / 1000;
  const stdout = String(r.stdout ?? '');
  const stderr = String(r.stderr ?? '');
  fs.writeFileSync(`${o.logBase}.json`, stdout);
  fs.writeFileSync(`${o.logBase}.stderr.txt`, `${stderr}\n# exit: ${r.status ?? `signal ${r.signal}`} after ${seconds.toFixed(1)}s\n`);

  const base = { json: null, result: '', sessionId: null, status: r.status, stdout, stderr, seconds, command };
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return { ...base, ok: false, failure: `session timed out after ${(o.timeoutMs / 60000).toFixed(0)} min and was killed` };
  }
  if (r.error) return { ...base, ok: false, failure: `could not start ${bin}: ${r.error.message}` };

  const json = parseResultJson(stdout);
  if (!json) {
    const tail = (stderr.trim() || stdout.trim()).split('\n').slice(-5).join('\n');
    return { ...base, ok: false, failure: `claude exited ${r.status ?? `by signal ${r.signal}`} without a JSON result${tail ? `: ${tail}` : ''}` };
  }
  const result = typeof json.result === 'string' ? json.result : '';
  const sessionId = typeof json.session_id === 'string' ? json.session_id : null;
  if (r.status !== 0 || json.is_error || (json.subtype && json.subtype !== 'success')) {
    const why = result.trim() || stderr.trim().split('\n').slice(-3).join('\n') || `exit ${r.status}`;
    return { ...base, json, result, sessionId, ok: false, failure: `claude reported ${json.subtype ?? 'an error'}: ${why.slice(0, 500)}` };
  }
  return { ...base, json, result, sessionId, ok: true };
}

/** The result object: the whole stdout, or its last JSON line when something else was printed too. */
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

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
