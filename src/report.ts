import fs from 'node:fs';
import path from 'node:path';
import { dirs } from './paths.js';

export function reportFile(roadmap: string): string {
  return path.join(dirs.reports, `${roadmap}.md`);
}

export interface ReportEntry {
  roadmap: string;
  stepId: string;
  title: string;
  mode: string;
  mergeCommit: string;
  tag: string;
  rounds: number;
  prNumber: number | null;
  prUrl: string | null;
  /** 'merged' | 'merged-on-github' | 'adopted' | 'merged-without-review' */
  how: string;
  /** The PR body written at PR time: PR note + Autopilot verify section; null when unknown. */
  prBody: string | null;
  mergeMethod: string;
  base: string;
}

/** Split a PR body into the implementer's note and the runner's verify section. */
export function splitPrBody(body: string): { note: string; verify: string } {
  const marker = '\n## Autopilot verify';
  const i = body.indexOf(marker);
  if (i < 0) return { note: body.trim(), verify: '' };
  return { note: body.slice(0, i).replace(/\n---\s*$/, '').trim(), verify: body.slice(i + 1).trim() };
}

/** The text under a `Judgment calls` heading or bold label in the PR note, if any. */
export function extractJudgmentCalls(note: string): string | null {
  const lines = note.split('\n');
  let start = -1;
  lines.forEach((l, i) => {
    if (/^(?:#{1,4}\s*|\*\*)\s*judg(e)?ment calls\s*:?\s*(?:\*\*)?\s*:?\s*$/i.test(l.trim())) start = i;
  });
  if (start < 0) return null;
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,4}\s/.test(l) || /^\*\*[^*]+\*\*\s*$/.test(l.trim())) break;
    out.push(l);
  }
  const text = out.join('\n').trim();
  return text || null;
}

export function formatReportEntry(e: ReportEntry, now = new Date().toISOString()): string {
  const { note, verify } = e.prBody ? splitPrBody(e.prBody) : { note: '', verify: '' };
  const lines: string[] = [];
  lines.push(`## ${e.stepId} — ${e.title || e.stepId}`);
  lines.push('');
  let pr = e.prUrl ? `[PR #${e.prNumber}](${e.prUrl})` : e.prNumber ? `PR #${e.prNumber}` : 'no PR';
  if (e.how === 'adopted' && e.prNumber) pr += ' (not merged; superseded by the adopted commit)';
  const how = e.how === 'adopted'
    ? `adopted (done by hand, commit \`${e.mergeCommit.slice(0, 7)}\`)`
    : e.how === 'merged-without-review'
      ? `merged without review (\`--no-review\`)`
      : e.how === 'merged-on-github'
        ? 'merged on GitHub by a human'
        : 'merged by autopilot';
  lines.push(`- Date: ${now}`);
  lines.push(`- Mode: ${e.mode}; ${how}`);
  lines.push(`- PR: ${pr}`);
  lines.push(`- Merge commit: \`${e.mergeCommit}\``);
  lines.push(`- Tag: \`${e.tag}\``);
  lines.push(`- Rounds used: ${e.rounds}`);
  lines.push('');
  lines.push('### What changed');
  lines.push('');
  lines.push(note || (e.how === 'adopted' ? '(done by hand; no PR note)' : '(no PR note recorded)'));
  lines.push('');
  lines.push('### Verify result');
  lines.push('');
  lines.push(verify ? verify.replace(/^## Autopilot verify\s*/i, '').trim() : e.how === 'adopted' ? '(not run by autopilot)' : '(not recorded)');
  if (e.mode === 'review') {
    lines.push('');
    lines.push('### Judgment calls');
    lines.push('');
    lines.push(extractJudgmentCalls(note) ?? '(none listed in the PR note; read "What changed" above)');
    lines.push('');
    lines.push('### How to undo');
    lines.push('');
    if (e.mergeMethod === 'merge') {
      lines.push(`Revert the PR: on \`${e.base}\`, \`git revert -m 1 ${e.mergeCommit}\` and push, or use "Revert" on the PR page${e.prUrl ? ` (${e.prUrl})` : ''}.`);
    } else {
      lines.push(`Revert the PR: on \`${e.base}\`, \`git revert ${e.mergeCommit}\` and push, or use "Revert" on the PR page${e.prUrl ? ` (${e.prUrl})` : ''}.`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** Append one entry to reports/<roadmap>.md, creating the file with a heading. */
export function appendReport(e: ReportEntry): string {
  fs.mkdirSync(dirs.reports, { recursive: true });
  const file = reportFile(e.roadmap);
  if (!fs.existsSync(file)) fs.writeFileSync(file, `# Report: ${e.roadmap}\n\nOne entry per merged step, written by autopilot.\n\n`);
  fs.appendFileSync(file, formatReportEntry(e) + '\n');
  return file;
}
