import fs from 'node:fs';
import path from 'node:path';
import { dirs } from './paths.js';
import type { Step } from './roadmap.js';

export type StepStatus = 'pending' | 'running' | 'pr-open' | 'waiting' | 'merged' | 'done' | 'blocked';

/** A step is finished when nothing more will happen to it in this run. */
export const FINISHED: readonly StepStatus[] = ['merged', 'done'];

export interface StepState {
  state: StepStatus;
  branch: string | null;
  pr: number | null;
  mergeCommit: string | null;
  tag: string | null;
  rounds: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Why a step is blocked, why a pending step stopped last time, or why a PR was left open. */
  reason: string | null;
  /** Claude Code session id of the implementer, kept so follow-ups resume it. */
  sessionId?: string | null;
  prUrl?: string | null;
}

export interface RoadmapState {
  version: 1;
  roadmap: string;
  createdAt: string;
  updatedAt: string;
  steps: Record<string, StepState>;
  /**
   * Remote branches the runner itself pushed, as `<repo key>:<branch>`. The
   * runner deletes or overwrites a remote branch only when it is listed here.
   */
  createdBranches?: string[];
}

export function branchKey(repoKey: string, branch: string): string {
  return `${repoKey}:${branch}`;
}

export function hasCreatedBranch(state: RoadmapState, repoKey: string, branch: string): boolean {
  return (state.createdBranches ?? []).includes(branchKey(repoKey, branch));
}

export function recordCreatedBranch(state: RoadmapState, repoKey: string, branch: string): void {
  const key = branchKey(repoKey, branch);
  state.createdBranches ??= [];
  if (!state.createdBranches.includes(key)) state.createdBranches.push(key);
}

export function forgetCreatedBranch(state: RoadmapState, repoKey: string, branch: string): void {
  const key = branchKey(repoKey, branch);
  if (state.createdBranches) state.createdBranches = state.createdBranches.filter((k) => k !== key);
}

export function stateFile(roadmap: string): string {
  return path.join(dirs.state, `${roadmap}.json`);
}

export function newStepState(now = new Date().toISOString()): StepState {
  return {
    state: 'pending',
    branch: null,
    pr: null,
    mergeCommit: null,
    tag: null,
    rounds: 0,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    reason: null,
    sessionId: null,
    prUrl: null,
  };
}

export function loadState(roadmap: string): RoadmapState | null {
  const file = stateFile(roadmap);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RoadmapState;
}

export function saveState(state: RoadmapState): void {
  fs.mkdirSync(dirs.state, { recursive: true });
  const file = stateFile(state.roadmap);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/**
 * Load the state for a roadmap, creating it when missing and adding entries
 * for steps that are new in the roadmap. Returns the state and whether it
 * was written.
 */
export function syncState(roadmap: string, steps: Step[]): { state: RoadmapState; changed: boolean; added: string[] } {
  const now = new Date().toISOString();
  let state = loadState(roadmap);
  let changed = false;
  if (!state) {
    state = { version: 1, roadmap, createdAt: now, updatedAt: now, steps: {}, createdBranches: [] };
    changed = true;
  }
  const added: string[] = [];
  for (const s of steps) {
    if (!state.steps[s.id]) {
      state.steps[s.id] = newStepState(now);
      added.push(s.id);
      changed = true;
    }
  }
  if (changed) {
    state.updatedAt = now;
    saveState(state);
  }
  return { state, changed, added };
}
