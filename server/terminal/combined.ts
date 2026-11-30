// The default runtime: ShiftBoss's built-in terminal for every new session, and herdr, when it is on this computer,
// for the sessions already running in it. Sessions started in herdr before the switch stay listed, readable and
// controllable (prompt, Esc, close, focus, rename) until they end; nothing new starts there unless the built-in
// terminal cannot start on this computer, in which case new sessions fall back to herdr and the owner is told.
//
// Pane and tab ids tell the two apart: the built-in terminal's are p<n> / t<n>; herdr's carry a workspace
// ("w5:p1"). Both runtimes guard their own keys (refuseKeys), so routing changes nothing about the permission rule.
import { promptText, type ArrangeOp, type TerminalLayout, type ChooseRequest, type ChooseResult, type FormRequest, type FormResult, type LegacyState, type PaneInfo, type PaneRect, type RuntimeCheck, type SpawnAgentOptions, type SpawnShellOptions, type TabInfo, type TerminalAgent, type TerminalDriver, type WorkspaceInfo } from './types';

/** What the combined driver needs from the built-in terminal beyond TerminalDriver. */
export interface BuiltinLike extends TerminalDriver {
  /** Is a host running for this data folder? (Listing must not start one: a herdr-only computer gets no host.) */
  running(): boolean;
  /** Can this build run it at all (pseudo-terminal support)? */
  supported(): boolean;
}

/** A built-in terminal id: p<n> or t<n>. Everything else is herdr's. */
export const isBuiltinId = (id: string) => /^[pt]\d+$/.test(id);

/** After the built-in terminal failed to start, how long new sessions go to herdr before it is tried again. */
export const BUILTIN_RETRY_MS = 5 * 60_000;
/** After herdr failed to answer, how long before it is asked again (so a herdr that was quit costs nothing). */
export const LEGACY_RETRY_MS = 30_000;

export class CombinedDriver implements TerminalDriver {
  readonly kind = 'builtin';
  private builtinFailedAt = 0;
  private builtinError = '';
  private legacyDownAt = 0;
  /** Did herdr answer the last time it was asked? */
  private legacyOk = true;

  /** `legacy` is null when herdr is not installed. `now` is for tests. */
  constructor(private builtin: BuiltinLike, private legacy: TerminalDriver | null, private now: () => number = Date.now) {}

  private of(id: string): TerminalDriver {
    if (isBuiltinId(id)) return this.builtin;
    if (!this.legacy) throw new Error(`no session ${id}: herdr is not installed on this computer`);
    return this.legacy;
  }

  private legacyUp(): boolean { return !!this.legacy && this.now() - this.legacyDownAt >= LEGACY_RETRY_MS; }

  /** herdr's answer, or nothing when it is not running: its sessions just are not listed this round. */
  private async fromLegacy<T>(f: (d: TerminalDriver) => Promise<T[]>): Promise<T[]> {
    if (!this.legacyUp()) return [];
    try { const r = await f(this.legacy!); this.legacyOk = true; return r; } catch { this.legacyDownAt = this.now(); this.legacyOk = false; return []; }
  }

  private async fromBuiltin<T>(f: (d: TerminalDriver) => Promise<T[]>): Promise<T[]> {
    if (!this.builtin.running()) return [];
    return f(this.builtin);
  }

  /** Should a new session go to herdr? Only when the built-in terminal cannot run here, or failed to start lately. */
  private fallback(): string | null {
    if (!this.builtin.supported()) return 'this build has no pseudo-terminal support';
    if (this.builtinFailedAt && this.now() - this.builtinFailedAt < BUILTIN_RETRY_MS) return this.builtinError || 'it did not start';
    return null;
  }

  /** A herdr pane, and the built-in terminal can run here: it can be moved (server/move.ts). */
  legacyPane(pane: string): boolean { return !!this.legacy && !isBuiltinId(pane) && this.builtin.supported(); }

  legacyState(): LegacyState | null {
    if (!this.legacy) return null;
    return { installed: true, answering: this.legacyOk };
  }

  notice(): string | null {
    const own = this.builtin.notice?.() ?? null;
    const why = this.fallback();
    const fb = why ? `The built-in terminal could not start (${why}); ${this.legacy ? 'new sessions start in herdr instead' : 'no session can start until it does'}. See docs/TERMINAL-CORE.md.` : null;
    return [fb, own].filter(Boolean).join(' ') || null;
  }

  async check(): Promise<RuntimeCheck> {
    const why = this.fallback();
    if (why && !this.legacy) return { installed: this.builtin.supported(), answering: false, agents: 0, detail: why };
    const agents = (await this.list('').catch(() => [])).length;
    return { installed: true, answering: true, agents, detail: why ? `built-in terminal unavailable (${why}); using herdr` : 'ok' };
  }

  async list(workspace: string): Promise<TerminalAgent[]> {
    const [a, b] = await Promise.all([this.fromBuiltin((d) => d.list(workspace)), this.fromLegacy((d) => d.list(workspace))]);
    return [...a, ...b];
  }
  /** The built-in terminal's sessions only: asks the host, never herdr. */
  async listOwn(workspace: string): Promise<TerminalAgent[]> { return this.fromBuiltin((d) => d.list(workspace)); }
  async panes(workspace = ''): Promise<PaneInfo[]> {
    const [a, b] = await Promise.all([this.fromBuiltin((d) => d.panes(workspace)), this.fromLegacy((d) => d.panes(workspace))]);
    return [...a, ...b];
  }
  async tabs(workspace = ''): Promise<TabInfo[]> {
    const [a, b] = await Promise.all([this.fromBuiltin((d) => d.tabs(workspace)), this.fromLegacy((d) => d.tabs(workspace))]);
    return [...a, ...b];
  }

  /** herdr's workspaces with their names (the built-in terminal is one workspace to the engine). */
  async workspaces(): Promise<WorkspaceInfo[]> { return this.fromLegacy(async (d) => (await d.workspaces?.()) ?? []); }

  async read(pane: string, lines?: number): Promise<string> { return this.of(pane).read(pane, lines); }
  async layout(pane: string): Promise<PaneRect[]> { return this.of(pane).layout(pane); }
  async prompt(pane: string, text: string): Promise<void> {
    const clean = promptText(text); // each driver cleans again; this keeps the rule visible at the door
    if (!clean.trim()) throw new Error('Empty prompt');
    return this.of(pane).prompt(pane, clean);
  }
  async interrupt(pane: string): Promise<void> { return this.of(pane).interrupt(pane); }
  /** Both terminals read a screen and take a person's answer to its prompt (herdr through its CLI, the same checks). */
  async screen(pane: string): Promise<string> {
    const d = this.of(pane);
    if (!d.screen) throw new Error('that terminal cannot read a screen');
    return d.screen(pane);
  }
  canChoose(pane: string): boolean {
    if (isBuiltinId(pane)) return !!this.builtin.canChoose?.(pane);
    return !!this.legacy?.canChoose?.(pane);
  }
  async choose(pane: string, req: ChooseRequest): Promise<ChooseResult> {
    const d = this.of(pane);
    if (!d.choose || !this.canChoose(pane)) throw new Error('that terminal cannot answer a prompt from here');
    return d.choose(pane, req);
  }
  canAnswerForm(pane: string): boolean { return isBuiltinId(pane) && !!this.builtin.canAnswerForm?.(pane); }
  async answerForm(pane: string, req: FormRequest): Promise<FormResult> {
    if (!isBuiltinId(pane) || !this.builtin.answerForm) throw new Error('that pane runs in the other terminal, where a question form is answered on this computer only');
    return this.builtin.answerForm(pane, req);
  }
  async focus(pane: string): Promise<void> { return this.of(pane).focus(pane); }
  async close(pane: string): Promise<void> { return this.of(pane).close(pane); }
  async renamePane(pane: string, label: string): Promise<void> { return this.of(pane).renamePane(pane, label); }
  async renameAgent(pane: string, name: string): Promise<void> { return this.of(pane).renameAgent(pane, name); }
  async renameTab(tab: string, label: string): Promise<void> { return this.of(tab).renameTab(tab, label); }
  async movePane(pane: string, tab: string, target: string, split: 'right' | 'down'): Promise<void> {
    if (isBuiltinId(pane) !== isBuiltinId(tab)) throw new Error('a session cannot move between herdr and the built-in terminal; it stays where it is');
    return this.of(pane).movePane(pane, tab, target, split);
  }
  async movePaneToNewTab(pane: string, label: string): Promise<string> { return this.of(pane).movePaneToNewTab(pane, label); }

  /** Only ShiftBoss's own terminal tells of changes; herdr's sessions are still asked for at every tick. */
  onChange(fn: () => void): () => void { return this.builtin.onChange?.(fn) ?? (() => {}); }

  /** Tabs from before a restart are ShiftBoss's own terminal's. */
  async restore(): Promise<number> { return this.builtin.supported() ? (await this.builtin.restore?.()) ?? 0 : 0; }
  /** Updating the terminal: the built-in one's host only (herdr is not ShiftBoss's to update). */
  handOverHost(o: Parameters<NonNullable<TerminalDriver['handOverHost']>>[0]) {
    if (!this.builtin.handOverHost) return Promise.resolve({ state: 'none' as const, revision: null, target: 0, blockers: [], note: 'The terminal is not running.' });
    return this.builtin.handOverHost(o);
  }

  /** A plain terminal is always ShiftBoss's own. */
  async layoutList(): Promise<TerminalLayout> {
    if (!this.builtin.running() || !this.builtin.layoutList) return { workspaces: [], tabs: [], panes: [] };
    return this.builtin.layoutList();
  }
  async arrange(op: ArrangeOp, args: Record<string, unknown>): Promise<any> {
    if (!this.builtin.arrange) throw new Error("ShiftBoss's terminal cannot run in this build (no pseudo-terminal support)");
    return this.builtin.arrange(op, args);
  }
  async spawnShell(opts: SpawnShellOptions): Promise<{ pane_id: string; tab_id: string; workspace_id: string }> {
    if (!this.builtin.supported() || !this.builtin.spawnShell) throw new Error("ShiftBoss's terminal cannot run in this build (no pseudo-terminal support)");
    return this.builtin.spawnShell(opts);
  }

  /** New sessions start in the built-in terminal; in herdr only when the built-in one cannot start here. */
  async spawnAgent(opts: SpawnAgentOptions): Promise<string> {
    const why = opts.builtinOnly ? null : this.fallback();
    if (opts.builtinOnly && !this.builtin.supported()) throw new Error('the built-in terminal cannot run in this build (no pseudo-terminal support)');
    if (!why) {
      // `beside` a herdr pane has no meaning in the built-in terminal: it gets a tab of its own there.
      const o = opts.beside && !isBuiltinId(opts.beside) ? { ...opts, beside: undefined } : opts;
      try {
        const p = await this.builtin.spawnAgent(o);
        this.builtinFailedAt = 0; this.builtinError = '';
        return p;
      } catch (e) {
        const msg = (e as Error).message;
        // Claude started but waits on a question, or Claude itself is missing or exited: not the terminal's fault.
        if (opts.builtinOnly || !/did not start|pseudo-terminal|refusing to use|refusing to connect/.test(msg) || !this.legacy) throw e;
        this.builtinFailedAt = this.now(); this.builtinError = msg.slice(0, 200);
        console.warn(`shiftboss: the built-in terminal could not start (${this.builtinError}); starting ${opts.name} in herdr instead`);
      }
    }
    if (!this.legacy) throw new Error(`the built-in terminal could not start (${why}) and herdr is not installed`);
    return this.legacy.spawnAgent(opts);
  }
}
