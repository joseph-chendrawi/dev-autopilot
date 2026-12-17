import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readiness } from '../src/commands/status.js';
import { newStepState, type RoadmapState } from '../src/state.js';
import type { Step } from '../src/roadmap.js';

const step = (id: string, depends: string[], mode = 'auto'): Step =>
  ({ id, depends, title: '', line: 0, goal: '', prompt: '', doneWhen: '', verify: [], gate: '', mode, repo: 'nest' });

const state = (states: Record<string, string>): RoadmapState => ({
  version: 1,
  roadmap: 'r',
  createdAt: '',
  updatedAt: '',
  steps: Object.fromEntries(Object.entries(states).map(([id, s]) => [id, { ...newStepState(), state: s as never }])),
});

test('readiness', () => {
  const st = state({ a: 'merged', b: 'done', c: 'pending', d: 'pending', e: 'running', f: 'waiting', g: 'blocked', h: 'pr-open', i: 'pr-open', j: 'merged' });
  st.steps.j.reason = 'adopted';
  assert.equal(readiness(step('c', ['a', 'b']), st), 'ready');
  assert.equal(readiness(step('d', ['a', 'c', 'e']), st), 'waiting on c (pending), e (running)');
  assert.equal(readiness(step('e', []), st), 'running');
  assert.equal(readiness(step('f', []), st), 'waiting on human: gate (autopilot done r f)');
  assert.equal(readiness(step('g', []), st), 'blocked');
  assert.equal(readiness(step('h', [], 'review'), st), 'waiting on human: review PR');
  assert.equal(readiness(step('i', []), st), 'PR open');
  assert.equal(readiness(step('a', []), st), 'finished');
  assert.equal(readiness(step('j', []), st), 'finished (adopted)');
});
