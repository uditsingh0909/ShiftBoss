// What the TUI remembers between runs: whether the sidebar is open or folded, how wide it was dragged and how its
// height is shared between its two areas, how its agents are ordered, and how the panes of a tab were arranged by
// hand. A small file in the data folder of this computer; it is not a
// setting and is never sent anywhere.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clampSideSplit, clampSideWidth, SIDE_MAX_W, SIDE_MIN_W } from './layout';
import { leaves, parseTree, type Tree } from './tree';

/**
 * `layouts`: the arrangement made by hand of each tab that has one (tree.ts), by the host's tab id. `host` says
 * which run of the terminal host those ids belong to (when it started): another run counts its tabs from 1 again.
 */
export interface TuiPrefs {
  side: 'open' | 'folded';
  /** The agents by workspace and tab, or the ones that need the owner first. */
  agents: 'grouped' | 'priority';
  /** The open sidebar's width in columns, once its edge was dragged; without it the sidebar has its usual width. */
  sideWidth?: number;
  /** The part of the sidebar's height `spaces` gets, once the line under it was dragged. */
  sideSplit?: number;
  layouts?: Record<string, Tree>; host?: string;
  /** The settings box's choices, once one was made (settings.ts): the look, the state marks, sound, notifications. */
  theme?: string;
  symbols?: boolean;
  sound?: boolean;
  toasts?: ToastDelivery;
  /**
   * Stage 6: where the owner was when the view last closed: the focused pane, each workspace's tab and each tab's pane.
   * Only a fallback for a host that does not say which pane has the focus (the host's own word comes first).
   */
  where?: Where;
}
export interface Where { pane?: string; tabs: Record<string, string>; focus: Record<string, string> }
/** Where notifications about agents show: nowhere (the default, as in the terminal app people come from), in the view, through the terminal, or as the system's. */
export type ToastDelivery = 'off' | 'inside' | 'terminal' | 'system';
export const TOAST_DELIVERIES: ToastDelivery[] = ['off', 'inside', 'terminal', 'system'];
export const DEFAULT_PREFS: TuiPrefs = { side: 'open', agents: 'grouped' };
export const PREFS_FILE = 'tui.json';
/** No more arrangements than this are kept. */
const MAX_LAYOUTS = 64;

/** The file's text as preferences; anything missing or wrong is the default. Pure. */
export function parsePrefs(text: string | null): TuiPrefs {
  try {
    const j = JSON.parse(text ?? '');
    // `list` is what 0.3.0 called the sidebar's fold.
    const out: TuiPrefs = { side: (j?.side ?? j?.list) === 'folded' ? 'folded' : 'open', agents: j?.agents === 'priority' ? 'priority' : 'grouped' };
    if (typeof j?.sideWidth === 'number' && Number.isFinite(j.sideWidth) && j.sideWidth >= SIDE_MIN_W && j.sideWidth <= SIDE_MAX_W) out.sideWidth = clampSideWidth(j.sideWidth);
    if (typeof j?.sideSplit === 'number' && Number.isFinite(j.sideSplit) && j.sideSplit > 0 && j.sideSplit < 1) out.sideSplit = clampSideSplit(j.sideSplit);
    if (typeof j?.theme === 'string' && /^[a-z0-9-]{1,32}$/.test(j.theme)) out.theme = j.theme;
    if (typeof j?.symbols === 'boolean') out.symbols = j.symbols;
    if (typeof j?.sound === 'boolean') out.sound = j.sound;
    if (TOAST_DELIVERIES.includes(j?.toasts)) out.toasts = j.toasts;
    const where = parseWhere(j?.where);
    if (where) out.where = where;
    const layouts: Record<string, Tree> = {};
    if (j?.layouts && typeof j.layouts === 'object' && !Array.isArray(j.layouts)) {
      for (const [tab, raw] of Object.entries(j.layouts).slice(0, MAX_LAYOUTS)) {
        const t = parseTree(raw);
        if (t && leaves(t).length > 1 && tab.length <= 64) layouts[tab] = t;
      }
    }
    if (Object.keys(layouts).length) { out.layouts = layouts; if (typeof j.host === 'string' && j.host.length <= 64) out.host = j.host; }
    return out;
  } catch { return { ...DEFAULT_PREFS }; }
}

const PANE_ID = /^p[1-9]\d{0,8}$/, TAB_ID = /^t[1-9]\d{0,8}$/, WS_ID = /^w[1-9]\d{0,8}$/;

/** `where` out of the file: ids of the host's shape only, at most MAX_LAYOUTS of each map. Pure. */
export function parseWhere(v: unknown): Where | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const j = v as Record<string, unknown>;
  const map = (m: unknown, k: RegExp, val: RegExp) => {
    const out: Record<string, string> = {};
    if (m && typeof m === 'object' && !Array.isArray(m)) for (const [a, b] of Object.entries(m).slice(0, MAX_LAYOUTS)) if (k.test(a) && typeof b === 'string' && val.test(b)) out[a] = b;
    return out;
  };
  const w: Where = { tabs: map(j.tabs, WS_ID, TAB_ID), focus: map(j.focus, TAB_ID, PANE_ID) };
  if (typeof j.pane === 'string' && PANE_ID.test(j.pane)) w.pane = j.pane;
  return w.pane || Object.keys(w.tabs).length || Object.keys(w.focus).length ? w : undefined;
}

/**
 * The pane the view opens on (stage 6): the one the host says has the focus (the owner's last view, a script's
 * `pane focus`, a pane opened from the dashboard), else the one the view had when it last closed, else none (the
 * first workspace's first tab). Pure.
 */
export function openingPane(panes: { pane_id: string; focused?: boolean }[], where?: Where): string | null {
  const host = panes.find((p) => p.focused === true);
  if (host) return host.pane_id;
  if (where?.pane && panes.some((p) => p.pane_id === where.pane)) return where.pane;
  return null;
}

/**
 * The arrangements to keep for the tabs that exist, in the host run `host`: those saved for another run are
 * dropped (its tab ids mean other tabs), and so are those of tabs that are gone. Pure.
 */
export function keepLayouts(p: TuiPrefs, host: string, tabs: string[]): TuiPrefs {
  const { layouts, host: saved, ...rest } = p;
  const kept: Record<string, Tree> = {};
  if (layouts && saved === host) for (const t of tabs) if (Object.hasOwn(layouts, t)) kept[t] = layouts[t];
  return Object.keys(kept).length ? { ...rest, layouts: kept, host } : rest;
}

/** The preferences with a tab's arrangement set, or taken out (null). Pure. */
export function withLayout(p: TuiPrefs, host: string, tab: string, tree: Tree | null): TuiPrefs {
  const { layouts, host: saved, ...rest } = p;
  const next: Record<string, Tree> = saved === host ? { ...(layouts ?? {}) } : {};
  if (tree && leaves(tree).length > 1) next[tab] = tree; else delete next[tab];
  return Object.keys(next).length ? { ...rest, layouts: next, host } : rest;
}

export function loadPrefs(dataDir: string): TuiPrefs {
  try { return parsePrefs(readFileSync(join(dataDir, PREFS_FILE), 'utf8')); } catch { return { ...DEFAULT_PREFS }; }
}

/** Best effort: a folder that cannot be written only means the choice is not remembered. */
export function savePrefs(dataDir: string, p: TuiPrefs): void {
  try { mkdirSync(dataDir, { recursive: true }); writeFileSync(join(dataDir, PREFS_FILE), JSON.stringify(p) + '\n', { mode: 0o600 }); } catch { /* not remembered */ }
}
