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
  checks: Check[];
}

/** One check on a PR, normalised from a CheckRun or a StatusContext. */
export interface Check {
  name: string;
  state: 'pending' | 'success' | 'failure';
  /** The raw status/conclusion, for messages. */
  detail: string;
  url: string | null;
}

/**
 * Every gh read asks for explicit --json fields: on this machine a bare
 * `gh pr view` fails with a "Projects (classic) is being deprecated" GraphQL
 * error because the default field set includes project cards.
 */
function gh(cwd: string, args: string[]): string {
  return run('gh', args, { cwd }).stdout;
}

export function prCreate(cwd: string, repo: string, o: { base: string; head: string; title: string; bodyFile: string }): { number: number; url: string } {
  const out = gh(cwd, ['pr', 'create', '-R', repo, '--base', o.base, '--head', o.head, '--title', o.title, '--body-file', o.bodyFile]).trim();
  const m = /\/pull\/(\d+)\s*$/.exec(out);
  if (!m) throw new Error(`gh pr create printed no PR URL:\n${out}`);
  return { number: Number(m[1]), url: out.split('\n').pop()!.trim() };
}

const PR_VIEW_FIELDS = 'number,url,state,mergeCommit,statusCheckRollup';

interface RawCheck {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
  workflowName?: string;
}

/** Normalise one statusCheckRollup item. */
export function normaliseCheck(c: RawCheck): Check {
  const name = c.name ?? c.context ?? 'check';
  const url = c.detailsUrl ?? c.targetUrl ?? null;
  if (c.__typename === 'StatusContext' || (c.state && !c.status)) {
    const s = (c.state ?? '').toUpperCase();
    const state = s === 'SUCCESS' ? 'success' : s === 'FAILURE' || s === 'ERROR' ? 'failure' : 'pending';
    return { name, state, detail: s || 'PENDING', url };
  }
  const status = (c.status ?? '').toUpperCase();
  const conclusion = (c.conclusion ?? '').toUpperCase();
  if (status !== 'COMPLETED') return { name, state: 'pending', detail: status || 'QUEUED', url };
  const green = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
  return { name, state: green.includes(conclusion) ? 'success' : 'failure', detail: conclusion || 'COMPLETED', url };
}

export function prView(cwd: string, repo: string, number: number): PrInfo {
  const out = gh(cwd, ['pr', 'view', String(number), '-R', repo, '--json', PR_VIEW_FIELDS]);
  const j = JSON.parse(out) as { number: number; url: string; state: string; mergeCommit: { oid: string } | null; statusCheckRollup: RawCheck[] | null };
  return {
    number: j.number,
    url: j.url,
    state: j.state as PrInfo['state'],
    mergeCommit: j.mergeCommit?.oid ?? null,
    checks: (j.statusCheckRollup ?? []).map(normaliseCheck),
  };
}

export function prMerge(cwd: string, repo: string, number: number, method: 'squash' | 'merge' | 'rebase'): void {
  gh(cwd, ['pr', 'merge', String(number), '-R', repo, `--${method}`, '--delete-branch']);
}

/**
 * The failing output of one check. For a GitHub Actions job (details URL
 * `.../actions/runs/<run>/job/<job>`) that is `gh run view --job <job>
 * --log-failed`; otherwise only the name, state and URL are known.
 */
export function checkFailureOutput(cwd: string, repo: string, check: Check): string {
  const header = `### Check "${check.name}": ${check.detail}${check.url ? ` (${check.url})` : ''}`;
  const m = check.url ? /\/actions\/runs\/(\d+)(?:\/jobs?\/(\d+))?/.exec(check.url) : null;
  if (!m) return `${header}\n(no GitHub Actions log available for this check)`;
  const args = m[2] ? ['run', 'view', '-R', repo, '--job', m[2], '--log-failed'] : ['run', 'view', m[1], '-R', repo, '--log-failed'];
  const r = run('gh', args, { cwd, check: false });
  const text = (r.stdout + r.stderr).trim();
  return `${header}\n\`\`\`\n${text || `(gh ${args.join(' ')} printed nothing)`}\n\`\`\``;
}
