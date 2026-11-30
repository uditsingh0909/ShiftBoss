// The terminal host: a detached process that owns every pty, so Claude Code sessions keep running while the
// ShiftBoss server restarts, updates or crashes. Started as `shiftboss __terminal-host` (or this file under bun in
// a source checkout). It listens on a local socket that needs the token in host.json, keeps a text screen per pane
// (vt.ts) and works out each pane's status (status.ts).
//
// Safety: every key the server sends (prompt, Esc, close) goes through refuseKeys right before the write, against
// the live screen and hook events. Only an attached owner's keyboard (`shiftboss attach`) is written unguarded. The
// one way past a prompt is `choose` (a person's answer to that prompt, see choose below): it reads the screen again
// and types the option's number only when the prompt on it is exactly the one that was answered.
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, statSync, truncateSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { PaneBlockedError, promptText, refuseKeys } from '../types';
import { answerText, promptKey, readFormPage, readPrompt, type ScreenPrompt } from '../prompt';
import { checkFormAnswers, hasReview, inOrder, isPageOf, readForm, readFormAnswers, reviewLists, tickedOn } from '../form';
import pkg from '../../../package.json';
import { nameOfDir } from './named';
import { dataFrame, ensureDir, HOST_REVISION, readHostFlags, RESUME_GAP_MS, type HostFlags, hostPaths, LineReader, PROTOCOL, pidAlive, pipeNonce, readHostInfo, shortSocketDir, socketPath, tokenMatches, type HostInfo } from './protocol';
import { keepPrevious, knownModel, layoutHistoryDir, layoutLoss, layoutText, newestGoodLayout, readLayout, restorePlan, sessionName, writeLayout, type PaneKind } from './layout';
import { pathWithout, SHIM_EXIT, SHIM_START, selfBinDir, shimEnv, thisUserShell, writeShim } from './shell';
import { IDLE_HOLD_MS, paneStatus, parseHookLines, readScreen, screenSignals, sessionOver, settleStatus, type HookEvent, type PaneStatus, type StatusMemory } from './status';
import { cleanLine, closeRefusal, folderLabel, moveTo, parseLsofCwd, tabNumbers, workspaceByLabel, workspaceFolder, workspaceForFolder, workspaceLabel, type WsPane } from './workspaces';
import { Screen } from './vt';
import { isSide, placeHints, resizeBy, swapPanes, treeFor, zoomAfter, type Arrangement } from './arrangement';
import { leaves, parseTree } from '../tui/tree';
import { interruptedExit, windowsApi } from './winsys';

const HOOK_LOG_MAX = 1024 * 1024;
const KEYS: Record<string, string> = { esc: '\x1b', enter: '\r', 'ctrl-c': '\x03' };
/** The same keys for a program that turned the kitty keyboard protocol on (flag 1, "disambiguate"): Esc and Ctrl+C are sequences then, Enter stays. */
const KITTY_KEYS: Record<string, string> = { esc: '\x1b[27u', enter: '\r', 'ctrl-c': '\x1b[99;5u' };

/** The bytes for a key the server asks for, in the encoding the pane's program asked its terminal for. Null for a key the host does not send. */
export function keyBytes(key: string, kittyFlags: number): string | null {
  return ((kittyFlags & 1 ? KITTY_KEYS : KEYS)[key]) ?? null;
}

/** Is this what an attached keyboard sends for Esc or Ctrl+C alone (either encoding)? Those end a turn. */
export function isInterruptKey(bytes: Uint8Array): boolean {
  if (bytes.length === 1) return bytes[0] === 0x1b || bytes[0] === 0x03;
  if (bytes.length > 12 || bytes[0] !== 0x1b) return false;
  return /^\x1b\[(?:27(?:;1(?::1)?)?|99;5(?::1)?)u$/.test(Buffer.from(bytes).toString('latin1'));
}

/** The hook every ShiftBoss-started Claude Code session gets: append the event to the pane's log, print nothing. */
export const HOOK_COMMAND = '[ -n "$SHIFTBOSS_HOOK_LOG" ] && { cat; echo; } >> "$SHIFTBOSS_HOOK_LOG" || cat > /dev/null; exit 0';
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'PreCompact', 'SessionEnd'] as const;
/** How often the host looks at every pane's hook log by itself, so a session started by hand is noticed with nobody asking. */
const POLL_MS = 1000;
/**
 * Revision 11: a pane that printed is looked at again (its status, for the `changed` event) this long after, at most:
 * a busy pane costs its screen's regular expressions a few times a second, an idle one nothing.
 */
const CHANGE_LOOK_MS = 250;
/** A change is written to layout.json this long after it happened (several changes, one write). */
const LAYOUT_DEBOUNCE_MS = 1000;
/**
 * A pane or a session that is gone is taken out of layout.json only this long after it went. When the computer shuts
 * down, sessions and the host are ended at the same moment; should the host hear of it last, what just ended is
 * still in the file.
 */
const LAYOUT_LOSS_GRACE_MS = 5000;
/** Restoring: how long a new shell gets to draw its prompt before the resume line is typed, and the gap between panes. */
const RESTORE_SHELL_WAIT_MS = 8000;
/**
 * Windows: while the computer's session is ending (sign-out, shutdown: GetSystemMetrics(SM_SHUTTINGDOWN)), layout.json
 * is not written; each look renews this hold. Panes end one by one meanwhile, and a slow sign-out could otherwise
 * outlast the grace above and forget them.
 */
const SESSION_END_HOLD_MS = 10_000;
/** A pane whose program ended the way Windows ends one at a console close or sign-out (STATUS_CONTROL_C_EXIT): nothing is written for this long. */
const INTERRUPTED_HOLD_MS = 60_000;
const RESTORE_QUIET_MS = 400;
/**
 * Stage 6: every restored shell starts at once, and the resume lines are typed this far apart (the first at once), each
 * once its own shell is ready. `terminalResumeGapMs` in the config (the other app's `startup_per_agent_delay_ms`).
 */
/** Stage 6: a client whose socket holds more than this unsent gets no more of a pane's output until it has drained. */
export const BEHIND_BYTES = 1024 * 1024;
/** Stage 6: host.log starts over (the old one kept as host.log.1) past this size. */
export const HOST_LOG_MAX = 5 * 1024 * 1024;


/**
 * The same hook for Windows, in PowerShell (Claude Code 2.1.332 runs a hook with `"shell": "powershell"` in PowerShell,
 * found on every Windows; a POSIX line needs Git Bash, and without it Claude Code runs it in PowerShell, where it
 * fails). It copies stdin byte for byte (no code page in the way) to the end of the pane's log, then a newline, and
 * prints nothing; without the log, or on any error, it only ends with 0.
 */
export const HOOK_COMMAND_PS = "try { $l = $env:SHIFTBOSS_HOOK_LOG; $m = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($m); "
  + "if ($l) { $f = [IO.File]::Open($l, 'Append', 'Write', 'ReadWrite'); $m.WriteTo($f); $f.WriteByte(10); $f.Close() } } catch { }; exit 0";
/**
 * The events recorded on Windows: a PowerShell starts for every hook, which takes a moment there, so not around
 * every tool call (PreToolUse, PostToolUse) or compaction. The session id, its start and end, a turn starting, a
 * permission notice and a turn ending still come; while a tool runs, the screen's "esc to interrupt" says working.
 */
export const HOOK_EVENTS_WINDOWS = ['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd'] as const;

type HookEntry = { type: 'command'; command: string; timeout: number; shell?: 'powershell' };

/** The --settings file: hooks that only record. No permissions, no decisions, no output. */
export function hookSettings(platform: NodeJS.Platform = process.platform): { hooks: Record<string, { matcher?: string; hooks: HookEntry[] }[]> } {
  const win = platform === 'win32';
  const h: HookEntry = win ? { type: 'command', shell: 'powershell', command: HOOK_COMMAND_PS, timeout: 10 } : { type: 'command', command: HOOK_COMMAND, timeout: 5 };
  const hooks: Record<string, { matcher?: string; hooks: HookEntry[] }[]> = {};
  for (const e of win ? HOOK_EVENTS_WINDOWS : HOOK_EVENTS) hooks[e] = [{ ...(e === 'PreToolUse' || e === 'PostToolUse' ? { matcher: '*' } : {}), hooks: [h] }];
  return { hooks };
}

/**
 * Variables that mark a process as part of one running Claude Code session. A host started from inside a Claude
 * Code session (setup runs `shiftboss start` from one) would hand them to every pane, and the new session would
 * then believe it is that session's child: no transcript, the wrong session id.
 */
export const PARENT_SESSION_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT', 'AI_AGENT'];

/**
 * herdr marks every process in its panes with HERDR_PANE_ID, HERDR_SOCKET_PATH and friends, and its Claude Code hook
 * reports the session to whatever pane HERDR_PANE_ID names. A host started from inside a herdr pane would pass them on,
 * and each new session here would tell herdr it is that pane's session, overwriting the session id herdr (and
 * ShiftBoss, through herdr) knows for it. A pane of the built-in terminal is not in herdr: none of them pass.
 */
export const isHerdrVar = (k: string) => k.startsWith('HERDR_');

/** A pane's environment: the host's, minus a parent session's and herdr's markers, with a colour terminal and `extra` on top. */
export function paneEnv(base: Record<string, string | undefined>, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !PARENT_SESSION_VARS.includes(k) && !isHerdrVar(k) && !OUTER_TERMINAL_VARS.includes(k) && !k.startsWith('SHIFTBOSS_PANE') && !PANE_IDENTITY_VARS.includes(k)) env[k] = v;
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'ShiftBoss', TERM_PROGRAM_VERSION: pkg.version, ...extra };
}

/**
 * The desktop's variables: what a program needs to open a window or a browser (xdg-open, `aws login`, a `gh auth`
 * link). The host often starts before the desktop session hands them to the user's services (a service started at
 * login, or after a reboot), so a pane would have none and nothing could open. Missing ones are taken from the user
 * session's environment (`systemctl --user show-environment`) each time a pane starts, never at the host's start
 * only. What the host already has wins. Linux only.
 */
export const DESKTOP_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_SESSION_DESKTOP', 'DESKTOP_SESSION', 'BROWSER'];

/** `systemctl --user show-environment` lines: the desktop's variables in them. Values with a newline or NUL are left out. Pure. */
export function desktopVarsFrom(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i), v = line.slice(i + 1);
    if (DESKTOP_VARS.includes(k) && v && !/[\0]/.test(v)) out[k] = v;
  }
  return out;
}

/** The desktop's variables the environment lacks, from the user session (Linux; {} elsewhere or when it cannot be asked). */
export function missingDesktopVars(env: Record<string, string | undefined>, read: () => string = readUserSessionEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== 'linux' || DESKTOP_VARS.every((k) => env[k])) return {};
  let got: Record<string, string>;
  try { got = desktopVarsFrom(read()); } catch { return {}; }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(got)) if (!env[k]) out[k] = v;
  return out;
}

function readUserSessionEnv(): string {
  const r = Bun.spawnSync(['systemctl', '--user', 'show-environment'], { stdout: 'pipe', stderr: 'ignore', timeout: 1000, windowsHide: true });
  return r.exitCode === 0 ? r.stdout.toString() : '';
}

/**
 * Revision 13: what tells a program it runs inside a pane of ShiftBoss's terminal, and where. Set by the host on top of
 * everything else, so a caller's `env` cannot change them. The ids are the ones the pane started with (a moved pane
 * keeps them, as the terminal people come from does).
 */
export const PANE_IDENTITY_VARS = ['SHIFTBOSS_ENV', 'SHIFTBOSS_WORKSPACE_ID', 'SHIFTBOSS_TAB_ID', 'SHIFTBOSS_PANE_ID', 'SHIFTBOSS_PANE', 'SHIFTBOSS_HOOK_LOG', 'SHIFTBOSS_TERMINAL_NAME'];
export function paneIdentity(o: { pane: string; tab: string; workspace: string; hookLog: string; terminal?: string }): Record<string, string> {
  return { SHIFTBOSS_ENV: '1', SHIFTBOSS_WORKSPACE_ID: o.workspace, SHIFTBOSS_TAB_ID: o.tab, SHIFTBOSS_PANE_ID: o.pane, SHIFTBOSS_PANE: o.pane, SHIFTBOSS_HOOK_LOG: o.hookLog, ...(o.terminal ? { SHIFTBOSS_TERMINAL_NAME: o.terminal } : {}) };
}

/**
 * Handles of the terminal the host was started from (its window, its tmux or screen session, its tab): they name that
 * terminal, never this pane, and a program that reads them would talk to the wrong place (tmux commands, image
 * protocols, notifications). Removed before a pane starts, as the terminal people come from does (its src/pane.rs).
 */
export const OUTER_TERMINAL_VARS = ['ITERM_SESSION_ID', 'LC_TERMINAL', 'LC_TERMINAL_VERSION', 'WEZTERM_PANE', 'KITTY_WINDOW_ID', 'WT_SESSION', 'TMUX', 'TMUX_PANE', 'STY', 'ZELLIJ', 'ZELLIJ_SESSION_NAME', 'ZELLIJ_PANE_ID', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID'];

/**
 * A caller's own variables for a new pane: names of letters, digits and _, never the ones that say where a pane is
 * (PANE_IDENTITY_VARS). `strict` (a script, `--env KEY=VALUE`): no SHIFTBOSS_ name at all. The view's own commands
 * pass SHIFTBOSS_ACTIVE_* to what they start, so the host itself takes those.
 */
export function cleanPaneEnv(v: unknown, strict = false): Record<string, string> | string {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) return 'env must be an object of names and values';
  const out: Record<string, string> = {};
  const rows = Object.entries(v as Record<string, unknown>);
  if (rows.length > 50) return 'env takes at most 50 variables';
  for (const [k, val] of rows) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) return `${k.slice(0, 40)} is not a variable name`;
    if (strict ? k.toUpperCase().startsWith('SHIFTBOSS_') : PANE_IDENTITY_VARS.includes(k.toUpperCase())) return `${k} is ShiftBoss's own and cannot be set`;
    if (typeof val !== 'string' || val.length > 4000 || val.includes('\0')) return `the value of ${k} must be text of at most 4000 characters`;
    out[k] = val;
  }
  return out;
}

/**
 * The bytes a prompt is typed as. The text goes through promptText (the sanitizer every driver uses), so it holds
 * no ESC, CR, Ctrl-C or other control character: it cannot end a bracketed paste early (ESC [201~), press Enter, or
 * send arrows or a "1" + Enter to a question. Line breaks stay inside a bracketed paste; without one they become
 * spaces, since a newline would submit. Enter itself is a separate write, guarded again (see prompt).
 */
export function promptBytes(text: string, bracketedPaste: boolean): string {
  const clean = promptText(text);
  if (!clean.trim()) throw new Error('Empty prompt');
  return bracketedPaste ? `\x1b[200~${clean}\x1b[201~` : clean.replace(/\n/g, ' ');
}

interface Pane {
  id: string; tab: string; name: string; label: string;
  /** The folder it was started in. */
  cwd: string;
  /** The folder its shell is in now, where the host can tell (Linux, macOS); a plain terminal only. */
  cwdNow?: string;
  /** The folder Claude Code was started in, while it runs in a plain terminal (from its SessionStart hook). */
  sessionCwd?: string;
  argv: string[];
  /** What runs in it now: 'claude' while a Claude Code session does, else 'shell'. */
  agent: string;
  /** How it was started: a plain terminal (the person's shell), or Claude Code started by ShiftBoss. Never changes. */
  kind: 'shell' | 'claude';
  /** Its program is a shell: Claude Code may start and end in it, and the pane stays. */
  shell: boolean;
  /** macOS: a folder lookup is running, or when the last one ended. */
  cwdBusy?: boolean; cwdAt?: number;
  /** Brought back after a restart: the session its shell was told to resume, until Claude Code reports in (or failed). */
  resume?: { session: string; model: string | null } | null;
  /**
   * Brought back after a restart, but its folder was gone: it runs in the home folder, and the layout keeps the folder
   * and the session it had (layout.ts `away`) until Claude Code runs in it, so they come back once the folder does.
   */
  away?: { cwd: string; session: string | null; model: string | null };
  /** Revision 13: where a script asked this pane to go (beside or under another), for the view to place it once. */
  place?: { beside: string; dir: 'right' | 'down' };
  /** When it last printed something. */
  outAt?: number;
  /** Counts every change to its screen (output, a resize), so the screen as read (`read`) is kept until it changes. */
  outVer: number;
  read?: { ver: number; r: ReturnType<typeof readScreen> };
  /** Counts every resize, so a delayed one can tell that a newer size came meanwhile. */
  sizeSeq?: number;
  /** The model Claude Code said it uses (or was started with), when it is a known name. */
  model: string | null;
  /** A plain terminal: the process Claude Code runs as, from the shim's line in the hook log. */
  claudePid?: number;
  proc: Subprocess; screen: Screen; hookLog: string; hookPos: number; last: HookEvent | null; session: string | null;
  seenAt: number; created: string; attached: Set<Client>; exited: boolean;
  /** Revision 16: when an attached keyboard last typed into it (an update of the terminal waits while someone types). */
  typedAt?: number;
  /** When Esc last reached the pane: a working hook event before it no longer counts (status.ts). */
  escAt?: number;
  /** An answer is being typed into its prompt (choose): a second one waits its turn and then finds the prompt gone. */
  choosing?: Promise<unknown>;
  /** Stage 6: what settleStatus remembers between reads. */
  statusMem?: StatusMemory;
}
/** A tab belongs to a workspace; `number` counts within it; `label` is '' until someone names the tab. */
/** `temp`: a tab of its own for a pane the view shows over a tab or in a box (revision 12): not saved, not brought back. */
/** `focus` (revision 15): the pane of the tab the owner was last at. */
interface Tab { id: string; ws: string; number: number; label: string; temp?: boolean; /** Revision 14: what the view draws, or a script asked for (arrangement.ts). */ arr?: Arrangement; focus?: string }
/** `label` is the person's own name for it; '' while it is named after its folder. `tab` (revision 15): its active tab. */
interface Workspace { id: string; label: string; tab?: string }

/** Operations that change nothing a watcher is told about. */
const READ_OPS = new Set(['hello', 'list', 'read', 'input', 'watch']);

/** Operations after which the layout may differ. */
const LAYOUT_OPS = new Set(['spawn', 'arrange', 'zoom', 'layout_resize', 'swap', 'rename', 'tab_rename', 'tab_close', 'workspace_rename', 'workspace_close', 'move', 'close', 'tab_move', 'workspace_move']);

const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
/** `hidden`: attached, but the view does not show the pane now (revision 7, `view`): it keeps streaming, and counts as nobody looking. */
interface Client {
  sock: Socket; authed: boolean; attachedTo: Pane | null; hidden?: boolean;
  /** Revision 11: told `changed` whenever what `list` answers would differ (`watch`). */
  watching?: boolean;
  /** Revision 11: asked in hello for a pane's output as binary frames (protocol.ts `dataFrame`), not base64 in JSON. */
  binary?: boolean;
  /** Revision 15: its socket fell behind (BEHIND_BYTES unsent): output is dropped until it drains, then a fresh screen. */
  behind?: boolean;
}

/** Windows: the command that ends a process and every process it started (stage 6). Pure; a pid only. */
export function treeKillCommand(pid: number): string[] {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error('not a process id');
  return ['taskkill', '/PID', String(pid), '/T', '/F'];
}

/** How many look at a pane: attached clients that show it (one kept attached while hidden does not count). */
export function lookers(p: { attached: Set<{ hidden?: boolean }> }): number {
  let n = 0;
  for (const c of p.attached) if (!c.hidden) n++;
  return n;
}

export class TerminalHost {
  panes = new Map<string, Pane>();
  tabs = new Map<string, Tab>();
  workspaces = new Map<string, Workspace>();
  focused: string | null = null;
  private n = { pane: 0, tab: 0, ws: 0 };
  /** Revision 13: the last pane a script asked the view to show (`show`), counted so a view acts on each ask once. */
  private showAsk: { pane_id: string; seq: number } | null = null;
  /** Revision 14: counts every change of a tab's arrangement, so a view takes each one once. */
  private arrRev = 0;
  private token = randomBytes(24).toString('hex');
  private server = createServer((s) => this.accept(s));
  private clients = new Set<Client>();
  private paths;
  private poller: ReturnType<typeof setInterval> | null = null;
  /** A random part in every hook log's name: a program left over from an earlier host never writes into a new pane's log. */
  private gen = randomBytes(4).toString('hex');
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** What layout.json holds now (without its date), so an unchanged layout is not written again. */
  private saved = '';
  private savedLayout: ReturnType<TerminalHost['layoutNow']> | null = null;
  /** When a pane or session was first seen missing from what is saved (0: nothing is). */
  private lossAt = 0;
  /** Stopping: the layout stays as it was last written, whatever ends from here on. */
  private frozen = false;
  /** A stop was asked for: nothing more is taken. */
  private stopping = false;
  private doorClosed: Promise<void> = Promise.resolve();
  /** Revision 11: what `list` showed when watchers were last told (`listKey`), and the look that is due. */
  private shownKey = '';
  private lookTimer: ReturnType<typeof setTimeout> | null = null;
  private lookDue = 0;
  private hookWatch: FSWatcher | null = null;
  /** No layout write before this (the computer's session ending, a pane interrupted): what is saved keeps what ended. */
  private holdUntil = 0;
  readonly socket: string;

  constructor(private dir: string, private log: (s: string) => void = (s) => console.log(new Date().toISOString(), s), private opts: HostFlags & { sessionEnding?: () => boolean } = {}) {
    this.paths = hostPaths(dir);
    this.socket = socketPath(dir, process.platform, process.platform === 'win32' ? pipeNonce() : '');
    // An empty host that nothing happened in writes nothing: a layout it did not bring back (restoring turned off)
    // is still there when restoring is turned on again.
    this.saved = layoutText(this.layoutNow(), '');
  }

  async listen(): Promise<void> {
    ensureDir(this.dir); ensureDir(this.paths.hooks);
    if (process.platform !== 'win32' && !this.socket.startsWith(this.dir)) ensureDir(shortSocketDir());
    writeFileSync(this.paths.settings, JSON.stringify(hookSettings(), null, 2));
    writeShim(this.paths.bin, this.paths.settings);
    // Hook logs of an earlier host: its panes are gone.
    try { for (const f of readdirSync(this.paths.hooks)) if (f.endsWith('.jsonl')) rmSync(join(this.paths.hooks, f), { force: true }); } catch { /* nothing to clear */ }
    if (process.platform !== 'win32' && existsSync(this.socket)) rmSync(this.socket, { force: true });
    // Files and the socket are created 0600 from the start (no window where they are readable), then checked.
    const mask = process.platform !== 'win32' ? process.umask(0o077) : null;
    try {
      await new Promise<void>((ok, no) => { this.server.once('error', no); this.server.listen(this.socket, () => ok()); });
      if (process.platform !== 'win32') chmodSync(this.socket, 0o600);
      const info: HostInfo = { pid: process.pid, socket: this.socket, token: this.token, protocol: PROTOCOL, started: new Date().toISOString() };
      writeFileSync(this.paths.info, JSON.stringify(info), { mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(this.paths.info, 0o600); // an existing file keeps its mode otherwise
    } finally { if (mask !== null) process.umask(mask); }
    this.poller = setInterval(() => this.poll(), POLL_MS);
    // A hook event is read the moment Claude Code writes it, not at the next poll (the poll stays, for whatever a
    // watcher misses: a system without one, a burst).
    try {
      this.hookWatch = watch(this.paths.hooks, (_ev, file) => {
        const p = typeof file === 'string' ? this.panes.get(file.split('-')[0]) : undefined;
        if (!p || p.exited || !file!.endsWith(`-${this.gen}.jsonl`)) return;
        this.readHooks(p);
        this.lookSoon(0);
      });
      this.hookWatch.on('error', () => { this.hookWatch?.close(); this.hookWatch = null; });
    } catch { this.hookWatch = null; }
    this.log(`terminal host ${process.pid} listening on ${this.socket}`);
  }

  /**
   * Stop taking requests, now: no new connection, and every open one is ended except `keep` (the one that asked for
   * the stop and still gets its answer). server.close() alone waits for every connection to end, and the server, an
   * attached terminal and the full-screen view keep theirs open for good, so stop used to hang.
   */
  private closeDoor(keep?: Client): void {
    if (this.stopping) return;
    this.stopping = true;
    this.freeze();
    if (this.poller) { clearInterval(this.poller); this.poller = null; }
    if (this.lookTimer) { clearTimeout(this.lookTimer); this.lookTimer = null; }
    try { this.hookWatch?.close(); } catch { /* closed */ } this.hookWatch = null;
    this.doorClosed = new Promise<void>((ok) => this.server.close(() => ok()));
    for (const c of this.clients) if (c !== keep) { try { c.sock.destroy(); } catch { /* already gone */ } }
  }

  /**
   * End every pane and stop listening. host.json stays until the panes are gone, so a new host (which would bring
   * the same sessions back) cannot start while this one's Claude Code processes are still ending.
   */
  async shutdown(): Promise<void> {
    // From here on panes end because the host does: they stay in the layout and come back with the next host.
    this.closeDoor();
    const procs = [...this.panes.values()].map((p) => p.proc.exited.catch(() => null));
    for (const p of this.panes.values()) this.kill(p);
    await Promise.race([Promise.all(procs), Bun.sleep(3500)]); // kill() sends SIGKILL after 3 s
    for (const c of this.clients) { try { c.sock.destroy(); } catch { /* already gone */ } }
    this.clients.clear();
    await Promise.race([this.doorClosed, Bun.sleep(1000)]);
    let info: HostInfo | null = null;
    try { info = readHostInfo(this.dir); } catch { /* the folder is not ours any more */ }
    if (info?.pid === process.pid) {
      rmSync(this.paths.info, { force: true });
      if (process.platform !== 'win32') rmSync(this.socket, { force: true });
    }
  }

  // ---------- panes ----------

  private find(ref: unknown): Pane {
    const r = String(ref ?? '');
    const p = this.panes.get(r) ?? [...this.panes.values()].find((x) => x.name === r) ?? [...this.panes.values()].find((x) => x.label === r);
    if (!p) throw Object.assign(new Error(`no pane ${r}`), { code: 'no_pane' });
    return p;
  }

  private newWorkspace(label = ''): Workspace {
    const w = { id: 'w' + ++this.n.ws, label };
    this.workspaces.set(w.id, w);
    return w;
  }

  /**
   * A tab of its own, in a workspace, for a pane the view shows over the tab or in a box while a command runs in
   * it (the owner's key: edit the scroll-back, a command of their own; revision 12). It goes with its pane, and is
   * never saved or brought back after a restart.
   */
  private tempTab(workspace: unknown): Tab {
    const ws = typeof workspace === 'string' ? this.workspaces.get(workspace) : undefined;
    if (!ws) throw Object.assign(new Error('no workspace ' + String(workspace)), { code: 'no_workspace' });
    const t = this.newTab(ws.id, '');
    t.temp = true;
    return t;
  }

  private newTab(ws: string, label: string): Tab {
    const t = { id: 't' + ++this.n.tab, ws, number: 0, label };
    this.tabs.set(t.id, t);
    this.renumber();
    return t;
  }

  private renumber(): void {
    const n = tabNumbers([...this.tabs.values()]);
    for (const t of this.tabs.values()) t.number = n.get(t.id) ?? 0;
  }

  /** Tabs without panes and workspaces without tabs go away. */
  private dropEmptyTabs(): void {
    const used = new Set([...this.panes.values()].map((p) => p.tab));
    for (const id of [...this.tabs.keys()]) if (!used.has(id)) this.tabs.delete(id);
    const live = new Set([...this.tabs.values()].map((t) => t.ws));
    for (const id of [...this.workspaces.keys()]) if (!live.has(id)) this.workspaces.delete(id);
    this.renumber();
  }

  /** Where a pane is now: its shell's folder when known, else where Claude Code started in it, else where it started. */
  private folderOf(p: Pane): string { return p.cwdNow ?? p.sessionCwd ?? p.cwd; }
  private wsPanes(): WsPane[] { return [...this.panes.values()].map((p) => ({ id: p.id, tab: p.tab, folder: this.folderOf(p) })); }
  /** Where scripted splits asked their panes to go, as the view places them. */
  private hints() { return placeHints([...this.panes.values()].map((p) => ({ pane_id: p.id, place: p.place }))); }
  /** The tab's panes that still run, in the order `list` gives them (the view's automatic row follows it). */
  private tabPaneIds(tab: string): string[] { return [...this.panes.values()].filter((p) => p.tab === tab && !p.exited).map((p) => p.id); }
  private wsOf(p: Pane): string { return this.tabs.get(p.tab)?.ws ?? ''; }
  /** The owner is at this pane (revision 15): its tab remembers it, its workspace that tab; all three go into layout.json. */
  private setFocus(p: Pane): void {
    this.focused = p.id;
    const t = this.tabs.get(p.tab);
    if (!t || t.temp) return;
    t.focus = p.id;
    const w = this.workspaces.get(t.ws);
    if (w) w.tab = t.id;
  }

  /**
   * The tab a new pane goes into. A tab that was named; else a new tab in the workspace that was named, in a new
   * workspace when that was asked for, in the workspace called `workspace_label` (made when there is none), and
   * with nothing said in the workspace whose folder is the pane's folder (made when there is none): a session
   * ShiftBoss starts by itself shows up under its folder.
   */
  private place(a: { tab?: unknown; workspace?: unknown; new_workspace?: unknown; workspace_label?: unknown; cwd: string }, tabLabel: string): Tab {
    const given = typeof a.tab === 'string' && a.tab ? this.tabs.get(a.tab) : undefined;
    if (given) return given;
    const tabs = [...this.tabs.values()], wss = [...this.workspaces.values()], panes = this.wsPanes();
    const named = cleanLine(a.workspace_label, 80);
    let ws: Workspace | undefined;
    if (typeof a.workspace === 'string' && a.workspace) {
      ws = this.workspaces.get(a.workspace);
      if (!ws) throw Object.assign(new Error('no workspace ' + a.workspace), { code: 'no_workspace' });
    } else if (a.new_workspace === true) ws = this.newWorkspace(named);
    // By name: the workspace that shows it; else a new one, named by hand only when its folder would not give that name.
    else if (named) ws = this.workspaces.get(workspaceByLabel(wss, tabs, panes, named) ?? '') ?? this.newWorkspace(folderLabel(a.cwd) === named ? '' : named);
    else ws = this.workspaces.get(workspaceForFolder(wss, tabs, panes, a.cwd) ?? '') ?? this.newWorkspace();
    return this.newTab(ws.id, tabLabel);
  }

  // ---------- the layout: what comes back after a restart ----------

  private layoutNow() {
    const live = (id: string | undefined, tab: string) => (id && this.panes.get(id)?.tab === tab && !this.panes.get(id)!.exited ? id : undefined);
    const focusedPane = this.focused ? this.panes.get(this.focused) : undefined;
    return {
      last: { pane: this.n.pane, tab: this.n.tab, ws: this.n.ws },
      // Revision 15: what the view showed comes back too: the pane the owner was at, each workspace's tab, each tab's
      // arrangement and pane.
      ...(focusedPane && !focusedPane.exited && !this.tabs.get(focusedPane.tab)?.temp ? { focused: focusedPane.id } : {}),
      workspaces: [...this.workspaces.values()].map((w) => ({ id: w.id, label: w.label, ...(w.tab && this.tabs.get(w.tab)?.ws === w.id && !this.tabs.get(w.tab)?.temp ? { tab: w.tab } : {}) })),
      tabs: [...this.tabs.values()].filter((t) => !t.temp).map((t) => {
        const focus = live(t.focus, t.id);
        const arr = t.arr && (t.arr.tree || t.arr.zoom) ? { tree: t.arr.tree, zoom: live(t.arr.zoom ?? undefined, t.id) ?? null } : undefined;
        return { id: t.id, workspace: t.ws, label: t.label, ...(arr ? { arr } : {}), ...(focus ? { focus } : {}) };
      }),
      panes: [...this.panes.values()].filter((p) => !p.exited && !this.tabs.get(p.tab)?.temp).map((p) => {
        // A pane whose folder was gone keeps what it had while nothing else runs in it.
        const away = p.agent !== 'claude' ? p.away : undefined;
        return {
          id: p.id, tab: p.tab, label: p.label, name: p.name, cwd: away?.cwd ?? this.folderOf(p), kind: p.kind,
          // The session running in it, or the one its shell was told to resume and has not reported yet.
          session: (p.agent === 'claude' ? p.session : null) ?? p.resume?.session ?? away?.session ?? null,
          model: (p.agent === 'claude' ? p.model : null) ?? p.resume?.model ?? away?.model ?? null,
        };
      }),
    };
  }

  /** Something the layout holds may have changed: write it soon. Cheap; called from the poll too. */
  private touch(): void {
    if (this.frozen || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveLayout(); }, LAYOUT_DEBOUNCE_MS);
  }

  /** Is the computer's session ending (Windows: sign-out or shutdown)? Never throws. */
  private sessionEnding(): boolean {
    try {
      if (this.opts.sessionEnding) return this.opts.sessionEnding();
      return process.platform === 'win32' && windowsApi()?.shuttingDown() === true;
    } catch { return false; }
  }

  /** Write nothing to layout.json for `ms` from now (a longer hold already set stays). */
  private holdLayout(ms: number, why: string): void {
    const until = Date.now() + ms;
    if (until <= this.holdUntil) return;
    if (this.holdUntil < Date.now()) this.log(`layout.json is left as it is for now: ${why}`);
    this.holdUntil = until;
  }

  /** Write layout.json now, when it differs from what is there. `now`: do not wait out the grace for what is gone. Never throws. */
  private saveLayout(now = false): void {
    if (this.frozen) return;
    const ending = this.sessionEnding();
    if (ending) this.holdLayout(SESSION_END_HOLD_MS, 'the computer\'s session is ending (sign-out or shutdown)');
    // An asked-for stop (`now`) still writes after an interrupted pane, never while the session ends.
    if (Date.now() < this.holdUntil && (!now || ending)) {
      // Written once the hold is over, if the host is still here then.
      if (!this.saveTimer) this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveLayout(); }, this.holdUntil - Date.now() + 50);
      return;
    }
    try {
      const l = this.layoutNow();
      const key = layoutText(l, '');
      if (key === this.saved) { this.lossAt = 0; return; }
      if (!now && this.savedLayout && layoutLoss(this.savedLayout, l)) {
        if (!this.lossAt) this.lossAt = Date.now();
        const left = LAYOUT_LOSS_GRACE_MS - (Date.now() - this.lossAt);
        if (left > 0) { this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveLayout(); }, left); return; }
      }
      this.lossAt = 0;
      // What is there now is kept among the earlier layouts first, now and then and always before something goes.
      keepPrevious(this.paths.layout, { now: Date.now(), loses: !!this.savedLayout && layoutLoss(this.savedLayout, l) });
      writeLayout(this.paths.layout, layoutText(l));
      this.saved = key; this.savedLayout = l;
    } catch (e) { this.log('could not write layout.json: ' + (e as Error).message); }
  }

  /** No layout write from now on. `flush`: one last write first (an asked-for stop; never on a signal, see runHost). */
  freeze(flush = false): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (flush) this.saveLayout(true);
    this.frozen = true;
  }

  /**
   * Bring back what layout.json holds: the same workspaces, tabs and panes with the same ids, each pane a fresh
   * shell in its folder, and `claude --resume <id>` typed into the ones that had a session (one at a time). Called
   * once, right after listen(). Returns how many panes came back.
   */
  restore(): number {
    if (this.panes.size || !existsSync(this.paths.layout)) return 0;
    let layout = readLayout(this.paths.layout);
    let from = this.paths.layout;
    if (!layout) {
      // Damaged: the newest earlier layout that reads well comes back instead (layouts/), the bad one is set aside.
      const older = newestGoodLayout(this.paths.layout);
      try { renameSync(this.paths.layout, join(this.dir, 'layout.bad.json')); } catch { /* leave it */ }
      if (!older) {
        this.log('layout.json is not a layout ShiftBoss wrote, and no earlier one is kept: nothing is brought back (kept as layout.bad.json)');
        return 0;
      }
      this.log(`layout.json is not a layout ShiftBoss wrote (kept as layout.bad.json): the earlier one of ${older.from.slice(older.from.lastIndexOf('layout-') + 7, -5)} comes back instead`);
      layout = older.layout; from = older.from;
    }
    if (!layout.panes.length) return 0;
    let raw: unknown; try { raw = JSON.parse(readFileSync(from, 'utf8')); } catch { /* notes only */ }
    const plan = restorePlan(layout, { isDir, home: homedir(), raw });
    for (const n of plan.notes) this.log('restore: ' + n);
    this.n = { pane: plan.next.pane, tab: plan.next.tab, ws: plan.next.ws };
    for (const w of plan.workspaces) this.workspaces.set(w.id, { id: w.id, label: w.label, ...(w.tab ? { tab: w.tab } : {}) });
    for (const t of plan.tabs) this.tabs.set(t.id, { id: t.id, ws: t.workspace, number: 0, label: t.label, ...(t.focus ? { focus: t.focus } : {}) });
    this.renumber();
    const argv = thisUserShell();
    const type: { p: Pane; command: string }[] = [];
    for (const rp of plan.panes) {
      try {
        const p = this.spawn({ argv, cwd: rp.cwd, name: rp.name, label: rp.label, agent: 'shell' }, { id: rp.id, tab: rp.tab, kind: rp.kind });
        if (rp.resume) { p.resume = { session: rp.resume.session, model: rp.resume.model }; type.push({ p, command: rp.resume.command }); }
        if (rp.away) {
          p.away = { cwd: rp.away.cwd, session: rp.away.session, model: rp.away.model };
          // Shown in the pane, above the shell's first prompt; never typed.
          this.show(p, `\x1b[33m${rp.away.note}\x1b[0m\r\n`);
        }
      } catch (e) { this.log(`restore: ${rp.id} did not start (${(e as Error).message}); it is left out`); }
    }
    this.dropEmptyTabs();
    // Revision 15: each tab's arrangement (brought in line with the panes that came back), and the pane the owner was at.
    for (const t of plan.tabs) {
      const tab = this.tabs.get(t.id);
      if (!tab || !t.arr) continue;
      const ids = this.tabPaneIds(tab.id);
      const tree = t.arr.tree ? treeFor(t.arr.tree, ids) : null;
      const zoom = t.arr.zoom && ids.includes(t.arr.zoom) && ids.length > 1 ? t.arr.zoom : null;
      if (tree && leaves(tree).length > 1 || zoom) tab.arr = { tree: tree && leaves(tree).length > 1 ? tree : null, zoom, rev: ++this.arrRev };
    }
    const at = plan.focused ? this.panes.get(plan.focused) : undefined;
    if (at) this.setFocus(at);
    if (this.opts.resume === false && type.length) { this.log(`restore: resuming Claude Code sessions is turned off; ${type.length} pane(s) come back as plain terminals`); type.length = 0; }
    this.log(`restored ${this.panes.size} pane(s) in ${this.tabs.size} tab(s) and ${this.workspaces.size} workspace(s); ${type.length} resume a Claude Code session`);
    void this.typeResumes(type);
    return this.panes.size;
  }

  /**
   * Type each resume line once its shell has drawn its prompt. Every shell started at once, so they all get ready
   * together; the lines go in the layout's order, at least `resumeGapMs` apart (the first at once), and each Enter
   * follows its own line without holding up the next pane (revision 15; before, each pane waited for the one before).
   */
  private async typeResumes(list: { p: Pane; command: string }[]): Promise<void> {
    const gap = this.opts.resumeGapMs ?? RESUME_GAP_MS;
    const until = Date.now() + RESTORE_SHELL_WAIT_MS; // one wait for all of them
    let lastAt = 0;
    for (const { p, command } of list) {
      try {
        while (Date.now() < until && !p.exited && !(p.outAt && Date.now() - p.outAt >= RESTORE_QUIET_MS)) await Bun.sleep(25);
        const wait = lastAt + gap - Date.now();
        if (lastAt && wait > 0) await Bun.sleep(wait);
        if (p.exited || this.frozen) continue;
        // The line is letters, digits, dashes and dots only (resumeCommand), and it goes through the same guard as
        // every key the host writes for someone else: nothing while the pane shows a question.
        this.guardedWrite(p, 'prompt', command);
        lastAt = Date.now();
        this.log(`restore: ${p.id} (${p.name || p.label || 'a plain terminal'}): typed ${command}`);
        setTimeout(() => {
          try { if (!p.exited && !this.frozen) this.guardedWrite(p, 'prompt', '\r'); } catch (e) { this.log(`restore: ${p.id}: Enter after the resume line was not typed (${(e as Error).message})`); }
        }, 150);
      } catch (e) { this.log(`restore: ${p.id}: the resume line was not typed (${(e as Error).message}); it is tried again at the next start`); }
    }
  }

  // ---------- panes: starting, output, the end ----------

  /** `fixed` is the host's own (a restore): the pane's old id, its tab, and how it was first started. Never from a client. */
  spawn(a: { argv: string[]; cwd: string; name?: string; label?: string; agent?: string; tab?: string; tab_label?: string; workspace?: string; new_workspace?: boolean; workspace_label?: string; env?: Record<string, string>; cols?: number; rows?: number; session?: string; temp?: boolean; beside?: string; dir?: string }, fixed?: { id: string; tab: string; kind: PaneKind }): Pane {
    if (!Array.isArray(a.argv) || !a.argv.length || a.argv.some((x) => typeof x !== 'string')) throw new Error('argv must be a list of strings');
    if (!a.cwd || !existsSync(a.cwd) || !statSync(a.cwd).isDirectory()) throw new Error(`no such folder: ${a.cwd}`);
    const id = fixed?.id ?? 'p' + ++this.n.pane;
    const hookLog = join(this.paths.hooks, `${id}-${this.gen}.jsonl`);
    writeFileSync(hookLog, '');
    // `claude` typed in the pane is ShiftBoss's shim (shell.ts): the real one, with the recording hooks added.
    const extra = cleanPaneEnv(a.env);
    if (typeof extra === 'string') throw new Error(extra);
    const base = paneEnv({ ...missingDesktopVars(process.env), ...process.env }, extra);
    // The program ShiftBoss itself starts is looked up without the shim folder: it already carries its own flags.
    const lookup = pathWithout(base.PATH ?? base.Path ?? '', this.paths.bin);
    const exe = Bun.which(a.argv[0], { PATH: lookup, cwd: a.cwd }) ?? (existsSync(a.argv[0]) ? a.argv[0] : null);
    if (!exe) throw new Error(`${a.argv[0]} is not installed or not on PATH`);
    const cols = Math.max(20, Math.min(500, a.cols ?? 120)), rows = Math.max(5, Math.min(200, a.rows ?? 40));
    const shell = a.agent !== 'claude';
    const kind: PaneKind = fixed?.kind ?? (shell ? 'shell' : 'claude');
    // A new tab's name is what the caller says (`tab_label`; '' is a tab without a name, which shows its number: a
    // plain terminal opened without one). A caller that says nothing gets the pane's label, as before: a session
    // ShiftBoss starts names its tab.
    const tab = (fixed && this.tabs.get(fixed.tab)) || (a.temp === true ? this.tempTab(a.workspace) : this.place(a, typeof a.tab_label === 'string' ? cleanLine(a.tab_label, 80) : cleanLine(a.label ?? a.name ?? id, 80)));
    // Who it is, set last: nothing a caller gives changes it (revision 13).
    const env = { ...base, ...shimEnv(base, this.paths.bin, process.platform, selfBinDir()), ...paneIdentity({ pane: id, tab: tab.id, workspace: tab.ws, hookLog, terminal: nameOfDir(this.dir) ?? undefined }) };
    const screen = new Screen(cols, rows);
    const pane = {} as Pane;
    let proc: Subprocess;
    try {
      proc = Bun.spawn([exe, ...a.argv.slice(1)], {
        cwd: a.cwd, env,
        terminal: { cols, rows, data: (_t, d) => this.output(pane, d) },
      });
    } catch (e) { this.dropEmptyTabs(); throw e; }
    const at = a.argv.indexOf('--model');
    Object.assign(pane, {
      id, tab: tab.id, name: a.name ?? '', label: a.label ?? a.name ?? '', cwd: a.cwd, argv: a.argv, agent: shell ? 'shell' : 'claude', kind, shell,
      model: !shell && at > 0 ? knownModel(a.argv[at + 1]) : null,
      proc, screen, hookLog, hookPos: 0, last: null, session: a.session ?? null, seenAt: Date.now(), created: new Date().toISOString(),
      attached: new Set<Client>(), exited: false, outVer: 0,
      ...(typeof a.beside === 'string' && (a.dir === 'right' || a.dir === 'down') && this.panes.get(a.beside)?.tab === tab.id ? { place: { beside: a.beside, dir: a.dir } } : {}),
    } satisfies Pane);
    // Answer the program's terminal queries (cursor position, device attributes, the keyboard protocol flags) only
    // while nobody is attached: an attached terminal answers them itself.
    screen.reply = (s) => { if (!pane.attached.size && !pane.exited) proc.terminal?.write(s); };
    this.panes.set(id, pane);
    this.touch();
    this.lookSoon(0);
    proc.exited.then((code) => this.exited(pane, code));
    this.log(`started ${id} (${pane.name || a.argv[0]}) in ${a.cwd}`);
    return pane;
  }

  /** Text the host itself shows in a pane (a note), as if the pane had printed it. It never reaches the program. */
  private show(p: Pane, text: string): void { this.output(p, new TextEncoder().encode(text)); }

  private output(p: Pane, d: Uint8Array): void {
    p.outAt = Date.now();
    p.outVer++;
    p.screen.write(d);
    this.lookSoon(CHANGE_LOOK_MS);
    if (p.attached.size) {
      let b64: string | null = null;
      for (const c of p.attached) {
        if (c.binary || c.behind) this.sendData(c, d);
        else { this.send(c, { ev: 'data', b64: b64 ??= Buffer.from(d).toString('base64') }); if (c.sock.writableLength > BEHIND_BYTES) { c.behind = true; c.sock.once('drain', () => this.catchUp(c)); } }
      }
    }
  }

  private exited(p: Pane, code: number | null): void {
    // Windows ends console programs this way at a console close or sign-out: the pane is kept in what is saved for a
    // while (the host is probably about to end too), as is everything that ends meanwhile.
    if (interruptedExit(code)) this.holdLayout(INTERRUPTED_HOLD_MS, `${p.id} was interrupted (STATUS_CONTROL_C_EXIT)`);
    if (this.sessionEnding()) this.holdLayout(SESSION_END_HOLD_MS, 'the computer\'s session is ending (sign-out or shutdown)');
    p.exited = true;
    for (const c of p.attached) { this.send(c, { ev: 'exit', code }); c.attachedTo = null; }
    p.attached.clear();
    try { p.proc.terminal?.close(); } catch { /* already closed */ }
    this.panes.delete(p.id);
    if (this.focused === p.id) this.focused = null;
    rmSync(p.hookLog, { force: true });
    this.dropEmptyTabs();
    this.touch(); // the person closed it or its shell exited: it does not come back (unless the host is stopping)
    this.lookSoon(0);
    this.log(`${p.id} (${p.name || p.argv[0]}) ended with ${code}`);
  }

  private kill(p: Pane): void {
    try { p.proc.terminal?.close(); } catch { /* gone */ }
    // Windows (stage 6): the pane's whole tree, while its first process still holds it together (killing that one
    // alone leaves Claude Code and its tools running with no window). Never waited on for more than 3 s.
    if (process.platform === 'win32') { try { Bun.spawnSync(treeKillCommand(p.proc.pid), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 3000, windowsHide: true }); } catch { /* gone, or no taskkill */ } }
    try { p.proc.kill('SIGHUP'); } catch { /* gone */ }
    const t = setTimeout(() => { try { if (!p.exited) p.proc.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
    p.proc.exited.finally(() => clearTimeout(t));
  }

  /** New hook events since the last look. */
  private readHooks(p: Pane): void {
    let fd: number | null = null;
    try {
      const size = statSync(p.hookLog).size;
      if (size < p.hookPos) p.hookPos = 0;
      if (size === p.hookPos) return;
      fd = openSync(p.hookLog, 'r');
      const buf = Buffer.alloc(Math.min(size - p.hookPos, HOOK_LOG_MAX));
      const n = readSync(fd, buf, 0, buf.length, p.hookPos);
      const text = buf.subarray(0, n).toString('utf8');
      const cut = text.lastIndexOf('\n');
      if (cut < 0) return; // wait for the end of the line
      p.hookPos += Buffer.byteLength(text.slice(0, cut + 1));
      for (const e of parseHookLines(text.slice(0, cut + 1))) {
        if (e.event === SHIM_START) { if (p.shell && e.pid && e.pid > 1) p.claudePid = e.pid; continue; }
        if (e.event === SHIM_EXIT) { if (p.shell) this.claudeEnded(p, 'Claude Code returned'); continue; }
        if (p.shell) {
          // A plain terminal: Claude Code started in it by hand is a session for as long as it runs.
          if (sessionOver(e)) { this.claudeEnded(p, `the session ended (${e.reason ?? 'no reason given'})`); continue; }
          if (e.session && e.event !== 'SessionEnd') this.claudeStarted(p, e);
        }
        if (e.session) { p.session = e.session; p.resume = null; }
        if (e.event === 'SessionStart' && e.model) p.model = knownModel(e.model) ?? p.model;
        // A Notification that is not about permission (idle reminder) does not replace what Claude is doing.
        if (e.event === 'Notification' && e.kind !== 'permission_prompt') continue;
        p.last = e;
      }
      if (p.hookPos > HOOK_LOG_MAX) { truncateSync(p.hookLog, 0); p.hookPos = 0; }
    } catch { /* the log is gone or busy: try next time */ } finally { if (fd !== null) closeSync(fd); }
  }

  /** Claude Code runs in this plain terminal: from now on the pane is a session, under a name of its own. */
  private claudeStarted(p: Pane, e: HookEvent): void {
    // Where it was started is where `claude --resume` finds it again; later events carry wherever it has gone since.
    if (e.event === 'SessionStart' && (!e.source || e.source === 'startup' || e.source === 'resume') && e.cwd && isDir(e.cwd)) p.sessionCwd = e.cwd;
    if (p.agent === 'claude') return;
    p.agent = 'claude';
    p.away = undefined; // another session runs here now: the one kept for the folder that was gone is not this pane's any more
    const others = [...this.panes.values()].filter((x) => x !== p).map((x) => x.name).filter(Boolean);
    // The pane's own name when it has one; else one made from its label, its tab's name or its folder's. Never a
    // name another pane has.
    if (!p.name || others.includes(p.name)) p.name = sessionName(p.name || p.label || this.tabs.get(p.tab)?.label || folderLabel(this.folderOf(p)), others);
    this.log(`${p.id} runs Claude Code, ${p.resume ? 'resumed after a restart' : 'started by hand'}: session ${p.name}`);
  }

  /** Claude Code in a plain terminal is gone: the pane is a plain terminal again. It keeps its name for the next time. */
  private claudeEnded(p: Pane, why: string): void {
    p.claudePid = undefined;
    // It ran and is gone without ever reporting a session: the resume did not work, so it is not tried again.
    if (p.resume) { this.log(`restore: ${p.id}: Claude Code ended without resuming ${p.resume.session} (${why})`); p.resume = null; }
    if (p.agent !== 'claude') return;
    p.agent = 'shell'; p.session = null; p.last = null; p.model = null; p.escAt = undefined; p.sessionCwd = undefined;
    this.log(`${p.id} (${p.name}) is a plain terminal again: ${why}`);
  }

  /**
   * Once a second: read every pane's hook log, so Claude Code started by hand is noticed (and noticed gone), and a
   * session id that changed (/clear) reaches the layout, with nobody asking. A Claude Code that was killed writes no
   * SessionEnd; its process being gone says it.
   */
  private poll(): void {
    if (this.sessionEnding()) this.holdLayout(SESSION_END_HOLD_MS, 'the computer\'s session is ending (sign-out or shutdown)');
    for (const p of this.panes.values()) {
      if (p.exited) continue;
      try {
        this.readHooks(p);
        if (!p.shell) continue;
        if (p.claudePid && !pidAlive(p.claudePid)) this.claudeEnded(p, 'its process is gone');
        this.lookAtFolder(p);
      } catch { /* the pane is going away */ }
    }
    this.saveSoonIfChanged();
    this.lookNow(); // a working or permission hook grows old, a folder changed: watchers hear of it within a second
  }

  /** The poll found a new folder, session or name: the layout follows. Comparing is cheap; writing is debounced. */
  private saveSoonIfChanged(): void {
    if (this.frozen || this.saveTimer) return;
    try { if (layoutText(this.layoutNow(), '') !== this.saved) this.touch(); } catch { /* next time */ }
  }

  /**
   * Where a plain terminal's shell is now: its workspace is named after that folder, and the pane comes back there
   * after a restart. Linux reads /proc; macOS asks lsof, every few seconds, never waiting for it; Windows has no
   * cheap way, so the folder it started in stands. A pane whose program is Claude Code itself is not followed.
   */
  private lookAtFolder(p: Pane): void {
    if (process.platform === 'linux') {
      const cwd = readlinkSync(`/proc/${p.proc.pid}/cwd`);
      if (cwd !== p.cwdNow && isDir(cwd)) p.cwdNow = cwd;
    } else if (process.platform === 'darwin' && !p.cwdBusy && Date.now() - (p.cwdAt ?? 0) >= 3000) {
      p.cwdBusy = true;
      const done = () => { p.cwdBusy = false; p.cwdAt = Date.now(); };
      try {
        const proc = Bun.spawn(['lsof', '-a', '-p', String(p.proc.pid), '-d', 'cwd', '-Fn'], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', windowsHide: true });
        const t = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } }, 2000);
        new Response(proc.stdout).text().then((out) => { const cwd = parseLsofCwd(out); if (cwd && !p.exited && cwd !== p.cwdNow && isDir(cwd)) p.cwdNow = cwd; }, () => {}).finally(() => { clearTimeout(t); done(); });
      } catch { done(); }
    }
  }

  status(p: Pane): PaneStatus {
    this.readHooks(p);
    return this.statusAsKnown(p);
  }

  /** The status from the hook events read so far and the screen, read again only when it changed since (`outVer`). */
  private statusAsKnown(p: Pane): PaneStatus {
    if (p.read?.ver !== p.outVer) p.read = { ver: p.outVer, r: readScreen(p.screen.lines().join('\n'), p.screen.title) };
    const now = Date.now();
    const raw = paneStatus({ screen: '', read: p.read.r, last: p.last, seenAt: p.seenAt, now, escAt: p.escAt });
    if (p.agent !== 'claude') { p.statusMem = undefined; return raw; }
    // Stage 6: settled as the other app does (status.ts settleStatus): held through Claude Code's own screens, working
    // for 0.3 s more, done when a turn ended while nobody looked.
    const s = settleStatus(raw, { now, seenAt: p.seenAt, looked: lookers(p) > 0, hold: p.read.r.signals.hold }, p.statusMem ?? {});
    p.statusMem = s.mem;
    if (s.status === 'working' && raw !== 'working') this.lookSoon(IDLE_HOLD_MS); // told again once the hold is over
    return s.status;
  }

  // ---------- revision 11: telling watchers that the list changed ----------

  private watched(): boolean { for (const c of this.clients) if (c.watching && c.authed) return true; return false; }

  /**
   * What `list` answers, as far as a watcher cares: the panes (where they are, their names, what runs in them, their
   * status and who looks), the tabs and the workspaces in their order. A title counts by its words only (Claude Code
   * animates the glyph in front). A pane's size is left out: it changes when a view resizes it, and that view knows.
   */
  private listKey(): string {
    const panes = [...this.panes.values()].filter((p) => !p.exited).map((p) => [p.id, p.tab, p.name, p.label, this.folderOf(p), p.agent, this.statusAsKnown(p), p.kind,
      p.model, p.session, p.screen.title.replace(/^[^\p{L}\p{N}]+/u, '').trim(), this.focused === p.id, lookers(p)]);
    return JSON.stringify([panes, [...this.tabs.values()].map((t) => [t.id, t.ws, t.number, t.label, t.arr?.rev ?? 0]), [...this.workspaces.values()].map((w) => [w.id, w.label])]);
  }

  /** Look within `ms` (an earlier look already due stays). Nothing while nobody watches. */
  private lookSoon(ms: number): void {
    if (this.stopping || !this.watched()) return;
    const due = Date.now() + ms;
    if (this.lookTimer && this.lookDue <= due) return;
    if (this.lookTimer) clearTimeout(this.lookTimer);
    this.lookDue = due;
    this.lookTimer = setTimeout(() => { this.lookTimer = null; this.lookNow(); }, ms);
  }

  /** Tell every watcher `changed` when the list differs from what they were last told. Never throws. */
  private lookNow(): void {
    if (this.stopping || !this.watched()) return;
    try {
      const key = this.listKey();
      if (key === this.shownKey) return;
      this.shownKey = key;
      for (const c of this.clients) if (c.watching && c.authed) this.send(c, { ev: 'changed' });
    } catch (e) { this.log('could not tell watchers: ' + (e as Error).message); }
  }

  /** Write keys for the server, through the guard, against the screen as it is right now. */
  private guardedWrite(p: Pane, action: 'prompt' | 'interrupt' | 'close', bytes: string): void {
    const no = refuseKeys(this.status(p), action);
    if (no) throw Object.assign(no, { code: no instanceof PaneBlockedError ? 'blocked' : 'working' });
    p.proc.terminal?.write(bytes);
  }

  async prompt(p: Pane, text: string): Promise<void> {
    const body = promptBytes(text, p.screen.bracketedPaste);
    this.guardedWrite(p, 'prompt', body);
    await Bun.sleep(Math.min(600, 120 + Math.floor(body.length / 50)));
    this.guardedWrite(p, 'prompt', '\r'); // checked again: Enter on a question that appeared meanwhile would answer it
  }

  /**
   * A person's answer to the prompt on a pane (server: Engine.answerNeed, from the dashboard). `expect` is
   * the prompt they answered, as the server read it. Read the screen again now, with the same rules: unless it shows
   * that very prompt (same question, detail and choices, read with confidence, one choice only), nothing is typed
   * and the reply says why (code 'changed'). Then only the option's number is typed: Claude Code picks a numbered
   * option on its digit, with no Enter (a stray Enter could answer the next prompt). Words go with a refusal only
   * once the prompt is gone and Claude waits for input, as a prompt through the usual guard; with a question's
   * free-text row they are typed into that row (one clean line) and Enter sends them, each step after another read.
   */
  async choose(p: Pane, m: { expect?: unknown; n?: unknown; text?: unknown }): Promise<{ typed: boolean; text: boolean }> {
    const before = p.choosing;
    let done!: () => void;
    p.choosing = new Promise<void>((r) => { done = r; });
    try {
      await before;
      return await this.chooseNow(p, m);
    } finally { done(); }
  }

  private async chooseNow(p: Pane, m: { expect?: unknown; n?: unknown; text?: unknown }): Promise<{ typed: boolean; text: boolean }> {
    const no = (why: string, code = 'changed') => Object.assign(new Error(why), { code });
    const read = () => readPrompt(p.screen.lines().join('\n'));
    if (p.exited || p.agent !== 'claude') throw no('no Claude Code session runs in that pane');
    const want = m.expect as ScreenPrompt | undefined;
    const n = Number(m.n), text = answerText(m.text);
    const now = read();
    if (!now || !now.sure || now.multi) throw no('the pane does not show a prompt that can be answered from here');
    let same = false;
    try { same = !!want && promptKey(want) === promptKey(now); } catch { same = false; }
    if (!same) throw no('the prompt on the screen is not the one that was answered');
    if (this.status(p) !== 'blocked') throw no('the pane is not waiting on that prompt');
    const c = now.choices.find((x) => x.n === n);
    if (!c) throw no('that is not one of its options', 'bad');
    if (c.input && !text) throw no('that option needs the words to type', 'bad');
    if (text && !c.input && c.kind !== 'deny') throw no('words go only with a refusal or the free-text row', 'bad');
    // "Chat about this" is never an answer (it is not among the choices read); a question's digit is checked against
    // the choices, so a number past them is never typed.
    const key = (ch: string) => (p.screen.kitty & 8 ? `\x1b[${ch.charCodeAt(0)}u` : ch);
    const write = (b: string) => p.proc.terminal?.write(b);
    write(key(String(n)));
    if (c.input) {
      // The digit only moved to the row that takes words (a question's "Type something.", a plan's "Tell Claude what
      // to change"). The same prompt still on screen, with the pointer on that very row? Then the words; the same
      // prompt still there? Then Enter. Anything else: nothing more is typed.
      const still = async (onRow: boolean) => {
        await Bun.sleep(250);
        const r = read();
        return !!r && r.type === now.type && r.question === now.question && r.choices.length === now.choices.length && (!onRow || r.focus === n);
      };
      if (!(await still(true))) return { typed: true, text: false };
      write(text);
      if (!(await still(false))) return { typed: true, text: false };
      write('\r');
      return { typed: true, text: true };
    }
    if (!text) return { typed: true, text: false };
    for (let i = 0; i < 30; i++) {
      await Bun.sleep(200);
      if (p.exited) break;
      if (this.status(p) !== 'blocked' && screenSignals(p.screen.lines().join('\n')).ready) {
        await this.prompt(p, text); // guarded: refused if another prompt came up meanwhile
        return { typed: true, text: true };
      }
    }
    return { typed: true, text: false };
  }

  /**
   * A person's answers to Claude's question form (revision 10; server: Engine.answerForm). `questions` is
   * the form as the server knows it (from the transcript), `answers` one entry per question. Checked whole first (the
   * same rules as the server, form.ts); then typed page by page, the screen read again before every key, and the first
   * thing that is not as expected stops it: nothing more is typed. Per page:
   *  - one choice: its digit (Claude Code takes it and shows the next page); the free-text row: its digit (it only
   *    moves there), the pointer on that row? the words, the same page? Enter;
   *  - multi-select: each digit picked (a digit toggles its box), the boxes exactly those? With the free-text row: ↓
   *    one row at a time to it, the words (they tick it), checked again. Then ↓ one row at a time, the pointer checked
   *    after each, until it is on Submit/Next (one more would be "Chat about this", which ends the form unanswered),
   *    then Enter;
   *  - "Review your answers": `1` (Submit answers), only when it lists exactly these answers.
   * The reply says how many pages were answered; an error says where it stopped (code 'changed') or why it never
   * started ('changed' when the first page is not on screen, 'bad' for answers that do not fit the form).
   */
  async form(p: Pane, m: { questions?: unknown; answers?: unknown }): Promise<{ pages: number; sent: boolean }> {
    const before = p.choosing;
    let done!: () => void;
    p.choosing = new Promise<void>((r) => { done = r; });
    try {
      await before;
      return await this.formNow(p, m);
    } finally { done(); }
  }

  private async formNow(p: Pane, m: { questions?: unknown; answers?: unknown }): Promise<{ pages: number; sent: boolean }> {
    const no = (why: string, code = 'changed') => Object.assign(new Error(why), { code });
    if (p.exited || p.agent !== 'claude') throw no('no Claude Code session runs in that pane');
    const form = readForm(m.questions);
    const answers = readFormAnswers(m.answers);
    if (!form || !answers) throw no('that is not a question form with answers', 'bad');
    const bad = checkFormAnswers(form, answers);
    if (bad) throw no(bad, 'bad');
    const read = () => readFormPage(p.screen.lines().join('\n'));
    const key = (ch: string) => (p.screen.kitty & 8 ? `\x1b[${ch.charCodeAt(0)}u` : ch);
    // Every key goes only into the pane still waiting on the form (Claude Code's own question counts as blocked).
    const write = (b: string) => {
      if (p.exited || this.status(p) !== 'blocked') throw no('the pane is not waiting on the form any more');
      p.proc.terminal?.write(b);
    };
    const DOWN = '\x1b[B';
    /** The screen once Claude Code redrew after a key: changed from `was`, then the same for 150 ms (a frame drawn in
     *  parts is never read half way), or as it is after `ms`. */
    const settle = async (was: string, ms = 2000) => {
      const end = Date.now() + ms;
      await Bun.sleep(100);
      let last = p.screen.lines().join('\n'), since = Date.now();
      while (Date.now() < end) {
        await Bun.sleep(50);
        const s = p.screen.lines().join('\n');
        if (s !== last) { last = s; since = Date.now(); continue; }
        if (s !== was && Date.now() - since >= 150) break;
      }
      return read();
    };
    const screen = () => p.screen.lines().join('\n');
    let pages = 0;
    const stop = (why: string) => no(pages ? `stopped at question ${pages + 1}: ${why}; question${pages > 1 ? 's' : ''} 1${pages > 1 ? '–' + pages : ''} had been answered` : why);
    if (this.status(p) !== 'blocked') throw no('the pane is not waiting on the form');
    let page = read();
    for (const a of inOrder(answers)) {
      const q = form[a.question - 1];
      if (!isPageOf(page, q)) throw stop('the form on the screen is not the one that was answered');
      const other = q.options.find((o) => o.kind === 'other')!;
      if (!q.multi) {
        const n = a.options[0];
        let was = screen();
        write(key(String(n)));
        if (n === other.n) {
          // The digit only moved to the free-text row.
          page = await settle(was);
          if (!isPageOf(page, q) || page.focus !== n) throw stop('the pointer is not on the row for your own words');
          was = screen();
          write(a.text!);
          page = await settle(was);
          if (!isPageOf(page, q, a.text) || page.focus !== n) throw stop('the words did not show in their row');
          was = screen();
          write('\r');
        }
        pages++;
        page = await settle(was);
        continue;
      }
      // A multi-select: a fresh page, nothing ticked, the pointer on the first row.
      if (tickedOn(page).length || page.focus !== 1) throw stop('the page is not as Claude Code first shows it');
      const digits = a.options.filter((n) => n !== other.n).sort((x, y) => x - y);
      const want: number[] = [];
      for (const n of digits) {
        const was = screen();
        write(key(String(n)));
        want.push(n);
        page = await settle(was);
        if (!isPageOf(page, q) || tickedOn(page).join(',') !== want.join(',') || page.focus !== 1) throw stop('the boxes ticked are not the ones picked');
      }
      let focus = 1;
      const down = async (typed?: string) => {
        const was = screen();
        write(DOWN);
        page = await settle(was);
        const next = focus < q.options.length ? focus + 1 : 'submit';
        if (!isPageOf(page, q, typed) || page.focus !== next) throw stop('the pointer did not move one row down');
        if (typeof next === 'number') focus = next;
        return next;
      };
      let typed: string | undefined;
      if (a.options.includes(other.n)) {
        while (focus < other.n) await down();
        const was = screen();
        write(a.text!);
        typed = a.text!;
        want.push(other.n);
        page = await settle(was);
        if (!isPageOf(page, q, typed) || page.focus !== other.n || tickedOn(page).join(',') !== want.join(',')) throw stop('the words did not show in their row');
      }
      if (tickedOn(page!).join(',') !== want.join(',')) throw stop('the boxes ticked are not the ones picked');
      for (let guard = 0; ; guard++) {
        if (guard > q.options.length) throw stop('the Submit row was not reached');
        if ((await down(typed)) === 'submit') break;
      }
      const was = screen();
      write('\r');
      pages++;
      page = await settle(was);
    }
    if (!hasReview(form)) return { pages, sent: true };
    if (!reviewLists(page, form, answers)) throw no(`all ${pages} questions were answered, but the page that sends them does not list those answers: nothing was sent`);
    write(key('1'));
    return { pages, sent: true };
  }

  info(p: Pane) {
    return {
      pane_id: p.id, tab_id: p.tab, workspace_id: this.wsOf(p), name: p.name, label: p.label, cwd: p.cwd, cwd_now: this.folderOf(p), agent: p.agent, status: this.status(p),
      kind: p.kind, model: p.model, session: p.session, title: p.screen.title, focused: this.focused === p.id, cols: p.screen.cols, rows: p.screen.rows,
      pid: p.proc.pid, created: p.created, attached: lookers(p), modes: p.screen.modes, ...(p.place ? { place: p.place } : {}), ...(p.typedAt ? { typed_at: p.typedAt } : {}),
    };
  }

  // ---------- connections ----------

  private hello() { return { protocol: PROTOCOL, pid: process.pid, version: pkg.version, revision: HOST_REVISION }; }

  private send(c: Client, m: unknown): void {
    if (!c.sock.destroyed) c.sock.write(JSON.stringify(m) + '\n');
  }

  /**
   * A pane's output to one client: a binary frame when it asked for them, else base64 in JSON. Revision 15: a client
   * that does not read fast enough (a view over a slow remote desktop) is not sent a growing backlog: once its socket
   * holds BEHIND_BYTES unsent, its output is dropped, and when the socket drains it gets the screen as it is now
   * (`catchUp`). Replies to its requests are never dropped.
   */
  private sendData(c: Client, d: Uint8Array): void {
    if (c.sock.destroyed || c.behind) return;
    if (c.binary) c.sock.write(dataFrame(d));
    else this.send(c, { ev: 'data', b64: Buffer.from(d).toString('base64') });
    if (c.sock.writableLength > BEHIND_BYTES) {
      c.behind = true;
      c.sock.once('drain', () => this.catchUp(c));
    }
  }

  /** A client that fell behind has drained: the pane's screen as it is now, in place of what it missed. */
  private catchUp(c: Client): void {
    c.behind = false;
    const p = c.attachedTo;
    if (!p || p.exited || c.sock.destroyed) return;
    // CAN ends whatever sequence the dropped output had cut in half; then the main screen, the modes and the screen.
    this.sendData(c, Buffer.from('\x18\x1b[?1049l' + p.screen.modeReplay() + p.screen.repaint()));
  }

  private accept(sock: Socket): void {
    const c: Client = { sock, authed: false, attachedTo: null };
    this.clients.add(c);
    const r = new LineReader(async (m) => {
      try {
        const result = await this.handle(c, m);
        if (typeof m.id === 'number') this.send(c, { re: m.id, ok: true, result });
      } catch (e) {
        if (typeof m.id === 'number') this.send(c, { re: m.id, ok: false, error: (e as Error).message, code: (e as any).code ?? 'error' });
        if (!c.authed) sock.destroy();
      }
    });
    sock.on('data', (d) => r.push(d));
    const gone = () => { this.clients.delete(c); if (c.attachedTo) { c.attachedTo.attached.delete(c); c.attachedTo = null; } };
    sock.on('close', gone); sock.on('error', gone);
  }

  private async handle(c: Client, m: any): Promise<unknown> {
    try { return await this.run(c, m); } finally {
      if (c.authed && LAYOUT_OPS.has(m?.op)) this.touch();
      // Anything but a read may change what list answers (a focus, an attach, a pane seen): watchers hear of it now.
      if (c.authed && !READ_OPS.has(m?.op)) this.lookSoon(0);
    }
  }

  private async run(c: Client, m: any): Promise<unknown> {
    // A request that slips in while the host is stopping must not start a pane that dies a moment later.
    if (this.stopping) throw Object.assign(new Error('the terminal host is stopping'), { code: 'stopping' });
    if (!c.authed) {
      if (m.op !== 'hello' || !tokenMatches(m.token, this.token)) throw Object.assign(new Error('bad token'), { code: 'auth' });
      c.authed = true;
      c.binary = m.binary === true;
      return c.binary ? { ...this.hello(), binary: true } : this.hello();
    }
    switch (m.op) {
      case 'hello': return this.hello();
      // Revision 11: this connection is told `{ev: 'changed'}` whenever what `list` answers would differ, so it lists
      // then instead of every second. `on: false` stops it.
      case 'watch': {
        const was = this.watched();
        c.watching = m.on !== false;
        if (!was && c.watching) this.shownKey = this.listKey();
        return { watching: !!c.watching };
      }
      case 'list': {
        const panes = [...this.panes.values()].map((p) => this.info(p)); // first: reading a pane's hooks may change what it is
        const tabs = [...this.tabs.values()], ws = this.wsPanes();
        const at = this.focused ? this.panes.get(this.focused) : undefined;
        return {
          workspaces: [...this.workspaces.values()].map((w, i) => ({ workspace_id: w.id, number: i + 1, ...workspaceLabel(w, tabs, ws), folder: workspaceFolder(w.id, tabs, ws), focused: !!at && this.wsOf(at) === w.id, ...(w.tab && this.tabs.get(w.tab)?.ws === w.id ? { active_tab: w.tab } : {}) })),
          tabs: tabs.map((t) => ({ tab_id: t.id, workspace_id: t.ws, number: t.number, label: t.label, pane_count: ws.filter((p) => p.tab === t.id).length, focused: at?.tab === t.id, ...(t.temp ? { temp: true } : {}), ...(t.arr ? { arrangement: t.arr } : {}), ...(t.focus && this.panes.get(t.focus)?.tab === t.id ? { focus_pane: t.focus } : {}) })),
          panes,
          ...(this.showAsk && this.panes.has(this.showAsk.pane_id) ? { show: this.showAsk } : {}),
        };
      }
      case 'spawn': return this.info(this.spawn(m));
      // Revision 13: a script asks the view to show this pane (shiftboss pane focus). The view acts on each ask once.
      case 'show': { const p = this.find(m.pane); this.showAsk = { pane_id: p.id, seq: (this.showAsk?.seq ?? 0) + 1 }; this.setFocus(p); return { seq: this.showAsk.seq }; }
      // Revision 14: a tab's arrangement. The view says what it draws (`arrange`); a script changes it (`zoom`,
      // `layout_resize`, `swap`) and an open view takes the change. Nothing here reaches a pane's program.
      case 'arrange': {
        const t = this.tab(m.tab);
        const ids = this.tabPaneIds(t.id);
        const tree = m.tree === null ? null : parseTree(m.tree);
        const zoom = typeof m.zoom === 'string' && ids.includes(m.zoom) && ids.length > 1 ? m.zoom : null;
        t.arr = { tree: tree ? treeFor(tree, ids, this.hints()) : null, zoom, rev: ++this.arrRev };
        return { rev: t.arr.rev };
      }
      case 'zoom': {
        const p = this.find(m.pane), t = this.tab(p.tab), ids = this.tabPaneIds(t.id);
        const mode = m.mode === 'on' || m.mode === 'off' ? m.mode : 'toggle';
        const zoom = zoomAfter(t.arr?.zoom ?? null, p.id, mode, ids.length);
        t.arr = { tree: t.arr?.tree ?? null, zoom, rev: ++this.arrRev };
        if (zoom) this.setFocus(p);
        return { zoomed: zoom === p.id, rev: t.arr.rev };
      }
      case 'layout_resize': {
        const p = this.find(m.pane), t = this.tab(p.tab), ids = this.tabPaneIds(t.id);
        if (!isSide(m.side)) throw new Error('side is left, right, up or down');
        const amount = m.amount === undefined ? undefined : Number(m.amount);
        if (amount !== undefined && !(amount > 0 && amount <= 1)) throw new Error('amount is a share of the area, more than 0 and at most 1');
        const before = treeFor(t.arr?.tree, ids, this.hints());
        const after = before && resizeBy(before, p.id, m.side, amount);
        const changed = !!after && JSON.stringify(after) !== JSON.stringify(before);
        if (changed) t.arr = { tree: after, zoom: null, rev: ++this.arrRev };
        return { changed };
      }
      case 'swap': {
        const p = this.find(m.pane), o = this.find(m.with);
        if (p.tab !== o.tab) throw new Error(`${p.id} and ${o.id} are in different tabs`);
        const t = this.tab(p.tab), ids = this.tabPaneIds(t.id);
        const before = treeFor(t.arr?.tree, ids, this.hints());
        if (before && p.id !== o.id) t.arr = { tree: swapPanes(before, p.id, o.id), zoom: t.arr?.zoom ?? null, rev: ++this.arrRev };
        return { swapped: p.id !== o.id };
      }
      // Revision 14: the pane's scroll-back and the screen above the cursor's line are cleared, here and in every
      // view attached (as if the pane had printed it); the program is told nothing. On the alternate screen (a
      // full-screen program) nothing changes.
      case 'clear': {
        const p = this.find(m.pane);
        for (let i = 0; i < 25 && p.screen.midSequence; i++) await Bun.sleep(20); // never inside a sequence the program is writing
        const bytes = p.screen.midSequence ? null : p.screen.clearBytes();
        if (bytes) this.output(p, new TextEncoder().encode(bytes));
        return { cleared: !!bytes };
      }
      case 'read': {
        const p = this.find(m.pane);
        return { text: m.source === 'screen' ? p.screen.lines().join('\n').replace(/\n+$/, '') : p.screen.recent(Math.max(1, Math.min(5000, Number(m.lines) || 40))) };
      }
      case 'prompt': { const p = this.find(m.pane); await this.prompt(p, String(m.text ?? '')); return {}; }
      case 'choose': return await this.choose(this.find(m.pane), m);
      // Revision 10: a person's answers to Claude's question form, typed page by page (see form above).
      case 'form': return await this.form(this.find(m.pane), m);
      case 'key': {
        const p = this.find(m.pane);
        const k = keyBytes(String(m.key), p.screen.kitty);
        if (!k) throw new Error('unknown key ' + m.key);
        this.guardedWrite(p, 'interrupt', k);
        if (m.key === 'esc' || m.key === 'ctrl-c') p.escAt = Date.now();
        return {};
      }
      case 'close': {
        const p = this.find(m.pane);
        // Revision 13: `force` is the owner's own choice (a script of theirs): it ends a pane that works or waits.
        const no = m.force === true ? null : refuseKeys(this.status(p), 'close');
        if (no) throw Object.assign(no, { code: no instanceof PaneBlockedError ? 'blocked' : 'working' });
        this.kill(p);
        return {};
      }
      case 'rename': {
        const p = this.find(m.pane);
        if (typeof m.name === 'string') p.name = m.name.slice(0, 64);
        if (typeof m.label === 'string') p.label = m.label.slice(0, 64);
        return this.info(p);
      }
      // Revision 7: the order of the tabs in a workspace, and of the workspaces (dragged in the view). It is the order
      // of the layout, so it comes back after a restart; an unnamed tab shows its new number.
      case 'tab_move': {
        const t = this.tab(m.tab);
        const mine = [...this.tabs.values()].filter((x) => x.ws === t.ws).map((x) => x.id);
        const order = moveTo(mine, t.id, Number(m.index));
        let k = 0;
        const next = new Map<string, Tab>();
        for (const x of this.tabs.values()) { const y = x.ws === t.ws ? this.tabs.get(order[k++])! : x; next.set(y.id, y); }
        this.tabs = next;
        this.renumber();
        return { index: order.indexOf(t.id) };
      }
      case 'workspace_move': {
        const w = this.workspace(m.workspace);
        const order = moveTo([...this.workspaces.keys()], w.id, Number(m.index));
        this.workspaces = new Map(order.map((id) => [id, this.workspaces.get(id)!]));
        return { index: order.indexOf(w.id) };
      }
      case 'tab_rename': { const t = this.tab(m.tab); t.label = cleanLine(String(m.label ?? ''), 80); return {}; }
      case 'tab_close': { const t = this.tab(m.tab); return this.closeAll([...this.panes.values()].filter((p) => p.tab === t.id), m.force === true); }
      case 'workspace_rename': { const w = this.workspace(m.workspace); w.label = cleanLine(String(m.label ?? ''), 80); return {}; } // '' goes back to the folder's name
      case 'workspace_close': { const w = this.workspace(m.workspace); return this.closeAll([...this.panes.values()].filter((p) => this.wsOf(p) === w.id), m.force === true); }
      case 'move': {
        const p = this.find(m.pane);
        let t: Tab | undefined;
        if (m.tab) t = this.tab(m.tab);
        else {
          // A new tab: in the workspace that was named, in a new one, or where the pane already is.
          const ws = m.new_workspace === true ? this.newWorkspace(cleanLine(m.workspace_label, 80)) : m.workspace ? this.workspace(m.workspace) : this.workspaces.get(this.wsOf(p)) ?? this.newWorkspace();
          t = this.newTab(ws.id, cleanLine(String(m.label ?? p.name), 80));
        }
        p.tab = t.id; this.dropEmptyTabs();
        return { tab_id: t.id, workspace_id: t.ws };
      }
      case 'focus': { const p = this.find(m.pane); this.setFocus(p); p.seenAt = Date.now(); return { attached: lookers(p) }; }
      case 'resize': { const p = this.find(m.pane); this.resize(p, Number(m.cols), Number(m.rows)); return {}; }
      case 'attach': {
        const p = this.find(m.pane);
        if (c.attachedTo) c.attachedTo.attached.delete(c);
        c.attachedTo = p; c.hidden = false; c.behind = false; p.attached.add(c); p.seenAt = Date.now();
        // Revision 15: the full-screen view attaches every pane it shows and says which has the focus itself (`focus: false`).
        if (m.focus !== false) this.setFocus(p);
        // First the modes the program asked for before anyone was attached (how keys are sent, paste, focus, the
        // cursor): the attaching terminal must send Shift+Enter, arrows and pastes the way the program expects. Then
        // what is on screen now, in its colours (revision 11; before, plain text, and the program had to redraw).
        this.sendData(c, Buffer.from(p.screen.modeReplay() + p.screen.repaint()));
        const cols = Number(m.cols) || p.screen.cols, rows = Number(m.rows) || p.screen.rows;
        // A pane that has printed nothing yet has nothing to redraw: at its size already, it is left alone. A client
        // that says `redraw: false` (the full-screen view, revision 11) has the coloured screen already: at its size
        // the program is not made to draw it again.
        if (cols === p.screen.cols && rows === p.screen.rows && (!p.outAt || m.redraw === false)) { /* nothing to do */ }
        else if (cols === p.screen.cols && rows === p.screen.rows) {
          // Same size: one column narrower and back makes the program redraw. A size that arrives in between is the
          // newer wish and stays.
          this.resize(p, cols - 1, rows);
          const mine = p.sizeSeq;
          setTimeout(() => { if (p.sizeSeq === mine) this.resize(p, cols, rows); }, 60);
        }
        else this.resize(p, cols, rows);
        return this.info(p);
      }
      case 'input': { // the owner's keyboard while attached: never from the server
        const p = c.attachedTo;
        if (!p || p.exited) return {};
        const bytes = Buffer.from(String(m.b64 ?? ''), 'base64');
        p.proc.terminal?.write(bytes);
        p.seenAt = p.typedAt = Date.now();
        // A lone Esc (not the start of an arrow-key sequence) or Ctrl+C stops a turn.
        // Hook events are stamped when read, so read the ones already written before stamping the Esc.
        if (isInterruptKey(bytes)) { this.readHooks(p); p.escAt = Date.now(); }
        return {};
      }
      case 'attach_resize': { if (c.attachedTo) this.resize(c.attachedTo, Number(m.cols), Number(m.rows)); return {}; }
      // Revision 7: the view keeps a pane it does not show attached (going back to it is then instant), and says so.
      // A hidden one streams as before but is nobody looking: the server opens a window for it on focus, and the
      // pane's size is left alone. Shown again, the pane counts as seen, as on attach.
      case 'view': {
        const p = c.attachedTo;
        if (!p) return {};
        c.hidden = m.visible === false;
        if (!c.hidden) p.seenAt = Date.now();
        return { attached: lookers(p) };
      }
      case 'detach': { if (c.attachedTo) { c.attachedTo.attached.delete(c); c.attachedTo = null; } return {}; }
      case 'stop': {
        if (this.panes.size && !m.force) throw Object.assign(new Error(`${this.panes.size} pane${this.panes.size === 1 ? ' is' : 's are'} still open; stopping ends what runs in them (use --force). The tabs come back at the next start, and Claude Code sessions resume.`), { code: 'busy' });
        // The layout is written one last time and then left alone: the tabs come back with the next host. `forget`
        // stops without keeping them.
        const kept = m.forget === true ? 0 : this.panes.size;
        this.freeze(m.forget !== true);
        if (m.forget === true) { rmSync(this.paths.layout, { force: true }); rmSync(layoutHistoryDir(this.paths.layout), { recursive: true, force: true }); }
        this.closeDoor(c);
        setTimeout(async () => { await this.shutdown(); process.exit(0); }, 50);
        return { kept };
      }
      default: throw new Error('unknown op ' + m.op);
    }
  }

  private tab(ref: unknown): Tab {
    const t = this.tabs.get(String(ref ?? ''));
    if (!t) throw Object.assign(new Error('no tab ' + ref), { code: 'no_tab' });
    return t;
  }

  private workspace(ref: unknown): Workspace {
    const w = this.workspaces.get(String(ref ?? ''));
    if (!w) throw Object.assign(new Error('no workspace ' + ref), { code: 'no_workspace' });
    return w;
  }

  /**
   * End every pane of a tab or a workspace (the person closing it in the full-screen view). Refused while a Claude
   * Code session among them is working or waiting on a question, unless `force`; the error names the session.
   * Closing ends processes; it never sends a key, so it cannot answer a question.
   */
  private closeAll(panes: Pane[], force: boolean): { closed: number } {
    if (!force) {
      const no = closeRefusal(panes.map((p) => ({ id: p.id, name: p.name, label: p.label, agent: p.agent, status: this.status(p) })));
      if (no) throw Object.assign(new Error(no.message), { code: no.code });
    }
    for (const p of panes) this.kill(p);
    return { closed: panes.length };
  }

  private resize(p: Pane, cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
    cols = Math.max(20, Math.min(500, Math.floor(cols))); rows = Math.max(5, Math.min(200, Math.floor(rows)));
    p.sizeSeq = (p.sizeSeq ?? 0) + 1;
    p.screen.resize(cols, rows);
    p.outVer++;
    try { p.proc.terminal?.resize(cols, rows); } catch { /* gone */ }
  }
}

/**
 * host.log, appended to line by line; past HOST_LOG_MAX it starts over and the old one is kept as host.log.1 (stage 6:
 * before, it grew without end). Never throws.
 */
export function hostLogger(file: string, max = HOST_LOG_MAX): (s: string) => void {
  let size = 0;
  try { size = statSync(file).size; } catch { /* a new log */ }
  return (s: string) => {
    try {
      const line = `${new Date().toISOString()} ${s}\n`;
      if (size + line.length > max && size > 0) { renameSync(file, file + '.1'); size = 0; }
      appendFileSync(file, line, { mode: 0o600 });
      size += Buffer.byteLength(line);
    } catch { /* nowhere to write */ }
  };
}

/** The host's main: one per data folder. Returns when another host already answers there. */
export async function runHost(dir: string, opts: HostFlags = {}): Promise<void> {
  const info = readHostInfo(dir);
  if (info && info.pid !== process.pid && pidAlive(info.pid)) {
    console.log(`a terminal host (${info.pid}) already runs for ${dir}`);
    return;
  }
  ensureDir(dir);
  // The host writes its own log: on Windows it is started through WMI, with no output attached.
  const file = hostPaths(dir).log;
  const log = hostLogger(file);
  const host = new TerminalHost(dir, log, opts);
  process.on('uncaughtException', (e) => log('error: ' + ((e as Error)?.stack ?? e)));
  process.on('unhandledRejection', (e) => log('error: ' + ((e as Error)?.stack ?? e)));
  if (process.platform !== 'win32') process.on('SIGHUP', () => { /* the terminal that started us closed: keep running */ });
  // A signal is the computer shutting down or the service stopping, and the sessions are being ended at the same
  // moment: the layout is left exactly as it was last written, so nothing that ends now is forgotten.
  const stop = async () => { host.freeze(); log('stopping'); await host.shutdown(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  await host.listen();
  if (opts.restore !== false) { try { host.restore(); } catch (e) { log('restore failed: ' + ((e as Error)?.stack ?? e)); } }
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: host.ts <terminal folder> [--no-restore] [--no-resume] [--resume-gap=<ms>]'); process.exit(2); }
  await runHost(dir, readHostFlags(process.argv));
}
