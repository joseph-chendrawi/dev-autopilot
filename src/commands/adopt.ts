import fs from 'node:fs';
import path from 'node:path';
import { repoFolderName } from '../config.js';
import { checkoutBase, currentBranch, discardChanges, git, gitOut, isClean, localBranchExists } from '../git.js';
import { loadValidRoadmap, UsageError } from '../load.js';
import { dirs } from '../paths.js';
import { appendReport } from '../report.js';
import { saveState, syncState } from '../state.js';

/**
 * `adopt <roadmap> <step> --commit <sha>`: a step done by hand. The commit
 * must be on origin/<base>; it is tagged auto/<roadmap>/<step>, the tag is
 * pushed, the step becomes merged with reason "adopted", and a leftover
 * local step branch is deleted.
 */
export function adoptCommand(args: string[]): number {
  const usage = 'usage: autopilot adopt <roadmap> <step> --commit <sha>';
  let arg: string | null = null;
  let stepId: string | null = null;
  let commit: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--commit') {
      commit = args[++i] ?? null;
      if (!commit) throw new UsageError('--commit needs a commit sha');
    } else if (a.startsWith('-')) throw new UsageError(`unknown option: ${a}\n${usage}`);
    else if (!arg) arg = a;
    else if (!stepId) stepId = a;
    else throw new UsageError(`unexpected argument: ${a}\n${usage}`);
  }
  if (!arg || !stepId || !commit) throw new UsageError(usage);

  const { name, roadmap, config } = loadValidRoadmap(arg);
  const step = roadmap.steps.find((s) => s.id === stepId);
  if (!step) throw new UsageError(`${name}: no step ${stepId}`);
  if (!step.repo) throw new UsageError(`${name} ${stepId} has no repo`);
  const repo = config.repos[step.repo];
  const dir = path.join(dirs.repos, repoFolderName(repo.url));
  if (!fs.existsSync(path.join(dir, '.git'))) throw new UsageError(`${dir} is not cloned; run \`autopilot setup\` first`);
  const { state } = syncState(name, roadmap.steps);
  const st = state.steps[stepId];

  git(dir, ['fetch', '--prune', '-q', 'origin']);
  const full = git(dir, ['rev-parse', '-q', '--verify', `${commit}^{commit}`], { check: false });
  if (full.status !== 0) throw new UsageError(`${commit} is not a commit in ${dir} (after fetching origin)`);
  const sha = full.stdout.trim();
  if (git(dir, ['merge-base', '--is-ancestor', sha, `origin/${repo.base}`], { check: false }).status !== 0) {
    throw new UsageError(`${sha.slice(0, 7)} is not on origin/${repo.base}; adopt only accepts commits that are already merged into the base branch`);
  }

  const tag = `auto/${name}/${stepId}`;
  const existing = git(dir, ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], { check: false });
  if (existing.status === 0 && existing.stdout.trim() !== sha) {
    throw new UsageError(`tag ${tag} already exists at ${existing.stdout.trim().slice(0, 7)}, not at ${sha.slice(0, 7)}; move it by hand if that is intended`);
  }
  if (existing.status !== 0) git(dir, ['tag', tag, sha]);
  git(dir, ['push', '-q', 'origin', `refs/tags/${tag}`]);
  console.log(`tagged ${sha.slice(0, 7)} as ${tag} and pushed the tag`);

  // Leftover local step branch.
  const branch = step.branch && step.branch !== 'none' ? step.branch : st.branch ?? `step/${name}/${stepId}`;
  if (branch !== repo.base && localBranchExists(dir, branch)) {
    if (currentBranch(dir) === branch) {
      if (!isClean(dir)) discardChanges(dir);
      checkoutBase(dir, repo.base);
    }
    git(dir, ['branch', '-q', '-D', branch]);
    console.log(`deleted leftover local branch ${branch}`);
  }

  const now = new Date().toISOString();
  const previous = st.state;
  state.steps[stepId] = {
    ...st, state: 'merged', mergeCommit: sha, tag, reason: 'adopted', finishedAt: now, updatedAt: now,
    startedAt: st.startedAt ?? now,
  };
  state.updatedAt = now;
  saveState(state);
  const file = appendReport({
    roadmap: name, stepId, title: step.title, mode: step.mode ?? 'auto', mergeCommit: sha, tag, rounds: st.rounds,
    prNumber: st.pr, prUrl: st.prUrl ?? null, how: 'adopted', prBody: null, mergeMethod: config.merge, base: repo.base,
  });
  console.log(`${stepId} (${step.title}): merged (adopted; was ${previous}). Report entry appended to ${path.relative(process.cwd(), file)}.`);
  return 0;
}
