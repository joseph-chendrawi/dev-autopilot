import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPrNote, isTemporaryFailure } from '../src/claude.js';
import { describeToolUse, summarizeEvent } from '../src/livelog.js';
import { parseEnv } from '../src/env.js';
import { normaliseCheck } from '../src/gh.js';
import { scrubToken } from '../src/notify.js';
import { extractJudgmentCalls, formatReportEntry, splitPrBody } from '../src/report.js';
import { latestChat } from '../src/commands/telegram-setup.js';

test('extractPrNote keeps only the last PR note section and drops the Generated line', () => {
  const result = `All work is complete.\n\n**What I did**\n- stuff\n\n## PR note\n\n**What changed**\n- a.txt\n\n**How it was verified**\n- ran tests\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n`;
  assert.equal(extractPrNote(result), '## PR note\n\n**What changed**\n- a.txt\n\n**How it was verified**\n- ran tests');
  // Two headings: the last one wins (an updated note after a follow-up).
  assert.equal(extractPrNote('## PR note\nold\n\nchatter\n\n## PR note\nnew'), '## PR note\nnew');
  // No heading: the whole text, still without the Generated line.
  assert.equal(extractPrNote('just a note\nGenerated with Claude Code\nend'), 'just a note\nend');
  assert.equal(extractPrNote('### PR Note:\nx'), '### PR Note:\nx');
});

test('isTemporaryFailure recognises usage limits, rate limits, API outages and network errors', () => {
  assert.equal(isTemporaryFailure(null, "You've hit your usage limit", false), true);
  assert.equal(isTemporaryFailure(null, 'API Error: 529 overloaded_error', false), true);
  assert.equal(isTemporaryFailure(null, 'fetch failed: ECONNRESET', false), true);
  assert.equal(isTemporaryFailure({ api_error_status: 503 }, 'x', false), true);
  assert.equal(isTemporaryFailure(null, 'anything', true), true);
  assert.equal(isTemporaryFailure(null, 'Not logged in. Please run /login', false), false);
  assert.equal(isTemporaryFailure({ api_error_status: 401 }, 'Invalid API key', false), false);
  assert.equal(isTemporaryFailure(null, 'session timed out after 60 min and was killed', false), false);
});

test('live log summaries', () => {
  const cwd = '/repo';
  assert.equal(describeToolUse('Bash', { command: 'cd functions && npm test' }, cwd), 'cd functions && npm test');
  assert.equal(describeToolUse('Edit', { file_path: '/repo/src/a.ts' }, cwd), 'src/a.ts');
  assert.equal(describeToolUse('Grep', { pattern: 'foo', path: '/repo/src' }, cwd), 'foo in src');
  const ev = { type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look.\nMore.' }, { type: 'tool_use', name: 'Read', input: { file_path: '/repo/README.md' } }] } };
  const s = summarizeEvent(ev, cwd);
  assert.deepEqual(s.map((x) => x.text), ['text      Let me look. More.', 'Read      README.md']);
  assert.deepEqual(s.map((x) => x.toolCall), [false, true]);
  const r = summarizeEvent({ type: 'user', message: { content: [{ type: 'tool_result', content: 'line1\nline2', is_error: true }] } }, cwd);
  assert.equal(r[0].text, '  ↳ ERROR 2 line(s): line1 line2');
  assert.equal(summarizeEvent({ type: 'result', subtype: 'success', num_turns: 4, duration_ms: 2500, total_cost_usd: 0.123 }, cwd)[0].text, 'result    success: 4 turns, 3s, $0.12');
  assert.equal(summarizeEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, cwd).length, 0);
  assert.equal(summarizeEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } }, cwd)[0].text, 'rate limit: rejected (five_hour)');
  assert.equal(summarizeEvent({ type: 'stream_event' }, cwd).length, 0);
});

test('parseEnv', () => {
  assert.deepEqual(parseEnv('# c\nTELEGRAM_BOT_TOKEN=12:ab\nexport TELEGRAM_CHAT_ID="42"\nBAD LINE\n\n'), { TELEGRAM_BOT_TOKEN: '12:ab', TELEGRAM_CHAT_ID: '42' });
});

test('normaliseCheck handles check runs and status contexts', () => {
  assert.deepEqual(normaliseCheck({ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'u' }), { name: 'ci', state: 'pending', detail: 'IN_PROGRESS', url: 'u' });
  assert.equal(normaliseCheck({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }).state, 'success');
  assert.equal(normaliseCheck({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SKIPPED' }).state, 'success');
  assert.equal(normaliseCheck({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }).state, 'failure');
  assert.equal(normaliseCheck({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'TIMED_OUT' }).state, 'failure');
  assert.deepEqual(normaliseCheck({ __typename: 'StatusContext', context: 'lint', state: 'PENDING', targetUrl: 't' }), { name: 'lint', state: 'pending', detail: 'PENDING', url: 't' });
  assert.equal(normaliseCheck({ __typename: 'StatusContext', context: 'lint', state: 'ERROR' }).state, 'failure');
  assert.equal(normaliseCheck({ __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' }).state, 'success');
});

test('scrubToken and latestChat', () => {
  assert.equal(scrubToken('GET /bot12:abc/sendMessage failed', '12:abc'), 'GET /bot<token>/sendMessage failed');
  assert.equal(latestChat([]), null);
  assert.deepEqual(latestChat([
    { update_id: 1, message: { chat: { id: 1, type: 'private', first_name: 'Old' } } },
    { update_id: 3, my_chat_member: { chat: { id: 3, type: 'group', title: 'Group' } } },
    { update_id: 2, message: { chat: { id: 2, type: 'private', username: 'mid' } } },
  ]), { id: 3, label: 'Group' });
});

test('report entry: PR note, verify, judgment calls and undo for review steps', () => {
  const body = '## PR note\n\n**What changed**\n- x\n\n**Judgment calls**\n- exposed only ids\n- kept the old field\n\n**Not verified**\n- nothing\n\n---\n\n## Autopilot verify\n\nRounds: 2\n\n- `true`: pass in 0s\n\nVerifier: pass\n- ok\n';
  const { note, verify } = splitPrBody(body);
  assert.match(note, /^## PR note/);
  assert.doesNotMatch(note, /Autopilot verify/);
  assert.match(verify, /^## Autopilot verify/);
  assert.equal(extractJudgmentCalls(note), '- exposed only ids\n- kept the old field');
  assert.equal(extractJudgmentCalls('## PR note\nnothing here'), null);
  const entry = formatReportEntry({
    roadmap: 'r', stepId: '2d', title: 'Users spec', mode: 'review', mergeCommit: 'abc1234def', tag: 'auto/r/2d', rounds: 2,
    prNumber: 5, prUrl: 'https://github.com/t/r/pull/5', how: 'merged-without-review', prBody: body, mergeMethod: 'squash', base: 'dev-auto',
  }, '2026-12-17T10:00:00.000Z');
  assert.match(entry, /^## 2d — Users spec\n/);
  assert.match(entry, /merged without review/);
  assert.match(entry, /\[PR #5\]\(https:\/\/github\.com\/t\/r\/pull\/5\)/);
  assert.match(entry, /Tag: `auto\/r\/2d`/);
  assert.match(entry, /Rounds used: 2/);
  assert.match(entry, /### What changed\n\n## PR note/);
  assert.match(entry, /### Verify result\n\nRounds: 2/);
  assert.match(entry, /### Judgment calls\n\n- exposed only ids/);
  assert.match(entry, /### How to undo\n\nRevert the PR: on `dev-auto`, `git revert abc1234def`/);
  const auto = formatReportEntry({ roadmap: 'r', stepId: '1a', title: 'A', mode: 'auto', mergeCommit: 'abc', tag: 't', rounds: 1, prNumber: null, prUrl: null, how: 'adopted', prBody: null, mergeMethod: 'squash', base: 'b' });
  assert.match(auto, /adopted \(done by hand, commit `abc`\)/);
  assert.doesNotMatch(auto, /Judgment calls/);
});
