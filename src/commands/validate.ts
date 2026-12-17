import fs from 'node:fs';
import { loadConfig } from '../config.js';
import { roadmapPath } from '../paths.js';
import { countByMode, parseRoadmapFile } from '../roadmap.js';
import { formatProblems, validateRoadmap } from '../validate.js';
import { UsageError } from '../load.js';

export function validateCommand(args: string[]): number {
  const [arg] = args;
  if (!arg) throw new UsageError('usage: autopilot validate <roadmap>');
  const file = roadmapPath(arg);
  if (!fs.existsSync(file)) throw new UsageError(`roadmap not found: ${file}`);
  const config = loadConfig();
  const roadmap = parseRoadmapFile(file);
  const problems = validateRoadmap(roadmap, Object.keys(config.repos));
  const counts = countByMode(roadmap.steps);

  console.log(`${file}`);
  console.log(`title: ${roadmap.title || '(none)'}`);
  const other = counts.other ? `, ${counts.other} invalid mode` : '';
  console.log(`steps: ${roadmap.steps.length} (${counts.auto} auto, ${counts.review} review, ${counts.gated} gated${other})`);
  const repos = Object.entries(roadmap.preflight).map(([k, v]) => `${k}: ${v.length} line(s)`);
  console.log(`preflight: ${repos.length ? repos.join('; ') : '(none)'}`);
  if (problems.length > 0) {
    console.log(`\n${problems.length} problem(s):`);
    console.log(formatProblems(problems));
    return 1;
  }
  console.log('valid');
  return 0;
}
