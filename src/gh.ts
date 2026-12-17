import { run } from './git.js';

/** `owner/repo` for a GitHub URL, else the URL itself (gh accepts URLs too). */
export function ghRepoArg(url: string): string {
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : url;
}

export interface PrInfo {
  number: number;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  mergeCommit: string | null;
  checks: unknown[];
}

function gh(cwd: string, args: string[]): string {
  return run('gh', args, { cwd }).stdout;
}

export function prCreate(cwd: string, repo: string, o: { base: string; head: string; title: string; bodyFile: string }): { number: number; url: string } {
  const out = gh(cwd, ['pr', 'create', '-R', repo, '--base', o.base, '--head', o.head, '--title', o.title, '--body-file', o.bodyFile]).trim();
  const m = /\/pull\/(\d+)\s*$/.exec(out);
  if (!m) throw new Error(`gh pr create printed no PR URL:\n${out}`);
  return { number: Number(m[1]), url: out.split('\n').pop()!.trim() };
}

export function prView(cwd: string, repo: string, number: number): PrInfo {
  const out = gh(cwd, ['pr', 'view', String(number), '-R', repo, '--json', 'number,url,state,mergeCommit,statusCheckRollup']);
  const j = JSON.parse(out) as { number: number; url: string; state: string; mergeCommit: { oid: string } | null; statusCheckRollup: unknown[] | null };
  return {
    number: j.number,
    url: j.url,
    state: j.state as PrInfo['state'],
    mergeCommit: j.mergeCommit?.oid ?? null,
    checks: j.statusCheckRollup ?? [],
  };
}

export function prMerge(cwd: string, repo: string, number: number, method: 'squash' | 'merge' | 'rebase'): void {
  gh(cwd, ['pr', 'merge', String(number), '-R', repo, `--${method}`, '--delete-branch']);
}
