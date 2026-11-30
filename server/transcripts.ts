// Reads Claude Code transcripts (~/.claude/projects/<slug>/<sessionId>.jsonl)
// incrementally: only new bytes are parsed on each poll.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { OutputLine } from '../shared/types';

const INITIAL_TAIL = 4 * 1024 * 1024; // first read: last 4 MB only

/** `bg`: started with run_in_background (a Bash command or an agent that may outlive the turn). */
export interface ToolCall { at: number; name: string; key: string; files: string[]; bg?: boolean }
/** A session made a scheduled job (CronCreate) newer than its last CronDelete: closing it would drop the job. */
export function holdsScheduledJob(tools: ToolCall[], nowMs = Date.now()): boolean {
  let made = 0, deleted = 0;
  for (const t of tools) { if (t.name === 'CronCreate') made = Math.max(made, t.at); else if (t.name === 'CronDelete') deleted = Math.max(deleted, t.at); }
  return made > deleted && nowMs - made < 7 * 864e5;
}

/** A question Claude asked with its question tool (AskUserQuestion), as written. `preview`: an option shows a preview. */
export interface AskedQuestion { question: string; header?: string; multiSelect: boolean; options: { label: string; description?: string }[]; preview?: true }

export interface TranscriptState {
  path: string;
  offset: number;
  /** Bytes after the last newline: an unfinished line, possibly cut inside a UTF-8 character. */
  partial: Buffer;
  /** First read started mid-file: the first line is cut, so drop it. */
  skipFirst?: boolean;
  model: string | null;
  contextTokens: number;
  usage: { at: number; tokens: number }[]; // per assistant message, last 8 days
  tools: ToolCall[]; // last 3 hours
  lines: (OutputLine & { ts: number })[];
  lastActivity: number | null;
  prUrls: string[];
  /** Chat turns: a prompt marked as a chat message, and the assistant text that answers it (until the next prompt). */
  chat: { key: string; at: number; role: 'you' | 'lead'; text: string }[];
  chatOpen?: boolean;
  /**
   * A question Claude asked with its question tool (AskUserQuestion) that has no answer yet: it waits on the person.
   * Read from the transcript, so it is known for a session in any terminal, whatever that terminal reports.
   */
  asking?: { id: string; at: number; questions: AskedQuestion[] } | null;
}

/** The chat marker; a copy of shared CHAT_MARK so this file stays free of UI types. */
const CHAT_MARK = '[ShiftBoss chat]';

function summarize(name: string, input: any): { text: string; key: string; files: string[] } {
  const files: string[] = [];
  const fp = input?.file_path ?? input?.notebook_path ?? input?.path;
  if (typeof fp === 'string' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) files.push(fp);
  let arg = '';
  if (name === 'Bash' || name === 'PowerShell') arg = String(input?.command ?? '');
  else if (typeof fp === 'string') arg = fp;
  else if (input?.pattern) arg = String(input.pattern);
  else if (input?.url) arg = String(input.url);
  else if (input?.description) arg = String(input.description);
  arg = arg.replace(/\s+/g, ' ').trim();
  return { text: (name + '  ' + arg).slice(0, 240), key: name + ':' + arg.slice(0, 400), files };
}

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join(' ');
  return '';
}

export function applyLine(st: TranscriptState, raw: string) {
  if (!raw) return;
  let d: any;
  try { d = JSON.parse(raw); } catch { return; }
  const ts = d.timestamp ? Date.parse(d.timestamp) : NaN;
  const at = Number.isFinite(ts) ? ts : null;
  if (at) st.lastActivity = Math.max(st.lastActivity ?? 0, at);
  if (d.type === 'pr-link' && d.prUrl && !st.prUrls.includes(d.prUrl)) st.prUrls.push(d.prUrl);
  // A message typed while Claude Code is in the middle of a turn is not a user line: it is handed to the running turn
  // as an attachment (a queued command). A chat message that arrives while the lead is busy comes this way, and the
  // lead answers it in the same turn: it opens a chat turn exactly as a user line would.
  if (d.type === 'attachment' && d.attachment?.type === 'queued_command' && typeof d.attachment.prompt === 'string' && !d.isSidechain) {
    const t = d.attachment.prompt.trim();
    if (t && !t.startsWith('<')) {
      st.chatOpen = t.startsWith(CHAT_MARK);
      if (st.chatOpen) st.chat.push({ key: 'q:' + (d.uuid ?? at ?? Date.now()), at: at ?? Date.now(), role: 'you', text: t.slice(CHAT_MARK.length).trim() });
      if (st.chat.length > 200) st.chat.splice(0, st.chat.length - 200);
    }
    return;
  }
  const m = d.message;
  if (d.type === 'assistant' && m && typeof m === 'object') {
    if (m.model && !String(m.model).startsWith('<')) st.model = m.model;
    const u = m.usage;
    if (u && !d.isSidechain) {
      st.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (at) st.usage.push({ at, tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0) });
    }
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type === 'tool_use') {
        if (c.name === 'AskUserQuestion' && !d.isSidechain && Array.isArray(c.input?.questions)) {
          st.asking = {
            id: String(c.id ?? ''), at: at ?? Date.now(),
            // One more question and option than a form may have, so a form too big is seen as such (formOf), never cut.
            questions: c.input.questions.slice(0, 5).map((q: any) => ({
              question: String(q?.question ?? '').slice(0, 2000), header: q?.header ? String(q.header).slice(0, 200) : undefined, multiSelect: q?.multiSelect === true,
              options: (Array.isArray(q?.options) ? q.options : []).slice(0, 9).map((o: any) => ({ label: String(o?.label ?? '').slice(0, 201), description: o?.description ? String(o.description).slice(0, 500) : undefined })),
              ...((Array.isArray(q?.options) ? q.options : []).some((o: any) => o?.preview !== undefined && o?.preview !== null) ? { preview: true } : {}),
            })),
          };
        }
        const s = summarize(c.name, c.input);
        if (at) st.tools.push({ at, name: c.name, key: s.key, files: s.files, ...(c.input?.run_in_background ? { bg: true } : {}) });
        st.lines.push({ ts: at ?? Date.now(), at: new Date(at ?? Date.now()).toISOString(), kind: 'tool', text: s.text });
      } else if (c?.type === 'text' && c.text?.trim()) {
        if (st.chatOpen && !d.isSidechain) {
          const last = st.chat[st.chat.length - 1];
          if (last?.role === 'lead') last.text = (last.text + '\n\n' + c.text.trim()).slice(0, 8000);
          else st.chat.push({ key: 'r:' + (d.uuid ?? at ?? Date.now()), at: at ?? Date.now(), role: 'lead', text: c.text.trim().slice(0, 8000) });
        }
        st.lines.push({ ts: at ?? Date.now(), at: new Date(at ?? Date.now()).toISOString(), kind: 'say', text: c.text.trim().replace(/\s+/g, ' ').slice(0, 300) });
      }
    }
  } else if (d.type === 'user' && m && typeof m === 'object' && !d.isMeta) {
    const content = m.content;
    if (Array.isArray(content) && content.some((c: any) => c?.type === 'tool_result')) {
      if (st.asking && content.some((c: any) => c?.type === 'tool_result' && String(c.tool_use_id ?? '') === st.asking!.id)) st.asking = null; // answered
      const r = content.find((c: any) => c?.type === 'tool_result');
      const t = textOf(r?.content).replace(/\s+/g, ' ').trim();
      if (t) st.lines.push({ ts: at ?? Date.now(), at: new Date(at ?? Date.now()).toISOString(), kind: 'out', text: t.slice(0, 200) });
    } else {
      const t = textOf(content).trim();
      if (t && !d.isSidechain && !t.startsWith('<')) {
        st.chatOpen = t.startsWith(CHAT_MARK);
        if (st.chatOpen) st.chat.push({ key: 'q:' + (d.uuid ?? at ?? Date.now()), at: at ?? Date.now(), role: 'you', text: t.slice(CHAT_MARK.length).trim() });
        if (st.chat.length > 200) st.chat.splice(0, st.chat.length - 200);
        st.asking = null; // the person typed something new: the question was set aside
      }
      if (t && !t.startsWith('<')) st.lines.push({ ts: at ?? Date.now(), at: new Date(at ?? Date.now()).toISOString(), kind: 'you', text: t.replace(/\s+/g, ' ').slice(0, 300) });
    }
  }
}

/**
 * Split `partial + chunk` into complete lines on byte 0x0a. Lines are decoded only once whole, so a
 * multi-byte character cut across two reads is never decoded in halves. `rest` is carried to the next read.
 */
export function splitLines(partial: Buffer, chunk: Buffer): { lines: string[]; rest: Buffer } {
  const buf = partial.length ? Buffer.concat([partial, chunk]) : chunk;
  const lines: string[] = [];
  let start = 0;
  for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, start)) {
    lines.push(buf.toString('utf8', start, i));
    start = i + 1;
  }
  return { lines, rest: Buffer.from(buf.subarray(start)) };
}

function prune(st: TranscriptState) {
  const nowMs = Date.now();
  st.usage = st.usage.filter((u) => u.at > nowMs - 8 * 864e5);
  st.tools = st.tools.filter((t) => t.at > nowMs - 3 * 3600e3);
  if (st.lines.length > 200) st.lines = st.lines.slice(-200);
}

export class Transcripts {
  private states = new Map<string, TranscriptState>();
  private pathCache = new Map<string, string | null>();
  private lastRead = new Map<string, number>();
  constructor(private dir: string) {}

  /** Forget sessions not read for an hour (they ended): the state would otherwise grow for weeks. */
  evict(idleMs = 3600e3, nowMs = Date.now()) {
    for (const [sid, at] of this.lastRead) if (nowMs - at > idleMs) { this.states.delete(sid); this.pathCache.delete(sid); this.lastRead.delete(sid); }
  }

  findPath(sessionId: string): string | null {
    if (this.pathCache.has(sessionId)) return this.pathCache.get(sessionId)!;
    let found: string | null = null;
    try {
      for (const proj of readdirSync(this.dir)) {
        const p = join(this.dir, proj, sessionId + '.jsonl');
        if (existsSync(p)) { found = p; break; }
      }
    } catch { /* dir missing */ }
    if (found) this.pathCache.set(sessionId, found);
    return found;
  }

  read(sessionId: string): TranscriptState | null {
    this.lastRead.set(sessionId, Date.now());
    const path = this.findPath(sessionId);
    if (!path) return null;
    let st = this.states.get(sessionId);
    const size = statSync(path).size;
    if (!st) {
      const offset = Math.max(0, size - INITIAL_TAIL);
      st = { path, offset, partial: Buffer.alloc(0), skipFirst: offset > 0, model: null, contextTokens: 0, usage: [], tools: [], lines: [], lastActivity: null, prUrls: [], chat: [] };
      this.states.set(sessionId, st);
    }
    if (size < st.offset) { st.offset = 0; st.partial = Buffer.alloc(0); st.skipFirst = false; } // file rotated
    if (size > st.offset) {
      const fd = openSync(path, 'r');
      try {
        const len = size - st.offset;
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, st.offset);
        st.offset = size;
        const { lines, rest } = splitLines(st.partial, buf);
        st.partial = rest;
        let startAt = 0;
        if (st.skipFirst && lines.length) { startAt = 1; st.skipFirst = false; } // drop the first, cut line
        for (let i = startAt; i < lines.length; i++) applyLine(st, lines[i]);
      } finally { closeSync(fd); }
      prune(st);
    }
    return st;
  }
}

/** Tokens per 2-minute bucket for the last hour; -1 marks a bucket where the same command repeated. */
export function heatOf(st: TranscriptState | null, loopKeys: Set<string>): number[] {
  const out = new Array(30).fill(0);
  if (!st) return out;
  const nowMs = Date.now();
  for (const l of st.lines) {
    const ago = nowMs - l.ts;
    if (ago < 0 || ago >= 3600e3) continue;
    out[29 - Math.floor(ago / 120e3)] += 1;
  }
  for (const t of st.tools) {
    const ago = nowMs - t.at;
    if (ago >= 0 && ago < 3600e3 && loopKeys.has(t.key)) out[29 - Math.floor(ago / 120e3)] = -1;
  }
  return out;
}

/**
 * A question Claude is still waiting on (its question tool), as a need's prompt: the question and its options as
 * written. Several questions, or several options at once, are `multi`. Read from the transcript, never `remote`: only
 * a read of the pane's screen makes it answerable from the dashboard.
 */
export function askingPrompt(a: NonNullable<TranscriptState['asking']>): import('../shared/types').NeedPrompt {
  const first = a.questions[0];
  const multi = a.questions.length > 1 || a.questions.some((q) => q.multiSelect);
  const question = a.questions.length > 1 ? a.questions.map((q, i) => `${i + 1}. ${q.question}`).join('\n') : first?.question ?? '';
  const choices = (first?.options ?? []).map((o, i) => ({ n: i + 1, label: o.label, kind: 'allow' as const, ...(o.description ? { description: o.description } : {}) }));
  return { type: 'question', title: a.questions.length > 1 ? a.questions.map((q) => q.header ?? '').filter(Boolean).join(' · ') : first?.header ?? '', question, detail: '', choices, multi, sure: true, remote: false };
}
