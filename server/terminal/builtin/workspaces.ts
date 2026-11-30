// Workspaces: ShiftBoss's terminal groups its tabs into workspaces, and a workspace is named after the folder its
// panes are in (a person can give it a name of their own). Workspaces hold tabs, tabs hold panes. These are the pure
// rules; the host (host.ts) keeps the state and applies them. Unit tested.

/** What the rules need to know about a workspace, a tab and a pane. Order in each list is the order shown. */
export interface WsInfo { id: string; /** The person's own name; '' while it is named after its folder. */ label: string }
export interface WsTab { id: string; ws: string }
export interface WsPane { id: string; tab: string; /** The folder its shell is in now (else the one it started in). */ folder: string }

/** One line of text for a label: no control characters, single spaces, at most `max` characters. */
export function cleanLine(text: unknown, max: number): string {
  return typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** The last part of a folder's path, as a name to show: "/work/api" is "api", "C:\\code\\web\\" is "web", "/" stays "/". */
export function folderLabel(path: string): string {
  const p = String(path ?? '').replace(/[\\/]+$/, '');
  if (!p) return path ? path.slice(0, 1) : '';
  const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return cleanLine(p.slice(cut + 1), 80) || p;
}

/** A workspace's first pane: the first pane of its first tab that has one. */
export function firstPane(ws: string, tabs: WsTab[], panes: WsPane[]): WsPane | undefined {
  for (const t of tabs) {
    if (t.ws !== ws) continue;
    const p = panes.find((x) => x.tab === t.id);
    if (p) return p;
  }
  return undefined;
}

/** The folder a workspace stands for: where its first pane is now. It follows that pane when the person changes folder. */
export function workspaceFolder(ws: string, tabs: WsTab[], panes: WsPane[]): string {
  return firstPane(ws, tabs, panes)?.folder ?? '';
}

/** What to show for a workspace: the person's own name when they gave one (`custom`), else its folder's name. */
export function workspaceLabel(w: WsInfo, tabs: WsTab[], panes: WsPane[]): { label: string; custom: boolean } {
  if (w.label) return { label: w.label, custom: true };
  return { label: folderLabel(workspaceFolder(w.id, tabs, panes)), custom: false };
}

const sameFolder = (a: string, b: string) => !!a && a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');

/** Is `inner` the folder `outer` or somewhere under it? */
export function underFolder(inner: string, outer: string): boolean {
  const a = inner.replace(/[\\/]+$/, ''), b = outer.replace(/[\\/]+$/, '');
  if (!a || !b) return false;
  const win = /^[A-Za-z]:/.test(b) || b.includes('\\');
  const x = win ? a.toLowerCase() : a, y = win ? b.toLowerCase() : b;
  return x === y || x.startsWith(y + '/') || x.startsWith(y + '\\');
}

/**
 * Where a pane goes when nobody said: the first workspace whose folder is the pane's folder; else the one whose
 * folder holds it most closely (a session started in a sub-folder, a checkout of the code beside the main one, joins
 * its project's space instead of opening a space of its own); or none (the host then makes one). This is what puts a
 * session ShiftBoss starts by itself under its folder.
 */
export function workspaceForFolder(wss: WsInfo[], tabs: WsTab[], panes: WsPane[], folder: string): string | undefined {
  const exact = wss.find((w) => sameFolder(workspaceFolder(w.id, tabs, panes), folder));
  if (exact) return exact.id;
  let best: { id: string; len: number } | undefined;
  for (const w of wss) {
    const f = workspaceFolder(w.id, tabs, panes);
    if (f && underFolder(folder, f) && (!best || f.length > best.len)) best = { id: w.id, len: f.length };
  }
  return best?.id;
}

/** A workspace by the name it shows (a moved session lands in the workspace called what its old one was called). */
export function workspaceByLabel(wss: WsInfo[], tabs: WsTab[], panes: WsPane[], label: string): string | undefined {
  const want = cleanLine(label, 80);
  return want ? wss.find((w) => workspaceLabel(w, tabs, panes).label === want)?.id : undefined;
}

/** Tab numbers count within the workspace, from 1, in order. Workspace numbers count from 1 too. */
/**
 * `ids` in a new order: `id` taken out and put back at `index` (0 is first; past the end is last). The others keep
 * their order. Unchanged when `id` is not among them. Pure (tab_move, workspace_move).
 */
export function moveTo<T extends string>(ids: T[], id: T, index: number): T[] {
  const i = ids.indexOf(id);
  if (i < 0 || !Number.isFinite(index)) return ids;
  const rest = ids.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, Math.floor(index)));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

export function tabNumbers(tabs: WsTab[]): Map<string, number> {
  const next = new Map<string, number>();
  const out = new Map<string, number>();
  for (const t of tabs) { const n = (next.get(t.ws) ?? 0) + 1; next.set(t.ws, n); out.set(t.id, n); }
  return out;
}

/**
 * Closing a tab or a workspace ends every pane in it. It is refused while a Claude Code session in it is working or
 * waiting on a question, unless the person said to close anyway: returns the sentence that names the session and
 * what it is doing, or null to go ahead. A plain terminal never holds a close back.
 */
export function closeRefusal(panes: { id: string; name: string; label: string; agent: string; status: string }[]): { message: string; code: 'working' | 'blocked' } | null {
  const busy = panes.filter((p) => p.agent === 'claude' && (p.status === 'working' || p.status === 'blocked'));
  if (!busy.length) return null;
  const say = (p: (typeof busy)[number]) => `${p.name || p.label || p.id} is ${p.status === 'working' ? 'working' : 'waiting on a question'}`;
  const first = busy[0];
  const rest = busy.length - 1;
  return { message: `${say(first)}${rest ? ` (and ${rest} more ${rest === 1 ? 'session is' : 'sessions are'} busy)` : ''}; closing would end it`, code: first.status === 'working' ? 'working' : 'blocked' };
}

/** `lsof -a -p <pid> -d cwd -Fn` (macOS): the line that starts with n is the folder. */
export function parseLsofCwd(out: string): string | null {
  for (const l of out.split('\n')) if (l.startsWith('n') && l.length > 1) return l.slice(1);
  return null;
}
