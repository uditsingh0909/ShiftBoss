// Updating the terminal itself after ShiftBoss updates (the rules: server/terminal/builtin/handover.ts).
//
// The update replaces the program and restarts the server; the terminal's host keeps running the code it was started
// with, with every session in it. This looks at it shortly after the server starts and then every minute: when a
// running host (the main terminal's, and each named terminal's on its own) is older than this build, it is handed over
// to a new one as soon as that cuts nothing off: every Claude Code session idle or done, every plain terminal at its
// prompt, nobody typing, nothing being sent (Engine.busyReason). Until then it waits and says so, once, in the feed.
// Settings → Updates → "Update the terminal by itself" (autoHostUpdate: false) only looks; `shiftboss terminal update
// --now` (POST /api/terminal/update) still hands over when it is safe, never through busy sessions.
import type { TerminalUpdateStatus } from '../shared/types';
import { doneLine, HANDOVER_CHECK_MS, HANDOVER_FIRST_MS, HOST_REVISION, type HandoverResult, type TerminalDriver } from './terminal/driver';

export interface HostUpdaterHooks {
  /** The terminals whose host may run: the main one (null name) and each named one running now. */
  terminals: () => { name: string | null; driver: TerminalDriver }[];
  /** autoHostUpdate. */
  enabled: () => boolean;
  busy: () => string | null;
  /** Runs `fn` with the engine's poll held, so sessions do not drop off the board while the host is replaced. */
  hold: <T>(fn: () => Promise<T>) => Promise<T>;
  log: (text: string) => void;
  /** Tests: the revision to compare with (HOST_REVISION). */
  mine?: number;
}

const label = (name: string | null) => name ?? 'main';

/** The overall state of several terminals: the one that needs the owner most. */
export function overallState(states: string[]): TerminalUpdateStatus['state'] {
  for (const s of ['failed', 'updating', 'waiting', 'off', 'updated'] as const) if (states.includes(s)) return s;
  return states.includes('current') ? 'current' : 'none';
}

export class HostUpdater {
  status: TerminalUpdateStatus;
  private running = false;
  /** Per terminal: the feed line last said, so a minute's look that finds the same thing says nothing. */
  private said = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private h: HostUpdaterHooks) {
    this.status = { state: 'none', note: 'Not checked yet', target: h.mine ?? HOST_REVISION, checkedAt: null, terminals: [] };
  }

  /** Look at every terminal; hand over the ones that may go now when `apply` (or the setting) says so. Never throws. */
  async check(o: { apply?: boolean } = {}): Promise<TerminalUpdateStatus> {
    if (this.running) return this.status;
    this.running = true;
    const apply = o.apply ?? this.h.enabled();
    const rows: TerminalUpdateStatus['terminals'] = [];
    try {
      for (const t of this.h.terminals()) {
        if (!t.driver.handOverHost) continue;
        let r: HandoverResult;
        try {
          // Look first without the poll held; hold it only for the hand-over itself.
          r = await t.driver.handOverHost({ busy: this.h.busy, mine: this.h.mine, apply: false });
          if (r.state === 'waiting' && !r.blockers.length && apply) {
            this.status = { ...this.status, state: 'updating', note: 'Updating the terminal…' };
            r = await this.h.hold(() => t.driver.handOverHost!({ busy: this.h.busy, mine: this.h.mine, apply: true }));
          }
        } catch (e) { r = { state: 'failed', revision: null, target: this.status.target, blockers: [], note: 'The terminal could not be updated: ' + (e as Error).message.slice(0, 200) }; }
        let state: string = r.state, note = r.note;
        if (r.state === 'waiting' && !r.blockers.length && !apply) {
          state = 'off';
          note = `The terminal${t.name ? ' ' + t.name : ''} runs an older version (revision ${r.revision}); updating it by itself is off. shiftboss terminal update --now updates it now (nothing would be cut off).`;
        }
        if (r.state === 'updated') note = doneLine(r.target, { panes: r.panes ?? 0, resumed: r.resumed ?? 0 }, t.name);
        rows.push({ name: label(t.name), state, revision: r.revision, note, blockers: r.blockers.map((b) => b.why) });
        this.tell(label(t.name), state, note);
      }
    } finally { this.running = false; }
    const state = overallState(rows.map((r) => r.state));
    const lead = rows.find((r) => r.state === state);
    const note = lead?.note ?? (state === 'current' ? `The terminal runs this version (revision ${this.status.target}).` : 'The terminal is not running; it starts as this version.');
    this.status = { state, note, target: this.status.target, checkedAt: new Date().toISOString(), terminals: rows };
    return this.status;
  }

  /** One feed line per change of what a terminal waits for: not one a minute. */
  private tell(name: string, state: string, note: string): void {
    if (state === 'current' || state === 'none') { this.said.delete(name); return; }
    // While waiting, what blocks it changes from minute to minute (another session starts working): say it once.
    const key = state === 'waiting' ? 'waiting' : `${state}:${note}`;
    if (this.said.get(name) === key) return;
    this.said.set(name, key);
    this.h.log(note);
  }

  /** Shortly after the start, then every minute. */
  start(after: () => void = () => {}, first = HANDOVER_FIRST_MS, every = HANDOVER_CHECK_MS): () => void {
    const tick = async () => {
      try { await this.check(); after(); } catch { /* check never throws */ }
      this.timer = setTimeout(() => void tick(), every);
    };
    this.timer = setTimeout(() => void tick(), first);
    return () => { if (this.timer) clearTimeout(this.timer); this.timer = null; };
  }
}

/** What `shiftboss update` adds once a new version is installed: what becomes of the terminal and its sessions. */
export function afterUpdateLine(auto: boolean): string {
  return auto
    ? "The terminal's sessions move to the new version once they are all idle: its tabs come back and Claude Code sessions resume (shiftboss terminal update says what it waits for)."
    : 'The terminal keeps its version (updating it by itself is off, Settings → Updates); shiftboss terminal update --now moves it once nothing would be cut off.';
}

/** `shiftboss terminal update [--now]` as lines: each terminal's state, and what to do next when anything waits. */
export function terminalUpdateLines(st: Pick<TerminalUpdateStatus, 'state' | 'note' | 'terminals'>, o: { auto: boolean; only?: string | null }): string[] {
  const rows = st.terminals.filter((t) => !o.only || t.name === o.only);
  if (!rows.length) return [st.state === 'current' ? st.note : 'The terminal is not running; it starts as this version.'];
  const out: string[] = [];
  for (const t of rows) {
    out.push((rows.length > 1 || t.name !== 'main' ? `${t.name}: ` : '') + t.note);
    if (t.state === 'waiting' && t.blockers.length) {
      out.push(o.auto ? '  It updates by itself as soon as nothing is left running; nothing is cut off meanwhile.' : '  Updating by itself is off: run shiftboss terminal update --now again once they are idle.');
    }
  }
  return out;
}
