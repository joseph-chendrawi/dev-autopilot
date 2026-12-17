import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.js';

export interface RepoConfig {
  url: string;
  base: string;
  baseFrom: string;
}

export interface Config {
  repos: Record<string, RepoConfig>;
  maxFollowUps: number;
  merge: string;
  checkGraceSeconds: number;
  checkTimeoutMinutes: number;
  notify: string;
}

export function loadConfig(file = path.join(ROOT, 'automation.json')): Config {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Config;
  if (!raw.repos || typeof raw.repos !== 'object') {
    throw new Error(`${file}: "repos" is missing`);
  }
  for (const [key, repo] of Object.entries(raw.repos)) {
    for (const field of ['url', 'base', 'baseFrom'] as const) {
      if (typeof repo[field] !== 'string' || repo[field].length === 0) {
        throw new Error(`${file}: repos.${key}.${field} is missing`);
      }
    }
  }
  return raw;
}

/** Folder name for a clone: the last path segment of the URL without .git. */
export function repoFolderName(url: string): string {
  const last = url.replace(/\/+$/, '').split(/[/:]/).pop() ?? url;
  return last.replace(/\.git$/, '');
}
