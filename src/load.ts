import fs from 'node:fs';
import { loadConfig, type Config } from './config.js';
import { roadmapName, roadmapPath } from './paths.js';
import { parseRoadmapFile, type Roadmap } from './roadmap.js';
import { formatProblems, validateRoadmap } from './validate.js';

export class UsageError extends Error {}

/** Parse and validate a roadmap; exits with a message when it has problems. */
export function loadValidRoadmap(arg: string, config: Config = loadConfig()): { name: string; file: string; roadmap: Roadmap; config: Config } {
  const file = roadmapPath(arg);
  if (!fs.existsSync(file)) throw new UsageError(`roadmap not found: ${file}`);
  const roadmap = parseRoadmapFile(file);
  const problems = validateRoadmap(roadmap, Object.keys(config.repos));
  if (problems.length > 0) {
    throw new UsageError(`${file}: ${problems.length} problem(s)\n${formatProblems(problems)}`);
  }
  return { name: roadmapName(arg), file, roadmap, config };
}
