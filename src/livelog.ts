import path from 'node:path';

/** One line of Claude Code's stream-json output. */
export interface StreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: { role?: string; content?: unknown };
  [k: string]: unknown;
}

export interface Summary {
  text: string;
  toolCall: boolean;
}

const MAX = 160;

function oneLine(s: string, max = MAX): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function rel(cwd: string, p: unknown): string {
  if (typeof p !== 'string') return '';
  return path.isAbsolute(p) ? path.relative(cwd, p) || '.' : p;
}

/** Short description of a tool call: the command, the file, the pattern. */
export function describeToolUse(name: string, input: unknown, cwd: string): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (name) {
    case 'Bash':
      return oneLine(String(i.command ?? ''));
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return rel(cwd, i.file_path ?? i.notebook_path);
    case 'Grep':
      return oneLine(`${String(i.pattern ?? '')}${i.path ? ` in ${rel(cwd, i.path)}` : ''}`);
    case 'Glob':
      return oneLine(`${String(i.pattern ?? '')}${i.path ? ` in ${rel(cwd, i.path)}` : ''}`);
    case 'Task':
    case 'Agent':
      return oneLine(String(i.description ?? i.prompt ?? ''));
    case 'WebFetch':
      return oneLine(String(i.url ?? ''));
    case 'WebSearch':
      return oneLine(String(i.query ?? ''));
    case 'StructuredOutput':
      return oneLine(JSON.stringify(input));
    case 'TodoWrite':
      return 'todo list updated';
    default:
      return oneLine(JSON.stringify(input ?? ''));
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join(' ');
  }
  return '';
}

/** Readable one-liners for one stream event; empty when the event is noise. */
export function summarizeEvent(ev: StreamEvent, cwd: string): Summary[] {
  const out: Summary[] = [];
  switch (ev.type) {
    case 'system': {
      if (ev.subtype === 'init') {
        const model = typeof ev.model === 'string' ? ev.model : '?';
        out.push({ text: `session ${ev.session_id ?? '?'} started (model ${model})`, toolCall: false });
      }
      break;
    }
    case 'assistant': {
      const content = ev.message?.content;
      if (!Array.isArray(content)) break;
      for (const block of content) {
        const b = block as { type?: string; text?: string; name?: string; input?: unknown };
        if (b.type === 'text' && b.text && b.text.trim()) out.push({ text: `text      ${oneLine(b.text)}`, toolCall: false });
        else if (b.type === 'tool_use') out.push({ text: `${(b.name ?? 'tool').padEnd(9)} ${describeToolUse(b.name ?? '', b.input, cwd)}`, toolCall: true });
      }
      break;
    }
    case 'user': {
      const content = ev.message?.content;
      if (!Array.isArray(content)) break;
      for (const block of content) {
        const b = block as { type?: string; content?: unknown; is_error?: boolean };
        if (b.type !== 'tool_result') continue;
        const text = resultText(b.content);
        const lines = text ? text.split('\n').length : 0;
        out.push({ text: `  ↳ ${b.is_error ? 'ERROR ' : ''}${lines} line(s)${text.trim() ? `: ${oneLine(text, 120)}` : ''}`, toolCall: false });
      }
      break;
    }
    case 'result': {
      const r = ev as { subtype?: string; num_turns?: number; total_cost_usd?: number; duration_ms?: number; is_error?: boolean };
      out.push({
        text: `result    ${r.subtype ?? '?'}${r.is_error ? ' (error)' : ''}: ${r.num_turns ?? '?'} turns, ${((r.duration_ms ?? 0) / 1000).toFixed(0)}s, $${(r.total_cost_usd ?? 0).toFixed(2)}`,
        toolCall: false,
      });
      break;
    }
    case 'rate_limit_event': {
      const info = (ev as { rate_limit_info?: { status?: string; rateLimitType?: string } }).rate_limit_info;
      if (info?.status && info.status !== 'allowed') out.push({ text: `rate limit: ${info.status} (${info.rateLimitType ?? '?'})`, toolCall: false });
      break;
    }
    default:
      break;
  }
  return out;
}
