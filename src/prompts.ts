import fs from 'node:fs';
import path from 'node:path';
import { dirs } from './paths.js';

/** Read prompts/<name>.md and replace every `{{key}}` with its value. */
export function renderPrompt(name: string, values: Record<string, string>): string {
  const file = path.join(dirs.prompts, `${name}.md`);
  const template = fs.readFileSync(file, 'utf8');
  return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) => {
    if (!(key in values)) throw new Error(`${file}: no value for {{${key}}}`);
    return values[key];
  });
}

/** Keep at most `max` characters, from the end, with a note when cut. */
export function tailText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `[... ${text.length - max} characters cut, showing the end ...]\n${text.slice(-max)}`;
}

/** Keep at most `max` characters, from the start, with a note when cut. */
export function headText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... ${text.length - max} characters cut ...]`;
}
