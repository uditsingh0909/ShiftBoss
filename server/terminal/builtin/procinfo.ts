// `shiftboss pane process <p-id>` (stage 5): what runs in a pane. The pane's shell (its pid, which the host lists)
// and the processes in the foreground of its terminal, each with its arguments and folder. Read from /proc on Linux
// and from `ps` on macOS (no folders there); elsewhere only the shell's pid. Read only, the owner's own processes.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

export interface ProcInfo { pid: number; argv: string[]; cwd: string | null }
export interface PaneProcesses { shell_pid: number; foreground_group: number | null; foreground: ProcInfo[] }

/** The fields of /proc/<pid>/stat a pane needs. The program's name is in brackets and may hold spaces or brackets. */
export function parseStat(text: string): { pid: number; pgrp: number; session: number; tpgid: number } | null {
  const close = text.lastIndexOf(')');
  const pid = Number.parseInt(text, 10);
  if (close < 0 || !Number.isInteger(pid)) return null;
  const f = text.slice(close + 2).split(' ');
  // after the name: state ppid pgrp session tty_nr tpgid
  const pgrp = Number(f[2]), session = Number(f[3]), tpgid = Number(f[5]);
  return [pgrp, session, tpgid].every(Number.isInteger) ? { pid, pgrp, session, tpgid } : null;
}

/** `ps -A -o pid=,pgid=,tpgid=,command=` lines: pid, group, the terminal's foreground group, the command line. */
export function parsePs(text: string): { pid: number; pgrp: number; tpgid: number; command: string }[] {
  const out: { pid: number; pgrp: number; tpgid: number; command: string }[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/);
    if (m) out.push({ pid: Number(m[1]), pgrp: Number(m[2]), tpgid: Number(m[3]), command: m[4].trim() });
  }
  return out;
}

const MAX_PROCS = 32;
const MAX_ARG = 2000;

function linux(shell: number, proc = '/proc'): PaneProcesses {
  const read = (pid: number) => parseStat(readFileSync(`${proc}/${pid}/stat`, 'utf8'));
  const me = read(shell);
  if (!me) return { shell_pid: shell, foreground_group: null, foreground: [] };
  const fg = me.tpgid > 0 ? me.tpgid : me.pgrp;
  const out: ProcInfo[] = [];
  for (const d of readdirSync(proc)) {
    if (!/^\d+$/.test(d) || out.length >= MAX_PROCS) continue;
    try {
      const s = read(Number(d));
      if (!s || s.pgrp !== fg || s.session !== me.session) continue;
      const argv = readFileSync(`${proc}/${d}/cmdline`, 'utf8').split('\0').filter((a, i, all) => a || i < all.length - 1).map((a) => a.slice(0, MAX_ARG));
      let cwd: string | null = null;
      try { cwd = readlinkSync(`${proc}/${d}/cwd`); } catch { /* gone, or not ours */ }
      out.push({ pid: s.pid, argv, cwd });
    } catch { /* it ended while we looked */ }
  }
  return { shell_pid: shell, foreground_group: fg, foreground: out.sort((a, b) => a.pid - b.pid) };
}

function mac(shell: number): PaneProcesses {
  const r = Bun.spawnSync(['ps', '-A', '-o', 'pid=,pgid=,tpgid=,command='], { stdout: 'pipe', stderr: 'ignore', windowsHide: true });
  const all = parsePs(r.stdout.toString());
  const me = all.find((p) => p.pid === shell);
  if (!me) return { shell_pid: shell, foreground_group: null, foreground: [] };
  const fg = me.tpgid > 0 ? me.tpgid : me.pgrp;
  const foreground = all.filter((p) => p.pgrp === fg).slice(0, MAX_PROCS).map((p) => ({ pid: p.pid, argv: p.command.split(/\s+/).map((a) => a.slice(0, MAX_ARG)), cwd: null }));
  return { shell_pid: shell, foreground_group: fg, foreground };
}

/** What runs in the pane whose shell is `shell`. */
export function paneProcesses(shell: number, platform: NodeJS.Platform = process.platform): PaneProcesses {
  if (!Number.isInteger(shell) || shell <= 1) return { shell_pid: shell, foreground_group: null, foreground: [] };
  try {
    if (platform === 'linux') return linux(shell);
    if (platform === 'darwin') return mac(shell);
  } catch { /* the pane just ended */ }
  return { shell_pid: shell, foreground_group: null, foreground: [] };
}
