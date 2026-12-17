import { spawnSync, type SpawnSyncOptions } from 'node:child_process';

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
