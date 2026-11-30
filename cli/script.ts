// The commands for scripts (stage 4): waits with exit codes, --json output, and the typed event stream. Each is a
// thin client of the local HTTP API (server/api.ts); the rules live in server/automation.ts.
import { EXIT, eventLine, exitFor, parseDuration, parseEventTypes, parseStatuses, waitLine, type HeyEvent } from '../server/automation';

export type Call = (method: string, path: string, body?: unknown) => Promise<any>;
type Flags = Record<string, string>;

/** A usage mistake: said on stderr, exit 2. */
export class Usage extends Error {}

const enc = encodeURIComponent;
const print = (o: unknown) => console.log(JSON.stringify(o, null, 2));

/**
 * Keep waiting, a minute per request, until the wait ends or the whole timeout is used: each next request is pinned
 * to the pane the first one saw, so a session replaced meanwhile ends the wait as gone.
 */
async function more(call: Call, kind: 'wait' | 'wait-output', name: string, first: any, query: URLSearchParams, totalMs: number | null, t0: number): Promise<any> {
  let r = first;
  while (r.result === 'timeout' && r.more) {
    const left = totalMs === null ? null : totalMs - (Date.now() - t0);
    if (left !== null && left <= 0) break;
    const q = new URLSearchParams(query);
    q.set('pin', r.pane);
    if (left !== null) q.set('timeout', String(left)); else q.delete('timeout');
    r = await call('GET', `/api/sessions/${enc(name)}/${kind}?${q}`);
  }
  return { ...r, waitedMs: Date.now() - t0 };
}

function timeoutOf(flags: Flags): number | null {
  const t = parseDuration(flags.timeout);
  if (typeof t === 'string') throw new Usage(t);
  return t;
}

/** `shiftboss wait <session> [--status S] [--timeout T]` or `--match TEXT | --regex P`: returns the exit code. */
export async function waitCmd(call: Call, name: string | undefined, flags: Flags): Promise<number> {
  if (!name) throw new Usage('usage: shiftboss wait <session> [--status idle,done,blocked] [--timeout 30s]\n       shiftboss wait <session or pane id> --match TEXT | --regex PATTERN [--lines N] [--screen] [--timeout 30s]');
  const total = timeoutOf(flags);
  const t0 = Date.now();
  const output = flags.match !== undefined || flags.regex !== undefined;
  const q = new URLSearchParams();
  if (total !== null) q.set('timeout', String(total));
  let r: any;
  if (output) {
    if (flags.match !== undefined) q.set('match', flags.match);
    if (flags.regex !== undefined) q.set('regex', flags.regex);
    if (flags.lines) q.set('lines', flags.lines);
    if (flags.screen === 'true') q.set('source', 'screen');
    r = await more(call, 'wait-output', name, await call('GET', `/api/sessions/${enc(name)}/wait-output?${q}`), q, total, t0);
  } else {
    const until = parseStatuses(flags.status ?? flags.until);
    if (typeof until === 'string') throw new Usage(until);
    q.set('until', until.join(','));
    r = await more(call, 'wait', name, await call('GET', `/api/sessions/${enc(name)}/wait?${q}`), q, total, t0);
  }
  if (flags.json === 'true') print(r); else (r.result === 'matched' ? console.log : console.error)(waitLine(name, r));
  return exitFor(r.result);
}

/** `shiftboss prompt <session> "<text>" [--wait] [--status S] [--timeout T] [--json]`: the exit code. */
export async function promptCmd(call: Call, name: string | undefined, text: string | undefined, flags: Flags, setHeld: (code: number) => void): Promise<number> {
  if (!name || !text) throw new Usage('usage: shiftboss prompt <session> "<text>" [--wait] [--status idle,done,blocked] [--timeout 30s] [--json]');
  const wantWait = flags.wait === 'true';
  if (!wantWait && (flags.status !== undefined || flags.timeout !== undefined)) throw new Usage('--status and --timeout go with --wait');
  if (!wantWait) {
    await call('POST', `/api/sessions/${enc(name)}/prompt`, { text });
    if (flags.json === 'true') print({ ok: true, session: name }); else console.log('sent to ' + name);
    return EXIT.ok;
  }
  const until = parseStatuses(flags.status ?? flags.until);
  if (typeof until === 'string') throw new Usage(until);
  const total = timeoutOf(flags);
  setHeld(EXIT.held);
  const t0 = Date.now();
  const r = await call('POST', `/api/sessions/${enc(name)}/prompt`, { text, wait: { until, timeoutMs: total } });
  if (!r.wait) { // an older server without waits
    console.error(`sent to ${name}, but this ShiftBoss cannot wait; update it (shiftboss update)`);
    return EXIT.error;
  }
  const q = new URLSearchParams({ until: until.join(',') });
  if (total !== null) q.set('timeout', String(total));
  const w = await more(call, 'wait', name, r.wait, q, total, t0);
  if (flags.json === 'true') print(w); else (w.result === 'matched' ? console.log : console.error)(waitLine(name, w));
  return exitFor(w.result);
}

/** `shiftboss events [--json] [--type T,...] [--session NAME]`: one line per event until stopped. */
export async function eventsCmd(base: string, flags: Flags): Promise<number> {
  const types = parseEventTypes(flags.type ?? flags.types);
  if (typeof types === 'string') throw new Usage(types);
  const q = new URLSearchParams();
  if (types.length) q.set('types', types.join(','));
  if (flags.session) q.set('session', flags.session);
  let res: Response;
  try { res = await fetch(`${base}/api/events?${q}`); } catch { throw new Error(`ShiftBoss is not running on ${base}. Start it with: shiftboss start`); }
  if (!res.ok || !res.body) { const d: any = await res.json().catch(() => ({})); throw new Error(d.error ?? `HTTP ${res.status}`); }
  const json = flags.json === 'true';
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      if (json) { process.stdout.write(line + '\n'); continue; }
      let e: any; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'ping') continue;
      if (e.type === 'hello') { console.log(`watching ${e.sessions.length} session${e.sessions.length === 1 ? '' : 's'}; Ctrl+C stops`); continue; }
      console.log(eventLine(e as HeyEvent));
    }
  }
  console.error('ShiftBoss stopped; the event stream ended.');
  return EXIT.error;
}

/**
 * A session as scripts get it: the fields that say what it does, picked one by one.
 */
export function sessionJson(x: any, tasks: any[]): Record<string, unknown> {
  const t = tasks.find((t: any) => t.session === x.name && t.stage >= 2 && t.stage <= 4);
  return {
    name: x.name, pane: x.paneId, status: x.status, cwd: x.cwd, model: x.model, contextPct: Math.round(x.contextPct ?? 0),
    lane: x.lane ?? '', lastActivity: x.lastActivity ?? null, lastTool: x.lastTool ?? null, task: t ? { id: t.id, title: t.title } : null,
    terminal: x.terminal ?? 'main',
  };
}

export const STAGE_WORDS = ['inbox', 'queued', 'progress', 'pr', 'dev', 'live', 'told'];

/** A task for scripts. */
export function taskJson(t: any): Record<string, unknown> {
  return { id: t.id, title: t.title, stage: STAGE_WORDS[t.stage], prio: t.prio, session: t.session, held: !!t.held, requester: t.requester || null, sourceUrl: t.sourceUrl ?? null, updatedAt: t.updatedAt };
}

/** An open need for scripts. */
export function needJson(n: any): Record<string, unknown> {
  return { id: n.id, kind: n.kind, title: n.title, session: n.session, task: n.taskId, answers: n.answers, createdAt: n.createdAt };
}
