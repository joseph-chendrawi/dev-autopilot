import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const FAKES = path.join(ROOT, 'test', 'fakes');
const FAKE_TOKEN = '123456789:AAFakeTokenFakeTokenFakeTokenFakeTok';

interface Harness {
  root: string;
  home: string;
  origin: string;
  claudeDir: string;
  ghDir: string;
  tgDir: string;
  env: NodeJS.ProcessEnv;
  cli: (args: string[], input?: string) => { status: number | null; out: string };
  state: () => Record<string, any>;
  rawState: () => Record<string, any>;
  calls: () => Array<{ n: number; args: string[]; stdin: string; cwd: string; env: Record<string, string>; resumed: string | null }>;
  ghCalls: () => Array<{ args: string[] }>;
  prs: () => Record<string, any>;
  queue: (items: unknown[]) => void;
  control: (c: Record<string, unknown>) => void;
  telegram: () => Array<{ method: string; token: string; body: any }>;
  originGit: (args: string[]) => string;
  report: () => string;
  cleanup: () => void;
}

const gitEnv = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...env, ...gitEnv } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

function waitFor(file: string, ms = 5000): void {
  const until = Date.now() + ms;
  while (!fs.existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** A bare origin with `main`, an autopilot home with config and roadmap, fake claude and gh on PATH, optionally a fake Telegram API. */
function harness(roadmap: string, config: Record<string, unknown> = {}, o: { telegram?: boolean; envFile?: boolean } = {}): Harness {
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
    checkPollSeconds: 0.05,
    heartbeatSeconds: 0,
    sessionTimeoutMinutes: 5,
    notify: o.telegram ? 'telegram' : 'none',
    ...config,
  }, null, 2));
  fs.writeFileSync(path.join(home, 'roadmaps', 'r.md'), roadmap);

  const claudeDir = path.join(root, 'fake-claude');
  const ghDir = path.join(root, 'fake-gh');
  const tgDir = path.join(root, 'fake-telegram');
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(ghDir);
  fs.mkdirSync(tgDir);
  let tgServer: ChildProcess | null = null;
  let tgBase = 'http://127.0.0.1:9/unused';
  if (o.telegram) {
    tgServer = spawn(path.join(FAKES, 'telegram-server'), [], { env: { ...process.env, FAKE_TG_DIR: tgDir }, stdio: 'ignore' });
    waitFor(path.join(tgDir, 'port'));
    tgBase = `http://127.0.0.1:${fs.readFileSync(path.join(tgDir, 'port'), 'utf8').trim()}`;
    if (o.envFile !== false) fs.writeFileSync(path.join(home, '.env'), `TELEGRAM_BOT_TOKEN=${FAKE_TOKEN}\nTELEGRAM_CHAT_ID=4242\n`, { mode: 0o600 });
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...gitEnv,
    PATH: `${FAKES}${path.delimiter}${process.env.PATH}`,
    AUTOPILOT_HOME: home,
    FAKE_CLAUDE_DIR: claudeDir,
    FAKE_GH_DIR: ghDir,
    FAKE_GH_ORIGIN: origin,
    FAKE_TG_DIR: tgDir,
    TELEGRAM_API_BASE: tgBase,
    // Credentials the runner must hide from sessions.
    GOOGLE_APPLICATION_CREDENTIALS: '/secret/sa.json',
    FIREBASE_TOKEN: 'fb-secret',
    GH_TOKEN: 'gh-secret',
    FAKE_MARKER: 'passes-through',
  };
  const cli = (args: string[], input?: string) => {
    const r = spawnSync(TSX, [path.join(ROOT, 'src', 'cli.ts'), ...args], { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, input: input ?? '' });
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
    root, home, origin, claudeDir, ghDir, tgDir, env, cli,
    state: () => readJson(path.join(home, 'state', 'r.json')).steps,
    rawState: () => readJson(path.join(home, 'state', 'r.json')),
    calls: () => listCalls(claudeDir),
    ghCalls: () => listCalls(ghDir),
    prs: () => (fs.existsSync(path.join(ghDir, 'prs.json')) ? readJson(path.join(ghDir, 'prs.json')) : {}),
    queue: (items) => fs.writeFileSync(path.join(claudeDir, 'queue.json'), JSON.stringify(items, null, 2)),
    control: (c) => fs.writeFileSync(path.join(ghDir, 'control.json'), JSON.stringify(c)),
    telegram: () => (fs.existsSync(path.join(tgDir, 'requests.json')) ? readJson(path.join(tgDir, 'requests.json')) : []),
    originGit: (args) => sh('git', args, origin),
    report: () => (fs.existsSync(path.join(home, 'reports', 'r.md')) ? fs.readFileSync(path.join(home, 'reports', 'r.md'), 'utf8') : ''),
    cleanup: () => {
      if (tgServer) tgServer.kill('SIGTERM');
      fs.rmSync(root, { recursive: true, force: true });
    },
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
const ghVerbs = (h: Harness) => h.ghCalls().map((c) => c.args.slice(0, 2).join(' '));

test('run: pass on round one → PR → merge → tag; gated dependant becomes waiting', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f a.txt', 'cat a.txt'] }) + gated('1b', ['1a'])));
  try {
    h.queue([
      { files: { 'a.txt': 'hello\n' }, text: 'Let me add the file.', result: 'Implemented.\n\n## PR note\nAdded a.txt with a greeting.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)' },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: round 1: implementer session; follow it with: tail -f .*round-1\/implementer\.live\.log/);
    assert.match(r.out, /1a: round 1: verify: running 2 line\(s\)/);
    assert.match(r.out, /1a: round 1: verify line 1: pass in \d+s: test -f a\.txt/);
    assert.match(r.out, /1a: round 1: verify line 2: pass in \d+s: cat a\.txt/);
    assert.match(r.out, /1a: round 1: verify passed/);
    assert.match(r.out, /1a: round 1: verifier session; follow it with: tail -f .*verifier\.live\.log/);
    assert.match(r.out, /1a: PR #1 opened/);
    assert.match(r.out, /1a: no checks reported; merging with squash/);
    assert.match(r.out, /1a: merged as [0-9a-f]{7}, tagged auto\/r\/1a/);
    assert.match(r.out, /1a: report entry appended to/);
    assert.match(r.out, /1b \(Deploy 1b\): gated step, waiting on a human/);
    assert.match(r.out, /Deploy from tag `auto\/r\/1a`/);
    assert.match(r.out, /When done: autopilot done r 1b/);
    assert.match(r.out, /run finished/);

    const st = h.state();
    assert.equal(st['1a'].state, 'merged');
    assert.equal(st['1a'].pr, 1);
    assert.equal(st['1a'].rounds, 1);
    assert.equal(st['1a'].tag, 'auto/r/1a');
    assert.equal(st['1a'].sessionId, 'sess-0');
    assert.equal(st['1b'].state, 'waiting');
    // The pushed branch was recorded, then forgotten once it was gone from origin.
    assert.deepEqual(h.rawState().createdBranches, []);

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
    assert.deepEqual(impl.args.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
    assert.ok(impl.args.includes('--permission-mode') && impl.args[impl.args.indexOf('--permission-mode') + 1] === 'bypassPermissions');
    assert.equal(impl.resumed, null);
    assert.equal(fs.realpathSync(impl.cwd), fs.realpathSync(path.join(h.home, 'repos', 'origin')));
    assert.match(impl.stdin, /Shared rules for every repo\./);
    assert.match(impl.stdin, /Nest facts here\./);
    assert.match(impl.stdin, /\*\*Goal:\*\* Goal of 1a\./);
    assert.match(impl.stdin, /Do the thing for 1a\./);
    assert.match(impl.stdin, /The file for 1a exists\./);
    assert.match(impl.stdin, /test -f a\.txt\ncat a\.txt/);
    // Every state-changing git command is named as forbidden; reading is allowed.
    for (const cmd of ['stash', 'commit', 'checkout', 'switch', 'reset', 'restore', 'clean', 'rebase', 'merge', 'tag', 'push']) {
      assert.match(impl.stdin, new RegExp(`\`git ${cmd}\``), `forbids git ${cmd}`);
    }
    assert.match(impl.stdin, /Reading is fine: `git status`, `git diff`, `git log`, `git show`/);
    assert.match(impl.stdin, /final message is the pull request body and nothing else/);
    assert.match(impl.stdin, /must start with the line `## PR note`/);
    assert.doesNotMatch(impl.stdin, /Judgment calls/);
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

    // PR body: only the PR note section, no chatter, no Generated line, plus the verify summary.
    assert.deepEqual(ghVerbs(h), ['pr create', 'pr view', 'pr merge', 'pr view']);
    const pr = h.prs()['1'];
    assert.equal(pr.base, 'dev-auto');
    assert.equal(pr.head, 'feat/1a');
    assert.match(pr.body, /^## PR note\nAdded a\.txt with a greeting\.\n\n---\n\n## Autopilot verify/);
    assert.doesNotMatch(pr.body, /Implemented\./);
    assert.doesNotMatch(pr.body, /Generated with/);
    assert.match(pr.body, /## Autopilot verify[\s\S]*`test -f a\.txt`: pass[\s\S]*Verifier: pass\n- file present/);
    assert.ok(h.ghCalls()[2].args.includes('--squash') && h.ghCalls()[2].args.includes('--delete-branch'));
    for (const c of h.ghCalls().filter((c) => c.args[1] === 'view')) assert.ok(c.args.includes('--json'), 'every gh pr view asks for --json fields');

    // Logs, including the live log.
    const logDir = path.join(h.home, 'logs', 'r', '1a', 'round-1');
    for (const f of ['implementer-prompt.md', 'implementer-command.txt', 'implementer.json', 'implementer.jsonl', 'implementer.live.log', 'verify-1.log', 'verify-2.log', 'verifier-prompt.md', 'verifier.json', 'verifier.live.log', 'verdict.json']) {
      assert.ok(fs.existsSync(path.join(logDir, f)), `${f} exists`);
    }
    const live = fs.readFileSync(path.join(logDir, 'implementer.live.log'), 'utf8');
    assert.match(live, /session sess-0 started \(model fake-model\)/);
    assert.match(live, /text      Let me add the file\./);
    assert.match(live, /Write     a\.txt/);
    assert.match(live, /↳ 1 line\(s\): File written: a\.txt/);
    assert.match(live, /result    success: 3 turns/);
    assert.match(live, /exit 0 after \d+s/);
    assert.match(fs.readFileSync(path.join(logDir, 'implementer-command.txt'), 'utf8'), /--output-format stream-json --verbose/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(logDir, 'implementer.json'), 'utf8')).type, 'result');
    // The clone is back on base, clean, with local file kept.
    const clone = path.join(h.home, 'repos', 'origin');
    assert.equal(sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'dev-auto');
    assert.equal(sh('git', ['status', '--porcelain'], clone), '');
    assert.ok(fs.existsSync(path.join(clone, 'local.json')));

    // Report entry.
    const rep = h.report();
    assert.match(rep, /^# Report: r\n/);
    assert.match(rep, /## 1a — Step 1a\n/);
    assert.match(rep, /merged by autopilot/);
    assert.match(rep, /\[PR #1\]\(https:\/\/github\.com\/test\/repo\/pull\/1\)/);
    assert.match(rep, new RegExp(`Merge commit: \`${devAuto}\``));
    assert.match(rep, /Tag: `auto\/r\/1a`/);
    assert.match(rep, /Rounds used: 1/);
    assert.match(rep, /### What changed\n\n## PR note\nAdded a\.txt with a greeting\./);
    assert.match(rep, /### Verify result\n\nRounds: 1\n\n- `test -f a\.txt`: pass/);
    assert.doesNotMatch(rep, /Judgment calls/);

    // status shows rounds and the PR.
    const s = h.cli(['status', 'r']);
    assert.match(s.out, /1a\s+auto\s+merged\s+1\s+#1/);
  } finally {
    h.cleanup();
  }
});

test('run: heartbeat lines while a session runs', () => {
  const h = harness(roadmap(step('1a')), { heartbeatSeconds: 0.5 });
  try {
    h.queue([{ files: { 'a.txt': 'a\n' }, sleepMs: 1600, result: '## PR note\nok' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    const beats = r.out.split('\n').filter((l) => /1a: round 1: implementer still running \(\d+s, 1 tool call\(s\), last: Write     a\.txt\)/.test(l));
    assert.ok(beats.length >= 2, `expected at least 2 heartbeats:\n${r.out}`);
    assert.match(fs.readFileSync(path.join(h.home, 'logs', 'r', '1a', 'round-1', 'implementer.live.log'), 'utf8'), /heartbeat: still running/);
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
    assert.match(r.out, /round 1: verify line 1: FAIL \(exit 1\)/);
    assert.match(r.out, /round 1: verify FAILED \(line 1 exit 1\)/);
    assert.match(r.out, /round 1: verify failed \(line 1 exit 1\)/);
    assert.match(r.out, /round 2: verifier failed: c\.txt is missing/);
    assert.match(r.out, /round 3: verifier passed/);

    const calls = h.calls();
    assert.equal(calls.length, 5);
    assert.equal(calls[0].resumed, null);
    assert.equal(calls[1].resumed, 'sess-0');
    assert.match(calls[1].stdin, /Verify failed\.[\s\S]*test -f b\.txt[\s\S]*exit: 1/);
    assert.match(calls[1].stdin, /every git command that changes state is forbidden \(`stash`, `commit`/);
    assert.equal(calls[2].resumed, null); // the verifier is always fresh
    assert.equal(calls[3].resumed, 'sess-0');
    assert.match(calls[3].stdin, /c\.txt is missing[\s\S]*Create c\.txt too\./);
    assert.equal(calls[4].resumed, null);

    const st = h.state()['1a'];
    assert.equal(st.state, 'merged');
    assert.equal(st.rounds, 3);
    assert.match(h.prs()['1'].body, /^## PR note\nAll three files\.[\s\S]*Rounds: 3/);
    assert.equal(h.originGit(['show', 'dev-auto:c.txt']), 'three');
    for (const n of [1, 2, 3]) assert.ok(fs.existsSync(path.join(h.home, 'logs', 'r', '1a', `round-${n}`, 'implementer-prompt.md')));
    assert.ok(fs.existsSync(path.join(h.home, 'logs', 'r', '1a', 'round-2', 'failure.md')));
  } finally {
    h.cleanup();
  }
});

test('run: cap reached → blocked with a reason, and an independent step still runs; retry puts it back', () => {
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

    // retry: only for blocked steps; resets and continues the run (1a passes now, then 1c runs).
    const bad = h.cli(['retry', 'r', '1b']);
    assert.equal(bad.status, 2);
    assert.match(bad.out, /1b is merged, not blocked/);
    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([
      { files: { 'never.txt': 'now\n' }, result: '## PR note\nfixed' },
      { result: PASS },
      { files: { 'c.txt': 'c\n' }, result: '## PR note\nc' },
      { result: PASS },
    ]);
    const r2 = h.cli(['retry', 'r', '1a']);
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.out, /1a \(Step 1a\): back to pending \(was blocked: 1 follow-up/);
    assert.match(r2.out, /1a: deleting leftover local branch feat\/1a/);
    assert.match(r2.out, /1a: merged as/);
    assert.match(r2.out, /1c: merged as/);
    assert.equal(h.state()['1a'].state, 'merged');
    assert.equal(h.state()['1a'].rounds, 1);
    assert.equal(h.state()['1c'].state, 'merged');
  } finally {
    h.cleanup();
  }
});

test('run: --no-merge leaves pr-open; a later run tags a PR merged on GitHub and writes its report entry', () => {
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
    assert.deepEqual(h.rawState().createdBranches, ['nest:feat/1a']);
    // create, then the loop's reconcile looked at the open PR once before finding nothing ready.
    assert.deepEqual(ghVerbs(h), ['pr create', 'pr view']);
    assert.notEqual(h.originGit(['branch', '--list', 'feat/1a']), '');
    assert.match(h.cli(['status', 'r']).out, /1a\s+auto\s+pr-open\s+1\s+#1\s+-\s+PR #1 open; the next run continues/);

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
    assert.deepEqual(h.rawState().createdBranches, []);
    const rep = h.report();
    assert.match(rep, /## 1a — Step 1a[\s\S]*merged on GitHub by a human/);
    assert.match(rep, /## 1b — Step 1b[\s\S]*merged by autopilot/);
  } finally {
    h.cleanup();
  }
});

test('run: a review step stops at pr-open with a notification; a PR closed without merge becomes blocked; retry deletes the recorded branch', () => {
  const h = harness(roadmap(step('1a', { mode: 'review' })), {}, { telegram: true });
  try {
    h.queue([{ files: { 'a.txt': 'a\n' }, result: '## PR note\nnote\n\n**Judgment calls**\n- exposed nothing' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /left open for a human \(review step\)/);
    assert.equal(h.state()['1a'].state, 'pr-open');
    assert.match(h.calls()[0].stdin, /\*\*Judgment calls\*\*: every judgment call you made/);
    const msgs = h.telegram().map((m) => m.body.text as string);
    assert.ok(msgs.some((m) => /👀 r 1a — Step 1a\nPR ready for review: https:\/\/github\.com\/test\/repo\/pull\/1/.test(m)), msgs.join('\n---\n'));
    assert.match(h.cli(['status', 'r']).out, /waiting on human: review PR #1/);

    const prsFile = path.join(h.ghDir, 'prs.json');
    const prs = JSON.parse(fs.readFileSync(prsFile, 'utf8'));
    prs['1'].state = 'CLOSED';
    fs.writeFileSync(prsFile, JSON.stringify(prs));
    const r2 = h.cli(['run', 'r']);
    assert.equal(r2.status, 0, r2.out);
    assert.match(r2.out, /1a: PR #1 was closed without merging; blocked/);
    assert.equal(h.state()['1a'].state, 'blocked');
    assert.match(h.state()['1a'].reason, /closed without merging/);
    assert.ok(h.telegram().some((m) => /⛔ r 1a — Step 1a\nBlocked: PR #1 was closed without merging/.test(m.body.text)));
    // The remote branch is still there and recorded, so retry may delete it and start again.
    assert.notEqual(h.originGit(['branch', '--list', 'feat/1a']), '');
    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([{ files: { 'a.txt': 'a2\n' }, result: '## PR note\nagain' }, { result: PASS }]);
    const r3 = h.cli(['retry', 'r', '1a']);
    assert.equal(r3.status, 0, r3.out);
    assert.match(r3.out, /1a: deleting leftover remote branch feat\/1a \(created by an earlier run\)/);
    assert.match(r3.out, /1a: PR #2 opened/);
    assert.equal(h.state()['1a'].state, 'pr-open');
    assert.equal(h.state()['1a'].pr, 2);
  } finally {
    h.cleanup();
  }
});

test('run: branch safety: a remote branch not created by autopilot blocks the step; retry refuses until it is gone', () => {
  const h = harness(roadmap(step('1a') + step('1b')));
  try {
    // Someone pushed feat/1a by hand.
    const work = path.join(h.root, 'work');
    sh('git', ['clone', '-q', h.origin, work], h.root);
    sh('git', ['checkout', '-q', '-b', 'feat/1a'], work);
    fs.writeFileSync(path.join(work, 'theirs.txt'), 'theirs\n');
    sh('git', ['add', '.'], work);
    sh('git', ['commit', '-q', '-m', 'by hand'], work);
    sh('git', ['push', '-q', 'origin', 'feat/1a'], work);

    h.queue([{ files: { 'b.txt': 'b\n' }, result: '## PR note\nb' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: blocked: remote branch feat\/1a exists on origin and was not created by autopilot; delete or rename it, then `autopilot retry r 1a`/);
    assert.match(r.out, /1b: merged/);
    assert.equal(h.state()['1a'].state, 'blocked');
    assert.equal(h.calls().length, 2);
    // Their branch is untouched.
    assert.equal(h.originGit(['show', 'feat/1a:theirs.txt']), 'theirs');

    const r2 = h.cli(['retry', 'r', '1a']);
    assert.equal(r2.status, 2);
    assert.match(r2.out, /remote branch feat\/1a exists on origin and was not created by autopilot; delete or rename it first/);
    assert.equal(h.state()['1a'].state, 'blocked');

    sh('git', ['push', '-q', 'origin', '--delete', 'feat/1a'], work);
    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([{ files: { 'a.txt': 'a\n' }, result: '## PR note\na' }, { result: PASS }]);
    const r3 = h.cli(['retry', 'r', '1a']);
    assert.equal(r3.status, 0, r3.out);
    assert.match(r3.out, /1a: merged as/);
  } finally {
    h.cleanup();
  }
});

test('gh: a bare `pr view` fails like on the dev machine; the runner never issues one', () => {
  const h = harness(roadmap(step('1a')));
  try {
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'n' }, { result: PASS }]);
    assert.equal(h.cli(['run', 'r', '--no-merge']).status, 0);
    const bare = spawnSync(path.join(FAKES, 'gh'), ['pr', 'view', '1'], { encoding: 'utf8', env: h.env });
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /Projects \(classic\) is being deprecated/);
    const ok = spawnSync(path.join(FAKES, 'gh'), ['pr', 'view', '1', '--json', 'state'], { encoding: 'utf8', env: h.env });
    assert.equal(ok.status, 0);
    assert.deepEqual(JSON.parse(ok.stdout), { state: 'OPEN' });
    // The runner's own calls (the two above came from this test).
    const views = h.ghCalls().slice(0, -2).filter((c) => c.args[0] === 'pr' && c.args[1] === 'view');
    assert.ok(views.length >= 1);
    for (const v of views) assert.equal(v.args[v.args.indexOf('--json') + 1], 'number,url,state,mergeCommit,statusCheckRollup');
  } finally {
    h.cleanup();
  }
});

test('run: checks pending then green → merge; red → follow-up with the failing log pushed to the same PR; timeout → follow-up', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f a.txt'] })));
  try {
    const ci = (status: string, conclusion: string | null) => [{ __typename: 'CheckRun', name: 'ci', status, conclusion, detailsUrl: 'https://github.com/test/repo/actions/runs/77/job/88' }];
    // Pending twice, then green.
    h.control({ checksSequence: [ci('QUEUED', null), ci('IN_PROGRESS', null), ci('COMPLETED', 'SUCCESS')] });
    h.queue([{ files: { 'a.txt': 'a\n' }, result: '## PR note\na' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: waiting on 1 check\(s\): ci/);
    assert.match(r.out, /1a: 1 check\(s\) green; merging with squash/);
    assert.equal(h.state()['1a'].state, 'merged');
    assert.deepEqual(ghVerbs(h), ['pr create', 'pr view', 'pr view', 'pr view', 'pr merge', 'pr view']);
    assert.equal(h.calls().length, 2);
  } finally {
    h.cleanup();
  }

  const h2 = harness(roadmap(step('1a', { verify: ['test -f a.txt'] })));
  try {
    const ci = (status: string, conclusion: string | null) => [{ __typename: 'CheckRun', name: 'ci', status, conclusion, detailsUrl: 'https://github.com/test/repo/actions/runs/77/job/88' }];
    // Red on the first pass, green after the fix.
    h2.control({ checksSequence: [ci('COMPLETED', 'FAILURE'), ci('COMPLETED', 'SUCCESS')], failedLog: 'FAIL src/a.spec.ts\n  expected 2 to be 3' });
    h2.queue([
      { files: { 'a.txt': 'a\n' }, result: '## PR note\nfirst' },
      { result: PASS },
      { files: { 'a.txt': 'a fixed\n' }, result: '## PR note\nfixed for CI' },
      { result: PASS },
    ]);
    const r = h2.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: PR #1 opened/);
    assert.match(r.out, /1a: checks failed: ci \(FAILURE\)/);
    assert.match(r.out, /1a: round 2: follow-up session/);
    assert.match(r.out, /1a: pushed the fix to PR #1/);
    assert.match(r.out, /1a: 1 check\(s\) green; merging/);
    assert.equal(h2.state()['1a'].state, 'merged');
    assert.equal(h2.state()['1a'].rounds, 2);
    const calls = h2.calls();
    assert.equal(calls.length, 4);
    assert.equal(calls[2].resumed, 'sess-0');
    assert.match(calls[2].stdin, /GitHub checks failed on PR #1 \(branch feat\/1a\)/);
    assert.match(calls[2].stdin, /### Check "ci": FAILURE \(https:\/\/github\.com\/test\/repo\/actions\/runs\/77\/job\/88\)/);
    assert.match(calls[2].stdin, /FAIL src\/a\.spec\.ts\n  expected 2 to be 3/);
    const runView = h2.ghCalls().find((c) => c.args[0] === 'run');
    assert.ok(runView, 'gh run view was called');
    assert.deepEqual(runView!.args, ['run', 'view', '-R', h2.origin, '--job', '88', '--log-failed']);
    // Two commits on the PR branch, squashed into one on base with the fixed content.
    assert.equal(h2.originGit(['show', 'dev-auto:a.txt']), 'a fixed');
    assert.equal(h2.originGit(['rev-list', '--count', 'main..dev-auto']), '1');
    assert.ok(fs.existsSync(path.join(h2.home, 'logs', 'r', '1a', 'round-1', 'checks-failure.md')));
    assert.ok(fs.existsSync(path.join(h2.home, 'logs', 'r', '1a', 'round-2', 'implementer.live.log')));
    assert.match(h2.prs()['1'].body, /^## PR note\nfirst/); // the PR body is written once
  } finally {
    h2.cleanup();
  }

  const h3 = harness(roadmap(step('1a')), { checkTimeoutMinutes: 0.005, maxFollowUps: 0 });
  try {
    h3.control({ checks: [{ __typename: 'StatusContext', context: 'external-ci', state: 'PENDING', targetUrl: 'https://ci.example/1' }] });
    h3.queue([{ files: { 'a.txt': 'a\n' }, result: '## PR note\na' }, { result: PASS }]);
    const r = h3.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: checks timed out after 0\.005 min: external-ci \(PENDING\)/);
    assert.match(r.out, /1a: blocked: 0 follow-up\(s\) used, still failing: checks timed out[\s\S]*\(PR #1 left open\)/);
    assert.equal(h3.state()['1a'].state, 'blocked');
    assert.equal(h3.prs()['1'].state, 'OPEN');
  } finally {
    h3.cleanup();
  }
});

test('run: a step left pr-open while waiting for checks is resumed by the next run', () => {
  const h = harness(roadmap(step('1a')));
  try {
    h.control({ checks: [{ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS', conclusion: null }] });
    h.queue([{ files: { 'a.txt': 'a\n' }, result: '## PR note\na' }, { result: PASS }]);
    // Stop at the open PR, as an interrupted run would have.
    assert.equal(h.cli(['run', 'r', '--no-merge']).status, 0);
    assert.equal(h.state()['1a'].state, 'pr-open');
    // Checks go green; a plain run picks the step up in its merge phase without a new session.
    const prsFile = path.join(h.ghDir, 'prs.json');
    const prs = JSON.parse(fs.readFileSync(prsFile, 'utf8'));
    prs['1'].statusCheckRollup = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }];
    fs.writeFileSync(prsFile, JSON.stringify(prs));
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a \(Step 1a\): PR #1 is open; continuing with its checks and merge/);
    assert.match(r.out, /1a: merged as/);
    assert.equal(h.calls().length, 2);
    assert.equal(h.state()['1a'].state, 'merged');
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
    assert.match(fs.readFileSync(path.join(h.home, 'logs', 'r', '1a', 'round-1', 'implementer.live.log'), 'utf8'), /Bash      git add -A && git commit -q -m oops/);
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

test('run: a permanent Claude Code failure leaves the step pending with the reason and stops the run', () => {
  const h = harness(roadmap(step('1a') + step('1b')));
  try {
    h.queue([{ noOutput: true, stderr: 'Not logged in. Please run /login\n', exit: 1 }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /run stopped: 1a: Claude Code failed in implementer of round 1 \(not counted\): claude exited 1 without a JSON result: Not logged in/);
    let st = h.state();
    assert.equal(st['1a'].state, 'pending');
    assert.equal(st['1a'].rounds, 0);
    assert.match(st['1a'].reason, /Not logged in/);
    assert.equal(st['1b'].state, 'pending');
    assert.equal(h.calls().length, 1);
    assert.match(h.cli(['status', 'r']).out, /ready; last run: Claude Code failed/);

    // A permanent error result after a good first round, during the verifier.
    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([
      { files: { 'a.txt': 'a\n' }, result: 'note' },
      { is_error: true, subtype: 'error_during_execution', result: 'Invalid API key · Please run /login', exit: 1 },
    ]);
    const r2 = h.cli(['run', 'r']);
    assert.equal(r2.status, 1, r2.out);
    assert.match(r2.out, /Claude Code failed in verifier of round 1 \(not counted\): claude reported error_during_execution: Invalid API key/);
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

test('run: a usage limit pauses the run, notifies once, retries and resumes the same step; the pause has a cap', () => {
  const h = harness(roadmap(step('1a', { verify: ['test -f a.txt'] })), { pauseRetryMinutes: 0.005, pauseMaxHours: 1 }, { telegram: true });
  try {
    h.queue([
      { files: { 'a.txt': 'a\n' }, result: 'note' },
      // The verifier hits the limit twice (once with the stream's rate_limit_event), then answers.
      { is_error: true, subtype: 'error_during_execution', result: "You've hit your usage limit. Resets at 3pm", exit: 1 },
      { noOutput: true, rateLimited: true, stderr: 'API Error: 429 rate_limit_error\n', exit: 1 },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: Claude Code unavailable \(claude reported error_during_execution: You've hit your usage limit/);
    assert.match(r.out, /retrying in 0\.005 min \(0\.0 h waited so far, up to 1 h\)/);
    assert.match(r.out, /1a: round 1: verifier session \(attempt 2\)/);
    assert.match(r.out, /1a: round 1: verifier session \(attempt 3\)/);
    assert.match(r.out, /1a: round 1: verifier passed/);
    assert.match(r.out, /1a: merged as/);
    assert.equal(h.state()['1a'].state, 'merged');
    assert.equal(h.state()['1a'].rounds, 1);
    assert.equal(h.calls().length, 4);
    const pauses = h.telegram().filter((m) => /⏳ r 1a/.test(m.body.text));
    assert.equal(pauses.length, 1, 'notified once');
    assert.match(pauses[0].body.text, /Claude Code unavailable: claude reported error_during_execution: You've hit your usage limit[\s\S]*Retrying every 0\.005 min for up to 1 h/);
    assert.ok(fs.existsSync(path.join(h.home, 'logs', 'r', '1a', 'round-1', 'verifier-retry2.live.log')));
    assert.ok(fs.existsSync(path.join(h.home, 'logs', 'r', '1a', 'round-1', 'verifier-retry3.json')));
  } finally {
    h.cleanup();
  }

  // The cap: pauseMaxHours reached → the run stops with a clear message, the step is pending.
  const h2 = harness(roadmap(step('1a')), { pauseRetryMinutes: 0.005, pauseMaxHours: 0.00005 }, { telegram: true });
  try {
    const limit = { is_error: true, subtype: 'error_during_execution', result: "You've hit your usage limit", exit: 1 };
    h2.queue([limit, limit, limit, limit]);
    const r = h2.cli(['run', 'r']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /run stopped: 1a: Claude Code still unavailable after 0\.00005 h of retries: claude reported error_during_execution: You've hit your usage limit/);
    assert.equal(h2.state()['1a'].state, 'pending');
    assert.match(h2.state()['1a'].reason, /Claude Code unavailable for 0\.00005 h/);
    assert.equal(h2.calls().length, 2);
    assert.equal(h2.telegram().filter((m) => /⏳/.test(m.body.text)).length, 1);
    assert.ok(h2.telegram().some((m) => /❌ r: run stopped: 1a: Claude Code still unavailable/.test(m.body.text)));
  } finally {
    h2.cleanup();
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

test('done: only a waiting gated step; marks it done and continues the run; Telegram gets the gate and the finish', () => {
  const h = harness(roadmap(step('1a') + gated('1b', ['1a']) + step('1c', { depends: ['1b'] })), {}, { telegram: true });
  try {
    const early = h.cli(['done', 'r', '1b']);
    assert.equal(early.status, 2);
    assert.match(early.out, /1b is pending, not waiting/);
    const notGated = h.cli(['done', 'r', '1a']);
    assert.equal(notGated.status, 2);
    assert.match(notGated.out, /1a is a auto step, not gated/);

    h.queue([{ files: { 'a.txt': 'a\n' }, result: '## PR note\na' }, { result: PASS }]);
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.equal(h.state()['1b'].state, 'waiting');
    let msgs = h.telegram().map((m) => m.body.text as string);
    const gate = msgs.find((m) => m.startsWith('⏸ r 1b — Deploy 1b'));
    assert.ok(gate, msgs.join('\n---\n'));
    assert.match(gate!, /Gate:\n- \[ \] Deploy from tag `auto\/r\/1a`\.\n\nWhen done: autopilot done r 1b/);
    assert.ok(msgs.some((m) => /^🏁 r: run finished, nothing more to do without a human\.\nSteps: 1 merged, 1 waiting, 1 pending$/.test(m)), msgs.join('\n---\n'));
    for (const m of h.telegram()) {
      assert.equal(m.token, FAKE_TOKEN);
      assert.equal(m.body.chat_id, '4242');
    }
    assert.doesNotMatch(r.out, new RegExp(FAKE_TOKEN));

    fs.rmSync(path.join(h.claudeDir, 'next'));
    h.queue([{ files: { 'c.txt': 'c\n' }, result: '## PR note\nc' }, { result: PASS }]);
    const d = h.cli(['done', 'r', '1b']);
    assert.equal(d.status, 0, d.out);
    assert.match(d.out, /1b \(Deploy 1b\): done\. Continuing the run\./);
    assert.match(d.out, /1c: merged as/);
    assert.equal(h.state()['1b'].state, 'done');
    assert.equal(h.state()['1c'].state, 'merged');
    msgs = h.telegram().map((m) => m.body.text as string);
    assert.ok(msgs.some((m) => /Steps: 2 merged, 1 done$/.test(m)), msgs.join('\n---\n'));
    assert.match(fs.readFileSync(path.join(h.home, 'logs', 'r', 'notifications.log'), 'utf8'), /⏸ r 1b/);
  } finally {
    h.cleanup();
  }
});

test('notifications: a failed send is logged without the token and never breaks the run; no .env means one warning', () => {
  const h = harness(roadmap(gated('1a', []) + gated('1b', [])), {}, { telegram: true });
  try {
    fs.writeFileSync(path.join(h.tgDir, 'control.json'), JSON.stringify({ fail: true }));
    const r = h.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /notification failed: telegram sendMessage: HTTP 500: fake outage/);
    assert.doesNotMatch(r.out, new RegExp(FAKE_TOKEN));
    assert.equal(h.state()['1a'].state, 'waiting');
    assert.equal(h.state()['1b'].state, 'waiting');
    assert.equal(h.telegram().length, 3);
  } finally {
    h.cleanup();
  }
  const h2 = harness(roadmap(gated('1a', []) + gated('1b', [])), {}, { telegram: true, envFile: false });
  try {
    const r = h2.cli(['run', 'r']);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.out.split('\n').filter((l) => /notifications skipped: no \.env file \(run `autopilot telegram-setup`\)/.test(l)).length, 1);
    assert.equal(h2.telegram().length, 0);
    assert.equal(h2.state()['1b'].state, 'waiting');
  } finally {
    h2.cleanup();
  }
});

test('telegram-setup: reads the token, finds the chat id, writes .env with mode 600, sends a test message', () => {
  const h = harness(roadmap(gated('1a', [])), {}, { telegram: true, envFile: false });
  try {
    fs.writeFileSync(path.join(h.home, '.env'), 'OTHER=keep\n');
    const r = h.cli(['telegram-setup'], `${FAKE_TOKEN}\n`);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /bot: @fake_autopilot_bot/);
    assert.match(r.out, /updated .*\.env \(mode 600\) with the token and chat id 4242 \(Tester\)/);
    assert.match(r.out, /test message sent/);
    assert.doesNotMatch(r.out, new RegExp(FAKE_TOKEN));
    const envText = fs.readFileSync(path.join(h.home, '.env'), 'utf8');
    assert.equal(envText, `OTHER=keep\nTELEGRAM_BOT_TOKEN=${FAKE_TOKEN}\nTELEGRAM_CHAT_ID=4242\n`);
    assert.equal(fs.statSync(path.join(h.home, '.env')).mode & 0o777, 0o600);
    assert.deepEqual(h.telegram().map((m) => m.method), ['getMe', 'getUpdates', 'sendMessage']);
    assert.match(h.telegram()[2].body.text, /Telegram notifications are set up/);

    // No messages yet → clear error, .env untouched.
    fs.writeFileSync(path.join(h.tgDir, 'control.json'), JSON.stringify({ updates: [] }));
    fs.writeFileSync(path.join(h.home, '.env'), 'OTHER=keep\n');
    const r2 = h.cli(['telegram-setup'], `${FAKE_TOKEN}\n`);
    assert.equal(r2.status, 2);
    assert.match(r2.out, /the bot has no messages yet/);
    assert.equal(fs.readFileSync(path.join(h.home, '.env'), 'utf8'), 'OTHER=keep\n');
    const r3 = h.cli(['telegram-setup'], 'nonsense\n');
    assert.equal(r3.status, 2);
    assert.match(r3.out, /does not look like a bot token/);
  } finally {
    h.cleanup();
  }
});

test('adopt: tags a hand-made commit on base, marks the step merged (adopted), deletes the local step branch, writes a report entry', () => {
  const h = harness(roadmap(step('1a') + step('1b', { depends: ['1a'] })));
  try {
    // 1a was attempted (blocked, local wip branch left), then done by hand straight on dev-auto.
    h.queue([{ files: { 'a.txt': 'a\n' }, result: 'x' }], );
    const cfg = JSON.parse(fs.readFileSync(path.join(h.home, 'automation.json'), 'utf8'));
    cfg.maxFollowUps = 0;
    fs.writeFileSync(path.join(h.home, 'automation.json'), JSON.stringify({ ...cfg }));
    fs.writeFileSync(path.join(h.home, 'roadmaps', 'r.md'), roadmap(step('1a', { verify: ['false'] }) + step('1b', { depends: ['1a'] })));
    assert.equal(h.cli(['run', 'r', '--only', '1a']).status, 0);
    assert.equal(h.state()['1a'].state, 'blocked');
    const clone = path.join(h.home, 'repos', 'origin');
    assert.notEqual(sh('git', ['branch', '--list', 'feat/1a'], clone), '');

    const work = path.join(h.root, 'work');
    sh('git', ['clone', '-q', h.origin, work], h.root);
    sh('git', ['checkout', '-q', 'dev-auto'], work);
    fs.writeFileSync(path.join(work, 'a.txt'), 'by hand\n');
    sh('git', ['add', '.'], work);
    sh('git', ['commit', '-q', '-m', 'did 1a by hand'], work);
    sh('git', ['push', '-q', 'origin', 'dev-auto'], work);
    const sha = sh('git', ['rev-parse', 'HEAD'], work);
    // A commit that is not on dev-auto.
    sh('git', ['checkout', '-q', '-b', 'elsewhere'], work);
    fs.writeFileSync(path.join(work, 'z.txt'), 'z\n');
    sh('git', ['add', '.'], work);
    sh('git', ['commit', '-q', '-m', 'elsewhere'], work);
    sh('git', ['push', '-q', 'origin', 'elsewhere'], work);
    const other = sh('git', ['rev-parse', 'HEAD'], work);

    const bad = h.cli(['adopt', 'r', '1a', '--commit', other]);
    assert.equal(bad.status, 2);
    assert.match(bad.out, /is not on origin\/dev-auto; adopt only accepts commits that are already merged/);
    assert.equal(h.state()['1a'].state, 'blocked');
    const unknown = h.cli(['adopt', 'r', '1a', '--commit', 'deadbeef']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.out, /deadbeef is not a commit/);
    const noFlag = h.cli(['adopt', 'r', '1a']);
    assert.equal(noFlag.status, 2);
    assert.match(noFlag.out, /usage: autopilot adopt/);

    const r = h.cli(['adopt', 'r', '1a', '--commit', sha.slice(0, 7)]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`tagged ${sha.slice(0, 7)} as auto/r/1a and pushed the tag`));
    assert.match(r.out, /deleted leftover local branch feat\/1a/);
    assert.match(r.out, /1a \(Step 1a\): merged \(adopted; was blocked\)\. Report entry appended to/);
    const st = h.state()['1a'];
    assert.equal(st.state, 'merged');
    assert.equal(st.reason, 'adopted');
    assert.equal(st.mergeCommit, sha);
    assert.equal(st.tag, 'auto/r/1a');
    assert.equal(h.originGit(['rev-parse', 'auto/r/1a^{commit}']), sha);
    assert.equal(sh('git', ['branch', '--list', 'feat/1a'], clone), '');
    assert.match(h.report(), /## 1a — Step 1a[\s\S]*adopted \(done by hand, commit `[0-9a-f]{7}`\)[\s\S]*\(done by hand; no PR note\)/);
    assert.match(h.cli(['status', 'r']).out, /1a\s+auto\s+merged\s+1\s+-\s+-\s+finished \(adopted\)/);
    // Adopting again (idempotent tag) and adopting a merged step both work.
    const again = h.cli(['adopt', 'r', '1a', '--commit', sha]);
    assert.equal(again.status, 0, again.out);
    // 1b is now ready.
    assert.match(h.cli(['status', 'r']).out, /1b\s+auto\s+pending\s+0\s+-\s+1a\s+ready/);
  } finally {
    h.cleanup();
  }
});

test('run --no-review: review steps merge like auto; report lists judgment calls and the undo; Telegram says so', () => {
  const h = harness(roadmap(step('1a', { mode: 'review', title: 'Users spec' })), {}, { telegram: true });
  try {
    h.queue([
      { files: { 'a.txt': 'a\n' }, result: 'chatter\n\n## PR note\n\n**What changed**\n- allowlist\n\n**Judgment calls**\n- dropped the email field\n- kept phone\n\n**Not verified**\n- nothing' },
      { result: PASS },
    ]);
    const r = h.cli(['run', 'r', '--no-review']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /1a: merged as/);
    const st = h.state()['1a'];
    assert.equal(st.state, 'merged');
    const rep = h.report();
    assert.match(rep, /## 1a — Users spec\n/);
    assert.match(rep, /Mode: review; merged without review \(`--no-review`\)/);
    assert.match(rep, /### Judgment calls\n\n- dropped the email field\n- kept phone\n/);
    assert.match(rep, new RegExp(`### How to undo\\n\\nRevert the PR: on \`dev-auto\`, \`git revert ${st.mergeCommit}\``));
    const msgs = h.telegram().map((m) => m.body.text as string);
    const warn = msgs.find((m) => m.startsWith('⚠️ r 1a — Users spec'));
    assert.ok(warn, msgs.join('\n---\n'));
    assert.match(warn!, /merged WITHOUT review \(--no-review\): https:\/\/github\.com\/test\/repo\/pull\/1\nTag auto\/r\/1a\. Read its entry in reports\/r\.md/);
    assert.ok(!msgs.some((m) => m.startsWith('👀')), 'no review-waiting message');
  } finally {
    h.cleanup();
  }
});
