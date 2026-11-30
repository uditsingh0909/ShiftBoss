// What ShiftBoss's terminal looked like, kept in <terminal dir>/layout.json so that a new host can bring it back
// after the computer restarts: the workspaces and tabs in order, and for each pane its tab, label, name, folder, and
// the Claude Code session that ran in it. A pane the person closed is not in it; panes alive when the host died are.
//
// Everything read from the file is treated as untrusted: the session id and the model came from a pane's hook log,
// which the program in that pane writes. Nothing from it is typed into a shell unless it matches a strict pattern
// (resumeCommand). Pure rules plus the file read and write; unit tested.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MODELS, NAME_RE } from '../../fleet';
import { leaves, parseTree, type Tree } from '../tui/tree';

export const LAYOUT_VERSION = 1;
/** More than this is not a layout a person made. */
export const LAYOUT_MAX_PANES = 200;
const LAYOUT_MAX_BYTES = 1024 * 1024;

export type PaneKind = 'shell' | 'claude';
/** `label` is the person's own name for the workspace; '' while it is named after its folder. */
/**
 * Stage 6 (host revision 15) adds what the view shows, all optional so that an older host reads the file as before and
 * a newer one reads an older file: a workspace's active tab (`tab`), a tab's arrangement (`arr`: the tree of splits
 * and the zoomed pane, as arrangement.ts keeps it) and its focused pane (`focus`), and the pane the owner was at
 * (`focused`, on the layout).
 */
export interface LayoutWorkspace { id: string; label: string; tab?: string }
export interface LayoutTab { id: string; workspace: string; label: string; arr?: { tree: Tree | null; zoom: string | null }; focus?: string }
export interface LayoutPane {
  id: string; tab: string; label: string; name: string; cwd: string;
  /** A plain terminal, or Claude Code started by ShiftBoss. */
  kind: PaneKind;
  /** The Claude Code session running in it, if one was. */
  session: string | null;
  model: string | null;
}
export interface Layout {
  version: number; workspaces: LayoutWorkspace[]; tabs: LayoutTab[]; panes: LayoutPane[];
  /** The highest pane, tab and workspace number the host ever gave out: ids of closed panes are not used again. */
  last?: { pane: number; tab: number; ws: number };
  /** Stage 6: the pane the owner was at. */
  focused?: string;
}

// ---------- what may be typed ----------

/** A Claude Code session id: a UUID, nothing else. */
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSessionId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID_RE.test(v);

/** A model family Claude Code takes as --model, with or without the long-context mark. */
const MODEL_ALIAS_RE = new RegExp(`^(?:${MODELS.join('|')})(?:\\[1m\\])?$`);
/** A full model id: claude-<letters, digits, dots, dashes>, with or without the long-context mark. */
const MODEL_ID_RE = /^claude-[a-z0-9][a-z0-9.-]{0,60}(?:\[1m\])?$/;

/** The model as it may follow --model, or null: one of the known family names or a full claude-… id. */
export function knownModel(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = v.trim().toLowerCase();
  return MODEL_ALIAS_RE.test(m) || MODEL_ID_RE.test(m) ? m : null;
}

/**
 * The line typed into a restored pane's shell: `claude --resume <id>` plus `--model <m>` when the model is known.
 * Null unless the id is a UUID; a model that is not a known name is left out. The result holds only letters,
 * digits, dots, dashes, spaces and, around a model with the long-context mark, single quotes and [1m]: nothing a
 * shell reads as more than one command.
 */
export function resumeCommand(session: unknown, model: unknown): string | null {
  if (!isSessionId(session)) return null;
  const m = knownModel(model);
  const arg = m ? (m.includes('[') ? ` --model '${m}'` : ` --model ${m}`) : '';
  return `claude --resume ${session.toLowerCase()}${arg}`;
}

// ---------- names ----------

/**
 * A session name made from a pane's label: lowercase letters, digits, - and _, starting with a letter, 2 to 32
 * characters (NAME_RE in fleet.ts), and not one of `taken` ("api", then "api-2", "api-3"). The engine keys tasks,
 * lanes and questions by this name, so it must be valid and belong to one pane only.
 */
export function sessionName(label: string, taken: Iterable<string>): string {
  let base = String(label ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[^a-z]+/, '').replace(/[-_]+$/, '');
  if (base.length < 2) base = 'session';
  base = base.slice(0, 32).replace(/[-_]+$/, '');
  const used = new Set(taken);
  if (!used.has(base) && NAME_RE.test(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const tail = '-' + i;
    const n = base.slice(0, 32 - tail.length).replace(/[-_]+$/, '') + tail;
    if (!used.has(n) && NAME_RE.test(n)) return n;
  }
  return 'session-' + Date.now().toString(36);
}

// ---------- reading ----------

const PANE_ID = /^p[1-9]\d{0,8}$/;
const TAB_ID = /^t[1-9]\d{0,8}$/;
const WS_ID = /^w[1-9]\d{0,8}$/;
/** One line of text, no control characters. */
const line = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * A layout out of the file's text, or null when it is not one. Every field is checked: ids must be p<n> / t<n> /
 * w<n> and unique, labels and names become one line without control characters, a session id that is not a UUID
 * and a model that is not a known name are dropped (the pane then comes back as a plain terminal), a pane whose tab
 * is unknown gets a tab of its own, a tab whose workspace is unknown goes into one new workspace with the others
 * like it, and tabs without panes and workspaces without tabs are dropped.
 */
export function parseLayout(text: string): Layout | null {
  let j: any;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object' || j.version !== LAYOUT_VERSION || !Array.isArray(j.tabs) || !Array.isArray(j.panes)) return null;
  const workspaces: LayoutWorkspace[] = [];
  const seenWs = new Set<string>();
  for (const w of Array.isArray(j.workspaces) ? j.workspaces : []) {
    if (!w || typeof w !== 'object' || typeof w.id !== 'string' || !WS_ID.test(w.id) || seenWs.has(w.id)) continue;
    seenWs.add(w.id); workspaces.push({ id: w.id, label: line(w.label, 80), ...(typeof w.tab === 'string' && TAB_ID.test(w.tab) ? { tab: w.tab } : {}) });
  }
  let spare = ''; // the one workspace for tabs that name none we know
  const spareWs = () => {
    if (!spare) { spare = 'w' + (Math.max(0, ...workspaces.map((w) => Number(w.id.slice(1)))) + 1); seenWs.add(spare); workspaces.push({ id: spare, label: '' }); }
    return spare;
  };
  const tabs: LayoutTab[] = [];
  const seenTab = new Set<string>();
  for (const t of j.tabs) {
    if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !TAB_ID.test(t.id) || seenTab.has(t.id)) continue;
    const arr = t.arr && typeof t.arr === 'object' ? { tree: parseTree(t.arr.tree), zoom: typeof t.arr.zoom === 'string' && PANE_ID.test(t.arr.zoom) ? t.arr.zoom : null } : null;
    seenTab.add(t.id); tabs.push({ id: t.id, workspace: typeof t.workspace === 'string' && seenWs.has(t.workspace) && t.workspace !== spare ? t.workspace : spareWs(), label: line(t.label, 80),
      ...(arr && (arr.tree || arr.zoom) ? { arr } : {}), ...(typeof t.focus === 'string' && PANE_ID.test(t.focus) ? { focus: t.focus } : {}) });
  }
  const panes: LayoutPane[] = [];
  const seenPane = new Set<string>();
  let nextTab = Math.max(0, ...tabs.map((t) => Number(t.id.slice(1))));
  for (const p of j.panes) {
    if (panes.length >= LAYOUT_MAX_PANES) break;
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !PANE_ID.test(p.id) || seenPane.has(p.id)) continue;
    if (typeof p.cwd !== 'string' || !p.cwd || p.cwd.length > 4096 || /[\u0000-\u001f\u007f]/.test(p.cwd)) continue;
    seenPane.add(p.id);
    const label = line(p.label, 64), name = line(p.name, 64);
    let tab = typeof p.tab === 'string' && seenTab.has(p.tab) ? p.tab : '';
    if (!tab) { tab = 't' + ++nextTab; seenTab.add(tab); tabs.push({ id: tab, workspace: spareWs(), label: '' }); }
    panes.push({ id: p.id, tab, label, name, cwd: p.cwd, kind: p.kind === 'claude' ? 'claude' : 'shell', session: isSessionId(p.session) ? p.session.toLowerCase() : null, model: knownModel(p.model) });
  }
  const used = new Set(panes.map((p) => p.tab));
  // What the view showed (stage 6) holds only ids of this layout: a tree of other panes, a zoom or a focus on a pane of
  // another tab, an active tab of another workspace are dropped (the tab then comes back as the automatic row).
  const liveTabs = tabs.filter((t) => used.has(t.id)).map((t) => {
    const mine = new Set(panes.filter((p) => p.tab === t.id).map((p) => p.id));
    const { arr, focus, ...rest } = t;
    const tree = arr?.tree && leaves(arr.tree).every((id) => mine.has(id)) && leaves(arr.tree).length > 1 ? arr.tree : null;
    const zoom = arr?.zoom && mine.has(arr.zoom) && mine.size > 1 ? arr.zoom : null;
    return { ...rest, ...(tree || zoom ? { arr: { tree, zoom } } : {}), ...(focus && mine.has(focus) ? { focus } : {}) };
  });
  const usedWs = new Set(liveTabs.map((t) => t.workspace));
  const count = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e9 ? v : 0);
  const liveWs = workspaces.filter((w) => usedWs.has(w.id)).map(({ tab, ...w }) => (tab && liveTabs.some((t) => t.id === tab && t.workspace === w.id) ? { ...w, tab } : w));
  const focused = typeof j.focused === 'string' && panes.some((p) => p.id === j.focused) ? j.focused as string : undefined;
  return { version: LAYOUT_VERSION, workspaces: liveWs, tabs: liveTabs, panes, last: { pane: count(j.last?.pane), tab: count(j.last?.tab), ws: count(j.last?.ws) }, ...(focused ? { focused } : {}) };
}

/** layout.json, checked; null when it is missing, too large, not ours or not a layout. */
export function readLayout(file: string): Layout | null {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > LAYOUT_MAX_BYTES) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return null;
    return parseLayout(readFileSync(file, 'utf8'));
  } catch { return null; }
}

/** How many panes the saved layout would bring back (0: nothing to restore). */
export function layoutPanes(file: string): number {
  return existsSync(file) ? readLayout(file)?.panes.length ?? 0 : 0;
}

// ---------- writing ----------

/** The file's text. Session ids and models that would not pass the check on the way back are not written either. */
export function layoutText(l: Omit<Layout, 'version'>, saved = new Date().toISOString()): string {
  const used = new Set(l.panes.map((p) => p.tab));
  const tabs = l.tabs.filter((t) => used.has(t.id));
  const usedWs = new Set(tabs.map((t) => t.workspace));
  return JSON.stringify({
    version: LAYOUT_VERSION, saved,
    ...(l.last ? { last: { pane: l.last.pane, tab: l.last.tab, ws: l.last.ws } } : {}),
    ...(l.focused && l.panes.some((p) => p.id === l.focused) ? { focused: l.focused } : {}),
    workspaces: l.workspaces.filter((w) => usedWs.has(w.id)).map((w) => ({ id: w.id, label: w.label, ...(w.tab && tabs.some((t) => t.id === w.tab) ? { tab: w.tab } : {}) })),
    tabs: tabs.map((t) => ({ id: t.id, workspace: t.workspace, label: t.label, ...(t.arr && (t.arr.tree || t.arr.zoom) ? { arr: { tree: t.arr.tree, zoom: t.arr.zoom } } : {}), ...(t.focus ? { focus: t.focus } : {}) })),
    panes: l.panes.map((p) => ({ id: p.id, tab: p.tab, label: p.label, name: p.name, cwd: p.cwd, kind: p.kind, session: isSessionId(p.session) ? p.session.toLowerCase() : null, model: knownModel(p.model) })),
  }, null, 2) + '\n';
}

/** Did a pane, or the session of a pane, go away between two layouts? (What the host waits a moment before forgetting.) */
export function layoutLoss(before: { panes: Pick<LayoutPane, 'id' | 'session'>[] }, after: { panes: Pick<LayoutPane, 'id' | 'session'>[] }): boolean {
  const now = new Map(after.panes.map((p) => [p.id, p.session]));
  return before.panes.some((p) => !now.has(p.id) || (!!p.session && !now.get(p.id)));
}

/** Write it whole or not at all: a new file readable by this user only, synced, then renamed over the old one. */
export function writeLayout(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

// ---------- older layouts ----------

/** How many earlier layouts are kept (in `layouts/` beside layout.json), and how far apart at most one is taken. */
export const LAYOUT_KEEP = 8;
export const LAYOUT_KEEP_EVERY_MS = 15 * 60_000;

export const layoutHistoryDir = (file: string) => join(dirname(file), 'layouts');
/** A kept layout's file name: its time, so names sort oldest first. */
export const historyName = (at: number) => `layout-${new Date(at).toISOString().replace(/[:.]/g, '-')}.json`;
const HISTORY_RE = /^layout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
const historyAt = (name: string): number => Date.parse(name.slice(7, -5).replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1:$2:$3.$4Z'));

/**
 * Before layout.json is replaced: is what it holds now kept as an earlier layout? When none is kept yet, when the
 * newest kept one is LAYOUT_KEEP_EVERY_MS old, or when the new one loses a pane or a session (what was there just
 * before something went is the one worth having). Pure.
 */
export function keepBefore(o: { newestAt: number | null; now: number; loses: boolean }): boolean {
  return o.loses || o.newestAt === null || o.now - o.newestAt >= LAYOUT_KEEP_EVERY_MS;
}

/** Which kept layouts go: all but the newest `keep`. Names of other files are never touched. Pure. */
export function historyToDrop(names: string[], keep = LAYOUT_KEEP): string[] {
  const ours = names.filter((n) => HISTORY_RE.test(n)).sort();
  return ours.slice(0, Math.max(0, ours.length - keep));
}

/** The kept layouts, newest first. */
export function historyFiles(file: string): string[] {
  try { return readdirSync(layoutHistoryDir(file)).filter((n) => HISTORY_RE.test(n)).sort().reverse().map((n) => join(layoutHistoryDir(file), n)); } catch { return []; }
}

/**
 * Keep layout.json as it is now among the earlier layouts, when `keepBefore` says so and it is a good layout (a damaged
 * one is never kept). Then the oldest go beyond LAYOUT_KEEP. Never throws; returns whether it kept one.
 */
export function keepPrevious(file: string, o: { now: number; loses: boolean }): boolean {
  try {
    if (!existsSync(file)) return false;
    const newest = historyFiles(file)[0];
    const newestAt = newest ? historyAt(newest.slice(newest.lastIndexOf('layout-'))) : null;
    if (!keepBefore({ newestAt: newestAt !== null && Number.isFinite(newestAt) ? newestAt : null, now: o.now, loses: o.loses })) return false;
    const text = readFileSync(file, 'utf8');
    if (!readLayout(file)) return false;
    const dir = layoutHistoryDir(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeLayout(join(dir, historyName(o.now)), text);
    for (const n of historyToDrop(readdirSync(dir))) rmSync(join(dir, n), { force: true });
    return true;
  } catch { return false; }
}

/** The newest earlier layout that reads as a good one, for when layout.json is damaged; null when there is none. */
export function newestGoodLayout(file: string): { layout: Layout; from: string } | null {
  for (const f of historyFiles(file)) { const l = readLayout(f); if (l) return { layout: l, from: f }; }
  return null;
}

// ---------- the restore plan ----------

export interface RestorePane {
  id: string; tab: string; label: string; name: string; cwd: string; kind: PaneKind;
  /** The line to type once the shell is up, and what it resumes; null for a plain terminal. */
  resume: { command: string; session: string; model: string | null } | null;
  /**
   * Its folder is gone: it opens in `cwd` (the home folder), and this is what it had, kept in layout.json as it was
   * (the folder, the session to resume there) until something else runs in the pane, so it comes back whole once the
   * folder is there again. `note` is shown in the pane (never typed).
   */
  away?: { cwd: string; session: string | null; model: string | null; note: string };
}
export interface RestorePlan {
  workspaces: LayoutWorkspace[];
  tabs: LayoutTab[];
  panes: RestorePane[];
  /** The counters to continue from, so no new id is one the layout used. */
  next: { pane: number; tab: number; ws: number };
  /** What was changed on the way, for the host's log. */
  notes: string[];
  /** Stage 6: the pane the owner was at. */
  focused?: string;
}

/**
 * What a starting host does with a layout: the same workspaces and tabs in the same order with the same ids, every pane a fresh
 * shell in its folder (`home` when the folder is gone), and for a pane that had a Claude Code session the resume
 * line. A ShiftBoss-started Claude pane comes back the same way (a shell, then the line), so the tab stays if Claude
 * exits. `raw` is the unchecked file content, only read to say why a session is not resumed.
 */
export function restorePlan(layout: Layout, o: { isDir: (path: string) => boolean; home: string; raw?: unknown }): RestorePlan {
  const notes: string[] = [];
  const rawPanes = new Map<string, any>();
  const r = o.raw as any;
  if (r && Array.isArray(r.panes)) for (const p of r.panes) if (p && typeof p.id === 'string') rawPanes.set(p.id, p);
  const panes: RestorePane[] = layout.panes.map((p) => {
    const gone = !o.isDir(p.cwd);
    const cwd = gone ? o.home : p.cwd;
    const was = rawPanes.get(p.id);
    if (was && was.session != null && !p.session) notes.push(`${p.id}: its Claude session id is not a session id, so it comes back as a plain terminal`);
    if (was && was.model != null && !p.model) notes.push(`${p.id}: its model is not a known model name, so --model is left out`);
    // Given again only while the folder is there: Claude Code is never handed a folder that does not exist.
    const command = p.session ? resumeCommand(p.session, p.model) : null;
    if (!gone) return { id: p.id, tab: p.tab, label: p.label, name: p.name, cwd, kind: p.kind, resume: command ? { command, session: p.session!, model: p.model } : null };
    // A session is found again by the folder it ran in (Claude Code looks it up there): from the home folder it would
    // not be found. The pane opens in the home folder and keeps its folder and session for when the folder is back.
    const session = command ? p.session : null;
    notes.push(`${p.id}: its folder is gone, so it opens in the home folder` + (session ? `; its Claude session ${session} is kept for when the folder is back` : ''));
    const note = `ShiftBoss: ${p.cwd} is not there any more, so this tab opened in your home folder.`
      + (session ? ` Its Claude Code session is kept: it resumes here once that folder is back and ShiftBoss's terminal starts again, or run claude --resume ${session} in that folder.` : ' It goes back there once the folder is back and ShiftBoss\'s terminal starts again.');
    return { id: p.id, tab: p.tab, label: p.label, name: p.name, cwd, kind: p.kind, resume: null, away: { cwd: p.cwd, session, model: session ? p.model : null, note } };
  });
  const num = (ids: string[], last = 0) => Math.max(0, last, ...ids.map((id) => Number(id.slice(1)) || 0));
  return {
    workspaces: layout.workspaces, tabs: layout.tabs, panes, notes, ...(layout.focused ? { focused: layout.focused } : {}),
    next: { pane: num(layout.panes.map((p) => p.id), layout.last?.pane), tab: num(layout.tabs.map((t) => t.id), layout.last?.tab), ws: num(layout.workspaces.map((w) => w.id), layout.last?.ws) },
  };
}
