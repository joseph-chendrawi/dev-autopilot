import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './paths.js';

export const envFile = path.join(HOME, '.env');

/** Parse `KEY=value` lines (quotes optional, `#` comments ignored). */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** The variables in `.env`, or null when the file is missing. */
export function loadEnvFile(file = envFile): Record<string, string> | null {
  if (!fs.existsSync(file)) return null;
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

/** Write (or update) `.env` with mode 600, keeping keys not in `values`. */
export function writeEnvFile(values: Record<string, string>, file = envFile): void {
  const current = loadEnvFile(file) ?? {};
  const merged = { ...current, ...values };
  const text = Object.entries(merged).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
