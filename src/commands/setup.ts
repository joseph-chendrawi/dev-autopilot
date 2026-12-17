import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, repoFolderName } from '../config.js';
import { checkoutBase, git, remoteBranchExists, run } from '../git.js';
import { dirs } from '../paths.js';
import { copyLocalFiles } from '../localfiles.js';
import { UsageError } from '../load.js';

export function setupCommand(args: string[]): number {
  let createBase = false;
  for (const a of args) {
    if (a === '--create-base') createBase = true;
    else throw new UsageError(`usage: autopilot setup [--create-base] (unknown argument: ${a})`);
  }
  const config = loadConfig();
  fs.mkdirSync(dirs.repos, { recursive: true });

  let failed = 0;
  for (const [key, repo] of Object.entries(config.repos)) {
    const dir = path.join(dirs.repos, repoFolderName(repo.url));
    console.log(`\n== ${key} (${dir})`);
    try {
      if (!fs.existsSync(path.join(dir, '.git'))) {
        console.log(`cloning ${repo.url}`);
        run('git', ['clone', repo.url, dir], { stdio: ['ignore', 'inherit', 'inherit'] });
      } else {
        console.log('clone exists');
      }
      git(dir, ['fetch', '--prune', 'origin']);

      if (!remoteBranchExists(dir, repo.base)) {
        if (!createBase) {
          console.log(`branch "${repo.base}" does not exist on origin. Run \`autopilot setup --create-base\` to create it from "${repo.baseFrom}".`);
          failed++;
          continue;
        }
        if (!remoteBranchExists(dir, repo.baseFrom)) {
          console.log(`cannot create "${repo.base}": "${repo.baseFrom}" does not exist on origin either`);
          failed++;
          continue;
        }
        console.log(`creating "${repo.base}" from origin/${repo.baseFrom} and pushing it`);
        // Push the remote-tracking ref of baseFrom as the new base branch. baseFrom itself is not touched.
        git(dir, ['push', 'origin', `refs/remotes/origin/${repo.baseFrom}:refs/heads/${repo.base}`]);
        git(dir, ['fetch', '--prune', 'origin']);
      }

      checkoutBase(dir, repo.base);
      const head = git(dir, ['rev-parse', '--short', 'HEAD']).stdout.trim();
      console.log(`checked out ${repo.base} at ${head}`);

      for (const a of copyLocalFiles(dir, repo)) {
        if (a.action === 'copied') console.log(`local file ${a.file}: copied from ${repo.localFilesFrom}`);
        else if (a.action === 'same') console.log(`local file ${a.file}: up to date`);
        else {
          console.log(`local file ${a.file}: REFUSED, ${a.reason}`);
          failed++;
        }
      }
    } catch (e) {
      console.log(`FAILED: ${(e as Error).message}`);
      failed++;
    }
  }
  console.log(failed ? `\n${failed} repo(s) failed` : '\nsetup done');
  return failed ? 1 : 0;
}
