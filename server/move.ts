// Moving sessions off herdr into ShiftBoss's built-in terminal: the pure rules. The engine runs the move itself
// (Engine.moveSessions); see README → "Moving off herdr" and docs/TERMINAL-CORE.md.
//
// A move restarts the session's Claude Code process with its whole history (`claude --resume <session id>`, same
// folder, same model) in the built-in terminal, then closes the herdr pane. The session keeps its name, so
// everything ShiftBoss keeps by name (tasks, lane and slots, the lead setting, monitors, questions waiting on it)
// stays with it untouched. A session moves only when nothing can be cut off: idle or done, never working, never
// waiting on a permission prompt or any other question, no scheduled job or background command that closing the
// old process would end, and nothing ShiftBoss is typing into it.
import type { Session } from '../shared/types';
import type { ToolCall } from './transcripts';

/** A background command or agent started this recently may still be running even though the session is idle. */
export const BACKGROUND_GRACE_MS = 30 * 60e3;
/** Sessions that come over by themselves (the full-screen view, login): quiet for this many minutes first. */
export const FOLLOW_IDLE_MIN = 2;
/** How long a failed automatic move waits before it is tried again. */
export const AUTO_MOVE_RETRY_MS = 30 * 60e3;

/** What the engine knows about one session, besides the Session itself. */
export interface MoveFacts {
  /** It runs in herdr and the built-in terminal can take it (CombinedDriver.legacyPane). */
  inHerdr: boolean;
  /** Its Claude transcript was found (~/.claude/projects/<project>/<session id>.jsonl). */
  transcript: boolean;
  /** Tool calls from its transcript (last 3 hours). */
  tools: ToolCall[];
  /** Being replaced (as the old or the new session), or being moved right now. */
  busyWith: string | null;
  /** ShiftBoss is typing into it right now or about to (an answer within its undo window, a brief, a monitor check). */
  typing: string | null;
  /** Another running session already has this Claude session id (an earlier move that did not finish). */
  twin: string | null;
}

/** Why a session cannot move now, in a few words ("working", "waiting on a permission prompt"), or null: it can. */
export function moveWait(s: Pick<Session, 'name' | 'status' | 'sessionId'>, f: MoveFacts, nowMs = Date.now()): string | null {
  if (!f.inHerdr) return 'already in the built-in terminal';
  if (s.status === 'working') return 'working';
  if (s.status === 'blocked') return 'waiting on a permission prompt or a question';
  if (s.status !== 'idle' && s.status !== 'done') return `status ${s.status}`;
  if (!s.sessionId) return 'no Claude session id yet';
  if (!f.transcript) return 'its transcript was not found';
  if (f.twin) return `the same Claude session already runs as ${f.twin}; close one of them`;
  if (f.busyWith) return f.busyWith;
  if (f.typing) return f.typing;
  if (holdsJob(f.tools, nowMs)) return 'holds a scheduled job (moving would drop it)';
  const bg = lastBackground(f.tools);
  if (bg && nowMs - bg < BACKGROUND_GRACE_MS) return `started a background command ${Math.max(1, Math.round((nowMs - bg) / 60e3))} min ago`;
  return null;
}

/** A scheduled job (CronCreate) newer than its last CronDelete, from the last 7 days. Same rule as holdsScheduledJob. */
function holdsJob(tools: ToolCall[], nowMs: number): boolean {
  let made = 0, deleted = 0;
  for (const t of tools) { if (t.name === 'CronCreate') made = Math.max(made, t.at); else if (t.name === 'CronDelete') deleted = Math.max(deleted, t.at); }
  return made > deleted && nowMs - made < 7 * 864e5;
}

/** When the session last started something in the background (Bash or an agent with run_in_background), or 0. */
function lastBackground(tools: ToolCall[]): number {
  return tools.reduce((m, t) => (t.bg ? Math.max(m, t.at) : m), 0);
}

export interface MovePlanRow { name: string; status: string; wait: string | null }

/** Every herdr session: the ones that can move now (wait null) first, then those that wait and why. */
export function movePlan(rows: { s: Pick<Session, 'name' | 'status' | 'sessionId'>; f: MoveFacts }[], nowMs = Date.now()): MovePlanRow[] {
  const out = rows.filter((r) => r.f.inHerdr).map((r) => ({ name: r.s.name, status: r.s.status, wait: moveWait(r.s, r.f, nowMs) }));
  return [...out.filter((r) => !r.wait), ...out.filter((r) => r.wait)];
}

/**
 * The name the new session carries while both run, so two sessions never share a name: it takes the real name only
 * after the herdr pane is closed. Kept within the 32 characters of a session name.
 */
export function movingName(name: string): string {
  return name.slice(0, 32 - '-moving'.length) + '-moving';
}

/**
 * Automatic moves (Settings → autoMoveFromHerdr, minutes; 0 = off): the first session that can move and has been
 * quiet (no transcript activity) for that long. One at a time; a session whose move failed waits AUTO_MOVE_RETRY_MS.
 */
export function pickAutoMove(rows: { s: Pick<Session, 'name' | 'status' | 'sessionId' | 'lastActivity'>; f: MoveFacts }[], idleMin: number, tried: Map<string, number>, nowMs = Date.now()): string | null {
  if (!idleMin || idleMin <= 0) return null;
  for (const r of rows) {
    if (moveWait(r.s, r.f, nowMs)) continue;
    const last = r.s.lastActivity ? Date.parse(r.s.lastActivity) : NaN;
    if (!Number.isFinite(last) || nowMs - last < idleMin * 60e3) continue;
    const t = tried.get(r.s.name);
    if (t && nowMs - t < AUTO_MOVE_RETRY_MS) continue;
    return r.s.name;
  }
  return null;
}

/** What `shiftboss status` says about herdr, or null when there is nothing to say. */
export function herdrStatusLine(h: { installed: boolean; answering: boolean; sessions: number } | null, herdrPath: string | null): string | null {
  if (!h || !h.installed) return null;
  if (h.sessions > 0) return `${h.sessions} session${h.sessions === 1 ? ' still runs' : 's still run'} in herdr. Move ${h.sessions === 1 ? 'it' : 'them'} into ShiftBoss's terminal with: shiftboss terminal move --all (idle ones move now; the rest are listed with what they wait for).`;
  if (!h.answering) return 'herdr is installed but not running, and no session runs in it: ShiftBoss no longer needs it. ' + uninstallHint(herdrPath);
  return 'herdr is no longer used: no session runs in it. ' + uninstallHint(herdrPath);
}

function uninstallHint(path: string | null): string {
  return `To uninstall it: herdr server stop, then delete ${path ?? 'the herdr binary (which herdr)'}; set "terminal": "builtin" in shiftboss.config.json so ShiftBoss stops looking for it. Keeping it does no harm.`;
}

// ---------------------------------------------------------------- after login: bringing sessions over

/**
 * Where a computer stands with ShiftBoss's own terminal when someone logs in or has just come over from ShiftBoss:
 *  - 'other':  the owner chose the other terminal in the config; leave everything as it is.
 *  - 'check':  the built-in terminal is not the default on this system yet and has not been tried on this computer:
 *              try it first (shiftboss terminal check). A computer where it fails keeps what it has.
 *  - 'ready':  it is in use here (or will be from the next start): sessions can be moved into it.
 */
export function terminalStage(o: { configured?: string; verified: boolean; hasHerdr: boolean; proven: boolean }): 'other' | 'check' | 'ready' {
  if (o.configured === 'herdr') return 'other';
  if (o.configured === 'builtin') return 'ready';
  if (!o.verified && o.hasHerdr && !o.proven) return 'check';
  return 'ready';
}

/**
 * The name a tab was given in the other terminal, or undefined when it has none. That terminal reports a tab nobody
 * named with its own number as the label ("1", "2"): such a tab is unnamed here too, and shows its number here.
 */
export function givenTabName(label: string | undefined | null, number: number | undefined): string | undefined {
  const l = (label ?? '').trim();
  return !l || (number !== undefined && l === String(number)) ? undefined : l;
}

/**
 * Is this command running inside a terminal manager's own pane, where opening the full view would draw a second
 * sidebar inside the first? 'other' inside the terminal app people come from (it marks its panes), 'shiftboss'
 * inside one of ShiftBoss's own panes, null in a plain window.
 */
export function nestedIn(env: Record<string, string | undefined>): 'other' | 'shiftboss' | null {
  if ((env.SHIFTBOSS_PANE ?? '').trim()) return 'shiftboss';
  if (env.HERDR_ENV === '1' || (env.HERDR_PANE_ID ?? '').trim()) return 'other';
  return null;
}

/** What is said as the sessions start to come over (no question is asked), with what happens to each. */
export function moveStart(plan: Pick<MovePlanRow, 'wait'>[]): string {
  const n = plan.length, now = plan.filter((p) => !p.wait).length;
  const what = now === n ? (n === 1 ? 'It moves now' : 'They all move now')
    : now === 0 ? (n === 1 ? 'It is busy, so it moves by itself once it is free' : 'They are busy, so each moves by itself once it is free')
    : `${now} ${now === 1 ? 'moves' : 'move'} now, and the other ${n - now} by ${n - now === 1 ? 'itself' : 'themselves'} once free`;
  return `Bringing ${n === 1 ? 'the 1 session' : `the ${n} sessions`} that still ${n === 1 ? 'runs' : 'run'} in herdr into ShiftBoss's terminal. Each restarts there as the same session, with its history. ${what}.`;
}

/** What the move did, in one line. */
export function moveSummary(results: { result: string; why?: string }[], autoOn: boolean): string {
  const n = (k: string) => results.filter((r) => r.result === k).length;
  const moved = n('moved'), waiting = n('waiting'), failed = n('failed');
  const parts = [`${moved} moved`];
  if (waiting) parts.push(`${waiting} ${waiting === 1 ? 'waits' : 'wait'} until free${autoOn ? ' and then ' + (waiting === 1 ? 'moves' : 'move') + ' by ' + (waiting === 1 ? 'itself' : 'themselves') : ''}`);
  if (failed) parts.push(`${failed} could not be moved (${results.find((r) => r.result === 'failed')?.why ?? 'no reason given'}) and ${failed === 1 ? 'stays' : 'stay'} where ${failed === 1 ? 'it is' : 'they are'}`);
  return parts.join(', ') + '.';
}
