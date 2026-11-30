// The one door to the terminal runtime. Everything outside server/terminal/ imports from here, never from a
// runtime's own file and never by running a runtime binary (test/terminal.test.ts "terminal driver boundary" fails
// otherwise), so swapping runtimes changes this folder only.
//
// The default is the built-in terminal core (server/terminal/builtin/, docs/TERMINAL-CORE.md) for new sessions,
// with herdr kept for sessions already running in it (combined.ts). SHIFTBOSS_TERMINAL=herdr (or "terminal": "herdr"
// in the config) keeps herdr only, as before; "builtin" uses the built-in terminal only.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { BuiltinDriver, builtinCheckSync, hostCommand } from './builtin/driver';
import { terminalProven } from './builtin/check';
import { namedDir } from './builtin/named';
export { runTerminalCheck, terminalProven, writeCheckMark } from './builtin/check';
import { CombinedDriver } from './combined';
import { HerdrDriver, herdrCheckSync } from './herdr';
import { StubDriver } from './stub';
import { dataDir, env } from '../../shared/port';
import type { RuntimeCheck, TerminalDriver } from './types';

export * from './types';
export * from './prompt';
export * from './form';
export { attachCmd, terminalCmd } from './builtin/attach';
export { cleanPaneEnv, OUTER_TERMINAL_VARS, paneEnv, paneIdentity, runHost } from './builtin/host';
export { hostFlagArgs, readHostFlags, KEEPS_VIEW_REVISION, RESUME_GAP_MS, type HostFlags } from './builtin/protocol';
export { hostLogger, BEHIND_BYTES, HOST_LOG_MAX, treeKillCommand } from './builtin/host';
export { isPeFile, userShell } from './builtin/shell';
export { IDLE_HOLD_MS, screenSignals, settleStatus, titleWorking } from './builtin/status';
export { HOST_REVISION, HANDOVER_MIN_REVISION, TYPED_REVISION } from './builtin/protocol';
export { blockerText, doneLine, handoverBlockers, hostIsOlder, layoutMissing, looksAtPrompt, paneBlocker, waitingLine, HANDOVER_CHECK_MS, HANDOVER_FIRST_MS, TYPING_QUIET_MS, type Blocker, type HandoverResult, type Survey, type SurveyPane } from './builtin/handover';
export { layoutText, parseLayout, readLayout, restorePlan, resumeCommand } from './builtin/layout';
export { claudeArgv, hostCommand } from './builtin/driver';
/** The built-in terminal's own pieces, for tests and tools that check it from outside (stage 4). */
export { BuiltinDriver } from './builtin/driver';
export { Screen as VtScreen } from './builtin/vt';
export { boxesOf, isSide, neighbourOf, NOMINAL, placeHints, resizeBy, swapPanes, zoomAfter, RESIZE_STEP, treeFor, type Arrangement } from './builtin/arrangement';
export { paneProcesses, parsePs, parseStat, type PaneProcesses } from './builtin/procinfo';
export { HostConnection, hostNotice, pidAlive, readHostInfo } from './builtin/protocol';
/** `shiftboss tui` (server/terminal/tui/): loaded only when asked for, so the server never loads the emulator. */
export const tuiCmd = async (terminal?: string | null, behind?: (dir: string) => Promise<string | null> | null): Promise<number> => {
  const app = await import('./tui/app');
  const dir = app.tuiOptions(terminal).dir;
  // Stage 6: with a host running, the checks the caller has run behind the view (`behind`), not before it.
  if (app.hostRuns(dir)) return app.openTui(terminal, behind?.(dir) ?? undefined);
  const note = await behind?.(dir);
  if (note) console.log(note);
  return app.openTui(terminal);
};
/** For a command that ends by showing the sessions: open the TUI now if this is a terminal (its exit code), else do nothing (null). */
export const openTuiIfTerminal = async (): Promise<number | null> => {
  // Inside another terminal manager's pane the view would be drawn inside its sidebar: say how to open it instead.
  const { nestedIn } = await import('../move');
  if (process.stdin.isTTY && process.stdout.isTTY && nestedIn(process.env)) {
    console.log("ShiftBoss's terminal was not opened here, because this window is a pane of another terminal manager. Open a plain window and run shiftboss to see your sessions.");
    return null;
  }
  return (await import('./tui/app')).openTuiIfTerminal();
};
/** Does `shiftboss terminal move` end in the TUI? At a terminal, when something moved, without --no-tui or --dry-run. */
export const opensTuiAfterMove = (o: { moved: number; tty: boolean; noTui: boolean; dryRun: boolean }): boolean => o.tty && o.moved > 0 && !o.noTui && !o.dryRun;

/** What to do when no terminal can run, for the one line `shiftboss status`, setup and the installer print. */
export const RUNTIME_INSTALL_HINT = 'Update ShiftBoss (shiftboss update) for the built-in terminal, or install herdr from https://herdr.dev (0.9 or newer) and set SHIFTBOSS_TERMINAL=herdr, then run shiftboss status again.';

/** TEST ONLY: SHIFTBOSS_TERMINAL=stub runs no terminal at all (server/terminal/stub.ts), for end-to-end tests. */
export const stubTerminal = () => env('TERMINAL') === 'stub';

export type TerminalKind = 'herdr' | 'builtin';
/** herdr only, the built-in terminal only, or the default: built-in for new sessions plus herdr's running ones. */
export type TerminalMode = TerminalKind | 'auto';
export interface DriverConfig { herdrBin: string; terminal?: string; dataDir?: string; terminalRestore?: boolean; terminalResume?: boolean; terminalResumeGapMs?: number }
/** Stage 6: how the config says a host is started (restore, resume, the gap between resumes). */
type HostCfg = { dataDir?: string; terminalRestore?: boolean; terminalResume?: boolean; terminalResumeGapMs?: number };
const hostOpts = (cfg: HostCfg) => ({ restore: cfg.terminalRestore !== false, resume: cfg.terminalResume !== false, resumeGapMs: cfg.terminalResumeGapMs });

/** Platforms where the built-in terminal has had a real run. Elsewhere the default keeps herdr while it is installed. */
export const BUILTIN_VERIFIED: readonly NodeJS.Platform[] = ['linux'];

/**
 * What the config asks for: "herdr" and "builtin" are explicit. Unset (or "auto") is the default: the built-in
 * terminal plus herdr's running sessions, except on a platform the built-in terminal has not been run on yet
 * (Windows, macOS), where an installed herdr stays the runtime until the built-in terminal has passed its check on
 * that very computer (`shiftboss terminal check`, which `shiftboss login` runs; builtin/check.ts records a pass).
 */
export function terminalMode(
  cfg: { terminal?: string; herdrBin?: string; dataDir?: string },
  platform: NodeJS.Platform = process.platform,
  hasHerdr: (bin: string) => boolean = (bin) => !!resolveHerdr(bin),
  proven: () => boolean = () => terminalProven(cfg.dataDir ?? dataDir(), platform),
): TerminalMode {
  if (cfg.terminal === 'herdr' || cfg.terminal === 'builtin') return cfg.terminal;
  if (!BUILTIN_VERIFIED.includes(platform) && cfg.herdrBin && hasHerdr(cfg.herdrBin) && !proven()) return 'herdr';
  return 'auto';
}

/** Which runtime new sessions start in: herdr only when asked for; the built-in terminal otherwise. */
export function terminalKind(cfg: { terminal?: string; herdrBin?: string }): TerminalKind {
  return terminalMode(cfg) === 'herdr' ? 'herdr' : 'builtin';
}

/** What a herdr lookup needs from the computer (tests pass their own). */
export interface HerdrLookup { which: (bin: string) => string | null; exists: (path: string) => boolean; home: string; platform: NodeJS.Platform; env: Record<string, string | undefined> }
const realLookup = (): HerdrLookup => ({
  which: (bin) => { try { return Bun.which(bin); } catch { return null; } },
  exists: (p) => { try { return existsSync(p); } catch { return false; } },
  home: homedir(), platform: process.platform, env: process.env,
});

/**
 * Folders herdr is usually installed in. A background service starts with a short PATH (systemd and launchd leave
 * out ~/.local/bin and Homebrew), so a herdr the owner's shell finds can be invisible to the service: after a
 * reboot ShiftBoss then listed no sessions while herdr was running them.
 */
export function herdrPlaces(l: Pick<HerdrLookup, 'home' | 'platform' | 'env'>): string[] {
  if (l.platform === 'win32') {
    const local = l.env.LOCALAPPDATA ?? win32.join(l.home, 'AppData', 'Local');
    return [win32.join(local, 'herdr'), win32.join(local, 'herdr', 'bin'), win32.join(local, 'Programs', 'herdr'), win32.join(l.home, '.cargo', 'bin'), win32.join(l.home, '.local', 'bin')];
  }
  return [posix.join(l.home, '.local', 'bin'), posix.join(l.home, '.cargo', 'bin'), posix.join(l.home, 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin'];
}

/** The herdr binary's full path: the configured path if it exists, else PATH, else the usual folders. Null when not found. */
export function resolveHerdr(bin: string, l: HerdrLookup = realLookup()): string | null {
  if (!bin) return null;
  if (/[\\/]/.test(bin)) return l.exists(bin) ? bin : null; // a path was configured: that file or nothing
  const onPath = l.which(bin);
  if (onPath) return onPath;
  const p = l.platform === 'win32' ? win32 : posix;
  const file = l.platform === 'win32' && !/\.exe$/i.test(bin) ? bin + '.exe' : bin;
  for (const dir of herdrPlaces(l)) { const full = p.join(dir, file); if (l.exists(full)) return full; }
  return null;
}

/** The configured herdr's full path on this computer, or null: for callers outside this folder, which never read the setting themselves. */
export const herdrPath = (cfg: { herdrBin?: string }): string | null => resolveHerdr(cfg.herdrBin ?? 'herdr');

/** herdr's own folder (its socket and config live there): a sign that herdr is used on this computer. */
export function herdrHome(l: Pick<HerdrLookup, 'home' | 'platform' | 'env'>): string {
  if (l.platform === 'win32') return win32.join(l.env.APPDATA ?? win32.join(l.home, 'AppData', 'Roaming'), 'herdr');
  return posix.join(l.env.XDG_CONFIG_HOME || posix.join(l.home, '.config'), 'herdr');
}

/**
 * One sentence for `shiftboss status` and the feed when herdr is used on this computer but its command cannot be
 * found: its sessions are then missing from every list, which must never happen silently. Null when all is well
 * (herdr found, herdr not used here, or the config says built-in only).
 */
export function herdrMissingNote(cfg: { terminal?: string; herdrBin?: string }, l: HerdrLookup = realLookup()): string | null {
  if (cfg.terminal === 'builtin' || resolveHerdr(cfg.herdrBin ?? 'herdr', l)) return null;
  const home = herdrHome(l);
  if (!l.exists(home)) return null;
  return `herdr is set up on this computer (${home}), but ShiftBoss cannot find its command (${cfg.herdrBin || 'herdr'}), so sessions running in herdr are not listed. Set "herdrBin" in shiftboss.config.json to herdr's full path; or set "terminal" to "builtin" if herdr is no longer used.`;
}

/** The built-in terminal's folder (socket, token, hook logs, log file). */
export function builtinDir(cfg: { dataDir?: string }): string {
  return join(cfg.dataDir ?? dataDir(), 'terminal');
}

/** The command that runs the built-in terminal's host for this data folder (the Windows service launcher starts it). */
export function terminalHostCommand(cfg: HostCfg): string[] {
  return hostCommand(builtinDir(cfg), hostOpts(cfg));
}

import { listNamed } from './builtin/named';
import { withNamed, type NamedSource } from './named-router';
export { namedId, splitNamedId, tagAgents, withNamed, type NamedSource } from './named-router';
export { deleteNamed, listNamed, MAIN as MAIN_TERMINAL, nameOfDir, namedDir, namedRoot, NAMED_RE, NAMED_RULE, type NamedInfo } from './builtin/named';

/** A named terminal's own host (stage 4), for the view opened on it and the layout routes. Never herdr. */
export function createNamedDriver(cfg: HostCfg, name: string): TerminalDriver {
  return new BuiltinDriver({ dir: namedDir(cfg.dataDir ?? dataDir(), name), ...hostOpts(cfg) });
}

/** The named terminals of a data folder for the engine: the ones whose host runs, one driver each (named-router.ts). */
export function namedSource(cfg: HostCfg): NamedSource {
  const drivers = new Map<string, TerminalDriver>();
  const root = cfg.dataDir ?? dataDir();
  return {
    running: () => { try { return listNamed(root).filter((n) => !n.main && n.running).map((n) => n.name); } catch { return []; } },
    driver: (name) => { let d = drivers.get(name); if (!d) { d = createNamedDriver(cfg, name); drivers.set(name, d); } return d; },
  };
}

export function createDriver(cfg: DriverConfig): TerminalDriver {
  if (stubTerminal()) return new StubDriver(cfg.dataDir ?? dataDir());
  const mode = terminalMode(cfg);
  const herdr = resolveHerdr(cfg.herdrBin);
  if (mode === 'herdr') return new HerdrDriver(herdr ?? cfg.herdrBin);
  const builtin = new BuiltinDriver({ dir: builtinDir(cfg), ...hostOpts(cfg) });
  // Stage 5: the named terminals' sessions are on the board too.
  return withNamed(mode === 'builtin' ? builtin : new CombinedDriver(builtin, herdr ? new HerdrDriver(herdr) : null), namedSource(cfg));
}

/** Synchronous check for the CLI and scripts (no server running). */
export function checkRuntimeSync(cfg: DriverConfig): RuntimeCheck {
  if (stubTerminal()) return { installed: true, answering: true, agents: 0, detail: 'stub (test only)' };
  const mode = terminalMode(cfg);
  const herdr = resolveHerdr(cfg.herdrBin);
  if (mode === 'herdr') return herdrCheckSync(herdr ?? cfg.herdrBin);
  const own = builtinCheckSync(builtinDir(cfg));
  // The default falls back to herdr for new sessions when this build cannot run the built-in terminal.
  if (mode === 'auto' && !own.installed && herdr) {
    const h = herdrCheckSync(herdr);
    return { ...h, detail: `built-in terminal unavailable (${own.detail}); using herdr: ${h.detail}` };
  }
  return own;
}

/** The one line to print about the runtime: nothing to say when it answers. */
export function runtimeLine(c: RuntimeCheck): string | null {
  if (c.answering) return null;
  if (!c.installed) return `The terminal runtime is not available (${c.detail}). ${RUNTIME_INSTALL_HINT}`;
  return `The terminal runtime is installed but not answering (${c.detail}). Start it, then run shiftboss status again.`;
}
