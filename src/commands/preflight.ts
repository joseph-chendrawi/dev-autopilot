import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoFolderName } from '../config.js';
import { checkoutBase, isClean } from '../git.js';
import { dirs } from '../paths.js';
import { loadValidRoadmap, UsageError } from '../load.js';

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function tail(file: string, n: number): string {
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  return lines.slice(-n).join('\n');
}

/** Run one shell line from the repo root, writing all output to `logFile`. */
export function runShellLine(cmd: string, cwd: string, logFile: string): { status: number | null; seconds: number } {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  fs.writeSync(fd, `$ ${cmd}\n# cwd: ${cwd}\n# started: ${new Date().toISOString()}\n\n`);
  const started = Date.now();
  const r = spawnSync('bash', ['-o', 'pipefail', '-c', cmd], { cwd, stdio: ['ignore', fd, fd], env: process.env });
  const seconds = (Date.now() - started) / 1000;
  fs.writeSync(fd, `\n# exit: ${r.status ?? `signal ${r.signal}`} after ${seconds.toFixed(1)}s\n`);
  fs.closeSync(fd);
  return { status: r.status, seconds };
}

export function preflightCommand(args: string[]): number {
  const [arg] = args;
  if (!arg) throw new UsageError('usage: autopilot preflight <roadmap>');
  const { name, roadmap, config } = loadValidRoadmap(arg);

  const repos = Object.entries(roadmap.preflight).filter(([, cmds]) => cmds.length > 0);
  if (repos.length === 0) {
    console.log('roadmap has no Preflight commands');
    return 0;
  }
  const ts = stamp();
  let failed = 0;

  for (const [key, cmds] of repos) {
    console.log(`\n== ${key}`);
    const repo = config.repos[key];
    if (!repo) {
      console.log(`FAIL: "${key}" is not a repo in automation.json`);
      failed++;
      continue;
    }
    const dir = path.join(dirs.repos, repoFolderName(repo.url));
    if (!fs.existsSync(path.join(dir, '.git'))) {
      console.log(`FAIL: ${dir} is not cloned; run \`autopilot setup\` first`);
      failed++;
      continue;
    }
    try {
      if (!isClean(dir)) {
        console.log(`FAIL: ${dir} has uncommitted changes; preflight runs only on a clean clone`);
        failed++;
        continue;
      }
      checkoutBase(dir, repo.base);
    } catch (e) {
      console.log(`FAIL: could not update ${repo.base}: ${(e as Error).message}`);
      failed++;
      continue;
    }

    cmds.forEach((cmd, i) => {
      const logFile = path.join(dirs.logs, name, `preflight-${ts}-${key}-${i + 1}.log`);
      process.stdout.write(`  ${cmd}\n`);
      const r = runShellLine(cmd, dir, logFile);
      if (r.status === 0) {
        console.log(`  PASS (${r.seconds.toFixed(1)}s)  ${path.relative(process.cwd(), logFile)}`);
      } else {
        failed++;
        console.log(`  FAIL exit ${r.status ?? 'signal'} (${r.seconds.toFixed(1)}s)  ${path.relative(process.cwd(), logFile)}`);
        console.log(tail(logFile, 20).split('\n').map((l) => `    | ${l}`).join('\n'));
      }
    });
  }
  console.log(failed ? `\npreflight failed: ${failed} problem(s)` : '\npreflight passed');
  return failed ? 1 : 0;
}
