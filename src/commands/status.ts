import { loadValidRoadmap, UsageError } from '../load.js';
import type { Step } from '../roadmap.js';
import { FINISHED, syncState, type RoadmapState, type StepState } from '../state.js';

export function readiness(step: Step, state: RoadmapState): string {
  const own = state.steps[step.id];
  switch (own.state) {
    case 'running':
      return 'running';
    case 'pr-open': {
      const base = step.mode === 'review'
        ? (own.pr ? `waiting on human: review PR #${own.pr}` : 'waiting on human: review PR')
        : (own.pr ? `PR #${own.pr} open; the next run continues with checks and merge` : 'PR open');
      return own.reason ? `${base} (${own.reason})` : base;
    }
    case 'waiting':
      return `waiting on human: gate (autopilot done ${state.roadmap} ${step.id})`;
    case 'blocked':
      return own.reason ? `blocked: ${own.reason}` : 'blocked';
    case 'merged':
      return own.reason === 'adopted' ? 'finished (adopted)' : 'finished';
    case 'done':
      return 'finished';
    case 'pending': {
      const unmet = step.depends.filter((d) => !FINISHED.includes(state.steps[d]?.state ?? 'pending'));
      if (unmet.length === 0) return own.reason ? `ready; last run: ${own.reason}` : 'ready';
      return `waiting on ${unmet.map((d) => `${d} (${state.steps[d]?.state ?? 'unknown'})`).join(', ')}`;
    }
  }
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c])).join('  ').trimEnd()).join('\n');
}

export function statusCommand(args: string[]): number {
  const [arg] = args;
  if (!arg) throw new UsageError('usage: autopilot status <roadmap>');
  const { name, roadmap } = loadValidRoadmap(arg);
  const { state, added } = syncState(name, roadmap.steps);
  if (added.length) console.log(`state: added ${added.length} step(s): ${added.join(', ')}\n`);

  const rows: string[][] = [['id', 'mode', 'state', 'rounds', 'pr', 'depends', 'ready']];
  for (const s of roadmap.steps) {
    const st = state.steps[s.id];
    rows.push([s.id, s.mode ?? '?', st.state, String(st.rounds), st.pr ? `#${st.pr}` : '-', s.depends.join(',') || '-', readiness(s, state)]);
  }
  const orphan = Object.keys(state.steps).filter((id) => !roadmap.steps.some((s) => s.id === id));
  console.log(table(rows));

  const by = (f: (s: StepState) => boolean) => Object.values(state.steps).filter(f).length;
  const ready = roadmap.steps.filter((s) => readiness(s, state) === 'ready').length;
  console.log(`\n${roadmap.steps.length} steps: ${by((s) => FINISHED.includes(s.state))} finished, ${ready} ready, ${by((s) => s.state === 'waiting' || s.state === 'pr-open')} waiting on human, ${by((s) => s.state === 'blocked')} blocked`);
  if (orphan.length) console.log(`in state file but not in roadmap: ${orphan.join(', ')}`);
  return 0;
}
