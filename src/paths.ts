import path from 'node:path';
import fs from 'node:fs';

/** Repository root: the folder that holds automation.json, roadmaps/, state/ ... */
export const ROOT = path.resolve(import.meta.dirname, '..');

export const dirs = {
  roadmaps: path.join(ROOT, 'roadmaps'),
  state: path.join(ROOT, 'state'),
  logs: path.join(ROOT, 'logs'),
  repos: path.join(ROOT, 'repos'),
};

/**
 * Resolve a roadmap argument to a file path. A bare name maps to
 * roadmaps/<name>.md; an existing path ending in .md is used as is.
 */
export function roadmapPath(arg: string): string {
  if (arg.endsWith('.md') && fs.existsSync(arg)) return path.resolve(arg);
  return path.join(dirs.roadmaps, `${arg}.md`);
}

/** The roadmap name used for state files, logs and tags. */
export function roadmapName(arg: string): string {
  return path.basename(arg, '.md');
}
