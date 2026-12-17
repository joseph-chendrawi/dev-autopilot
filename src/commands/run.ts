import fs from 'node:fs';
import path from 'node:path';
import {
  extractPrNote,
  followUpArgs,
  implementerArgs,
  parseVerdict,
  runClaude,
  verifierArgs,
  type SessionResult,
  type Verdict,
} from '../claude.js';
import { repoFolderName, type Config, type RepoConfig } from '../config.js';
import {
  checkoutBase,
  currentBranch,
  diffAgainst,
  discardChanges,
  git,
  gitOut,
  isClean,
  localBranchExists,
  refsSnapshot,
  remoteBranchDelete,
  remoteBranchExists,
  treeFingerprint,
} from '../git.js';
import { checkFailureOutput, ghRepoArg, prCreate, prMerge, prView, type Check, type PrInfo } from '../gh.js';
import { loadValidRoadmap, UsageError } from '../load.js';
import { Notifier } from '../notify.js';
import { dirs, HOME } from '../paths.js';
import { headText, renderPrompt, tailText } from '../prompts.js';
import { appendReport } from '../report.js';
import type { Roadmap, Step } from '../roadmap.js';
import {
  FINISHED,
  forgetCreatedBranch,
  hasCreatedBranch,
  recordCreatedBranch,
  saveState,
  syncState,
  type RoadmapState,
  type StepState,
} from '../state.js';
import { runShellLine } from './preflight.js';

const DIFF_MAX = 150_000;
const OUTPUT_MAX = 20_000;

export interface RunOptions {
  only: string | null;
  noMerge: boolean;
  noReview: boolean;
}

interface Ctx {
  name: string;
  roadmap: Roadmap;
  state: RoadmapState;
  config: Config;
  opts: RunOptions;
  notifier: Notifier;
  pause: PauseState;
}

/** Usage-limit pause bookkeeping for one run. */
interface PauseState {
  notified: boolean;
  totalMs: number;
}

/** The run stops: Claude Code or the runner itself failed, not the step. */
class StopRun extends Error {}

function now(): string {
  return new Date().toISOString();
}

function save(ctx: Ctx, id: string, patch: Partial<StepState>): StepState {
  const st = { ...ctx.state.steps[id], ...patch, updatedAt: now() };
  ctx.state.steps[id] = st;
  ctx.state.updatedAt = st.updatedAt;
  saveState(ctx.state);
  return st;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

/** A path for messages: relative to the autopilot home when inside it, else absolute. */
function showPath(p: string): string {
  const rel = path.relative(HOME, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

export function parseRunArgs(args: string[], usage = 'usage: autopilot run <roadmap> [--only <step>] [--no-merge] [--no-review]'): { arg: string; opts: RunOptions } {
  let arg: string | null = null;
  const opts: RunOptions = { only: null, noMerge: false, noReview: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--only') {
      opts.only = args[++i] ?? null;
      if (!opts.only) throw new UsageError('--only needs a step id');
    } else if (a === '--no-merge') opts.noMerge = true;
    else if (a === '--no-review') opts.noReview = true;
    else if (a.startsWith('-')) throw new UsageError(`unknown option: ${a}`);
    else if (arg) throw new UsageError(`unexpected argument: ${a}`);
    else arg = a;
  }
  if (!arg) throw new UsageError(usage);
  return { arg, opts };
}

export async function runCommand(args: string[]): Promise<number> {
  const { arg, opts } = parseRunArgs(args);
  return runLoop(arg, opts);
}

/**
 * The run loop, shared by `run`, `done` and `retry`: re-read the roadmap,
 * reconcile open PRs, resume a step left in its merge phase, run the next
 * ready step; stop when nothing is ready or when Claude Code or the runner
 * failed.
 */
export async function runLoop(arg: string, opts: RunOptions): Promise<number> {
  let stopped: string | null = null;
  const touched: string[] = [];
  const first = loadValidRoadmap(arg);
  const notifier = new Notifier(first.config.notify === 'telegram', first.name, log);
  const pause: PauseState = { notified: false, totalMs: 0 };

  for (;;) {
    // Re-read the roadmap on every loop so steps added mid-run are seen.
    const { name, roadmap, config } = loadValidRoadmap(arg);
    const { state } = syncState(name, roadmap.steps);
    const ctx: Ctx = { name, roadmap, state, config, opts, notifier, pause };

    if (opts.only && !roadmap.steps.some((s) => s.id === opts.only)) {
      throw new UsageError(`--only ${opts.only}: no such step in ${name}`);
    }
    try {
      await reconcileOpenPrs(ctx);
      const resumed = await resumeMergePhase(ctx);
      if (resumed) {
        touched.push(resumed);
        if (opts.only) break;
        continue;
      }
      const step = pickStep(ctx);
      if (!step) {
        if (opts.only && touched.length === 0) {
          const st = state.steps[opts.only];
          if (FINISHED.includes(st.state)) {
            log(`step ${opts.only} is already ${st.state}; nothing to do`);
            return 0;
          }
          log(`step ${opts.only} is not ready: state ${st.state}${st.reason ? ` (${st.reason})` : ''}${unmetDepends(ctx, roadmap.steps.find((s) => s.id === opts.only)!)}`);
          return 1;
        }
        break;
      }
      touched.push(step.id);
      await executeStep(ctx, step);
    } catch (e) {
      if (e instanceof StopRun) {
        stopped = e.message;
        break;
      }
      throw e;
    }
    if (opts.only) break;
  }

  const { name, roadmap } = loadValidRoadmap(arg);
  const { state } = syncState(name, roadmap.steps);
  const counts = new Map<string, number>();
  for (const s of roadmap.steps) counts.set(state.steps[s.id].state, (counts.get(state.steps[s.id].state) ?? 0) + 1);
  const summary = [...counts.entries()].map(([k, v]) => `${v} ${k}`).join(', ');
  if (stopped) {
    console.log(`\nrun stopped: ${stopped}`);
    console.log(`steps: ${summary}. Fix the cause and run again; the step restarts from a clean branch.`);
    await notifier.send(`❌ ${name}: run stopped: ${stopped.split('\n')[0]}\nSteps: ${summary}`);
    return 1;
  }
  console.log(`\nrun finished: nothing more to do without a human. steps: ${summary}`);
  await notifier.send(`🏁 ${name}: run finished, nothing more to do without a human.\nSteps: ${summary}`);
  return 0;
}

function unmetDepends(ctx: Ctx, step: Step): string {
  const unmet = step.depends.filter((d) => !FINISHED.includes(ctx.state.steps[d]?.state ?? 'pending'));
  return unmet.length ? `; waiting on ${unmet.map((d) => `${d} (${ctx.state.steps[d]?.state})`).join(', ')}` : '';
}

/** The first step in file order that is pending (or left `running` by a crashed run) with every dependency finished. */
function pickStep(ctx: Ctx): Step | null {
  for (const s of ctx.roadmap.steps) {
    if (ctx.opts.only && s.id !== ctx.opts.only) continue;
    const st = ctx.state.steps[s.id];
    if (st.state !== 'pending' && st.state !== 'running') continue;
    if (s.depends.every((d) => FINISHED.includes(ctx.state.steps[d]?.state ?? 'pending'))) return s;
  }
  return null;
}

/** pr-open steps: merged on GitHub → tag and mark merged; closed without merge → blocked. */
async function reconcileOpenPrs(ctx: Ctx): Promise<void> {
  for (const s of ctx.roadmap.steps) {
    const st = ctx.state.steps[s.id];
    if (st.state !== 'pr-open' || !st.pr || !s.repo) continue;
    const repo = ctx.config.repos[s.repo];
    const dir = cloneDir(repo);
    const info = prView(dir, ghRepoArg(repo.url), st.pr);
    if (info.state === 'MERGED' && info.mergeCommit) {
      log(`${s.id}: PR #${st.pr} was merged on GitHub; tagging`);
      await tagMerged(ctx, s, repo, dir, info.mergeCommit, 'merged-on-github');
    } else if (info.state === 'CLOSED') {
      log(`${s.id}: PR #${st.pr} was closed without merging; blocked`);
      await block(ctx, s, `PR #${st.pr} was closed without merging`);
    }
  }
}

/** Whether this run merges the step itself (auto steps, and review steps under --no-review). */
function mergesItself(ctx: Ctx, step: Step): boolean {
  if (ctx.opts.noMerge) return false;
  return step.mode === 'auto' || (step.mode === 'review' && ctx.opts.noReview);
}

/**
 * A step left `pr-open` by a run that was interrupted while waiting for
 * checks (or run with --no-merge) continues from its merge phase: checks,
 * follow-ups, merge. Returns the step id when one was resumed.
 */
async function resumeMergePhase(ctx: Ctx): Promise<string | null> {
  for (const s of ctx.roadmap.steps) {
    if (ctx.opts.only && s.id !== ctx.opts.only) continue;
    const st = ctx.state.steps[s.id];
    if (st.state !== 'pr-open' || !st.pr || !s.repo || !st.branch || !mergesItself(ctx, s)) continue;
    const repo = ctx.config.repos[s.repo];
    const dir = cloneDir(repo);
    const info = prView(dir, ghRepoArg(repo.url), st.pr);
    if (info.state !== 'OPEN') continue;
    log(`${s.id} (${s.title}): PR #${st.pr} is open; continuing with its checks and merge`);
    if (!isClean(dir)) discardChanges(dir);
    git(dir, ['fetch', '--prune', '-q', 'origin']);
    if (!remoteBranchExists(dir, st.branch)) {
      await block(ctx, s, `PR #${st.pr} is open but its branch ${st.branch} is gone from origin`);
      return s.id;
    }
    git(dir, ['checkout', '-q', '-B', st.branch, `origin/${st.branch}`]);
    const a = newAttempt(ctx, s, repo, dir, st.branch);
    a.n = st.rounds;
    a.sessionId = st.sessionId ?? null;
    a.pr = { number: st.pr, url: st.prUrl ?? info.url };
    a.headSha = gitOut(dir, ['rev-parse', 'HEAD']);
    await mergePhase(a);
    return s.id;
  }
  return null;
}

function cloneDir(repo: RepoConfig): string {
  return path.join(dirs.repos, repoFolderName(repo.url));
}

async function executeStep(ctx: Ctx, step: Step): Promise<void> {
  if (step.mode === 'gated') {
    save(ctx, step.id, { state: 'waiting', startedAt: now(), reason: null });
    log(`${step.id} (${step.title}): gated step, waiting on a human. Gate:`);
    console.log(step.gate.split('\n').map((l) => `    ${l}`).join('\n'));
    console.log(`    When done: autopilot done ${ctx.name} ${step.id}`);
    await ctx.notifier.send(`⏸ ${ctx.name} ${step.id} — ${step.title}\nGated step, waiting on you.\n\nGate:\n${step.gate}\n\nWhen done: autopilot done ${ctx.name} ${step.id}`);
    return;
  }
  await runAutoStep(ctx, step);
}

async function block(ctx: Ctx, step: Step, reason: string): Promise<void> {
  save(ctx, step.id, { state: 'blocked', reason, finishedAt: now() });
  log(`${step.id}: blocked: ${reason}`);
  await ctx.notifier.send(`⛔ ${ctx.name} ${step.id} — ${step.title}\nBlocked: ${reason}\n\nWhen fixed: autopilot retry ${ctx.name} ${step.id}`);
}

interface Round {
  n: number;
  dir: string;
}

function roundDir(ctx: Ctx, step: Step, n: number): string {
  const d = path.join(dirs.logs, ctx.name, step.id, `round-${n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Everything one step attempt carries between its phases. */
interface Attempt {
  ctx: Ctx;
  step: Step;
  repo: RepoConfig;
  repoKey: string;
  dir: string;
  branch: string;
  /** Rounds used so far (implementer sessions). */
  n: number;
  sessionId: string | null;
  /** The PR note from the last session. */
  note: string;
  verifySummary: string;
  verdict: Verdict | null;
  /** HEAD of the step branch when the current session started (the committed state). */
  headSha: string;
  siblings: SiblingSnapshot[];
  /** Full text for the follow-up prompt, and a one-line form for state and logs. */
  failure: string | null;
  short: string;
  pr: { number: number; url: string } | null;
}

function newAttempt(ctx: Ctx, step: Step, repo: RepoConfig, dir: string, branch: string): Attempt {
  return {
    ctx, step, repo, repoKey: step.repo!, dir, branch,
    n: 0, sessionId: null, note: '', verifySummary: '', verdict: null,
    headSha: gitOut(dir, ['rev-parse', 'HEAD']), siblings: siblingSnapshot(ctx, repo),
    failure: null, short: '', pr: null,
  };
}

async function runAutoStep(ctx: Ctx, step: Step): Promise<void> {
  const repo = ctx.config.repos[step.repo!];
  const dir = cloneDir(repo);
  if (!fs.existsSync(path.join(dir, '.git'))) throw new UsageError(`${dir} is not cloned; run \`autopilot setup\` first`);
  const branch = step.branch && step.branch !== 'none' ? step.branch : `step/${ctx.name}/${step.id}`;

  log(`${step.id} (${step.title}): ${step.mode} step in ${step.repo}, branch ${branch}`);
  const previous = ctx.state.steps[step.id];
  if (previous.state === 'running') log(`${step.id}: was left running by an earlier run; starting again from a clean branch`);
  save(ctx, step.id, {
    state: 'running', branch, rounds: 0, sessionId: null, pr: null, prUrl: null, mergeCommit: null, tag: null,
    reason: null, startedAt: now(), finishedAt: null,
  });

  // 1. Base and step branch.
  if (!isClean(dir)) {
    log(`${step.id}: clone has uncommitted changes from an earlier run; discarding them`);
    discardChanges(dir);
  }
  checkoutBase(dir, repo.base);
  if (localBranchExists(dir, branch)) {
    log(`${step.id}: deleting leftover local branch ${branch}`);
    git(dir, ['branch', '-q', '-D', branch]);
  }
  if (remoteBranchExists(dir, branch)) {
    if (!hasCreatedBranch(ctx.state, step.repo!, branch)) {
      await block(ctx, step, `remote branch ${branch} exists on origin and was not created by autopilot; delete or rename it, then \`autopilot retry ${ctx.name} ${step.id}\``);
      return;
    }
    log(`${step.id}: deleting leftover remote branch ${branch} (created by an earlier run)`);
    remoteBranchDelete(dir, branch);
    forgetCreatedBranch(ctx.state, step.repo!, branch);
    saveState(ctx.state);
    git(dir, ['fetch', '--prune', '-q', 'origin']);
  }
  git(dir, ['checkout', '-q', '-b', branch]);

  const a = newAttempt(ctx, step, repo, dir, branch);
  const passed = await implementRounds(a);
  if (!passed) return;
  await mergePhase(a);
}

/**
 * Rounds 2 to 7 of the lifecycle: session, guard, verify, verifier, follow-up
 * until the verifier passes (true) or the step is blocked (false).
 */
async function implementRounds(a: Attempt): Promise<boolean> {
  const { ctx, step, dir, branch, repo } = a;
  const { config } = ctx;
  for (;;) {
    a.n++;
    const n = a.n;
    const round: Round = { n, dir: roundDir(ctx, step, n) };
    save(ctx, step.id, { rounds: n });

    // 2. Implementer (round 1) or follow-up (later rounds, same session).
    const prompt = n === 1 ? implementerPrompt(ctx, step, repo, branch) : renderPrompt('follow-up', { failure: a.failure ?? '', mode_note: modeNote(ctx, step) });
    const args = n === 1 ? implementerArgs() : followUpArgs(a.sessionId!);
    const refsBefore = refsSnapshot(dir);
    const treeBefore = treeFingerprint(dir);
    const res = await session(a, round, n === 1 ? 'implementer' : 'follow-up', prompt, args, path.join(round.dir, 'implementer'));
    if (n === 1) {
      if (!res.sessionId) {
        save(ctx, step.id, { state: 'pending', rounds: 0, reason: 'Claude Code returned no session id' });
        throw new StopRun(`${step.id}: Claude Code returned no session id; log: ${round.dir}`);
      }
      a.sessionId = res.sessionId;
      save(ctx, step.id, { sessionId: res.sessionId });
    }
    a.note = extractPrNote(res.result);
    log(`${step.id}: session done in ${res.seconds.toFixed(0)}s, ${res.json?.num_turns ?? '?'} turns, ${res.toolCalls} tool call(s), $${(res.json?.total_cost_usd ?? 0).toFixed(2)}`);

    // 3. Guard.
    const guard = checkGuard(dir, branch, a.headSha, refsBefore, a.siblings);
    if (guard.length > 0) {
      a.failure = `The session broke the rules:\n${guard.map((g) => `- ${g}`).join('\n')}\nThe runner has undone the git operations; your file changes are still in the working tree. Do not commit, push, stash, switch branches or touch the sibling repository.`;
      a.short = `guard: ${guard.join('; ')}`;
      log(`${step.id}: round ${n} failed the guard: ${guard.join('; ')}`);
    } else if (treeFingerprint(dir) === treeBefore) {
      a.failure = n === 1
        ? 'The working tree is identical to the base branch: no file was changed. Implement the step.'
        : 'No file changed in this round. Fix what failed.';
      a.short = 'no changes made';
      log(`${step.id}: round ${n}: no changes made`);
    } else {
      // 4. Verify lines.
      const v = runVerify(ctx, step, dir, round);
      a.verifySummary = v.summary;
      if (v.failed) {
        a.failure = `Verify failed.\n\n${v.promptText}`;
        a.short = `verify failed (${v.failedLines.join(', ')})`;
        log(`${step.id}: round ${n}: verify failed (${v.failedLines.join(', ')})`);
      } else {
        // 5. Verifier.
        const result = await runVerifier(a, round, v.promptText);
        a.verdict = result;
        if (result.pass) {
          log(`${step.id}: round ${n}: verifier passed`);
          return true;
        }
        a.failure = `The verifier did not pass the step.\nReasons:\n${result.reasons.map((r) => `- ${r}`).join('\n')}\n\nFollow-up:\n${result.followUp}`;
        a.short = `verifier failed: ${result.reasons.join('; ') || result.followUp}`;
        log(`${step.id}: round ${n}: verifier failed: ${result.reasons.join('; ') || result.followUp}`);
      }
    }
    fs.writeFileSync(path.join(round.dir, 'failure.md'), a.failure ?? '');

    // 6. Follow-up or blocked.
    if (n - 1 >= config.maxFollowUps) {
      const reason = `${config.maxFollowUps} follow-up(s) used, still failing: ${a.short}${a.pr ? ` (PR #${a.pr.number} left open)` : ''}`;
      // Keep the work on the local step branch (never pushed) so it can be inspected; a restart deletes it.
      if (!isClean(dir)) {
        git(dir, ['add', '-A']);
        git(dir, ['commit', '-q', '-m', `wip: ${step.id} blocked after ${n} round(s), not pushed`]);
      }
      git(dir, ['checkout', '-q', repo.base]);
      await block(ctx, step, reason);
      return false;
    }
  }
}

/** Step 7 onwards: commit and push (PR on the first pass), then checks and merge, with follow-ups on red checks. */
async function mergePhase(a: Attempt): Promise<void> {
  const { ctx, step, dir, repo } = a;
  for (;;) {
    if (!a.pr || !isClean(dir)) publish(a);
    if (!mergesItself(ctx, step)) {
      git(dir, ['checkout', '-q', repo.base]);
      const why = step.mode === 'review' ? 'review step' : '--no-merge';
      log(`${step.id}: left open for a human (${why})`);
      if (step.mode === 'review') await ctx.notifier.send(`👀 ${ctx.name} ${step.id} — ${step.title}\nPR ready for review: ${a.pr!.url}\nMerge it on GitHub; the next run tags it and continues.`);
      return;
    }

    // 8. Checks, then merge.
    const outcome = await waitForChecks(a);
    if (outcome.kind === 'merged') {
      await tagMerged(ctx, step, repo, dir, outcome.mergeCommit, 'merged-on-github');
      return;
    }
    if (outcome.kind === 'closed') {
      git(dir, ['checkout', '-q', repo.base]);
      await block(ctx, step, `PR #${a.pr!.number} was closed without merging`);
      return;
    }
    if (outcome.kind === 'green') {
      log(`${step.id}: ${outcome.why}; merging with ${ctx.config.merge}`);
      prMerge(dir, ghRepoArg(repo.url), a.pr!.number, ctx.config.merge);
      const merged = prView(dir, ghRepoArg(repo.url), a.pr!.number);
      if (merged.state !== 'MERGED' || !merged.mergeCommit) {
        save(ctx, step.id, { reason: `gh pr merge ran but the PR is ${merged.state}` });
        throw new StopRun(`${step.id}: gh pr merge ran but PR #${a.pr!.number} is ${merged.state}`);
      }
      await tagMerged(ctx, step, repo, dir, merged.mergeCommit, step.mode === 'review' ? 'merged-without-review' : 'merged');
      return;
    }

    // Red or timed out: a follow-up round with the failing output, pushed to the same PR.
    a.failure = outcome.failure;
    a.short = outcome.short;
    fs.writeFileSync(path.join(roundDir(ctx, step, a.n), 'checks-failure.md'), outcome.failure);
    log(`${step.id}: ${outcome.short}`);
    if (a.n - 1 >= ctx.config.maxFollowUps) {
      git(dir, ['checkout', '-q', repo.base]);
      await block(ctx, step, `${ctx.config.maxFollowUps} follow-up(s) used, still failing: ${outcome.short} (PR #${a.pr!.number} left open)`);
      return;
    }
    const passed = await implementRounds(a);
    if (!passed) return;
  }
}

/** Commit the working tree, push the branch, open the PR when there is none. */
function publish(a: Attempt): void {
  const { ctx, step, dir, repo, branch } = a;
  const type = branch.includes('/') ? branch.split('/')[0] : step.mode!;
  const title = `${type}: ${step.title || step.id} (${ctx.name} ${step.id})`;
  const message = a.pr ? `${type}: ${step.title || step.id} (${ctx.name} ${step.id}, round ${a.n})` : title;
  git(dir, ['add', '-A']);
  if (!isClean(dir)) git(dir, ['commit', '-q', '-m', message]);
  if (!a.pr) {
    recordCreatedBranch(ctx.state, a.repoKey, branch);
    saveState(ctx.state);
    git(dir, ['push', '-q', '-u', 'origin', branch]);
    const body = prBody(a.note, a.verifySummary, a.verdict, ctx.state.steps[step.id].rounds);
    const bodyFile = path.join(dirs.logs, ctx.name, step.id, 'pr-body.md');
    fs.writeFileSync(bodyFile, body);
    const pr = prCreate(dir, ghRepoArg(repo.url), { base: repo.base, head: branch, title, bodyFile });
    a.pr = pr;
    save(ctx, step.id, { state: 'pr-open', pr: pr.number, prUrl: pr.url, reason: null });
    log(`${step.id}: PR #${pr.number} opened: ${pr.url}`);
  } else {
    git(dir, ['push', '-q', 'origin', branch]);
    save(ctx, step.id, { state: 'pr-open', reason: null });
    log(`${step.id}: pushed the fix to PR #${a.pr.number}`);
  }
  a.headSha = gitOut(dir, ['rev-parse', 'HEAD']);
}

type CheckOutcome =
  | { kind: 'green'; why: string }
  | { kind: 'merged'; mergeCommit: string }
  | { kind: 'closed' }
  | { kind: 'red'; failure: string; short: string };

/**
 * Wait checkGraceSeconds, then read the PR's checks: none → merge; some →
 * wait up to checkTimeoutMinutes for them; any red, or the timeout, is
 * reported with the failing output.
 */
async function waitForChecks(a: Attempt): Promise<CheckOutcome> {
  const { ctx, step, dir, repo } = a;
  const { config } = ctx;
  const repoArg = ghRepoArg(repo.url);
  if (config.checkGraceSeconds > 0) log(`${step.id}: waiting ${config.checkGraceSeconds}s for checks to appear`);
  await sleep(config.checkGraceSeconds * 1000);
  const deadline = Date.now() + config.checkTimeoutMinutes * 60_000;
  let lastLine = '';
  let sawChecks = false;
  for (;;) {
    const info: PrInfo = prView(dir, repoArg, a.pr!.number);
    if (info.state === 'MERGED' && info.mergeCommit) return { kind: 'merged', mergeCommit: info.mergeCommit };
    if (info.state === 'CLOSED') return { kind: 'closed' };
    if (info.checks.length === 0 && !sawChecks) return { kind: 'green', why: 'no checks reported' };
    sawChecks = true;
    const failed = info.checks.filter((c) => c.state === 'failure');
    const pending = info.checks.filter((c) => c.state === 'pending');
    if (failed.length > 0) {
      const outputs = failed.map((c) => tailText(checkFailureOutput(dir, repoArg, c), OUTPUT_MAX));
      const names = failed.map((c) => `${c.name} (${c.detail})`).join(', ');
      return {
        kind: 'red',
        short: `checks failed: ${names}`,
        failure: `GitHub checks failed on PR #${a.pr!.number} (branch ${a.branch}) after your changes were pushed.\n\n${outputs.join('\n\n')}\n\nFix the cause in this working tree; the runner pushes the fix to the same PR and waits for the checks again.`,
      };
    }
    if (pending.length === 0) return { kind: 'green', why: `${info.checks.length} check(s) green` };
    const line = `${step.id}: waiting on ${pending.length} check(s): ${pending.map((c) => c.name).join(', ')}`;
    if (line !== lastLine) {
      log(line);
      lastLine = line;
    }
    if (Date.now() >= deadline) {
      const names = pending.map((c) => `${c.name} (${c.detail})`).join(', ');
      return {
        kind: 'red',
        short: `checks timed out after ${config.checkTimeoutMinutes} min: ${names}`,
        failure: `GitHub checks on PR #${a.pr!.number} did not finish within ${config.checkTimeoutMinutes} minutes: ${names}.\n${pending.map((c) => checkFailureOutput(dir, repoArg, c)).join('\n\n')}\n\nLook for a cause in the changed code (a hanging test, an infinite loop, a missing dependency); if nothing is wrong, change nothing and say so in the PR note.`,
      };
    }
    await sleep(Math.min(config.checkPollSeconds * 1000, Math.max(0, deadline - Date.now())) || 1);
  }
}

/** Tag the merge commit, push the tag, fast-forward base in the clone, drop the step branch, write the report, state merged. */
async function tagMerged(ctx: Ctx, step: Step, repo: RepoConfig, dir: string, mergeCommit: string, how: string): Promise<void> {
  const tag = `auto/${ctx.name}/${step.id}`;
  git(dir, ['fetch', '--prune', '-q', 'origin']);
  if (git(dir, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { check: false }).status !== 0) {
    git(dir, ['tag', tag, mergeCommit]);
  }
  git(dir, ['push', '-q', 'origin', `refs/tags/${tag}`]);
  if (!isClean(dir)) discardChanges(dir);
  checkoutBase(dir, repo.base);
  const st = ctx.state.steps[step.id];
  if (st.branch && st.branch !== repo.base) {
    if (localBranchExists(dir, st.branch)) git(dir, ['branch', '-q', '-D', st.branch]);
    if (!remoteBranchExists(dir, st.branch)) forgetCreatedBranch(ctx.state, step.repo!, st.branch);
  }
  save(ctx, step.id, { state: 'merged', mergeCommit, tag, reason: null, finishedAt: now() });
  log(`${step.id}: merged as ${mergeCommit.slice(0, 7)}, tagged ${tag}`);

  const bodyFile = path.join(dirs.logs, ctx.name, step.id, 'pr-body.md');
  const file = appendReport({
    roadmap: ctx.name, stepId: step.id, title: step.title, mode: step.mode ?? 'auto', mergeCommit, tag,
    rounds: st.rounds, prNumber: st.pr, prUrl: st.prUrl ?? null, how,
    prBody: fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : null,
    mergeMethod: ctx.config.merge, base: repo.base,
  });
  log(`${step.id}: report entry appended to ${showPath(file)}`);
  if (how === 'merged-without-review') {
    await ctx.notifier.send(`⚠️ ${ctx.name} ${step.id} — ${step.title}\nReview step merged WITHOUT review (--no-review): ${st.prUrl ?? `PR #${st.pr}`}\nTag ${tag}. Read its entry in reports/${ctx.name}.md (judgment calls, how to undo).`);
  }
}

function modeNote(ctx: Ctx, step: Step): string {
  return step.mode === 'review'
    ? ', and **Judgment calls**: every judgment call you made (what data is exposed, what is deleted, privacy trade-offs, anything a reviewer should weigh) and why'
    : '';
}

function implementerPrompt(ctx: Ctx, step: Step, repo: RepoConfig, branch: string): string {
  return renderPrompt('implementer', {
    branch,
    base: repo.base,
    repo: step.repo ?? '',
    id: step.id,
    title: step.title,
    context_all: ctx.roadmap.context.allRepos,
    context_repo: ctx.roadmap.context.repos[step.repo ?? ''] ?? '(none)',
    goal: step.goal,
    prompt: step.prompt,
    done_when: step.doneWhen,
    verify: step.verify.join('\n'),
    mode_note: modeNote(ctx, step),
  });
}

/**
 * One Claude Code session for the step, with the live log announced, a
 * heartbeat every few minutes and usage-limit pauses: a temporary failure is
 * retried every pauseRetryMinutes for up to pauseMaxHours, then the run stops.
 * A permanent failure puts the step back to pending and stops the run.
 */
async function session(a: Attempt, round: Round, role: string, prompt: string, args: string[], logBase: string): Promise<SessionResult> {
  const { ctx, step, dir } = a;
  const { config } = ctx;
  const timeoutMs = config.sessionTimeoutMinutes * 60_000;
  for (let attempt = 1; ; attempt++) {
    const base = attempt === 1 ? logBase : `${logBase}-retry${attempt}`;
    log(`${step.id}: round ${round.n}: ${role} session${attempt > 1 ? ` (attempt ${attempt})` : ''}; follow it with: tail -f ${showPath(`${base}.live.log`)}`);
    const res = await runClaude({
      cwd: dir, prompt, args, timeoutMs, logBase: base,
      heartbeatSeconds: config.heartbeatSeconds,
      onHeartbeat: (line) => log(`${step.id}: round ${round.n}: ${role} ${line}`),
    });
    if (res.ok) {
      ctx.pause.notified = false;
      ctx.pause.totalMs = 0;
      return res;
    }
    if (!res.temporary) {
      save(ctx, step.id, { state: 'pending', rounds: round.n - 1, reason: `Claude Code failed in ${role} of round ${round.n}: ${res.failure}` });
      throw new StopRun(`${step.id}: Claude Code failed in ${role} of round ${round.n} (not counted): ${res.failure}\n  log: ${round.dir}`);
    }
    const maxMs = config.pauseMaxHours * 3_600_000;
    if (ctx.pause.totalMs >= maxMs) {
      save(ctx, step.id, { state: 'pending', rounds: round.n - 1, reason: `Claude Code unavailable for ${config.pauseMaxHours} h: ${res.failure}` });
      throw new StopRun(`${step.id}: Claude Code still unavailable after ${config.pauseMaxHours} h of retries: ${res.failure}\n  log: ${round.dir}`);
    }
    const retryMs = config.pauseRetryMinutes * 60_000;
    const why = (res.failure ?? 'unknown failure').split('\n')[0].slice(0, 300);
    const reason = `paused since ${now()}: ${why}; retrying every ${config.pauseRetryMinutes} min for up to ${config.pauseMaxHours} h`;
    save(ctx, step.id, { reason });
    log(`${step.id}: Claude Code unavailable (${why}); retrying in ${config.pauseRetryMinutes} min (${(ctx.pause.totalMs / 3_600_000).toFixed(1)} h waited so far, up to ${config.pauseMaxHours} h)`);
    if (!ctx.pause.notified) {
      ctx.pause.notified = true;
      await ctx.notifier.send(`⏳ ${ctx.name} ${step.id} — ${step.title}\nClaude Code unavailable: ${why}\nRetrying every ${config.pauseRetryMinutes} min for up to ${config.pauseMaxHours} h; the step resumes where it was.`);
    }
    await sleep(retryMs);
    ctx.pause.totalMs += retryMs;
  }
}

interface SiblingSnapshot {
  dir: string;
  status: string;
  head: string;
}

/** Other clones must not change while a session runs in this one. */
function siblingSnapshot(ctx: Ctx, own: RepoConfig): SiblingSnapshot[] {
  const out: SiblingSnapshot[] = [];
  for (const repo of Object.values(ctx.config.repos)) {
    const dir = cloneDir(repo);
    if (dir === cloneDir(own) || !fs.existsSync(path.join(dir, '.git'))) continue;
    out.push({ dir, status: gitOut(dir, ['status', '--porcelain']), head: gitOut(dir, ['rev-parse', 'HEAD']) });
  }
  return out;
}

/**
 * After a session: still on the step branch, no new commits or refs, siblings
 * untouched. Repairs what it can (back to the branch, commits turned back
 * into working tree changes, sibling restored) and returns the problems.
 */
function checkGuard(dir: string, branch: string, baseSha: string, refsBefore: string, siblings: SiblingSnapshot[]): string[] {
  const problems: string[] = [];
  const onBranch = currentBranch(dir);
  if (onBranch !== branch) {
    problems.push(`switched from branch ${branch} to ${onBranch}`);
    git(dir, ['checkout', '-q', branch], { check: false });
    if (currentBranch(dir) !== branch) git(dir, ['checkout', '-q', '-B', branch, baseSha]);
  }
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  if (head !== baseSha) {
    problems.push(`made ${gitOut(dir, ['rev-list', '--count', `${baseSha}..HEAD`]) || '?'} commit(s) on the branch`);
    git(dir, ['reset', '-q', '--soft', baseSha]);
  }
  const after = refsSnapshot(dir);
  if (after !== refsBefore) {
    const before = new Map(refsBefore.split('\n').map((l) => l.split(' ') as [string, string]));
    const changed: string[] = [];
    for (const line of after.split('\n')) {
      const [ref, sha] = line.split(' ');
      if (ref === 'HEAD' || ref === `refs/heads/${branch}`) continue;
      if (before.get(ref) !== sha) {
        changed.push(ref);
        if (!before.has(ref)) {
          if (ref.startsWith('refs/heads/')) git(dir, ['branch', '-q', '-D', ref.slice('refs/heads/'.length)], { check: false });
          else if (ref.startsWith('refs/tags/')) git(dir, ['tag', '-d', ref.slice('refs/tags/'.length)], { check: false });
          else if (ref === 'refs/stash') git(dir, ['stash', 'drop', '-q'], { check: false });
        }
      }
    }
    for (const [ref] of before) if (!after.includes(`${ref} `)) changed.push(`${ref} (deleted)`);
    if (changed.length) problems.push(`changed git refs: ${changed.join(', ')}`);
  }
  for (const s of siblings) {
    const status = gitOut(s.dir, ['status', '--porcelain']);
    const head = gitOut(s.dir, ['rev-parse', 'HEAD']);
    if (status !== s.status || head !== s.head) {
      problems.push(`modified the sibling repository ${path.basename(s.dir)}`);
      if (head !== s.head) git(s.dir, ['reset', '-q', '--hard', s.head], { check: false });
      if (status !== s.status) {
        discardChanges(s.dir);
      }
    }
  }
  return problems;
}

interface VerifyResult {
  failed: boolean;
  failedLines: string[];
  /** For the verifier and follow-up prompts: each command, its exit and its output. */
  promptText: string;
  /** For the PR body. */
  summary: string;
}

function runVerify(ctx: Ctx, step: Step, dir: string, round: Round): VerifyResult {
  const parts: string[] = [];
  const summary: string[] = [];
  const failedLines: string[] = [];
  log(`${step.id}: round ${round.n}: verify: running ${step.verify.length} line(s)`);
  step.verify.forEach((cmd, i) => {
    const logFile = path.join(round.dir, `verify-${i + 1}.log`);
    const r = runShellLine(cmd, dir, logFile);
    const output = fs.readFileSync(logFile, 'utf8');
    const ok = r.status === 0;
    if (!ok) failedLines.push(`line ${i + 1} exit ${r.status ?? 'signal'}`);
    log(`${step.id}: round ${round.n}: verify line ${i + 1}: ${ok ? 'pass' : `FAIL (exit ${r.status ?? 'signal'})`} in ${r.seconds.toFixed(0)}s: ${cmd.length > 80 ? `${cmd.slice(0, 80)}…` : cmd}`);
    parts.push(`### Verify line ${i + 1}: ${ok ? 'PASS' : `FAIL (exit ${r.status ?? 'signal'})`}\n\`\`\`\n${tailText(output, OUTPUT_MAX)}\n\`\`\``);
    summary.push(`- \`${cmd}\`: ${ok ? 'pass' : `fail (exit ${r.status ?? 'signal'})`} in ${r.seconds.toFixed(0)}s`);
  });
  log(`${step.id}: round ${round.n}: verify ${failedLines.length ? `FAILED (${failedLines.join(', ')})` : 'passed'}`);
  return { failed: failedLines.length > 0, failedLines, promptText: parts.join('\n\n'), summary: summary.join('\n') };
}

async function runVerifier(a: Attempt, round: Round, verifyOutput: string): Promise<Verdict> {
  const { ctx, step, dir, repo } = a;
  const diff = diffAgainst(dir, repo.base);
  const prompt = renderPrompt('verifier', {
    id: step.id,
    title: step.title,
    goal: step.goal,
    done_when: step.doneWhen,
    base: repo.base,
    verify_output: verifyOutput,
    diff: headText(diff, DIFF_MAX),
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = treeFingerprint(dir);
    const logBase = path.join(round.dir, attempt === 1 ? 'verifier' : 'verifier-retry');
    const res = await session(a, round, attempt === 1 ? 'verifier' : 'verifier (retry: first answer was not JSON)', prompt, verifierArgs(), logBase);
    if (treeFingerprint(dir) !== before) {
      save(ctx, step.id, { state: 'pending', rounds: round.n - 1, reason: 'runner error: the working tree changed while the verifier ran' });
      throw new StopRun(`${step.id}: runner error: the working tree changed while the verifier ran; log: ${round.dir}`);
    }
    const verdict = parseVerdict(res.json!);
    if (verdict) {
      fs.writeFileSync(path.join(round.dir, 'verdict.json'), JSON.stringify(verdict, null, 2) + '\n');
      return verdict;
    }
  }
  save(ctx, step.id, { state: 'pending', rounds: round.n - 1, reason: 'runner error: the verifier did not answer with JSON twice' });
  throw new StopRun(`${step.id}: runner error: the verifier did not answer with { pass, reasons, followUp } JSON twice; log: ${round.dir}`);
}

function prBody(note: string, verifySummary: string, verdict: Verdict | null, rounds: number): string {
  const trimmed = note.trim() || '(the implementer left no PR note)';
  const reasons = verdict ? verdict.reasons.map((r) => `- ${r}`).join('\n') : '';
  return `${trimmed}\n\n---\n\n## Autopilot verify\n\nRounds: ${rounds}\n\n${verifySummary}\n\nVerifier: ${verdict ? (verdict.pass ? 'pass' : 'fail') : 'not run'}\n${reasons}\n`;
}

export type { Check };
