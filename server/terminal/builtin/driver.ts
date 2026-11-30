// BuiltinDriver: the TerminalDriver over ShiftBoss's own terminal host (host.ts). Opt-in with
// SHIFTBOSS_TERMINAL=builtin or "terminal": "builtin" in shiftboss.config.json; see docs/TERMINAL-CORE.md.
// The server only talks to the host through its socket; the host owns the ptys, so sessions outlive the server.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isCompiled } from '../../../shared/port';
import { HANDOVER_MAX, tabWithRoom, type PaneInfo, type PaneRect, type TabInfo } from '../../panes';
import { ARRANGE_OPS, PaneBlockedError, promptText, TerminalError, type ArrangeOp, type TerminalLayout, type ChooseRequest, type ChooseResult, type FormRequest, type FormResult, type RuntimeCheck, type SpawnAgentOptions, type SpawnShellOptions, type TerminalAgent, type TerminalDriver } from '../types';
import pkg from '../../../package.json';
import { ARRANGE_REVISION, CHOOSE_REVISION, FORM_REVISION, REPAINT_REVISION, SCRIPT_REVISION, ensureDir, HOST_REVISION, hostFlagArgs, HostConnection, type HostFlags, HostError, hostNotice, hostPaths, pidAlive, readHostInfo } from './protocol';
import { isSessionId, layoutPanes, parseLayout, readLayout, writeLayout } from './layout';
import { doneLine, handoverBlockers, hostIsOlder, layoutMissing, waitingLine, type HandoverResult, type Survey, type SurveyPane } from './handover';
import { paneProcesses } from './procinfo';
import { thisUserShell } from './shell';
import { underFolder } from './workspaces';
import { screenSignals } from './status';
export { userShell } from './shell';
import { openAttachWindow } from './window';
import { jobKillsOnClose, windowsApi, windowsStartOrder } from './winsys';
import { startHostLaunchd, useLaunchd } from './macspawn';

/** The one workspace the built-in terminal has. */
export const BUILTIN_WORKSPACE = 'local';
const READY_TIMEOUT_MS = 60_000;
/**
 * A host of revision 11 says when its list changes (`watch`): the driver keeps the last list and asks again only after
 * a change, or when it is this old (in case a change was missed).
 */
export const WATCHED_STATE_MS = 10_000;
/** Host operations that change nothing in the list: anything else makes the kept list stale at once. */
const READS = new Set(['hello', 'list', 'read', 'watch']);

export interface BuiltinOptions {
  /** Folder for the host's socket, token, hook logs and log file (<data dir>/terminal). */
  dir: string;
  /** The Claude Code command (tests pass a dummy). */
  claudeBin?: string;
  /** Open a terminal window running `shiftboss attach` on focus (off in tests and with SHIFTBOSS_TERMINAL_WINDOW=0). */
  openWindows?: boolean;
  /** How to start the host; defaults to this binary (or bun with host.ts in a source checkout). */
  hostCommand?: string[];
  /** Bring tabs and sessions back when a host starts ("terminalRestore" in the config; default on). */
  restore?: boolean;
  /** Stage 6: type the resumes into the tabs that come back ("terminalResume"), and how far apart ("terminalResumeGapMs"). */
  resume?: boolean;
  resumeGapMs?: number;
}

/**
 * How to run the host: `shiftboss __terminal-host <dir>`, or bun with host.ts in a source checkout. `restore` false
 * adds `--no-restore`: a flag, not a variable, because Windows starts the host with none of the caller's environment.
 */
export function hostCommand(dir: string, restore: boolean | HostFlags = true): string[] {
  const cmd = isCompiled() ? [process.execPath, '__terminal-host', dir] : [process.execPath, join(import.meta.dir, 'host.ts'), dir];
  return [...cmd, ...hostFlagArgs(typeof restore === 'boolean' ? { restore } : restore)];
}

/** How a person attaches to a pane from a new terminal window. */
export function attachCommand(pane: string): string[] {
  if (isCompiled()) return [process.execPath, 'attach', pane];
  return [process.execPath, join(import.meta.dir, '..', '..', '..', 'cli', 'shiftboss.ts'), 'attach', pane];
}

/** Claude Code sets its terminal title with a status glyph in front ("✳ Fix login"): keep the words. */
export function stripTitle(t: string): string {
  return t.replace(/^[^\p{L}\p{N}]+/u, '').trim();
}

/** The claude command line for a new pane. New sessions get their id up front, so it is known even without hooks. */
export function claudeArgv(bin: string, settingsFile: string, o: { model?: string; resume?: string; sessionId?: string; addDir?: string }): string[] {
  return [bin, ...(o.model ? ['--model', o.model] : []), ...(o.resume ? ['--resume', o.resume] : o.sessionId ? ['--session-id', o.sessionId] : []), ...(o.addDir ? ['--add-dir', o.addDir] : []), '--settings', settingsFile];
}

/** A tab or pane label as typed: one line, no control characters, at most 40 characters. */
export function cleanLabel(text: unknown): string {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

/**
 * Windows: start the host through WMI (Win32_Process.Create, hidden), which creates it outside the caller's job
 * object, so a Scheduled Task or app that ends its job does not end the host and its sessions with it. WMI starts a
 * process with the system's environment, not the caller's: the PowerShell that asks is started with the caller's
 * (it inherits it) and hands every one of its variables on (EnvironmentVariables), so PATH, the data folder and
 * the rest are what an ordinary start would have given. Nothing of the environment is on a command line.
 */
export function wmiStartArgs(cmd: string[], cwd: string): string[] {
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const line = cmd.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ');
  const script = `$envs = [string[]](Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value }); `
    + `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0; CreateFlags=[uint32]8; EnvironmentVariables=$envs}; `
    + `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${ps(line)}; CurrentDirectory=${ps(cwd)}; ProcessStartupInformation=$si}; exit $r.ReturnValue`;
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
}

/** What WMI's Win32_Process.Create answered (0 = created), from the exit code of the PowerShell that asked. */
export function wmiSays(code: number | null, stderr = ''): string {
  const known: Record<number, string> = { 0: 'created', 2: 'access denied', 3: 'not enough privilege', 8: 'unknown failure', 9: 'path not found', 21: 'invalid parameter' };
  const err = stderr.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (code === null) return 'no answer in time' + (err ? `: ${err}` : '');
  return (known[code] ?? `code ${code}`) + (err && code !== 0 ? `: ${err}` : '');
}

/**
 * Windows: start the terminal host so that it outlives whatever started it. Done the way the terminal app people
 * come from does it (read from its source, src/platform/windows.rs: launch_server_daemon_command):
 *  0. Ask Windows whether the job object this process runs in ends its processes when it closes (winsys.ts:
 *     IsProcessInJob, QueryInformationJobObject, through bun:ffi). A terminal, an IDE or an app can start what it
 *     runs in such a job; a host started as an ordinary child would die with it, and every session with the host.
 *  1. When it does: through WMI only (Win32_Process.Create, CreateFlags DETACHED_PROCESS, the caller's environment),
 *     which creates the host outside that job.
 *  2. Otherwise (or when Windows could not be asked): an ordinary process of the caller, detached (DETACHED_PROCESS:
 *     no console of its own or of the caller's, so closing the window it was started from does not end it), hidden;
 *     and only if that brings no host up, WMI as above.
 * `up` says whether a host answers for the folder yet; `killsOnClose` replaces the question to Windows (tests).
 * Returns how it was started and a note for people; `how` is null when no way brought one up.
 */
export async function startHostWindows(cmd: string[], dir: string, o: { up: () => boolean; waitMs?: number; wmiWaitMs?: number; run?: typeof spawn; sleep?: (ms: number) => Promise<void>; killsOnClose?: boolean | null }): Promise<{ how: 'detached' | 'wmi' | null; note: string }> {
  const run = o.run ?? spawn, sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const appears = async (ms: number) => { for (let t = 0; t < ms; t += 200) { if (o.up()) return true; await sleep(200); } return o.up(); };
  const kills = o.killsOnClose !== undefined ? o.killsOnClose : (() => { const w = windowsApi(); return w ? jobKillsOnClose(w) : null; })();
  const order = windowsStartOrder(kills);
  let first = '';
  if (order[0] === 'detached') {
    // 1. An ordinary detached process.
    const [exe, ...args] = cmd;
    let spawnErr = '';
    try {
      const child = run(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: dir });
      child.on('error', (e: Error) => { spawnErr = e.message; });
      child.unref();
    } catch (e) { spawnErr = (e as Error).message; }
    if (await appears(o.waitMs ?? 15_000)) return { how: 'detached', note: 'started as a background process' };
    first = `as a background process it did not come up${spawnErr ? ` (${spawnErr})` : ''}`;
  } else first = 'the window it was started from ends what it starts when it closes';
  // 2. WMI. The PowerShell exits with Create's return value.
  const [ps, ...psArgs] = wmiStartArgs(cmd, dir);
  const wmi = await new Promise<{ code: number | null; err: string }>((done) => {
    let err = '', over = false;
    const end = (code: number | null) => { if (!over) { over = true; done({ code, err }); } };
    try {
      const child = run(ps, psArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      child.stderr?.on('data', (d: Buffer) => { if (err.length < 2000) err += d.toString(); });
      child.on('error', (e: Error) => { err += e.message; end(null); });
      child.on('exit', (code: number | null) => end(code));
      setTimeout(() => { try { child.kill(); } catch { /* gone */ } end(null); }, 15_000);
    } catch (e) { err = (e as Error).message; end(null); }
  });
  if (wmi.code === 0 && await appears(o.wmiWaitMs ?? 12_000)) return { how: 'wmi', note: `${first}; started through WMI instead` };
  if (o.up()) return { how: 'wmi', note: `${first}; started through WMI instead` };
  return { how: null, note: `${first}, and through WMI neither (WMI: ${wmiSays(wmi.code, wmi.err)})` };
}

/** What the host says about a pane. `workspace_id`, `cwd_now`, `kind` and `model` are missing from a host older than revision 5. */
export interface HostPane {
  pane_id: string; tab_id: string; workspace_id?: string; name: string; label: string; cwd: string; cwd_now?: string;
  /** 'claude' while Claude Code runs in it, else 'shell'. */
  agent: string;
  /** How it was started: a plain terminal, or Claude Code started by ShiftBoss. */
  kind?: 'shell' | 'claude';
  model?: string | null; status: string; session: string | null; title: string; focused: boolean; cols: number; rows: number; attached: number;
}
export interface HostTab { tab_id: string; workspace_id?: string; number: number; label: string; pane_count: number; focused: boolean }
/** A workspace as the host lists it: `label` is ready to show, `folder` is the folder it is named after. */
export interface HostWorkspace { workspace_id: string; number: number; label: string; custom: boolean; folder: string; focused: boolean }
interface HostState { panes: HostPane[]; tabs: HostTab[]; workspaces?: HostWorkspace[] }

/**
 * The tabs a new session may share (Sessions per tab): only those of the workspace its folder belongs to, so a
 * session never lands under another folder's workspace. A host without workspaces has one group: every tab.
 */
export function tabsOfFolder(s: HostState, cwd: string): HostTab[] {
  if (!s.workspaces) return s.tabs;
  const same = (a: string) => !!a && a.replace(/[\\/]+$/, '') === cwd.replace(/[\\/]+$/, '');
  const ws = s.workspaces.find((w) => same(w.folder))?.workspace_id;
  return ws ? s.tabs.filter((t) => t.workspace_id === ws) : [];
}

/**
 * The workspace a new session goes in, never a new one (the owner, 30 Nov: "a new session should go inside an
 * existing workspace"). In order: (1) the one asked for, by id or by the name it shows; (2) the one whose folder is
 * `cwd`, else holds it most closely (a sub-folder, or a checkout beside the main one under the project's folder);
 * (3) the workspace of the session that started it; (4) the focused one, else the first. Undefined only when the host
 * has no workspace yet (or is too old to have any): then the host makes the first. A new workspace is made only when
 * asked for (newWorkspace / workspace_label).
 */
export function pickWorkspace(s: HostState, o: { workspace?: string; cwd: string; from?: string }): string | undefined {
  const wss = s.workspaces ?? [];
  if (!wss.length) return undefined;
  if (o.workspace) {
    const w = wss.find((x) => x.workspace_id === o.workspace) ?? wss.find((x) => x.label === o.workspace);
    if (w) return w.workspace_id;
  }
  const strip = (f: string) => f.replace(/[\\/]+$/, '');
  const exact = wss.find((w) => !!w.folder && strip(w.folder) === strip(o.cwd));
  if (exact) return exact.workspace_id;
  let best: HostWorkspace | undefined;
  for (const w of wss) if (w.folder && underFolder(o.cwd, w.folder) && (!best || w.folder.length > best.folder.length)) best = w;
  if (best) return best.workspace_id;
  if (o.from) {
    const p = s.panes.find((x) => x.pane_id === o.from) ?? s.panes.find((x) => x.name === o.from);
    const ws = p ? s.tabs.find((t) => t.tab_id === p.tab_id)?.workspace_id : undefined;
    if (ws && wss.some((w) => w.workspace_id === ws)) return ws;
  }
  return (wss.find((w) => w.focused) ?? wss[0]).workspace_id;
}

/**
 * The folder a new session starts in (the owner, 30 Nov: "new sessions start in our root folder only"): the root of
 * the workspace it goes in, whatever sub-folder or checkout was asked for, so Claude Code never asks "trust this
 * folder?" for each repo and the brief says where to work. A resumed session keeps its folder (Claude Code finds a
 * conversation only from the folder it ran in); so does a workspace with no folder of its own.
 */
export function rootStart(s: HostState, ws: string | undefined, cwd: string, resume?: string): string {
  if (resume || !ws) return cwd;
  const folder = s.workspaces?.find((w) => w.workspace_id === ws)?.folder;
  return folder || cwd;
}

/**
 * Where a session with a tab name (and maybe a workspace name) goes: the tab that shows that name, in the workspace
 * that shows that name when one was given; else what to tell the host so it makes them. Sessions moved from the
 * other terminal that shared a workspace and a tab there share them here. Returns the arguments for `spawn`.
 */
export function placeByLabels(s: HostState, o: { tabLabel?: string; workspaceLabel?: string }): { tab?: string; workspace?: string; workspace_label?: string; tab_label?: string } {
  const one = (t: unknown) => (typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '');
  const wsLabel = one(o.workspaceLabel), tabLabel = one(o.tabLabel);
  const ws = wsLabel ? s.workspaces?.find((w) => w.label === wsLabel)?.workspace_id : undefined;
  if (tabLabel) {
    // With a workspace named: only a tab of that workspace (none while the workspace is not there yet).
    const tab = wsLabel ? (ws ? s.tabs.find((t) => t.workspace_id === ws && t.label === tabLabel) : undefined) : s.tabs.find((t) => t.label === tabLabel);
    if (tab) return { tab: tab.tab_id };
  }
  return { ...(ws ? { workspace: ws } : wsLabel ? { workspace_label: wsLabel } : {}), ...(o.tabLabel !== undefined ? { tab_label: tabLabel } : {}) };
}

/**
 * A pane as the engine's tab rules see it (panes.ts: ShiftBoss never splits, fills or renames a tab with someone's
 * shell in it). A plain terminal stays "someone's shell" while Claude Code runs in it: the tab is the person's.
 */
export const paneAgentForTabs = (p: Pick<HostPane, 'agent' | 'kind'>): string => (p.kind === 'shell' ? 'shell' : p.agent);

export class BuiltinDriver implements TerminalDriver {
  readonly kind = 'builtin';
  private conn: HostConnection | null = null;
  private connecting: Promise<HostConnection> | null = null;
  private paths;
  private told: string | null = null;
  /** Set when the running host is another build: see hostNotice. */
  hostNotice: string | null = null;
  /** Revision 11: the connection that tells of changes, the last list on it, and whether a change came since. */
  private watching: HostConnection | null = null;
  private kept: { at: number; state: HostState } | null = null;
  private stale = true;
  private changeListeners = new Set<() => void>();
  /** A hand-over runs (handOverHost): the old host is stopping or the new one starting; the list is not empty, it is unknown. */
  private handing = false;

  constructor(private o: BuiltinOptions) {
    this.paths = hostPaths(o.dir);
  }

  // ---------- the host ----------

  private async connectOnce(): Promise<HostConnection> {
    const info = readHostInfo(this.o.dir);
    if (!info || !pidAlive(info.pid)) throw new HostError('no terminal host', 'down');
    return HostConnection.open(info.socket, info.token);
  }

  /** Start the host detached (its own process group, output to host.log), unless another process is starting one. */
  private async startHost(): Promise<void> {
    try { ensureDir(this.o.dir); } catch (e) { throw new TerminalError((e as Error).message); }
    try {
      // Windows may try two ways in a row (startHostWindows), which takes longer than the one spawn elsewhere.
      const stale = process.platform === 'win32' ? 60_000 : 15_000;
      if (existsSync(this.paths.lock) && Date.now() - statSync(this.paths.lock).mtimeMs > stale) rmSync(this.paths.lock, { force: true });
      const fd = openSync(this.paths.lock, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd);
    } catch { return; } // someone else is starting it
    const full = this.o.hostCommand ?? hostCommand(this.o.dir, { restore: this.o.restore !== false, resume: this.o.resume, resumeGapMs: this.o.resumeGapMs });
    if (process.platform === 'win32' && !this.o.hostCommand) {
      // As an ordinary detached process; through WMI when that brings no host up (startHostWindows).
      const r = await startHostWindows(full, this.o.dir, { up: () => this.running() });
      if (r.how !== 'detached') console.warn('shiftboss: the terminal host: ' + r.note);
      return;
    }
    if (!this.o.hostCommand && useLaunchd(process.platform, process.env)) {
      // macOS: a one-shot launchd job, so quitting the terminal app this was started from does not end the host
      // (macspawn.ts). When launchd refuses, the host starts as a background process as before.
      try { startHostLaunchd(full, { cwd: this.o.dir, log: this.paths.log }); return; } catch (e) { console.warn(`shiftboss: the terminal host: ${(e as Error).message}; started as a background process instead`); }
    }
    const [cmd, ...args] = full;
    const out = openSync(this.paths.log, 'a');
    try {
      const child = spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: this.o.dir });
      child.on('error', () => { /* reported as "did not start" below */ });
      child.unref();
    } finally { closeSync(out); }
  }

  /** Connect; only `start` (a new session) starts a host. Anything else on a stopped host has nothing to act on, and
   *  starting an empty host for it would only undo `shiftboss terminal stop`. */
  private async open(start: boolean): Promise<HostConnection> {
    // An older protocol or an unsafe folder or socket is final: starting another host would not fix it.
    const final = (e: unknown) => { const c = (e as HostError).code; if (c === 'protocol' || c === 'unsafe') throw new TerminalError((e as Error).message); };
    try { return await this.connectOnce(); } catch (e) { final(e); }
    if (!start) throw new TerminalError('the built-in terminal is not running (it starts with the next new session)');
    try {
      await this.startHost();
      for (let i = 0; i < 80; i++) {
        await Bun.sleep(100);
        try { return await this.connectOnce(); } catch (e) { final(e); }
        // A host that was just told to stop is still ending its sessions, and a new one does not start beside it:
        // once it is gone, start again.
        // (Not on Windows: its start already tried both of its ways and waited for each.)
        if (i % 10 === 9 && process.platform !== 'win32' && !this.running()) { rmSync(this.paths.lock, { force: true }); await this.startHost(); }
      }
    } finally { rmSync(this.paths.lock, { force: true }); }
    throw new TerminalError(`the built-in terminal did not start; see ${this.paths.log}`);
  }

  private async host(start = false): Promise<HostConnection> {
    if (this.conn && !this.conn.closed) return this.conn;
    if (this.connecting) return this.connecting;
    this.connecting = this.open(start).then(async (c) => {
      this.conn = c;
      this.kept = null; this.stale = true;
      if ((Number(c.hello?.revision) || 0) >= REPAINT_REVISION) {
        c.onEvent = (m) => { if (m?.ev === 'changed' && c === this.conn) this.changed(); };
        try { await c.call('watch', {}, 3000); this.watching = c; } catch { this.watching = null; }
      } else this.watching = null;
      this.hostNotice = hostNotice(c.hello ?? {}, { version: pkg.version, revision: HOST_REVISION });
      if (this.hostNotice && this.hostNotice !== this.told) { console.warn('shiftboss: ' + this.hostNotice); this.told = this.hostNotice; }
      return c;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  /** The host said its list changed: the kept list is stale, and whoever listens hears of it. */
  private changed(): void {
    this.stale = true;
    for (const f of this.changeListeners) { try { f(); } catch { /* a listener's own problem */ } }
  }

  /** Revision 11: `fn` is called when the host's list changes (the engine looks then instead of at its next tick). */
  onChange(fn: () => void): () => void { this.changeListeners.add(fn); return () => this.changeListeners.delete(fn); }

  private async call(op: string, args: Record<string, unknown> = {}, timeoutMs?: number, start = false): Promise<any> {
    // Whatever may change the list makes the kept one stale now: the host's `changed` comes after its reply.
    if (!READS.has(op)) this.stale = true;
    let c = await this.host(start);
    try {
      try { return await c.call(op, args, timeoutMs); } catch (e) {
        // The host is stopping (shiftboss terminal stop, an update): what starts something starts the next host.
        if (!start || !['stopping', 'closed'].includes((e as HostError).code)) throw e;
        c.close(); if (this.conn === c) this.conn = null;
        c = await this.host(true);
        return await c.call(op, args, timeoutMs);
      }
    } catch (e) {
      const code = (e as HostError).code;
      if (code === 'blocked') throw new PaneBlockedError();
      if (code === 'closed' || code === 'stopping' || code === 'timeout' || code === 'no_pane' || code === 'auth') throw new TerminalError((e as Error).message);
      throw e;
    }
  }

  notice(): string | null { return this.hostNotice; }

  /** Is a host running for this folder? Never starts one. */
  running(): boolean {
    try { const i = readHostInfo(this.o.dir); return !!i && pidAlive(i.pid); } catch { return true; } // unsafe folder: let the call report it
  }

  /**
   * After a restart of the computer: when no host runs and layout.json holds panes, start a host, which brings the
   * tabs back and resumes their sessions. The server calls it once, at its own start. Returns how many panes the
   * layout holds (0: nothing to bring back, a host already runs, or restoring is turned off).
   */
  async restore(): Promise<number> {
    if (this.o.restore === false || !this.supported() || this.running()) return 0;
    let n = 0;
    try { n = layoutPanes(this.paths.layout); } catch { return 0; }
    if (!n) return 0;
    await this.host(true);
    return n;
  }

  /** Can this build run the built-in terminal (pseudo-terminals in this Bun)? */
  supported(): boolean { return typeof (Bun as any).Terminal === 'function'; }

  /** Disconnect (the host and its sessions keep running). */
  disconnect(): void { this.conn?.close(); this.conn = null; this.watching = null; this.kept = null; this.stale = true; }

  /** Every pane and tab; none while no host runs (listing never starts one), unless `start`. */
  private async state(start = false): Promise<HostState> {
    if (this.handing && !start) throw new TerminalError('the terminal is being updated (a few seconds)');
    if (!start && !this.running() && !(this.conn && !this.conn.closed)) return { panes: [], tabs: [] };
    // A host that tells of changes: the last list, unless something changed since or it is old.
    const k = this.kept;
    if (!start && k && !this.stale && this.conn && this.watching === this.conn && !this.conn.closed && Date.now() - k.at < WATCHED_STATE_MS) return structuredClone(k.state);
    this.stale = false;
    let s: HostState;
    try { s = await this.call('list', {}, undefined, start); } catch (e) { this.stale = true; throw e; }
    if (this.watching && this.watching === this.conn) this.kept = { at: Date.now(), state: structuredClone(s) };
    return s;
  }

  // ---------- updating the terminal itself (handover.ts) ----------

  /**
   * The running host as the hand-over rules need it: its revision, and when it is older than `mine`, every pane with
   * its state, what runs in a plain terminal's foreground (or its screen where that cannot be read) and when someone
   * last typed into it. Null when no host runs. Never starts one; reads only.
   */
  async hostSurvey(o: { mine?: number } = {}): Promise<Survey | null> {
    if (!this.running()) return null;
    const c = await this.host();
    const target = o.mine ?? HOST_REVISION;
    const revision = Number(c.hello?.revision) || 0, version = String(c.hello?.version ?? 'unknown');
    if (!hostIsOlder(revision, target)) return { revision, version, target, panes: [] };
    const s = await this.call('list', {}); // fresh: not the kept list
    const temp = new Set((s.tabs ?? []).filter((t: any) => t?.temp).map((t: any) => t.tab_id));
    const panes: SurveyPane[] = [];
    for (const p of s.panes ?? []) {
      const sp: SurveyPane = {
        id: String(p.pane_id), tab: String(p.tab_id), name: String(p.name ?? ''), label: String(p.label ?? ''), agent: String(p.agent), status: String(p.status),
        session: typeof p.session === 'string' ? p.session : null, attached: Number(p.attached) || 0,
        ...(typeof p.typed_at === 'number' ? { typedAt: p.typed_at } : {}), ...(temp.has(p.tab_id) ? { temp: true } : {}),
      };
      if (sp.agent !== 'claude') {
        const pp = paneProcesses(Number(p.pid));
        sp.fg = pp.foreground_group === null ? null : { shell: pp.shell_pid, procs: pp.foreground.map((x) => ({ pid: x.pid, argv: x.argv })) };
        if (!sp.fg) { try { sp.screen = (await this.call('read', { pane: sp.id, source: 'screen' })).text; } catch { /* unknown: it waits */ } }
      }
      panes.push(sp);
    }
    return { revision, version, target, panes };
  }

  /**
   * Replace an older host with this build's, when that cuts nothing off (handoverBlockers): stop it the way
   * `shiftboss terminal stop --force` does (its tabs kept), then start the new one, which brings the tabs back and
   * resumes the Claude Code sessions. Never loses a tab: layout.json must hold every pane before the stop, and a
   * layout that holds fewer afterwards is put back as it was. `apply` false only says what would happen.
   */
  async handOverHost(o: { busy?: () => string | null; mine?: number; now?: number; apply?: boolean } = {}): Promise<HandoverResult> {
    const target = o.mine ?? HOST_REVISION;
    const out = (state: HandoverResult['state'], note: string, rest: Partial<HandoverResult> = {}): HandoverResult => ({ state, revision: null, target, blockers: [], note, ...rest });
    if (this.handing) return out('waiting', 'The terminal is being updated now.');
    let s: Survey | null;
    try { s = await this.hostSurvey({ mine: target }); } catch (e) { return out('failed', 'Could not look at the terminal: ' + (e as Error).message.slice(0, 200)); }
    if (!s) return out('none', 'The terminal is not running; it starts as this version.');
    const revision = s.revision;
    if (!hostIsOlder(revision, target)) return out('current', `The terminal runs this version (revision ${revision}).`, { revision });
    const blockers = handoverBlockers(s, { now: o.now ?? Date.now(), busy: o.busy?.() ?? null, restore: this.o.restore !== false, resume: this.o.resume !== false });
    let text0 = '';
    if (!blockers.length) {
      try { text0 = existsSync(this.paths.layout) ? readFileSync(this.paths.layout, 'utf8') : ''; } catch { text0 = ''; }
      const missing = layoutMissing(text0 ? parseLayout(text0) : null, s.panes);
      // The host writes its layout a moment after a change: a pane that is not in it yet is in it at the next look.
      if (missing.length) blockers.push({ why: `the saved tabs do not hold ${missing.slice(0, 3).join(', ')} yet` });
    }
    if (blockers.length) return out('waiting', waitingLine(target, blockers), { revision, blockers });
    if (o.apply === false) return out('waiting', `The terminal can update to revision ${target} now: nothing would be cut off.`, { revision });
    const resumed = s.panes.filter((p) => p.agent === 'claude' && isSessionId(p.session)).length;
    this.handing = true;
    try {
      const info = readHostInfo(this.o.dir);
      const c = await this.host();
      await c.call('stop', { force: true }, 15_000);
      this.disconnect();
      for (let i = 0; i < 200 && info && pidAlive(info.pid); i++) await Bun.sleep(100);
      if (info && pidAlive(info.pid)) return out('failed', 'The older terminal did not stop within 20 seconds; it is tried again later.', { revision });
      // Never lose a tab: whatever the old host wrote last, the layout must still hold every pane it had.
      let after = null;
      try { after = readLayout(this.paths.layout); } catch { /* unreadable: put back */ }
      if (text0 && layoutMissing(after, s.panes).length) writeLayout(this.paths.layout, text0);
      this.handing = false;
      await this.restore();
      const now = this.running() ? await this.call('list', {}) : { panes: [] };
      const panes = (now.panes ?? []).length;
      return out('updated', doneLine(target, { panes, resumed }), { revision: Number(this.conn?.hello?.revision) || target, panes, resumed });
    } catch (e) {
      return out('failed', 'The terminal could not be updated: ' + (e as Error).message.slice(0, 200), { revision });
    } finally { this.handing = false; }
  }

  // ---------- read ----------

  async check(): Promise<RuntimeCheck> {
    if (typeof (Bun as any).Terminal !== 'function') return { installed: false, answering: false, agents: 0, detail: 'this build has no pseudo-terminal support' };
    try {
      if (!this.running()) return { installed: true, answering: true, agents: 0, detail: 'starts with the first session' };
      const s = await this.state();
      return { installed: true, answering: true, agents: s.panes.filter((p) => p.agent === 'claude').length, detail: this.hostNotice ?? 'ok' };
    } catch (e) { return { installed: true, answering: false, agents: 0, detail: (e as Error).message.slice(0, 200) }; }
  }

  async list(_workspace: string): Promise<TerminalAgent[]> {
    const s = await this.state();
    const wsOf = (p: HostPane) => {
      const id = p.workspace_id ?? s.tabs.find((t) => t.tab_id === p.tab_id)?.workspace_id;
      const w = id ? s.workspaces?.find((x) => x.workspace_id === id) : undefined;
      return w ? { space: { id: w.workspace_id, label: w.label, folder: w.folder } } : {};
    };
    return s.panes.filter((p) => p.agent === 'claude').map((p) => ({
      ...wsOf(p),
      // A session started by hand in a plain terminal runs where the person went, not where the tab was opened.
      agent: 'claude', agent_status: p.status, agent_session: p.session ? { value: p.session } : null, cwd: p.cwd_now || p.cwd, focused: p.focused,
      pane_id: p.pane_id, tab_id: p.tab_id, name: p.name || undefined, terminal_title_stripped: stripTitle(p.title) || p.label || undefined,
      workspace_id: BUILTIN_WORKSPACE,
    }));
  }

  async read(pane: string, lines = 40): Promise<string> {
    return (await this.call('read', { pane, lines })).text;
  }

  /** The visible screen only (no scrollback). */
  async screen(pane: string): Promise<string> {
    return (await this.call('read', { pane, source: 'screen' })).text;
  }

  async panes(_workspace = ''): Promise<PaneInfo[]> {
    return (await this.state()).panes.map((p) => ({ pane_id: p.pane_id, tab_id: p.tab_id, agent: paneAgentForTabs(p), label: p.label, workspace_id: BUILTIN_WORKSPACE }));
  }

  async tabs(_workspace = ''): Promise<TabInfo[]> {
    // The engine sees one workspace (BUILTIN_WORKSPACE), so tab numbers count across the host's workspaces here.
    return (await this.state()).tabs.map((t, i) => ({ ...t, number: i + 1, workspace_id: BUILTIN_WORKSPACE }));
  }

  async layout(pane: string): Promise<PaneRect[]> {
    const ps = (await this.state()).panes;
    const tab = ps.find((p) => p.pane_id === pane)?.tab_id;
    return ps.filter((p) => p.tab_id === tab).map((p) => ({ pane_id: p.pane_id, rect: { width: p.cols, height: p.rows } }));
  }

  // ---------- act ----------

  /**
   * Where a new session goes: beside the pane it names when there is room (a replacement beside its predecessor),
   * the tab and workspace it names (a session moved from the other terminal), a tab with room in its folder's
   * workspace (Sessions per tab), else a tab of its own there.
   */
  private async placeTab(opts: SpawnAgentOptions): Promise<{ tab?: string; workspace?: string; workspace_label?: string; tab_label?: string }> {
    const s = await this.state(true); // a new session: the one call that starts a host
    const claudeOnly = (tab: string) => s.panes.filter((p) => p.tab_id === tab).every((p) => paneAgentForTabs(p) === 'claude');
    // Sessions moved in by name keep their folder; every other new session starts at its workspace's root.
    const byLabels = opts.tabLabel !== undefined || !!opts.workspaceLabel;
    const ws = byLabels ? undefined : pickWorkspace(s, { workspace: opts.space, cwd: opts.cwd, from: opts.from });
    if (!byLabels) opts.startedIn = rootStart(s, ws, opts.cwd, opts.resume);
    if (opts.beside) {
      const home = s.panes.find((p) => p.pane_id === opts.beside);
      if (home && s.panes.filter((p) => p.tab_id === home.tab_id).length < HANDOVER_MAX && claudeOnly(home.tab_id)) return { tab: home.tab_id };
    }
    if (byLabels) return placeByLabels(s, opts);
    const tab = this.sharedTab(s, { ...opts, cwd: opts.startedIn ?? opts.cwd });
    if (tab) return { tab };
    return ws ? { workspace: ws } : {};
  }

  private sharedTab(s: HostState, opts: SpawnAgentOptions): string | undefined {
    if ((opts.perTab ?? 1) > 1) {
      const room = tabWithRoom(tabsOfFolder(s, opts.cwd).map((t, i) => ({ ...t, number: i + 1 })), s.panes.map((p) => ({ pane_id: p.pane_id, tab_id: p.tab_id, agent: paneAgentForTabs(p) })), opts.perTab!, opts.avoidTabs);
      if (room) return room.tab;
    }
    return undefined;
  }

  /**
   * Claude Code in a new pane, named, in `cwd`. Waits until it takes input. A question at startup ("trust this
   * folder?") is left for the owner and reported as agent_not_ready, like the other runtime does.
   */
  async spawnAgent(opts: SpawnAgentOptions): Promise<string> {
    const where = await this.placeTab(opts);
    const sessionId = opts.resume ? undefined : randomUUID();
    const argv = claudeArgv(this.o.claudeBin ?? (process.env.SHIFTBOSS_CLAUDE_BIN || 'claude'), this.paths.settings, { model: opts.model, resume: opts.resume, sessionId, addDir: opts.addDir });
    const p: HostPane = await this.call('spawn', { argv, cwd: opts.startedIn ?? opts.cwd, name: opts.name, label: opts.name, agent: 'claude', ...where, session: sessionId ?? opts.resume ?? null }, undefined, true);
    // A host from before workspaces names a new tab after the pane: give it the name it was to have.
    if (where.tab_label && !where.tab && p.workspace_id === undefined) await this.call('tab_rename', { tab: p.tab_id, label: where.tab_label }).catch(() => {});
    const until = Date.now() + READY_TIMEOUT_MS;
    let seen = '';
    while (Date.now() < until) {
      await Bun.sleep(300);
      const now = (await this.state()).panes.find((x) => x.pane_id === p.pane_id);
      if (!now) throw new TerminalError(`Claude Code exited while starting${seen ? ': ' + seen.split('\n').filter(Boolean).slice(-3).join(' / ').slice(0, 300) : ''}`);
      try { seen = await this.screen(p.pane_id); } catch { continue; }
      const sig = screenSignals(seen);
      if (now.status === 'blocked') throw new Error(`agent_not_ready: ${opts.name} is blocked during startup by a question; answer it in the terminal (shiftboss attach ${opts.name})`);
      if (sig.ready || now.status === 'working') return p.pane_id;
    }
    throw new Error(`agent_not_ready: ${opts.name} did not become ready within ${READY_TIMEOUT_MS / 1000} s`);
  }

  /**
   * A plain terminal: the person's shell, in `tab`, or in a new tab of `workspace`, of a new workspace, or (nothing
   * said) of the workspace whose folder is `cwd`. A name is the pane's label and a new tab's; without one the tab
   * shows its number. Starts the host when none runs.
   */
  async spawnShell(opts: SpawnShellOptions): Promise<{ pane_id: string; tab_id: string; workspace_id: string }> {
    const label = cleanLabel(opts.label);
    const where = opts.tab ? { tab: opts.tab } : opts.workspace ? { workspace: opts.workspace } : opts.newWorkspace ? { new_workspace: true, ...(opts.workspaceLabel ? { workspace_label: opts.workspaceLabel } : {}) } : {};
    const size = opts.cols && opts.rows ? { cols: opts.cols, rows: opts.rows } : {};
    const extra = { ...(opts.beside && opts.dir ? { beside: opts.beside, dir: opts.dir } : {}), ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}) };
    const p: HostPane = await this.call('spawn', { argv: thisUserShell(), cwd: opts.cwd, label, tab_label: label, agent: 'shell', ...where, ...size, ...extra }, undefined, true);
    return { pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id ?? BUILTIN_WORKSPACE };
  }

  /**
   * Types the prompt and presses Enter. The text goes through promptText first, as with the other runtime: no ESC,
   * CR or other control character reaches the host, so a prompt cannot end the paste early or press keys. The host
   * cleans it again and refuses while the pane waits on a permission prompt.
   */
  async prompt(pane: string, text: string): Promise<void> {
    const clean = promptText(text);
    if (!clean.trim()) throw new Error('Empty prompt');
    await this.call('prompt', { pane, text: clean }, 15_000);
  }

  /** Does the running host have `choose`? An older host keeps its prompts to the computer until it is restarted. */
  canChoose(_pane: string): boolean { return !!this.conn && !this.conn.closed && (this.conn.hello?.revision ?? 0) >= CHOOSE_REVISION; }

  /** A person's answer to the pane's prompt: the host checks the screen again and types only into that very prompt. */
  async choose(pane: string, req: ChooseRequest): Promise<ChooseResult> {
    if (!this.canChoose(pane)) throw new Error('the terminal runs an older version that cannot answer prompts; it updates by itself once every session in it is idle (shiftboss terminal update)');
    const r = await this.call('choose', { pane, expect: req.expect, n: req.n, ...(req.text ? { text: req.text } : {}) }, 15_000);
    return { typed: r?.typed === true, text: r?.text === true };
  }

  /** Does the running host type answers to Claude's question form? An older one leaves those forms to the computer. */
  canAnswerForm(_pane: string): boolean { return !!this.conn && !this.conn.closed && (this.conn.hello?.revision ?? 0) >= FORM_REVISION; }

  /** A person's answers to the pane's question form: the host types them page by page, checking every page first. */
  async answerForm(pane: string, req: FormRequest): Promise<FormResult> {
    if (!this.canAnswerForm(pane)) throw new Error('the terminal runs an older version that cannot answer question forms; it updates by itself once every session in it is idle (shiftboss terminal update)');
    const r = await this.call('form', { pane, questions: req.questions, answers: req.answers }, 60_000);
    return { pages: Number(r?.pages) || 0, sent: r?.sent === true };
  }

  /** Esc. The host refuses while the pane waits on a permission prompt (Esc would deny it). */
  async interrupt(pane: string): Promise<void> {
    await this.call('key', { pane, key: 'esc' });
  }

  /** Marks the pane seen and, when nobody is attached, opens a terminal window attached to it. */
  async focus(pane: string): Promise<void> {
    const r = await this.call('focus', { pane });
    const open = this.o.openWindows ?? process.env.SHIFTBOSS_TERMINAL_WINDOW !== '0';
    if (open && !r.attached) openAttachWindow(attachCommand(pane));
  }

  /** Ends the session (its transcript stays). Refuses while it works or waits on a permission prompt. */
  async close(pane: string): Promise<void> {
    await this.call('close', { pane });
  }

  // ---------- arrange ----------

  /** Every workspace, tab and pane, for scripts; empty while no host runs (listing never starts one). */
  async layoutList(): Promise<TerminalLayout> {
    const s = await this.state();
    return { workspaces: s.workspaces ?? [], tabs: s.tabs, panes: s.panes };
  }

  /** One arranging operation from a script. `show` needs a host of SCRIPT_REVISION; the host refuses anything else it does not know. */
  async arrange(op: ArrangeOp, args: Record<string, unknown>): Promise<any> {
    if (!(ARRANGE_OPS as readonly string[]).includes(op)) throw new Error('not an arranging operation: ' + op);
    const c = await this.host();
    if (op === 'show' && (c.hello?.revision ?? 0) < SCRIPT_REVISION) return this.call('focus', args);
    if ((op === 'zoom' || op === 'layout_resize' || op === 'swap' || op === 'clear') && (c.hello?.revision ?? 0) < ARRANGE_REVISION) {
      throw Object.assign(new Error('This needs the newer terminal. It updates by itself once every session in it is idle (shiftboss terminal update says what it waits for).'), { code: 'old_host' });
    }
    return this.call(op, args);
  }

  async renamePane(pane: string, label: string): Promise<void> { await this.call('rename', { pane, label }); }
  async renameAgent(pane: string, name: string): Promise<void> { await this.call('rename', { pane, name }); }
  async renameTab(tab: string, label: string): Promise<void> { await this.call('tab_rename', { tab, label }); }
  async movePane(pane: string, tab: string, _target: string, _split: 'right' | 'down'): Promise<void> { await this.call('move', { pane, tab }); }
  async movePaneToNewTab(pane: string, label: string): Promise<string> { return (await this.call('move', { pane, label })).tab_id; }
}

/** For `shiftboss status` without a server: the built-in terminal needs nothing installed; is its host up? */
export function builtinCheckSync(dir: string): RuntimeCheck {
  if (typeof (Bun as any).Terminal !== 'function') return { installed: false, answering: false, agents: 0, detail: 'this build has no pseudo-terminal support' };
  let info;
  try { info = readHostInfo(dir); } catch (e) { return { installed: true, answering: false, agents: 0, detail: (e as Error).message }; }
  const up = !!info && pidAlive(info.pid);
  // Not running is fine: ShiftBoss starts it on first use.
  return { installed: true, answering: true, agents: 0, detail: up ? 'ok' : 'starts with ShiftBoss' };
}
