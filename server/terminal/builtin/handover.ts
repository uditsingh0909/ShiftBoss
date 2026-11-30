// Updating the terminal itself: after ShiftBoss updates, the detached host (host.ts) still runs the code it was started
// with, so what a newer host does (answering prompts from the dashboard, forms, arranging tabs) stays off until it is
// replaced. A hand-over replaces it: the old host is stopped the way `shiftboss terminal stop --force` stops it (its
// tabs written to layout.json one last time, kept), and the new one brings the tabs back and resumes the Claude Code
// sessions in them (the restore path, layout.ts).
//
// It cuts nothing off, so it happens only when every Claude Code session in the host is idle or done (not working,
// not waiting on a prompt or a question), every plain terminal sits at its prompt with nothing running in the
// foreground, nobody typed into an attached pane in the last two minutes (hosts of TYPED_REVISION say when), the
// server sends nothing into a pane right then (Engine.busyReason), and layout.json holds every pane the host has. Pure
// rules here; BuiltinDriver.hostSurvey and handOverHost run them against a real host. Unit tested in test/stage7.test.ts.
import type { Layout } from './layout';
import { HANDOVER_MIN_REVISION } from './protocol';

/** How long after the last key typed into an attached pane the terminal is still left alone. */
export const TYPING_QUIET_MS = 120_000;
/** How often the server looks again while a hand-over waits. */
export const HANDOVER_CHECK_MS = 60_000;
/** The first look after the server starts (an update has just restarted it). */
export const HANDOVER_FIRST_MS = 20_000;

/** What runs in a plain terminal's foreground, when that can be known (Linux, macOS); null when it cannot (Windows). */
export interface Foreground { shell: number; procs: { pid: number; argv: string[] }[] }

/** A pane as the hand-over rules see it: what the host lists, plus what runs in it and its screen when needed. */
export interface SurveyPane {
  id: string; tab: string; name: string; label: string;
  /** 'claude' while Claude Code runs in it. */
  agent: string;
  status: string; session: string | null;
  /** Clients that show it. */
  attached: number;
  /** When an attached keyboard last typed into it (TYPED_REVISION); undefined from an older host. */
  typedAt?: number;
  /** In a tab of its own the view shows over another (never saved, never brought back). */
  temp?: boolean;
  /** Plain terminals: the foreground, or null when it cannot be known. */
  fg?: Foreground | null;
  /** Plain terminals whose foreground cannot be known: the visible screen. */
  screen?: string;
}

export interface Survey {
  /** The running host's revision and version, and this build's. */
  revision: number; version: string; target: number;
  panes: SurveyPane[];
}

export interface Blocker { pane?: string; why: string; /** It will not clear by itself: say so, do not wait. */ final?: boolean }

/** Is the running host older code than this build's? A newer host (a downgrade) is left alone. */
export const hostIsOlder = (revision: number | undefined, mine: number): boolean => (Number(revision) || 0) < mine;

/** Does the last line with text on a screen look like a shell waiting for a command? For hosts whose foreground cannot be read (Windows). */
export function looksAtPrompt(screen: string): boolean {
  const last = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean).at(-1) ?? '';
  if (!last) return false;
  if (/^PS [^\n]*>$/.test(last)) return true; // PowerShell
  if (/^[A-Za-z]:\\[^\n]*>$/.test(last)) return true; // cmd
  return /[$#%>❯]$/.test(last) && last.length <= 200; // sh, bash, zsh, fish
}

const who = (p: SurveyPane) => p.name || p.label || p.id;
const base = (a: string) => a.split(/[\\/]/).at(-1) || a;

/** Why this one pane may not be stopped now, or null. */
export function paneBlocker(p: SurveyPane, now: number): Blocker | null {
  if (p.attached > 0 && p.typedAt && now - p.typedAt < TYPING_QUIET_MS) return { pane: p.id, why: `someone is typing in ${who(p)}` };
  if (p.temp) return { pane: p.id, why: `a command the view opened runs in ${who(p)}` };
  if (p.agent === 'claude') {
    if (p.status === 'idle' || p.status === 'done') return null;
    if (p.status === 'working') return { pane: p.id, why: `${who(p)} is working` };
    if (p.status === 'blocked') return { pane: p.id, why: `${who(p)} waits on a question or a permission prompt` };
    return { pane: p.id, why: `${who(p)} is starting or its state is not known yet` };
  }
  if (p.fg) {
    const running = p.fg.procs.filter((x) => x.pid !== p.fg!.shell);
    if (running.length) return { pane: p.id, why: `${who(p)} runs ${base(running[0].argv[0] ?? 'a program')}` };
    return null;
  }
  if (p.screen !== undefined && looksAtPrompt(p.screen)) return null;
  return { pane: p.id, why: `${who(p)} may be running something (it does not show a prompt)` };
}

/**
 * Everything that keeps the hand-over from happening now. Empty: it may go ahead. `busy` is the server's own reason
 * (Engine.busyReason); `restore` and `resume` are the config's terminalRestore and terminalResume.
 */
export function handoverBlockers(s: Survey, o: { now: number; busy?: string | null; restore?: boolean; resume?: boolean }): Blocker[] {
  if (!hostIsOlder(s.revision, s.target)) return [];
  if ((s.revision || 0) < HANDOVER_MIN_REVISION) return [{ why: 'the running terminal is too old to bring its tabs back after an update', final: true }];
  if (o.restore === false) return [{ why: 'bringing the tabs back after a restart is turned off ("terminalRestore": false)', final: true }];
  const out: Blocker[] = [];
  if (o.resume === false && s.panes.some((p) => p.agent === 'claude')) out.push({ why: 'resuming Claude Code sessions after a restart is turned off ("terminalResume": false)', final: true });
  // busyReason says what to wait for ("your answers are sent").
  if (o.busy) out.push({ why: 'until ' + o.busy });
  for (const p of s.panes) { const b = paneBlocker(p, o.now); if (b) out.push(b); }
  return out;
}

/**
 * The panes a layout would not bring back as they are now: a pane missing from it, or a Claude Code session that is
 * not the one it holds for that pane. Panes in a temporary tab are never saved and do not count.
 */
export function layoutMissing(layout: Pick<Layout, 'panes'> | null, panes: Pick<SurveyPane, 'id' | 'agent' | 'session' | 'temp'>[]): string[] {
  const kept = new Map((layout?.panes ?? []).map((p) => [p.id, p]));
  return panes.filter((p) => !p.temp).filter((p) => {
    const k = kept.get(p.id);
    if (!k) return true;
    return p.agent === 'claude' && !!p.session && k.session !== p.session;
  }).map((p) => p.id);
}

/** The blockers as one short line ("work is working; p3 runs sleep"), at most `max` named. */
export function blockerText(bs: Blocker[], max = 3): string {
  const shown = bs.slice(0, max).map((b) => b.why);
  return shown.join('; ') + (bs.length > max ? `; and ${bs.length - max} more` : '');
}

/** The feed line while a hand-over waits. `terminal`: a named terminal's name (null: the main one). */
export function waitingLine(target: number, bs: Blocker[], terminal: string | null = null): string {
  const t = terminal ? `The terminal ${terminal}` : 'The terminal';
  if (bs.some((b) => b.final)) return `${t} keeps running the older version: ${blockerText(bs.filter((b) => b.final))}.`;
  return `${t} will update to revision ${target} once every session is idle (waiting: ${blockerText(bs)}).`;
}

/** The feed line once it is done. */
export function doneLine(target: number, o: { panes: number; resumed: number }, terminal: string | null = null): string {
  const t = terminal ? `the terminal ${terminal}` : 'the terminal';
  return `Updated ${t} to revision ${target}: ${o.panes} pane${o.panes === 1 ? '' : 's'} back, ${o.resumed} Claude Code session${o.resumed === 1 ? '' : 's'} resumed.`;
}

/** What a hand-over came to. */
export interface HandoverResult {
  /** none: no host runs; current: it is this build's; waiting: blockers say why; updated: done; failed: note says why. */
  state: 'none' | 'current' | 'waiting' | 'updated' | 'failed';
  revision: number | null; target: number;
  blockers: Blocker[];
  panes?: number; resumed?: number;
  note: string;
}
