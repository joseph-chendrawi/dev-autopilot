import fs from 'node:fs';
import path from 'node:path';
import { expandHome, type RepoConfig } from './config.js';
import { git } from './git.js';

export interface LocalFileAction {
  file: string;
  /** copied | same | refused */
  action: 'copied' | 'same' | 'refused';
  reason?: string;
}

/** True when `rel` is matched by the clone's ignore rules. */
export function isIgnored(dir: string, rel: string): boolean {
  return git(dir, ['check-ignore', '-q', '--', rel], { check: false }).status === 0;
}

/** True when `rel` is in the index (tracked). */
export function isTracked(dir: string, rel: string): boolean {
  return git(dir, ['ls-files', '--error-unmatch', '--', rel], { check: false }).status === 0;
}

/**
 * Copy each configured local file into the clone when it is missing or
 * differs. Refuses a file that git tracks or that is not gitignored in the
 * clone. Copies nothing that is not listed.
 */
export function copyLocalFiles(dir: string, repo: RepoConfig): LocalFileAction[] {
  const files = repo.localFiles ?? [];
  if (files.length === 0) return [];
  const from = expandHome(repo.localFilesFrom ?? '');
  const out: LocalFileAction[] = [];
  for (const rel of files) {
    const src = path.join(from, rel);
    const dst = path.join(dir, rel);
    if (!fs.existsSync(src)) {
      out.push({ file: rel, action: 'refused', reason: `source ${src} does not exist` });
      continue;
    }
    if (isTracked(dir, rel)) {
      out.push({ file: rel, action: 'refused', reason: 'git tracks this file in the clone' });
      continue;
    }
    if (!isIgnored(dir, rel)) {
      out.push({ file: rel, action: 'refused', reason: 'not gitignored in the clone (git check-ignore)' });
      continue;
    }
    const srcBytes = fs.readFileSync(src);
    if (fs.existsSync(dst) && fs.readFileSync(dst).equals(srcBytes)) {
      out.push({ file: rel, action: 'same' });
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, srcBytes, { mode: 0o600 });
    out.push({ file: rel, action: 'copied' });
  }
  return out;
}
