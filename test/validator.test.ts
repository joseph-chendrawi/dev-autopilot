import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseRoadmapFile } from '../src/roadmap.js';
import { findCycles, validateRoadmap, type Problem } from '../src/validate.js';

const here = import.meta.dirname;
const REPOS = ['nest', 'flutter'];
const validate = (name: string): Problem[] =>
  validateRoadmap(parseRoadmapFile(path.join(here, 'fixtures', name)), REPOS);
const messages = (p: Problem[]) => p.map((x) => `[${x.step}] ${x.message}`).join('\n');

test('socket snapshot is valid', () => {
  const r = parseRoadmapFile(path.join(here, 'fixtures', 'socket-snapshot.md'));
  assert.deepEqual(validateRoadmap(r, REPOS), []);
});

test('good.md is valid', () => {
  assert.deepEqual(validate('good.md'), []);
});

test('duplicate ids', () => {
  const p = validate('duplicate-id.md');
  assert.equal(p.length, 1, messages(p));
  assert.equal(p[0].step, '1a');
  assert.match(p[0].message, /duplicate step id/);
});

test('depends on a missing id', () => {
  const p = validate('missing-depends.md');
  assert.equal(p.length, 1, messages(p));
  assert.deepEqual(p[0], { step: '1a', message: 'depends on "9z", which is not a step in this roadmap' });
});

test('dependency cycles, including a self-dependency', () => {
  const p = validate('cycle.md');
  const cycles = p.filter((x) => /cycle/.test(x.message));
  assert.equal(cycles.length, 2, messages(p));
  assert.ok(cycles.some((x) => x.message === 'dependency cycle: 1a -> 1c -> 1b -> 1a'), messages(p));
  assert.ok(cycles.some((x) => x.step === '2a' && x.message === 'dependency cycle: 2a -> 2a'), messages(p));
});

test('findCycles reports each cycle once', () => {
  const steps = (ids: Record<string, string[]>) =>
    Object.entries(ids).map(([id, depends]) => ({ id, depends, title: '', line: 0, goal: '', prompt: '', doneWhen: '', verify: [], gate: '' }));
  assert.deepEqual(findCycles(steps({ a: ['b'], b: ['a'], c: ['a'] })), [['a', 'b', 'a']]);
  assert.deepEqual(findCycles(steps({ a: [], b: ['a'], c: ['a', 'b'] })), []);
});

test('unknown repo', () => {
  const p = validate('unknown-repo.md');
  assert.equal(p.length, 1, messages(p));
  assert.equal(p[0].step, '1a');
  assert.match(p[0].message, /repo "android" is not a key in automation.json/);
});

test('bad mode', () => {
  const p = validate('bad-mode.md');
  assert.equal(p.length, 1, messages(p));
  assert.deepEqual(p[0], { step: '1a', message: 'mode "manual" is not one of auto|review|gated' });
});

test('auto step without Prompt', () => {
  const p = validate('auto-no-prompt.md');
  assert.deepEqual(p, [{ step: '1a', message: 'auto step has no **Prompt**' }]);
});

test('auto step without Verify', () => {
  const p = validate('auto-no-verify.md');
  assert.deepEqual(p, [{ step: '1a', message: 'auto step has no **Verify** commands' }]);
});

test('review step without Prompt and Verify reports both', () => {
  const p = validate('review-no-prompt-verify.md');
  assert.deepEqual(p, [
    { step: '1a', message: 'review step has no **Prompt**' },
    { step: '1a', message: 'review step has no **Verify** commands' },
  ]);
});

test('gated step without Gate', () => {
  const p = validate('gated-no-gate.md');
  assert.deepEqual(p, [{ step: '1a', message: 'gated step has no **Gate**' }]);
});

test('step without a yaml block', () => {
  const p = validate('no-yaml.md');
  assert.ok(p.some((x) => x.step === '1a' && /missing yaml block/.test(x.message)), messages(p));
  assert.ok(p.some((x) => x.step === '1a' && /`repo` is missing/.test(x.message)), messages(p));
  assert.ok(p.some((x) => x.step === '1a' && /`mode` is missing/.test(x.message)), messages(p));
});

test('every problem carries its step id', () => {
  for (const f of ['duplicate-id.md', 'missing-depends.md', 'cycle.md', 'unknown-repo.md', 'bad-mode.md', 'auto-no-prompt.md', 'auto-no-verify.md', 'gated-no-gate.md', 'no-yaml.md']) {
    const p = validate(f);
    assert.ok(p.length > 0, `${f} should have problems`);
    for (const x of p) assert.notEqual(x.step, '-', `${f}: ${x.message}`);
    assert.ok(p.some((x) => x.step === '1a'), `${f}: no problem names step 1a`);
  }
});
