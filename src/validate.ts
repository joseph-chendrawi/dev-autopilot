import { MODES, type Roadmap, type Step } from './roadmap.js';

export interface Problem {
  /** Step id the problem belongs to, or '-' for a roadmap-level problem. */
  step: string;
  message: string;
}

export function validateRoadmap(roadmap: Roadmap, repoKeys: string[]): Problem[] {
  const problems: Problem[] = [];
  const add = (step: string, message: string) => problems.push({ step, message });

  if (!roadmap.title) add('-', 'roadmap has no `# Title` heading');
  if (roadmap.steps.length === 0) add('-', 'roadmap has no steps under `## Steps`');

  // Unique ids.
  const seen = new Map<string, Step>();
  for (const s of roadmap.steps) {
    const first = seen.get(s.id);
    if (first) add(s.id, `duplicate step id (first defined at line ${first.line}, again at line ${s.line})`);
    else seen.set(s.id, s);
  }

  for (const s of roadmap.steps) {
    if (s.yamlError) add(s.id, s.yamlError);
    if (s.repo === undefined && s.mode === undefined && !s.yamlError) {
      add(s.id, 'missing yaml block with repo, branch, mode, depends');
    }

    if (s.repo === undefined) add(s.id, '`repo` is missing');
    else if (!repoKeys.includes(s.repo)) {
      add(s.id, `repo "${s.repo}" is not a key in automation.json (known: ${repoKeys.join(', ')})`);
    }

    if (s.mode === undefined) add(s.id, '`mode` is missing');
    else if (!(MODES as readonly string[]).includes(s.mode)) {
      add(s.id, `mode "${s.mode}" is not one of ${MODES.join('|')}`);
    }

    for (const dep of s.depends) {
      if (!seen.has(dep)) add(s.id, `depends on "${dep}", which is not a step in this roadmap`);
    }

    if (s.mode === 'auto' || s.mode === 'review') {
      if (!s.prompt) add(s.id, `${s.mode} step has no **Prompt**`);
      if (s.verify.length === 0) add(s.id, `${s.mode} step has no **Verify** commands`);
    }
    if (s.mode === 'gated' && !s.gate) add(s.id, 'gated step has no **Gate**');
  }

  for (const cycle of findCycles(roadmap.steps)) {
    add(cycle[0], `dependency cycle: ${cycle.join(' -> ')}`);
  }

  return problems;
}

/** Every distinct dependency cycle, each as a closed path (`a -> b -> a`). */
export function findCycles(steps: Step[]): string[][] {
  const deps = new Map<string, string[]>();
  for (const s of steps) if (!deps.has(s.id)) deps.set(s.id, s.depends);

  const WHITE = 0, GREY = 1, BLACK = 2;
  const colour = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const reported = new Set<string>();

  const visit = (id: string) => {
    colour.set(id, GREY);
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      if (!deps.has(dep)) continue; // unknown dependency: reported elsewhere
      const c = colour.get(dep) ?? WHITE;
      if (c === WHITE) visit(dep);
      else if (c === GREY) {
        const cycle = stack.slice(stack.indexOf(dep));
        // Rotate so the smallest id comes first, giving a stable key per cycle.
        const min = cycle.reduce((a, b) => (a < b ? a : b));
        const rotated = [...cycle.slice(cycle.indexOf(min)), ...cycle.slice(0, cycle.indexOf(min))];
        const key = rotated.join('>');
        if (!reported.has(key)) {
          reported.add(key);
          cycles.push([...rotated, rotated[0]]);
        }
      }
    }
    stack.pop();
    colour.set(id, BLACK);
  };

  for (const id of deps.keys()) if ((colour.get(id) ?? WHITE) === WHITE) visit(id);
  return cycles;
}

export function formatProblems(problems: Problem[]): string {
  return problems.map((p) => `  [${p.step}] ${p.message}`).join('\n');
}
