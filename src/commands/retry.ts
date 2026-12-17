import { repoFolderName } from '../config.js';
import { remoteBranchExists } from '../git.js';
import { loadValidRoadmap, UsageError } from '../load.js';
import { dirs } from '../paths.js';
import { hasCreatedBranch, saveState, syncState } from '../state.js';
import { parseRunArgs, runLoop } from './run.js';
import path from 'node:path';
import fs from 'node:fs';

/** `retry <roadmap> <step>`: a blocked step goes back to pending (if its remote branch allows it), then the run continues. */
export async function retryCommand(args: string[]): Promise<number> {
  const usage = 'usage: autopilot retry <roadmap> <step> [--no-merge] [--no-review]';
  const [arg, stepId, ...rest] = args;
  if (!arg || !stepId) throw new UsageError(usage);
  const { opts } = parseRunArgs([arg, ...rest], usage);
  const { name, roadmap, config } = loadValidRoadmap(arg);
  const step = roadmap.steps.find((s) => s.id === stepId);
  if (!step) throw new UsageError(`${name}: no step ${stepId}`);
  const { state } = syncState(name, roadmap.steps);
  const st = state.steps[stepId];
  if (st.state !== 'blocked') throw new UsageError(`${name} ${stepId} is ${st.state}, not blocked; \`retry\` is only for blocked steps`);

  // Rule: the runner may only delete a remote branch it created itself.
  if (step.repo && step.mode !== 'gated') {
    const repo = config.repos[step.repo];
    const dir = path.join(dirs.repos, repoFolderName(repo.url));
    const branch = step.branch && step.branch !== 'none' ? step.branch : `step/${name}/${stepId}`;
    if (fs.existsSync(path.join(dir, '.git')) && remoteBranchExists(dir, branch) && !hasCreatedBranch(state, step.repo, branch)) {
      throw new UsageError(`${name} ${stepId}: remote branch ${branch} exists on origin and was not created by autopilot; delete or rename it first`);
    }
  }
  const now = new Date().toISOString();
  state.steps[stepId] = { ...st, state: 'pending', reason: null, finishedAt: null, updatedAt: now };
  state.updatedAt = now;
  saveState(state);
  console.log(`${stepId} (${step.title}): back to pending (was blocked: ${st.reason ?? 'no reason recorded'}). Continuing the run.`);
  return runLoop(arg, opts);
}
