import path from 'node:path';
import fs from 'node:fs';

/** Repository root: the folder that holds src/, prompts/ and the default automation.json. */
export const ROOT = path.resolve(import.meta.dirname, '..');

/**
 * Data home: where automation.json, roadmaps/, state/, logs/ and repos/ live.
 * Normally the repository root; tests point AUTOPILOT_HOME at a scratch folder.
 */
export const HOME = process.env.AUTOPILOT_HOME ? path.resolve(process.env.AUTOPILOT_HOME) : ROOT;

export const dirs = {
  roadmaps: path.join(HOME, 'roadmaps'),
  state: path.join(HOME, 'state'),
  logs: path.join(HOME, 'logs'),
  repos: path.join(HOME, 'repos'),
  reports: path.join(HOME, 'reports'),
  prompts: path.join(ROOT, 'prompts'),
};

export const configFile = path.join(HOME, 'automation.json');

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
