// Scripting ShiftBoss (stage 4): waiting for a session, for a pane's output, and the typed event stream. Pure rules
// plus one wait loop that takes its clock and its look at the sessions from the caller, so tests run it without a
// server. The HTTP routes live in api.ts, the commands in cli/shiftboss.ts.
import type { AgentStatus, Snapshot } from '../shared/types';

/**
 * The exit codes a script can rely on. 0 and 1 as usual, 2 for a wrong command line; the rest say how a wait ended.
 * Kept in this one table: the CLI, its help and docs/TERMINAL-CORE.md read it from here.
 */
export const EXIT = {
  ok: 0,
  /** Anything that went wrong: ShiftBoss not running, a refusal, a bad answer. */
  error: 1,
  /** The command line was wrong. */
  usage: 2,
  /** The wait ran out of time. */
  timeout: 3,
  /** The session ended, or another one took its pane, while it was waited on. */
  gone: 4,
  /** A prompt was sent but the session did not start working within PROMPT_START_MS. */
  stalled: 5,
  /** The owner's mode held the action for approval (or recorded it in Dry run): nothing was done yet. */
  held: 6,
} as const;

/** What a wait may wait for. `working` too, for a script that waits for a turn to start. */
export const WAIT_STATUSES = ['idle', 'done', 'blocked', 'working'] as const;
export type WaitStatus = (typeof WAIT_STATUSES)[number];
/** Without --status: the first settled state (a turn ended, or it waits on the owner). */
export const SETTLED: WaitStatus[] = ['idle', 'done', 'blocked'];
/** After a prompt, the session must show it took it within this long, or the wait ends as stalled. */
export const PROMPT_START_MS = 5_000;
/** The longest one HTTP wait runs; the CLI asks again for longer waits (each time pinned to the same pane). */
export const WAIT_CHUNK_MAX_MS = 60_000;
/** How often a wait looks again when nothing told it of a change (the engine tells it on every change). */
export const WAIT_POLL_MS = 500;
/** How often an output wait reads the pane. */
export const OUTPUT_POLL_MS = 250;

/** `idle,done` or a list: the statuses to wait for, or an error message. Empty means the settled ones. */
export function parseStatuses(v: unknown): WaitStatus[] | string {
  if (v === undefined || v === null || v === '' || v === 'true') return [...SETTLED];
  const parts = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const bad = parts.filter((x) => !(WAIT_STATUSES as readonly string[]).includes(x));
  if (bad.length) return `--status takes ${WAIT_STATUSES.join(', ')} (one or several, comma-separated), not ${bad.join(', ')}`;
  return [...new Set(parts)] as WaitStatus[];
}

/**
 * A time the person types: `30s`, `2m`, `1h`, `500ms`, or a plain number of milliseconds. Null for none (wait for
 * ever), a string for a mistake. At most a day.
 */
export function parseDuration(v: unknown): number | null | string {
  if (v === undefined || v === null || v === '' || v === 'true') return null;
  const m = String(v).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
  if (!m) return `--timeout takes a time like 30s, 2m, 1h or a number of milliseconds, not ${String(v).slice(0, 40)}`;
  const n = Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as Record<string, number>)[m[2] ?? 'ms'];
  if (!Number.isFinite(n) || n < 0) return '--timeout must be a positive time';
  return Math.min(Math.round(n), 86_400_000);
}

/** What an output wait looks for: plain text, or a regular expression (at most 500 characters). */
export function outputMatcher(o: { match?: unknown; regex?: unknown }): ((text: string) => string | null) | string {
  const text = typeof o.match === 'string' && o.match !== '' ? o.match : null;
  const re = typeof o.regex === 'string' && o.regex !== '' ? o.regex : null;
  if (!!text === !!re) return 'Give exactly one of --match TEXT or --regex PATTERN';
  if ((text ?? re)!.length > 500) return 'The pattern is too long (500 characters at most)';
  if (text) return (s) => s.split('\n').find((l) => l.includes(text)) ?? null;
  let rx: RegExp;
  try { rx = new RegExp(re!, 'm'); } catch (e) { return 'Not a regular expression: ' + (e as Error).message; }
  return (s) => {
    const m = rx.exec(s);
    if (!m) return null;
    // The whole line the match is on, which is what a script usually wants to print.
    const start = s.lastIndexOf('\n', m.index) + 1, end = s.indexOf('\n', m.index + m[0].length);
    return s.slice(start, end < 0 ? undefined : end);
  };
}

/** What a wait looks at: the session as the engine sees it now, or null when it is not running. */
export interface WaitLook { status: AgentStatus; paneId: string; lastActivity?: string | null }

export type WaitResult =
  | { result: 'matched'; status: AgentStatus; waitedMs: number }
  | { result: 'timeout'; status: AgentStatus | null; waitedMs: number }
  | { result: 'gone'; status: null; waitedMs: number }
  | { result: 'stalled'; status: AgentStatus; waitedMs: number };

export interface WaitIo {
  look: () => WaitLook | null;
  /** Calls fn when something may have changed; returns how to stop. */
  subscribe: (fn: () => void) => () => void;
  now?: () => number;
  pollMs?: number;
}

/**
 * Wait until the session shows one of `until`, pinned to the pane it had when the wait began (`pin`): a session of
 * the same name in another pane (a replacement, a restart) does not count, it ends the wait as gone. `timeoutMs` null
 * waits for ever. `afterPrompt`: a prompt was just typed, so first the session must show it took it (working,
 * blocked, a new status or new activity) within PROMPT_START_MS, or the wait ends as stalled; a status it already
 * had before the prompt does not count as the answer.
 */
export function waitForStatus(io: WaitIo, o: { pin: string; until: readonly string[]; timeoutMs: number | null; afterPrompt?: { status: AgentStatus; lastActivity: string | null } }): Promise<WaitResult> {
  const now = io.now ?? Date.now;
  const t0 = now();
  return new Promise((resolve) => {
    let started = !o.afterPrompt;
    let done = false;
    let off: (() => void) | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const finish = (r: WaitResult) => { if (done) return; done = true; off?.(); if (timer) clearInterval(timer); resolve(r); };
    const check = () => {
      if (done) return;
      const s = io.look();
      const waited = now() - t0;
      if (!s || s.paneId !== o.pin) return finish({ result: 'gone', status: null, waitedMs: waited });
      if (!started) {
        const a = o.afterPrompt!;
        if (s.status === 'working' || s.status === 'blocked' || s.status !== a.status || (s.lastActivity ?? null) !== a.lastActivity) started = true;
        else if (waited >= PROMPT_START_MS) return finish({ result: 'stalled', status: s.status, waitedMs: waited });
      }
      if (started && o.until.includes(s.status)) return finish({ result: 'matched', status: s.status, waitedMs: waited });
      if (o.timeoutMs !== null && waited >= o.timeoutMs) return finish({ result: 'timeout', status: s.status, waitedMs: waited });
    };
    off = io.subscribe(check);
    timer = setInterval(check, io.pollMs ?? WAIT_POLL_MS);
    check();
  });
}

/** Wait until the pane's text (read by `read`) shows the pattern. Ends as gone when reading fails (the pane closed). */
export async function waitForOutput(read: () => Promise<string>, match: (text: string) => string | null, o: { timeoutMs: number | null; now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number }): Promise<{ result: 'matched'; line: string; waitedMs: number } | { result: 'timeout' | 'gone'; waitedMs: number }> {
  const now = o.now ?? Date.now, sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const t0 = now();
  for (;;) {
    let text: string;
    try { text = await read(); } catch { return { result: 'gone', waitedMs: now() - t0 }; }
    const line = match(text);
    if (line !== null) return { result: 'matched', line, waitedMs: now() - t0 };
    if (o.timeoutMs !== null && now() - t0 >= o.timeoutMs) return { result: 'timeout', waitedMs: now() - t0 };
    await sleep(o.pollMs ?? OUTPUT_POLL_MS);
  }
}

/** The exit code for how a wait ended. */
export function exitFor(result: string): number {
  return result === 'matched' ? EXIT.ok : result === 'timeout' ? EXIT.timeout : result === 'gone' ? EXIT.gone : result === 'stalled' ? EXIT.stalled : EXIT.error;
}

/** One line a person reads for how a wait ended. */
export function waitLine(name: string, r: { result: string; status?: string | null; line?: string; waitedMs: number }): string {
  const s = Math.round(r.waitedMs / 100) / 10;
  if (r.result === 'matched') return r.line !== undefined ? r.line : `${name} is ${r.status} (after ${s} s)`;
  if (r.result === 'timeout') return `${name}: still ${r.status ?? 'not there'} after ${s} s; stopped waiting`;
  if (r.result === 'gone') return `${name} ended, or another session took its place, while it was waited on`;
  if (r.result === 'stalled') return `${name} did not start on the prompt within ${PROMPT_START_MS / 1000} s (it is ${r.status})`;
  return `${name}: ${r.result}`;
}

// ---------- the typed event stream ----------

/** What the event stream compares between two snapshots: small, picked field by field. */
export interface EventView {
  sessions: Map<string, { status: string; paneId: string; cwd: string }>;
  needs: Map<number, { kind: string; title: string; session: string | null; answer: string | null }>;
  tasks: Map<string, { stage: number; session: string | null; title: string }>;
}

export function eventView(s: Pick<Snapshot, 'sessions' | 'needs' | 'tasks'>): EventView {
  return {
    sessions: new Map(s.sessions.map((x) => [x.name, { status: x.status, paneId: x.paneId, cwd: x.cwd }])),
    needs: new Map(s.needs.map((n) => [n.id, { kind: n.kind, title: n.title, session: n.session, answer: n.answer }])),
    tasks: new Map(s.tasks.map((t) => [t.id, { stage: t.stage, session: t.session, title: t.title }])),
  };
}

/** The event types, for the help and for checking a --type filter. */
export const EVENT_TYPES = ['session.started', 'session.status', 'session.ended', 'need.opened', 'need.answered', 'need.closed', 'task.created', 'task.stage', 'task.assigned', 'worktree.created', 'worktree.opened', 'worktree.removed'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type HeyEvent = { type: EventType; at: string } & Record<string, unknown>;

/** What changed from `a` to `b`, as typed events in a stable order. `a` null: nothing (the stream's start says what is). */
export function diffEvents(a: EventView | null, b: EventView, at: string): HeyEvent[] {
  if (!a) return [];
  const out: HeyEvent[] = [];
  for (const [name, s] of b.sessions) {
    const was = a.sessions.get(name);
    if (!was || was.paneId !== s.paneId) {
      if (was) out.push({ type: 'session.ended', at, session: name, pane: was.paneId });
      out.push({ type: 'session.started', at, session: name, pane: s.paneId, status: s.status, cwd: s.cwd });
    } else if (was.status !== s.status) out.push({ type: 'session.status', at, session: name, pane: s.paneId, from: was.status, to: s.status });
  }
  for (const [name, s] of a.sessions) if (!b.sessions.has(name)) out.push({ type: 'session.ended', at, session: name, pane: s.paneId });
  for (const [id, n] of b.needs) {
    const was = a.needs.get(id);
    if (!was) { if (!n.answer) out.push({ type: 'need.opened', at, need: id, kind: n.kind, title: n.title, session: n.session }); }
    else if (!was.answer && n.answer) out.push({ type: 'need.answered', at, need: id, session: n.session, answer: n.answer });
  }
  for (const [id, n] of a.needs) if (!b.needs.has(id) && !n.answer) out.push({ type: 'need.closed', at, need: id, session: n.session });
  for (const [id, t] of b.tasks) {
    const was = a.tasks.get(id);
    if (!was) out.push({ type: 'task.created', at, task: id, title: t.title, stage: t.stage, session: t.session });
    else {
      if (was.stage !== t.stage) out.push({ type: 'task.stage', at, task: id, from: was.stage, to: t.stage });
      if (was.session !== t.session) out.push({ type: 'task.assigned', at, task: id, from: was.session, to: t.session });
    }
  }
  return out;
}

/** Keep an event? `types` (empty: all; a name ending in `.` or `.*` takes the whole group) and one session. */
export function eventFilter(types: string[], session: string | null): (e: HeyEvent) => boolean {
  const want = types.map((t) => t.replace(/\.\*$/, '.'));
  return (e) => (!want.length || want.some((t) => (t.endsWith('.') ? e.type.startsWith(t) : e.type === t))) && (!session || e.session === session);
}

/** A --type list checked against EVENT_TYPES; an error message when one is unknown. */
export function parseEventTypes(v: unknown): string[] | string {
  if (v === undefined || v === null || v === '' || v === 'true') return [];
  const parts = String(v).split(',').map((x) => x.trim()).filter(Boolean);
  const groups = new Set(EVENT_TYPES.map((t) => t.split('.')[0]));
  const bad = parts.filter((p) => !(EVENT_TYPES as readonly string[]).includes(p) && !groups.has(p.replace(/\.\*?$/, '')));
  if (bad.length) return `Unknown event type ${bad.join(', ')}. Types: ${EVENT_TYPES.join(', ')} (or a group: session.*, need.*, task.*, worktree.*)`;
  return parts.map((p) => (groups.has(p) ? p + '.' : p));
}

/** One event as a line a person reads. */
export function eventLine(e: HeyEvent): string {
  const t = e.at.slice(11, 19);
  switch (e.type) {
    case 'session.started': return `${t} ${e.session} started (${e.status})`;
    case 'session.status': return `${t} ${e.session}: ${e.from} -> ${e.to}`;
    case 'session.ended': return `${t} ${e.session} ended`;
    case 'need.opened': return `${t} needs you #${e.need}: ${e.title}${e.session ? ` (${e.session})` : ''}`;
    case 'need.answered': return `${t} answered #${e.need}: ${e.answer}`;
    case 'need.closed': return `${t} closed #${e.need}`;
    case 'task.created': return `${t} ${e.task} filed: ${e.title}`;
    case 'task.stage': return `${t} ${e.task}: stage ${e.from} -> ${e.to}`;
    case 'task.assigned': return `${t} ${e.task}: ${e.from ?? 'nobody'} -> ${e.to ?? 'nobody'}`;
    case 'worktree.created': return `${t} worktree ${e.branch ?? ''} made at ${e.path}${e.workspace ? ` (${e.workspace})` : ''}`;
    case 'worktree.opened': return `${t} worktree ${e.branch ?? ''} opened at ${e.path}${e.workspace ? ` (${e.workspace})` : ''}`;
    case 'worktree.removed': return `${t} worktree at ${e.path} removed${e.forced ? ' (forced)' : ''}`;
  }
}
