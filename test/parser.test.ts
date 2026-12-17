import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { countByMode, parseRoadmap, parseRoadmapFile } from '../src/roadmap.js';

const here = import.meta.dirname;
const fixture = (name: string) => path.join(here, 'fixtures', name);
// A snapshot of roadmaps/socket.md taken 2026-12-17; the live roadmap changes, the tests must not.
const SOCKET = fixture('socket-snapshot.md');

test('socket snapshot: title, context, preflight', () => {
  const r = parseRoadmapFile(SOCKET);
  assert.equal(r.title, 'Socket server: replace the trips cache and Redis, fix socket auth');
  assert.match(r.context.allRepos, /^You work in one repo\./);
  assert.deepEqual(Object.keys(r.context.repos), ['nest', 'flutter']);
  assert.match(r.context.repos.nest, /^App code is in `functions\/`/);
  assert.match(r.context.repos.flutter, /^Run Flutter as `fvm flutter`/);
  assert.deepEqual(Object.keys(r.preflight), ['nest', 'flutter']);
  assert.equal(r.preflight.nest.length, 1);
  assert.equal(r.preflight.flutter.length, 1);
  assert.match(r.preflight.flutter[0], /^fvm flutter pub get/);
});

test('socket snapshot: 17 steps, 9 auto, 2 review, 6 gated', () => {
  const r = parseRoadmapFile(SOCKET);
  assert.equal(r.steps.length, 17);
  assert.deepEqual(countByMode(r.steps), { auto: 9, review: 2, gated: 6, other: 0 });
});

test('socket snapshot: step 0a', () => {
  const r = parseRoadmapFile(SOCKET);
  const s = r.steps.find((x) => x.id === '0a')!;
  assert.equal(s.title, 'Socket service robustness');
  assert.equal(s.repo, 'nest');
  assert.equal(s.branch, 'fix/socket-service-robustness');
  assert.equal(s.mode, 'auto');
  assert.deepEqual(s.depends, []);
  assert.match(s.goal, /^Stop the socket service from crashing/);
  assert.match(s.prompt, /^In `functions\/src\/socket\/`:/);
  assert.match(s.prompt, /6\. `BACKLOG\.md`/);
  assert.match(s.doneWhen, /^- `grep -n "initializeBigCache"/);
  assert.equal(s.verify.length, 1);
  assert.equal(s.verify[0], 'cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent');
  assert.equal(s.gate, '');
});

test('socket snapshot: step 2e depends on 0c, 2b, 2d, 2f and has a gate', () => {
  const r = parseRoadmapFile(SOCKET);
  const s = r.steps.find((x) => x.id === '2e')!;
  assert.equal(s.mode, 'gated');
  assert.equal(s.branch, 'none');
  assert.deepEqual(s.depends, ['0c', '2b', '2d', '2f']);
  assert.match(s.gate, /^In order:/);
  assert.match(s.gate, /Evidence:/);
  assert.equal(s.prompt, '');
  assert.deepEqual(s.verify, []);
});

test('socket snapshot: step 5a is review and depends on 4a', () => {
  const r = parseRoadmapFile(SOCKET);
  const s = r.steps.find((x) => x.id === '5a')!;
  assert.equal(s.mode, 'review');
  assert.deepEqual(s.depends, ['4a']);
  assert.equal(s.verify.length, 2);
});

test('socket snapshot: steps are in file order and 0b has two verify lines', () => {
  const r = parseRoadmapFile(SOCKET);
  assert.deepEqual(
    r.steps.map((s) => s.id),
    ['0a', '0b', '0d', '0c', '1a', '1b', '2a', '2b', '2c', '2d', '2f', '2e', '3a', '3b', '4a', '5a', '5b'],
  );
  assert.deepEqual(r.steps[1].verify, [
    'cd functions && npm ci --no-audit --no-fund >/dev/null && npx tsc --noEmit && npm run lint && npx jest src --silent',
    'cd functions && grep -q "node:22-alpine" Dockerfile && ! grep -q "node:18" Dockerfile',
  ]);
  for (const s of r.steps) assert.ok(s.goal.length > 0, `${s.id} has a goal`);
});

test('fixture good.md parses', () => {
  const r = parseRoadmapFile(fixture('good.md'));
  assert.equal(r.title, 'Good roadmap');
  assert.deepEqual(r.preflight, { nest: ['echo preflight'] });
  assert.equal(r.steps.length, 3);
  assert.deepEqual(r.steps[2].depends, ['1a', '1b']);
  assert.equal(r.steps[1].repo, 'flutter');
});

test('headings and markers inside code fences are content, not structure', () => {
  const r = parseRoadmapFile(fixture('fence-aware.md'));
  assert.equal(r.title, 'Fence aware');
  assert.equal(r.steps.length, 1);
  const s = r.steps[0];
  assert.equal(s.id, '1a');
  assert.match(s.prompt, /### 9z — not a step/);
  assert.match(s.prompt, /\*\*Gate\*\*/);
  assert.match(s.prompt, /Then stop\.$/);
  assert.equal(s.gate, '');
  assert.deepEqual(s.verify, ['echo one', 'echo two']);
});

test('a step without a yaml block records no fields', () => {
  const r = parseRoadmapFile(fixture('no-yaml.md'));
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].repo, undefined);
  assert.equal(r.steps[0].mode, undefined);
  assert.equal(r.steps[0].prompt, 'P.');
});

test('depends ids that look like numbers are kept as strings', () => {
  const r = parseRoadmap('# T\n\n## Steps\n\n### 1 — one\n\n```yaml\nrepo: nest\nmode: auto\ndepends: [2, 3a]\n```\n');
  assert.deepEqual(r.steps[0].depends, ['2', '3a']);
});
