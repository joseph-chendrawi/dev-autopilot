import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkoutBase, currentBranch, git, gitOut, isClean, remoteBranchExists, run } from '../src/git.js';
import { runShellLine } from '../src/commands/preflight.js';

/** A bare "origin" with a `main` branch and a clone of it, in a temp dir. */
function scratchRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-git-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const clone = path.join(root, 'clone');
  run('git', ['init', '--bare', '-b', 'main', origin]);
  run('git', ['init', '-b', 'main', work]);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const commit = (msg: string) => {
    fs.writeFileSync(path.join(work, msg), msg);
    run('git', ['add', '.'], { cwd: work });
    run('git', ['commit', '-q', '-m', msg], { cwd: work, env });
    run('git', ['push', '-q', 'origin', 'HEAD'], { cwd: work });
  };
  run('git', ['remote', 'add', 'origin', origin], { cwd: work });
  commit('one');
  run('git', ['clone', '-q', origin, clone]);
  return { root, origin, work, clone, commit };
}

test('remoteBranchExists and checkoutBase create a tracking branch and fast-forward it', () => {
  const r = scratchRepo();
  try {
    assert.equal(remoteBranchExists(r.clone, 'main'), true);
    assert.equal(remoteBranchExists(r.clone, 'dev-auto'), false);

    // Create dev-auto on origin the way `setup --create-base` does: from a remote-tracking ref.
    git(r.clone, ['push', '-q', 'origin', 'refs/remotes/origin/main:refs/heads/dev-auto']);
    assert.equal(remoteBranchExists(r.clone, 'dev-auto'), true);

    checkoutBase(r.clone, 'dev-auto');
    assert.equal(currentBranch(r.clone), 'dev-auto');
    assert.equal(gitOut(r.clone, ['rev-parse', '--abbrev-ref', '@{upstream}']), 'origin/dev-auto');
    assert.ok(isClean(r.clone));

    // Advance dev-auto on origin; checkoutBase must fast-forward the clone.
    run('git', ['fetch', '-q', 'origin'], { cwd: r.work });
    run('git', ['checkout', '-q', '-b', 'dev-auto', 'origin/dev-auto'], { cwd: r.work });
    r.commit('two');
    checkoutBase(r.clone, 'dev-auto');
    assert.ok(fs.existsSync(path.join(r.clone, 'two')));
    assert.equal(gitOut(r.clone, ['rev-parse', 'HEAD']), gitOut(r.clone, ['rev-parse', 'origin/dev-auto']));

    // A dirty tree is detected.
    fs.writeFileSync(path.join(r.clone, 'dirty'), 'x');
    assert.equal(isClean(r.clone), false);
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test('runShellLine runs from the given cwd, captures output and the exit status', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-sh-'));
  try {
    const log = path.join(root, 'logs', 'a.log');
    const ok = runShellLine('pwd && echo out && echo err >&2', root, log);
    assert.equal(ok.status, 0);
    const text = fs.readFileSync(log, 'utf8');
    assert.match(text, new RegExp(fs.realpathSync(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(text, /out\nerr\n/);
    assert.match(text, /# exit: 0/);

    const bad = runShellLine('echo before && false && echo after', root, path.join(root, 'b.log'));
    assert.equal(bad.status, 1);
    const badText = fs.readFileSync(path.join(root, 'b.log'), 'utf8');
    assert.match(badText, /before/);
    assert.doesNotMatch(badText, /^after$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
