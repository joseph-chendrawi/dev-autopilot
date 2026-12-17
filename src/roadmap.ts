import fs from 'node:fs';
import { parse as parseYaml } from 'yaml';

export type Mode = 'auto' | 'review' | 'gated';
export const MODES: readonly Mode[] = ['auto', 'review', 'gated'];

export interface Step {
  id: string;
  title: string;
  /** 1-based line of the step heading. */
  line: number;
  /** Raw yaml fields; undefined when the yaml block is missing or broken. */
  repo?: string;
  branch?: string;
  mode?: string;
  depends: string[];
  yamlError?: string;
  goal: string;
  prompt: string;
  doneWhen: string;
  verify: string[];
  gate: string;
}

export interface Roadmap {
  title: string;
  context: { allRepos: string; repos: Record<string, string> };
  preflight: Record<string, string[]>;
  steps: Step[];
}

const FENCE = /^\s*(```+|~~~+)\s*(\S*)/;
const H1 = /^#\s+(.*)$/;
const H2 = /^##\s+(.*)$/;
const H3 = /^###\s+(.*)$/;
/** `### 0a — Title`; also accepts `–` and ` - ` as the separator. */
const STEP_HEADING = /^(\S+)(?:\s+(?:—|–|-)\s+(.*))?$/;
const MARKER = /^\*\*([^*]+?)\*\*\s*(.*)$/;

type Marker = 'goal' | 'prompt' | 'doneWhen' | 'verify' | 'gate';
const MARKERS: Record<string, Marker> = {
  'goal:': 'goal',
  goal: 'goal',
  prompt: 'prompt',
  'done when': 'doneWhen',
  verify: 'verify',
  gate: 'gate',
};

function commandLines(lines: string[]): string[] {
  return lines.map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith('#'));
}

function text(lines: string[]): string {
  return lines.join('\n').trim();
}

export function parseRoadmapFile(file: string): Roadmap {
  return parseRoadmap(fs.readFileSync(file, 'utf8'));
}

export function parseRoadmap(source: string): Roadmap {
  const lines = source.split(/\r?\n/);
  const roadmap: Roadmap = {
    title: '',
    context: { allRepos: '', repos: {} },
    preflight: {},
    steps: [],
  };

  type Section = 'none' | 'context' | 'preflight' | 'steps' | 'other';
  let section: Section = 'none';
  let contextKey: string | null = null;
  let contextLines: string[] = [];
  let preflightRepo: string | null = null;

  let step: Step | null = null;
  let marker: Marker | null = null;
  let markerLines: string[] = [];
  let yamlLines: string[] | null = null; // collecting the yaml fence of the step
  let verifyFenceLines: string[] | null = null; // collecting the bash fence under Verify

  let fence: string | null = null; // the opening fence token while inside a code block
  let fenceInfo = '';

  const flushContext = () => {
    if (section !== 'context' || contextKey === null) return;
    const body = text(contextLines);
    if (contextKey.toLowerCase() === 'all repos') roadmap.context.allRepos = body;
    else roadmap.context.repos[contextKey] = body;
    contextLines = [];
  };

  const flushMarker = () => {
    if (!step || !marker) return;
    switch (marker) {
      case 'goal':
        step.goal = text(markerLines);
        break;
      case 'prompt':
        step.prompt = text(markerLines);
        break;
      case 'doneWhen':
        step.doneWhen = text(markerLines);
        break;
      case 'gate':
        step.gate = text(markerLines);
        break;
      case 'verify':
        // Verify lines come from the fenced block only; see verifyFenceLines.
        break;
    }
    marker = null;
    markerLines = [];
  };

  const flushStep = () => {
    flushMarker();
    if (step) roadmap.steps.push(step);
    step = null;
    yamlLines = null;
    verifyFenceLines = null;
  };

  const applyYaml = (s: Step, body: string[]) => {
    try {
      const data = parseYaml(body.join('\n')) ?? {};
      if (typeof data !== 'object' || Array.isArray(data)) {
        s.yamlError = 'yaml block is not a mapping';
        return;
      }
      const d = data as Record<string, unknown>;
      if (d.repo !== undefined) s.repo = String(d.repo);
      if (d.branch !== undefined) s.branch = String(d.branch);
      if (d.mode !== undefined) s.mode = String(d.mode);
      if (d.depends !== undefined) {
        if (Array.isArray(d.depends)) s.depends = d.depends.map((x) => String(x));
        else if (d.depends === null) s.depends = [];
        else s.yamlError = '`depends` must be a list';
      }
    } catch (e) {
      s.yamlError = `yaml block does not parse: ${(e as Error).message.split('\n')[0]}`;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Inside a code fence: nothing is a heading or a marker.
    if (fence !== null) {
      const closes = line.trim().startsWith(fence) && line.trim().replace(/`|~/g, '').length === 0;
      if (closes) {
        if (yamlLines && step) {
          applyYaml(step, yamlLines);
          yamlLines = null;
        } else if (verifyFenceLines && step) {
          step.verify.push(...commandLines(verifyFenceLines));
          verifyFenceLines = null;
        } else if (section === 'preflight' && preflightRepo !== null) {
          // handled line by line below
        }
        fence = null;
        fenceInfo = '';
        if (step && marker) markerLines.push(line);
        else if (section === 'context') contextLines.push(line);
        continue;
      }
      if (yamlLines) yamlLines.push(line);
      else if (verifyFenceLines) verifyFenceLines.push(line);
      else if (section === 'preflight' && preflightRepo !== null) {
        for (const cmd of commandLines([line])) {
          (roadmap.preflight[preflightRepo] ??= []).push(cmd);
        }
      }
      if (step && marker) markerLines.push(line);
      else if (section === 'context') contextLines.push(line);
      continue;
    }

    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      fence = fenceMatch[1];
      fenceInfo = fenceMatch[2].toLowerCase();
      if (step) {
        if (fenceInfo === 'yaml' && step.repo === undefined && step.mode === undefined && !step.yamlError && marker === null) {
          yamlLines = [];
        } else if (marker === 'verify') {
          verifyFenceLines = [];
        }
      }
      if (step && marker) markerLines.push(line);
      else if (section === 'context') contextLines.push(line);
      continue;
    }

    const h1 = H1.exec(line);
    if (h1) {
      if (!roadmap.title) roadmap.title = h1[1].trim();
      continue;
    }

    const h2 = H2.exec(line);
    if (h2) {
      flushContext();
      flushStep();
      const name = h2[1].trim().toLowerCase();
      section = name === 'context' ? 'context' : name === 'preflight' ? 'preflight' : name === 'steps' ? 'steps' : 'other';
      contextKey = null;
      preflightRepo = null;
      continue;
    }

    const h3 = H3.exec(line);
    if (h3) {
      if (section === 'context') {
        flushContext();
        contextKey = h3[1].trim();
        continue;
      }
      if (section === 'steps') {
        flushStep();
        const m = STEP_HEADING.exec(h3[1].trim());
        step = {
          id: m ? m[1] : h3[1].trim(),
          title: m && m[2] !== undefined ? m[2].trim() : '',
          line: i + 1,
          depends: [],
          goal: '',
          prompt: '',
          doneWhen: '',
          verify: [],
          gate: '',
        };
        continue;
      }
      // other sections: ignore
      continue;
    }

    if (section === 'context') {
      if (contextKey !== null) contextLines.push(line);
      continue;
    }

    if (section === 'preflight') {
      const m = MARKER.exec(line.trim());
      if (m && m[2] === '') preflightRepo = m[1].trim();
      continue;
    }

    if (section === 'steps' && step) {
      const m = MARKER.exec(line.trim());
      const key = m ? MARKERS[m[1].trim().toLowerCase()] : undefined;
      if (m && key) {
        flushMarker();
        marker = key;
        // `**Goal:** text on the same line`
        if (m[2]) markerLines.push(m[2]);
        continue;
      }
      if (marker) markerLines.push(line);
      continue;
    }
  }
  flushContext();
  flushStep();
  return roadmap;
}

export function countByMode(steps: Step[]): Record<Mode | 'other', number> {
  const counts: Record<Mode | 'other', number> = { auto: 0, review: 0, gated: 0, other: 0 };
  for (const s of steps) {
    if ((MODES as readonly string[]).includes(s.mode ?? '')) counts[s.mode as Mode]++;
    else counts.other++;
  }
  return counts;
}
