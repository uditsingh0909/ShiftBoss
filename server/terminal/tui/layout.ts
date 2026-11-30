// Where everything goes on the screen, for any terminal size. Pure, unit tested (test/tui.test.ts).
//
//   sidebar │ tab row (1 row): the tabs of the current workspace, then +
//           │ panes: to the last row, there is no status line
//
// The sidebar is 25 columns and a rule until its edge is dragged (18 to 36 columns in all); folded, 3 columns and a
// rule; on a narrow terminal there is none. Its two areas share its height, half each until the line between them
// is dragged. These numbers are the ones the terminal app people come from uses. One pane
// in a tab fills the area with no box; two or more each get a box. The panes of a tab stand side by side, each as
// wide as the others, until the owner arranges them by hand (a split, a resize): then the tab has a tree (tree.ts)
// and its boxes come from that.
import type { Rect } from './grid';
import { leaves, place, type Tree } from './tree';

/** The open sidebar until its edge is dragged: 25 columns and the rule at its right. */
export const SIDE_W = 26;
/** The narrowest and the widest the edge can be dragged to, the rule included. */
export const SIDE_MIN_W = 18;
export const SIDE_MAX_W = 36;
/** Folded: a number and a state mark per row, and the rule. */
export const RAIL_W = 4;
/** Below this many columns there is no sidebar at all, open or folded. */
export const SIDE_MIN_COLS = 65;
/** How the sidebar's height is shared until the line between its areas is dragged: `spaces` gets this part. */
export const SIDE_SPLIT = 0.5;

/** A width for the open sidebar, kept within what it may be. */
export function clampSideWidth(w: number): number {
  return Math.max(SIDE_MIN_W, Math.min(SIDE_MAX_W, Math.round(Number.isFinite(w) ? w : SIDE_W)));
}
/** The width the sidebar gets while its edge is held with the pointer on column `x`: the rule goes under the pointer. */
export const sideWidthAt = (x: number) => clampSideWidth(x + 1);
/** A share of the height for `spaces`, kept within what it may be. */
export function clampSideSplit(r: number): number {
  return Number.isFinite(r) ? Math.max(0.1, Math.min(0.9, r)) : SIDE_SPLIT;
}
/** The share while the line between the areas is held with the pointer on row `y` of a sidebar that starts at `top` and is `h` rows high. */
export const sideSplitAt = (y: number, top: number, h: number) => (h > 0 ? clampSideSplit((y - top) / h) : SIDE_SPLIT);
/** The host's smallest pane (host.ts clamps to 20 x 5): boxes whose screens would be smaller are not drawn, the focused pane shows alone. */
export const MIN_INNER_COLS = 20;
export const MIN_INNER_ROWS = 5;

export type SideMode = 'open' | 'rail' | 'none';
export interface PaneSlot { /** Index into the tab's panes. */ index: number; /** The pane's place, border included when it has one. */ box: Rect; /** The program's screen. */ body: Rect; /** Drawn in a box (two or more panes show). */ boxed: boolean }

export interface Layout {
  cols: number; rows: number;
  side: Rect | null;
  sideMode: SideMode;
  tabRow: Rect;
  main: Rect;
  /** The panes drawn: all of the tab's, or only the focused one when zoomed. */
  panes: PaneSlot[];
  /** Only the focused pane is shown, because the owner asked or because the boxes would be too small. */
  zoomed: boolean;
  autoZoom: boolean;
  /** The boxes come from an arrangement made by hand. */
  manual: boolean;
  /** The terminal is too small to draw a pane. */
  tooSmall: boolean;
}

export interface LayoutInput {
  cols: number; rows: number;
  /** Panes in the current tab. */
  panes: number;
  /** Index of the focused pane in the tab. */
  focus: number;
  /** The owner's choice for the sidebar. */
  side: 'open' | 'folded';
  /** The open sidebar's width, when its edge was dragged. */
  sideWidth?: number;
  zoom: boolean;
  /** The tab's arrangement made by hand, with the tab's pane ids in the order `panes` and `focus` count them. */
  tree?: Tree | null;
  ids?: string[];
  /** Stage 5 (`tui.tab_bar_position`): the tab row at the top (the default) or at the bottom. */
  tabBar?: 'top' | 'bottom';
  /**
   * Stage 5 (`tui.pane_borders`): `auto` (the default) a box per pane once two or more show; `always` a box for a pane
   * alone too; `off` no boxes, an empty cell between panes.
   */
  borders?: 'auto' | 'always' | 'off';
}

const inset = (r: Rect): Rect => ({ x: r.x + 1, y: r.y + 1, w: r.w - 2, h: r.h - 2 });

export function computeLayout(o: LayoutInput): Layout {
  const cols = Math.max(1, Math.floor(o.cols)), rows = Math.max(1, Math.floor(o.rows));
  const tooSmall = cols < MIN_INNER_COLS || rows - 1 < MIN_INNER_ROWS;
  const sideMode: SideMode = tooSmall || cols < SIDE_MIN_COLS ? 'none' : o.side === 'folded' ? 'rail' : 'open';
  const sideW = sideMode === 'open' ? clampSideWidth(o.sideWidth ?? SIDE_W) : sideMode === 'rail' ? RAIL_W : 0;
  const side: Rect | null = sideW ? { x: 0, y: 0, w: sideW, h: rows } : null;
  const bottom = o.tabBar === 'bottom';
  const tabRow: Rect = { x: sideW, y: bottom ? Math.max(0, rows - 1) : 0, w: cols - sideW, h: 1 };
  const main: Rect = { x: sideW, y: bottom ? 0 : 1, w: cols - sideW, h: Math.max(0, rows - 1) };
  const n = Math.max(0, Math.floor(o.panes));
  const base: Layout = { cols, rows, side, sideMode, tabRow, main, panes: [], zoomed: false, autoZoom: false, manual: false, tooSmall };
  if (tooSmall || n === 0) return base;
  const focus = Math.min(n - 1, Math.max(0, o.focus));
  const borders = o.borders ?? 'auto';
  // A box per pane; with borders off the body fills it but leaves an empty cell towards the pane on its right or under it.
  const boxed = (index: number, box: Rect): PaneSlot => (borders === 'off'
    ? { index, box, body: { x: box.x, y: box.y, w: box.w - (box.x + box.w < main.x + main.w ? 1 : 0), h: box.h - (box.y + box.h < main.y + main.h ? 1 : 0) }, boxed: false }
    : { index, box, body: inset(box), boxed: true });
  // One pane has no box: it fills the area (in a box of its own when borders are `always`).
  const alone = (): PaneSlot[] => [borders === 'always' && main.w - 2 >= MIN_INNER_COLS && main.h - 2 >= MIN_INNER_ROWS ? boxed(focus, main) : { index: focus, box: main, body: main, boxed: false }];
  if (n === 1) return { ...base, panes: alone() };
  // Arranged by hand: the tree's boxes, when it holds exactly this tab's panes. Too small for them: the focused one.
  const ids = o.ids ?? [];
  const inTree = leaves(o.tree ?? null);
  if (o.tree && ids.length === n && inTree.length === n && inTree.every((id) => ids.includes(id))) {
    const boxes = o.zoom ? null : place(o.tree, main);
    if (!boxes) return { ...base, manual: true, panes: alone(), zoomed: true, autoZoom: !o.zoom };
    return { ...base, manual: true, panes: inTree.map((id) => boxed(ids.indexOf(id), boxes.get(id)!)) };
  }
  const each = Math.floor(main.w / n);
  const autoZoom = each - 2 < MIN_INNER_COLS || main.h - 2 < MIN_INNER_ROWS; // the border takes two of a box's columns and rows
  if (o.zoom || autoZoom) return { ...base, panes: alone(), zoomed: true, autoZoom };
  const panes: PaneSlot[] = [];
  let x = main.x;
  const spare = main.w - each * n; // left-over cells go to the first boxes
  for (let i = 0; i < n; i++) {
    const w = each + (i < spare ? 1 : 0);
    panes.push(boxed(i, { x, y: main.y, w, h: main.h }));
    x += w;
  }
  return { ...base, panes };
}

/**
 * The rows of the open sidebar, `h` rows high, with `split` of them for `spaces`: its heading, a blank row, the
 * workspaces, and "new … menu" in its last row; then the line between the areas, `agents` with the order switch,
 * a blank row and the entries down to the last row, where the fold control lies over the last entry row's end.
 * `spaces` gets at least 3 rows and leaves at least 3.
 */
export interface SideRows { /** Rows of `spaces`, its heading and "new … menu" included. */ spacesH: number; /** First row of the workspaces, and how many rows they get. */ spacesTop: number; spacesRoom: number; /** The "new … menu" row. */ footY: number; ruleY: number; agentsY: number; /** First row of the agents' entries, and how many rows they get. */ listTop: number; listRoom: number; foldY: number }

export function sideRows(h: number, split: number = SIDE_SPLIT): SideRows {
  const rows = Math.max(0, Math.floor(h));
  const spacesH = rows < 6 ? Math.ceil(rows / 2) : Math.max(3, Math.min(rows - 3, Math.round(rows * clampSideSplit(split))));
  const listTop = spacesH + 3;
  return { spacesH, spacesTop: 2, spacesRoom: Math.max(0, spacesH - 3), footY: spacesH - 1, ruleY: spacesH, agentsY: spacesH + 1, listTop, listRoom: Math.max(0, rows - listTop), foldY: rows - 1 };
}

/**
 * The rows of the folded sidebar: the workspaces in the upper half, a line, the agents under it, and the control
 * that opens it again in the last row. Under 7 rows there are only the workspaces.
 */
export interface RailRows { spacesRoom: number; /** The line between them; -1 when there is none. */ ruleY: number; agentsTop: number; agentsRoom: number; foldY: number }

export function railRows(h: number): RailRows {
  const rows = Math.max(0, Math.floor(h));
  if (rows < 7) return { spacesRoom: rows, ruleY: -1, agentsTop: rows, agentsRoom: 0, foldY: rows - 1 };
  const spacesRoom = Math.ceil(rows / 2);
  return { spacesRoom, ruleY: spacesRoom, agentsTop: spacesRoom + 1, agentsRoom: Math.max(0, rows - spacesRoom - 2), foldY: rows - 1 };
}

/**
 * A list of entries that may not all fit: `heights` rows each, `room` rows to show them in, drawn from entry
 * `start`. Whole entries only. `max` is the last entry that can be first (from it on, everything to the end fits);
 * `start` is kept within it; `shown` is how many entries are drawn from there.
 */
export interface ListScroll { start: number; max: number; shown: number }

export function listScroll(heights: number[], room: number, start: number): ListScroll {
  if (!heights.length || room <= 0) return { start: 0, max: 0, shown: 0 };
  const hOf = (i: number) => Math.min(room, Math.max(1, heights[i]));
  let max = heights.length, used = 0;
  for (let i = heights.length - 1; i >= 0; i--) {
    if (used + hOf(i) > room) break;
    used += hOf(i); max = i;
  }
  max = Math.min(max, heights.length - 1);
  const from = Math.max(0, Math.min(max, Math.floor(start) || 0));
  let shown = 0;
  used = 0;
  for (let i = from; i < heights.length; i++) {
    if (used + hOf(i) > room) break;
    used += hOf(i); shown++;
  }
  return { start: from, max, shown };
}

/** Where a list starts so that entry `target` shows: as it is when it already does, else moved by as little as it takes. */
export function listReveal(heights: number[], room: number, start: number, target: number): number {
  let s = listScroll(heights, room, start);
  if (target < 0 || target >= heights.length) return s.start;
  if (target < s.start) return target;
  while (target >= s.start + s.shown && s.start < s.max) s = listScroll(heights, room, s.start + 1);
  return s.start;
}

/** A list's scroll bar on `track` rows: where its thumb starts and how long it is. Null when everything fits. */
export function listThumb(track: number, s: ListScroll): { top: number; size: number } | null {
  if (s.max <= 0 || track <= 0) return null;
  const total = s.max + s.shown;
  if (total <= 0) return null;
  const size = Math.max(1, Math.min(track, Math.round((s.shown * track) / total)));
  const free = track - size;
  return { top: free <= 0 ? 0 : Math.max(0, Math.min(free, Math.round((s.start * free) / s.max))), size };
}

/** The entry a list starts at when its scroll bar's thumb is put with its first row on row `top` of the track. */
export function listStartAtThumb(track: number, s: ListScroll, top: number): number {
  const t = listThumb(track, s);
  if (!t) return 0;
  const free = track - t.size;
  if (free <= 0) return 0;
  return Math.round((Math.max(0, Math.min(free, top)) * s.max) / free);
}

/** The entry a list starts at when row `row` of its scroll bar is clicked: the thumb's middle goes to that row. */
export function listStartAtRow(track: number, s: ListScroll, row: number): number {
  const t = listThumb(track, s);
  return t ? listStartAtThumb(track, s, Math.max(0, Math.min(track - 1, row)) - Math.floor(t.size / 2)) : 0;
}

/** The window of `total` rows that fits `room` and holds row `focus`. */
export const windowTop = (total: number, room: number, focus: number) => (total <= room ? 0 : Math.max(0, Math.min(total - room, focus - Math.floor(room / 2))));

/**
 * A pane's scroll bar, on the rows of its right edge: where the thumb is and how long, for `max` lines of
 * scroll-back of which `scroll` are scrolled back. At the bottom when nothing is scrolled back; null without
 * scroll-back or without room.
 */
export function scrollThumb(track: number, max: number, scroll: number): { top: number; size: number } | null {
  if (track < 1 || max <= 0) return null;
  const size = Math.max(1, Math.min(track, Math.round((track * track) / (track + max))));
  const free = track - size;
  const back = Math.max(0, Math.min(max, scroll));
  return { top: Math.round(free * (1 - back / max)), size };
}

/** How far back a click or a drag on row `row` of the scroll bar scrolls: the thumb's middle goes to that row. */
export function scrollAtRow(track: number, max: number, row: number): number {
  const t = scrollThumb(track, max, 0);
  if (!t) return 0;
  const free = track - t.size;
  if (free <= 0) return 0;
  const top = Math.max(0, Math.min(free, row - Math.floor(t.size / 2)));
  return Math.round(max * (1 - top / free));
}

/** Which rect a point is in, for the mouse. */
export function inRect(r: Rect | null, x: number, y: number): boolean {
  return !!r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

// ---------- the tab row ----------

/** A tab is at least this wide; its name sits in the middle with two columns each side. */
export const TAB_MIN_W = 8;
/** The " + " after the tabs, and each of the " < " and " > " that appear when the tabs do not all fit. */
export const TAB_PLUS_W = 3;
export const TAB_ARROW_W = 3;

/** How wide a tab is for a name of `nameWidth` columns. */
export const tabWidth = (nameWidth: number) => Math.max(TAB_MIN_W, nameWidth + 4);

/** The first tab the row can start at so that the last one still shows in full: the longest run of whole tabs at the end that fits. */
export function maxTabScroll(widths: number[], available: number): number {
  if (!widths.length) return 0;
  let start = widths.length - 1, used = widths[widths.length - 1];
  for (let i = widths.length - 2; i >= 0; i--) {
    if (used + 1 + widths[i] > available) break;
    used += 1 + widths[i]; start = i;
  }
  return start;
}

/** The tab the row starts at so that tab `focused` sits nearest the middle of `available` columns. */
export function centredTabScroll(focused: number, widths: number[], available: number): number {
  let best = focused, bestDist = Infinity;
  for (let start = 0; start <= focused; start++) {
    let before = 0;
    for (let i = start; i < focused; i++) before += widths[i] + 1;
    if (before >= available) continue;
    const dist = Math.abs(before * 2 + Math.min(widths[focused], available - before) - available);
    if (dist <= bestDist) { bestDist = dist; best = start; }
  }
  return best;
}

export interface TabSlot { /** Index into the tabs. */ index: number; x: number; /** Columns it gets, and how many it would take in full. */ w: number; full: number }
export interface TabStrip {
  /** The tabs do not all fit: " < " and " > " scroll them. */
  overflow: boolean;
  /** The first tab drawn, and the last one that can be first. */
  scroll: number; max: number;
  tabs: TabSlot[];
  /** Where " < " and " > " start (null when everything fits), and where " + " is. */
  left: number | null; right: number | null;
  plus: { x: number; w: number };
  /** Where a … says that tabs are hidden before the first and after the last one drawn. */
  moreLeft: number | null; moreRight: number | null;
}

/**
 * Where the tabs go on a row of `w` columns from `x`: each as wide as its name asks (`widths`), one column between
 * two, then " + ". When they do not all fit, " < " at the left and " > " before the " + " scroll them one tab at
 * a time, starting at tab `scroll`; with `reveal` set, the row starts where that tab sits nearest the middle. The
 * last tab drawn may be cut.
 */
export function tabStrip(widths: number[], x: number, w: number, scroll: number, reveal: number | null = null): TabStrip {
  const n = widths.length, end = x + Math.max(0, w);
  const total = widths.reduce((a, b) => a + b, 0) + Math.max(0, n - 1) + TAB_PLUS_W;
  const overflow = total > w && w >= TAB_MIN_W + TAB_PLUS_W + 2 * TAB_ARROW_W;
  const available = Math.max(0, w - TAB_PLUS_W - (overflow ? 2 * TAB_ARROW_W : 0));
  const max = overflow ? maxTabScroll(widths, available) : 0;
  const from = !overflow ? 0 : reveal !== null && reveal >= 0 && reveal < n ? Math.min(max, centredTabScroll(reveal, widths, available)) : Math.max(0, Math.min(max, Math.floor(scroll) || 0));
  const tabRight = Math.max(x, end - TAB_PLUS_W - (overflow ? TAB_ARROW_W : 0));
  let cx = overflow ? x + TAB_ARROW_W : x;
  const tabs: TabSlot[] = [];
  for (let i = from; i < n; i++) {
    const tw = Math.min(widths[i], tabRight - cx);
    if (tw <= 0) break;
    tabs.push({ index: i, x: cx, w: tw, full: widths[i] });
    cx += tw + 1;
    if (tw < widths[i]) break;
  }
  const plusX = overflow ? tabRight + TAB_ARROW_W : Math.min(cx, end);
  const first = tabs[0]?.index ?? 0, last = tabs.length ? tabs[tabs.length - 1].index : n - 1;
  return {
    overflow, scroll: from, max, tabs,
    left: overflow ? x : null, right: overflow ? tabRight : null,
    plus: { x: plusX, w: Math.max(0, Math.min(TAB_PLUS_W, end - plusX)) },
    moreLeft: tabs.length && first > 0 && w > 0 ? (overflow ? x + TAB_ARROW_W : x) : null,
    moreRight: tabs.length && last + 1 < n && w > 0 ? (overflow ? tabRight - 1 : end - 1) : null,
  };
}

/** A popup's width or height as written: cells ("40", 40) or a share of the area ("80%"); null when it is neither. */
export function popupSize(v: string | undefined, of: number): number | null {
  if (v === undefined) return null;
  const s = String(v).trim();
  const pc = /^(\d{1,3})%$/.exec(s);
  if (pc) return Math.floor((of * Math.min(100, Number(pc[1]))) / 100);
  return /^\d{1,4}$/.test(s) ? Number(s) : null;
}

/**
 * Where a pane shown over the tab goes: a command of type `pane` (and the editor on the scroll-back) covers the pane
 * area, without a box; a `popup` is a box in the middle of it, half of each side unless told (cells or "80%"), 6 x 4
 * at least with its border, and its screen inside the border less a column on the right, as in the terminal app
 * people come from. Null when it does not fit.
 */
export function overlayGeometry(main: Rect, type: 'pane' | 'popup', size: { width?: string; height?: string } = {}): { box: Rect; body: Rect; boxed: boolean } | null {
  if (type === 'pane') return main.w >= 2 && main.h >= 1 ? { box: main, body: main, boxed: false } : null;
  const w = Math.min(main.w, Math.max(6, popupSize(size.width, main.w) ?? Math.max(6, Math.floor(main.w / 2))));
  const h = Math.min(main.h, Math.max(4, popupSize(size.height, main.h) ?? Math.max(4, Math.floor(main.h / 2))));
  if (w < 6 || h < 4) return null;
  const box: Rect = { x: main.x + Math.floor((main.w - w) / 2), y: main.y + Math.floor((main.h - h) / 2), w, h };
  const iw = w - 2;
  return { box, body: { x: box.x + 1, y: box.y + 1, w: iw <= 4 ? iw : iw - 1, h: h - 2 }, boxed: true };
}
