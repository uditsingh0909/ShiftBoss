// A trace of where the view's time goes, for a computer on which it feels slow. Off unless SHIFTBOSS_TUI_TRACE names
// a file; then the view appends one line per event to it and a summary when it is left. A line holds a time, a kind
// and numbers: how many bytes came in and what they parsed into, how long a frame took to build and to be taken by
// the terminal, how long the host and the local API took to answer. It never holds anything that was typed, anything
// a pane showed, a name or a folder: counts, milliseconds and fixed words only (the tests check that). The rules are
// pure and unit tested (test/tui.test.ts); the file is written in batches, so the trace itself costs little.
import { appendFileSync } from 'node:fs';
import type { Token } from './keys';

/** The environment variable that turns the trace on: the file to append to. */
export const TRACE_ENV = 'SHIFTBOSS_TUI_TRACE';

/** What a line may hold besides its kind: numbers, yes/no, and words from the view's own fixed lists. */
export type TraceFields = Record<string, number | boolean | string>;

/** A value as it is written: a number with at most one decimal, 1 or 0, or a word with nothing in it but letters, digits and - _ . / : */
function shown(v: number | boolean | string): string {
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '-';
  return v.replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 48) || '-';
}

/** One line: milliseconds since the trace began, the kind, then the fields as name=value. */
export function traceLine(atMs: number, kind: string, fields: TraceFields = {}): string {
  let s = `${(Math.round(atMs * 10) / 10).toFixed(1).padStart(10)} ${shown(kind)}`;
  for (const k of Object.keys(fields)) s += ` ${shown(k)}=${shown(fields[k])}`;
  return s;
}

/**
 * What one chunk of input was, without what it said: its size, how many tokens it parsed into and of which kinds
 * (typed text, whole sequences, mouse reports and what they were, the Esc key, pastes, the prefix, the terminal's
 * own replies), and whether its end was left waiting for the rest of a sequence.
 */
export function inputFields(bytes: number, tokens: Token[], pending: boolean): TraceFields {
  const n = { text: 0, seq: 0, mouse: 0, esc: 0, paste: 0, prefix: 0, reply: 0, intr: 0, press: 0, release: 0, move: 0, wheel: 0 };
  for (const t of tokens) {
    if (t.t === 'text') { if (t.paste) n.paste++; else n.text++; }
    else if (t.t === 'paste-start' || t.t === 'paste-end') n.paste++;
    else if (t.t === 'mouse') { n.mouse++; if (t.wheel) n.wheel++; else if (t.motion) n.move++; else if (t.down) n.press++; else n.release++; }
    else n[t.t]++;
  }
  const out: TraceFields = { bytes, tokens: tokens.length };
  for (const k of Object.keys(n) as (keyof typeof n)[]) if (n[k]) out[k] = n[k];
  out.pending = pending;
  return out;
}

/** The middle value and the largest of a list of durations; zeros for an empty list. */
export function midAndWorst(ms: number[]): { n: number; median: number; worst: number } {
  if (!ms.length) return { n: 0, median: 0, worst: 0 };
  const s = [...ms].sort((a, b) => a - b);
  return { n: s.length, median: s[Math.floor((s.length - 1) / 2)], worst: s[s.length - 1] };
}

/** The lines written when the view is left: for every duration that was measured, how often, the median and the worst. */
export function summaryLines(atMs: number, samples: ReadonlyMap<string, number[]>): string[] {
  const out = [traceLine(atMs, 'summary', { kinds: samples.size })];
  for (const [name, ms] of samples) { const r = midAndWorst(ms); out.push(traceLine(atMs, 'summary', { of: name, n: r.n, median_ms: r.median, worst_ms: r.worst })); }
  return out;
}

export interface Trace {
  /** Is anything written? Call sites that would build fields check this first, so a trace that is off costs one test. */
  readonly on: boolean;
  /** Milliseconds, for measuring a duration (0 when off). */
  now(): number;
  /** One event. `ms` names the fields that are durations: they also go into the summary, under "<kind>.<field>". */
  ev(kind: string, fields?: TraceFields, ms?: string[]): void;
  /** The summary, and everything not yet written. */
  close(): void;
}

const OFF: Trace = { on: false, now: () => 0, ev: () => {}, close: () => {} };

/** At most this many lines are held before they are written, and at most this long. */
const BATCH_LINES = 64;
const BATCH_MS = 500;
/** No more durations than this are kept per kind for the summary (the newest replace the oldest). */
const MAX_SAMPLES = 20000;

/**
 * The trace for this run: writing to `path`, or off when there is none. `write` is where the lines go (the file,
 * appended, readable by this user only); a path that cannot be written turns the trace off, quietly.
 */
export function openTrace(path: string | undefined | null, write?: (text: string) => void, clock: () => number = () => performance.now()): Trace {
  const file = (path ?? '').trim();
  if (!file && !write) return OFF;
  const put = write ?? ((text: string) => appendFileSync(file, text, { mode: 0o600 }));
  const t0 = clock();
  const samples = new Map<string, number[]>();
  let lines: string[] = [], timer: ReturnType<typeof setTimeout> | null = null, dead = false;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!lines.length || dead) return;
    const text = lines.join('\n') + '\n';
    lines = [];
    try { put(text); } catch { dead = true; }
  };
  const add = (line: string) => {
    if (dead) return;
    lines.push(line);
    if (lines.length >= BATCH_LINES) flush();
    else if (!timer) { timer = setTimeout(flush, BATCH_MS); (timer as { unref?: () => void }).unref?.(); }
  };
  add(traceLine(0, 'start', { pid: process.pid, platform: process.platform }));
  flush(); // a file that cannot be written is found out now
  if (dead) return OFF;
  return {
    on: true,
    now: clock,
    ev(kind, fields = {}, ms = []) {
      add(traceLine(clock() - t0, kind, fields));
      for (const k of ms) {
        const v = fields[k];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        let list = samples.get(`${kind}.${k}`);
        if (!list) samples.set(`${kind}.${k}`, (list = []));
        if (list.length >= MAX_SAMPLES) list.shift();
        list.push(v);
      }
    },
    close() {
      for (const l of summaryLines(clock() - t0, samples)) add(l);
      flush();
      dead = true;
    },
  };
}
