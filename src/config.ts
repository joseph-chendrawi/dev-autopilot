import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configFile } from './paths.js';

export interface RepoConfig {
  url: string;
  base: string;
  baseFrom: string;
  /** Folder holding gitignored local files to copy into the clone (`~` allowed). */
  localFilesFrom?: string;
  /** Paths relative to the repo root; each must be gitignored and untracked in the clone. */
  localFiles?: string[];
}

export interface Config {
  repos: Record<string, RepoConfig>;
  maxFollowUps: number;
  merge: 'squash' | 'merge' | 'rebase';
  checkGraceSeconds: number;
  checkTimeoutMinutes: number;
  /** How long one Claude Code session may run before the runner kills it. */
  sessionTimeoutMinutes: number;
  notify: string;
  /** Seconds between two reads of a PR's checks while waiting for them (default 30). */
  checkPollSeconds: number;
  /** Seconds between heartbeat lines while a session runs; 0 disables them (default 180). */
  heartbeatSeconds: number;
  /** When Claude Code is unavailable (usage limit, outage): minutes between retries (default 30). */
  pauseRetryMinutes: number;
  /** ... and how many hours to keep retrying before the run stops (default 12). */
  pauseMaxHours: number;
}

export function loadConfig(file = configFile): Config {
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
    if (repo.localFiles !== undefined) {
      if (!Array.isArray(repo.localFiles) || repo.localFiles.some((p) => typeof p !== 'string' || p.length === 0)) {
        throw new Error(`${file}: repos.${key}.localFiles must be a list of paths`);
      }
      if (repo.localFiles.length > 0 && (typeof repo.localFilesFrom !== 'string' || repo.localFilesFrom.length === 0)) {
        throw new Error(`${file}: repos.${key}.localFilesFrom is missing`);
      }
      for (const p of repo.localFiles) {
        if (path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) {
          throw new Error(`${file}: repos.${key}.localFiles: "${p}" must be relative to the repo and must not contain ".."`);
        }
      }
    }
  }
  if (!['squash', 'merge', 'rebase'].includes(raw.merge)) {
    throw new Error(`${file}: "merge" must be squash, merge or rebase`);
  }
  for (const field of ['maxFollowUps', 'checkGraceSeconds', 'checkTimeoutMinutes'] as const) {
    if (typeof raw[field] !== 'number' || raw[field] < 0) throw new Error(`${file}: "${field}" must be a number`);
  }
  if (raw.sessionTimeoutMinutes === undefined) raw.sessionTimeoutMinutes = 60;
  if (typeof raw.sessionTimeoutMinutes !== 'number' || raw.sessionTimeoutMinutes <= 0) {
    throw new Error(`${file}: "sessionTimeoutMinutes" must be a positive number`);
  }
  const defaults: Record<string, number> = { checkPollSeconds: 30, heartbeatSeconds: 180, pauseRetryMinutes: 30, pauseMaxHours: 12 };
  for (const [field, value] of Object.entries(defaults)) {
    const r = raw as unknown as Record<string, unknown>;
    if (r[field] === undefined) r[field] = value;
    else if (typeof r[field] !== 'number' || (r[field] as number) < 0) throw new Error(`${file}: "${field}" must be a number`);
  }
  if (typeof raw.notify !== 'string') raw.notify = 'none';
  return raw;
}

/** Folder name for a clone: the last path segment of the URL without .git. */
export function repoFolderName(url: string): string {
  const last = url.replace(/\/+$/, '').split(/[/:]/).pop() ?? url;
  return last.replace(/\.git$/, '');
}

/** Expand a leading `~` to the home directory. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
