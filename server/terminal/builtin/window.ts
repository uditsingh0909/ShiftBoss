// Opening a terminal window on this computer that runs `shiftboss attach <pane>`: what "focus" means for the
// built-in terminal, which has no window of its own. Best effort, never throws: the pane is marked focused either way.
import { spawn } from 'node:child_process';

/** Quote one word for a POSIX shell. */
export const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The commands to try, in order, to open a window running `cmd` on this platform. Pure, for tests. */
export function windowCommands(cmd: string[], platform: NodeJS.Platform, env: Record<string, string | undefined>): string[][] {
  const line = cmd.map(shq).join(' ');
  if (platform === 'darwin') {
    const as = line.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return [['osascript', '-e', `tell application "Terminal" to do script "${as}"`, '-e', 'tell application "Terminal" to activate']];
  }
  if (platform === 'win32') {
    return [['wt.exe', '-w', '0', 'nt', ...cmd], ['cmd.exe', '/c', 'start', '""', ...cmd]];
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return []; // no desktop: `shiftboss attach` from a shell
  return [
    ['x-terminal-emulator', '-e', ...cmd],
    ['gnome-terminal', '--', ...cmd],
    ['konsole', '-e', ...cmd],
    ['xfce4-terminal', '-x', ...cmd],
    ['kitty', ...cmd],
    ['alacritty', '-e', ...cmd],
    ['xterm', '-e', ...cmd],
  ];
}

export function openAttachWindow(cmd: string[]): boolean {
  for (const c of windowCommands(cmd, process.platform, process.env)) {
    if (!Bun.which(c[0])) continue;
    try {
      const p = spawn(c[0], c.slice(1), { detached: true, stdio: 'ignore', windowsHide: false });
      p.on('error', () => {});
      p.unref();
      return true;
    } catch { /* try the next one */ }
  }
  return false;
}
