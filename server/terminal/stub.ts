// TEST ONLY. A terminal runtime that runs nothing: a fixed set of Claude Code "sessions" for end-to-end tests of the
// server (the dashboard, the CLI, MCP) on a computer or CI box without herdr. Selected only
// by SHIFTBOSS_TERMINAL=stub (createDriver in ./driver.ts); a normal start never gets it.
//
// - Sessions: lead (idle), billing (working), ops (blocked). To change them while the server runs, write
//   <data dir>/stub-terminal.json as {"agents":[{"name":"lead","status":"idle"}, ...]} (status: working | idle | done |
//   blocked; optional "session": a Claude session id, so its transcript under ~/.claude/projects gives the lines); it is
//   read again on every poll. Optional "space": the workspace it sits in, as a workspace id and its name, e.g.
//   {"id":"w2","label":"ShiftBoss"} ; the workspaces are then listed as the built-in terminal lists them.
// - Nothing is typed anywhere: every prompt, Esc, focus, spawn and close is appended to <data dir>/stub-terminal.log
//   as one JSON line {at, op, pane, name, text?}, so a test can check what ShiftBoss would have typed and where.
// - It keeps the real runtime's safety behaviour: a prompt or Esc into a blocked pane throws PaneBlockedError, and
//   close refuses a pane that works or is blocked.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PaneBlockedError, promptText, type PaneInfo, type PaneRect, type RuntimeCheck, type SpawnAgentOptions, type TabInfo, type TerminalAgent, type TerminalDriver } from './types';

/** One tab per pane: nothing is ever split. */
const tabOf = (pane: string) => pane.replace(':p', ':t');

interface StubAgent { name: string; status: string; cwd: string; pane: string; session?: string | null; space?: { id: string; label: string } | null }

const DEFAULT_AGENTS = [
  { name: 'lead', status: 'idle' },
  { name: 'billing', status: 'working' },
  { name: 'ops', status: 'blocked' },
];

export class StubDriver implements TerminalDriver {
  readonly kind = 'stub';
  private agents: StubAgent[];
  private next = 1;
  constructor(private dataDir: string, private cwd = homedir()) {
    this.agents = DEFAULT_AGENTS.map((a) => ({ ...a, cwd, pane: `stub:p${this.next++}` }));
  }

  /** The control file wins over the defaults; spawned sessions stay until closed. */
  private refresh(): void {
    const file = join(this.dataDir, 'stub-terminal.json');
    if (!existsSync(file)) return;
    try {
      const want: { name: string; status?: string; cwd?: string; session?: string; space?: { id: string; label: string } }[] = JSON.parse(readFileSync(file, 'utf8')).agents ?? [];
      const next: StubAgent[] = [];
      for (const w of want) {
        if (typeof w?.name !== 'string' || !w.name) continue;
        const had = this.agents.find((a) => a.name === w.name);
        next.push({ name: w.name, status: w.status ?? had?.status ?? 'idle', cwd: w.cwd ?? had?.cwd ?? this.cwd, pane: had?.pane ?? `stub:p${this.next++}`, session: w.session ?? had?.session ?? null, space: w.space && typeof w.space.id === 'string' ? { id: w.space.id, label: String(w.space.label ?? '') } : null });
      }
      this.agents = next;
    } catch { /* half-written file: keep the last good state */ }
  }

  private record(op: string, pane: string, text?: string): void {
    const name = this.agents.find((a) => a.pane === pane)?.name ?? null;
    try { appendFileSync(join(this.dataDir, 'stub-terminal.log'), JSON.stringify({ at: new Date().toISOString(), op, pane, name, ...(text === undefined ? {} : { text }) }) + '\n'); } catch { /* best effort */ }
  }

  private find(pane: string): StubAgent {
    const a = this.agents.find((x) => x.pane === pane);
    if (!a) throw new Error('no such pane ' + pane);
    return a;
  }

  async check(): Promise<RuntimeCheck> { return { installed: true, answering: true, agents: this.agents.length, detail: 'stub (test only)' }; }

  async list(): Promise<TerminalAgent[]> {
    this.refresh();
    return this.agents.map((a) => ({ agent: 'claude', agent_status: a.status, agent_session: a.session ? { value: a.session } : null, cwd: a.cwd, focused: false, pane_id: a.pane, tab_id: tabOf(a.pane), name: a.name, workspace_id: 'stub',
      ...(a.space ? { space: { id: a.space.id, label: a.space.label, folder: a.cwd } } : {}) }));
  }
  /** The spaces of the control file, as the built-in terminal lists its workspaces. */
  async layoutList() {
    this.refresh();
    const ws = new Map<string, { workspace_id: string; label: string; folder: string }>();
    for (const a of this.agents) if (a.space && !ws.has(a.space.id)) ws.set(a.space.id, { workspace_id: a.space.id, label: a.space.label, folder: a.cwd });
    return { workspaces: [...ws.values()], tabs: [], panes: [] };
  }
  async read(): Promise<string> { return ''; }
  async panes(): Promise<PaneInfo[]> { return this.agents.map((a) => ({ pane_id: a.pane, tab_id: tabOf(a.pane), workspace_id: 'stub', agent: 'claude', label: a.name })); }
  async tabs(): Promise<TabInfo[]> { return this.agents.map((a, i) => ({ tab_id: tabOf(a.pane), number: i + 1, workspace_id: 'stub', label: a.name, pane_count: 1 })); }
  async layout(): Promise<PaneRect[]> { return []; }

  /** Every spawn asked of it, as asked (tests read what the engine passed). */
  readonly spawned: SpawnAgentOptions[] = [];
  async spawnAgent(opts: SpawnAgentOptions): Promise<string> {
    this.spawned.push({ ...opts });
    const a: StubAgent = { name: opts.name, status: 'idle', cwd: opts.cwd, pane: `stub:p${this.next++}` };
    this.agents.push(a);
    this.record('spawn', a.pane, opts.resume ? 'resume ' + opts.resume : undefined);
    return a.pane;
  }
  async prompt(pane: string, text: string): Promise<void> {
    const a = this.find(pane);
    if (a.status === 'blocked') throw new PaneBlockedError();
    const clean = promptText(text);
    if (!clean.trim()) throw new Error('Empty prompt');
    this.record('prompt', pane, clean);
  }
  async interrupt(pane: string): Promise<void> {
    if (this.find(pane).status === 'blocked') throw new PaneBlockedError();
    this.record('esc', pane);
  }
  async focus(pane: string): Promise<void> { this.find(pane); this.record('focus', pane); }
  async close(pane: string): Promise<void> {
    const a = this.find(pane);
    if (a.status === 'blocked') throw new PaneBlockedError();
    if (a.status === 'working') throw new Error('it is working');
    this.record('close', pane);
    this.agents = this.agents.filter((x) => x !== a);
  }
  async renamePane(): Promise<void> {}
  async renameAgent(pane: string, name: string): Promise<void> { const a = this.agents.find((x) => x.pane === pane); if (a) a.name = name; }
  async renameTab(): Promise<void> {}
  async movePane(): Promise<void> {}
  async movePaneToNewTab(pane: string): Promise<string> { return tabOf(pane); }
}
