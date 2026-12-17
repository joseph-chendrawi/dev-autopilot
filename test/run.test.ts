import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const FAKES = path.join(ROOT, 'test', 'fakes');

interface Harness {
  root: string;
  home: string;
  origin: string;
  claudeDir: string;
  ghDir: string;
  env: NodeJS.ProcessEnv;
  cli: (args: string[]) => { status: number | null; out: string };
  state: () => Record<string, any>;
  calls: () => Array<{ n: number; args: string[]; stdin: string; cwd: string; env: Record<string, string>; resumed: string | null }>;
  ghCalls: () => Array<{ args: string[] }>;
  prs: () => Record<string, any>;
  queue: (items: unknown[]) => void;
  originGit: (args: string[]) => string;
  cleanup: () => void;
}

const gitEnv = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...env, ...gitEnv } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

/** A bare origin with `main`, an autopilot home with config and roadmap, fake claude and gh on PATH. */
function harness(roadmap: string, config: Record<string, unknown> = {}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-run-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  sh('git', ['init', '-q', '--bare', '-b', 'main', origin], root);
  sh('git', ['init', '-q', '-b', 'main', seed], root);
  fs.writeFileSync(path.join(seed, 'README.md'), 'seed\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'local.json\n');
  sh('git', ['add', '.'], seed);
  sh('git', ['commit', '-q', '-m', 'seed'], seed);
  sh('git', ['remote', 'add', 'origin', origin], seed);
  sh('git', ['push', '-q', 'origin', 'main'], seed);

  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'roadmaps'), { recursive: true });
  const localFrom = path.join(root, 'local-from');
  fs.mkdirSync(localFrom);
  fs.writeFileSync(path.join(localFrom, 'local.json'), '{"local":true}\n');
  fs.writeFileSync(path.join(home, 'automation.json'), JSON.stringify({
    repos: { nest: { url: origin, base: 'dev-auto', baseFrom: 'main', localFilesFrom: localFrom, localFiles: ['local.json'] } },
    maxFollowUps: 3,
    merge: 'squash',
    checkGraceSeconds: 0,
    checkTimeoutMinutes: 1,
    sessionTimeoutMinutes: 5,
    notify: 'none',
    ...config,
  }, null, 2));
  fs.writeFileSync(path.join(home, 'roadmaps', 'r.md'), roadmap);

  const claudeDir = path.join(root, 'fake-claude');
  const ghDir = path.join(root, 'fake-gh');
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(ghDir);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...gitEnv,
    PATH: `${FAKES}${path.delimiter}${process.env.PATH}`,
    AUTOPILOT_HOME: home,
    FAKE_CLAUDE_DIR: claudeDir,
    FAKE_GH_DIR: ghDir,
    FAKE_GH_ORIGIN: origin,
    // Credentials the runner must hide from sessions.
    GOOGLE_APPLICATION_CREDENTIALS: '/secret/sa.json',
    FIREBASE_TOKEN: 'fb-secret',
    GH_TOKEN: 'gh-secret',
    FAKE_MARKER: 'passes-through',
  };
  const cli = (args: string[]) => {
    const r = spawnSync(TSX, [path.join(ROOT, 'src', 'cli.ts'), ...args], { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const setup = cli(['setup', '--create-base']);
  assert.equal(setup.status, 0, setup.out);
  assert.match(setup.out, /local file local\.json: copied/);

  const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const listCalls = (dir: string) => {
    const calls = path.join(dir, 'calls');
    if (!fs.existsSync(calls)) return [];
    return fs.readdirSync(calls).map((f) => readJson(path.join(calls, f))).sort((a, b) => a.n - b.n);
  };
  return {
    root, home, origin, claudeDir, ghDir, env, cli,
    state: () => readJson(path.join(home, 'state', 'r.json')).steps,
    calls: () => listCalls(claudeDir),
    ghCalls: () => listCalls(ghDir),
    prs: () => (fs.existsSync(path.join(ghDir, 'prs.json')) ? readJson(path.join(ghDir, 'prs.json')) : {}),
    queue: (items) => fs.writeFileSync(path.join(claudeDir, 'queue.json'), JSON.stringify(items, null, 2)),
    originGit: (args) => sh('git', args, origin),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const step = (id: string, o: { mode?: string; depends?: string[]; verify?: string[]; branch?: string; title?: string } = {}) => `
### ${id} — ${o.title ?? `Step ${id}`}

\`\`\`yaml
repo: nest
branch: ${o.branch ?? `feat/${id}`}
mode: ${o.mode ?? 'auto'}
depends: [${(o.depends ?? []).join(', ')}]
\`\`\`

**Goal:** Goal of ${id}.

**Prompt**
Do the thing for ${id}.

**Done when**
- The file for ${id} exists.

**Verify**
\`\`\`bash
${(o.verify ?? ['true']).join('\n')}
\`\`\`
`;

const gated = (id: string, depends: string[]) => `
### ${id} — Deploy ${id}

\`\`\`yaml
repo: nest
branch: none
mode: gated
depends: [${depends.join(', ')}]
\`\`\`

**Goal:** Live.

**Gate**
- [ ] Deploy from tag \`auto/r/${depends[0]}\`.
`;

const roadmap = (steps: string) => `# Test roadmap

Date: 2026-12-17

## Context

### All repos
Shared rules for every repo.

### nest
Nest facts here.

## Steps
${steps}`;

const PASS = { pass: true, reasons: ['file present'], followUp: '' };

test('run: pass on round one → PR → merge → tag; gated dependant becomes waiting', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f a.txt', 'cat a.txt'] }) + gated('1b', ['1a'])));
  try {
    h.queue([
      { files: { 'a.txt': 'hello\n' }, result: 'Implemented.\n\n## PR note\nAdded a.txt with a greeting.' },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: PR #1 opened/);
    assert.match(r.out, /1a: merged as [0-9a-f]{7}, tagged auto\/r\/1a/);
    assert.match(r.out, /1b \(Deploy 1b\): gated step, waiting on a human/);
    assert.match(r.out, /Deploy from tag `auto\/r\/1a`/);
    assert.match(r.out, /run finished/);

    const st = h.state();
    assert.equal(st['1a'].state, 'merged');
    assert.equal(st['1a'].pr, 1);
    assert.equal(st['1a'].rounds, 1);
    assert.equal(st['1a'].tag, 'auto/r/1a');
    assert.equal(st['1a'].sessionId, 'sess-0');
    assert.equal(st['1b'].state, 'waiting');

    // Origin: squash commit on dev-auto, tag on it, branch deleted, main untouched.
    const devAuto = h.originGit(['rev-parse', 'dev-auto']);
    assert.equal(h.originGit(['rev-parse', 'auto/r/1a^{commit}']), devAuto);
    assert.equal(devAuto, st['1a'].mergeCommit);
    assert.equal(h.originGit(['show', 'dev-auto:a.txt']), 'hello');
    assert.match(h.originGit(['log', '-1', '--format=%s', 'dev-auto']), /^feat: Step 1a \(r 1a\)$/);
    assert.equal(h.originGit(['branch', '--list', 'feat/1a']), '');
    assert.equal(h.originGit(['rev-parse', 'main']), h.originGit(['rev-parse', 'dev-auto~1']));

    // Sessions.
    const calls = h.calls();
    assert.equal(calls.length, 2);
    const impl = calls[0];
    assert.deepEqual(impl.args.slice(0, 3), ['-p', '--output-format', 'json']);
    assert.ok(impl.args.includes('--permission-mode') && impl.args[impl.args.indexOf('--permission-mode') + 1] === 'bypassPermissions');
    assert.equal(impl.resumed, null);
    assert.equal(fs.realpathSync(impl.cwd), fs.realpathSync(path.join(h.home, 'repos', 'origin')));
    assert.match(impl.stdin, /Shared rules for every repo\./);
    assert.match(impl.stdin, /Nest facts here\./);
    assert.match(impl.stdin, /\*\*Goal:\*\* Goal of 1a\./);
    assert.match(impl.stdin, /Do the thing for 1a\./);
    assert.match(impl.stdin, /The file for 1a exists\./);
    assert.match(impl.stdin, /test -f a\.txt\ncat a\.txt/);
    assert.match(impl.stdin, /Do not commit, do not push/);
    assert.match(impl.stdin, /## PR note/);
    // Hidden credentials.
    assert.equal(impl.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(impl.env.FIREBASE_TOKEN, undefined);
    assert.equal(impl.env.GH_TOKEN, undefined);
    assert.equal(impl.env.FAKE_MARKER, 'passes-through');
    for (const k of ['CLOUDSDK_CONFIG', 'XDG_CONFIG_HOME', 'DOCKER_CONFIG']) {
      assert.ok(impl.env[k] && fs.existsSync(impl.env[k]) && fs.readdirSync(impl.env[k]).length === 0, `${k} points at an empty folder`);
    }

    const ver = calls[1];
    assert.ok(ver.args.includes('--restricted'));
    assert.equal(ver.args[ver.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.equal(ver.args[ver.args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(ver.args.includes('--json-schema'));
    assert.match(ver.stdin, /\*\*Goal:\*\* Goal of 1a\./);
    assert.match(ver.stdin, /Verify line 1: PASS/);
    assert.match(ver.stdin, /Verify line 2: PASS[\s\S]*hello/);
    assert.match(ver.stdin, /\+hello/);
    assert.doesNotMatch(ver.stdin, /Added a\.txt with a greeting/);

    // PR body and gh calls.
    const gh = h.ghCalls().map((c) => c.args.slice(0, 2).join(' '));
    assert.deepEqual(gh, ['pr create', 'pr view', 'pr merge', 'pr view']);
    const pr = h.prs()['1'];
    assert.equal(pr.base, 'dev-auto');
    assert.equal(pr.head, 'feat/1a');
    assert.match(pr.body, /^Implemented\.\n\n## PR note\nAdded a\.txt with a greeting\./);
    assert.match(pr.body, /## Autopilot verify[\s\S]*`test -f a\.txt`: pass[\s\S]*Verifier: pass\n- file present/);
    assert.ok(h.ghCalls()[2].args.includes('--squash') && h.ghCalls()[2].args.includes('--delete-branch'));

    // Logs.
    const logDir = path.join(h.home, 'logs', 'r', '1a', 'round-1');
    for (const f of ['implementer-prompt.md', 'implementer.json', 'verify-1.log', 'verify-2.log', 'verifier-prompt.md', 'verifier.json', 'verdict.json']) {
      assert.ok(fs.existsSync(path.join(logDir, f)), `${f} exists`);
    }
    // The clone is back on base, clean, with local file kept.
    const clone = path.join(h.home, 'repos', 'origin');
    assert.equal(sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'dev-auto');
    assert.equal(sh('git', ['status', '--porcelain'], clone), '');
    assert.ok(fs.existsSync(path.join(clone, 'local.json')));

    // status shows rounds and the PR.
    const s = h.cli(['status', 'r']);
    assert.match(s.out, /1a\s+auto\s+merged\s+1\s+#1/);
  } finally {
    h.cleanup();
  }
});

test('run: verify fails, then the verifier fails, then pass; follow-ups resume the same session', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f b.txt'] })));
  try {
    h.queue([
      { files: { 'a.txt': 'one\n' }, result: 'round 1 note' },
      { files: { 'b.txt': 'two\n' }, result: 'round 2 note' },
      { result: { pass: false, reasons: ['c.txt is missing'], followUp: 'Create c.txt too.' } },
      { files: { 'c.txt': 'three\n' }, result: 'round 3 note\n## PR note\nAll three files.' },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /round 1: verify failed \(line 1 exit 1\)/);
    assert.match(r.out, /round 2: verifier failed: c\.txt is missing/);
    assert.match(r.out, /round 3: verifier passed/);

    const calls = h.calls();
    assert.equal(calls.length, 5);
    assert.equal(calls[0].resumed, null);
    assert.equal(calls[1].resumed, 'sess-0');
    assert.match(calls[1].stdin, /Verify failed\.[\s\S]*test -f b\.txt[\s\S]*exit: 1/);
    assert.equal(calls[2].resumed, null); // the verifier is always fresh
    assert.equal(calls[3].resumed, 'sess-0');
    assert.match(calls[3].stdin, /c\.txt is missing[\s\S]*Create c\.txt too\./);
    assert.equal(calls[4].resumed, null);

    const st = h.state()['1a'];
    assert.equal(st.state, 'merged');
    assert.equal(st.rounds, 3);
    assert.match(h.prs()['1'].body, /^round 3 note\n## PR note\nAll three files\.[\s\S]*Rounds: 3/);
    assert.equal(h.originGit(['show', 'dev-auto:c.txt']), 'three');
    for (const n of [1, 2, 3]) assert.ok(fs.existsSync(path.join(h.home, 'logs', 'r', '1a', `round-${n}`, 'implementer-prompt.md')));
    assert.ok(fs.existsSync(path.join(h.home, 'logs', 'r', '1a', 'round-2', 'failure.md')));
  } finally {
    h.cleanup();
  }
});

test('run: cap reached → blocked with a reason, and an independent step still runs', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f never.txt'] }) + step('1b') + step('1c', { depends: ['1a'] })), { maxFollowUps: 1 });
  try {
    h.queue([
      { files: { 'a.txt': 'x\n' }, result: '1a round 1' },
      { files: { 'a.txt': 'y\n' }, result: '1a round 2' },
      { files: { 'b.txt': 'b\n' }, result: '1b done' },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: blocked: 1 follow-up\(s\) used, still failing/);
    assert.match(r.out, /1b: merged/);
    const st = h.state();
    assert.equal(st['1a'].state, 'blocked');
    assert.equal(st['1a'].rounds, 2);
    assert.match(st['1a'].reason, /^1 follow-up\(s\) used, still failing: verify failed \(line 1 exit 1\)$/);
    // The blocked work stays on the local branch as a wip commit, never pushed.
    const clone = path.join(h.home, 'repos', 'origin');
    assert.match(sh('git', ['log', '-1', '--format=%s', 'feat/1a'], clone), /^wip: 1a blocked after 2 round\(s\), not pushed$/);
    assert.equal(sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'dev-auto');
    assert.equal(st['1b'].state, 'merged');
    assert.equal(st['1c'].state, 'pending');
    assert.equal(h.calls()[1].resumed, 'sess-0');
    assert.equal(h.calls()[2].resumed, null);
    // Nothing of 1a reached origin.
    assert.equal(h.originGit(['branch', '--list', 'feat/1a']), '');
    const s = h.cli(['status', 'r']);
    assert.match(s.out, /1a\s+auto\s+blocked\s+2\s+-\s+-\s+blocked: 1 follow-up/);
    assert.match(s.out, /1c\s+auto\s+pending\s+0\s+-\s+1a\s+waiting on 1a \(blocked\)/);
  } finally {
    h.cleanup();
  }
});

test('run: --no-merge leaves pr-open; a later run tags a PR merged on GitHub', () => {
  const h = harness(roadmap(step('1a') + step('1b', { depends: ['1a'] })));
  try {
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'note' }, { result: PASS }]);
    const r = h.cli(['run', 'r', '--no-merge']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: left open for a human \(--no-merge\)/);
    let st = h.state();
    assert.equal(st['1a'].state, 'pr-open');
    assert.equal(st['1a'].pr, 1);
    assert.equal(st['1a'].prUrl, 'https://github.com/test/repo/pull/1');
    assert.equal(st['1b'].state, 'pending');
    // create, then the loop's reconcile looked at the open PR once before finding nothing ready.
    assert.deepEqual(h.ghCalls().map((c) => c.args.slice(0, 2).join(' ')), ['pr create', 'pr view']);
    assert.notEqual(h.originGit(['branch', '--list', 'feat/1a']), '');
    assert.match(h.cli(['status', 'r']).out, /1a\s+auto\s+pr-open\s+1\s+#1\s+-\s+waiting on human: review PR #1/);

    // A human merges PR 1 on GitHub (the fake gh does the merge), then runs again: 1a is tagged, 1b runs.
    sh(path.join(FAKES, 'gh'), ['pr', 'merge', '1', '--squash', '--delete-branch'], h.root, h.env);
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'note' }, { result: PASS }, { files: { 'b.txt': 'b\n' }, result: 'b note' }, { result: PASS }]);
    const r2 = h.cli(['run', 'r']);
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.out, /1a: PR #1 was merged on GitHub; tagging/);
    assert.match(r2.out, /1b: merged/);
    st = h.state();
    assert.equal(st['1a'].state, 'merged');
    assert.equal(st['1a'].tag, 'auto/r/1a');
    assert.equal(h.originGit(['rev-parse', 'auto/r/1a^{commit}']), st['1a'].mergeCommit);
    assert.equal(st['1b'].state, 'merged');
    assert.equal(h.originGit(['show', 'dev-auto:b.txt']), 'b');
    assert.equal(h.calls().length, 4);
  } finally {
    h.cleanup();
  }
});

test('run: a review step stops at pr-open; a PR closed without merge becomes blocked', () => {
  const h = harness(roadmap(step('1a', { mode: 'review' })));
  try {
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'note' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /left open for a human \(review step\)/);
    assert.equal(h.state()['1a'].state, 'pr-open');

    const prsFile = path.join(h.ghDir, 'prs.json');
    const prs = JSON.parse(fs.readFileSync(prsFile, 'utf8'));
    prs['1'].state = 'CLOSED';
    fs.writeFileSync(prsFile, JSON.stringify(prs));
    const r2 = h.cli(['run', 'r']);
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.out, /1a: PR #1 was closed without merging; blocked/);
    assert.equal(h.state()['1a'].state, 'blocked');
    assert.match(h.state()['1a'].reason, /closed without merging/);
  } finally {
    h.cleanup();
  }
});

test('run: a PR with checks is left pr-open until stage 3', () => {
  const h = harness(roadmap(step('1a')));
  try {
    fs.writeFileSync(path.join(h.ghDir, 'control.json'), JSON.stringify({ checks: [{ name: 'ci', status: 'IN_PROGRESS' }] }));
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'note' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /reports 1 check\(s\); check handling arrives in stage 3/);
    assert.equal(h.state()['1a'].state, 'pr-open');
    assert.match(h.state()['1a'].reason, /stage 3/);
    assert.deepEqual(h.ghCalls().map((c) => c.args.slice(0, 2).join(' ')), ['pr create', 'pr view', 'pr view']);
  } finally {
    h.cleanup();
  }
});

test('run: a session that commits fails the round; the runner undoes the commit and follows up', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f a.txt'] })));
  try {
    h.queue([
      { files: { 'a.txt': 'a\n' }, run: ['git add -A && git commit -q -m oops'], result: 'committed it' },
      { files: { 'a.txt': 'a2\n' }, result: 'fixed\n## PR note\nok' },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /round 1 failed the guard: made 1 commit\(s\) on the branch/);
    const calls = h.calls();
    assert.equal(calls.length, 3);
    assert.equal(calls[1].resumed, 'sess-0');
    assert.match(calls[1].stdin, /broke the rules[\s\S]*made 1 commit\(s\)/);
    assert.equal(h.state()['1a'].state, 'merged');
    assert.equal(h.state()['1a'].rounds, 2);
    // Exactly one runner commit landed; the session's commit did not survive.
    assert.equal(h.originGit(['rev-list', '--count', 'main..dev-auto']), '1');
    assert.doesNotMatch(h.originGit(['log', '--format=%s', 'dev-auto']), /oops/);
    assert.equal(h.originGit(['show', 'dev-auto:a.txt']), 'a2');
  } finally {
    h.cleanup();
  }
});

test('run: a session that switches branch or touches a sibling fails the round', () => {
  const h = harness(roadmap(step('1a')), { maxFollowUps: 0 });
  try {
    // Second clone acting as the sibling repo.
    const sibling = path.join(h.home, 'repos', 'sibling');
    sh('git', ['clone', '-q', h.origin, sibling], h.root);
    const cfg = JSON.parse(fs.readFileSync(path.join(h.home, 'automation.json'), 'utf8'));
    cfg.repos.flutter = { url: path.join(h.root, 'sibling.git'), base: 'dev-auto', baseFrom: 'main' };
    fs.writeFileSync(path.join(h.home, 'automation.json'), JSON.stringify(cfg));

    h.queue([{ files: { 'a.txt': 'a\n' }, run: ['git checkout -q -b elsewhere'], writeFile: path.join(sibling, 'touched.txt'), result: 'x' }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /failed the guard: switched from branch feat\/1a to elsewhere; changed git refs: refs\/heads\/elsewhere; modified the sibling repository sibling/);
    assert.equal(h.state()['1a'].state, 'blocked');
    assert.match(h.state()['1a'].reason, /0 follow-up\(s\) used, still failing: guard: switched from branch/);
    assert.equal(h.calls().length, 1);
    assert.equal(fs.existsSync(path.join(sibling, 'touched.txt')), false);
    const clone = path.join(h.home, 'repos', 'origin');
    assert.equal(sh('git', ['branch', '--list', 'elsewhere'], clone), '');
    assert.equal(sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'dev-auto');
  } finally {
    h.cleanup();
  }
});

test('run: Claude Code failure leaves the step pending with the reason and stops the run', () => {
  const h = harness(roadmap(step('1a') + step('1b')));
  try {
    h.queue([{ noOutput: true, stderr: 'Not logged in. Please run /login\n', exit: 1 }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /run stopped: 1a: Claude Code failed in round 1 \(not counted\): claude exited 1 without a JSON result: Not logged in/);
    let st = h.state();
    assert.equal(st['1a'].state, 'pending');
    assert.equal(st['1a'].rounds, 0);
    assert.match(st['1a'].reason, /Not logged in/);
    assert.equal(st['1b'].state, 'pending');
    assert.equal(h.calls().length, 1);
    assert.match(h.cli(['status', 'r']).out, /ready; last run: Claude Code failed/);

    // A usage-limit style error result after a good first round, during the verifier.
    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([
      { files: { 'a.txt': 'a\n' }, result: 'note' },
      { is_error: true, subtype: 'error_during_execution', result: "You've hit your usage limit", exit: 1 },
    ]);
    const r2 = h.cli(['run', 'r']);
    assert.equal(r2.status, 1, r2.out);
    assert.match(r2.out, /Claude Code failed in the verifier of round 1: claude reported error_during_execution: You've hit your usage limit/);
    st = h.state();
    assert.equal(st['1a'].state, 'pending');
    assert.equal(st['1a'].rounds, 0);
    assert.equal(st['1b'].state, 'pending');

    // Timeout.
    fs.rmSync(path.join(h.claudeDir, 'next'));
    const cfg = JSON.parse(fs.readFileSync(path.join(h.home, 'automation.json'), 'utf8'));
    cfg.sessionTimeoutMinutes = 0.02;
    fs.writeFileSync(path.join(h.home, 'automation.json'), JSON.stringify(cfg));
    h.queue([{ sleepMs: 4000, files: { 'a.txt': 'a\n' }, result: 'late' }]);
    const r3 = h.cli(['run', 'r']);
    assert.equal(r3.status, 1, r3.out);
    assert.match(r3.out, /session timed out after 0 min and was killed/);
    assert.equal(h.state()['1a'].state, 'pending');

    // The next run starts 1a again from a clean branch and succeeds.
    cfg.sessionTimeoutMinutes = 5;
    fs.writeFileSync(path.join(h.home, 'automation.json'), JSON.stringify(cfg));
    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'note' }, { result: PASS }, { files: { 'b.txt': 'b\n' }, result: 'note' }, { result: PASS }]);
    const r4 = h.cli(['run', 'r']);
    assert.equal(r4.status, 0, r4.out);
    assert.match(r4.out, /clone has uncommitted changes from an earlier run; discarding them/);
    assert.equal(h.state()['1a'].state, 'merged');
    assert.equal(h.state()['1b'].state, 'merged');
  } finally {
    h.cleanup();
  }
});

test('run: --only runs one step; a step left running by a crash is restarted', () => {
  const h = harness(roadmap(step('1a') + step('1b')));
  try {
    const stateFile = path.join(h.home, 'state', 'r.json');
    h.cli(['status', 'r']);
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st.steps['1b'].state = 'running';
    st.steps['1b'].rounds = 2;
    fs.writeFileSync(stateFile, JSON.stringify(st));
    h.queue([{ files: { 'b.txt': 'b\n' }, result: 'note' }, { result: PASS }]);
    const r = h.cli(['run', 'r', '--only', '1b']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1b: was left running by an earlier run; starting again from a clean branch/);
    assert.equal(h.state()['1b'].state, 'merged');
    assert.equal(h.state()['1b'].rounds, 1);
    assert.equal(h.state()['1a'].state, 'pending');
    assert.equal(h.calls().length, 2);

    const r2 = h.cli(['run', 'r', '--only', '1b']);
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.out, /already merged/);
    assert.equal(h.calls().length, 2);
    const r3 = h.cli(['run', 'r', '--only', '9z']);
    assert.equal(r3.status, 2);
    assert.match(r3.out, /no such step/);
  } finally {
    h.cleanup();
  }
});
