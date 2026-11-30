// What a plain terminal of ShiftBoss's terminal runs (the person's own shell), and the small `claude` command that
// sits first on PATH inside every pane. A person who types `claude` in a plain terminal gets the real Claude Code
// with ShiftBoss's recording hooks added (`--settings <terminal dir>/claude-hooks.json`), so the host learns the
// session id and the status exactly as it does for a session ShiftBoss started. Pure text builders, unit tested.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { isCompiled } from '../../../shared/port';

/**
 * Is this a shell a terminal can run? The user database can name a program that is no shell (/usr/sbin/nologin,
 * /bin/false, for an account that never logs in), and a system without an entry for the user answers with a
 * placeholder such as "unknown" (seen on a build machine: every plain terminal then failed with "unknown is not
 * installed"). Only a full path to a file that exists counts.
 */
export function usableLoginShell(shell: string, exists: (p: string) => boolean = existsSync): boolean {
  const s = shell.trim();
  return s.startsWith('/') && !/\/(nologin|false|true|sync|halt|shutdown)$/.test(s) && exists(s);
}

/** The login shell from the user database, for a service started without SHELL; '' when it names none that can run. */
function loginShell(): string {
  try { const s = (userInfo().shell ?? '').trim(); return usableLoginShell(s) ? s : ''; } catch { return ''; }
}

/**
 * The shell a plain terminal runs: SHIFTBOSS_SHELL when set; else the person's own ($SHELL, else the login shell from
 * the user database, as a login shell on macOS, where terminals start one), else /bin/sh; on Windows PowerShell 7
 * when installed, else Windows PowerShell.
 */
/**
 * Stage 6: is this file a Windows program (it starts with "MZ")? A `pwsh.exe` found on PATH can be the Store's app
 * alias, a reparse point with nothing in it, or a stub that only opens the Store: a pane would fail to start on it.
 */
export function isPeFile(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const b = Buffer.alloc(2);
    return readSync(fd, b, 0, 2, 0) === 2 && b[0] === 0x4d && b[1] === 0x5a;
  } catch { return false; } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
}

/** A program found on PATH; on Windows only when it is a real program file. */
const found = (b: string): boolean => { const p = Bun.which(b); return !!p && (process.platform !== 'win32' || isPeFile(p)); };

export function userShell(platform: NodeJS.Platform, env: Record<string, string | undefined>, has: (bin: string) => boolean = found, login: () => string = () => ''): string[] {
  const set = (env.SHIFTBOSS_SHELL ?? '').trim();
  if (set) return [set];
  if (platform === 'win32') return [has('pwsh.exe') ? 'pwsh.exe' : 'powershell.exe', '-NoLogo'];
  const sh = (env.SHELL ?? '').trim() || login().trim() || '/bin/sh';
  return platform === 'darwin' ? [sh, '-l'] : [sh];
}

/** userShell for this computer: SHELL, else the login shell the user database names. */
export const thisUserShell = (): string[] => userShell(process.platform, process.env, undefined, loginShell);

// ---------- the claude shim ----------

/** The line the shim writes to the pane's hook log before it becomes Claude Code: the process id to watch. */
export const SHIM_START = 'ShiftBossClaude';
/** The line the Windows shim writes after Claude Code returned (it cannot become the program, so it waits). */
export const SHIM_EXIT = 'ShiftBossClaudeExit';

/** A string inside single quotes for a POSIX shell. */
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The POSIX shim: `<terminal dir>/bin/claude`. It finds the real claude (the first on PATH that is not this file,
 * so it can never run itself), adds `--settings <hooks file>` and becomes it (exec: same process, so signals, the
 * terminal and the exit code are the real program's own). It adds nothing when the arguments already carry
 * --settings, in print mode (-p: not a session in this pane), when a running Claude Code started it (CLAUDECODE: its
 * Bash tool, a script; that is not this pane's session) or outside a ShiftBoss pane. Everything typed is passed on
 * unchanged.
 */
export function shimScript(binDir: string, settingsFile: string): string {
  return `#!/bin/sh
# ShiftBoss's terminal: runs the real claude with ShiftBoss's recording hooks (they only append to this pane's log),
# so a session started by hand in a plain terminal is known to ShiftBoss. Written by the terminal host; do not edit.
self=${shQuote(join(binDir, 'claude'))}
settings=${shQuote(settingsFile)}
real=
set -f
old_ifs=$IFS
IFS=:
for d in $PATH; do
  [ -n "$d" ] || continue
  c="$d/claude"
  [ -f "$c" ] && [ -x "$c" ] || continue
  [ "$c" = "$self" ] && continue
  [ "$c" -ef "$self" ] 2>/dev/null && continue
  real=$c
  break
done
IFS=$old_ifs
set +f
if [ -z "$real" ]; then
  echo 'claude: command not found' >&2
  exit 127
fi
add=1
[ -n "\${CLAUDECODE:-}" ] && add=0
[ -n "\${SHIFTBOSS_HOOK_LOG:-}" ] || add=0
for a in "$@"; do
  case "$a" in
    --settings|--settings=*|-p|--print) add=0 ;;
  esac
done
if [ "$add" = 1 ]; then
  printf '{"hook_event_name":"${SHIM_START}","pid":%s}\\n' "$$" >> "$SHIFTBOSS_HOOK_LOG" 2>/dev/null
  exec "$real" --settings "$settings" "$@"
fi
exec "$real" "$@"
`;
}

/**
 * The Windows shim: `<terminal dir>\\bin\\claude.cmd`. A batch file cannot read its arguments safely, so it does not
 * look at them: it always puts `--settings <hooks file>` first (a --settings typed after it is the one Claude Code
 * uses). It finds the real claude on PATH without this folder, runs it, writes the exit line to the hook log and
 * returns the same exit code. NOT RUN on Windows yet: see docs/TERMINAL-CORE.md.
 */
export function shimCmd(binDir: string, settingsFile: string): string {
  const pct = (s: string) => s.replace(/%/g, '%%');
  const dir = pct(binDir.replace(/[\\/]+$/, ''));
  return [
    '@echo off',
    "rem ShiftBoss's terminal: runs the real claude with ShiftBoss's recording hooks. Written by the terminal host; do not edit.",
    'setlocal',
    'set "HJ_PATH=%PATH%"',
    `set "HJ_PATH=%HJ_PATH:${dir};=%"`,
    `set "HJ_PATH=%HJ_PATH:${dir}=%"`,
    'set "HJ_REAL="',
    'for %%X in (claude.exe claude.cmd claude.bat) do if not defined HJ_REAL set "HJ_REAL=%%~$HJ_PATH:X"',
    'if not defined HJ_REAL (',
    '  echo claude is not installed or not on PATH 1>&2',
    '  exit /b 9009',
    ')',
    'if /i "%HJ_REAL%"=="%~f0" (',
    '  echo claude is not installed or not on PATH 1>&2',
    '  exit /b 9009',
    ')',
    'set "HJ_CALL="',
    'if /i not "%HJ_REAL:~-4%"==".exe" set "HJ_CALL=call"',
    'if defined CLAUDECODE goto plain',
    'if not defined SHIFTBOSS_HOOK_LOG goto plain',
    `%HJ_CALL% "%HJ_REAL%" --settings "${pct(settingsFile)}" %*`,
    'set "HJ_CODE=%ERRORLEVEL%"',
    `>>"%SHIFTBOSS_HOOK_LOG%" echo {"hook_event_name":"${SHIM_EXIT}","code":%HJ_CODE%}`,
    'exit /b %HJ_CODE%',
    ':plain',
    '%HJ_CALL% "%HJ_REAL%" %*',
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

/** Write the shim for this system into `binDir` (0700 folder, 0755 file), only when it differs. */
export function writeShim(binDir: string, settingsFile: string, platform: NodeJS.Platform = process.platform): string {
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const file = join(binDir, platform === 'win32' ? 'claude.cmd' : 'claude');
  const text = platform === 'win32' ? shimCmd(binDir, settingsFile) : shimScript(binDir, settingsFile);
  let old = '';
  try { old = readFileSync(file, 'utf8'); } catch { /* not there yet */ }
  if (old !== text) writeFileSync(file, text, { mode: 0o755 });
  if (platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

/** PATH without the shim folder: where the real programs are looked up. */
export function pathWithout(path: string, binDir: string, platform: NodeJS.Platform = process.platform): string {
  const sep = platform === 'win32' ? ';' : ':';
  const same = (a: string) => (platform === 'win32' ? a.replace(/[\\/]+$/, '').toLowerCase() === binDir.replace(/[\\/]+$/, '').toLowerCase() : a.replace(/\/+$/, '') === binDir.replace(/\/+$/, ''));
  return path.split(sep).filter((d) => d && !same(d)).join(sep);
}

/** The folder of the installed shiftboss program, or null when this runs from a source checkout (bun's own folder). */
export function selfBinDir(): string | null {
  return isCompiled() ? dirname(process.execPath) : null;
}

/**
 * What a pane's environment gets so that `claude` typed in it is the shim: the shim folder first on PATH, and for
 * bash a function of the same name (bash takes functions from variables named BASH_FUNC_<name>%%), because a start
 * file that puts another folder in front of PATH (many do, for ~/.local/bin) would otherwise win. zsh, fish and
 * PowerShell have nothing like it: there the PATH order after their start files decides.
 */
export function shimEnv(env: Record<string, string | undefined>, binDir: string, platform: NodeJS.Platform = process.platform, selfDir: string | null = null): Record<string, string> {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const sep = platform === 'win32' ? ';' : ':';
  let rest = pathWithout(env[key] ?? '', binDir, platform);
  // The folder of the installed shiftboss (selfDir) next: a session runs `shiftboss ...` from a shell that never read
  // the start file that put it on PATH (Claude Code's Bash tool), and the service's PATH does not have it.
  if (selfDir) { rest = pathWithout(rest, selfDir, platform); rest = rest ? selfDir + sep + rest : selfDir; }
  const out: Record<string, string> = { [key]: rest ? binDir + sep + rest : binDir };
  if (platform !== 'win32') out['BASH_FUNC_claude%%'] = `() { ${shQuote(join(binDir, 'claude'))} "$@"\n}`;
  return out;
}
