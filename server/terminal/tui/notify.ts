// Notifications about agents (a session that needs the owner, or finished its turn) and the note that text was
// copied, as the terminal app people come from shows them: a card in the corner with a coloured dot, a title and a
// line of where it is, for 8 seconds (needs attention) or 5 (finished), one at a time, the rest queued; never for
// the tab the owner is looking at. Where they go is a setting (off by default): inside the view, through the
// terminal (OSC 9), or as the system's own. A sound can go with them. Only a session's name and where it is (its
// workspace and tab) are in one: never anything a pane shows. Pure, unit tested (test/tui-view.test.ts).
import { BOLD, clip, type Grid, type Rect, textWidth } from './grid';
import type { PaneState } from './sidebar';
import type { Theme } from './theme';

export type NoticeKind = 'attention' | 'finished';
export interface Notice { pane: string; kind: NoticeKind; title: string; body: string }

/** How long a card shows. */
export const NOTICE_MS: Record<NoticeKind, number> = { attention: 8000, finished: 5000 };
/** At most this many wait for their turn. */
export const MAX_QUEUED = 8;
/** A change has to last this long before it is told (a session that needs the owner for a moment is not). */
export const NOTICE_DELAY_MS = 1000;
/** How long "copied to clipboard" shows. */
export const COPIED_MS = 2000;

/** A session as the notifications see it. */
export interface AgentNow { pane: string; tab: string; name: string; where: string; state: PaneState | null }

/**
 * What changed since the last look: a session that now needs the owner (from any other state), and one that was
 * working and is now idle or done. The first look at a session tells nothing.
 */
export function changes(prev: Map<string, PaneState | null>, now: AgentNow[]): Notice[] {
  const out: Notice[] = [];
  for (const a of now) {
    if (!prev.has(a.pane)) continue;
    const was = prev.get(a.pane);
    if (a.state === 'blocked' && was !== 'blocked') out.push({ pane: a.pane, kind: 'attention', title: `${a.name} needs attention`, body: a.where });
    else if (was === 'working' && (a.state === 'idle' || a.state === 'done')) out.push({ pane: a.pane, kind: 'finished', title: `${a.name} finished`, body: a.where });
  }
  return out;
}

/** Text for the outer terminal or the system: control characters out, one line, not too long. */
export const safeText = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);

/** A web address that may be opened in the browser at a click: http or https only, nothing that could be a command. */
export function safeWebUrl(uri: string): boolean {
  if (!/^https?:\/\/[^\s]+$/i.test(uri) || uri.length > 2048) return false;
  try { const u = new URL(uri); return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname; } catch { return false; }
}

/**
 * The window's title from a template: {hostname}, {workspace}, {tab}, {pane} and {terminal_title} (the title the
 * focused pane's program set). Control characters out, at most 200 characters.
 */
export function windowTitle(template: string, v: { hostname: string; workspace: string; tab: string; pane: string; terminal_title: string }): string {
  return safeText(template.replace(/\{(hostname|workspace|tab|pane|terminal_title)\}/g, (_, k: keyof typeof v) => v[k] ?? ''));
}

/** A notification through the terminal (OSC 9: Windows Terminal, iTerm2, WezTerm, Ghostty and others show it). */
export function osc9(n: Notice): string {
  return `\x1b]9;${safeText(n.body ? `${n.title}: ${n.body}` : n.title)}\x1b\\`;
}

/** The system's own notification: the command for this system, or null where there is none to run. */
export function systemNotify(n: Notice, platform: string = process.platform): string[] | null {
  const title = safeText(n.title), body = safeText(n.body);
  if (platform === 'darwin') return ['/usr/bin/osascript', '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body];
  if (platform === 'win32') return null; // a toast needs an app identity; Windows gets the terminal's (OSC 9) instead
  return ['notify-send', '--app-name=ShiftBoss', '--', title, body];
}

/** The sound for a notification: a sound of the system's when there is one, else the terminal's bell. */
export function soundCommand(kind: NoticeKind, platform: string = process.platform, exists: (p: string) => boolean = () => false): string[] | null {
  if (platform === 'darwin') return ['/usr/bin/afplay', kind === 'attention' ? '/System/Library/Sounds/Ping.aiff' : '/System/Library/Sounds/Glass.aiff'];
  if (platform === 'win32') return ['powershell.exe', '-NoProfile', '-Command', `[System.Media.SystemSounds]::${kind === 'attention' ? 'Exclamation' : 'Asterisk'}.Play(); Start-Sleep -Milliseconds 600`];
  const file = `/usr/share/sounds/freedesktop/stereo/${kind === 'attention' ? 'bell' : 'complete'}.oga`;
  return exists(file) && exists('/usr/bin/paplay') ? ['/usr/bin/paplay', file] : null;
}

/**
 * Stage 5: the programs that print the system clipboard, in the order tried: macOS pbpaste; on Linux wl-paste under
 * Wayland, else xclip or xsel under X; on Windows PowerShell. Empty where there is none (a remote shell, no display).
 */
export function clipboardReaders(platform: string = process.platform, env: Record<string, string | undefined> = process.env): string[][] {
  if (platform === 'darwin') return [['pbpaste']];
  if (platform === 'win32') return [['powershell.exe', '-NoProfile', '-Command', 'Get-Clipboard -Raw']];
  const out: string[][] = [];
  if (env.WAYLAND_DISPLAY) out.push(['wl-paste', '--no-newline']);
  if (env.DISPLAY) out.push(['xclip', '-o', '-selection', 'clipboard'], ['xsel', '--clipboard', '--output']);
  return out;
}

/**
 * The programs that put text on the system clipboard, first that is installed wins. Over SSH there are none: the
 * clipboard to reach is the one where the owner sits, which only OSC 52 gets to. Many terminals (GNOME Terminal and
 * the other VTE ones, tmux without set-clipboard) ignore OSC 52, so on a local display both are used.
 */
export function clipboardWriters(platform: string = process.platform, env: Record<string, string | undefined> = process.env): string[][] {
  if (env.SSH_CONNECTION || env.SSH_TTY) return [];
  if (platform === 'darwin') return [['pbcopy']];
  if (platform === 'win32') return [['powershell.exe', '-NoProfile', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())']];
  const out: string[][] = [];
  if (env.WAYLAND_DISPLAY) out.push(['wl-copy']);
  if (env.DISPLAY) out.push(['xclip', '-selection', 'clipboard', '-in'], ['xsel', '--clipboard', '--input']);
  return out;
}

/** Text to the system clipboard through the first installed writer; false when none is there. Never a shell, never waits (xclip stays to serve it). */
export function writeClipboard(text: string, writers: string[][] = clipboardWriters(), which: (b: string) => string | null = (b) => Bun.which(b)): boolean {
  for (const argv of writers) {
    if (!which(argv[0])) continue;
    try {
      const p = Bun.spawn(argv, { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', windowsHide: true });
      p.stdin.write(text); p.stdin.end(); p.unref();
      return true;
    } catch { /* the next one */ }
  }
  return false;
}

/** Clipboard text for a one-line field: its first line, control characters out, at most `max` characters. */
export function clipboardLine(text: string, max = 512): string {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max);
}

/** The system clipboard's text, or null when no reader is there or none answered within a second. Never a shell. */
export async function readClipboard(readers: string[][] = clipboardReaders()): Promise<string | null> {
  for (const argv of readers) {
    try {
      const p = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true });
      const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 1000);
      const text = await new Response(p.stdout).text();
      clearTimeout(timer);
      if ((await p.exited) === 0) return text;
    } catch { /* not installed: the next one */ }
  }
  return null;
}

/** The card: a dot in the kind's colour, the title bold, under it where (dim); bottom right of `area`, `up` rows higher. */
export function drawNotice(g: Grid, area: Rect, th: Theme, n: Notice, up = 0): Rect | null {
  const w = Math.min(area.w, Math.max(textWidth(n.title), textWidth(n.body)) + 6), h = n.body ? 4 : 3;
  if (w < 8 || area.h < h) return null;
  const r: Rect = { x: area.x + area.w - w, y: Math.max(area.y, area.y + area.h - h - up), w, h };
  box(g, r, th.overlay0, th.panelBg);
  g.text(r.x + 1, r.y + 1, '●', { fg: n.kind === 'attention' ? th.red : th.blue, bg: th.panelBg });
  g.text(r.x + 3, r.y + 1, clip(n.title, w - 4), { fg: th.ink, bg: th.panelBg, at: BOLD });
  if (n.body) g.text(r.x + 3, r.y + 2, clip(n.body, w - 4), { fg: th.overlay0, bg: th.panelBg });
  return r;
}

/** "● copied to clipboard" in a box with a green border, at the bottom in the middle of `area`. */
export function drawCopied(g: Grid, area: Rect, th: Theme, message = 'copied to clipboard'): Rect | null {
  const w = Math.min(area.w, textWidth(message) + 4);
  if (w < 8 || area.h < 3) return null;
  const r: Rect = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + area.h - 3, w, h: 3 };
  box(g, r, th.green, th.panelBg);
  g.text(r.x + 1, r.y + 1, '●', { fg: th.green, bg: th.panelBg });
  g.text(r.x + 3, r.y + 1, clip(message, w - 4), { fg: th.ink, bg: th.panelBg, at: BOLD });
  return r;
}

function box(g: Grid, r: Rect, fg: number, bg: number): void {
  g.fill(r, ' ', { bg });
  const x1 = r.x + r.w - 1, y1 = r.y + r.h - 1;
  for (let x = r.x + 1; x < x1; x++) { g.set(x, r.y, '─', fg, bg); g.set(x, y1, '─', fg, bg); }
  for (let y = r.y + 1; y < y1; y++) { g.set(r.x, y, '│', fg, bg); g.set(x1, y, '│', fg, bg); }
  g.set(r.x, r.y, '┌', fg, bg); g.set(x1, r.y, '┐', fg, bg); g.set(r.x, y1, '└', fg, bg); g.set(x1, y1, '┘', fg, bg);
}
