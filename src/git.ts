import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class CommandError extends Error {
  constructor(
    public readonly command: string,
    public readonly status: number | null,
    public readonly output: string,
  ) {
    super(`${command} failed (exit ${status ?? 'signal'})\n${output.trim()}`);
  }
}

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run a command and capture its output. Throws on a non-zero exit unless `check` is false. */
export function run(cmd: string, args: string[], opts: SpawnSyncOptions & { check?: boolean } = {}): RunResult {
  const { check = true, ...rest } = opts;
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...rest });
  const stdout = String(r.stdout ?? '');
  const stderr = String(r.stderr ?? '');
  if (r.error) throw new CommandError(`${cmd} ${args.join(' ')}`, null, r.error.message);
  if (check && r.status !== 0) throw new CommandError(`${cmd} ${args.join(' ')}`, r.status, stdout + stderr);
  return { status: r.status, stdout, stderr };
}

export function git(cwd: string, args: string[], opts: { check?: boolean } = {}): RunResult {
  return run('git', args, { cwd, ...opts });
}

export function gitOut(cwd: string, args: string[]): string {
  return git(cwd, args).stdout.trim();
}

export function remoteBranchExists(cwd: string, branch: string): boolean {
  const r = git(cwd, ['ls-remote', '--heads', 'origin', branch]);
  return r.stdout.trim().length > 0;
}

export function localBranchExists(cwd: string, branch: string): boolean {
  return git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { check: false }).status === 0;
}

export function remoteBranchDelete(cwd: string, branch: string): void {
  git(cwd, ['push', '-q', 'origin', '--delete', branch]);
}

export function isClean(cwd: string): boolean {
  return gitOut(cwd, ['status', '--porcelain']) === '';
}

export function currentBranch(cwd: string): string {
  return gitOut(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

/**
 * Check out `branch` tracking origin/<branch> and fast-forward it to the
 * remote. Never resets or discards local commits: a non-fast-forward state
 * is an error.
 */
export function checkoutBase(cwd: string, branch: string): void {
  git(cwd, ['fetch', '--prune', 'origin']);
  if (!localBranchExists(cwd, branch)) {
    git(cwd, ['checkout', '--track', '-b', branch, `origin/${branch}`]);
  } else {
    if (currentBranch(cwd) !== branch) git(cwd, ['checkout', branch]);
    git(cwd, ['branch', `--set-upstream-to=origin/${branch}`, branch]);
    git(cwd, ['merge', '--ff-only', `origin/${branch}`]);
  }
}

/** `refname sha` for every ref, so a session that commits, tags, stashes or pushes is noticed. */
export function refsSnapshot(cwd: string): string {
  return gitOut(cwd, ['for-each-ref', '--format=%(refname) %(objectname)']) + '\nHEAD ' + gitOut(cwd, ['rev-parse', 'HEAD']);
}

/**
 * Hash of the whole working tree (tracked and untracked, not ignored) as a
 * git tree object, computed through a throwaway index. The index and HEAD
 * are left untouched.
 */
export function treeFingerprint(cwd: string): string {
  const tmp = path.join(os.tmpdir(), `autopilot-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmp };
  try {
    run('git', ['read-tree', 'HEAD'], { cwd, env });
    run('git', ['add', '-A', '--', '.'], { cwd, env });
    return run('git', ['write-tree'], { cwd, env }).stdout.trim();
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Full diff of the working tree (tracked and untracked files) against `ref`, through a throwaway index. */
export function diffAgainst(cwd: string, ref: string): string {
  const tmp = path.join(os.tmpdir(), `autopilot-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmp };
  try {
    run('git', ['read-tree', 'HEAD'], { cwd, env });
    run('git', ['add', '-A', '--', '.'], { cwd, env });
    return run('git', ['diff', '--cached', '--no-color', ref], { cwd, env }).stdout;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Discard every uncommitted change in the clone, keeping ignored files (local config). */
export function discardChanges(cwd: string): void {
  git(cwd, ['reset', '-q', '--hard']);
  git(cwd, ['clean', '-fdq']);
}
