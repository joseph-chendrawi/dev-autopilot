import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyLocalFiles } from '../src/localfiles.js';
import { run } from '../src/git.js';

test('copyLocalFiles copies listed gitignored files and refuses tracked, unignored or missing ones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-local-'));
  try {
    const clone = path.join(root, 'clone');
    const from = path.join(root, 'from');
    fs.mkdirSync(path.join(clone, 'functions'), { recursive: true });
    fs.mkdirSync(path.join(from, 'functions'), { recursive: true });
    run('git', ['init', '-q', '-b', 'main', clone]);
    fs.writeFileSync(path.join(clone, '.gitignore'), 'functions/secret.json\n');
    fs.writeFileSync(path.join(clone, 'functions', 'tracked.json'), '{"tracked":true}');
    run('git', ['add', '.'], { cwd: clone });
    run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: clone });

    fs.writeFileSync(path.join(from, 'functions', 'secret.json'), '{"a":1}');
    fs.writeFileSync(path.join(from, 'functions', 'tracked.json'), '{"tracked":"changed"}');
    fs.writeFileSync(path.join(from, 'functions', 'plain.json'), '{"plain":1}');
    fs.writeFileSync(path.join(from, 'functions', 'unlisted.json'), 'never copied');

    const repo = {
      url: 'x', base: 'b', baseFrom: 'c', localFilesFrom: from,
      localFiles: ['functions/secret.json', 'functions/tracked.json', 'functions/plain.json', 'functions/missing.json'],
    };
    const first = copyLocalFiles(clone, repo);
    assert.deepEqual(first.map((a) => [a.file, a.action]), [
      ['functions/secret.json', 'copied'],
      ['functions/tracked.json', 'refused'],
      ['functions/plain.json', 'refused'],
      ['functions/missing.json', 'refused'],
    ]);
    assert.match(first[1].reason!, /git tracks/);
    assert.match(first[2].reason!, /not gitignored/);
    assert.match(first[3].reason!, /does not exist/);
    assert.equal(fs.readFileSync(path.join(clone, 'functions', 'secret.json'), 'utf8'), '{"a":1}');
    assert.equal(fs.readFileSync(path.join(clone, 'functions', 'tracked.json'), 'utf8'), '{"tracked":true}');
    assert.equal(fs.existsSync(path.join(clone, 'functions', 'plain.json')), false);
    assert.equal(fs.existsSync(path.join(clone, 'functions', 'unlisted.json')), false);
    assert.equal(run('git', ['status', '--porcelain'], { cwd: clone }).stdout, '');

    // Unchanged source: nothing to do. Changed source: copied again.
    assert.equal(copyLocalFiles(clone, repo)[0].action, 'same');
    fs.writeFileSync(path.join(from, 'functions', 'secret.json'), '{"a":2}');
    assert.equal(copyLocalFiles(clone, repo)[0].action, 'copied');
    assert.equal(fs.readFileSync(path.join(clone, 'functions', 'secret.json'), 'utf8'), '{"a":2}');

    // Tilde expansion in localFilesFrom.
    const home = os.homedir();
    const rel = path.relative(home, from);
    if (!rel.startsWith('..')) {
      assert.equal(copyLocalFiles(clone, { ...repo, localFilesFrom: `~/${rel}` })[0].action, 'same');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
