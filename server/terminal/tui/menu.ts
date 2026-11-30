// The menus: what a right-click offers on a pane, on a tab and on a workspace's row, and what the sidebar's "menu"
// opens; where a menu is placed so it stays inside the screen, and which of its rows a click lands on. A session
// still in the other terminal has no menu: it comes over by itself. Pure, unit tested (test/tui.test.ts).
import { type Rect, textWidth } from './grid';

/** What was clicked. */
export type MenuTarget = { kind: 'pane'; pane: string } | { kind: 'tab'; tab: string } | { kind: 'workspace'; workspace: string } | { kind: 'main' } | { kind: 'none' };

export type MenuAct = 'rename-pane' | 'split-side' | 'split-stack' | 'swap' | 'zoom' | 'right-clicks' | 'close-pane' | 'new-tab' | 'rename-tab' | 'close-tab' | 'rename-workspace' | 'close-workspace' | 'remove-worktree' | 'keys' | 'leave' | 'settings' | 'reload';

export interface MenuItem {
  label: string; act: MenuAct;
  /** The pane, tab or workspace the action is for. */
  pane?: string; tab?: string; workspace?: string;
  /** The key that does the same after the prefix, shown at the right. */
  key?: string;
  /** Ends something: drawn in red. */
  danger?: boolean;
}

/** A menu: a heading (may be empty) and rows; null is a dividing line. */
export interface Menu { title: string; rows: (MenuItem | null)[] }

export interface MenuState { /** Is the focused pane shown alone because the owner zoomed it? */ zoomed: boolean; /** The focused pane (another pane's menu offers to swap with it). */ focus?: string | null; /** Workspaces whose folder is a linked git worktree (their menu offers to remove it). */ worktrees?: ReadonlySet<string>; /** Panes whose right-clicks go to their program. */ rightClicks: ReadonlySet<string>; }

/** The menu for what was clicked; null where there is none (empty space, a session that is not here yet). */
export function menuFor(target: MenuTarget, s: MenuState): Menu | null {
  if (target.kind === 'pane') {
    const pane = target.pane;
    return {
      title: '',
      rows: [
        { label: 'Rename pane', act: 'rename-pane', pane, key: 'P' },
        ...(s.focus && s.focus !== pane ? [{ label: 'Swap with focused pane', act: 'swap' as const, pane }] : []),
        { label: 'Split right', act: 'split-side', pane, key: 'v' },
        { label: 'Split down', act: 'split-stack', pane, key: '-' },
        { label: s.zoomed ? 'Leave zoom' : 'Zoom', act: 'zoom', pane, key: 'z' },
        { label: s.rightClicks.has(pane) ? 'Keep right-clicks here' : 'Send right-clicks to pane', act: 'right-clicks', pane },
        { label: 'Close pane', act: 'close-pane', pane, key: 'x', danger: true },
      ],
    };
  }
  if (target.kind === 'tab') return { title: '', rows: [{ label: 'New tab', act: 'new-tab', key: 'c' }, { label: 'Rename', act: 'rename-tab', tab: target.tab, key: 'T' }, { label: 'Close', act: 'close-tab', tab: target.tab, key: 'X', danger: true }] };
  if (target.kind === 'workspace') return { title: '', rows: [{ label: 'Rename', act: 'rename-workspace', workspace: target.workspace, key: 'W' }, { label: 'Close', act: 'close-workspace', workspace: target.workspace, key: 'D', danger: true }, ...(s.worktrees?.has(target.workspace) ? [{ label: 'Remove worktree', act: 'remove-worktree' as const, workspace: target.workspace, danger: true }] : [])] };
  if (target.kind === 'main') return MAIN_MENU;
  return null;
}

/** What the sidebar's "menu" opens. */
export const MAIN_MENU: Menu = { title: '', rows: [{ label: 'settings', act: 'settings', key: 's' }, { label: 'keybinds', act: 'keys', key: '?' }, { label: 'reload config', act: 'reload', key: 'R' }, { label: 'detach', act: 'leave', key: 'q' }] };

/** Rows above the first item: the heading and the line under it. */
const head = (m: Menu) => (m.title ? 2 : 0);

/** The menu's size, border included. */
export function menuSize(m: Menu): { w: number; h: number } {
  let inner = textWidth(m.title);
  for (const r of m.rows) if (r) inner = Math.max(inner, textWidth(r.label) + (r.key ? 3 + textWidth(r.key) : 0));
  return { w: Math.max(16, inner + 4), h: m.rows.length + head(m) + 2 };
}

/** The menu's rectangle with its corner at the pointer, moved as needed to stay on the screen. */
export function placeMenu(m: Menu, x: number, y: number, cols: number, rows: number): Rect {
  const { w, h } = menuSize(m);
  const cw = Math.min(w, cols), ch = Math.min(h, rows);
  return { x: Math.max(0, Math.min(x, cols - cw)), y: Math.max(0, Math.min(y, rows - ch)), w: cw, h: ch };
}

/** The screen row of menu row `i`. */
export const menuRowY = (m: Menu, r: Rect, i: number) => r.y + 1 + head(m) + i;

/** Which item a point is on: its index in `rows`, or null (the border, the heading, a dividing line, outside). */
export function menuRowAt(m: Menu, r: Rect, x: number, y: number): number | null {
  if (x <= r.x || x >= r.x + r.w - 1 || y >= r.y + r.h - 1) return null;
  const i = y - r.y - 1 - head(m);
  return i >= 0 && i < m.rows.length && m.rows[i] ? i : null;
}

/** The first item, and the next one up or down from `sel` (dividing lines are skipped; it stops at the ends). */
export function firstItem(m: Menu): number { return Math.max(0, m.rows.findIndex((r) => r)); }
export function stepItem(m: Menu, sel: number, step: 1 | -1): number {
  for (let i = sel + step; i >= 0 && i < m.rows.length; i += step) if (m.rows[i]) return i;
  return sel;
}

/** What is drawn where, as far as a click needs it. */
export interface Hits {
  /** The tab row, and each tab's columns on it. */
  tabRowY: number | null;
  tabs: { x0: number; x1: number; tabId: string }[];
  /** The sidebar: which workspace and which session each of its rows shows. */
  side: Rect | null;
  spaceRows: Map<number, string>;
  agentRows: Map<number, string>;
  /** Each pane's place. */
  boxes: { box: Rect; pane: string }[];
}

/** What a point is on: a workspace's row, a session's entry or a pane, a tab, or nothing with a menu. */
export function targetAt(h: Hits, x: number, y: number): MenuTarget {
  if (h.side && x >= h.side.x && x < h.side.x + h.side.w && y >= h.side.y && y < h.side.y + h.side.h) {
    const workspace = h.spaceRows.get(y);
    if (workspace) return { kind: 'workspace', workspace };
    const pane = h.agentRows.get(y);
    return pane ? { kind: 'pane', pane } : { kind: 'none' };
  }
  if (h.tabRowY !== null && y === h.tabRowY) {
    const t = h.tabs.find((k) => x >= k.x0 && x <= k.x1);
    return t ? { kind: 'tab', tab: t.tabId } : { kind: 'none' };
  }
  const b = h.boxes.find((k) => x >= k.box.x && x < k.box.x + k.box.w && y >= k.box.y && y < k.box.y + k.box.h);
  return b ? { kind: 'pane', pane: b.pane } : { kind: 'none' };
}
