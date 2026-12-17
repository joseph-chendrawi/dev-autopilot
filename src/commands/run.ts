import fs from 'node:fs';
import path from 'node:path';
import { followUpArgs, implementerArgs, parseVerdict, runClaude, verifierArgs, type Verdict } from '../claude.js';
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
import { ghRepoArg, prCreate, prMerge, prView } from '../gh.js';
import { loadValidRoadmap, UsageError } from '../load.js';
import { dirs } from '../paths.js';
import { headText, renderPrompt, tailText } from '../prompts.js';
import type { Roadmap, Step } from '../roadmap.js';
import { FINISHED, saveState, syncState, type RoadmapState, type StepState } from '../state.js';
import { runShellLine } from './preflight.js';

const DIFF_MAX = 150_000;
const OUTPUT_MAX = 20_000;

interface RunOptions {
  only: string | null;
  noMerge: boolean;
}

interface Ctx {
  name: string;
  roadmap: Roadmap;
  state: RoadmapState;
  config: Config;
  opts: RunOptions;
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

function sleepSeconds(s: number): void {
  if (s <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

export function parseRunArgs(args: string[]): { arg: string; opts: RunOptions } {
  let arg: string | null = null;
  const opts: RunOptions = { only: null, noMerge: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--only') {
      opts.only = args[++i] ?? null;
      if (!opts.only) throw new UsageError('--only needs a step id');
    } else if (a === '--no-merge') opts.noMerge = true;
    else if (a.startsWith('-')) throw new UsageError(`unknown option: ${a}`);
    else if (arg) throw new UsageError(`unexpected argument: ${a}`);
    else arg = a;
  }
  if (!arg) throw new UsageError('usage: autopilot run <roadmap> [--only <step>] [--no-merge]');
  return { arg, opts };
}

export function runCommand(args: string[]): number {
  const { arg, opts } = parseRunArgs(args);
  let stopped: string | null = null;
  const touched: string[] = [];

  for (;;) {
    // Re-read the roadmap on every loop so steps added mid-run are seen.
    const { name, roadmap, config } = loadValidRoadmap(arg);
    const { state } = syncState(name, roadmap.steps);
    const ctx: Ctx = { name, roadmap, state, config, opts };

    reconcileOpenPrs(ctx);

    if (opts.only && !roadmap.steps.some((s) => s.id === opts.only)) {
      throw new UsageError(`--only ${opts.only}: no such step in ${name}`);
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
    try {
      executeStep(ctx, step);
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
    return 1;
  }
  console.log(`\nrun finished: nothing more to do without a human. steps: ${summary}`);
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
function reconcileOpenPrs(ctx: Ctx): void {
  for (const s of ctx.roadmap.steps) {
    const st = ctx.state.steps[s.id];
    if (st.state !== 'pr-open' || !st.pr || !s.repo) continue;
    const repo = ctx.config.repos[s.repo];
    const dir = cloneDir(repo);
    const info = prView(dir, ghRepoArg(repo.url), st.pr);
    if (info.state === 'MERGED' && info.mergeCommit) {
      log(`${s.id}: PR #${st.pr} was merged on GitHub; tagging`);
      tagMerged(ctx, s, repo, dir, info.mergeCommit);
    } else if (info.state === 'CLOSED') {
      log(`${s.id}: PR #${st.pr} was closed without merging; blocked`);
      save(ctx, s.id, { state: 'blocked', reason: `PR #${st.pr} was closed without merging`, finishedAt: now() });
    }
  }
}

function cloneDir(repo: RepoConfig): string {
  return path.join(dirs.repos, repoFolderName(repo.url));
}

function executeStep(ctx: Ctx, step: Step): void {
  if (step.mode === 'gated') {
    save(ctx, step.id, { state: 'waiting', startedAt: now(), reason: null });
    log(`${step.id} (${step.title}): gated step, waiting on a human. Gate:`);
    console.log(step.gate.split('\n').map((l) => `    ${l}`).join('\n'));
    console.log(`    When done: autopilot done ${ctx.name} ${step.id} (stage 3)`);
    return;
  }
  runAutoStep(ctx, step);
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

function runAutoStep(ctx: Ctx, step: Step): void {
  const { config } = ctx;
  const repo = config.repos[step.repo!];
  const dir = cloneDir(repo);
  if (!fs.existsSync(path.join(dir, '.git'))) throw new UsageError(`${dir} is not cloned; run \`autopilot setup\` first`);
  const branch = step.branch && step.branch !== 'none' ? step.branch : `step/${ctx.name}/${step.id}`;
  const noMerge = ctx.opts.noMerge || step.mode === 'review';
  const timeoutMs = config.sessionTimeoutMinutes * 60_000;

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
    log(`${step.id}: deleting leftover remote branch ${branch}`);
    remoteBranchDelete(dir, branch);
    git(dir, ['fetch', '--prune', '-q', 'origin']);
  }
  git(dir, ['checkout', '-q', '-b', branch]);
  const baseSha = gitOut(dir, ['rev-parse', 'HEAD']);
  const baseTree = treeFingerprint(dir);
  const siblings = siblingSnapshot(ctx, repo);

  let sessionId: string | null = null;
  let note = '';
  /** Full text for the follow-up prompt, and a one-line form for state and logs. */
  let failure: string | null = null;
  let short = '';
  let verifySummary = '';
  let verdict: Verdict | null = null;

  for (let n = 1; ; n++) {
    const round: Round = { n, dir: roundDir(ctx, step, n) };
    save(ctx, step.id, { rounds: n });

    // 2. Implementer (round 1) or follow-up (later rounds, same session).
    const prompt = n === 1 ? implementerPrompt(ctx, step, repo, branch) : renderPrompt('follow-up', { failure: failure ?? '' });
    const args = n === 1 ? implementerArgs() : followUpArgs(sessionId!);
    log(`${step.id}: round ${n}: ${n === 1 ? 'implementer' : 'follow-up'} session`);
    const refsBefore = refsSnapshot(dir);
    const res = runClaude({ cwd: dir, prompt, args, timeoutMs, logBase: path.join(round.dir, 'implementer') });
    if (!res.ok) {
      save(ctx, step.id, { state: 'pending', rounds: n - 1, reason: `Claude Code failed in round ${n}: ${res.failure}` });
      throw new StopRun(`${step.id}: Claude Code failed in round ${n} (not counted): ${res.failure}\n  log: ${round.dir}`);
    }
    if (n === 1) {
      if (!res.sessionId) {
        save(ctx, step.id, { state: 'pending', rounds: 0, reason: 'Claude Code returned no session id' });
        throw new StopRun(`${step.id}: Claude Code returned no session id; log: ${round.dir}`);
      }
      sessionId = res.sessionId;
      save(ctx, step.id, { sessionId });
    }
    note = res.result;
    log(`${step.id}: session done in ${res.seconds.toFixed(0)}s, ${res.json?.num_turns ?? '?'} turns, $${(res.json?.total_cost_usd ?? 0).toFixed(2)}`);

    // 3. Guard.
    const guard = checkGuard(dir, branch, baseSha, refsBefore, siblings);
    if (guard.length > 0) {
      failure = `The session broke the rules:\n${guard.map((g) => `- ${g}`).join('\n')}\nThe runner has undone the git operations; your file changes are still in the working tree. Do not commit, push, switch branches or touch the sibling repository.`;
      short = `guard: ${guard.join('; ')}`;
      log(`${step.id}: round ${n} failed the guard: ${guard.join('; ')}`);
    } else if (treeFingerprint(dir) === baseTree) {
      failure = 'The working tree is identical to the base branch: no file was changed. Implement the step.';
      short = 'no changes made';
      log(`${step.id}: round ${n}: no changes made`);
    } else {
      // 4. Verify lines.
      const v = runVerify(step, dir, round);
      verifySummary = v.summary;
      if (v.failed) {
        failure = `Verify failed.\n\n${v.promptText}`;
        short = `verify failed (${v.failedLines.join(', ')})`;
        log(`${step.id}: round ${n}: verify failed (${v.failedLines.join(', ')})`);
      } else {
        // 5. Verifier.
        const result = runVerifier(ctx, step, repo, dir, round, v.promptText);
        verdict = result;
        if (result.pass) {
          log(`${step.id}: round ${n}: verifier passed`);
          break;
        }
        failure = `The verifier did not pass the step.\nReasons:\n${result.reasons.map((r) => `- ${r}`).join('\n')}\n\nFollow-up:\n${result.followUp}`;
        short = `verifier failed: ${result.reasons.join('; ') || result.followUp}`;
        log(`${step.id}: round ${n}: verifier failed: ${result.reasons.join('; ') || result.followUp}`);
      }
    }
    fs.writeFileSync(path.join(round.dir, 'failure.md'), failure ?? '');

    // 6. Follow-up or blocked.
    if (n - 1 >= config.maxFollowUps) {
      const reason = `${config.maxFollowUps} follow-up(s) used, still failing: ${short}`;
      save(ctx, step.id, { state: 'blocked', reason, finishedAt: now() });
      log(`${step.id}: blocked: ${reason}`);
      // Keep the work on the local step branch (never pushed) so it can be inspected; a restart deletes it.
      if (!isClean(dir)) {
        git(dir, ['add', '-A']);
        git(dir, ['commit', '-q', '-m', `wip: ${step.id} blocked after ${n} round(s), not pushed`]);
      }
      git(dir, ['checkout', '-q', repo.base]);
      return;
    }
  }

  // 7. Commit, push, PR.
  const type = branch.includes('/') ? branch.split('/')[0] : step.mode!;
  const message = `${type}: ${step.title || step.id} (${ctx.name} ${step.id})`;
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
  git(dir, ['push', '-q', '-u', 'origin', branch]);
  const body = prBody(note, verifySummary, verdict!, ctx.state.steps[step.id].rounds);
  const bodyFile = path.join(dirs.logs, ctx.name, step.id, 'pr-body.md');
  fs.writeFileSync(bodyFile, body);
  const pr = prCreate(dir, ghRepoArg(repo.url), { base: repo.base, head: branch, title: message, bodyFile });
  save(ctx, step.id, { state: 'pr-open', pr: pr.number, prUrl: pr.url, reason: null });
  log(`${step.id}: PR #${pr.number} opened: ${pr.url}`);
  git(dir, ['checkout', '-q', repo.base]);
  if (noMerge) {
    log(`${step.id}: left open for a human (${step.mode === 'review' ? 'review step' : '--no-merge'})`);
    return;
  }

  // 8. Merge.
  if (config.checkGraceSeconds > 0) log(`${step.id}: waiting ${config.checkGraceSeconds}s for checks to appear`);
  sleepSeconds(config.checkGraceSeconds);
  const info = prView(dir, ghRepoArg(repo.url), pr.number);
  if (info.checks.length > 0) {
    const reason = `PR #${pr.number} reports ${info.checks.length} check(s); check handling arrives in stage 3, merge it by hand`;
    save(ctx, step.id, { reason });
    log(`${step.id}: ${reason}`);
    return;
  }
  log(`${step.id}: no checks reported; merging with ${config.merge}`);
  prMerge(dir, ghRepoArg(repo.url), pr.number, config.merge);
  const merged = prView(dir, ghRepoArg(repo.url), pr.number);
  if (merged.state !== 'MERGED' || !merged.mergeCommit) {
    save(ctx, step.id, { reason: `gh pr merge ran but the PR is ${merged.state}` });
    throw new StopRun(`${step.id}: gh pr merge ran but PR #${pr.number} is ${merged.state}`);
  }
  tagMerged(ctx, step, repo, dir, merged.mergeCommit);
}

/** Tag the merge commit, push the tag, fast-forward base in the clone, drop the local step branch, state merged. */
function tagMerged(ctx: Ctx, step: Step, repo: RepoConfig, dir: string, mergeCommit: string): void {
  const tag = `auto/${ctx.name}/${step.id}`;
  git(dir, ['fetch', '--prune', '-q', 'origin']);
  if (git(dir, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { check: false }).status !== 0) {
    git(dir, ['tag', tag, mergeCommit]);
  }
  git(dir, ['push', '-q', 'origin', `refs/tags/${tag}`]);
  if (!isClean(dir)) discardChanges(dir);
  checkoutBase(dir, repo.base);
  const st = ctx.state.steps[step.id];
  if (st.branch && st.branch !== repo.base && localBranchExists(dir, st.branch)) git(dir, ['branch', '-q', '-D', st.branch]);
  save(ctx, step.id, { state: 'merged', mergeCommit, tag, reason: null, finishedAt: now() });
  log(`${step.id}: merged as ${mergeCommit.slice(0, 7)}, tagged ${tag}`);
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
  });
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

function runVerify(step: Step, dir: string, round: Round): VerifyResult {
  const parts: string[] = [];
  const summary: string[] = [];
  const failedLines: string[] = [];
  step.verify.forEach((cmd, i) => {
    const logFile = path.join(round.dir, `verify-${i + 1}.log`);
    const r = runShellLine(cmd, dir, logFile);
    const output = fs.readFileSync(logFile, 'utf8');
    const ok = r.status === 0;
    if (!ok) failedLines.push(`line ${i + 1} exit ${r.status ?? 'signal'}`);
    parts.push(`### Verify line ${i + 1}: ${ok ? 'PASS' : `FAIL (exit ${r.status ?? 'signal'})`}\n\`\`\`\n${tailText(output, OUTPUT_MAX)}\n\`\`\``);
    summary.push(`- \`${cmd}\`: ${ok ? 'pass' : `fail (exit ${r.status ?? 'signal'})`} in ${r.seconds.toFixed(0)}s`);
  });
  return { failed: failedLines.length > 0, failedLines, promptText: parts.join('\n\n'), summary: summary.join('\n') };
}

function runVerifier(ctx: Ctx, step: Step, repo: RepoConfig, dir: string, round: Round, verifyOutput: string): Verdict {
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
  const timeoutMs = ctx.config.sessionTimeoutMinutes * 60_000;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = treeFingerprint(dir);
    const logBase = path.join(round.dir, attempt === 1 ? 'verifier' : 'verifier-retry');
    log(`${step.id}: round ${round.n}: verifier session${attempt === 2 ? ' (retry: first answer was not JSON)' : ''}`);
    const res = runClaude({ cwd: dir, prompt, args: verifierArgs(), timeoutMs, logBase });
    if (!res.ok) {
      save(ctx, step.id, { state: 'pending', rounds: round.n - 1, reason: `Claude Code failed in the verifier of round ${round.n}: ${res.failure}` });
      throw new StopRun(`${step.id}: Claude Code failed in the verifier of round ${round.n}: ${res.failure}\n  log: ${round.dir}`);
    }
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

function prBody(note: string, verifySummary: string, verdict: Verdict, rounds: number): string {
  const trimmed = note.trim() || '(the implementer left no note)';
  return `${trimmed}\n\n---\n\n## Autopilot verify\n\nRounds: ${rounds}\n\n${verifySummary}\n\nVerifier: pass\n${verdict.reasons.map((r) => `- ${r}`).join('\n')}\n`;
}
