import { loadValidRoadmap, UsageError } from '../load.js';
import { saveState, syncState } from '../state.js';
import { parseRunArgs, runLoop } from './run.js';

/** `done <roadmap> <step>`: a gated step in state waiting is marked done, then the run continues. */
export async function doneCommand(args: string[]): Promise<number> {
  const usage = 'usage: autopilot done <roadmap> <step> [--no-merge] [--no-review]';
  const [arg, stepId, ...rest] = args;
  if (!arg || !stepId) throw new UsageError(usage);
  const { opts } = parseRunArgs([arg, ...rest], usage);
  const { name, roadmap } = loadValidRoadmap(arg);
  const step = roadmap.steps.find((s) => s.id === stepId);
  if (!step) throw new UsageError(`${name}: no step ${stepId}`);
  if (step.mode !== 'gated') throw new UsageError(`${name} ${stepId} is a ${step.mode} step, not gated; \`done\` is only for gated steps`);
  const { state } = syncState(name, roadmap.steps);
  const st = state.steps[stepId];
  if (st.state !== 'waiting') throw new UsageError(`${name} ${stepId} is ${st.state}, not waiting; \`done\` is only for a gated step the run has reached`);
  const now = new Date().toISOString();
  state.steps[stepId] = { ...st, state: 'done', reason: null, finishedAt: now, updatedAt: now };
  state.updatedAt = now;
  saveState(state);
  console.log(`${stepId} (${step.title}): done. Continuing the run.`);
  return runLoop(arg, opts);
}
