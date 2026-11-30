// `shiftboss tui` (server/terminal/tui/): its pure rules (layout, keys, modes, colours, the cell grid and its diff,
// workspaces, tabs and agents, the sidebar and the small boxes, the menus), and one run of the real thing: a terminal host in a temporary folder
// with throwaway shells, the TUI in a pseudo-terminal, and a terminal emulator standing in for the person's terminal.
import { afterAll, describe, expect, test } from 'bun:test';
import { version as PKG_VERSION } from '../package.json';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Terminal } from '@xterm/headless';
import { coalesceMoves, cursorMode, dropIndex, focusReport, gone, historyOnly, newPaneSize, tabInsertAt, KEPT_VIEWS, keptViews, openHost, SHELL_PATH, shellRefusal, shellRequest, sideOf, unknownOp } from '../server/terminal/tui/app';
import { dot, drawConfirm, hoverRect, noSideHits, paintHover, drawMenu, drawNote, drawPaneBox, drawPrompt, drawRail, drawScrollBar, drawSide, drawTabRow, fitRow } from '../server/terminal/tui/draw';
import { Emulator } from '../server/terminal/tui/emu';
import { editKey, type Field, field, insert, viewport } from '../server/terminal/tui/field';
import { BOLD, clip, CONT, DEFAULT, diff, DIM, Grid, INVERSE, ITALIC, RGB, safeChar, sgr, STRIKE, textWidth, UNDERLINE, WIDE } from '../server/terminal/tui/grid';
import { commandFor, decodeKeys, InputParser, inputMessages, isEsc, PREFIX_CTRL_B, PREFIX_CTRL_BACKSLASH, prefixFrom, type Key, type Token, typedKey } from '../server/terminal/tui/keys';
import { centredTabScroll, clampSideSplit, clampSideWidth, computeLayout, listReveal, listScroll, listStartAtRow, listStartAtThumb, listThumb, maxTabScroll, MIN_INNER_COLS, MIN_INNER_ROWS, RAIL_W, railRows, scrollAtRow, scrollThumb, SIDE_MAX_W, SIDE_MIN_COLS, SIDE_MIN_W, SIDE_SPLIT, SIDE_W, sideRows, sideSplitAt, sideWidthAt, tabStrip, tabWidth, windowTop } from '../server/terminal/tui/layout';
import { firstItem, MAIN_MENU, menuFor, menuRowAt, menuRowY, menuSize, placeMenu, stepItem, targetAt, type Hits, type Menu, type MenuState } from '../server/terminal/tui/menu';
import { desiredOuter, HOST_SAYS_MODES, kittyReply, ModeTracker, MOUSE_ANY, MOUSE_CLICK, MOUSE_DRAG, MOUSE_X10, NO_MODES, OUTER_BASE, outerSeq, seedModes, wantsMouse } from '../server/terminal/tui/modes';
import { encodeMouse, toPane, wantsReport, wheelKeys, type PaneMouse } from '../server/terminal/tui/mouse';
import { DEFAULT_PREFS, keepLayouts, loadPrefs, parsePrefs, PREFS_FILE, savePrefs, withLayout } from '../server/terminal/tui/prefs';
import { copiedNote, ordered, osc52, rowSpan, selectedText, wordSpan, type LineSource } from '../server/terminal/tui/select';
import { tabStates, agentRows, agentState, arrived, arrivingAs, cameOverNote, comingWhy, folderName, FROM_OTHER, holdAgents, isPlain, LEGACY_WORKSPACE, moveResultNotes, NO_LIST, otherSessions, paneState, plainWords, readList, shownName, spaceRows, tabsOf, tabText, waitWords, WHY, workspaceOf, workspaceText, worst, type AgentRow, type HostList, type HostPane, type HostTab, type HostWorkspace, type MoveView, type Snap, type SpaceRow } from '../server/terminal/tui/sidebar';
import { ERASE_LINE, serverCommand, transientLine } from '../server/terminal/tui/start';
import { colourDepth, HEX, nearest256, pickTheme, supportsTruecolor } from '../server/terminal/tui/theme';
import { inputFields, midAndWorst, openTrace, summaryLines, TRACE_ENV, traceLine } from '../server/terminal/tui/trace';
import { addPane, dividerAt, dividerFor, dividers, leaves, MIN_BOX_H, MIN_BOX_W, minSize, moveDivider, neighbour, parseTree, place, reconcile, removePane, resizePane, rowOf, splitPane, type Tree } from '../server/terminal/tui/tree';
import { opensTuiAfterMove } from '../server/terminal/driver';

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);
const str = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const kinds = (ts: Token[]) => ts.map((t) => t.t);

// ---------- layout ----------

describe('tui layout', () => {
  const lay = (cols: number, rows: number, panes: number, o: { focus?: number; side?: 'open' | 'folded'; zoom?: boolean; sideWidth?: number } = {}) =>
    computeLayout({ cols, rows, panes, focus: o.focus ?? 0, side: o.side ?? 'open', zoom: o.zoom ?? false, sideWidth: o.sideWidth });

  test('the sidebar on the left, the tab row on top of the rest, panes to the last row: there is no status line', () => {
    const l = lay(112, 22, 1);
    expect(l.side).toEqual({ x: 0, y: 0, w: SIDE_W, h: 22 }); // 25 columns and the rule, the whole height
    expect(l.sideMode).toBe('open');
    expect(l.tabRow).toEqual({ x: 26, y: 0, w: 86, h: 1 });
    expect(l.main).toEqual({ x: 26, y: 1, w: 86, h: 21 }); // down to the last row
    // one pane has no box: it fills the area
    expect(l.panes).toEqual([{ index: 0, box: l.main, body: l.main, boxed: false }]);
    expect(l).toMatchObject({ zoomed: false, autoZoom: false, manual: false, tooSmall: false });
  });

  test('two or more panes each get a box, side by side, with the program\'s screen inside', () => {
    const l = lay(112, 22, 2);
    expect(l.panes.map((p) => [p.index, p.boxed, p.box])).toEqual([[0, true, { x: 26, y: 1, w: 43, h: 21 }], [1, true, { x: 69, y: 1, w: 43, h: 21 }]]);
    expect(l.panes[0].body).toEqual({ x: 27, y: 2, w: 41, h: 19 }); // the border takes one cell on every side
    for (let n = 2; n <= 4; n++) {
      const m = lay(240, 40, n);
      expect(m.panes.length).toBe(n);
      expect(m.panes.reduce((w, p) => w + p.box.w, 0)).toBe(m.main.w);
      m.panes.forEach((p, i) => { if (i) expect(p.box.x).toBe(m.panes[i - 1].box.x + m.panes[i - 1].box.w); });
      expect(m.panes.every((p) => p.boxed && p.body.w === p.box.w - 2 && p.body.h === p.box.h - 2)).toBe(true);
    }
  });

  test('the sidebar is open, or folded to a rail of 3 columns and a rule, and there is none up to 64 columns', () => {
    expect(SIDE_MIN_COLS).toBe(65);
    expect(lay(SIDE_MIN_COLS, 30, 1)).toMatchObject({ sideMode: 'open', side: { x: 0, y: 0, w: 26, h: 30 }, main: { x: 26, w: 39 } });
    expect(lay(SIDE_MIN_COLS - 1, 30, 1)).toMatchObject({ sideMode: 'none', side: null, tabRow: { x: 0, y: 0, w: 64, h: 1 }, main: { x: 0, y: 1, w: 64, h: 29 } });
    expect(lay(112, 22, 1, { side: 'folded' })).toMatchObject({ sideMode: 'rail', side: { x: 0, y: 0, w: RAIL_W, h: 22 }, tabRow: { x: 4, w: 108 }, main: { x: 4, y: 1, w: 108, h: 21 } });
    expect(lay(SIDE_MIN_COLS - 1, 30, 1, { side: 'folded' }).sideMode).toBe('none');
  });

  test('the sidebar is as wide as its edge was dragged to, between 18 and 36 columns; the panes get the rest', () => {
    expect([SIDE_W, SIDE_MIN_W, SIDE_MAX_W]).toEqual([26, 18, 36]);
    expect(lay(112, 22, 1, { sideWidth: 30 })).toMatchObject({ side: { x: 0, y: 0, w: 30, h: 22 }, tabRow: { x: 30, w: 82 }, main: { x: 30, y: 1, w: 82, h: 21 } });
    expect([lay(112, 22, 1, { sideWidth: 5 }).side!.w, lay(112, 22, 1, { sideWidth: 90 }).side!.w, lay(112, 22, 1, { sideWidth: NaN }).side!.w]).toEqual([18, 36, 26]);
    expect(lay(112, 22, 1, { side: 'folded', sideWidth: 30 }).side!.w).toBe(RAIL_W); // folded is folded, whatever the width
    expect([clampSideWidth(17), clampSideWidth(18), clampSideWidth(27.4), clampSideWidth(36), clampSideWidth(37)]).toEqual([18, 18, 27, 36, 36]);
    // while the edge is held, the rule is under the pointer: the pointer on column 29 makes it 30 columns
    expect([sideWidthAt(29), sideWidthAt(25), sideWidthAt(0), sideWidthAt(200)]).toEqual([30, 26, 18, 36]);
    // two boxes still fit beside the widest sidebar on the narrowest terminal that has one, or the focused pane shows alone
    for (let w = SIDE_MIN_W; w <= SIDE_MAX_W; w++) for (const p of lay(SIDE_MIN_COLS, 22, 2, { sideWidth: w }).panes) expect(p.body.w).toBeGreaterThanOrEqual(MIN_INNER_COLS);
  });

  test('boxes whose screens would be smaller than the host allows give way to the focused pane alone', () => {
    const fits = lay(26 + 2 * 22, 22, 2); // two boxes of 22 columns: 20 inside
    expect(fits.panes.map((p) => p.body.w)).toEqual([20, 20]);
    const tight = lay(26 + 2 * 22 - 1, 22, 2, { focus: 1 });
    expect(tight).toMatchObject({ zoomed: true, autoZoom: true });
    expect(tight.panes).toEqual([{ index: 1, box: tight.main, body: tight.main, boxed: false }]);
    expect(lay(200, 7, 2)).toMatchObject({ zoomed: true, autoZoom: true }); // 6 rows under the tab row: a box would leave 4
  });

  test('zoom shows only the focused pane, without a box; one pane is never "zoomed"', () => {
    const z = lay(200, 30, 3, { focus: 2, zoom: true });
    expect(z).toMatchObject({ zoomed: true, autoZoom: false });
    expect(z.panes).toEqual([{ index: 2, box: z.main, body: z.main, boxed: false }]);
    expect(lay(200, 30, 1, { zoom: true }).zoomed).toBe(false);
    expect(lay(200, 30, 0).panes).toEqual([]);
  });

  test('every size: nothing outside the screen, and a pane\'s screen is never smaller than the host allows', () => {
    for (let cols = 1; cols <= 230; cols += 7) for (let rows = 1; rows <= 60; rows += 3) for (let n = 0; n <= 5; n++) for (const side of ['open', 'folded'] as const) for (const zoom of [false, true]) {
      const l = lay(cols, rows, n, { side, zoom, focus: n - 1 });
      const rects = [l.side, l.tabRow, l.main, ...l.panes.flatMap((p) => [p.box, p.body])].filter(Boolean) as { x: number; y: number; w: number; h: number }[];
      for (const r of rects) expect(r.x >= 0 && r.y >= 0 && r.x + r.w <= l.cols && r.y + r.h <= l.rows && r.w >= 0 && r.h >= 0).toBe(true);
      if (l.tooSmall) { expect(l.panes).toEqual([]); continue; }
      for (const p of l.panes) expect(p.body.w >= MIN_INNER_COLS && p.body.h >= MIN_INNER_ROWS).toBe(true);
      if (n) expect(l.panes.length).toBeGreaterThan(0);
    }
    expect(lay(19, 30, 1).tooSmall).toBe(true);
    expect(lay(80, 5, 1).tooSmall).toBe(true);
    expect(lay(20, 6, 1)).toMatchObject({ tooSmall: false, panes: [{ body: { x: 0, y: 1, w: 20, h: 5 } }] });
  });

  test('the rows of the sidebar: spaces in the upper half with "new … menu" in its last row, a line, agents, and the fold control in the last row', () => {
    expect(sideRows(22)).toEqual({ spacesH: 11, spacesTop: 2, spacesRoom: 8, footY: 10, ruleY: 11, agentsY: 12, listTop: 14, listRoom: 8, foldY: 21 });
    expect(sideRows(9)).toEqual({ spacesH: 5, spacesTop: 2, spacesRoom: 2, footY: 4, ruleY: 5, agentsY: 6, listTop: 8, listRoom: 1, foldY: 8 }); // an odd height: the extra row is spaces'
    expect(sideRows(30)).toMatchObject({ spacesH: 15, spacesRoom: 12, footY: 14, listTop: 18, listRoom: 12 });
    // the line between them dragged: each area keeps at least 3 rows
    expect(sideRows(22, 0.25)).toMatchObject({ spacesH: 6, spacesRoom: 3, footY: 5, ruleY: 6, listTop: 9, listRoom: 13 });
    expect(sideRows(22, 0.99)).toMatchObject({ spacesH: 19, ruleY: 19, agentsY: 20, listRoom: 0 }); // 0.9 at most, and 3 rows left for agents
    expect(sideRows(22, 0)).toMatchObject({ spacesH: 3, spacesRoom: 0, footY: 2, listTop: 6, listRoom: 16 });
    expect(sideRows(6)).toMatchObject({ spacesH: 3, footY: 2, ruleY: 3, agentsY: 4, foldY: 5 });
    expect([SIDE_SPLIT, clampSideSplit(0.5), clampSideSplit(0), clampSideSplit(2), clampSideSplit(NaN)]).toEqual([0.5, 0.5, 0.1, 0.9, 0.5]);
    expect([sideSplitAt(11, 0, 22), sideSplitAt(5, 0, 20), sideSplitAt(0, 0, 22), sideSplitAt(40, 0, 22), sideSplitAt(3, 0, 0)]).toEqual([0.5, 0.25, 0.1, 0.9, 0.5]);
    // folded: the workspaces in the upper half, a line, the agents, the control in the last row
    expect(railRows(22)).toEqual({ spacesRoom: 11, ruleY: 11, agentsTop: 12, agentsRoom: 9, foldY: 21 });
    expect(railRows(12)).toEqual({ spacesRoom: 6, ruleY: 6, agentsTop: 7, agentsRoom: 4, foldY: 11 });
    expect(railRows(6)).toEqual({ spacesRoom: 6, ruleY: -1, agentsTop: 6, agentsRoom: 0, foldY: 5 }); // under 7 rows: only the workspaces
    expect([windowTop(3, 5, 2), windowTop(10, 4, 0), windowTop(10, 4, 5), windowTop(10, 4, 9)]).toEqual([0, 0, 3, 6]);
  });

  test('a list longer than its area: whole entries from where it is scrolled to, and no further than its end', () => {
    const two = (n: number) => Array.from({ length: n }, () => 2);
    expect(listScroll(two(3), 8, 0)).toEqual({ start: 0, max: 0, shown: 3 }); // all of it fits
    expect(listScroll(two(5), 8, 0)).toEqual({ start: 0, max: 1, shown: 4 });
    expect(listScroll(two(5), 8, 9)).toEqual({ start: 1, max: 1, shown: 4 }); // never past the end
    expect(listScroll(two(5), 9, 0)).toEqual({ start: 0, max: 1, shown: 4 }); // half an entry is not drawn
    expect(listScroll(two(5), 1, 3)).toEqual({ start: 3, max: 4, shown: 1 }); // an entry higher than the area still shows, one at a time
    expect(listScroll([1, 3, 2], 5, 0)).toEqual({ start: 0, max: 1, shown: 2 });
    expect(listScroll([1, 3, 2], 5, 1)).toEqual({ start: 1, max: 1, shown: 2 });
    expect(listScroll([], 8, 3)).toEqual({ start: 0, max: 0, shown: 0 });
    expect(listScroll(two(4), 0, 0)).toEqual({ start: 0, max: 0, shown: 0 });
    expect(listScroll(two(5), 8, -3).start).toBe(0);
    // moved to show an entry: by as little as it takes, and not at all when it already shows
    const ones = Array.from({ length: 20 }, () => 1);
    expect([listReveal(ones, 5, 0, 3), listReveal(ones, 5, 0, 5), listReveal(ones, 5, 0, 19), listReveal(ones, 5, 10, 2), listReveal(ones, 5, 4, -1), listReveal(ones, 5, 4, 99)]).toEqual([0, 1, 15, 2, 4, 4]);
    expect(listReveal(two(10), 8, 0, 6)).toBe(3);
    // its scroll bar: a thumb as long as the part that shows, where that part is
    expect(listThumb(8, listScroll(two(3), 8, 0))).toBeNull();
    expect(listThumb(8, listScroll(two(8), 8, 0))).toEqual({ top: 0, size: 4 });
    expect(listThumb(8, listScroll(two(8), 8, 2))).toEqual({ top: 2, size: 4 });
    expect(listThumb(8, listScroll(two(8), 8, 4))).toEqual({ top: 4, size: 4 });
    expect(listThumb(8, listScroll(two(50), 8, 0))).toEqual({ top: 0, size: 1 }); // never shorter than a row
    // a click beside the thumb puts its middle there; holding it moves the list with it
    const s = listScroll(two(8), 8, 0);
    expect([listStartAtRow(8, s, 0), listStartAtRow(8, s, 4), listStartAtRow(8, s, 7), listStartAtRow(8, s, 99)]).toEqual([0, 2, 4, 4]);
    expect([listStartAtThumb(8, s, -2), listStartAtThumb(8, s, 1), listStartAtThumb(8, s, 3), listStartAtThumb(8, s, 9)]).toEqual([0, 1, 3, 4]);
    expect(listStartAtRow(8, listScroll(two(3), 8, 0), 5)).toBe(0);
  });

  test('where the tabs go: as wide as their names ask, " + " after them, and " < " and " > " when they do not all fit', () => {
    expect([tabWidth(1), tabWidth(4), tabWidth(5), tabWidth(19)]).toEqual([8, 8, 9, 23]); // two columns each side, never under eight
    expect(tabStrip([8], 0, 40, 0)).toEqual({ overflow: false, scroll: 0, max: 0, tabs: [{ index: 0, x: 0, w: 8, full: 8 }], left: null, right: null, plus: { x: 9, w: 3 }, moreLeft: null, moreRight: null });
    expect(tabStrip([8, 9], 26, 86, 5)).toMatchObject({ overflow: false, scroll: 0, tabs: [{ index: 0, x: 26, w: 8 }, { index: 1, x: 35, w: 9 }], plus: { x: 45, w: 3 } }); // beside the sidebar; nothing to scroll
    expect(tabStrip([], 4, 40, 0)).toMatchObject({ overflow: false, tabs: [], plus: { x: 4, w: 3 } });
    // nine tabs of 13 columns on 40: three columns each for " < ", " > " and " + ", the rest for tabs, the last one cut
    const nine = Array.from({ length: 9 }, () => 13);
    expect(tabStrip(nine, 0, 40, 0)).toEqual({ overflow: true, scroll: 0, max: 7, tabs: [{ index: 0, x: 3, w: 13, full: 13 }, { index: 1, x: 17, w: 13, full: 13 }, { index: 2, x: 31, w: 3, full: 13 }], left: 0, right: 34, plus: { x: 37, w: 3 }, moreLeft: null, moreRight: 33 });
    expect(tabStrip(nine, 0, 40, 3)).toMatchObject({ scroll: 3, tabs: [{ index: 3 }, { index: 4 }, { index: 5 }], moreLeft: 3, moreRight: 33 });
    expect(tabStrip(nine, 0, 40, 99)).toMatchObject({ scroll: 7, tabs: [{ index: 7, x: 3, w: 13 }, { index: 8, x: 17, w: 13 }], moreLeft: 3, moreRight: null }); // the last two, whole
    // another tab became current: the row starts where it sits nearest the middle
    expect([tabStrip(nine, 0, 40, 0, 0).scroll, tabStrip(nine, 0, 40, 0, 4).scroll, tabStrip(nine, 0, 40, 0, 8).scroll, tabStrip(nine, 0, 40, 2, 99).scroll]).toEqual([0, 3, 7, 2]);
    expect([maxTabScroll([], 0), maxTabScroll([8, 13], 0), maxTabScroll([8, 13], 21), maxTabScroll([8, 13], 22), maxTabScroll([8, 13], 30)]).toEqual([0, 1, 1, 0, 0]);
    expect([centredTabScroll(0, nine, 28), centredTabScroll(4, nine, 28), centredTabScroll(4, nine, 60)]).toEqual([0, 3, 2]);
    // too narrow for the arrows: the tabs that fit, cut at the end
    expect(tabStrip(nine, 0, 16, 0)).toMatchObject({ overflow: false, tabs: [{ index: 0, x: 0, w: 13 }], left: null, right: null, plus: { x: 14, w: 2 } });
    for (let w = 0; w <= 60; w++) for (let sc = 0; sc < 10; sc++) {
      const st = tabStrip(nine, 5, w, sc);
      for (const t of st.tabs) expect(t.x >= 5 && t.x + t.w <= 5 + w && t.w > 0).toBe(true);
      expect(st.plus.x >= 5 && st.plus.x + st.plus.w <= 5 + Math.max(0, w)).toBe(true);
    }
  });
});

// ---------- keys ----------

describe('tui on Windows', () => {
  test('the cursor is a cell on Windows, the terminal\'s own elsewhere; the setting says otherwise', () => {
    expect([cursorMode('win32', undefined), cursorMode('linux', undefined), cursorMode('darwin', undefined)]).toEqual(['cell', 'native', 'native']);
    expect([cursorMode('linux', 'cell'), cursorMode('win32', 'native'), cursorMode('win32', 'bogus')]).toEqual(['cell', 'native', 'cell']);
  });

  test('no kitty keyboard flags are pushed on Windows, and focus reports are on there while the view has the mouse', () => {
    const m = { ...NO_MODES, kitty: 1 };
    expect(desiredOuter(m, { passthrough: true, mouse: true, cursor: true }).kitty).toBe(1);
    expect(desiredOuter(m, { passthrough: true, mouse: true, cursor: true, windows: true })).toMatchObject({ kitty: 0, focusEvents: true });
    expect(desiredOuter(m, { passthrough: true, mouse: false, cursor: true, windows: true }).focusEvents).toBe(false);
  });

  test('pointer moves in one read are thinned to the last; presses, releases, the wheel and drags with another button are kept', () => {
    const mv = (x: number, button = 3): Token => ({ t: 'mouse', x, y: 1, button, down: true, wheel: 0, motion: true, shift: false, alt: false, ctrl: false });
    const press: Token = { t: 'mouse', x: 9, y: 1, button: 0, down: true, wheel: 0, motion: false, shift: false, alt: false, ctrl: false };
    const out = coalesceMoves([mv(1), mv(2), mv(3), press, mv(4, 0), mv(5, 0), mv(6)]);
    expect(out.map((t) => (t.t === 'mouse' ? t.x : -1))).toEqual([3, 9, 5, 6]);
    expect([focusReport({ t: 'seq', data: bytes('\x1b[I') }), focusReport({ t: 'seq', data: bytes('\x1b[O') }), focusReport({ t: 'seq', data: bytes('\x1b[A') })]).toEqual(['in', 'out', null]);
  });
});

describe('tui order of tabs and workspaces', () => {
  test('where a dragged tab goes: before the tab whose middle is right of the pointer, else after the last; counted without it', () => {
    const hits = [{ id: 'a', x0: 10, x1: 17 }, { id: 'b', x0: 19, x1: 26 }, { id: 'c', x0: 28, x1: 35 }];
    const order = ['a', 'b', 'c'];
    expect([5, 12, 14, 20, 30, 34, 50].map((x) => tabInsertAt(hits, order, x))).toEqual([0, 0, 1, 1, 2, 3, 3]);
    expect([dropIndex(order, 'a', 3), dropIndex(order, 'c', 0), dropIndex(order, 'b', 1), dropIndex(order, 'b', 2)]).toEqual([2, 0, 1, 1]);
  });
});

describe('tui text fields', () => {
  const k = (name: Key['name'], o: Partial<Key> = {}): Key => ({ name, ...o });
  const c = (ch: string, o: Partial<Key> = {}): Key => ({ name: 'char', ch, ...o });
  const run = (f: Field, ...keys: Key[]) => keys.reduce((x, key) => editKey(x, key) ?? x, f);
  const at = (text: string, cursor: number): Field => ({ ...field(text), cursor });

  test('every key edits at the cursor, as in the terminal app people come from', () => {
    for (const [key, text, cursor, killed] of [
      [k('left'), 'one two', 3, ''], [c('b', { ctrl: true }), 'one two', 3, ''], [k('right'), 'one two', 5, ''], [c('f', { ctrl: true }), 'one two', 5, ''],
      [k('home'), 'one two', 0, ''], [c('a', { ctrl: true }), 'one two', 0, ''], [k('end'), 'one two', 7, ''], [c('e', { ctrl: true }), 'one two', 7, ''],
      [k('backspace'), 'onetwo', 3, ''], [c('h', { ctrl: true }), 'onetwo', 3, ''], [k('delete'), 'one wo', 4, ''], [c('d', { ctrl: true }), 'one wo', 4, ''],
      [c('b', { alt: true }), 'one two', 0, ''], [c('f', { alt: true }), 'one two', 7, ''],
      [c('u', { ctrl: true }), 'two', 0, 'one '], [c('k', { ctrl: true }), 'one ', 4, 'two'], [c('w', { ctrl: true }), 'two', 0, 'one '],
      [k('backspace', { alt: true }), 'two', 0, 'one '], [c('d', { alt: true }), 'one ', 4, 'two'], [c('c', { ctrl: true }), '', 0, ''],
    ] as [Key, string, number, string][]) {
      const f = editKey(at('one two', 4), key)!;
      expect([key, f.text, f.cursor, f.killed]).toEqual([key, text, cursor, killed]);
    }
    expect(run(at('one two', 4), c('u', { ctrl: true }), k('end'), c('y', { ctrl: true })).text).toBe('twoone ');
  });

  test('a field that opens holding a name has it selected: typing replaces it, Backspace clears it, a movement keeps it', () => {
    expect(run(field('build', { select: true }), c('x')).text).toBe('x');
    expect(run(field('build', { select: true }), k('backspace')).text).toBe('');
    expect(run(field('build', { select: true }), k('left'), c('x')).text).toBe('builxd');
    expect(field('', { select: true }).replace).toBe(false);
    expect(editKey(field('a'), k('enter'))).toBeNull(); // Enter and Esc are the box's
    expect(editKey(field('a'), k('esc'))).toBeNull();
  });

  test('a paste is one line, at the cursor; at most `max` characters; wide characters and emoji move as one', () => {
    expect(run(at('ab', 1), c('x\ny', { paste: true })).text).toBe('ax yb');
    expect(insert(field('', { max: 4 }), 'abcdef').text).toBe('abcd');
    const e = run(field('a👍🏽b'), k('left'), k('left'));
    expect(e.cursor).toBe(1);
    expect(run(e, k('delete')).text).toBe('ab');
  });

  test('a long value scrolls sideways: the cursor always shows, with as much before it as fits', () => {
    expect(viewport({ text: 'abcdefghij', cursor: 10 }, 5)).toEqual({ text: 'ghij', cursor: 4 });
    expect(viewport({ text: 'abcdefghij', cursor: 0 }, 5)).toEqual({ text: 'abcde', cursor: 0 });
    expect(viewport({ text: 'abc', cursor: 1 }, 10)).toEqual({ text: 'abc', cursor: 1 });
    expect(viewport({ text: '日本語', cursor: 3 }, 5)).toEqual({ text: '本語', cursor: 4 });
  });

  test('Alt+Backspace is read as a key', () => {
    expect(decodeKeys({ t: 'seq', data: Uint8Array.of(0x1b, 0x7f) })).toEqual([{ name: 'backspace', alt: true }]);
  });
});

describe('tui keys', () => {
  const feed = (...chunks: string[]) => { const p = new InputParser(); const out: Token[] = []; for (const c of chunks) out.push(...p.feed(Buffer.from(c, 'latin1'))); return { p, out }; };

  test('the prefix is Ctrl+b as a byte, in the kitty encoding and in the modifyOtherKeys encoding', () => {
    expect(kinds(feed('\x02').out)).toEqual(['prefix']);
    expect(kinds(feed('\x1b[98;5u').out)).toEqual(['prefix']);
    expect(kinds(feed('\x1b[98;133u').out)).toEqual(['prefix']); // Num Lock on
    expect(kinds(feed('\x1b[98:66;5:1u').out)).toEqual(['prefix']); // with alternate key and event type
    expect(kinds(feed('\x1b[27;5;98~').out)).toEqual(['prefix']);
    expect(feed('\x1b[98;5:3u').out).toEqual([]); // the key coming up is not a second press
  });

  test('the prefix is a setting: "ctrl+\\\\" makes it Ctrl+\\, and then Ctrl+b is typing', () => {
    expect(prefixFrom(undefined)).toBe(PREFIX_CTRL_B);
    expect(prefixFrom('ctrl+b')).toBe(PREFIX_CTRL_B);
    expect(prefixFrom('something else')).toBe(PREFIX_CTRL_B);
    for (const v of ['ctrl+\\', 'Ctrl+\\', 'ctrl-\\', 'C-\\', ' ctrl + \\ ', 'ctrl+\\\\', 'ctrl+backslash']) expect(prefixFrom(v)).toBe(PREFIX_CTRL_BACKSLASH);
    expect([PREFIX_CTRL_B.label, PREFIX_CTRL_B.byte, PREFIX_CTRL_B.code]).toEqual(['Ctrl+b', 0x02, 98]);
    expect([PREFIX_CTRL_BACKSLASH.label, PREFIX_CTRL_BACKSLASH.byte, PREFIX_CTRL_BACKSLASH.code]).toEqual(['Ctrl+\\', 0x1c, 92]);
    const p = new InputParser(PREFIX_CTRL_BACKSLASH);
    const all = (s: string) => p.feed(Buffer.from(s, 'latin1'));
    expect(kinds(all('\x1c'))).toEqual(['prefix']);
    expect(kinds(all('\x1b[92;5u\x1b[27;5;92~'))).toEqual(['prefix', 'prefix']);
    for (const s of ['\x02', '\x1b[98;5u', '\x1b[27;5;98~']) expect(inputMessages(all(s), false).map(str)).toEqual([s]);
  });

  test('the prefix split across chunks is still one prefix', () => {
    expect(kinds(feed('\x1b', '[98', ';5u').out)).toEqual(['prefix']);
    expect(kinds(feed('ab\x1b[9', '8;5ucd').out)).toEqual(['text', 'prefix', 'text']);
  });

  test('prefix twice is two prefix tokens (the second sends the key itself)', () => {
    expect(kinds(feed('\x02\x02').out)).toEqual(['prefix', 'prefix']);
    expect(kinds(feed('\x1b[98;5u\x1b[98;5u').out)).toEqual(['prefix', 'prefix']);
  });

  test('only Ctrl+b is the prefix: Ctrl+], Ctrl+\\, Ctrl+a, Ctrl+Shift+b and a plain b are typing', () => {
    for (const s of ['\x1d', '\x1c', '\x01', '\x1b[93;5u', '\x1b[92;5u', '\x1b[98;6u', '\x1b[98u', 'b']) {
      const { out } = feed(s);
      expect(out.some((t) => t.t === 'prefix')).toBe(false);
      expect(str(inputMessages(out, false)[0])).toBe(s);
    }
  });

  test('typed bytes reach the pane untouched, in order', () => {
    const typed = 'ls -la\r\x7f\tq\x1b[A\x1b[1;5C\x1bOP\x1bx\x1b[13;2u\x01\x04 héllo 漢字';
    const raw = Buffer.from(typed, 'utf8').toString('latin1');
    const { out } = feed(raw);
    expect(inputMessages(out, false).map(str).join('')).toBe(raw);
    // and the same when it arrives one byte at a time
    const p = new InputParser();
    const got: Token[] = [];
    for (const ch of raw) got.push(...p.feed(Buffer.from(ch, 'latin1')));
    got.push(...p.flush());
    expect(inputMessages(got, false).map(str).join('')).toBe(raw);
  });

  test('an escape sequence is never cut, even split across chunks', () => {
    const { out } = feed('\x1b', '[', 'A');
    expect(out).toEqual([{ t: 'seq', data: bytes('\x1b[A') }]);
    expect(inputMessages(feed('a\x1b[', '1;5Cb').out, false).map(str)).toEqual(['a\x1b[1;5Cb']);
  });

  test('Esc by itself is its own one-byte message, never merged with other typing', () => {
    const { p, out } = feed('\x1b');
    expect(out).toEqual([]);
    expect(p.pending).toBe(true);
    const esc = p.flush();
    expect(esc).toEqual([{ t: 'esc' }]);
    expect(p.pending).toBe(false);
    expect(inputMessages([{ t: 'text', data: bytes('ab') }, ...esc, { t: 'text', data: bytes('cd') }], false).map(str)).toEqual(['ab', '\x1b', 'cd']);
    // Alt+x and arrows are sequences, not Esc
    expect(inputMessages(feed('\x1bx\x1b[B').out, false).map(str)).toEqual(['\x1bx\x1b[B']);
  });

  test('Esc and Ctrl+C from a terminal with the keyboard protocol on are a message of their own too', () => {
    // CSI 27 u is Esc, CSI 99;5 u is Ctrl+C: the host counts them as an interrupt only when the message is just that key
    expect(inputMessages(feed('ab\x1b[27ucd').out, false).map(str)).toEqual(['ab', '\x1b[27u', 'cd']);
    expect(inputMessages(feed('ab\x1b[99;5ucd').out, false).map(str)).toEqual(['ab', '\x1b[99;5u', 'cd']);
    expect(inputMessages(feed('\x1b[27;1u').out, false).map(str)).toEqual(['\x1b[27;1u']);
    expect(inputMessages(feed('a\x1b[27;5;99~b').out, false).map(str)).toEqual(['a', '\x1b[27;5;99~', 'b']); // modifyOtherKeys
    // not an interrupt, so not cut out: the key going up again, Esc or c with something else held, other keys, Alt+Esc
    for (const seq of ['\x1b[27;1:3u', '\x1b[27;2u', '\x1b[99;6u', '\x1b[99;7u', '\x1b[99u', '\x1b[97;5u', '\x1b[A', '\x1b\x1b']) expect([seq, inputMessages(feed('a' + seq + 'b').out, false).map(str)]).toEqual([seq, ['a' + seq + 'b']]);
  });

  test('Ctrl+C is its own one-byte message', () => {
    expect(inputMessages(feed('ab\x03cd').out, false).map(str)).toEqual(['ab', '\x03', 'cd']);
    expect(inputMessages(feed('\x03').out, false).map(str)).toEqual(['\x03']);
  });

  test('the key after the prefix: the same keys as the terminal app people come from', () => {
    const cmd = (ch: string) => commandFor({ name: 'char', ch })?.name ?? null;
    const table: Record<string, string> = {
      c: 'new-tab', X: 'close-tab', T: 'rename-tab', n: 'tab-next', p: 'tab-prev',
      N: 'new-workspace', W: 'rename-workspace', D: 'close-workspace', w: 'navigate', g: 'goto',
      v: 'split-side', '-': 'split-stack', x: 'close-pane', z: 'zoom', r: 'resize', P: 'rename-pane',
      h: 'focus-left', j: 'focus-down', k: 'focus-up', l: 'focus-right', b: 'sidebar', '?': 'help', q: 'leave', d: 'leave',
      // copy mode, the mouse off and on (a key of this view only), reload, settings, edit scrollback, the notification's pane
      '[': 'scroll', M: 'mouse', R: 'reload', s: 'settings', e: 'edit-scrollback', o: 'open-toast',
    };
    for (const [ch, name] of Object.entries(table)) expect([ch, cmd(ch)]).toEqual([ch, name]);
    for (let n = 1; n <= 9; n++) expect(commandFor({ name: 'char', ch: String(n) })).toEqual({ name: 'goto-tab', n });
    expect(commandFor({ name: 'tab' })).toEqual({ name: 'pane-next' });
    expect(commandFor({ name: 'tab', shift: true })).toEqual({ name: 'pane-prev' });
    expect([commandFor({ name: 'left' }), commandFor({ name: 'down' }), commandFor({ name: 'up' }), commandFor({ name: 'right' })].map((c) => c?.name)).toEqual(['focus-left', 'focus-down', 'focus-up', 'focus-right']);
    expect(commandFor({ name: 'pageup' })).toEqual({ name: 'scroll-page' });
    expect(commandFor({ name: 'prefix' })).toEqual({ name: 'send-prefix' });
    // no command: keys of the old view that are gone (moving sessions by hand, the finder, settings there are none of), an
    // unknown key, a key held with Ctrl or Alt, pasted text, and names of the object the table lives in
    for (const ch of ['m', '/', 't', '(', ')', '0', 'y', 'f']) expect([ch, cmd(ch)]).toEqual([ch, null]);
    // stage 5: Shift and a direction swaps the pane with its neighbour, as in the terminal app people come from
    expect(['H', 'J', 'K', 'L'].map(cmd)).toEqual(['swap-left', 'swap-down', 'swap-up', 'swap-right']);
    for (const k of [{ name: 'char', ch: 'x', ctrl: true }, { name: 'char', ch: 'x', alt: true }, { name: 'char', ch: 'x', paste: true }, { name: 'tab', paste: true }, { name: 'enter' }, { name: 'esc' }, { name: 'char', ch: 'constructor' }, { name: 'char' }] as const) expect(commandFor(k)).toBeNull();
    // as the terminal sends them: Shift+Tab, and shifted keys in the kitty keyboard's form
    const key = (s: string) => decodeKeys(new InputParser().feed(bytes(s))[0]);
    expect(key('\x1b[Z')).toEqual([{ name: 'tab', shift: true }]);
    expect(commandFor(key('\x1b[Z')[0])).toEqual({ name: 'pane-prev' });
    expect(commandFor(key('\x1b[9;2u')[0])).toEqual({ name: 'pane-prev' });
    expect(commandFor(key('\t')[0])).toEqual({ name: 'pane-next' });
    expect(commandFor(key('\x1b[120;2u')[0])).toEqual({ name: 'close-tab' }); // Shift+x
    expect(commandFor(key('\x1b[116:84;2u')[0])).toEqual({ name: 'rename-tab' }); // Shift+t, with the shifted key named
    expect(commandFor(key('\x1b[100;2u')[0])).toEqual({ name: 'close-workspace' }); // Shift+d
    expect(commandFor(key('\x1b[47;2u')[0])).toEqual({ name: 'help' });
    expect(commandFor(key('\x1b[45u')[0])).toEqual({ name: 'split-stack' });
    expect(commandFor(key('X')[0])).toEqual({ name: 'close-tab' });
  });

  test('mouse events (SGR) are parsed and never typed', () => {
    const { out } = feed('\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<64;3;4M\x1b[<65;3;4M\x1b[<35;7;8M');
    const plain = { shift: false, alt: false, ctrl: false };
    expect(out).toEqual([
      { t: 'mouse', x: 9, y: 4, button: 0, down: true, wheel: 0, motion: false, ...plain },
      { t: 'mouse', x: 9, y: 4, button: 0, down: false, wheel: 0, motion: false, ...plain },
      { t: 'mouse', x: 2, y: 3, button: 0, down: true, wheel: -1, motion: false, ...plain },
      { t: 'mouse', x: 2, y: 3, button: 1, down: true, wheel: 1, motion: false, ...plain },
      { t: 'mouse', x: 6, y: 7, button: 3, down: true, wheel: 0, motion: true, ...plain },
    ]);
    expect(inputMessages(out, false)).toEqual([]);
    // a drag is the pointer moving with a button held; the keys held come with every report
    expect(feed('\x1b[<32;4;2M\x1b[<1;4;2M\x1b[<28;4;2M\x1b[<2;4;2m').out).toEqual([
      { t: 'mouse', x: 3, y: 1, button: 0, down: true, wheel: 0, motion: true, ...plain },
      { t: 'mouse', x: 3, y: 1, button: 1, down: true, wheel: 0, motion: false, ...plain },
      { t: 'mouse', x: 3, y: 1, button: 0, down: true, wheel: 0, motion: false, shift: true, alt: true, ctrl: true },
      { t: 'mouse', x: 3, y: 1, button: 2, down: false, wheel: 0, motion: false, ...plain },
    ]);
    // the wheel tilted sideways (stage 5): told apart, for a program that asked for the mouse; it is no click and no scroll
    expect(feed('\x1b[<66;3;4M\x1b[<67;3;4M').out).toEqual([
      { t: 'mouse', x: 2, y: 3, button: 2, down: true, wheel: 0, motion: false, ...plain, hwheel: -1 },
      { t: 'mouse', x: 2, y: 3, button: 3, down: true, wheel: 0, motion: false, ...plain, hwheel: 1 },
    ]);
    expect(kinds(feed('a\x1b[<0;1', '0;5Mb').out)).toEqual(['text', 'mouse', 'text']);
  });

  test('a mouse report that arrives in pieces, down to a byte at a time, is one report: nothing of it is ever typed', () => {
    const plain = { shift: false, alt: false, ctrl: false };
    const press: Token = { t: 'mouse', x: 11, y: 4, button: 0, down: true, wheel: 0, motion: false, ...plain };
    const report = '\x1b[<0;12;5M';
    // every way of cutting it in two, and one byte at a time
    for (let cut = 1; cut < report.length; cut++) expect([cut, feed(report.slice(0, cut), report.slice(cut)).out]).toEqual([cut, [press]]);
    expect(feed(...report).out).toEqual([press]);
    // a moment passes between the pieces (the timeout comes): what has begun is kept, not typed
    for (let cut = 3; cut < report.length; cut++) {
      const p = new InputParser();
      const got = [...p.feed(bytes(report.slice(0, cut))), ...p.flush()];
      expect([cut, got, p.pending]).toEqual([cut, [], true]);
      got.push(...p.feed(bytes(report.slice(cut))));
      expect([cut, got]).toEqual([cut, [press]]);
      expect(inputMessages(got, false)).toEqual([]);
    }
    // nothing follows for much longer: it is thrown away, and counted; its rest, when that comes after all, is thrown away too
    for (let cut = 3; cut < report.length; cut++) {
      const p = new InputParser();
      expect([...p.feed(bytes(report.slice(0, cut))), ...p.flush(), ...p.flush(true)]).toEqual([]);
      expect([p.pending, p.drops]).toEqual([false, 1]);
      const after = p.feed(bytes(report.slice(cut) + 'x'));
      expect([cut, after.map((t) => (t.t === 'text' ? str(t.data) : t.t)), p.lates]).toEqual([cut, ['x'], 1]); // only what was typed after it
    }
    // the ESC came alone and counted as the Esc key before the rest came: the rest is not typed and not acted on
    const p = new InputParser();
    expect([...p.feed(bytes('\x1b')), ...p.flush()]).toEqual([{ t: 'esc' }]);
    expect(p.feed(bytes('[<0;12;5M'))).toEqual([]);
    expect(p.lates).toBe(1);
    expect(p.feed(bytes('[<0;12;5M')).map((t) => t.t)).toEqual(['text']); // only right after: this one was typed
    const q = new InputParser();
    expect([...q.feed(bytes('\x1b')), ...q.flush(), ...q.feed(bytes('[<0;1')), ...q.feed(bytes('2;5M')), ...q.feed(bytes('ok'))].map((t) => (t.t === 'text' ? str(t.data) : t.t))).toEqual(['esc', 'ok']); // the rest in pieces too
    // "ESC [" counted as Alt+[ before the rest came: the same
    const r = new InputParser();
    expect([...r.feed(bytes('\x1b[')), ...r.flush()]).toEqual([{ t: 'seq', data: bytes('\x1b[') }]);
    expect(r.feed(bytes('<0;12;5m'))).toEqual([]);
    expect(r.feed(bytes('\x1b[<0;12;5M'))).toEqual([press]); // the next report is a report again
    // Esc, then real typing that only looks a little like it: typed
    const t = new InputParser();
    expect([...t.feed(bytes('\x1b')), ...t.flush(), ...t.feed(bytes('[<abc'))].map((x) => (x.t === 'text' ? str(x.data) : x.t))).toEqual(['esc', '[<abc']);
    const u = new InputParser();
    expect([...u.feed(bytes('\x1b')), ...u.flush(), ...u.feed(bytes('[A'))].map((x) => (x.t === 'text' ? str(x.data) : x.t))).toEqual(['esc', '[A']);
  });

  test('a key\'s sequence cut by a pause is never typed half: Esc and Alt+[ are keys, anything longer waits and is then dropped', () => {
    // an arrow with Ctrl held, cut after its parameters
    const p = new InputParser();
    expect([...p.feed(bytes('ab\x1b[1;5')), ...p.flush()].map((t) => (t.t === 'text' ? str(t.data) : t.t))).toEqual(['ab']);
    expect(p.pending).toBe(true);
    expect(p.feed(bytes('C'))).toEqual([{ t: 'seq', data: bytes('\x1b[1;5C') }]);
    const q = new InputParser();
    expect([...q.feed(bytes('\x1b[1;5')), ...q.flush(), ...q.flush(true)]).toEqual([]); // given up on: dropped, not typed
    expect([q.pending, q.drops]).toEqual([false, 1]);
    expect(q.feed(bytes('C')).map((t) => t.t)).toEqual(['text']); // (its last byte is then a letter someone typed, as far as anyone can tell)
    // Esc by itself and Alt+[ / Alt+O are what they were: keys, after the short wait
    expect(new InputParser().flush()).toEqual([]);
    for (const [typed, want] of [['\x1b', [{ t: 'esc' }]], ['\x1b[', [{ t: 'seq', data: bytes('\x1b[') }]], ['\x1bO', [{ t: 'seq', data: bytes('\x1bO') }]]] as [string, Token[]][]) {
      const k = new InputParser();
      expect([typed, k.feed(bytes(typed)), k.flush(), k.pending, k.drops]).toEqual([typed, [], want, false, 0]);
    }
    // the end of a paste cut in two: kept through the short wait, so the paste ends where it ends
    const v = new InputParser();
    const got = [...v.feed(bytes('\x1b[200~pasted\x1b[20')), ...v.flush(), ...v.feed(bytes('1~x'))];
    expect(got.map((t) => (t.t === 'text' ? `${t.paste ? 'paste:' : ''}${str(t.data)}` : t.t))).toEqual(['paste-start', 'paste:pasted', 'paste-end', 'x']);
    const w = new InputParser();
    expect([...w.feed(bytes('\x1b[200~pasted\x1b[20')), ...w.flush(), ...w.flush(true)].map((t) => (t.t === 'text' ? `${t.paste ? 'paste:' : ''}${str(t.data)}` : t.t))).toEqual(['paste-start', 'paste:pasted', 'paste:\x1b[20']); // never ended: it was text
  });

  test('the mouse in its oldest form (ESC [ M and three bytes) is read as the mouse too, whole or in pieces', () => {
    const plain = { shift: false, alt: false, ctrl: false };
    const x10 = (b: number, x: number, y: number) => '\x1b[M' + String.fromCharCode(32 + b, 33 + x, 33 + y);
    expect(feed(x10(0, 11, 4) + x10(3, 11, 4)).out).toEqual([
      { t: 'mouse', x: 11, y: 4, button: 0, down: true, wheel: 0, motion: false, ...plain },
      { t: 'mouse', x: 11, y: 4, button: 3, down: false, wheel: 0, motion: false, ...plain }, // let go: this form does not say which button
    ]);
    expect(feed(x10(2, 0, 0)).out).toMatchObject([{ t: 'mouse', x: 0, y: 0, button: 2, down: true }]);
    expect(feed(x10(64, 5, 6) + x10(65, 5, 6)).out.map((t) => (t.t === 'mouse' ? t.wheel : 0))).toEqual([-1, 1]);
    expect(feed(x10(32, 7, 8)).out).toMatchObject([{ t: 'mouse', x: 7, y: 8, button: 0, down: true, motion: true }]);
    expect(feed(...x10(0, 11, 4), 'a').out.map((t) => t.t)).toEqual(['mouse', 'text']); // a byte at a time
    expect(inputMessages(feed('a' + x10(0, 11, 4) + 'b').out, false).map(str)).toEqual(['ab']); // nothing of it is typed
    const p = new InputParser();
    expect([...p.feed(bytes(x10(0, 11, 4).slice(0, 4))), ...p.flush(), ...p.flush(true)]).toEqual([]); // half of one, and nothing more: dropped
    expect(p.drops).toBe(1);
  });

  test('the outer terminal\'s answers to the TUI are read, never typed into a pane', () => {
    const { out } = feed('\x1b[?5u\x1b[?62;22c');
    expect(out).toEqual([{ t: 'reply', kind: 'kitty', flags: 5 }, { t: 'reply', kind: 'da' }]);
    expect(inputMessages(out, true)).toEqual([]);
  });

  test('a paste is text: the prefix byte inside it is not a command; markers go only to a program that asked', () => {
    const { out } = feed('\x1b[200~rm \x02 d\x03\x1b[A\x1b[201~x');
    expect(kinds(out)).toEqual(['paste-start', 'text', 'paste-end', 'text']);
    expect(out[1]).toEqual({ t: 'text', data: bytes('rm \x02 d\x03\x1b[A'), paste: true });
    expect(inputMessages(out, true).map(str)).toEqual(['\x1b[200~rm \x02 d\x03\x1b[A\x1b[201~x']);
    expect(inputMessages(out, false).map(str)).toEqual(['rm \x02 d\x03\x1b[Ax']);
    // the end marker split across chunks
    const split = feed('\x1b[200~ab\x1b[20', '1~\x02');
    expect(kinds(split.out)).toEqual(['paste-start', 'text', 'paste-end', 'prefix']);
    expect(str((split.out[1] as { data: Uint8Array }).data)).toBe('ab');
  });

  test('keys for the TUI\'s own screens, in the legacy and the kitty encodings', () => {
    const keys = (s: string) => feed(s).out.flatMap((t) => decodeKeys(t));
    expect(keys('d?M')).toEqual([{ name: 'char', ch: 'd' }, { name: 'char', ch: '?' }, { name: 'char', ch: 'M' }]);
    expect(keys('\r\x7f\t').map((k) => k.name)).toEqual(['enter', 'backspace', 'tab']);
    expect(keys('\x1b[A\x1b[B\x1b[C\x1b[D\x1bOA\x1b[5~\x1b[6~').map((k) => k.name)).toEqual(['up', 'down', 'right', 'left', 'up', 'pageup', 'pagedown']);
    expect(keys('\x1b[100u')).toEqual([{ name: 'char', ch: 'd', shift: false, alt: false, ctrl: false }]);
    expect(keys('\x1b[47;2u')[0]).toMatchObject({ name: 'char', ch: '?' });
    expect(keys('\x1b[109;2u')[0]).toMatchObject({ name: 'char', ch: 'M' });
    expect(keys('\x1b[13u\x1b[27u').map((k) => k.name)).toEqual(['enter', 'esc']);
    expect(keys('\x1b[100;1:3u')).toEqual([]); // key release
    expect(keys('\x15')[0]).toMatchObject({ name: 'char', ch: 'u', ctrl: true });
    expect(decodeKeys({ t: 'esc' })).toEqual([{ name: 'esc' }]);
    expect(decodeKeys({ t: 'text', data: bytes('x\ry'), paste: true })).toEqual([{ name: 'char', ch: 'x', paste: true }, { name: 'char', ch: ' ', paste: true }, { name: 'char', ch: 'y', paste: true }]);
  });
});

// ---------- modes ----------

describe('tui modes', () => {
  const track = (...chunks: string[]) => { const m = new ModeTracker(); let q = 0; for (const c of chunks) q += m.feed(Buffer.from(c, 'latin1')).kittyQueries; return { m: m.modes, q }; };

  test('follows what the program asked for', () => {
    expect(track('').m).toEqual(NO_MODES);
    expect(track('\x1b[?2004h').m.bracketedPaste).toBe(true);
    expect(track('\x1b[?2004h\x1b[?2004l').m.bracketedPaste).toBe(false);
    expect(track('\x1b[?1h').m.appCursor).toBe(true);
    expect(track('\x1b[?1004h').m.focusEvents).toBe(true);
    expect(track('\x1b[?25l').m.cursorHidden).toBe(true);
    expect(track('\x1b[?25l\x1b[?25h').m.cursorHidden).toBe(false);
    expect(track('\x1b[?1;2004;25h').m).toMatchObject({ appCursor: true, bracketedPaste: true, cursorHidden: false });
    expect(track('\x1b=').m.appKeypad).toBe(true);
    expect(track('\x1b[4 q').m.cursorStyle).toBe(4);
    expect(track('\x1b[>4;2m').m.modifyOtherKeys).toBe(2);
    expect(track('\x1b[>4;2m\x1b[>4m').m.modifyOtherKeys).toBe(0);
  });

  test('kitty keyboard flags: push, pop, set, and a stack per screen', () => {
    expect(track('\x1b[>1u').m.kitty).toBe(1);
    expect(track('\x1b[>1u\x1b[>5u').m.kitty).toBe(5);
    expect(track('\x1b[>1u\x1b[>5u\x1b[<u').m.kitty).toBe(1);
    expect(track('\x1b[>1u\x1b[>5u\x1b[<2u').m.kitty).toBe(0);
    expect(track('\x1b[>1u\x1b[<9u').m.kitty).toBe(0);
    expect(track('\x1b[=5;1u').m.kitty).toBe(5);
    expect(track('\x1b[=5;1u\x1b[=2;2u').m.kitty).toBe(7);
    expect(track('\x1b[=7;1u\x1b[=2;3u').m.kitty).toBe(5);
    expect(track('\x1b[<u\x1b[>5u\x1b[>4;2m').m).toMatchObject({ kitty: 5, modifyOtherKeys: 2 }); // what Claude Code sends
    const alt = track('\x1b[>5u\x1b[?1049h');
    expect(alt.m).toMatchObject({ altScreen: true, kitty: 0 });
    expect(track('\x1b[>5u\x1b[?1049h\x1b[>1u\x1b[?1049l').m.kitty).toBe(5);
  });

  test('sequences split across chunks, the keyboard question counted, text and titles ignored', () => {
    expect(track('\x1b[?20', '04h').m.bracketedPaste).toBe(true);
    expect(track('\x1b', '[>', '5', 'u').m.kitty).toBe(5);
    expect(track('\x1b[?u').q).toBe(1);
    expect(track('a\x1b[?u\x1b[c\x1b[?', 'u').q).toBe(2);
    expect(track('plain [?2004h text').m).toEqual(NO_MODES);
    expect(track('\x1b]0;title [?2004h\x07\x1b]8;;http://x/?1h\x1b\\').m).toEqual(NO_MODES); // inside a title or a link: not a request
    expect(track('\x1b]0;t\x1b\\\x1b[?2004h').m.bracketedPaste).toBe(true);
    expect(track('\x1b[?25l\x1b[>5u\x1bc').m).toEqual(NO_MODES); // full reset
  });

  test('hover: what lights up under the pointer, and what does not', () => {
    const side = { ...noSideHits(), spaces: new Map([[2, 'w1'], [3, 'w2']]), agents: new Map([[9, 'p1'], [10, 'p1'], [11, 'p2'], [12, 'p2']]),
      newAt: { x0: 1, x1: 3, y: 6 }, menuAt: { x0: 21, x1: 24, y: 6 }, orderAt: { x0: 17, x1: 23, y: 8 }, foldAt: { x0: 24, x1: 24, y: 21 } };
    const tabs = { tabs: [{ x0: 26, x1: 33, tabId: 't1' }, { x0: 35, x1: 44, tabId: 't2' }], plus: { x0: 46, x1: 48 }, left: null, right: null, scroll: 0, max: 0 };
    const at = (x: number, y: number) => hoverRect(x, y, { tabY: 0, tabs, side, sideX: 0, sideW: 26 });
    expect(at(30, 0)).toEqual({ x: 26, y: 0, w: 8, h: 1 }); // a tab
    expect(at(47, 0)).toEqual({ x: 46, y: 0, w: 3, h: 1 }); // +
    expect(at(60, 0)).toBeNull(); // empty tab row
    expect(at(2, 6)).toEqual({ x: 1, y: 6, w: 3, h: 1 }); // new
    expect(at(22, 6)).toEqual({ x: 21, y: 6, w: 4, h: 1 }); // menu
    expect(at(5, 3)).toEqual({ x: 0, y: 3, w: 25, h: 1 }); // a workspace row, not the rule column
    expect(at(5, 12)).toEqual({ x: 0, y: 11, w: 25, h: 2 }); // both lines of an agent entry
    expect(at(25, 3)).toBeNull(); // the edge: it is dragged, not clicked
    expect(at(60, 12)).toBeNull(); // inside a pane
  });

  test('hover paints the plain background only: the current tab keeps its colour', () => {
    const th = pickTheme({ COLORTERM: 'truecolor' }, 'linux');
    const g = new Grid(10, 1);
    g.fill({ x: 0, y: 0, w: 5, h: 1 }, ' ', { bg: th.panelBg });
    g.fill({ x: 5, y: 0, w: 5, h: 1 }, ' ', { bg: th.blue });
    paintHover(g, { x: 0, y: 0, w: 10, h: 1 }, th);
    expect([g.bgAt(0, 0), g.bgAt(4, 0), g.bgAt(5, 0), g.bgAt(9, 0)]).toEqual([th.hoverBg, th.hoverBg, th.blue, th.blue]);
  });

  test('the outer mouse is the TUI\'s own: clicks, the wheel and drags, and off when the owner turns it off', () => {
    expect(desiredOuter(NO_MODES, { passthrough: true, mouse: true, cursor: true }).mouse).toBe('any'); // every move, for the hover light
    expect(desiredOuter(null, { passthrough: false, mouse: true, cursor: true }).mouse).toBe('any');
    expect(desiredOuter(NO_MODES, { passthrough: true, mouse: false, cursor: true }).mouse).toBe('off');
  });

  test('a program\'s mouse requests are kept: which reports (?9 ?1000 ?1002 ?1003), in which form (?1006 ?1015 ?1005), and ?1007', () => {
    expect(wantsMouse(NO_MODES)).toBe(false);
    expect(wantsMouse(null)).toBe(false);
    expect(track('\x1b[?1000h').m).toMatchObject({ mouse: MOUSE_CLICK, mouseSgr: false });
    expect(wantsMouse(track('\x1b[?9h').m)).toBe(true);
    const all = track('\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h').m;
    expect(all).toMatchObject({ mouse: MOUSE_CLICK | MOUSE_DRAG | MOUSE_ANY, mouseSgr: true, mouseUrxvt: false, mouseUtf8: false });
    expect(track('\x1b[?1000;1002;1006;1015h').m).toMatchObject({ mouse: MOUSE_CLICK | MOUSE_DRAG, mouseSgr: true, mouseUrxvt: true });
    // each request is taken back by itself: dropping "every move" leaves the clicks and drags that were asked for
    expect(track('\x1b[?1000h\x1b[?1002h\x1b[?1003h', '\x1b[?1003l').m.mouse).toBe(MOUSE_CLICK | MOUSE_DRAG);
    expect(track('\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h', '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l').m).toEqual(NO_MODES);
    expect(track('\x1b[?9h\x1b[?1005h').m).toMatchObject({ mouse: MOUSE_X10, mouseUtf8: true });
    expect(track('\x1b[?1000h\x1b[?1006h\x1bc').m).toEqual(NO_MODES); // a full reset forgets them
    expect(NO_MODES.altScroll).toBe(true);
    expect(track('\x1b[?1007l').m.altScroll).toBe(false);
    expect(track('\x1b[?1007l\x1b[?1007h').m.altScroll).toBe(true);
    expect(track('\x1b]0;[?1000h\x07').m.mouse).toBe(0); // in a title: not a request
  });

  test('the outer terminal reports every move (the hover light), whatever the program asked; switching modes still works both ways', async () => {
    const any = { ...NO_MODES, mouse: MOUSE_CLICK | MOUSE_ANY, mouseSgr: true };
    const a = desiredOuter(any, { passthrough: true, mouse: true, cursor: true });
    expect(a.mouse).toBe('any');
    expect(desiredOuter(any, { passthrough: false, mouse: true, cursor: true }).mouse).toBe('any'); // menus light up under the pointer too
    expect(desiredOuter(any, { passthrough: true, mouse: false, cursor: true }).mouse).toBe('off');
    expect(desiredOuter({ ...NO_MODES, mouse: MOUSE_CLICK | MOUSE_DRAG }, { passthrough: true, mouse: true, cursor: true }).mouse).toBe('any');
    const drag = { ...OUTER_BASE, mouse: 'drag' as const }, every = { ...OUTER_BASE, mouse: 'any' as const };
    expect(outerSeq(OUTER_BASE, every)).toBe('\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h');
    expect(outerSeq(drag, every)).toBe('\x1b[?1003h\x1b[?1006h');
    expect(outerSeq(every, drag)).toBe('\x1b[?1003l\x1b[?1000h\x1b[?1002h\x1b[?1006h');
    expect(outerSeq(every, OUTER_BASE)).toBe('\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l');
    const t = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const write = (d: string) => new Promise<void>((ok) => t.write(d, ok));
    await write(outerSeq(OUTER_BASE, drag));
    expect(t.modes.mouseTrackingMode).toBe('drag');
    await write(outerSeq(drag, every));
    expect(t.modes.mouseTrackingMode).toBe('any');
    await write(outerSeq(every, drag));
    expect(t.modes.mouseTrackingMode).toBe('drag');
    await write(outerSeq(drag, OUTER_BASE));
    expect(t.modes.mouseTrackingMode).toBe('none');
  });

  test('the outer terminal mirrors the focused pane while keys go to it, and is a plain keyboard otherwise', () => {
    const pane = { ...NO_MODES, bracketedPaste: true, appCursor: true, focusEvents: true, kitty: 5, modifyOtherKeys: 2, cursorHidden: true };
    expect(desiredOuter(pane, { passthrough: true, mouse: true, cursor: true })).toEqual({ bracketedPaste: true, appCursor: true, appKeypad: false, focusEvents: true, cursorHidden: true, kitty: 5, modifyOtherKeys: 2, cursorStyle: 0, mouse: 'any' });
    expect(desiredOuter(pane, { passthrough: false, mouse: true, cursor: true })).toEqual({ ...OUTER_BASE, bracketedPaste: true, mouse: 'any' });
    // bracketed paste stays on for a program that did not ask: a paste must never look like typing
    expect(desiredOuter(NO_MODES, { passthrough: true, mouse: false, cursor: false })).toEqual({ ...OUTER_BASE, bracketedPaste: true, cursorHidden: true });
    expect(desiredOuter(null, { passthrough: true, mouse: false, cursor: true })).toEqual({ ...OUTER_BASE, bracketedPaste: true });
  });

  test('switching and undoing: only what differs is sent, and going back to the start undoes everything', () => {
    const a = desiredOuter({ ...NO_MODES, appCursor: true, focusEvents: true, kitty: 5, modifyOtherKeys: 2 }, { passthrough: true, mouse: true, cursor: true });
    const b = desiredOuter({ ...NO_MODES, kitty: 1, cursorHidden: true }, { passthrough: true, mouse: true, cursor: true });
    expect(outerSeq(OUTER_BASE, a)).toBe('\x1b[?2004h\x1b[?1h\x1b[?1004h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[>5u\x1b[>4;2m');
    expect(outerSeq(a, b)).toBe('\x1b[?1l\x1b[?1004l\x1b[=1;1u\x1b[>4;0m\x1b[?25l');
    expect(outerSeq(b, OUTER_BASE)).toBe('\x1b[?2004l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[<u\x1b[?25h');
    expect(outerSeq(a, OUTER_BASE)).toBe('\x1b[?2004l\x1b[?1l\x1b[?1004l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[<u\x1b[>4;0m');
    expect(outerSeq(a, a)).toBe('');
    expect(outerSeq(OUTER_BASE, OUTER_BASE)).toBe('');
  });

  test('a real terminal ends where it started after mirror and undo', async () => {
    const t = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const a = desiredOuter({ ...NO_MODES, appCursor: true, focusEvents: true, bracketedPaste: true }, { passthrough: true, mouse: true, cursor: true });
    await new Promise<void>((ok) => t.write(outerSeq(OUTER_BASE, a), ok));
    expect(t.modes).toMatchObject({ applicationCursorKeysMode: true, bracketedPasteMode: true, sendFocusMode: true, mouseTrackingMode: 'any' });
    await new Promise<void>((ok) => t.write(outerSeq(a, OUTER_BASE), ok));
    expect(t.modes).toMatchObject({ applicationCursorKeysMode: false, bracketedPasteMode: false, sendFocusMode: false, mouseTrackingMode: 'none' });
  });

  test('a Claude Code pane starts with what Claude Code sets at startup; the keyboard question gets the flags in force', () => {
    expect(new ModeTracker(seedModes('claude')).modes).toMatchObject({ cursorHidden: true, focusEvents: true, kitty: 0 });
    expect(new ModeTracker(seedModes('shell')).modes).toEqual(NO_MODES);
    // a host of revision 5 says the real modes first on attach: nothing is guessed, and what it says is what holds
    expect(seedModes('claude', 4)).toEqual({ cursorHidden: true, focusEvents: true });
    expect([seedModes('claude', HOST_SAYS_MODES), seedModes('claude', 9), seedModes('shell', 5)]).toEqual([{}, {}, {}]);
    const replayed = new ModeTracker(seedModes('claude', 5));
    replayed.feed(bytes('\x1b[?2004h\x1b[?1l\x1b>\x1b[?1004h\x1b[?25l\x1b[>1u\x1b[H\x1b[2Jscreen'));
    expect(replayed.modes).toMatchObject({ bracketedPaste: true, appCursor: false, focusEvents: true, cursorHidden: true, kitty: 1 });
    const plain = new ModeTracker(seedModes('claude', 5));
    plain.feed(bytes('\x1b[?2004l\x1b[?1l\x1b>\x1b[?1004l\x1b[?25h\x1b[H\x1b[2J$ '));
    expect(plain.modes).toEqual(NO_MODES); // a session whose program hid nothing: its cursor shows
    expect(kittyReply(5)).toBe('\x1b[?5u');
  });
});

// ---------- the cell grid ----------

/** Read a real emulator's screen back as a Grid, to compare with what was meant to be drawn. */
function gridOf(t: Terminal): Grid {
  const g = new Grid(t.cols, t.rows);
  const b = t.buffer.active;
  for (let y = 0; y < t.rows; y++) for (let x = 0; x < t.cols; x++) {
    const c = b.getLine(b.baseY + y)!.getCell(x)!;
    let at = 0;
    if (c.isBold()) at |= BOLD; if (c.isDim()) at |= DIM; if (c.isItalic()) at |= ITALIC; if (c.isUnderline()) at |= UNDERLINE;
    if (c.isInverse()) at |= INVERSE; if (c.isStrikethrough()) at |= STRIKE;
    const fg = c.isFgDefault() ? DEFAULT : c.isFgRGB() ? RGB | c.getFgColor() : c.getFgColor();
    const bg = c.isBgDefault() ? DEFAULT : c.isBgRGB() ? RGB | c.getBgColor() : c.getBgColor();
    if (c.getWidth() === 0) g.set(x, y, ' ', fg, bg, at | CONT);
    else g.set(x, y, c.getChars() || ' ', fg, bg, at | (c.getWidth() === 2 ? WIDE : 0));
  }
  return g;
}
const sameGrid = (a: Grid, b: Grid) => {
  for (let i = 0; i < a.ch.length; i++) if (a.ch[i] !== b.ch[i] || a.fg[i] !== b.fg[i] || a.bg[i] !== b.bg[i] || a.at[i] !== b.at[i]) return `cell ${i % a.cols},${Math.floor(i / a.cols)}: ${JSON.stringify([a.ch[i], a.fg[i], a.bg[i], a.at[i]])} vs ${JSON.stringify([b.ch[i], b.fg[i], b.bg[i], b.at[i]])}`;
  return '';
};
const writeTo = (t: Terminal, s: string) => new Promise<void>((ok) => t.write(s, ok));

describe('tui cell grid', () => {
  test('SGR for default, 256 and true colour, and every attribute', () => {
    expect(sgr(DEFAULT, DEFAULT, 0)).toBe('\x1b[0m');
    expect(sgr(16, DEFAULT, 0)).toBe('\x1b[0;38;5;16m');
    expect(sgr(DEFAULT, 196, 0)).toBe('\x1b[0;48;5;196m');
    // the first 16 in the form every terminal knows, also one with no 256 colours
    expect([0, 2, 7, 8, 12, 15].map((c) => sgr(c, DEFAULT, 0))).toEqual(['\x1b[0;30m', '\x1b[0;32m', '\x1b[0;37m', '\x1b[0;90m', '\x1b[0;94m', '\x1b[0;97m']);
    expect([0, 4, 7, 8, 12, 15].map((c) => sgr(DEFAULT, c, 0))).toEqual(['\x1b[0;40m', '\x1b[0;44m', '\x1b[0;47m', '\x1b[0;100m', '\x1b[0;104m', '\x1b[0;107m']);
    expect(sgr(RGB | 0x102030, RGB | 0xffeedd, 0)).toBe('\x1b[0;38;2;16;32;48;48;2;255;238;221m');
    expect(sgr(RGB, DEFAULT, 0)).toBe('\x1b[0;38;2;0;0;0m'); // true-colour black is not "default"
    expect(sgr(DEFAULT, DEFAULT, BOLD | DIM | ITALIC | UNDERLINE | INVERSE | STRIKE)).toBe('\x1b[0;1;2;3;4;7;9m');
    expect(sgr(1, 2, BOLD | WIDE | CONT)).toBe('\x1b[0;1;31;42m'); // width marks are not styles
  });

  test('the first frame clears and draws only what is not blank; the same frame again writes nothing', () => {
    const g = new Grid(20, 4);
    g.text(2, 1, 'hello', { fg: 2, at: BOLD });
    expect(diff(null, g)).toBe('\x1b[0m\x1b[2J\x1b[2;3H\x1b[0;1;32mhello\x1b[0m');
    // with the view's own background under everything, the first frame draws every cell
    const based = new Grid(4, 2);
    based.text(1, 0, 'hi', { fg: 2 });
    based.base(255, 233);
    expect(diff(null, based)).toBe('\x1b[0m\x1b[2J\x1b[1;1H\x1b[0;38;5;255;48;5;233m \x1b[0;32;48;5;233mhi\x1b[0;38;5;255;48;5;233m \x1b[2;1H\x1b[0;38;5;255;48;5;233m    \x1b[0m');
    const kept = new Grid(4, 2); kept.text(0, 0, 'x', { fg: 3, bg: 5 }); kept.base(DEFAULT, DEFAULT); // nothing to give: the terminal's own stay
    expect([kept.fg[0], kept.bg[0], kept.fg[1], kept.bg[1]]).toEqual([3, 5, DEFAULT, DEFAULT]);
    kept.base(255, 233);
    expect([kept.fg[0], kept.bg[0], kept.fg[1], kept.bg[1]]).toEqual([3, 5, 255, 233]); // a cell's own colours are kept
    const same = new Grid(20, 4); same.copyFrom(g);
    expect(diff(g, same)).toBe('');
    expect(diff(new Grid(10, 4), g).startsWith('\x1b[0m\x1b[2J')).toBe(true); // another size: everything again
  });

  test('only changed runs are written, each with one cursor move; near changes share a run', () => {
    const a = new Grid(40, 3), b = new Grid(40, 3);
    a.text(0, 0, 'state: idle     next'); b.text(0, 0, 'state: working  next');
    expect(diff(a, b)).toBe('\x1b[1;8H\x1b[0mworking\x1b[0m');
    const c = new Grid(40, 3); c.copyFrom(b);
    c.set(0, 2, 'x'); c.set(3, 2, 'y'); c.set(30, 2, 'z', 3);
    expect(diff(b, c)).toBe('\x1b[3;1H\x1b[0mx  y\x1b[3;31H\x1b[0;33mz\x1b[0m');
  });

  test('wide characters take two cells, are written once, and the cursor is placed again after them', () => {
    const g = new Grid(10, 1);
    expect(g.text(0, 0, '漢字ab')).toBe(6);
    expect(g.at[0] & WIDE).toBe(WIDE); expect(g.at[1] & CONT).toBe(CONT);
    expect(g.toText()).toEqual(['漢字ab']);
    expect(diff(null, g)).toBe('\x1b[0m\x1b[2J\x1b[1;1H\x1b[0m漢\x1b[1;3H字\x1b[1;5Hab\x1b[0m');
    // a change in the second half redraws the character from its first half
    const h = new Grid(10, 1); h.copyFrom(g);
    h.set(1, 0, ' ', 5, DEFAULT, CONT);
    expect(diff(g, h).startsWith('\x1b[1;1H')).toBe(true);
    // a wide character that does not fit is not cut in half
    const n = new Grid(3, 1);
    expect(n.text(0, 0, 'a漢字')).toBe(3);
    expect(n.toText()).toEqual(['a漢']);
    const cut = new Grid(4, 1);
    cut.text(0, 0, 'ab漢字', {}, 3);
    expect(cut.toText()).toEqual(['ab']);
  });

  test('nothing in a cell can move the cursor or start a sequence', () => {
    expect(safeChar('\x1b')).toBe(' '); expect(safeChar('\n')).toBe(' '); expect(safeChar('\x9b')).toBe(' '); expect(safeChar('\x7f')).toBe(' ');
    expect(safeChar('a')).toBe('a'); expect(safeChar('')).toBe(' ');
    const g = new Grid(12, 1);
    g.text(0, 0, 'a\x1b[2Jb\x07c');
    expect(diff(null, g).replace('\x1b[0m\x1b[2J', '')).not.toMatch(/\x1b\[2J|\x07/);
  });

  test('clip and width', () => {
    expect(clip('billing-api', 8)).toBe('billing…');
    expect(clip('ops', 8)).toBe('ops');
    expect(textWidth('漢字ab')).toBe(6);
    expect(textWidth(clip('漢字漢字', 5))).toBeLessThanOrEqual(5);
  });

  test('a real terminal fed the diffs shows exactly the frame, for random frames', async () => {
    const cols = 37, rows = 9;
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const words = ['api', '漢字', 'é', '●', '│', 'needs you', ' ', 'x', '──', 'Ω'];
    const colours = [DEFAULT, DEFAULT, 2, 3, 196, RGB | 0x336699];
    const attrs = [0, 0, BOLD, DIM, INVERSE, ITALIC | UNDERLINE, STRIKE | BOLD];
    const frame = (from: Grid | null) => {
      const g = new Grid(cols, rows);
      if (from) g.copyFrom(from);
      // overwrite whole rows or pieces, so wide characters are replaced cleanly
      for (let k = 0; k < 6; k++) {
        const y = rnd(rows);
        if (rnd(3) === 0) g.fill({ x: 0, y, w: cols, h: 1 }, ' ');
        let x = rnd(3) === 0 ? 0 : rnd(cols);
        g.fill({ x, y, w: cols - x, h: 1 }, ' ');
        while (x < cols - 2) x += g.text(x, y, words[rnd(words.length)], { fg: colours[rnd(colours.length)], bg: colours[rnd(colours.length)], at: attrs[rnd(attrs.length)] }) + rnd(3);
      }
      return g;
    };
    const t = new Terminal({ cols, rows, allowProposedApi: true });
    let prev: Grid | null = null;
    for (let i = 0; i < 40; i++) {
      const next = frame(prev);
      await writeTo(t, diff(prev, next));
      expect(sameGrid(gridOf(t), next)).toBe('');
      prev = next;
    }
  });
});

describe('tui pane emulator', () => {
  test('colours, attributes and wide characters come out of the emulator as cells', async () => {
    const e = new Emulator(30, 4);
    await e.writeAsync('\x1b[1;31mR\x1b[0m\x1b[38;5;208mO\x1b[38;2;1;2;3;48;2;9;8;7mT\x1b[0m\x1b[2;3;4;7;9mA\x1b[0m 漢x\r\n\x1b[42mgreen\x1b[0m');
    const g = new Grid(40, 6);
    e.paint(g, { x: 5, y: 1, w: 30, h: 4 });
    const cell = (x: number, y = 1) => { const i = y * 40 + x; return [g.ch[i], g.fg[i], g.bg[i], g.at[i]]; };
    expect(cell(5)).toEqual(['R', 1, DEFAULT, BOLD]);
    expect(cell(6)).toEqual(['O', 208, DEFAULT, 0]);
    expect(cell(7)).toEqual(['T', RGB | 0x010203, RGB | 0x090807, 0]);
    expect(cell(8)).toEqual(['A', DEFAULT, DEFAULT, DIM | ITALIC | UNDERLINE | INVERSE | STRIKE]);
    expect(cell(10)).toEqual(['漢', DEFAULT, DEFAULT, WIDE]);
    expect(cell(11)[3]).toBe(CONT);
    expect(cell(12)[0]).toBe('x');
    expect(cell(5, 2)).toEqual(['g', DEFAULT, 2, 0]);
    expect(g.toText()[1]).toBe('     ROTA 漢x');
    expect(e.cursor).toEqual({ x: 5, y: 1 });
  });

  test('a narrower rectangle clips; scrolling back shows earlier lines; the emulator answers the program\'s questions', async () => {
    const e = new Emulator(10, 3, 100);
    const replies: string[] = [];
    e.onReply((d) => replies.push(d));
    await e.writeAsync('one\r\ntwo\r\nthree\r\nfour\r\nfive 漢字');
    const g = new Grid(8, 3);
    e.paint(g, { x: 0, y: 0, w: 8, h: 3 });
    expect(g.toText()).toEqual(['three', 'four', 'five 漢']); // the wide character that would be cut is left out
    expect(e.scrollMax).toBe(2);
    const back = new Grid(10, 3);
    e.paint(back, { x: 0, y: 0, w: 10, h: 3 }, 2);
    expect(back.toText()).toEqual(['one', 'two', 'three']);
    e.paint(back, { x: 0, y: 0, w: 10, h: 3 }, 99); // past the top: the top
    expect(back.toText()[0]).toBe('one');
    await e.writeAsync('\x1b[6n\x1b[c');
    expect(replies.join('')).toMatch(/^\x1b\[3;\d+R\x1b\[\?[0-9;]+c$/);
    e.resize(20, 5);
    expect([e.cols, e.rows]).toEqual([20, 5]);
    e.dispose();
  });
});

// ---------- a tab's panes arranged by hand ----------

describe('tui layout by hand', () => {
  const MAIN = { x: 28, y: 1, w: 148, h: 22 }; // a 176 x 24 terminal with the list open
  const leaf = (pane: string): Tree => ({ pane });
  /** a above b on the left half, c on the right half. */
  const T: Tree = { dir: 'row', ratio: 0.5, a: { dir: 'col', ratio: 0.5, a: leaf('a'), b: leaf('b') }, b: leaf('c') };
  const boxes = (t: Tree, r = MAIN) => Object.fromEntries(place(t, r) ?? []);

  test('the automatic row as a tree; a split gives the new pane half of the one it splits; closing one gives its room back', () => {
    expect(rowOf([])).toBeNull();
    expect(rowOf(['a'])).toEqual(leaf('a'));
    expect(rowOf(['a', 'b'])).toEqual({ dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('b') });
    expect(leaves(rowOf(['a', 'b', 'c']))).toEqual(['a', 'b', 'c']);
    expect(Object.values(boxes(rowOf(['a', 'b', 'c'])!)).map((b) => b.w)).toEqual([49, 50, 49]); // thirds
    const side = splitPane(leaf('a'), 'a', 'b', 'row'), stack = splitPane(side, 'a', 'c', 'col');
    expect(side).toEqual({ dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('b') });
    expect(stack).toEqual({ dir: 'row', ratio: 0.5, a: { dir: 'col', ratio: 0.5, a: leaf('a'), b: leaf('c') }, b: leaf('b') });
    expect(splitPane(side, 'nobody', 'z', 'row')).toBe(side); // nothing to split: unchanged
    expect(leaves(T)).toEqual(['a', 'b', 'c']);
    expect(leaves(null)).toEqual([]);
    expect(removePane(T, 'b')).toEqual({ dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('c') });
    expect(removePane(T, 'c')).toEqual({ dir: 'col', ratio: 0.5, a: leaf('a'), b: leaf('b') });
    expect(removePane(T, 'nobody')).toBe(T);
    expect(removePane(leaf('a'), 'a')).toBeNull();
    expect(removePane(null, 'a')).toBeNull();
  });

  test('boxes fill the room exactly, side by side or stacked, and no box goes under the smallest size', () => {
    expect(boxes(T)).toEqual({ a: { x: 28, y: 1, w: 74, h: 11 }, b: { x: 28, y: 12, w: 74, h: 11 }, c: { x: 102, y: 1, w: 74, h: 22 } });
    expect(boxes(leaf('a'))).toEqual({ a: MAIN });
    expect(minSize(leaf('a'))).toEqual({ w: MIN_BOX_W, h: MIN_BOX_H });
    expect(minSize(T)).toEqual({ w: 2 * MIN_BOX_W, h: 2 * MIN_BOX_H });
    // a share that would leave a box too small is held at the smallest box
    const thin = { dir: 'row' as const, ratio: 0.02, a: leaf('a'), b: leaf('b') };
    expect(boxes(thin)).toEqual({ a: { x: 28, y: 1, w: 22, h: 22 }, b: { x: 50, y: 1, w: 126, h: 22 } });
    expect(boxes({ ...thin, ratio: 0.98 }).b.w).toBe(22);
    expect(boxes({ dir: 'col', ratio: 0.02, a: leaf('a'), b: leaf('b') }).a.h).toBe(7);
    // too small for the tree: no boxes at all (the view then shows the focused pane alone)
    expect(place(T, { x: 0, y: 0, w: 43, h: 22 })).toBeNull();
    expect(place(T, { x: 0, y: 0, w: 44, h: 13 })).toBeNull();
    expect(place(T, { x: 0, y: 0, w: 44, h: 14 })).not.toBeNull();
    for (const r of [MAIN, { x: 0, y: 0, w: 61, h: 17 }, { x: 5, y: 3, w: 44, h: 14 }]) {
      const b = Object.values(boxes(T, r));
      expect(b.reduce((n, x) => n + x.w * x.h, 0)).toBe(r.w * r.h);
      expect(b.every((x) => x.w >= MIN_BOX_W && x.h >= MIN_BOX_H)).toBe(true);
    }
  });

  test('a border is the two cells where two boxes meet; a drag moves it as far as the smallest boxes allow', () => {
    const [root, inner] = dividers(T, MAIN);
    expect(root).toEqual({ path: '', dir: 'row', rect: MAIN, at: 102 });
    expect(inner).toEqual({ path: 'a', dir: 'col', rect: { x: 28, y: 1, w: 74, h: 22 }, at: 12 });
    expect(dividerAt(T, MAIN, 101, 5)?.path).toBe(''); // the left boxes' right border
    expect(dividerAt(T, MAIN, 102, 20)?.path).toBe(''); // the right box's left border
    expect(dividerAt(T, MAIN, 50, 11)?.path).toBe('a'); // the upper box's bottom border
    expect(dividerAt(T, MAIN, 50, 12)?.path).toBe('a'); // the lower box's top border
    expect(dividerAt(T, MAIN, 50, 10)).toBeNull(); // inside a pane
    expect(dividerAt(T, MAIN, 120, 12)).toBeNull(); // the stacked border ends where its split ends
    expect(dividerAt(T, MAIN, 103, 5)).toBeNull();
    expect(dividerAt(T, MAIN, 28, 5)).toBeNull(); // the outer edge is no border between panes
    expect(dividerAt(T, { x: 0, y: 0, w: 30, h: 10 }, 15, 5)).toBeNull(); // too small: nothing is drawn, nothing to grab
    expect(boxes(moveDivider(T, root, 110))).toMatchObject({ a: { w: 82 }, b: { w: 82 }, c: { x: 110, w: 66 } });
    expect(boxes(moveDivider(T, root, 0)).c).toEqual({ x: 50, y: 1, w: 126, h: 22 }); // not past the smallest box
    expect(boxes(moveDivider(T, root, 999)).c).toEqual({ x: 154, y: 1, w: 22, h: 22 });
    expect(boxes(moveDivider(T, inner, 15))).toMatchObject({ a: { h: 14 }, b: { y: 15, h: 8 }, c: { h: 22 } });
    expect(boxes(moveDivider(T, inner, 2)).a.h).toBe(7);
    expect(moveDivider(leaf('a'), root, 50)).toEqual(leaf('a'));
  });

  test('resize by keys moves the pane\'s own border: the one on its right or under it, else the one on its other side', () => {
    expect(dividerFor(T, MAIN, 'a', 'right')?.path).toBe('');
    expect(dividerFor(T, MAIN, 'c', 'left')?.path).toBe(''); // c is at the right edge: its left border
    expect(dividerFor(T, MAIN, 'a', 'down')?.path).toBe('a');
    expect(dividerFor(T, MAIN, 'b', 'up')?.path).toBe('a'); // b is at the bottom: the border above it
    expect(dividerFor(T, MAIN, 'c', 'up')).toBeNull(); // c fills the height: no border above or under it
    expect(boxes(resizePane(T, MAIN, 'a', 'right', 2))).toMatchObject({ a: { w: 76 }, c: { x: 104, w: 72 } });
    expect(boxes(resizePane(T, MAIN, 'a', 'left', 2))).toMatchObject({ a: { w: 72 }, c: { x: 100, w: 76 } });
    expect(boxes(resizePane(T, MAIN, 'c', 'left', 4)).c).toMatchObject({ x: 98, w: 78 });
    expect(boxes(resizePane(T, MAIN, 'a', 'down', 1))).toMatchObject({ a: { h: 12 }, b: { y: 13, h: 10 } });
    expect(boxes(resizePane(T, MAIN, 'b', 'up', 1))).toMatchObject({ a: { h: 10 }, b: { y: 11, h: 12 } });
    expect(resizePane(T, MAIN, 'c', 'up', 1)).toBe(T);
    expect(resizePane(T, MAIN, 'nobody', 'left', 1)).toBe(T);
    // in a row of three, the middle pane's keys move the border on its right; the inner split comes before the outer
    const row = rowOf(['a', 'b', 'c'])!;
    expect(dividerFor(row, MAIN, 'b', 'right')?.path).toBe('b');
    expect(dividerFor(row, MAIN, 'a', 'right')?.path).toBe('');
    expect(dividerFor(row, MAIN, 'c', 'right')?.path).toBe('b');
    let t: Tree = T;
    for (let i = 0; i < 100; i++) t = resizePane(t, MAIN, 'a', 'left', 2); // held down: it stops at the smallest box
    expect(boxes(t).a.w).toBe(22);
  });

  test('sessions come and go without the view: a place whose session ended closes, a session with no place gets one', () => {
    expect(reconcile(T, ['a', 'b', 'c'], MAIN)).toBe(T);
    expect(reconcile(T, ['a', 'c'], MAIN)).toEqual({ dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('c') });
    expect(reconcile(T, [], MAIN)).toBeNull();
    expect(reconcile(null, [], MAIN)).toBeNull();
    expect(reconcile(null, ['a'], MAIN)).toEqual(leaf('a'));
    // the largest box is split: side by side when it is wide, stacked when it is not
    expect(addPane(T, MAIN, 'd')).toEqual({ ...T, b: { dir: 'row', ratio: 0.5, a: leaf('c'), b: leaf('d') } });
    expect(addPane(leaf('a'), MAIN, 'b')).toEqual({ dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('b') });
    expect(addPane(leaf('a'), { x: 0, y: 0, w: 60, h: 40 }, 'b')).toEqual({ dir: 'col', ratio: 0.5, a: leaf('a'), b: leaf('b') });
    expect(addPane(T, MAIN, 'a')).toBe(T); // already has a place
    expect(leaves(addPane(T, { x: 0, y: 0, w: 10, h: 5 }, 'd'))).toEqual(['a', 'b', 'c', 'd']); // even with no room to draw it
    expect(leaves(reconcile(T, ['a', 'c', 'e', 'f'], MAIN))).toEqual(['a', 'e', 'c', 'f']);
    // a pane that was asked for beside or under another one goes there
    expect(reconcile(T, ['a', 'b', 'c', 'e'], MAIN, (p) => (p === 'e' ? { target: 'b', dir: 'row' } : undefined))).toEqual({ ...T, a: { dir: 'col', ratio: 0.5, a: leaf('a'), b: { dir: 'row', ratio: 0.5, a: leaf('b'), b: leaf('e') } } });
    expect(reconcile(T, ['a', 'c', 'e'], MAIN, () => ({ target: 'b', dir: 'col' }))).toEqual({ dir: 'row', ratio: 0.5, a: { dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('e') }, b: leaf('c') }); // the pane it was to go beside is gone: the largest box
  });

  test('the pane in a direction is the nearest box on that side sharing an edge; past the edge there is none', () => {
    const b = [...place(T, MAIN)!].map(([id, box]) => ({ id, box }));
    expect(neighbour(b, 'a', 'right')).toBe('c');
    expect(neighbour(b, 'b', 'right')).toBe('c');
    expect(neighbour(b, 'c', 'left')).toBe('a'); // both share half of its edge: the upper one
    expect(neighbour(b, 'a', 'down')).toBe('b');
    expect(neighbour(b, 'b', 'up')).toBe('a');
    expect(neighbour(b, 'a', 'up')).toBeNull(); // nothing past the edge: it never goes round
    expect(neighbour(b, 'a', 'left')).toBeNull();
    expect(neighbour(b, 'c', 'right')).toBeNull();
    expect(neighbour(b, 'c', 'up')).toBeNull(); // nothing above or below it
    expect(neighbour(b, 'nobody', 'left')).toBeNull();
    const row = [...place(rowOf(['a', 'b', 'c'])!, MAIN)!].map(([id, box]) => ({ id, box }));
    expect([neighbour(row, 'a', 'right'), neighbour(row, 'b', 'right'), neighbour(row, 'c', 'right')]).toEqual(['b', 'c', null]);
    expect([neighbour(row, 'a', 'left'), neighbour(row, 'b', 'left'), neighbour(row, 'c', 'left')]).toEqual([null, 'a', 'b']);
    expect(neighbour(row, 'b', 'down')).toBeNull();
    expect(neighbour([{ id: 'a', box: MAIN }], 'a', 'left')).toBeNull();
    for (const [k, side] of [['h', 'left'], ['j', 'down'], ['k', 'up'], ['l', 'right']] as const) expect(sideOf({ name: 'char', ch: k })).toBe(side);
    expect([sideOf({ name: 'left' }), sideOf({ name: 'down' }), sideOf({ name: 'up' }), sideOf({ name: 'right' })]).toEqual(['left', 'down', 'up', 'right']);
    expect([sideOf({ name: 'enter' }), sideOf({ name: 'char', ch: 'x' }), sideOf({ name: 'char', ch: 'h', ctrl: true })]).toEqual([null, null, null]);
  });

  test('a tree read from a file is checked: a wrong shape, a pane twice or too deep is no tree', () => {
    expect(parseTree(JSON.parse(JSON.stringify(T)))).toEqual(T);
    expect(parseTree({ pane: 'p1' })).toEqual(leaf('p1'));
    for (const bad of [null, 5, 'x', [], {}, { pane: '' }, { pane: 7 }, { dir: 'row', ratio: 0.5, a: leaf('a') }, { dir: 'diag', ratio: 0.5, a: leaf('a'), b: leaf('b') }, { dir: 'row', ratio: 'half', a: leaf('a'), b: leaf('b') }, { dir: 'row', ratio: NaN, a: leaf('a'), b: leaf('b') }, { dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('a') }]) expect(parseTree(bad)).toBeNull();
    expect(parseTree({ dir: 'col', ratio: 7, a: leaf('a'), b: leaf('b') })).toEqual({ dir: 'col', ratio: 0.98, a: leaf('a'), b: leaf('b') }); // a share out of range is brought in
    expect(parseTree({ dir: 'col', ratio: -1, a: leaf('a'), b: leaf('b') })).toMatchObject({ ratio: 0.02 });
    let deep: any = leaf('p0');
    for (let i = 1; i < 30; i++) deep = { dir: 'row', ratio: 0.5, a: leaf('p' + i), b: deep };
    expect(parseTree(deep)).toBeNull();
  });

  test('the layout uses a tab\'s tree for its boxes, shows the focused pane alone when zoomed or too small, and ignores a tree that is not this tab\'s', () => {
    const lay = (cols: number, rows: number, o: { tree?: Tree | null; ids?: string[]; zoom?: boolean; focus?: number } = {}) =>
      computeLayout({ cols, rows, panes: (o.ids ?? ['a', 'b', 'c']).length, focus: o.focus ?? 0, side: 'open', zoom: o.zoom ?? false, tree: o.tree === undefined ? T : o.tree, ids: o.ids ?? ['a', 'b', 'c'] });
    const M = { x: 26, y: 1, w: 148, h: 22 }; // as wide and high as the area of the other tests, beside the sidebar
    const l = lay(174, 23);
    expect(l.main).toEqual(M);
    expect(l).toMatchObject({ manual: true, zoomed: false, autoZoom: false });
    expect(l.panes.map((p) => [p.index, p.box])).toEqual([[0, { x: 26, y: 1, w: 74, h: 11 }], [1, { x: 26, y: 12, w: 74, h: 11 }], [2, { x: 100, y: 1, w: 74, h: 22 }]]);
    expect(l.panes[1]).toMatchObject({ boxed: true, body: { x: 27, y: 13, w: 72, h: 9 } });
    // the index is the pane's place in the tab's list, whatever the order in the tree
    expect(lay(174, 23, { ids: ['c', 'a', 'b'] }).panes.map((p) => p.index)).toEqual([1, 2, 0]);
    expect(lay(174, 23, { zoom: true, focus: 2 })).toMatchObject({ manual: true, zoomed: true, autoZoom: false, panes: [{ index: 2, box: M, boxed: false }] });
    expect(lay(62, 24)).toMatchObject({ sideMode: 'none', zoomed: false });
    expect(lay(62, 24).panes.map((p) => p.box.w)).toEqual([31, 31, 31]);
    expect(lay(43, 24, { focus: 1 })).toMatchObject({ manual: true, zoomed: true, autoZoom: true, panes: [{ index: 1, boxed: false }] });
    expect(lay(174, 14)).toMatchObject({ zoomed: true, autoZoom: true }); // 13 rows for two stacked boxes of 7
    // no tree, or one that does not hold exactly this tab's panes: the automatic row
    for (const o of [{ tree: null }, { ids: ['a', 'b', 'x'] }, { ids: ['a', 'b'] }, { ids: ['a', 'b', 'c', 'd'] }]) {
      const auto = lay(260, 24, o);
      expect(auto.manual).toBe(false);
      expect(new Set(auto.panes.map((p) => p.box.h))).toEqual(new Set([23]));
    }
  });

  test('arrangements are kept per tab in the remembered choices, for one run of the host', () => {
    const T2: Tree = { dir: 'col', ratio: 0.3, a: leaf('x'), b: leaf('y') };
    const file = JSON.stringify({ side: 'folded', agents: 'priority', host: 'run-1', layouts: { t1: T, t2: leaf('x'), t3: { dir: 'row', ratio: 'no' }, t4: T2 } });
    expect(parsePrefs(file)).toEqual({ side: 'folded', agents: 'priority', host: 'run-1', layouts: { t1: T, t4: T2 } }); // a broken one, or one pane alone, is not kept
    expect(parsePrefs('{"host":"run-1"}')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{"layouts":[1,2]}')).toEqual(DEFAULT_PREFS);
    const one = withLayout(DEFAULT_PREFS, 'run-1', 't1', T);
    expect(one).toEqual({ ...DEFAULT_PREFS, host: 'run-1', layouts: { t1: T } });
    expect(withLayout(one, 'run-1', 't4', T2).layouts).toEqual({ t1: T, t4: T2 });
    expect(withLayout(one, 'run-1', 't1', null)).toEqual(DEFAULT_PREFS);
    expect(withLayout(one, 'run-1', 't1', leaf('a'))).toEqual(DEFAULT_PREFS); // one pane left: nothing to arrange
    expect(withLayout(one, 'run-2', 't4', T2)).toEqual({ ...DEFAULT_PREFS, host: 'run-2', layouts: { t4: T2 } }); // another run of the host: its tabs are other tabs
    expect(keepLayouts(one, 'run-1', ['t1', 't9'])).toEqual(one);
    expect(keepLayouts(one, 'run-1', ['t9'])).toEqual(DEFAULT_PREFS); // the tab is gone
    expect(keepLayouts(one, 'run-2', ['t1'])).toEqual(DEFAULT_PREFS);
    expect(keepLayouts({ ...one, side: 'folded' }, 'run-2', [])).toEqual({ side: 'folded', agents: 'grouped' });
    expect(keepLayouts(DEFAULT_PREFS, 'run-1', ['t1'])).toEqual(DEFAULT_PREFS);
    const dir = mkdtempSync(join(tmpdir(), 'hj-tui-layouts-'));
    try {
      savePrefs(dir, one);
      expect(loadPrefs(dir)).toEqual(one);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('the scroll bar: a thumb as long as the share of the text that shows, at the bottom until scrolled back', () => {
    expect(scrollThumb(20, 0, 0)).toBeNull(); // no scroll-back: no bar
    expect(scrollThumb(0, 50, 0)).toBeNull();
    expect(scrollThumb(20, 20, 0)).toEqual({ top: 10, size: 10 });
    expect(scrollThumb(20, 20, 10)).toEqual({ top: 5, size: 10 });
    expect(scrollThumb(20, 20, 20)).toEqual({ top: 0, size: 10 });
    expect(scrollThumb(20, 20, 99)).toEqual({ top: 0, size: 10 });
    expect(scrollThumb(20, 5000, 0)).toEqual({ top: 19, size: 1 }); // never shorter than one row
    expect(scrollThumb(20, 5000, 2500)).toEqual({ top: 10, size: 1 });
    expect(scrollThumb(20, 5000, 5000)).toEqual({ top: 0, size: 1 });
    expect(scrollThumb(20, 1, 0)).toEqual({ top: 1, size: 19 });
    // a click or a drag puts the thumb's middle on that row
    expect(scrollAtRow(20, 20, 0)).toBe(20);
    expect(scrollAtRow(20, 20, 19)).toBe(0);
    expect(scrollAtRow(20, 20, 10)).toBe(10);
    expect(scrollAtRow(20, 5000, 0)).toBe(5000);
    expect(scrollAtRow(20, 5000, 19)).toBe(0);
    expect(scrollAtRow(20, 0, 5)).toBe(0);
    for (const row of [0, 4, 9, 15, 19]) { const back = scrollAtRow(20, 300, row), t = scrollThumb(20, 300, back)!; expect(row).toBeGreaterThanOrEqual(t.top); expect(row).toBeLessThan(t.top + t.size); }
  });
});

// ---------- the mouse for a program that asked for it ----------

describe('tui mouse for programs', () => {
  const sgr = { mouse: MOUSE_CLICK | MOUSE_DRAG, mouseSgr: true, mouseUrxvt: false, mouseUtf8: false };
  const old = { ...sgr, mouseSgr: false };
  const ev = (kind: PaneMouse['kind'], x: number, y: number, o: Partial<PaneMouse> = {}): PaneMouse => ({ kind, x, y, button: 0, ...o });
  const enc = (m: Parameters<typeof encodeMouse>[0], e: PaneMouse) => { const b = encodeMouse(m, e); return b ? str(b) : null; };

  test('a program gets only the kinds of report it asked for', () => {
    const none = { ...sgr, mouse: 0 }, x10 = { ...sgr, mouse: MOUSE_X10 }, click = { ...sgr, mouse: MOUSE_CLICK }, any = { ...sgr, mouse: MOUSE_CLICK | MOUSE_ANY };
    const kinds = (m: typeof sgr) => [ev('down', 0, 0), ev('up', 0, 0), ev('wheel', 0, 0, { wheel: -1 }), ev('move', 0, 0), ev('move', 0, 0, { button: 3 })].map((e) => wantsReport(m, e));
    expect(kinds(none)).toEqual([false, false, false, false, false]);
    expect(kinds(x10)).toEqual([true, false, false, false, false]); // ?9: presses only
    expect(kinds(click)).toEqual([true, true, true, false, false]);
    expect(kinds(sgr)).toEqual([true, true, true, true, false]); // ?1002: also the pointer moving with a button held
    expect(kinds(any)).toEqual([true, true, true, true, true]);
    expect(encodeMouse(none, ev('down', 1, 1))).toBeNull();
    expect(encodeMouse(click, ev('move', 1, 1))).toBeNull();
  });

  test('SGR reports (?1006): pane cells from 1, M for a press, m for a release, the keys held, the wheel', () => {
    expect(enc(sgr, ev('down', 0, 0))).toBe('\x1b[<0;1;1M');
    expect(enc(sgr, ev('up', 9, 4))).toBe('\x1b[<0;10;5m');
    expect(enc(sgr, ev('down', 9, 4, { button: 1 }))).toBe('\x1b[<1;10;5M');
    expect(enc(sgr, ev('up', 9, 4, { button: 1 }))).toBe('\x1b[<1;10;5m');
    expect(enc(sgr, ev('move', 12, 4))).toBe('\x1b[<32;13;5M');
    expect(enc({ ...sgr, mouse: MOUSE_ANY }, ev('move', 12, 4, { button: 3 }))).toBe('\x1b[<35;13;5M');
    expect(enc(sgr, ev('wheel', 2, 3, { wheel: -1 }))).toBe('\x1b[<64;3;4M');
    expect(enc(sgr, ev('wheel', 2, 3, { wheel: 1 }))).toBe('\x1b[<65;3;4M');
    expect(enc(sgr, ev('down', 0, 0, { shift: true }))).toBe('\x1b[<4;1;1M');
    expect(enc(sgr, ev('down', 0, 0, { alt: true, ctrl: true }))).toBe('\x1b[<24;1;1M');
    expect(enc(sgr, ev('down', 499, 199))).toBe('\x1b[<0;500;200M'); // no limit on size
    expect(enc(sgr, ev('down', -1, 0))).toBeNull();
  });

  test('the older forms: X10 bytes up to column 223, urxvt numbers, UTF-8 coordinates; a release names no button', () => {
    expect(enc(old, ev('down', 0, 0))).toBe('\x1b[M !!');
    expect(enc(old, ev('up', 0, 0))).toBe('\x1b[M#!!');
    expect(enc(old, ev('move', 2, 1))).toBe('\x1b[M@#"');
    expect(enc(old, ev('wheel', 0, 0, { wheel: 1 }))).toBe('\x1b[Ma!!');
    expect(enc(old, ev('down', 0, 0, { ctrl: true }))).toBe('\x1b[M0!!');
    expect([...encodeMouse(old, ev('down', 222, 100))!]).toEqual([0x1b, 0x5b, 0x4d, 32, 255, 133]);
    expect(encodeMouse(old, ev('down', 223, 0))).toBeNull(); // past what one byte can say: not sent
    expect(encodeMouse(old, ev('down', 0, 223))).toBeNull();
    const urxvt = { ...old, mouseUrxvt: true };
    expect(enc(urxvt, ev('down', 299, 9))).toBe('\x1b[32;300;10M');
    expect(enc(urxvt, ev('up', 299, 9))).toBe('\x1b[35;300;10M');
    const utf8 = { ...old, mouseUtf8: true };
    expect(enc(utf8, ev('down', 0, 0))).toBe('\x1b[M !!');
    expect(Buffer.from(encodeMouse(utf8, ev('down', 299, 9))!).toString('utf8')).toBe('\x1b[M ' + String.fromCodePoint(332) + '*');
    expect(encodeMouse(utf8, ev('down', 2015, 0))).toBeNull();
    // SGR wins when a program asked for several forms
    expect(enc({ ...sgr, mouseUrxvt: true, mouseUtf8: true }, ev('down', 0, 0))).toBe('\x1b[<0;1;1M');
    // ?9 alone: presses, and never the keys held
    expect(enc({ ...old, mouse: MOUSE_X10 }, ev('down', 0, 0, { shift: true, ctrl: true }))).toBe('\x1b[M !!');
  });

  test('a point on the screen is a cell of the pane; a drag that left the pane stays on its edge', () => {
    const body = { x: 29, y: 2, w: 72, h: 20 };
    expect(toPane(body, 29, 2)).toEqual({ x: 0, y: 0 });
    expect(toPane(body, 40, 10)).toEqual({ x: 11, y: 8 });
    expect(toPane(body, 100, 21)).toEqual({ x: 71, y: 19 });
    expect(toPane(body, 3, 0)).toEqual({ x: 0, y: 0 });
    expect(toPane(body, 170, 23)).toEqual({ x: 71, y: 19 });
  });

  test('the wheel is arrow keys for a full-screen program that did not ask for the mouse, and nothing else', () => {
    const full = { altScreen: true, altScroll: true, mouse: 0, appCursor: false };
    expect(str(wheelKeys(full, -1)!)).toBe('\x1b[A\x1b[A\x1b[A');
    expect(str(wheelKeys(full, 1)!)).toBe('\x1b[B\x1b[B\x1b[B');
    expect(str(wheelKeys({ ...full, appCursor: true }, 1, 1)!)).toBe('\x1bOB');
    expect(wheelKeys({ ...full, altScreen: false }, 1)).toBeNull(); // a shell: the wheel scrolls back instead
    expect(wheelKeys({ ...full, altScroll: false }, 1)).toBeNull(); // the program turned it off (?1007)
    expect(wheelKeys({ ...full, mouse: MOUSE_CLICK }, 1)).toBeNull(); // it gets the wheel as a mouse report
  });
});

// ---------- selecting text ----------

describe('tui selection', () => {
  /** Lines of text as a pane holds them, `cols` wide; a line starting with "↩" continues the one above. */
  const source = (cols: number, lines: string[]): LineSource => ({
    cols,
    cells: (i) => { const out: string[] = []; for (const ch of (lines[i] ?? '').replace(/^↩/, '')) { out.push(ch); if (textWidth(ch) === 2) out.push(''); } while (out.length < cols) out.push(' '); return out.slice(0, cols); },
    wrapped: (i) => (lines[i] ?? '').startsWith('↩'),
  });

  test('a drag covers from its first cell to its last, whichever way it went, whole lines in between', () => {
    const a = { line: 2, col: 5 }, b = { line: 4, col: 3 };
    expect(ordered(b, a)).toEqual([a, b]);
    expect(ordered({ line: 1, col: 9 }, { line: 1, col: 2 })).toEqual([{ line: 1, col: 2 }, { line: 1, col: 9 }]);
    expect(rowSpan(a, b, 1, 20)).toBeNull();
    expect(rowSpan(a, b, 2, 20)).toEqual([5, 19]);
    expect(rowSpan(b, a, 3, 20)).toEqual([0, 19]);
    expect(rowSpan(a, b, 4, 20)).toEqual([0, 3]);
    expect(rowSpan(a, b, 5, 20)).toBeNull();
    expect(rowSpan({ line: 0, col: 7 }, { line: 0, col: 2 }, 0, 20)).toEqual([2, 7]); // dragged to the left
    expect(rowSpan({ line: 0, col: 4 }, { line: 0, col: 4 }, 0, 20)).toEqual([4, 4]);
    expect(rowSpan({ line: 0, col: 2 }, { line: 0, col: 50 }, 0, 20)).toEqual([2, 19]); // never past the pane's edge
  });

  test('the text of a selection: trailing blanks dropped, wrapped lines joined, wide characters whole', () => {
    const src = source(12, ['$ bun test', ' 391 pass', '', 'a long line ', '↩that wraps', '漢字 ok']);
    expect(selectedText(src, { line: 0, col: 2 }, { line: 0, col: 4 })).toBe('bun');
    expect(selectedText(src, { line: 0, col: 2 }, { line: 0, col: 11 })).toBe('bun test'); // blanks to the edge are not text
    expect(selectedText(src, { line: 1, col: 4 }, { line: 0, col: 6 })).toBe('test\n 391'); // dragged upwards
    expect(selectedText(src, { line: 0, col: 0 }, { line: 2, col: 11 })).toBe('$ bun test\n 391 pass\n');
    expect(selectedText(src, { line: 3, col: 2 }, { line: 4, col: 3 })).toBe('long line that'); // one line the terminal wrapped
    expect(selectedText(src, { line: 5, col: 1 }, { line: 5, col: 2 })).toBe('漢字'); // from the second half of 漢 to the first of 字
    expect(selectedText(src, { line: 5, col: 5 }, { line: 5, col: 6 })).toBe('ok');
    expect(selectedText(src, { line: 2, col: 0 }, { line: 2, col: 11 })).toBe('');
  });

  test('a double-click takes the word: a path or an address is one word, a box line or a blank is none', () => {
    const cells = (t: string) => source(40, [t]).cells(0);
    const word = (t: string, col: number) => { const w = wordSpan(cells(t), col); return w ? cells(t).slice(w[0], w[1] + 1).join('') : null; };
    expect(word('$ bun test --watch', 3)).toBe('bun');
    expect(word('$ bun test --watch', 13)).toBe('--watch');
    expect(word('see server/api.ts:42 (and more)', 9)).toBe('server/api.ts:42');
    expect(word('see server/api.ts:42 (and more)', 22)).toBe('and');
    expect(word('open https://example.com/a?b=1&c=2 now', 20)).toBe('https://example.com/a?b=1&c=2');
    expect(word('│ idle │', 0)).toBeNull();
    expect(word('│ idle │', 3)).toBe('idle');
    expect(word('a  b', 1)).toBeNull();
    expect(word('漢字 ok', 1)).toBe('漢字'); // clicked on the second half of a wide character
    expect(wordSpan(cells('ab'), 99)).toBeNull();
  });

  test('the note after a copy, and the clipboard sequence: base64, so the text cannot act as a sequence', () => {
    expect(copiedNote('bun')).toBe('Copied 3 characters');
    expect(copiedNote('x')).toBe('Copied 1 character');
    expect(copiedNote('a\nb\nc')).toBe('Copied 3 lines');
    expect(copiedNote('漢字')).toBe('Copied 2 characters');
    expect(osc52('hi')).toBe('\x1b]52;c;aGk=\x07');
    const nasty = osc52('a\x07\x1b]52;c;evil\x1b\\b 漢');
    expect(nasty).toMatch(/^\x1b\]52;c;[A-Za-z0-9+/=]+\x07$/);
    expect(Buffer.from(nasty.slice(7, -1), 'base64').toString('utf8')).toBe('a\x07\x1b]52;c;evil\x1b\\b 漢');
  });

  test('the emulator gives lines as cells, says which are wrapped, and its marks follow their line as output scrolls', async () => {
    const e = new Emulator(10, 3, 5);
    await e.writeAsync('one\r\ntwo 漢\r\nthis line is long\r\nlast');
    expect(e.top()).toBe(2);
    expect(e.top(1)).toBe(1);
    expect(e.top(99)).toBe(0);
    expect(e.cells(1)).toEqual(['t', 'w', 'o', ' ', '漢', '', ' ', ' ', ' ', ' ']);
    expect([e.wrapped(2), e.wrapped(3), e.wrapped(4)]).toEqual([false, true, false]);
    expect(selectedText(e, { line: 0, col: 0 }, { line: 4, col: 9 })).toBe('one\ntwo 漢\nthis line is long\nlast');
    const m = e.mark(1);
    expect(m.line()).toBe(1);
    await e.writeAsync('\r\nmore\r\nand more\r\nand more\r\nfull'); // the history is full: the oldest line is dropped, the mark stays on "two"
    expect(m.line()).toBe(0);
    expect(e.cells(m.line()).join('').trim()).toBe('two 漢');
    await e.writeAsync('\r\nover');
    expect(m.line()).toBe(-1); // its line is gone
    m.drop();
    e.dispose();
  });

  test('a highlight recolours cells and keeps what they show', () => {
    const g = new Grid(6, 1);
    g.text(0, 0, 'a漢b', { fg: 3, at: BOLD | INVERSE });
    for (let x = 0; x < 4; x++) g.tint(x, 0, 7, 4);
    g.tint(99, 0, 7, 4); // outside: ignored
    expect(g.toText()).toEqual(['a漢b']);
    expect([g.fg[0], g.bg[0], g.at[0]]).toEqual([7, 4, BOLD]);
    expect([g.at[1], g.at[2]]).toEqual([BOLD | WIDE, BOLD | CONT]);
    expect(g.fg[4]).toBe(DEFAULT);
  });

  test('Esc is told from other keys however it is written, and a focus report is not typing', () => {
    const tok = (s: string) => new InputParser().feed(bytes(s))[0];
    expect(isEsc({ t: 'esc' })).toBe(true);
    expect(isEsc(tok('\x1b[27u'))).toBe(true); // the kitty keyboard's Esc
    expect(isEsc(tok('\x1b[A'))).toBe(false);
    expect(isEsc(tok('a'))).toBe(false);
    expect(typedKey(tok('a'))).toBe(true);
    expect(typedKey(tok('\x1b[A'))).toBe(true);
    expect(typedKey({ t: 'esc' })).toBe(true);
    expect(typedKey(tok('\x03'))).toBe(true);
    expect(typedKey(tok('\x1b[I'))).toBe(false); // the terminal's window got the focus
    expect(typedKey(tok('\x1b[O'))).toBe(false);
    expect(typedKey(tok('\x1b[<0;1;1M'))).toBe(false);
  });
});

// ---------- colours, and what is remembered ----------

describe('tui colours', () => {
  test('true colour where COLORTERM says so, with the values of the approved sketch', () => {
    for (const v of ['truecolor', '24bit', 'TrueColor', ' truecolor ']) expect(supportsTruecolor({ COLORTERM: v })).toBe(true);
    for (const v of [undefined, '', '256', 'yes']) expect(supportsTruecolor({ COLORTERM: v })).toBe(false);
    const th = pickTheme({ COLORTERM: 'truecolor' }, 'linux');
    expect(th.truecolor).toBe(true);
    expect([th.blue, th.blueHi, th.onBlue, th.surface1]).toEqual([0x5b9dff, 0x8fbcff, 0x06101f, 0x2a3550].map((c) => RGB | c));
    for (const k of Object.keys(HEX) as (keyof typeof HEX)[]) expect([k, th[k]]).toEqual([k, RGB | HEX[k]]); // every role has its own token
    expect(sgr(th.onBlue, th.blue, BOLD)).toBe('\x1b[0;1;38;2;6;16;31;48;2;91;157;255m');
    expect(HEX.blue).toBe(0x5b9dff);
  });

  test('otherwise the 256 colours: the nearest of them, with the dark blues kept blue', () => {
    const th = pickTheme({}, 'linux');
    expect(th).toMatchObject({ truecolor: false, depth: '256' });
    // the nearest colour to the dark navy of a row or a tab and to the slate of a line is a grey: those are picked by hand, so the look stays blue
    expect([nearest256(HEX.activeRowBg), nearest256(HEX.surface0), nearest256(HEX.selectionBg), nearest256(HEX.surface1), nearest256(HEX.surfaceDim)]).toEqual([234, 236, 236, 237, 235]);
    expect({ blue: th.blue, blueHi: th.blueHi, onBlue: th.onBlue, activeRowBg: th.activeRowBg, surface0: th.surface0, selectionBg: th.selectionBg, surface1: th.surface1, surfaceDim: th.surfaceDim }).toEqual({ blue: 75, blueHi: 111, onBlue: 233, activeRowBg: 17, surface0: 17, selectionBg: 18, surface1: 60, surfaceDim: 60 });
    expect({ overlay0: th.overlay0, overlay1: th.overlay1, subtext0: th.subtext0, panelBg: th.panelBg, sidebarBg: th.sidebarBg }).toEqual({ overlay0: 66, overlay1: 103, subtext0: 146, panelBg: 233, sidebarBg: 233 });
    expect([th.green, th.yellow, th.red, th.teal, th.peach]).toEqual([78, 221, 203, 43, 209]);
    expect([th.bg, th.ink]).toEqual([233, 255]); // its own dark background and light text
    expect(Object.values(th).filter((v) => typeof v === 'number').every((v) => v >= 16 && v <= 255)).toBe(true); // never the 16 that follow the user's theme
    expect([0xff0000, 0xffffff, 0x000000, 0x808080, 0x5f87af].map(nearest256)).toEqual([196, 231, 16, 244, 67]);
    expect(sgr(th.onBlue, th.blue, 0)).toBe('\x1b[0;38;5;233;48;5;75m');
  });

  test('how many colours: true colour in Windows Terminal and on Windows, the basic ones only where there is nothing else', () => {
    expect(colourDepth({ COLORTERM: 'truecolor' }, 'linux')).toBe('truecolor');
    expect(colourDepth({ WT_SESSION: 'abc', TERM: undefined }, 'linux')).toBe('truecolor'); // Windows Terminal does not set COLORTERM
    expect(colourDepth({}, 'win32')).toBe('truecolor'); // the Windows console has 24-bit colour, and says so nowhere
    expect(colourDepth({ TERM: 'xterm-direct' }, 'linux')).toBe('truecolor');
    for (const TERM of ['xterm-256color', 'xterm', 'screen', 'tmux-256color', 'alacritty', undefined, '']) expect(colourDepth({ TERM }, 'linux')).toBe('256');
    expect(colourDepth({ TERM: 'xterm-256color' }, 'darwin')).toBe('256');
    for (const TERM of ['linux', 'dumb', 'vt100', 'ansi']) expect(colourDepth({ TERM }, 'linux')).toBe('basic');
    expect(colourDepth({ TERM: 'linux', COLORTERM: 'truecolor' }, 'linux')).toBe('truecolor');
    const th = pickTheme({ COLORTERM: 'truecolor' }, 'linux');
    expect([th.bg, th.ink]).toEqual([RGB | 0x0b0f18, RGB | 0xe6ebf5]); // the sketch's background and text
    expect(pickTheme({}, 'win32').blue).toBe(RGB | 0x5b9dff);
    // only the basic colours: still blue, with the terminal's own background and text
    const basic = pickTheme({ TERM: 'linux' }, 'linux');
    expect(basic).toMatchObject({ truecolor: false, depth: 'basic', blue: 4, blueHi: 12, onBlue: 15, bg: DEFAULT, ink: DEFAULT, green: 2, yellow: 3, red: 1, teal: 6, peach: 5 });
    expect([basic.panelBg, basic.sidebarBg, basic.activeRowBg, basic.surface0]).toEqual([DEFAULT, DEFAULT, DEFAULT, DEFAULT]); // no row has a background there: bold says which has the focus
    expect(sgr(basic.onBlue, basic.blue, BOLD)).toBe('\x1b[0;1;97;44m'); // the current tab: bright white on blue, no 256-colour sequence
    expect(sgr(basic.blue, DEFAULT, 0)).toBe('\x1b[0;34m'); // the focused pane's border
    // in every depth the frame is drawn with box lines and the same blue parts
    for (const t of [th, pickTheme({}, 'linux'), basic]) {
      const g = new Grid(40, 4);
      drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, t, { tabs: [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }], tab: 't1' });
      drawPaneBox(g, { x: 0, y: 1, w: 40, h: 3 }, t, { focused: true });
      expect(g.toText()).toEqual(['   1      +', '┌──────────────────────────────────────┐', '│                                      │', '└──────────────────────────────────────┘']);
      expect(at(g, 3, 0)).toMatchObject({ ch: '1', fg: t.onBlue, bg: t.blue });
      expect(at(g, 0, 1).fg).toBe(t.blue);
    }
  });

  test('how the roles stand to each other: dim under subdued under the text, the rows and bars a shade off the background', () => {
    const lum = (c: number) => 0.2126 * ((c >> 16) & 255) + 0.7152 * ((c >> 8) & 255) + 0.0722 * (c & 255);
    const up = (...ks: (keyof typeof HEX)[]) => ks.map((k) => lum(HEX[k]));
    const rising = (v: number[]) => v.every((x, i) => i === 0 || x > v[i - 1]);
    expect(rising(up('bg', 'surfaceDim', 'surface1', 'overlay0', 'overlay1', 'subtext0', 'ink'))).toBe(true);
    expect(rising(up('bg', 'activeRowBg', 'selectionBg'))).toBe(true); // the focused row is quieter than a picked one
    expect(rising(up('bg', 'panelBg', 'surface0'))).toBe(true); // a tab without the focus stands out from the bar it sits on
    expect(HEX.sidebarBg).toBe(HEX.bg); // the sidebar has the view's own background until someone gives it another
    expect(new Set([HEX.green, HEX.yellow, HEX.red, HEX.teal, HEX.peach, HEX.blue]).size).toBe(6); // no state shares a colour with another, or with the accent
  });

  test('the state marks: a ring for idle, a filled dot for the rest, each state its own colour', () => {
    const th = pickTheme({}, 'linux');
    expect(dot('idle', th)).toEqual({ ch: '○', fg: th.green });
    expect(dot('working', th)).toEqual({ ch: '●', fg: th.yellow });
    expect(dot('blocked', th)).toEqual({ ch: '●', fg: th.red });
    expect(dot('done', th)).toEqual({ ch: '●', fg: th.teal });
    expect(dot('stuck', th)).toEqual({ ch: '●', fg: th.peach }); // the view lost it
    expect(dot(null, th)).toEqual({ ch: '·', fg: th.overlay0 }); // a workspace with no session in it
  });
});

describe('tui remembered choices', () => {
  test('the sidebar and the order of the agents: defaults, what the file says, and a broken file', () => {
    expect(DEFAULT_PREFS).toEqual({ side: 'open', agents: 'grouped' });
    expect(parsePrefs('{"side":"folded","agents":"priority"}')).toEqual({ side: 'folded', agents: 'priority' });
    expect(parsePrefs('{"side":"open"}')).toEqual({ side: 'open', agents: 'grouped' });
    expect(parsePrefs('{"list":"folded","tabBar":false}')).toEqual({ side: 'folded', agents: 'grouped' }); // what 0.3.0 wrote: its fold is kept
    expect(parsePrefs('{"side":7,"agents":[]}')).toEqual(DEFAULT_PREFS);
    for (const bad of [null, '', 'not json', '[]', '42']) expect(parsePrefs(bad)).toEqual(DEFAULT_PREFS);
  });

  test('the sidebar\'s width and how its height is shared are remembered once they were dragged, and only within what they may be', () => {
    expect(parsePrefs('{"side":"open","sideWidth":31,"sideSplit":0.3}')).toEqual({ side: 'open', agents: 'grouped', sideWidth: 31, sideSplit: 0.3 });
    expect(parsePrefs('{"sideWidth":18}').sideWidth).toBe(18);
    expect(parsePrefs('{"sideWidth":30.6}').sideWidth).toBe(31);
    for (const bad of ['{"sideWidth":17}', '{"sideWidth":37}', '{"sideWidth":"30"}', '{"sideWidth":null}', '{"sideSplit":0}', '{"sideSplit":1}', '{"sideSplit":"half"}']) expect(parsePrefs(bad)).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{"sideSplit":0.95}').sideSplit).toBe(0.9);
    const dir = mkdtempSync(join(tmpdir(), 'hj-tui-width-'));
    try {
      savePrefs(dir, { side: 'open', agents: 'grouped', sideWidth: 22, sideSplit: 0.7 });
      expect(loadPrefs(dir)).toEqual({ side: 'open', agents: 'grouped', sideWidth: 22, sideSplit: 0.7 });
      // an arrangement of panes set afterwards keeps them
      expect(withLayout(loadPrefs(dir), 'run', 't1', rowOf(['p1', 'p2'])!)).toMatchObject({ sideWidth: 22, sideSplit: 0.7 });
      expect(keepLayouts({ ...loadPrefs(dir), layouts: { t1: rowOf(['p1', 'p2'])! }, host: 'old' }, 'run', ['t1'])).toEqual({ side: 'open', agents: 'grouped', sideWidth: 22, sideSplit: 0.7 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('kept in a small file in the data folder, readable by this user only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-tui-prefs-'));
    try {
      expect(loadPrefs(dir)).toEqual(DEFAULT_PREFS); // no file yet
      savePrefs(join(dir, 'sub'), { side: 'folded', agents: 'priority' }); // the folder is made
      expect(loadPrefs(join(dir, 'sub'))).toEqual({ side: 'folded', agents: 'priority' });
      expect(existsSync(join(dir, 'sub', PREFS_FILE))).toBe(true);
      if (process.platform !== 'win32') expect(statSync(join(dir, 'sub', PREFS_FILE)).mode & 0o777).toBe(0o600);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------- what the terminal holds, and the sidebar ----------

const WS: HostWorkspace[] = [{ workspace_id: 'w1', number: 1, label: 'acme', custom: false }, { workspace_id: 'w2', number: 2, label: 'notes', custom: true }];
const TABS: HostTab[] = [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }, { tab_id: 't2', workspace_id: 'w1', number: 2, label: 'build' }, { tab_id: 't3', workspace_id: 'w2', number: 1, label: '' }];
const PANES: HostPane[] = [
  { pane_id: 'p1', tab_id: 't1', name: '', label: '', cwd: '/path/to/acme', status: 'idle', agent: 'shell' },
  { pane_id: 'p2', tab_id: 't2', name: 'api', label: 'api', cwd: '/path/to/acme', status: 'working', agent: 'claude' },
  { pane_id: 'p3', tab_id: 't2', name: 'web', label: 'web', cwd: '/path/to/acme', status: 'blocked', agent: 'claude' }, // a prompt on its screen
  { pane_id: 'p4', tab_id: 't3', name: 'ops', label: 'ops', cwd: '/path/to/notes', status: 'done', agent: 'claude' },
];
const LIST: HostList = { workspaces: WS, tabs: TABS, panes: PANES, legacy: false };
const SNAP: Snap = {
  sessions: [
    { name: 'api', paneId: 'p2', status: 'working', contextPct: 41.6 }, { name: 'web', paneId: 'p3', status: 'idle', contextPct: 8 }, { name: 'ops', paneId: 'p4', status: 'done' },
    { name: 'billing', paneId: 'w5:p1', status: 'working' }, { name: 'docs', paneId: 'w5:p2', status: 'idle' },
  ],
  needs: [{ id: 1, session: 'web', answer: null }, { id: 2, session: 'web', answer: 'Yes' }, { id: 3, session: null, answer: null }],
};
// the server's plan, in its order: the ones free to come first
const PLAN = new Map<string, string | null>([['docs', null], ['billing', 'working']]);
const MOVE: MoveView = { moving: new Set<string>(), results: new Map<string, string>(), plan: PLAN };
const TH = pickTheme({}, 'linux');
const at = (g: Grid, x: number, y: number) => ({ ch: g.ch[y * g.cols + x], fg: g.fg[y * g.cols + x], bg: g.bg[y * g.cols + x], bold: !!(g.at[y * g.cols + x] & BOLD) });

describe('tui workspaces, tabs and agents', () => {
  test('the host\'s list: workspaces, their tabs, the panes; an older host shows as one workspace named after its folder', () => {
    const raw = { workspaces: WS, tabs: [...TABS.map((t) => ({ ...t, pane_count: 1, focused: false })), { tab_id: 'lost', workspace_id: 'nowhere', number: 9, label: '' }], panes: [...PANES, { tab_id: 't1' }, null] };
    expect(readList(raw)).toEqual(LIST); // only what the view uses, and nothing it cannot place
    // 0.3.0 and older: no workspaces, tabs named after their sessions
    const old = readList({ panes: [{ pane_id: 'p1', tab_id: 't1', name: 'api', label: 'api', cwd: '/path/to/acme/api', status: 'idle', agent: 'claude' }], tabs: [{ tab_id: 't1', number: 1, label: 'api' }] });
    expect(old).toMatchObject({ legacy: true, workspaces: [{ workspace_id: LEGACY_WORKSPACE, number: 1, label: 'api', custom: false }], tabs: [{ tab_id: 't1', workspace_id: LEGACY_WORKSPACE, number: 1, label: 'api' }] });
    expect(readList({ panes: [{ pane_id: 'p1', tab_id: 't1', cwd: '/work', cwd_now: '/work/whizo-ai' }], tabs: [{ tab_id: 't1', number: 1 }] }).workspaces[0].label).toBe('whizo-ai'); // the folder its shell is in now
    expect(readList({ panes: [], tabs: [] })).toEqual({ workspaces: [], tabs: [], panes: [], legacy: true });
    for (const bad of [null, undefined, 7, 'x', {}, { panes: 'no', tabs: 3 }]) expect(readList(bad).panes).toEqual([]);
    expect(readList({ workspaces: [], tabs: [], panes: [] })).toEqual(NO_LIST);
    expect([folderName('/work/whizo-ai'), folderName('/work/whizo-ai/'), folderName('C:\\path\\to\\api'), folderName('/'), folderName(''), folderName(undefined)]).toEqual(['whizo-ai', 'whizo-ai', 'api', '', '', '']);
    expect([tabText(TABS[0]), tabText(TABS[1])]).toEqual(['1', 'build']); // a tab without a name shows its number
    expect([workspaceText(WS[0]), workspaceText({ label: '', number: 3 })]).toEqual(['acme', 'space 3']);
    expect(tabsOf(LIST, 'w1').map((t) => t.tab_id)).toEqual(['t1', 't2']);
    expect(tabsOf(LIST, null)).toEqual([]);
    expect([workspaceOf(LIST, PANES[3]), workspaceOf(LIST, { tab_id: 'gone' }), workspaceOf(LIST, undefined)]).toEqual(['w2', null, null]);
  });

  test('a session\'s state; a plain terminal has none; a workspace shows what says most about its sessions', () => {
    expect(PANES.map((p) => agentState(p, null))).toEqual([null, 'working', 'blocked', 'done']);
    expect(agentState({ ...PANES[2], status: 'idle' }, SNAP)).toBe('idle'); // T-102 false red: a question it filed for the owner (not auto) is not a prompt on its screen
    expect(agentState({ ...PANES[2], status: 'idle' }, { needs: [{ id: 9, session: 'web', answer: null, auto: true }] })).toBe('blocked'); // its prompt item, filed from its screen, still open
    expect(agentState({ ...PANES[2], status: 'idle' }, { needs: [{ id: 9, session: 'web', answer: 'Answered in the terminal', auto: true }] })).toBe('idle'); // closed: red goes
    expect(agentState(PANES[2], null)).toBe('blocked'); // a prompt on screen: needs you
    expect(agentState(PANES[1], { needs: [{ id: 1, session: 'api', answer: null }] })).toBe('working'); // working again: not waiting
    expect(agentState(PANES[2], null, true)).toBe('stuck'); // its connection was lost
    for (const status of ['working', 'blocked', 'idle']) expect(agentState({ ...PANES[0], status }, SNAP, true)).toBeNull(); // whatever a shell's screen looks like
    expect([isPlain(PANES[0]), isPlain(PANES[1]), isPlain({})]).toEqual([true, false, true]);
    expect([worst([]), worst([null]), worst(['idle', 'done']), worst(['idle', 'working', null]), worst(['working', 'blocked']), worst(['stuck', 'working'])]).toEqual([null, null, 'done', 'working', 'blocked', 'stuck']);
    expect([worst(['working', 'done']), worst(['done', 'stuck']), worst(['blocked', 'stuck'])]).toEqual(['done', 'stuck', 'blocked']); // one that finished its turn says more than one still working
    expect(['working', 'blocked', 'done', 'idle', 'unknown', undefined, 'crashed'].map(paneState)).toEqual(['working', 'blocked', 'done', 'idle', 'idle', 'idle', 'stuck']);
    expect(spaceRows(LIST, SNAP, 'w2')).toEqual([{ id: 'w1', number: 1, label: 'acme', state: 'blocked', current: false }, { id: 'w2', number: 2, label: 'notes', state: 'done', current: true }]);
    expect(spaceRows(LIST, null, null).map((r) => r.state)).toEqual(['blocked', 'done']) // T-102: from the pane's own screen, with or without the server;
    expect(spaceRows({ ...LIST, panes: [PANES[0]] }, null, 'w1').map((r) => r.state)).toEqual([null, null]); // only plain terminals: no state
    expect(spaceRows(LIST, null, 'w1', new Set(['p4']))[1].state).toBe('stuck');
  });

  test('a pane that was a session a moment ago is still shown as one: its entry does not go and come back', () => {
    const seen = new Map<string, number>();
    const shell = (list: HostList, id: string): HostList => ({ ...list, panes: list.panes.map((p) => (p.pane_id === id ? { ...p, agent: 'shell' } : p)) });
    expect(holdAgents(LIST, seen, 1000, 3000)).toBe(LIST); // nothing to hold
    expect([...seen]).toEqual([['p2', 1000], ['p3', 1000], ['p4', 1000]]);
    // the host says "shell" for a second (a restart, a resume): still an agent, with the state the host gives
    const flip = holdAgents(shell(LIST, 'p2'), seen, 2500, 3000);
    expect(flip.panes.map((p) => p.agent)).toEqual(['shell', 'claude', 'claude', 'claude']);
    expect(agentRows({ list: flip, snap: null, focus: null }).map((r) => r.name)).toEqual(['api', 'web', 'ops']);
    expect(seen.get('p2')).toBe(1000); // held since it was last a session, not for ever
    // … and a session again: nothing changed on screen meanwhile
    expect(holdAgents(LIST, seen, 3000, 3000)).toBe(LIST);
    expect(seen.get('p2')).toBe(3000);
    // it stays a plain terminal: after the hold it is one (Claude Code was left)
    expect(holdAgents(shell(LIST, 'p2'), seen, 5900, 3000).panes[1].agent).toBe('claude');
    const left = holdAgents(shell(LIST, 'p2'), seen, 6100, 3000);
    expect(left.panes[1].agent).toBe('shell');
    expect(agentRows({ list: left, snap: null, focus: null }).map((r) => r.name)).toEqual(['web', 'ops']);
    expect(seen.has('p2')).toBe(false);
    // a pane that never was a session is never held; a pane that is gone is forgotten
    expect(holdAgents(LIST, seen, 7000, 3000).panes[0].agent).toBe('shell');
    holdAgents({ ...LIST, panes: LIST.panes.slice(0, 2) }, seen, 8000, 3000);
    expect([...seen.keys()]).toEqual(['p2']);
  });

  test('agents: every Claude Code session in any workspace, where it is and its name; then those still in the other terminal', () => {
    const rows = agentRows({ list: LIST, snap: SNAP, focus: 'p3', move: MOVE });
    expect(rows).toEqual([
      { kind: 'agent', paneId: 'p2', workspace: 'acme', tab: 'build', name: 'api', state: 'working', focused: false },
      { kind: 'agent', paneId: 'p3', workspace: 'acme', tab: 'build', name: 'web', state: 'blocked', focused: true },
      // the only tab of its workspace, and not named: the workspace says where it is
      { kind: 'agent', paneId: 'p4', workspace: 'notes', tab: '', name: 'ops', state: 'done', focused: false },
      // not here yet: why, and where it runs
      { kind: 'coming', name: 'docs', state: 'idle', why: 'next', from: FROM_OTHER },
      { kind: 'coming', name: 'billing', state: 'working', why: 'working: comes when free', from: FROM_OTHER },
    ]);
    expect(FROM_OTHER).toBe('other terminal');
    expect(rows.some((r) => r.name === '')).toBe(false); // the plain terminal is no agent
    // a tab shows when its workspace has more than one, or when it was named
    const one = (label: string) => agentRows({ list: { ...LIST, tabs: [{ tab_id: 't3', workspace_id: 'w2', number: 1, label }], panes: [PANES[3]] }, snap: null, focus: null })[0];
    expect([one(''), one('logs')].map((r) => (r.kind === 'agent' ? r.tab : '?'))).toEqual(['', 'logs']);
    expect(agentRows({ list: { ...LIST, tabs: [TABS[0], TABS[1]], panes: [{ ...PANES[1], tab_id: 't1' }] }, snap: null, focus: null })[0]).toMatchObject({ workspace: 'acme', tab: '1' });
    // the ones that need the owner first, then one that finished, then one that works
    expect(agentRows({ list: LIST, snap: SNAP, focus: null, order: 'priority' }).map((r) => r.name)).toEqual(['web', 'ops', 'api', 'billing', 'docs']);
    // with the server down: the sessions of this terminal, with the host's own states
    expect(agentRows({ list: LIST, snap: null, focus: null }).map((r) => [r.name, r.state])).toEqual([['api', 'working'], ['web', 'blocked'], ['ops', 'done']]);
    expect(agentRows({ list: NO_LIST, snap: null, focus: null })).toEqual([]);
    expect(otherSessions(PANES, SNAP)).toEqual([{ name: 'billing', state: 'working' }, { name: 'docs', state: 'idle' }]);
    expect(otherSessions(PANES, null)).toEqual([]);
  });

  test('sessions still in the other terminal: a few words why each is not here yet, and only one is "moving now"', () => {
    expect(WHY).toEqual({ now: 'moving now', next: 'next', working: 'working: comes when free', asking: 'waiting on a question' });
    const names = ['a', 'b', 'c', 'd', 'e'];
    const plan = new Map<string, string | null>([['a', null], ['b', null], ['c', null], ['d', 'working'], ['e', 'waiting on a permission prompt or a question']]);
    const why = (m: Partial<MoveView>, arriving: string[] = []) => names.map((n) => comingWhy(names, { moving: new Set(), results: new Map(), plan, ...m }, new Set(arriving)).get(n));
    // the server brings them over one after another: while the request runs, the first one free to come is the one moving
    expect(why({ moving: new Set(names) })).toEqual(['moving now', 'next', 'next', 'working: comes when free', 'waiting on a question']);
    // no request runs (it ended, or was never sent): nobody is moving
    expect(why({})).toEqual(['next', 'next', 'next', 'working: comes when free', 'waiting on a question']);
    // the server says which one it is moving: that one, and not the first of the others as well
    expect(why({ moving: new Set(names), plan: new Map([...plan, ['b', 'being moved now']]) })).toEqual(['next', 'moving now', 'next', 'working: comes when free', 'waiting on a question']);
    // its copy is already a pane here: that one, whatever the plan says meanwhile
    expect(why({ moving: new Set(names) }, ['c'])).toEqual(['next', 'next', 'moving now', 'working: comes when free', 'waiting on a question']);
    expect(why({ moving: new Set(names), plan: new Map([...plan, ['b', 'being moved now']]) }, ['c']).filter((w) => w === 'moving now').length).toBe(1);
    for (const moving of [new Set<string>(), new Set(names)]) for (const arriving of [[], ['a'], ['d'], ['a', 'b']]) expect(why({ moving }, arriving).filter((w) => w === 'moving now').length).toBeLessThanOrEqual(1);
    // one the server tried and could not bring is not the one moving; it says why, and what it waits for now wins over that
    expect(why({ moving: new Set(names), results: new Map([['a', 'not moved: it did not start'], ['d', 'working: comes when free']]) })).toEqual(['not moved: it did not start', 'moving now', 'next', 'working: comes when free', 'waiting on a question']);
    // what it was busy with when the server tried is over: the plan says it is free now, so its turn comes
    expect(why({ results: new Map([['a', 'working: comes when free'], ['b', 'not free yet']]) })).toEqual(['next', 'next', 'next', 'working: comes when free', 'waiting on a question']);
    expect(comingWhy(['a'], { moving: new Set(), results: new Map([['a', 'working: comes when free']]), plan: null }).get('a')).toBe('working: comes when free'); // no plan to say otherwise
    // other reasons are the server's own words, without the other runtime's name
    expect(comingWhy(['a'], { ...MOVE, plan: new Map([['a', 'herdr is not answering']]) }).get('a')).toBe('the other terminal is not answering');
    expect(comingWhy(['a'], { ...MOVE, plan: new Map([['a', 'holds a scheduled job (moving would drop it)']]) }).get('a')).toBe('holds a scheduled job (moving would drop it)');
    // the plan is not known yet, or the server does not plan to move it: nothing is claimed
    expect(comingWhy(['a'], { ...MOVE, plan: null }).get('a')).toBe('');
    expect(comingWhy(['zz'], MOVE).get('zz')).toBe('');
    expect(comingWhy(['zz'], { ...MOVE, moving: new Set(['zz']) }).get('zz')).toBe('');
    // … and such a session is not said to be in the other terminal either (its pane here may just have closed)
    expect(agentRows({ list: NO_LIST, snap: { sessions: [{ name: 'zz', paneId: 'gone', status: 'idle' }, { name: 'docs', paneId: 'x', status: 'idle' }] }, focus: null, move: MOVE })).toEqual([{ kind: 'coming', name: 'docs', state: 'idle', why: 'next', from: FROM_OTHER }, { kind: 'coming', name: 'zz', state: 'idle', why: '', from: '' }]);
    expect(agentRows({ list: NO_LIST, snap: { sessions: [{ name: 'zz', paneId: 'gone', status: 'idle' }] }, focus: null })[0]).toMatchObject({ why: '', from: FROM_OTHER }); // the plan is not known yet
    expect(['working', 'Working', 'waiting on a permission prompt or a question', 'waiting on a question', 'being moved now', 'no Claude session id yet'].map(waitWords)).toEqual(['working: comes when free', 'working: comes when free', 'waiting on a question', 'waiting on a question', 'moving now', 'no Claude session id yet']);
    // in the list: the one moving first, then those whose turn comes, then those that wait
    const snap: Snap = { sessions: names.map((n) => ({ name: n, paneId: 'x:' + n, status: n === 'd' ? 'working' : n === 'e' ? 'blocked' : 'idle' })) };
    const rows = agentRows({ list: NO_LIST, snap, focus: null, move: { moving: new Set(names), results: new Map(), plan: new Map([...plan].reverse()) } });
    expect(rows.map((r) => [r.name, r.kind === 'coming' ? r.why : '?'])).toEqual([['c', 'moving now'], ['a', 'next'], ['b', 'next'], ['d', 'working: comes when free'], ['e', 'waiting on a question']]);
    expect(rows.every((r) => r.kind === 'coming' && r.paneId === undefined)).toBe(true); // nothing here to click yet
    expect(JSON.stringify(rows)).not.toMatch(/coming over|coming soon/);
  });

  test('a session that is arriving has one entry: its new pane, still under its temporary name, is that session, not another one', () => {
    const others = [{ name: 'monitor', state: 'idle' as const }, { name: 'a-session-name-of-thirty-chars', state: 'idle' as const }];
    expect(arrivingAs({ name: 'monitor-moving' }, others)).toBe('monitor');
    expect(arrivingAs({ name: 'a-session-name-of-thirty--moving' }, others)).toBe('a-session-name-of-thirty-chars'); // the temporary name is cut to a name's length
    expect([arrivingAs({ name: 'monitor' }, others), arrivingAs({ name: 'web-moving' }, others), arrivingAs({ name: '' }, others), arrivingAs({}, others), arrivingAs({ name: 'monitor-moving' }, [])]).toEqual([null, null, null, null, null]);
    const panes: HostPane[] = [...PANES, { pane_id: 'p9', tab_id: 't1', name: 'docs-moving', label: 'docs-moving', cwd: '/path/to/acme', status: 'idle', agent: 'claude' }];
    const list: HostList = { ...LIST, panes };
    const snap: Snap = { ...SNAP, sessions: [...SNAP.sessions!, { name: 'docs-moving', paneId: 'p9', status: 'idle' }] };
    const rows = agentRows({ list, snap, focus: 'p9', move: { ...MOVE, moving: new Set(['docs', 'billing']) } });
    expect(rows.map((r) => r.name)).toEqual(['api', 'web', 'ops', 'docs', 'billing']); // docs once, and never "docs-moving"
    expect(rows[3]).toEqual({ kind: 'coming', name: 'docs', state: 'idle', why: 'moving now', from: FROM_OTHER, paneId: 'p9', focused: true }); // its entry goes to the pane that is here
    expect(rows[4]).toMatchObject({ name: 'billing', why: 'working: comes when free' });
    expect(shownName(panes[4], snap, panes)).toBe('docs');
    expect(shownName(panes[1], snap, panes)).toBe('api');
    // the session is gone from the other terminal and the pane still has the temporary name (the rename failed): it is what it is called
    const after: Snap = { ...snap, sessions: snap.sessions!.filter((x) => x.name !== 'docs') };
    expect(agentRows({ list, snap: after, focus: null, move: MOVE }).map((r) => [r.kind, r.name])).toContainEqual(['agent', 'docs-moving']);
    expect(shownName(panes[4], after, panes)).toBe('docs-moving');
    // not an arrival until the old pane is closed and the name is the session's
    expect(arrived(new Set(['docs']), panes)).toEqual([]);
    expect(arrived(new Set(['docs']), [...PANES, { ...panes[4], name: 'docs' }])).toEqual(['docs']);
  });

  test('what the server said about a move, the note when some arrived', () => {
    const results = [{ name: 'a', result: 'moved' }, { name: 'c', result: 'waiting', why: 'working' }, { name: 'd', result: 'waiting' }, { name: 'e', result: 'failed', why: 'herdr did not answer' }];
    expect([...moveResultNotes(results)]).toEqual([['c', 'working: comes when free'], ['d', 'not free yet'], ['e', 'not moved: the other terminal did not answer']]);
    expect([cameOverNote(1), cameOverNote(3)]).toEqual(['1 session came over', '3 sessions came over']);
    expect(plainWords('no session runs in herdr; Herdr is not running')).toBe('no session runs in the other terminal; the other terminal is not running');
    expect(arrived(new Set(['web', 'docs', 'billing']), PANES)).toEqual(['web']); // seen there, a pane here now
    expect(arrived(new Set(['']), PANES)).toEqual([]);
  });

  test('`shiftboss terminal move` ends in the TUI only at a terminal, with something moved, and unless told not to', () => {
    expect(opensTuiAfterMove({ moved: 2, tty: true, noTui: false, dryRun: false })).toBe(true);
    expect(opensTuiAfterMove({ moved: 0, tty: true, noTui: false, dryRun: false })).toBe(false);
    expect(opensTuiAfterMove({ moved: 2, tty: false, noTui: false, dryRun: false })).toBe(false);
    expect(opensTuiAfterMove({ moved: 2, tty: true, noTui: true, dryRun: false })).toBe(false);
    expect(opensTuiAfterMove({ moved: 2, tty: true, noTui: false, dryRun: true })).toBe(false);
  });
});

describe('tui drawing', () => {
  const one: SpaceRow[] = [{ id: 'w1', number: 1, label: 'whizo-ai', state: null, current: true }];
  const text = (g: Grid) => g.toText();

  test('the sidebar right after start: spaces with one workspace, new and menu, a line, agents, the fold control', () => {
    const g = new Grid(26, 9);
    const hits = drawSide(g, { x: 0, y: 0, w: 26, h: 9 }, TH, { spaces: one, agents: [], order: 'grouped' });
    expect(text(g)).toEqual([
      ' spaces                  │',
      '                         │',
      ' · whizo-ai              │',
      '                         │',
      ' new                 menu│',
      '─────────────────────────│',
      ' agents           grouped│',
      '                         │',
      '                        «│',
    ]);
    expect([...hits.spaces]).toEqual([[2, 'w1']]);
    expect(hits.newAt).toEqual({ y: 4, x0: 0, x1: 4 });
    expect(hits.menuAt).toEqual({ y: 4, x0: 19, x1: 24 });
    expect(hits.orderAt).toEqual({ y: 6, x0: 18, x1: 24 });
    expect(hits.foldAt).toEqual({ y: 8, x0: 22, x1: 24 });
    expect([hits.edgeX, hits.ruleY]).toEqual([25, 5]); // what can be dragged: the rule at its right, the line between the areas
    expect([hits.spacesBody, hits.agentsBody]).toEqual([{ x: 0, y: 2, w: 25, h: 2 }, { x: 0, y: 8, w: 25, h: 1 }]);
    // headings and "new", "menu", the order: the dim text; the headings and the order bold
    expect(at(g, 1, 0)).toMatchObject({ ch: 's', fg: TH.overlay0, bold: true });
    expect(at(g, 1, 6)).toMatchObject({ ch: 'a', fg: TH.overlay0, bold: true });
    expect(at(g, 18, 6)).toMatchObject({ ch: 'g', fg: TH.overlay0, bold: true });
    expect(at(g, 1, 4)).toMatchObject({ ch: 'n', fg: TH.overlay0, bold: false });
    expect(at(g, 21, 4)).toMatchObject({ ch: 'm', fg: TH.overlay0, bold: false });
    expect(at(g, 24, 8)).toMatchObject({ ch: '«', fg: TH.overlay0 });
    // the current workspace: the text colour, bold, on the row colour, the whole row but not the rule
    expect(at(g, 3, 2)).toMatchObject({ ch: 'w', fg: TH.ink, bg: TH.activeRowBg, bold: true });
    expect([at(g, 0, 2).bg, at(g, 24, 2).bg]).toEqual([TH.activeRowBg, TH.activeRowBg]);
    expect(at(g, 25, 2)).toMatchObject({ ch: '│', fg: TH.surfaceDim, bg: TH.sidebarBg });
    expect(at(g, 1, 2)).toMatchObject({ ch: '·', fg: TH.overlay0 }); // no session in it
    expect(at(g, 0, 5)).toMatchObject({ ch: '─', fg: TH.surfaceDim });
    expect(at(g, 12, 3).bg).toBe(TH.sidebarBg); // the sidebar's own background everywhere else
  });

  test('agents are entries of two lines: the state mark, the workspace and the tab, then the name; the focused one on the row colour', () => {
    const g = new Grid(26, 24);
    const spaces = spaceRows(LIST, SNAP, 'w1');
    const agents = agentRows({ list: LIST, snap: SNAP, focus: 'p3', move: { ...MOVE, moving: new Set(['docs', 'billing']) } });
    const hits = drawSide(g, { x: 0, y: 0, w: 26, h: 24 }, TH, { spaces, agents: agents.slice(0, 4), order: 'grouped' });
    expect(text(g)).toEqual([
      ' spaces                  │',
      '                         │',
      ' ● acme                  │',
      ' ● notes                 │',
      '                         │',
      '                         │',
      '                         │',
      '                         │',
      '                         │',
      '                         │',
      '                         │',
      ' new                 menu│',
      '─────────────────────────│',
      ' agents           grouped│',
      '                         │',
      ' ● acme · build          │',
      '   api                   │',
      ' ● acme · build          │',
      '   web                   │',
      ' ● notes                 │',
      '   ops                   │',
      ' ○ moving now · other te…│',
      '   docs                  │',
      '                        «│',
    ]);
    expect([...hits.spaces]).toEqual([[2, 'w1'], [3, 'w2']]);
    expect([...hits.agents]).toEqual([[15, 'p2'], [16, 'p2'], [17, 'p3'], [18, 'p3'], [19, 'p4'], [20, 'p4']]); // a session that is not here yet cannot be clicked
    expect([hits.spaceBar, hits.agentBar]).toEqual([null, null]); // everything fits: no scroll bar
    // each state its mark and colour, on the marks and nowhere else
    expect(at(g, 1, 2)).toMatchObject({ ch: '●', fg: TH.red, bg: TH.activeRowBg }); // acme: web needs the owner
    expect(at(g, 1, 3)).toMatchObject({ ch: '●', fg: TH.teal }); // notes: ops is done
    expect(at(g, 1, 15)).toMatchObject({ ch: '●', fg: TH.yellow }); // api is working
    expect(at(g, 1, 17)).toMatchObject({ ch: '●', fg: TH.red, bg: TH.activeRowBg });
    // a workspace's name: subdued, and the text colour and bold when it is the current one
    expect(at(g, 3, 3)).toMatchObject({ ch: 'n', fg: TH.subtext0, bold: false });
    expect(at(g, 3, 2)).toMatchObject({ ch: 'a', fg: TH.ink, bold: true });
    // an entry: the workspace bold and subdued, " · " and the tab dim, the name under it dim
    expect(at(g, 3, 15)).toMatchObject({ ch: 'a', fg: TH.subtext0, bg: TH.sidebarBg, bold: true });
    expect(at(g, 8, 15)).toMatchObject({ ch: '·', fg: TH.overlay0, bold: false });
    expect(at(g, 10, 15)).toMatchObject({ ch: 'b', fg: TH.overlay0, bold: false });
    expect(at(g, 3, 16)).toMatchObject({ ch: 'a', fg: TH.overlay0, bold: false });
    // the focused session: both lines on the row colour, its workspace in the text colour
    expect(at(g, 3, 17)).toMatchObject({ ch: 'a', fg: TH.ink, bg: TH.activeRowBg, bold: true });
    expect(at(g, 3, 18)).toMatchObject({ ch: 'w', fg: TH.overlay0, bg: TH.activeRowBg });
    expect([at(g, 0, 17).bg, at(g, 24, 18).bg, at(g, 24, 16).bg, at(g, 25, 17).bg]).toEqual([TH.activeRowBg, TH.activeRowBg, TH.sidebarBg, TH.sidebarBg]);
    // not here yet: the same two lines, quiet: the mark of its state without the colour, why and where dim, nothing bold
    expect(at(g, 1, 21)).toMatchObject({ ch: '○', fg: TH.overlay0 });
    expect(at(g, 3, 21)).toMatchObject({ ch: 'm', fg: TH.overlay0, bold: false });
    expect(at(g, 16, 21)).toMatchObject({ ch: 'o', fg: TH.overlay0, bold: false });
    expect(at(g, 3, 22)).toMatchObject({ ch: 'd', fg: TH.overlay0, bold: false });
    // the order switch says which order it is
    const idle = new Grid(26, 12);
    drawSide(idle, { x: 0, y: 0, w: 26, h: 12 }, TH, { spaces: [{ ...one[0], state: 'idle' }], agents: [{ kind: 'agent', paneId: 'p', workspace: 'whizo-ai', tab: 'build', name: 'claude', state: 'idle', focused: false }], order: 'priority' });
    expect(text(idle).slice(2, 3).concat(text(idle).slice(7, 11))).toEqual([' ○ whizo-ai              │', ' agents          priority│', '                         │', ' ○ whizo-ai · build      │', '   claude                │']);
    expect(at(idle, 1, 9)).toMatchObject({ ch: '○', fg: TH.green });
    expect([...text(g), ...text(idle)].join('\n').toLowerCase()).not.toContain('herdr');
  });

  test('a row that does not fit is cut with …: every part by turns, so a short one shows whole', () => {
    const st = {}, mark = { text: '●', style: st, mark: true };
    const row = (parts: { text: string; mark?: boolean }[], max: number, o = {}) => fitRow(parts.map((p) => ({ style: st, ...p })), max, st, o).map((p) => p.text).join('');
    expect(row([mark, { text: 'acme' }, { text: 'build' }], 24)).toBe('● acme · build');
    expect(row([mark, { text: 'acme' }], 24)).toBe('● acme'); // a blank after the mark, " · " between two texts
    expect(row([mark, { text: 'acme' }, { text: '' }], 24)).toBe('● acme'); // a part with nothing in it is not there
    // 24 columns: the short workspace whole, the long tab cut
    expect(row([mark, { text: 'Ditra' }, { text: 'monitor + intake-v2' }], 24)).toBe('● Ditra · monitor + int…');
    // both long: each gets the same
    expect(row([mark, { text: 'a-workspace-with-a-long-name' }, { text: 'a-tab-with-a-long-name' }], 24)).toBe('● a-workspa… · a-tab-wi…');
    expect(textWidth(row([mark, { text: 'a-workspace-with-a-long-name' }, { text: 'a-tab-with-a-long-name' }], 24))).toBe(24);
    for (let max = 0; max <= 40; max++) expect(textWidth(row([mark, { text: 'a-workspace-with-a-long-name' }, { text: 'a-tab-with-a-long-name' }], max))).toBeLessThanOrEqual(Math.max(1, max)); // never wider than its room (the mark alone is never cut)
    // no room for a column of each: the texts nearest the end are kept
    expect(row([mark, { text: 'acme' }, { text: 'build' }], 6)).toBe('● bui…');
    expect(row([mark, { text: 'acme' }, { text: 'build' }], 7)).toBe('● … · …');
    expect(row([mark, { text: 'acme' }, { text: 'build' }], 1)).toBe('●');
    expect(row([{ text: '提交反馈的工作区' }, { text: 'tab' }], 12)).toBe('提交… · tab'); // by columns, not by characters
    // in order (a session that is not here yet): why it is not comes first and whole, where it runs gets what is left, or goes
    const coming = (why: string, max: number) => row([mark, { text: why }, { text: 'other terminal' }], max, { inOrder: true, minTail: 6 });
    expect(coming('next', 24)).toBe('● next · other terminal');
    expect(coming('moving now', 24)).toBe('● moving now · other te…');
    expect(coming('waiting on a question', 24)).toBe('● waiting on a question');
    expect(coming('working: comes when free', 24)).toBe('● working: comes when f…');
    expect(coming('working: comes when free', 34)).toBe('● working: comes when free');
    expect(coming('working: comes when free', 43)).toBe('● working: comes when free · other terminal');
    expect(coming('', 24)).toBe('● other terminal'); // nothing known: only where it runs
  });

  test('more workspaces or more agents than rows: whole entries from where the list is scrolled to, a thin scroll bar, the wheel\'s room', () => {
    const many: AgentRow[] = Array.from({ length: 20 }, (_, i) => ({ kind: 'agent' as const, paneId: 'p' + i, workspace: 'a-workspace-with-a-long-name', tab: 'tab', name: 'session-number-' + i, state: 'idle' as const, focused: i === 15 }));
    const g = new Grid(26, 16);
    const draw = (o: { agentScroll?: number; revealAgent?: boolean }) => drawSide(g, { x: 0, y: 0, w: 26, h: 16 }, TH, { spaces: one, agents: many, order: 'grouped', ...o });
    let hits = draw({});
    expect(text(g).slice(8)).toEqual([
      '─────────────────────────│',
      ' agents           grouped│',
      '                         │',
      ' ○ a-workspace-wi… · tab▕│', // by turns: the short tab shows whole, the long workspace is cut
      '   session-number-0     ▕│',
      ' ○ a-workspace-wi… · tab▕│',
      '   session-number-1     ▕│',
      '                        «│', // half an entry is not drawn; the fold control lies on the last row
    ]);
    expect(text(g).every((l) => l.length === 26 && l.endsWith('│'))).toBe(true); // long names are cut, never the rule
    expect(hits.agentScroll).toEqual({ start: 0, max: 18, shown: 2 });
    expect(hits.agentBar).toEqual({ x: 24, y: 11, h: 5 });
    expect([...hits.agents]).toEqual([[11, 'p0'], [12, 'p0'], [13, 'p1'], [14, 'p1']]);
    expect(at(g, 24, 11)).toMatchObject({ ch: '▕', fg: TH.overlay0 }); // the thumb, at the top
    expect(at(g, 24, 13)).toMatchObject({ ch: '▕', fg: TH.surfaceDim }); // the track
    // scrolled by the wheel: from that entry on
    hits = draw({ agentScroll: 7 });
    expect(text(g)[12]).toBe('   session-number-7     ▕│');
    expect(hits.agentScroll.start).toBe(7);
    expect(draw({ agentScroll: 99 }).agentScroll.start).toBe(18); // never past the end
    expect(text(g)[14]).toBe('   session-number-19    ▕│');
    expect(at(g, 24, 14).ch).toBe('▕');
    // the focus went to another session: the list moves to show it
    expect(draw({ agentScroll: 0, revealAgent: true }).agentScroll.start).toBe(14);
    expect(text(g)[14]).toBe('   session-number-15    ▕│');
    expect(at(g, 3, 14).bg).toBe(TH.activeRowBg);
    // the same for workspaces
    const spaces: SpaceRow[] = Array.from({ length: 12 }, (_, i) => ({ id: 'w' + i, number: i + 1, label: 'space-' + i, state: null, current: i === 10 }));
    const s = new Grid(26, 16);
    let sh = drawSide(s, { x: 0, y: 0, w: 26, h: 16 }, TH, { spaces, agents: [], order: 'grouped' });
    expect(text(s).slice(0, 8)).toEqual([' spaces                  │', '                         │', ' · space-0              ▕│', ' · space-1              ▕│', ' · space-2              ▕│', ' · space-3              ▕│', ' · space-4              ▕│', ' new                 menu│']);
    expect([sh.spaceScroll, sh.spaceBar]).toEqual([{ start: 0, max: 7, shown: 5 }, { x: 24, y: 2, h: 5 }]);
    sh = drawSide(s, { x: 0, y: 0, w: 26, h: 16 }, TH, { spaces, agents: [], order: 'grouped', revealSpace: true });
    expect([sh.spaceScroll.start, text(s)[6], [...sh.spaces].length]).toEqual([6, ' · space-10             ▕│', 5]);
    expect(at(s, 23, 6).bg).toBe(TH.activeRowBg); // the row colour stops before the scroll bar
    expect(at(s, 24, 6).bg).toBe(TH.sidebarBg);
  });

  test('the sidebar at the width its edge was dragged to, and with the line between its areas moved', () => {
    const agents = agentRows({ list: LIST, snap: SNAP, focus: 'p3', move: MOVE });
    const narrow = new Grid(18, 22);
    const nh = drawSide(narrow, { x: 0, y: 0, w: 18, h: 22 }, TH, { spaces: spaceRows(LIST, SNAP, 'w1'), agents, order: 'grouped' });
    expect(text(narrow).slice(10, 22)).toEqual([
      ' new         menu│',
      '─────────────────│',
      ' agents   grouped│',
      '                 │',
      ' ● acme · build ▕│',
      '   api          ▕│',
      ' ● acme · build ▕│',
      '   web          ▕│',
      ' ● notes        ▕│',
      '   ops          ▕│',
      ' ○ next · other…▕│',
      '   docs         «│',
    ]);
    expect([nh.edgeX, nh.menuAt, nh.orderAt]).toEqual([17, { y: 10, x0: 11, x1: 16 }, { y: 12, x0: 10, x1: 16 }]);
    const wide = new Grid(36, 22);
    drawSide(wide, { x: 0, y: 0, w: 36, h: 22 }, TH, { spaces: spaceRows(LIST, SNAP, 'w1'), agents, order: 'grouped', split: 0.25 });
    expect(text(wide).slice(5, 20)).toEqual([
      ' new                           menu│',
      '───────────────────────────────────│',
      ' agents                     grouped│',
      '                                   │',
      ' ● acme · build                    │',
      '   api                             │',
      ' ● acme · build                    │',
      '   web                             │',
      ' ● notes                           │',
      '   ops                             │',
      ' ○ next · other terminal           │',
      '   docs                            │',
      ' ● working: comes when free        │',
      '   billing                         │',
      '                                   │',
    ]);
    // at an offset the drawing is the same, moved
    const off = new Grid(30, 12);
    const oh = drawSide(off, { x: 2, y: 1, w: 26, h: 9 }, TH, { spaces: one, agents: [], order: 'grouped' });
    expect(text(off).slice(1, 10)).toEqual(['   spaces                  │', '                           │', '   · whizo-ai              │', '                           │', '   new                 menu│', '  ─────────────────────────│', '   agents           grouped│', '                           │', '                          «│']);
    expect([oh.edgeX, oh.ruleY, oh.foldAt, [...oh.spaces]]).toEqual([27, 6, { y: 9, x0: 24, x1: 26 }, [[3, 'w1']]]);
  });

  test('folded: 3 columns and a rule; a number and a state mark per workspace, a line, the same per agent, and the control that opens it again', () => {
    const g = new Grid(4, 12);
    const agents = agentRows({ list: LIST, snap: SNAP, focus: 'p3', move: MOVE });
    const hits = drawRail(g, { x: 0, y: 0, w: 4, h: 12 }, TH, { spaces: spaceRows(LIST, SNAP, 'w1'), agents });
    expect(text(g)).toEqual(['1 ●│', '2 ●│', '   │', '   │', '   │', '   │', '───│', '1 ●│', '2 ●│', '3 ●│', '4 ○│', ' » │']);
    expect([...hits.spaces]).toEqual([[0, 'w1'], [1, 'w2']]);
    expect([...hits.agents]).toEqual([[7, 'p2'], [8, 'p3'], [9, 'p4']]); // the fourth is not here yet: nothing to go to
    expect(hits.foldAt).toEqual({ y: 11, x0: 0, x1: 2 });
    expect([hits.edgeX, hits.ruleY]).toEqual([null, null]); // nothing to drag
    expect(at(g, 0, 0)).toMatchObject({ ch: '1', fg: TH.ink, bg: TH.activeRowBg }); // the current workspace
    expect(at(g, 2, 0)).toMatchObject({ ch: '●', fg: TH.red, bg: TH.activeRowBg });
    expect(at(g, 0, 1)).toMatchObject({ ch: '2', fg: TH.overlay0, bg: TH.sidebarBg });
    expect(at(g, 2, 1).fg).toBe(TH.teal);
    expect(at(g, 2, 7)).toMatchObject({ ch: '●', fg: TH.yellow });
    expect(at(g, 0, 8)).toMatchObject({ ch: '2', fg: TH.ink, bg: TH.activeRowBg }); // the focused session
    expect(at(g, 2, 10)).toMatchObject({ ch: '○', fg: TH.overlay0 }); // not here yet: without the colour
    expect(at(g, 0, 6)).toMatchObject({ ch: '─', fg: TH.surfaceDim });
    expect(at(g, 1, 11)).toMatchObject({ ch: '»', fg: TH.overlay0 });
    expect(at(g, 3, 4)).toMatchObject({ ch: '│', fg: TH.surfaceDim });
    const first = new Grid(4, 6);
    drawRail(first, { x: 0, y: 0, w: 4, h: 6 }, TH, { spaces: one });
    expect(text(first)).toEqual(['1 ·│', '   │', '   │', '   │', '   │', ' » │']); // under 7 rows: only the workspaces
    const ten = new Grid(4, 30);
    drawRail(ten, { x: 0, y: 0, w: 4, h: 30 }, TH, { spaces: one, agents: Array.from({ length: 11 }, (_, i) => ({ kind: 'agent' as const, paneId: 'p' + i, workspace: 'w', tab: '', name: 'n' + i, state: 'idle' as const, focused: false })) });
    expect(text(ten).slice(24, 27)).toEqual(['9 ○│', '10○│', '11○│']);
  });

  test('T-102: each tab carries the dot of its sessions, worst first, the same as the sidebar; plain-terminal tabs none', () => {
    const states = tabStates(LIST, SNAP);
    expect([...states]).toEqual([['t1', null], ['t2', 'blocked'], ['t3', 'done']]); // t2: api working + web on a prompt
    // matches the sidebar's workspace rows, made from the same rule
    expect(spaceRows(LIST, SNAP, 'w1').map((r) => r.state)).toEqual([worst([states.get('t1')!, states.get('t2')!]), states.get('t3')!]);
    expect(tabStates({ ...LIST, panes: LIST.panes.map((p) => p.pane_id === 'p3' ? { ...p, status: 'idle' } : p) }, SNAP).get('t2')).toBe('working'); // the prompt answered: red goes at once
    expect(tabStates(LIST, SNAP, new Set(['p2'])).get('t2')).toBe('blocked'); // needs you over lost
    const g = new Grid(40, 1);
    drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: TABS.filter((t) => t.workspace_id === 'w1'), tab: 't1', states });
    expect(text(g)[0]).toBe('   1     ● build    +'); // the dot in the padding: every tab as wide as before
    expect(at(g, 9, 0)).toMatchObject({ ch: '●', fg: TH.red, bg: TH.surface0 });
    drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: TABS.filter((t) => t.workspace_id === 'w1'), tab: 't2', states });
    expect(at(g, 9, 0)).toMatchObject({ ch: '●', fg: TH.red, bg: TH.blue }); // on the current tab too
    expect(at(g, 11, 0)).toMatchObject({ ch: 'b', fg: TH.onBlue, bg: TH.blue });
  });

  test('the tab row: a block per tab of the current workspace, its number when it has no name, the current one on blue, then +', () => {
    const g = new Grid(40, 1);
    const tab = (n: number, label = ''): HostTab => ({ tab_id: 't' + n, workspace_id: 'w1', number: n, label });
    let hits = drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: [tab(1)], tab: 't1' });
    expect(text(g)[0]).toBe('   1      +');
    expect(hits).toEqual({ tabs: [{ x0: 0, x1: 7, tabId: 't1' }], plus: { x0: 9, x1: 11 }, left: null, right: null, scroll: 0, max: 0 });
    expect(at(g, 3, 0)).toMatchObject({ ch: '1', fg: TH.onBlue, bg: TH.blue, bold: false }); // a tab that was not named is not bold
    expect([at(g, 0, 0).bg, at(g, 7, 0).bg, at(g, 8, 0).bg, at(g, 30, 0).bg]).toEqual([TH.blue, TH.blue, TH.panelBg, TH.panelBg]); // eight columns, then the bar
    expect(at(g, 10, 0)).toMatchObject({ ch: '+', fg: TH.overlay1, bg: TH.panelBg });
    hits = drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: [tab(2, 'build'), tab(1)], tab: 't2' });
    expect(text(g)[0]).toBe('   1       build    +');
    expect(hits).toMatchObject({ tabs: [{ x0: 0, x1: 7, tabId: 't1' }, { x0: 9, x1: 17, tabId: 't2' }], plus: { x0: 19, x1: 21 } });
    expect(at(g, 3, 0)).toMatchObject({ ch: '1', fg: TH.overlay0, bg: TH.surface0, bold: false }); // not current, not named: the dimmest
    expect(at(g, 11, 0)).toMatchObject({ ch: 'b', fg: TH.onBlue, bg: TH.blue, bold: true }); // current and named
    expect(at(g, 8, 0).bg).toBe(TH.panelBg); // one column between two tabs
    drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: [tab(2, 'build'), tab(1)], tab: 't1' });
    expect(at(g, 11, 0)).toMatchObject({ ch: 'b', fg: TH.overlay1, bg: TH.surface0, bold: false }); // named, not current: a little brighter
    // the current tab shows one pane alone because the owner zoomed it
    drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: [tab(1), tab(2, 'build')], tab: 't2', zoomed: true });
    expect(text(g)[0]).toBe('   1       build Z    +');
    // no tab yet (for the moment a terminal is opening): the + is there
    expect(drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: [], tab: null })).toMatchObject({ tabs: [], plus: { x0: 0, x1: 2 } });
    expect(text(g)[0]).toBe(' +');
    // more tabs than fit: " < " and " > " scroll them, a … where tabs are hidden, the last one cut
    const nine = Array.from({ length: 9 }, (_, i) => tab(i + 1, 'project-' + i));
    const many = drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: nine, tab: 't1', reveal: true });
    expect(text(g)[0]).toBe(' <   project-0     project-1     … >  +');
    expect(many).toEqual({ tabs: [{ x0: 3, x1: 15, tabId: 't1' }, { x0: 17, x1: 29, tabId: 't2' }, { x0: 31, x1: 33, tabId: 't3' }], plus: { x0: 37, x1: 39 }, left: { x0: 0, x1: 2 }, right: { x0: 34, x1: 36 }, scroll: 0, max: 7 });
    expect(at(g, 1, 0)).toMatchObject({ ch: '<', fg: TH.overlay0, bg: TH.surface0 }); // nothing before the first: dim
    expect(at(g, 35, 0)).toMatchObject({ ch: '>', fg: TH.overlay1, bg: TH.surface0 });
    expect(at(g, 33, 0)).toMatchObject({ ch: '…', fg: TH.overlay0, bg: TH.surface0 });
    drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: nine, tab: 't5', reveal: true }); // another tab became current: it is brought in
    expect(text(g)[0]).toBe(' < … project-3     project-4     … >  +');
    expect(at(g, 20, 0).bg).toBe(TH.blue);
    expect(drawTabRow(g, { x: 0, y: 0, w: 40, h: 1 }, TH, { tabs: nine, tab: 't5', scroll: 7 })).toMatchObject({ scroll: 7, tabs: [{ tabId: 't8' }, { tabId: 't9' }] }); // scrolled by " > ": the current one may be out of sight
    expect(text(g)[0]).toBe(' < … project-7     project-8       >  +');
    expect(at(g, 35, 0).fg).toBe(TH.overlay0); // nothing after the last
    // at an offset, beside the sidebar
    const wide = new Grid(60, 2);
    expect(drawTabRow(wide, { x: 26, y: 1, w: 34, h: 1 }, TH, { tabs: [tab(1)], tab: 't1' }).tabs).toEqual([{ x0: 26, x1: 33, tabId: 't1' }]);
    expect(text(wide)[1]).toBe(' '.repeat(26) + '   1      +');
    expect(at(wide, 25, 1).bg).toBe(DEFAULT); // nothing outside its row
  });

  test('a pane\'s box: a thin border, blue with the focus; its name only when it was given one; what is unusual in the bottom border', () => {
    const g = new Grid(43, 4);
    drawPaneBox(g, { x: 0, y: 0, w: 43, h: 4 }, TH, { focused: true });
    expect(text(g)).toEqual(['┌' + '─'.repeat(41) + '┐', '│' + ' '.repeat(41) + '│', '│' + ' '.repeat(41) + '│', '└' + '─'.repeat(41) + '┘']);
    expect([at(g, 0, 0).fg, at(g, 42, 2).fg]).toEqual([TH.blue, TH.blue]);
    g.text(1, 1, 'kept'); // what is inside is the program's: drawing the box again leaves it
    drawPaneBox(g, { x: 0, y: 0, w: 43, h: 4 }, TH, { focused: false, name: 'api', note: 'scrolled back 9 of 300' });
    expect(text(g)[0]).toBe('┌─ api ' + '─'.repeat(35) + '┐');
    expect(text(g)[1]).toBe('│kept' + ' '.repeat(37) + '│');
    expect(text(g)[3]).toBe('└─ scrolled back 9 of 300 ' + '─'.repeat(16) + '┘');
    expect(at(g, 0, 0).fg).toBe(TH.surface1); // without the focus: the quiet rule colour
    expect(at(g, 3, 0)).toMatchObject({ ch: 'a', fg: TH.overlay1 });
    const n = new Grid(16, 3);
    drawPaneBox(n, { x: 0, y: 0, w: 16, h: 3 }, TH, { focused: true, name: 'a-very-long-session-name' });
    expect(text(n)[0]).toBe('┌─ a-very-lo… ─┐'); // a long name is cut, never the border
  });

  test('a scroll bar: a thumb on the right border, where the part that shows is; none without scroll-back', () => {
    const g = new Grid(6, 12);
    drawPaneBox(g, { x: 0, y: 0, w: 6, h: 12 }, TH, { focused: true });
    drawScrollBar(g, 5, 1, 10, TH, { max: 0, scroll: 0, focused: true });
    expect(text(g).slice(1, 11).every((l) => l.endsWith('│'))).toBe(true);
    drawScrollBar(g, 5, 1, 10, TH, { max: 10, scroll: 0, focused: true }); // half of the text shows: half a thumb, at the bottom
    expect(text(g).map((l) => l[5]).join('')).toBe('┐│││││┃┃┃┃┃┘');
    expect(at(g, 5, 6)).toMatchObject({ ch: '┃', fg: TH.blueHi });
    drawPaneBox(g, { x: 0, y: 0, w: 6, h: 12 }, TH, { focused: false });
    drawScrollBar(g, 5, 1, 10, TH, { max: 10, scroll: 10, focused: false }); // scrolled to the top
    expect(text(g).map((l) => l[5]).join('')).toBe('┐┃┃┃┃┃│││││┘');
    expect(at(g, 5, 1).fg).toBe(TH.overlay1);
  });

  test('the one-field box: a new tab with the next number in it; the same box for another name, and for why not', () => {
    const g = new Grid(60, 9);
    const cur = drawPrompt(g, { x: 0, y: 0, w: 60, h: 9 }, TH, { title: 'new tab', value: '2' });
    expect(text(g).slice(1, 8)).toEqual([
      '  ┌──────────────────────────────────────────────────────┐',
      '  │new tab                                               │',
      '  │                                                      │',
      '  │ 2                                                    │',
      '  │           ↵ save    ^c clear    esc cancel           │',
      '  │                                                      │',
      '  └──────────────────────────────────────────────────────┘',
    ]);
    expect(cur).toEqual({ x: 5, y: 4 }); // the cursor after what the field holds
    expect(at(g, 2, 1).fg).toBe(TH.blue);
    expect(at(g, 3, 2)).toMatchObject({ ch: 'n', fg: TH.blueHi, bold: true });
    expect(at(g, 14, 5)).toMatchObject({ ch: '↵', fg: TH.blueHi });
    expect(at(g, 16, 5)).toMatchObject({ ch: 's', fg: TH.overlay1 });
    drawPrompt(g, { x: 0, y: 0, w: 60, h: 9 }, TH, { title: 'rename pane', value: 'Bad Name', error: 'Name: lowercase letters.' });
    expect(text(g)[2]).toContain('│rename pane');
    expect(text(g)[4]).toContain('│ Bad Name');
    expect(text(g)[5].trim()).toBe('│               Name: lowercase letters.               │');
    expect(at(g, 18, 5).fg).toBe(TH.yellow);
    expect(drawPrompt(g, { x: 0, y: 0, w: 60, h: 9 }, TH, { title: 'new tab', value: '', busy: true })).toBeNull(); // while it opens: no cursor
    expect(text(g)[5]).toContain('opening…');
    expect(drawPrompt(new Grid(12, 3), { x: 0, y: 0, w: 12, h: 3 }, TH, { title: 'new tab', value: '2' })).toBeNull(); // no room: nothing drawn
    const q = new Grid(60, 9);
    drawConfirm(q, { x: 0, y: 0, w: 60, h: 9 }, TH, { title: 'close workspace', text: 'Close acme? It closes its 2 tabs.' });
    expect(text(q).slice(2, 6).map((l) => l.trim())).toEqual(['│close workspace                                       │', '│                                                      │', '│ Close acme? It closes its 2 tabs.                    │', '│                 ↵ close    esc keep                  │']);
  });

  test('a note is a small box in the bottom right corner', () => {
    const g = new Grid(40, 6);
    drawNote(g, { x: 4, y: 0, w: 36, h: 6 }, TH, '3 sessions came over');
    expect(text(g).slice(3)).toEqual([' '.repeat(16) + '┌──────────────────────┐', ' '.repeat(16) + '│ 3 sessions came over │', ' '.repeat(16) + '└──────────────────────┘']);
    expect(at(g, 16, 3).fg).toBe(TH.blue);
    const narrow = new Grid(20, 4);
    drawNote(narrow, { x: 0, y: 0, w: 20, h: 4 }, TH, 'a note far too long for this terminal');
    expect(text(narrow)[2]).toBe('│ a note far too … │');
    drawNote(new Grid(40, 6), { x: 0, y: 0, w: 40, h: 6 }, TH, ''); // nothing to say: nothing drawn
  });




});

// ---------- the menus ----------

describe('tui menus', () => {
  const state: MenuState = { zoomed: false, rightClicks: new Set() };
  const labels = (m: Menu | null) => (m?.rows ?? []).map((r) => (r ? r.label : '-'));

  test('exactly these rows: on a pane, on a tab, on a workspace, and under "menu"', () => {
    const pane = menuFor({ kind: 'pane', pane: 'p2' }, state)!;
    expect(labels(pane)).toEqual(['Rename pane', 'Split right', 'Split down', 'Zoom', 'Send right-clicks to pane', 'Close pane']);
    expect(pane.rows[0]).toEqual({ label: 'Rename pane', act: 'rename-pane', pane: 'p2', key: 'P' });
    expect(pane.rows[5]).toEqual({ label: 'Close pane', act: 'close-pane', pane: 'p2', key: 'x', danger: true });
    expect(labels(menuFor({ kind: 'pane', pane: 'p2' }, { zoomed: true, rightClicks: new Set(['p2']) }))).toEqual(['Rename pane', 'Split right', 'Split down', 'Leave zoom', 'Keep right-clicks here', 'Close pane']);
    const tab = menuFor({ kind: 'tab', tab: 't2' }, state)!;
    expect(labels(tab)).toEqual(['New tab', 'Rename', 'Close']);
    expect(tab.rows.slice(1)).toEqual([{ label: 'Rename', act: 'rename-tab', tab: 't2', key: 'T' }, { label: 'Close', act: 'close-tab', tab: 't2', key: 'X', danger: true }]);
    const ws = menuFor({ kind: 'workspace', workspace: 'w2' }, state)!;
    expect(ws.rows).toEqual([{ label: 'Rename', act: 'rename-workspace', workspace: 'w2', key: 'W' }, { label: 'Close', act: 'close-workspace', workspace: 'w2', key: 'D', danger: true }]);
    expect(labels(menuFor({ kind: 'main' }, state))).toEqual(['settings', 'keybinds', 'reload config', 'detach']);
    expect(menuFor({ kind: 'main' }, state)).toBe(MAIN_MENU);
    expect(menuFor({ kind: 'none' }, state)).toBeNull(); // empty space, a session that is not here yet: no menu
    const all = [pane, tab, ws, MAIN_MENU];
    expect(JSON.stringify(all)).not.toMatch(/[Mm]ove|herdr|session/);
    // every key a menu shows is the key that does the same after the prefix
    const acts: Record<string, string> = { 'rename-pane': 'rename-pane', 'split-side': 'split-side', 'split-stack': 'split-stack', zoom: 'zoom', 'close-pane': 'close-pane', 'new-tab': 'new-tab', 'rename-tab': 'rename-tab', 'close-tab': 'close-tab', 'rename-workspace': 'rename-workspace', 'close-workspace': 'close-workspace', keys: 'help', leave: 'leave', settings: 'settings', reload: 'reload' };
    for (const row of all.flatMap((m) => m.rows)) if (row?.key) expect([row.label, commandFor({ name: 'char', ch: row.key })?.name]).toEqual([row.label, acts[row.act]]);
  });

  test('it opens at the pointer and stays inside the screen; which row a click lands on; up and down wrap', () => {
    const m = menuFor({ kind: 'pane', pane: 'p2' }, state)!;
    expect(menuSize(m)).toEqual({ w: 29, h: 8 });
    expect(placeMenu(m, 10, 5, 80, 24)).toEqual({ x: 10, y: 5, w: 29, h: 8 });
    expect(placeMenu(m, 70, 20, 80, 24)).toEqual({ x: 51, y: 16, w: 29, h: 8 });
    expect(placeMenu(m, 5, 5, 20, 6)).toEqual({ x: 0, y: 0, w: 20, h: 6 }); // a screen smaller than the menu
    const r = placeMenu(m, 10, 5, 80, 24);
    expect(menuRowY(m, r, 0)).toBe(6); // right under the border: these menus have no heading
    expect(menuRowAt(m, r, 12, 6)).toBe(0);
    expect(menuRowAt(m, r, 37, 11)).toBe(5);
    expect(menuRowAt(m, r, 10, 6)).toBeNull(); // the border
    expect(menuRowAt(m, r, 38, 6)).toBeNull();
    expect(menuRowAt(m, r, 12, 12)).toBeNull(); // the bottom border
    expect(menuRowAt(m, r, 12, 5)).toBeNull();
    expect(firstItem(m)).toBe(0);
    expect([stepItem(m, 0, 1), stepItem(m, 5, 1), stepItem(m, 0, -1), stepItem(m, 5, -1)]).toEqual([1, 5, 0, 4]); // it stops at the ends
    expect(menuSize(MAIN_MENU)).toEqual({ w: 21, h: 6 });
    const lined: Menu = { title: 'title', rows: [{ label: 'a', act: 'keys' }, null, { label: 'b', act: 'leave' }] };
    expect([stepItem(lined, 0, 1), stepItem(lined, 2, -1), menuRowY(lined, { x: 0, y: 0, w: 16, h: 7 }, 0)]).toEqual([2, 0, 3]); // a dividing line is skipped; a heading takes two rows
  });

  test('what a click is on: a workspace\'s row, a session\'s entry or a pane, a tab, or nothing with a menu', () => {
    const h: Hits = {
      tabRowY: 0, tabs: [{ x0: 26, x1: 32, tabId: 't1' }, { x0: 36, x1: 42, tabId: 't2' }],
      side: { x: 0, y: 0, w: 26, h: 22 }, spaceRows: new Map([[2, 'w1'], [3, 'w2']]), agentRows: new Map([[9, 'p2'], [10, 'p2']]),
      boxes: [{ box: { x: 26, y: 1, w: 43, h: 21 }, pane: 'p2' }, { box: { x: 69, y: 1, w: 43, h: 21 }, pane: 'p3' }],
    };
    expect(targetAt(h, 5, 2)).toEqual({ kind: 'workspace', workspace: 'w1' });
    expect(targetAt(h, 5, 10)).toEqual({ kind: 'pane', pane: 'p2' }); // its entry under agents
    expect(targetAt(h, 5, 0)).toEqual({ kind: 'none' }); // the word "spaces", not a tab: the tab row starts after the sidebar
    expect(targetAt(h, 5, 15)).toEqual({ kind: 'none' });
    expect(targetAt(h, 30, 0)).toEqual({ kind: 'tab', tab: 't1' });
    expect(targetAt(h, 42, 0)).toEqual({ kind: 'tab', tab: 't2' });
    expect(targetAt(h, 34, 0)).toEqual({ kind: 'none' }); // between two tabs
    expect(targetAt(h, 26, 1)).toEqual({ kind: 'pane', pane: 'p2' }); // the box's corner
    expect(targetAt(h, 68, 21)).toEqual({ kind: 'pane', pane: 'p2' });
    expect(targetAt(h, 69, 10)).toEqual({ kind: 'pane', pane: 'p3' });
    expect(targetAt({ ...h, side: null }, 5, 2)).toEqual({ kind: 'none' });
  });

  test('drawn: a blue border, keys at the right, the selected item on blue, closing in red', () => {
    const m = menuFor({ kind: 'pane', pane: 'p2' }, state)!;
    const r = placeMenu(m, 70, 20, 80, 24);
    const g = new Grid(80, 24);
    drawMenu(g, r, TH, m, 1);
    expect(g.toText().slice(r.y, r.y + r.h).map((l) => l.slice(r.x))).toEqual([
      '┌───────────────────────────┐',
      '│ Rename pane             P │',
      '│ Split right             v │',
      '│ Split down              - │',
      '│ Zoom                    z │',
      '│ Send right-clicks to pane │',
      '│ Close pane              x │',
      '└───────────────────────────┘',
    ]);
    expect(at(g, r.x, r.y).fg).toBe(TH.blue);
    expect(at(g, r.x + 2, r.y + 2)).toMatchObject({ ch: 'S', fg: TH.onBlue, bg: TH.blue }); // selected
    expect(at(g, r.x + 27, r.y + 2).bg).toBe(TH.blue);
    expect(at(g, r.x + 2, r.y + 1)).toMatchObject({ ch: 'R', fg: DEFAULT, bg: DEFAULT });
    expect(at(g, r.x + 26, r.y + 4)).toMatchObject({ ch: 'z', fg: TH.overlay1 });
    expect(at(g, r.x + 2, r.y + 6)).toMatchObject({ ch: 'C', fg: TH.red, bg: DEFAULT });
    drawMenu(g, r, TH, m, 5);
    expect(at(g, r.x + 2, r.y + 6)).toMatchObject({ ch: 'C', fg: TH.onBlue, bg: TH.red });
  });
});

// ---------- starting the server, small helpers ----------

describe('tui helpers', () => {
  test('the trace: a time, a kind and numbers per line; counts of what came in, never what it said', () => {
    expect(TRACE_ENV).toBe('SHIFTBOSS_TUI_TRACE');
    expect(traceLine(1234.56, 'frame', { build: 1.234, bytes: 420, pending: false, ok: true })).toBe('    1234.6 frame build=1.2 bytes=420 pending=0 ok=1');
    expect(traceLine(0, 'start')).toBe('       0.0 start');
    // a word that is not one of the view's own cannot carry anything out: only letters, digits and - _ . / : stay, and not many
    expect(traceLine(1, 'api:POST/api/terminal/shell', { status: 200 })).toBe('       1.0 api:POST/api/terminal/shell status=200');
    expect(traceLine(1, 'x', { word: 'rm -rf "$HOME"; echo secret\n' })).toBe('       1.0 x word=rm-rfHOMEechosecret');
    expect(traceLine(1, 'x', { word: 'a'.repeat(200) })).toBe('       1.0 x word=' + 'a'.repeat(48));
    expect(traceLine(1, 'x', { n: NaN, m: Infinity })).toBe('       1.0 x n=- m=-');
    // a chunk of input: its size and what it parsed into
    const p = new InputParser();
    const typed = 'my password is hunter2\x1b[A\x1b[<0;12;5M\x1b[<0;12;5m\x1b[<35;3;3M\x1b[<64;3;3M\x02\x03\x1b[200~pasted secret\x1b[201~\x1b[?1;2c\x1b[<0;1';
    const tokens = p.feed(bytes(typed));
    const f = inputFields(typed.length, tokens, p.pending);
    expect(f).toEqual({ bytes: typed.length, tokens: 12, text: 1, seq: 1, mouse: 4, paste: 3, prefix: 1, reply: 1, intr: 1, press: 1, release: 1, move: 1, wheel: 1, pending: true });
    const line = traceLine(5, 'in', f);
    expect(line).toBe(`       5.0 in bytes=${typed.length} tokens=12 text=1 seq=1 mouse=4 paste=3 prefix=1 reply=1 intr=1 press=1 release=1 move=1 wheel=1 pending=1`);
    expect(line).not.toMatch(/hunter2|password|pasted|secret|12;5/);
    expect(inputFields(1, [{ t: 'esc' }], false)).toEqual({ bytes: 1, tokens: 1, esc: 1, pending: false });
    expect(inputFields(3, [], true)).toEqual({ bytes: 3, tokens: 0, pending: true });
    // the summary: how often, the median and the worst
    expect(midAndWorst([])).toEqual({ n: 0, median: 0, worst: 0 });
    expect(midAndWorst([5])).toEqual({ n: 1, median: 5, worst: 5 });
    expect(midAndWorst([9, 1, 5, 3])).toEqual({ n: 4, median: 3, worst: 9 });
    expect(midAndWorst([9, 1, 5, 3, 200])).toEqual({ n: 5, median: 5, worst: 200 });
    expect(summaryLines(100, new Map([['frame.build', [1, 2, 30]], ['list.ms', [4]]]))).toEqual(['     100.0 summary kinds=2', '     100.0 summary of=frame.build n=3 median_ms=2 worst_ms=30', '     100.0 summary of=list.ms n=1 median_ms=4 worst_ms=4']);
  });

  test('the trace is off unless a file is named, costs nothing then, and ends with the summary when it is on', () => {
    for (const none of [undefined, null, '', '  ']) {
      const off = openTrace(none);
      expect([off.on, off.now()]).toEqual([false, 0]);
      off.ev('frame', { build: 1 }, ['build']); off.close(); // nothing happens
    }
    let out = '', t = 0;
    const tr = openTrace(null, (text) => { out += text; }, () => t);
    expect(tr.on).toBe(true);
    expect(out).toMatch(/^ {7}0\.0 start pid=\d+ platform=\w+\n$/); // written at once: a file that cannot be written is found out at the start
    t = 10; tr.ev('in', { bytes: 3, tokens: 1, pending: false });
    t = 12.34; tr.ev('frame', { build: 1.5, wait: 0, drain: 0.44, bytes: 300 }, ['build', 'wait', 'drain']);
    t = 50; tr.ev('frame', { build: 4, wait: 8, drain: 2, bytes: 90, input: 40 }, ['build', 'wait', 'drain', 'input']);
    t = 60; tr.ev('list', { ms: 3.21, panes: 2 }, ['ms']);
    tr.close();
    expect(out.split('\n').slice(1)).toEqual([
      '      10.0 in bytes=3 tokens=1 pending=0',
      '      12.3 frame build=1.5 wait=0 drain=0.4 bytes=300',
      '      50.0 frame build=4 wait=8 drain=2 bytes=90 input=40',
      '      60.0 list ms=3.2 panes=2',
      '      60.0 summary kinds=5',
      '      60.0 summary of=frame.build n=2 median_ms=1.5 worst_ms=4',
      '      60.0 summary of=frame.wait n=2 median_ms=0 worst_ms=8',
      '      60.0 summary of=frame.drain n=2 median_ms=0.4 worst_ms=2',
      '      60.0 summary of=frame.input n=1 median_ms=40 worst_ms=40',
      '      60.0 summary of=list.ms n=1 median_ms=3.2 worst_ms=3.2',
      '',
    ]);
    tr.ev('late', { ms: 1 }); // after the end: nothing more
    expect(out.endsWith('worst_ms=3.2\n')).toBe(true);
    // a file that cannot be written turns it off, quietly
    expect(openTrace(null, () => { throw new Error('read-only'); }).on).toBe(false);
    expect(openTrace('/nonexistent-folder/of/nobody/trace.log').on).toBe(false);
    // in a real file: appended, for this user only
    const dir = mkdtempSync(join(tmpdir(), 'hj-tui-trace-'));
    try {
      const file = join(dir, 'trace.log');
      writeFileSync(file, 'kept\n');
      const real = openTrace(file);
      real.ev('list', { ms: 2 }, ['ms']);
      real.close();
      const text = readFileSync(file, 'utf8');
      expect(text.startsWith('kept\n')).toBe(true);
      expect(text).toMatch(/ list ms=2\n.* summary kinds=1\n.* summary of=list\.ms n=1 median_ms=2 worst_ms=2\n$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('what is said while the server starts is on screen only until it answers: one row, no line end, and it can be taken away again', () => {
    expect(ERASE_LINE).toBe('\r\x1b[2K'); // back to the start of the row, and the row cleared
    expect(transientLine('ShiftBoss is not running: starting it…', 80)).toBe('\r\x1b[2KShiftBoss is not running: starting it…');
    expect(transientLine('ShiftBoss is not running: starting it…', 80)).not.toContain('\n'); // nothing goes into the scroll-back
    // never wider than the row, so that it does not wrap onto a second one that would stay
    expect(transientLine('ShiftBoss is not running: starting it…', 20)).toBe('\r\x1b[2KShiftBoss is not r…');
    for (const cols of [1, 2, 10, 40, 200]) expect(textWidth(transientLine('ShiftBoss is not running: starting it…', cols).slice(ERASE_LINE.length))).toBeLessThanOrEqual(Math.max(1, cols - 1));
    expect(transientLine('a\nb\x1b[2Jc\rd', 80)).toBe('\r\x1b[2Ka b [2Jc d'); // nothing in it moves the cursor
    // written and erased, the terminal shows nothing of it
    const t = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
    return new Promise<void>((done) => t.write('$ shiftboss\r\n' + transientLine('ShiftBoss is not running: starting it…', 40) + ERASE_LINE, () => {
      expect([0, 1, 2].map((y) => t.buffer.active.getLine(y)!.translateToString(true))).toEqual(['$ shiftboss', '', '']);
      expect(t.buffer.active.cursorY).toBe(1);
      done();
    }));
  });

  test('the view starts the server of this checkout when it is not running', () => {
    const cmd = serverCommand();
    expect(cmd[0]).toBe(process.execPath);
    expect(cmd[1]?.replace(/\\/g, '/')).toMatch(/server\/index\.ts$/);
  });

  test('a new terminal is one request that says what it means: a tab in a workspace, a split in a tab, a new workspace', () => {
    expect(SHELL_PATH).toBe('/api/terminal/shell');
    // a new tab: the current workspace, the folder the person is in; a name only when one was typed
    expect(shellRequest({ kind: 'tab', workspace: 'w1', cwd: '/path/to/acme' })).toEqual({ path: '/api/terminal/shell', body: { cwd: '/path/to/acme', workspace: 'w1' } });
    expect(shellRequest({ kind: 'tab', workspace: 'w1', cwd: '/path/to/acme', name: ' build ' }).body).toEqual({ name: 'build', cwd: '/path/to/acme', workspace: 'w1' });
    expect(shellRequest({ kind: 'tab', workspace: null, cwd: null, name: '' }).body).toEqual({}); // a host that knows no workspaces: the server finds one by the folder
    // a split joins the tab; a new workspace says so; the first shell of an empty terminal is a new workspace in the folder shiftboss was run from
    expect(shellRequest({ kind: 'split', tab: 't2', cwd: '/path/to/acme' }).body).toEqual({ cwd: '/path/to/acme', tab: 't2' });
    expect(shellRequest({ kind: 'workspace', cwd: '/work/whizo-ai' }).body).toEqual({ cwd: '/work/whizo-ai', newWorkspace: true });
    expect(shellRequest({ kind: 'workspace', cwd: '  ' }).body).toEqual({ newWorkspace: true });
    // the size the new pane will be shown at, so it starts at that size: the whole area, or half of the box it splits
    expect(shellRequest({ kind: 'workspace', cwd: '/w', size: { cols: 86, rows: 21 } }).body).toEqual({ cwd: '/w', newWorkspace: true, cols: 86, rows: 21 });
    expect(shellRequest({ kind: 'workspace', size: { cols: 10, rows: 21 } }).body).toEqual({ newWorkspace: true }); // smaller than a pane can be: left to the host
    const main = { x: 26, y: 1, w: 86, h: 21 };
    expect(newPaneSize(main)).toEqual({ cols: 86, rows: 21 });
    expect(newPaneSize(main, { box: main, boxed: false, dir: 'row' })).toEqual({ cols: 41, rows: 19 });
    expect(newPaneSize(main, { box: { x: 26, y: 1, w: 43, h: 21 }, boxed: true, dir: 'col' })).toEqual({ cols: 41, rows: 8 });
    for (const ask of [{ kind: 'tab', workspace: 'w1', cwd: '/a', name: 'n' }, { kind: 'split', tab: 't', cwd: '/a' }, { kind: 'workspace', cwd: '/a' }] as const) {
      const keys = Object.keys(shellRequest(ask).body);
      expect(keys.every((k) => ['name', 'cwd', 'tab', 'workspace', 'newWorkspace'].includes(k))).toBe(true); // and nothing else
      expect(keys.filter((k) => ['tab', 'workspace', 'newWorkspace'].includes(k)).length).toBe(1); // one of the three, always
    }
    expect(shellRefusal(404, {})).toBe('This needs a newer ShiftBoss server.');
    expect(shellRefusal(404, { error: 'not found' })).toBe('This needs a newer ShiftBoss server.');
    expect(shellRefusal(400, { error: 'No such folder.' })).toBe('No such folder.');
    expect(shellRefusal(500, { error: 'herdr did not answer' })).toBe('the other terminal did not answer');
    expect(shellRefusal(500, {})).toBe('ShiftBoss said no (HTTP 500).');
    expect(shellRefusal(403, null)).toBe('ShiftBoss said no (HTTP 403).');
    expect(shellRefusal(400, { error: 7 })).toBe('ShiftBoss said no (HTTP 400).');
    expect(shellRefusal(400, { error: 'x'.repeat(500) }).length).toBe(200);
    // an older host does not know the newer operations: the view falls back, or says what is needed
    expect([unknownOp(new Error('unknown op tab_close')), unknownOp(new Error('api: it is working')), unknownOp(null)]).toEqual([true, false, false]);
    // what was to be closed went meanwhile: the host says so with a code, and there is nothing to tell the owner
    expect(['no_pane', 'no_tab', 'no_workspace', 'working', 'blocked', undefined].map((code) => gone(Object.assign(new Error('x'), { code })))).toEqual([true, true, true, false, false, false]);
    expect([gone(null), gone('no_tab')]).toEqual([false, false]);
  });

  test('history above the screen: what the host kept, without the lines that are on screen', () => {
    expect(historyOnly('a\nb\nc\nd', 'c\nd')).toBe('a\nb');
    expect(historyOnly('c\nd', 'c\nd')).toBe('');
    expect(historyOnly('a\nb', '')).toBe('a\nb');
    expect(historyOnly('', '')).toBe('');
  });

  test('panes kept attached while hidden: the live ones still there, the most recently shown first, a dozen at most', () => {
    const v = (id: string, shownAt: number, live = true) => ({ id, live, shownAt });
    expect([...keptViews([v('a', 1), v('b', 3), v('c', 2, false), v('d', 4)], new Set(['a', 'b', 'c']), 12)].sort()).toEqual(['a', 'b']); // d is gone, c is not live
    expect([...keptViews([v('a', 1), v('b', 3), v('e', 2)], new Set(['a', 'b', 'e']), 2)]).toEqual(['b', 'e']);
    const many = Array.from({ length: 20 }, (_, i) => v(`p${i}`, i));
    const kept = keptViews(many, new Set(many.map((x) => x.id)), KEPT_VIEWS);
    expect(KEPT_VIEWS).toBe(12);
    expect(kept.size).toBe(12);
    expect(kept.has('p19') && kept.has('p8') && !kept.has('p7')).toBe(true);
  });
});

// ---------- the real thing ----------

const isWin = process.platform === 'win32';
const ROOT = join(import.meta.dir, '..');
const base = isWin ? '' : mkdtempSync(join(tmpdir(), 'hj-tui-'));
const dir = join(base, 'terminal');
const work = join(base, 'work');
let hostProc: ReturnType<typeof Bun.spawn> | null = null;
let api: ReturnType<typeof Bun.serve> | null = null;

afterAll(async () => {
  if (isWin) return;
  try { const c = await openHost(dir); await c?.call('stop', { force: true }); c?.close(); } catch { /* already gone */ }
  await Bun.sleep(150);
  try { hostProc?.kill('SIGKILL'); } catch { /* gone */ }
  api?.stop(true);
  rmSync(base, { recursive: true, force: true });
});

/** The default wait: long, so a busy computer (the whole suite, or CI) is slow, not wrong. A wait that is met returns at once. */
const WAIT_MS = 30_000;
async function until<T>(what: string, f: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = WAIT_MS): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await f(); if (v) return v as T; } catch (e) { last = e; }
    await Bun.sleep(40);
  }
  throw new Error(`timed out waiting for ${what}${last ? ': ' + (last as Error).message : ''}`);
}

/** The size of the screens in the layout this view is built after. */
const COLS = 112, ROWS = 22;
/** The sidebar's columns (25 and the rule): the main area starts after them. */
const SIDE = 26;
const BLUE = 0x5b9dff, NAVY = HEX.activeRowBg, BG = 0x0b0f18;
/** The open sidebar's rows on a screen of 22: "new … menu", the line under it, `agents`, and the first entry's row. */
const ROW_FOOT = 10, ROW_RULE = 11, ROW_AGENTS = 12, ROW_LIST = 14;
const BLANK = ' '.repeat(25) + '│';

/** A command of this CLI in a pseudo-terminal, with an emulator as the person's terminal: what it shows is what they would see. */
function startTui(port: number, args: string[] = ['tui'], o: { kitty?: boolean; env?: Record<string, string>; cols?: number; cwd?: string } = {}) {
  const cols = o.cols ?? COLS, rows = ROWS;
  const term = new Terminal({ cols, rows, allowProposedApi: true });
  let raw = '';
  const proc = Bun.spawn([process.execPath, join(ROOT, 'cli', 'shiftboss.ts'), ...args], {
    cwd: o.cwd ?? (existsSync(work) ? work : undefined), // the folder `shiftboss` is run from: the first workspace is named after it
    env: { ...process.env, SHIFTBOSS_DATA_DIR: base, SHIFTBOSS_PORT: String(port), SHIFTBOSS_TERMINAL: 'builtin', SHIFTBOSS_TUI_PREFIX: '', SHIFTBOSS_TUI_SOUND: '0', EDITOR: join(base, 'editor.sh'), SHIFTBOSS_TUI_OPEN: join(base, 'open.sh'), TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(o.env ?? {}) },
    terminal: {
      cols, rows,
      data: (t, d) => {
        const s = Buffer.from(d).toString('latin1');
        // A terminal that speaks the kitty keyboard protocol answers "which flags?" (the emulator here does not).
        if (o.kitty && s.includes('\x1b[?u')) t.write('\x1b[?0u');
        raw += s; term.write(d);
      },
    },
  });
  term.onData((d) => { try { proc.terminal!.write(d); } catch { /* closed */ } }); // the terminal answers the TUI's questions
  /** The screen's rows as text. Blanks at the end of a row are dropped: the view paints its background to the edge. */
  // T-102: the tab row's state dots (in each tab's padding) read as blanks here, so these checks follow the tabs
  // themselves; the dots have their own tests (drawTabRow, tabStates).
  const plainTabs = (l: string) => { const i = l.lastIndexOf('│') + 1; return (l.slice(0, i) + l.slice(i).replace(/[●○◐×✓]/g, ' ')).replace(/ +$/, ''); };
  const lines = () => { const b = term.buffer.active; return Array.from({ length: rows }, (_, y) => { const l = (b.getLine(b.baseY + y)?.translateToString(true) ?? '').replace(/ +$/, ''); return y === 0 ? plainTabs(l) : l; }); };
  const type = (s: string) => proc.terminal!.write(s);
  /** Where a text is on the screen (0-based), searched from `from` columns in. */
  const find = (text: string, from = 0): { x: number; y: number } | null => {
    const l = lines();
    for (let y = 0; y < l.length; y++) { const x = l[y].indexOf(text, from); if (x >= 0) return { x, y }; }
    return null;
  };
  const mouse = (button: number, x: number, y: number) => type(`\x1b[<${button};${x + 1};${y + 1}M\x1b[<${button};${x + 1};${y + 1}m`);
  const shows = (text: string | RegExp, ms?: number) => until(`the screen to show ${text}`, () => (typeof text === 'string' ? lines().join('\n').includes(text) : text.test(lines().join('\n'))), ms);
  const cell = (x: number, y: number) => term.buffer.active.getLine(term.buffer.active.baseY + y)!.getCell(x)!;
  return {
    proc, term, lines, type, find, shows, cell,
    raw: () => raw,
    screen: () => lines().join('\n'),
    /** The sidebar's columns of every row, and the rest. */
    side: () => lines().map((l) => l.slice(0, SIDE)),
    main: () => lines().map((l) => l.slice(SIDE)),
    /** A cell's colours, as 0xrrggbb (-1 when it is not a true colour). */
    fg: (x: number, y: number) => (cell(x, y).isFgRGB() ? cell(x, y).getFgColor() : -1),
    bg: (x: number, y: number) => (cell(x, y).isBgRGB() ? cell(x, y).getBgColor() : -1),
    click: (x: number, y: number) => mouse(0, x, y),
    /** Press the left button at one cell, move through the others, let go on the last. */
    drag: (...at: [number, number][]) => type(at.map(([x, y], i) => `\x1b[<${i ? 32 : 0};${x + 1};${y + 1}M`).join('') + `\x1b[<0;${at[at.length - 1][0] + 1};${at[at.length - 1][1] + 1}m`),
    /** What was put on the clipboard (OSC 52), oldest first. */
    copied: () => [...raw.matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8')),
    rightClick: (x: number, y: number) => mouse(2, x, y),
    /** Click a text on screen (a menu item, a row). */
    clickOn: async (text: string, from = 0) => { const p = await until(`"${text}" on screen`, () => find(text, from)); mouse(0, p.x + 1, p.y); },
    rightClickOn: async (text: string, from = 0) => { const p = await until(`"${text}" on screen`, () => find(text, from)); mouse(2, p.x + 1, p.y); },
    cursorShown: () => raw.lastIndexOf('\x1b[?25h') > raw.lastIndexOf('\x1b[?25l'),
  };
}

/** The tab row as it reads: a block per tab (its number or its name in the middle, two columns each side, eight at least), one column apart, then " + ". */
const tabRow = (...tabs: (string | number)[]) => [...tabs.map((t) => { const n = String(t), w = tabWidth(textWidth(n)), lead = Math.floor((w - textWidth(n)) / 2); return ' '.repeat(lead) + n + ' '.repeat(w - textWidth(n) - lead); }), ' +'].join(' ');

describe.skipIf(isWin)('shiftboss tui, end to end', () => {
  let c: NonNullable<Awaited<ReturnType<typeof openHost>>>;
  /** Sessions by name, and the plain terminals the stand-in server opened, in order. */
  const pane: Record<string, string> = {};
  const shells: string[] = [];
  const posts: { path: string; body: any; headers: Record<string, string | null> }[] = [];
  /** The stand-in server's sessions in the other terminal: null means it can come now, a text is what it waits for. */
  const others = new Map<string, string | null>();
  /** The stand-in server has no call for a new terminal (an older ShiftBoss): it answers 404. */
  let oldServer = false;
  /** How long the stand-in server takes to bring a session over. */
  let moveMs = 700;
  /** What the stand-in server does when asked to bring back the tabs of last time: how many panes come back. */
  let restore: () => number | Promise<number> = () => 0;
  const shellEnv = { PS1: '$ ', ENV: '', HISTFILE: '/dev/null' };
  const owner = { x: '1', actor: 'owner', by: null };
  let tui: ReturnType<typeof startTui>;
  const read = async (id: string) => String((await c.call('read', { pane: id, lines: 50 })).text);
  /** A command typed at a pane's shell has run: the shell is back at its prompt after it (instead of a fixed sleep, so a
   *  busy computer does not click before the program's terminal modes are in force). A moment more for the view. */
  const ran = async (id: string, cmd: string) => {
    // First its echo, then a bare prompt after it. (A command that switches screens is waited on by what it shows.)
    await until(`${cmd} typed`, async () => (await read(id)).includes(cmd));
    await until(`${cmd} ran`, async () => { const t = (await read(id)).trimEnd(); const last = t.slice(t.lastIndexOf('\n') + 1); return last.trim() === '$' && !last.includes(cmd); });
    await Bun.sleep(150);
  };
  const hostPanes = async (): Promise<any[]> => (await c.call('list')).panes;
  const hostTabs = async (): Promise<any[]> => (await c.call('list')).tabs;
  const hostSpaces = async (): Promise<any[]> => (await c.call('list')).workspaces;
  const attached = async () => Object.fromEntries((await hostPanes()).map((p) => [p.name || p.pane_id, p.attached]));
  const tabOf = async (id: string) => (await hostPanes()).find((p) => p.pane_id === id)?.tab_id as string | undefined;
  const sizeOf = async (id: string) => { const p = (await hostPanes()).find((x) => x.pane_id === id); return p ? `${p.cols}x${p.rows}` : null; };
  const sizes = (want: Record<string, string>) => until(`the sizes ${JSON.stringify(want)}`, async () => { for (const [id, sz] of Object.entries(want)) if ((await sizeOf(id)) !== sz) return false; return true; });
  const prefs = () => JSON.parse(readFileSync(join(base, PREFS_FILE), 'utf8'));
  /** A session's entry under agents has the focus: its name on navy. */
  const focused = (name: string) => until(`${name} focused`, () => { const y = tui.side().findIndex((l) => l.slice(0, 25).trimEnd() === `   ${name}` || l.startsWith(`   ${name}  `)); return y >= 0 && tui.bg(3, y) === NAVY; });
  /** The row of a session's name under agents (-1 when it has no entry). */
  const nameRow = (name: string) => tui.side().findIndex((l) => l.slice(0, 25).trimEnd() === `   ${name}` || l.startsWith(`   ${name}  `));
  /** A session's state as its entry says it: the mark on the line above its name and that mark's colour, nothing else. */
  const stateOf = (name: string) => {
    const y = nameRow(name);
    if (y < 1) return null;
    const ch = tui.cell(1, y - 1).getChars(), fg = tui.fg(1, y - 1);
    return ch === '○' && fg === HEX.green ? 'idle' : ch !== '●' ? 'quiet' : fg === HEX.yellow ? 'working' : fg === HEX.red ? 'needs you' : fg === HEX.teal ? 'done' : fg === HEX.peach ? 'lost' : 'quiet';
  };
  /** Click a session's entry under agents. */
  const clickAgent = async (name: string) => { const y = await until(`${name} under agents`, () => { const i = tui.side().findIndex((l) => l.slice(0, 25).trimEnd() === `   ${name}` || l.startsWith(`   ${name}  `)); return i >= 0 ? i : null; }); tui.click(5, y); };
  /** Where the box of a pane starts on the screen: the top left corners in the main area, left to right, top to bottom. */
  const corners = () => tui.lines().slice(0, ROWS - 3).flatMap((l, y) => [...l.matchAll(/┌/g)].map((m) => [m.index!, y] as [number, number])); // (a note's small box sits in the last three rows)
  const boxes = (...want: [number, number][]) => until(`boxes at ${JSON.stringify(want)}`, () => JSON.stringify(corners()) === JSON.stringify(want));
  /** Is the border of the box at this corner blue (its pane has the focus)? */
  const blueBox = (x: number, y: number) => until(`the box at ${x},${y} focused`, () => tui.cell(x, y).getChars() === '┌' && tui.fg(x, y) === BLUE);
  /** A new session in the host, as the server would start one: it stands in for Claude Code. */
  const spawnPane = async (name: string, tab?: string | null) => { const p = await c.call('spawn', { argv: ['sh'], cwd: work, name, label: name, agent: 'claude', env: shellEnv, ...(tab ? { tab } : {}) }); pane[name] = p.pane_id; return p; };
  /** The server keeps bringing sessions over once it was asked to follow: one that got free arrives. */
  const comesOver = async (name: string) => { others.delete(name); await spawnPane(name); };
  const shellAsks = () => posts.filter((p) => p.path === '/api/terminal/shell');
  const moveAsks = () => posts.filter((p) => p.path === '/api/terminal/move');
  /** What the view asked the local API to do for the terminal itself, in order (bringing sessions over from the other terminal is apart). */
  const asked = () => posts.map((p) => p.path).filter((x) => x !== '/api/terminal/move');

  test('a host in a temporary folder with nothing in it, and a stand-in for the local API', async () => {
    mkdirSync(work, { recursive: true });
    hostProc = Bun.spawn([process.execPath, join(ROOT, 'server', 'terminal', 'builtin', 'host.ts'), dir], { stdout: 'ignore', stderr: 'ignore' });
    c = await until('the host', () => openHost(dir));
    expect(await hostPanes()).toEqual([]);
    api = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url);
        const note = async () => { const body = await req.json(); posts.push({ path: u.pathname, body, headers: { x: req.headers.get('x-shiftboss'), actor: req.headers.get('x-shiftboss-actor'), by: req.headers.get('x-shiftboss-by') } }); return body as any; };
        if (u.pathname === '/api/update') return Response.json({ supported: false });
        if (u.pathname === '/api/version') return Response.json({ version: PKG_VERSION, supervised: false }); // the same version as the view: nothing to start again
        if (u.pathname === '/api/snapshot') return Response.json({
          sessions: [...(pane.api ? [{ name: 'api', paneId: pane.api, status: 'idle', contextPct: 42 }] : []), ...[...others].map(([name, wait], i) => ({ name, paneId: `w5:p${i + 1}`, status: wait ? 'blocked' : 'idle', contextPct: 9 }))],
          tasks: [{ id: 'T-7', session: 'api', stage: 2 }], needs: [{ id: 1, session: 'web', answer: null, auto: true }], // web's prompt, as ShiftBoss filed it from its screen
        });
        // A new terminal, as the server opens one (BuiltinDriver.spawnShell): a plain shell in the tab named, in a new
        // tab of the workspace named, or in a new workspace; the name is the pane's label and a new tab's, and without
        // one the tab has none.
        if (u.pathname === '/api/terminal/shell' && req.method === 'POST' && !oldServer) {
          const b = await note();
          if (b.name === 'taken') return Response.json({ error: 'Another tab is called taken.' }, { status: 409 });
          const where = b.tab ? { tab: b.tab } : b.workspace ? { workspace: b.workspace } : b.newWorkspace ? { new_workspace: true } : {};
          const label = b.name ?? '';
          try {
            const size = b.cols && b.rows ? { cols: b.cols, rows: b.rows } : {}; // the size the view will show it at, as the server passes it on
            const p = await c.call('spawn', { argv: ['sh'], cwd: b.cwd && existsSync(b.cwd) ? b.cwd : work, label, tab_label: label, agent: 'shell', env: shellEnv, ...where, ...size });
            shells.push(p.pane_id);
            return Response.json({ pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id });
          } catch (e) { return Response.json({ error: (e as Error).message }, { status: 502 }); }
        }
        // Bringing back the tabs of last time: there are none here unless a test says so.
        if (u.pathname === '/api/terminal/restore' && req.method === 'POST') { const b = await note(); void b; return Response.json({ panes: await restore() }); }
        // Sessions coming over from the other terminal: the plan, and the move (one that is free moves, the rest wait).
        if (u.pathname === '/api/terminal/move' && req.method === 'GET') return Response.json({ plan: [...others].map(([name, wait]) => ({ name, status: wait ? 'blocked' : 'idle', wait })) });
        if (u.pathname === '/api/terminal/move' && req.method === 'POST') {
          const b = await req.json() as any;
          const plan = [...others].map(([name, wait]) => ({ name, status: wait ? 'blocked' : 'idle', wait }));
          if (b.dryRun) return Response.json({ dryRun: true, plan: b.sessions ? plan.filter((r) => b.sessions.includes(r.name)) : plan, unknown: [] });
          posts.push({ path: u.pathname, body: b, headers: { x: req.headers.get('x-shiftboss'), actor: req.headers.get('x-shiftboss-actor'), by: req.headers.get('x-shiftboss-by') } });
          const names: string[] = b.all ? [...others.keys()] : b.sessions; // the sessions there when it was asked
          await Bun.sleep(moveMs); // a move takes a moment
          const results = [];
          for (const name of names) {
            const wait = others.get(name);
            if (wait === undefined) results.push({ name, result: 'failed', why: 'not running' });
            else if (wait) results.push({ name, result: 'waiting', why: wait });
            else { others.delete(name); await spawnPane(name); results.push({ name, result: 'moved' }); }
          }
          return Response.json({ results });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(api.port).not.toBe(4400);
  }, 90_000);

  test('it never opens empty: with no pane at all it opens a shell by itself, in a workspace named after the folder', async () => {
    tui = startTui(api!.port!);
    await until('the request for a first shell', () => shellAsks().length === 1);
    // a new workspace, in the folder shiftboss was run from; asked as the owner, and nobody was asked
    expect(shellAsks()[0]).toEqual({ path: '/api/terminal/shell', body: { cwd: work, newWorkspace: true, cols: 86, rows: 21 }, headers: owner });
    // before that it asked, once, for the tabs of last time: there were none
    expect(posts.map((p) => p.path)).toEqual(['/api/terminal/restore', '/api/terminal/shell']);
    expect(posts[0].headers).toEqual(owner);
    await until('the shell on screen', () => tui.lines()[1] === ' '.repeat(25) + '│$');
    expect(tui.term.buffer.active.type).toBe('alternate');
    // the screen right after start: the sidebar with its two areas, the tab row with one tab and +, the shell filling the rest
    const l = tui.lines();
    expect(l.slice(0, 3)).toEqual([
      ' spaces                  │   1      +',
      '                         │$',
      ' · work                  │',
    ]);
    // spaces has the upper half, with "new" and "menu" in its last row; agents the lower one
    expect(l.slice(ROW_FOOT, ROW_LIST)).toEqual([
      ' new                 menu│',
      '─────────────────────────│',
      ' agents           grouped│',
      BLANK,
    ]);
    expect([...l.slice(3, ROW_FOOT), ...l.slice(ROW_LIST, 21)].every((x) => x === BLANK)).toBe(true);
    expect(l[21]).toBe(' '.repeat(24) + '«│'); // no status line: the last row is the sidebar's fold control and the pane
    expect(tui.screen()).not.toMatch(/ShiftBoss terminal ·|right-click for actions|No sessions|┌/); // one pane has no box
    expect(tui.screen().toLowerCase()).not.toContain('herdr');
    // blue is the interface: the current tab; the current workspace on navy; under everything the view's own background
    expect([tui.cell(29, 0).getChars(), tui.fg(29, 0), tui.bg(29, 0)]).toEqual(['1', 0x06101f, BLUE]);
    expect([tui.bg(26, 0), tui.bg(33, 0), tui.bg(34, 0), tui.bg(100, 0)]).toEqual([BLUE, BLUE, HEX.panelBg, HEX.panelBg]); // eight columns, then the bar the tabs sit on
    expect([tui.cell(3, 2).getChars(), tui.fg(3, 2), tui.bg(3, 2), tui.cell(3, 2).isBold() !== 0]).toEqual(['w', HEX.ink, NAVY, true]);
    expect([tui.cell(25, 3).getChars(), tui.fg(25, 3), tui.bg(25, 3)]).toEqual(['│', HEX.surfaceDim, BG]);
    expect([tui.cell(1, 0).getChars(), tui.fg(1, 0), tui.cell(1, ROW_FOOT).getChars(), tui.fg(1, ROW_FOOT)]).toEqual(['s', HEX.overlay0, 'n', HEX.overlay0]); // headings and "new": dim
    expect([tui.bg(60, 12), tui.fg(60, 12), tui.bg(111, 21)]).toEqual([BG, 0xe6ebf5, BG]);
    // the terminal's modes are the TUI's: bracketed paste and its own mouse reporting
    expect(tui.term.modes).toMatchObject({ bracketedPasteMode: true, mouseTrackingMode: 'any', applicationCursorKeysMode: false });
    // the shell got the whole area: 112 - 26 columns, 22 - 1 rows; one connection for it
    await sizes({ [shells[0]]: '86x21' });
    expect((await hostPanes()).map((p) => [p.agent, p.attached])).toEqual([['shell', 1]]);
    expect(moveAsks().length).toBe(0); // nobody is in the other terminal: nothing to bring over
  }, 90_000);

  test('what is typed reaches the pane; the cursor is in it', async () => {
    tui.type('echo $((6*7))-typed\r');
    await until('the shell to answer', async () => (await read(shells[0])).includes('42-typed'));
    await tui.shows('42-typed');
    await until('the cursor after the prompt', () => tui.cursorShown() && tui.term.buffer.active.cursorX === SIDE + 2 && tui.term.buffer.active.cursorY === 3);
  }, 60_000);

  test('sessions show under agents, in two lines, wherever they are; a click on one goes to it; two panes in a tab each get a box', async () => {
    const a = await spawnPane('api');
    await until('its shell has drawn its prompt', async () => (await read(pane.api)).includes('$')); // or the line typed next comes before the prompt
    // Output from before the view shows the pane: it must come back as scroll-back.
    await c.call('prompt', { pane: pane.api, text: 'i=1; while [ $i -le 60 ]; do echo early-$i; i=$((i+1)); done' });
    await until('the early output', async () => (await read(pane.api)).includes('early-60'));
    await spawnPane('web', a.tab_id);
    await spawnPane('ops');
    await until('three entries', () => tui.side().filter((x) => /^ [●○] work · /.test(x)).length === 3);
    expect(tui.lines()[0]).toBe(' spaces                  │' + tabRow(1, 'api', 'ops'));
    // web's prompt is open in ShiftBoss (filed from its screen): it needs the owner, and so does its workspace; a plain terminal is no agent
    expect(tui.side()[2]).toBe(' ● work                  │');
    expect(tui.side().slice(ROW_FOOT, 21)).toEqual([
      ' new                 menu│',
      '─────────────────────────│',
      ' agents           grouped│',
      BLANK,
      ' ○ work · api            │',
      '   api                   │',
      ' ● work · api            │',
      '   web                   │',
      ' ○ work · ops            │',
      '   ops                   │',
      BLANK,
    ]);
    expect([tui.fg(1, 2), tui.fg(1, ROW_LIST + 2), tui.fg(1, ROW_LIST), tui.fg(1, ROW_LIST + 4)]).toEqual([HEX.red, HEX.red, HEX.green, HEX.green]); // a state's colour is on its mark, the workspace's too
    expect([tui.fg(3, ROW_LIST), tui.fg(10, ROW_LIST), tui.fg(3, ROW_LIST + 1)]).toEqual([HEX.subtext0, HEX.overlay0, HEX.overlay0]); // the workspace subdued, the tab and the name dim
    expect((await attached())).toMatchObject({ api: 0, web: 0, ops: 0 }); // hidden panes are not attached
    await clickAgent('api');
    await focused('api');
    await boxes([26, 1], [69, 1]);
    await tui.shows('│early-60');
    expect(tui.main().slice(0, 3)).toEqual([tabRow(1, 'api', 'ops'), '┌─ api ' + '─'.repeat(35) + '┐┌─ web ' + '─'.repeat(35) + '┐', '│early-43' + ' '.repeat(33) + '││$' + ' '.repeat(40) + '│']);
    expect(tui.lines()[21]).toBe(' '.repeat(24) + '«│└' + '─'.repeat(41) + '┘└' + '─'.repeat(41) + '┘');
    expect([tui.bg(SIDE + 11, 0), tui.fg(SIDE + 3, 0), tui.bg(SIDE + 3, 0)]).toEqual([BLUE, HEX.overlay0, HEX.surface0]); // the tab "api" is the current one now
    await blueBox(26, 1);
    expect(tui.fg(69, 1)).toBe(0x2a3550); // the other box: the quiet rule
    expect([tui.cell(29, 1).getChars(), tui.fg(29, 1)]).toEqual(['a', 0x8fbcff]);
    // each program got the inside of its box: 43 - 2 columns, 21 - 2 rows; one connection per visible pane
    await sizes({ [pane.api]: '41x19', [pane.web]: '41x19' });
    expect(await until('both attached, the others let go', async () => { const x = await attached(); return x.api === 1 && x.web === 1 && x[shells[0]] === 0 ? x : null; })).toMatchObject({ api: 1, web: 1, ops: 0 });
    // The host said the pane's real modes first: this session's program hid no cursor, so the cursor shows (nothing is guessed).
    await until('the cursor in the session\'s pane', () => tui.cursorShown() && tui.term.buffer.active.cursorX === SIDE + 3);
    tui.type('echo api-$((1+1))\r');
    await until('api to answer', async () => (await read(pane.api)).includes('api-2'));
    expect(await read(pane.web)).not.toContain('api-');
    expect(await read(shells[0])).not.toContain('api-');
  }, 90_000);

  test('the prefix is Ctrl+b: the mode bar says so, it moves between panes, and twice sends Ctrl+b itself', async () => {
    tui.type('\x02');
    await tui.shows(' PREFIX  esc cancel  Ctrl+b send prefix  w workspace nav  ? keybinds'); // the mode bar, on the pane area's last row
    expect(tui.find(' PREFIX ')).toEqual({ x: SIDE, y: ROWS - 1 });
    expect([tui.bg(SIDE + 2, ROWS - 1), tui.bg(SIDE + 12, ROWS - 1), tui.fg(SIDE + 10, ROWS - 1)]).toEqual([BLUE, HEX.panelBg, BLUE]);
    tui.type('\x1b[C');
    await focused('web');
    await blueBox(69, 1);
    expect(tui.screen()).not.toContain('PREFIX');
    tui.type('echo web-$((1+1))\r');
    await until('web to answer', async () => (await read(pane.web)).includes('web-2'));
    expect(await read(pane.api)).not.toContain('web-');
    tui.type('\x02\x1b[C'); // nothing to the right of the last: the focus stays
    await Bun.sleep(300);
    await focused('web');
    tui.type('\x1b[98;5uh'); // the prefix in the kitty encoding
    await focused('api');
    tui.type('\x02\t'); // Tab goes round the tab's panes, Shift+Tab the other way
    await focused('web');
    tui.type('\x02\x1b[Z');
    await focused('api');
    tui.type('\x02\x02'); // twice: the pane gets one Ctrl+b (the shell shows it as ^B)
    await until('Ctrl+b in the pane', async () => (await read(pane.api)).includes('^B'));
    expect(await read(pane.web)).not.toContain('^B');
    tui.type('\x15');
    tui.type('\x02n'); // next and previous tab of the workspace, and by number
    await focused('ops');
    tui.type('\x02p');
    await focused('api');
    tui.type('\x021');
    await until('the first tab', () => tui.bg(SIDE + 3, 0) === BLUE && corners().length === 0);
    tui.type('\x022');
    await focused('api');
    // what is typed right after going to a tab is not lost while its pane is still being attached
    tui.type('\x023echo quick-$((5+5))\r');
    await until('typed into the tab just gone to', async () => (await read(pane.ops)).includes('quick-10'));
    expect(await read(pane.api)).not.toContain('quick-');
    tui.type('\x022');
    await focused('api');
  }, 90_000);

  test('going back to a tab seen before draws it at once, from memory and in colour; the host counts a hidden pane as nobody looking', async () => {
    tui.type('\x023');
    await focused('ops');
    await until('ops alone', () => corners().length === 0);
    // api and web stay attached while hidden, and the host is told: for it nobody looks at them (the server would
    // open a window for one it focuses), and their size is theirs
    await until('api and web hidden', async () => { const x = await attached(); return x.api === 0 && x.web === 0 && x.ops === 1; });
    expect(await sizeOf(pane.api)).toBe('41x19');
    // what api prints while hidden reaches its emulator
    await c.call('prompt', { pane: pane.api, text: "printf '\\033[31mred-while-hidden\\033[0m\\n'" });
    await until('printed', async () => (await read(pane.api)).includes('red-while-hidden\n'));
    await Bun.sleep(100);
    const from = tui.raw().length, t0 = performance.now();
    tui.type('\x022');
    const line = await until('api back, with what it printed meanwhile', () => tui.find('│red-while-hidden'), 5000);
    const ms = performance.now() - t0;
    const at = { x: line.x + 1, y: line.y };
    expect(tui.raw().slice(from)).not.toContain('connecting');
    expect([!!tui.cell(at.x, at.y).isFgPalette(), tui.cell(at.x, at.y).getFgColor()]).toEqual([true, 1]); // red, as printed: it never left the emulator
    expect(ms).toBeLessThan(1000);
    await until('api and web looked at again', async () => { const x = await attached(); return x.api === 1 && x.web === 1 && x.ops === 0; });
    await focused('api');
  }, 90_000);

  test('a workspace is named after the folder its first pane is in now: it follows cd, under spaces and on the agents\' lines', async () => {
    mkdirSync(join(work, 'notes-app'), { recursive: true });
    tui.type('\x021'); // the first tab: the workspace's first pane
    await until('the first tab', () => tui.bg(SIDE + 3, 0) === BLUE && corners().length === 0);
    tui.type('cd notes-app\r');
    await until('the workspace under its new name', () => tui.side()[2] === ' ● notes-app             │', 15_000);
    expect((await hostSpaces())[0]).toMatchObject({ label: 'notes-app', custom: false, number: 1 });
    await until('the agents\' lines say it too', () => tui.side().filter((l) => /^ [●○] notes-app · (api|ops)\s*│$/.test(l)).length === 3 && !tui.side().some((l) => l.includes('work ·')));
    // a new tab opens in the folder the person is in now, not the one the pane started in
    posts.length = 0;
    tui.type('\x02c\r');
    await until('the request', () => shellAsks().length === 1);
    expect(shellAsks()[0].body).toEqual({ cwd: join(work, 'notes-app'), workspace: (await hostSpaces())[0].workspace_id, cols: 86, rows: 21 });
    await until('the new tab, the fourth of this workspace', () => tui.main()[0] === tabRow(1, 'api', 'ops', 4) && tui.main()[1] === '$');
    tui.type('pwd\r');
    await until('its shell is in that folder', async () => (await read(shells[shells.length - 1])).includes(join(work, 'notes-app')));
    tui.type('\x02x'); // a plain terminal closes at once; its tab gives way to the one before it
    await until('closed', () => tui.main()[0] === tabRow(1, 'api', 'ops'));
    shells.pop();
    await until('the tab before it is current', () => tui.bg(tui.find(' ops ', SIDE)!.x + 1, 0) === BLUE);
    tui.type('\x021');
    await until('the first tab', () => tui.bg(SIDE + 3, 0) === BLUE && corners().length === 0);
    tui.type('cd ..\r');
    await until('the old name again', () => tui.side()[2] === ' ● work                  │' && tui.side().some((l) => l.startsWith(' ○ work · api')), 15_000);
    tui.type('clear\r');
    tui.type('\x022');
    await focused('api');
  }, 60_000);

  test('copy mode: a cursor of its own over the pane\'s history, motions, a search, a selection copied with y; the prefix comes back to it', async () => {
    const before = await read(pane.api);
    const bar = () => tui.lines()[ROWS - 1].slice(SIDE);
    tui.type('\x02[');
    await until('the copy bar', () => bar().startsWith(' COPY  h/j/k/l w/b/e { } move  / ? search  n/N repeat  v/space select'));
    expect([tui.bg(SIDE + 2, ROWS - 1), tui.fg(SIDE + 8, ROWS - 1)]).toEqual([BLUE, BLUE]);
    expect(tui.cursorShown()).toBe(false); // the copy cursor is a cell of its own, on the accent
    const copyCursor = () => { for (let y = 2; y < ROWS - 1; y++) for (let x = 27; x < 68; x++) if (tui.bg(x, y) === BLUE && tui.fg(x, y) === HEX.panelBg) return { x, y }; return null; };
    const start = await until('the copy cursor', copyCursor);
    // a search backward, typed on the mode bar: the cursor goes to the match, which is lit, and the bar counts it
    tui.type('?early-42');
    await until('the search line', () => bar().startsWith(' COPY  ?early-42') && bar().includes('enter search  esc cancel'));
    await until('the terminal cursor on the search line', () => tui.cursorShown() && tui.term.buffer.active.cursorY === ROWS - 1);
    tui.type('\r');
    await until('the match found', () => bar().includes('n/N repeat 1/1'));
    const hit = await until('early-42 on screen', () => tui.find('early-42', 27));
    expect(copyCursor()).toEqual(hit);
    expect(tui.bg(hit.x + 7, hit.y)).toBe(BLUE); // the current match, on the accent
    tui.type('n');
    await until('still the one', () => bar().includes('repeat 1/1'));
    // v starts a selection at the cursor; e goes to the end of a word (and "-" is a word of its own); y copies and leaves
    tui.type('v');
    await until('selecting', () => bar().includes('v/space selecting'));
    tui.type('eee');
    await until('the cursor at the end of the number', () => JSON.stringify(copyCursor()) === JSON.stringify({ x: hit.x + 7, y: hit.y }));
    tui.type('y');
    await until('copied', () => tui.copied().length === 1);
    expect(tui.copied()[0]).toBe('early-42');
    await until('copy mode left, back where it was', () => !bar().includes('COPY') && !tui.screen().includes('scrolled back'));
    // again: g goes to the oldest line; the prefix and Esc come back to copy mode; Esc with nothing to clear leaves
    tui.type('\x02[');
    await until('the copy bar', () => bar().startsWith(' COPY '));
    expect(copyCursor()).toEqual(start);
    tui.type('g');
    await until('at the top', () => copyCursor()?.y === 2 && tui.lines().some((l) => /│early-1\s*[│┃]/.test(l)));
    tui.type('\x02');
    await until('the prefix bar', () => bar().startsWith(' PREFIX '));
    tui.type('\x1b');
    await until('copy mode again, the cursor where it was', () => bar().startsWith(' COPY ') && copyCursor()?.y === 2);
    tui.type('/early\r');
    await until('a search', () => /repeat \d+\/\d+ /.test(bar())); // (the rest of the bar does not fit in 86 columns)
    tui.type('\x1b'); // the first Esc clears the search
    await until('cleared', () => bar().startsWith(' COPY ') && !/repeat \d/.test(bar()));
    tui.type('\x1b'); // the next leaves, and the pane is where it was
    await until('left', () => !bar().includes('COPY') && !tui.screen().includes('scrolled back'));
    expect(await read(pane.api)).toBe(before); // none of it was typed into the pane
    await until('the terminal cursor back in the pane', () => tui.cursorShown() && tui.term.buffer.active.cursorY < ROWS - 1);
  }, 90_000);

  test('Go to: every terminal under its workspace; search, a state filter, the keys and the mouse take you there', async () => {
    tui.type('\x02g');
    await tui.shows('┌─ Go to ─');
    await tui.shows(/│ \/ search agents and terminals +4 terminals│/);
    const row = (text: string) => tui.lines().find((l) => l.includes(text)) ?? '';
    expect(row('◆')).toMatch(/│ ├─ ◆ ○ api · 1 +claude +idle +│/); // the pane with the focus, picked
    expect(row('terminal · 1')).toMatch(/│ ├─ · terminal · 1 +terminal +shell +│/);
    expect(row('└─')).toMatch(/│ └─ ○ ops +claude +idle +│/);
    const picked = () => { for (let y = 0; y < ROWS; y++) { const l = tui.lines()[y]; const x = l.search(/│ [├└]─ /); if (x >= 0 && tui.bg(x + 2, y) === BLUE) return l; } return ''; };
    await until('api picked', () => picked().includes('api · 1'));
    tui.type('j'); // the next row
    await until('web picked', () => picked().includes('api · web · 2'));
    tui.type('/ops'); // a search, typed into its line
    await until('only ops left', () => tui.screen().includes('│ / ops') && !row('terminal · 1') && row('└─').includes('ops'));
    tui.type('\r');
    await focused('ops');
    await until('closed', () => !tui.screen().includes('Go to'));
    tui.type('\x02gb'); // the ones that need you: web's prompt is open in ShiftBoss
    await until('filtered', () => tui.screen().includes('│ / blocked') && row('└─').includes('api · web · 2') && !tui.lines().some((l) => /[├└]─ .*ops/.test(l)));
    tui.type('\r');
    await focused('web');
    tui.type('\x02g');
    await tui.shows('┌─ Go to ─');
    tui.type('\x1b'); // Esc closes
    await until('closed by Esc', () => !tui.screen().includes('Go to'));
    tui.type('\x02g');
    await tui.shows('┌─ Go to ─');
    await tui.clickOn('api · 1'); // a click on a row goes there
    await focused('api');
    await until('closed by the click', () => !tui.screen().includes('Go to'));
    expect(await read(pane.api)).not.toMatch(/\/ops|gb/); // none of it was typed into a pane
  }, 90_000);

  test('the mouse: a click focuses a pane, goes to a tab or a workspace; the wheel scrolls back; it can be turned off', async () => {
    tui.click(90, 10); // inside web's box
    await focused('web');
    tui.click(40, 10);
    await focused('api');
    expect(await read(pane.api)).not.toContain('[<0'); // a click is never typed into the pane
    await tui.clickOn(' ops ', SIDE); // its tab
    await focused('ops');
    await until('ops alone, without a box', () => corners().length === 0 && tui.bg(SIDE + 19, 0) === BLUE);
    expect(await until('ops attached, the others let go', async () => { const x = await attached(); return x.ops === 1 && x.api === 0 && x.web === 0 ? x : null; })).toMatchObject({ api: 0, web: 0, ops: 1 });
    await tui.clickOn(' api ', SIDE);
    await focused('api');
    tui.click(5, 2); // the workspace's row: it is the current one already, nothing moves
    await Bun.sleep(200);
    await focused('api');
    tui.type('\x1b[<64;41;11M\x1b[<64;41;11M');
    await tui.shows(/└─ scrolled back 6 of \d+ ─/);
    expect(tui.screen()).not.toContain('esc leaves'); // the wheel changes no mode: the keys still type into the pane
    // a key typed while scrolled back goes to the pane, and the pane jumps to the bottom
    tui.type('echo typed-$((3+4))-while-back\r');
    await until('typed into the pane', async () => (await read(pane.api)).includes('typed-7-while-back'));
    await until('back at the bottom by the key', () => !tui.screen().includes('scrolled back'));
    tui.type('\x1b[<64;41;11M\x1b[<64;41;11M');
    await tui.shows(/└─ scrolled back 6 of \d+ ─/);
    tui.type('\x1b[<65;41;11M\x1b[<65;41;11M');
    await until('back at the bottom', () => !tui.screen().includes('scrolled back'));
    // the terminal hands a report over in pieces, a byte at a time, and with a pause in the middle that is longer
    // than the wait for the Esc key (Windows consoles do): still one click each, and nothing of it is typed
    const slowly = async (seq: string, pauseAfter = -1) => { for (let i = 0; i < seq.length; i++) { tui.type(seq[i]); await Bun.sleep(i === pauseAfter ? 120 : 3); } };
    await slowly('\x1b[<0;91;11M\x1b[<0;91;11m'); // inside web's box
    await focused('web');
    await slowly('\x1b[<0;41;11M\x1b[<0;41;11m', 5); // inside api's, the press cut after "ESC [ < 0 ; 4"
    await focused('api');
    // cut right after its first byte: that byte has counted as the Esc key by the time the rest comes (nobody can
    // tell it from one), and the rest is then thrown away: no click, and above all no "[<0;91;11M" typed
    await slowly('\x1b[<0;91;11M', 0);
    await Bun.sleep(300);
    await focused('api');
    tui.type('\x03'); // (the shell in api got an Esc: Ctrl+C makes it forget it)
    tui.click(90, 10); // the next click is a click
    await focused('web');
    tui.click(40, 10);
    await focused('api');
    await Bun.sleep(300);
    for (const id of [pane.api, pane.web]) expect(await read(id)).not.toMatch(/\[<|;11[Mm]|0;91/);
    // the wheel over the tabs goes to the next tab, and back
    const ops = tui.find(' ops ', SIDE)!;
    tui.type(`\x1b[<65;${ops.x + 3};1M`);
    await focused('ops');
    tui.type(`\x1b[<64;${ops.x + 3};1M`);
    await focused('api');
    tui.type('\x02M');
    await tui.shows('Mouse off');
    expect(tui.term.modes.mouseTrackingMode).toBe('none'); // the terminal selects text itself again
    tui.type('\x02M');
    await tui.shows('│ Mouse on │');
    expect(tui.term.modes.mouseTrackingMode).toBe('any');
  }, 90_000);

  test('a drag inside a pane selects that pane\'s text only and copies it, and the highlight goes; a double-click takes a word; "copied to clipboard"', async () => {
    const at = tui.find('api-2', SIDE + 1)!; // the shell's answer in api's pane, at the pane's left edge
    expect(at.x).toBe(27);
    const lit = (x: number, y: number) => tui.bg(x, y) === BLUE;
    // held: the cells are lit while the button is down
    tui.type(`\x1b[<0;${at.x + 2};${at.y + 1}M\x1b[<32;${at.x + 5};${at.y + 1}M`);
    await until('the highlight while held', () => lit(at.x + 1, at.y) && lit(at.x + 4, at.y));
    expect([lit(at.x, at.y), lit(at.x + 5, at.y)]).toEqual([false, false]);
    expect([tui.cell(at.x + 1, at.y).getChars(), tui.fg(at.x + 1, at.y)]).toEqual(['p', 0x06101f]); // the text is still there, on blue
    tui.type(`\x1b[<0;${at.x + 5};${at.y + 1}m`); // let go: copied, and the highlight goes
    await until('the copy', () => tui.copied().length === 2);
    expect(tui.copied().slice(1)).toEqual(['pi-2']);
    await tui.shows('│● copied to clipboard│'); // a toast with a green border, at the bottom in the middle
    const toast = tui.find('│● copied to clipboard│')!;
    expect([tui.fg(toast.x, toast.y), tui.fg(toast.x + 1, toast.y), toast.y]).toEqual([HEX.green, HEX.green, ROWS - 2]);
    await until('the highlight gone', () => !lit(at.x + 1, at.y) && !lit(at.x + 4, at.y));
    await until('the toast gone after two seconds', () => !tui.screen().includes('copied to clipboard'), 4000);
    // dragged up and to the left, out over the sidebar: it stays inside the pane, from its first column
    tui.drag([at.x + 4, at.y], [at.x, at.y], [3, at.y - 1]);
    await until('the copy', () => tui.copied().length === 3);
    expect(tui.copied()[2]).toBe('$ echo api-$((1+1))\napi-2');
    // a plain click copies nothing
    tui.click(at.x + 20, at.y + 1);
    await Bun.sleep(200);
    expect(tui.copied().length).toBe(3);
    // a double-click takes the word under it
    await Bun.sleep(450);
    tui.click(at.x + 2, at.y);
    tui.click(at.x + 2, at.y);
    await until('the word', () => tui.copied().length === 4);
    expect(tui.copied()[3]).toBe('api-2');
    // in scroll-back: the wheel goes back, a drag there selects what is shown there
    tui.type('\x1b[<64;41;11M\x1b[<64;41;11M\x1b[<64;41;11M');
    await tui.shows(/└─ scrolled back 9 of \d+ /);
    const old = await until('an early line', () => tui.find('early-5', SIDE + 1));
    const whole = tui.lines()[old.y].slice(old.x).match(/^early-\d+/)![0];
    tui.drag([old.x, old.y], [old.x + whole.length - 1, old.y]);
    await until('the copy', () => tui.copied().length === 5);
    expect(tui.copied()[4]).toBe(whole);
    tui.type('\x15'); // a key goes to the pane and brings it back to the bottom
    await until('scroll-back left', () => !tui.screen().includes('scrolled back'));
    expect(await read(pane.api)).not.toContain('[<'); // none of the mouse was typed into the pane
    expect(await read(pane.web)).not.toMatch(/api-|sel-/);
  }, 90_000);

  test('a pane\'s scroll bar: on its right border when it has scroll-back; a click or a drag on it scrolls', async () => {
    const bar = () => tui.lines().slice(2, 21).map((l) => l[68]).join('');
    await until('the thumb at the bottom', () => /^│+┃+$/.test(bar()));
    expect(tui.fg(68, 20)).toBe(0x8fbcff); // the focused pane's: bright
    expect(tui.fg(111, 20)).not.toBe(0x8fbcff); // the other pane's border and bar stay quiet
    tui.click(68, 2); // the top of the bar: back to the oldest line
    await until('scrolled to the top', () => /^┃+│+$/.test(bar()) && tui.lines().some((l) => /│\$ i=1; while/.test(l)) && tui.lines().some((l) => /│early-1\s*┃/.test(l)));
    await tui.shows(/└─ scrolled back (\d+) of \1 /);
    tui.drag([68, 2], [68, 11]); // dragged to the middle
    await until('the thumb in the middle', () => /^│+┃+│+$/.test(bar()));
    tui.drag([68, 11], [68, 20]); // and to the bottom: the newest lines again
    await until('at the bottom', () => /^│+┃+$/.test(bar()) && !tui.screen().includes('scrolled back'));
    expect(tui.copied().length).toBe(5); // a drag on the bar selects no text
    expect(await read(pane.api)).not.toContain('[<');
  }, 60_000);

  test('a program that asks for the mouse gets clicks, drags and the wheel in its own coordinates; right-click stays the menu until told otherwise', async () => {
    // The shell is not reading the mouse: the reports stay on its input line, shown as ^[[<… and wrapped at the pane's edge.
    const typedMouse = async () => ((await read(pane.api)).replace(/\n/g, '').match(/\^\[\[<\d+;\d+;\d+[Mm]/g) ?? []).map((r) => r.slice(3));
    const got = async (n: number) => until(`${n} reports`, async () => { const r = await typedMouse(); return r.length >= n ? r : null; });
    tui.type("printf '\\033[?1000h\\033[?1002h\\033[?1006h'\r"); // what a full-screen program sends at its start
    await ran(pane.api, "printf '\\033[?1000h");
    // the pane's screen starts at column 27, row 2 of the terminal: cell (40, 10) is the pane's (14, 9), counted from 1
    tui.click(40, 10);
    expect(await got(2)).toEqual(['<0;14;9M', '<0;14;9m']);
    expect(tui.copied().length).toBe(5); // not a selection: nothing more was copied
    tui.drag([40, 10], [44, 11], [110, 21]); // a drag that leaves the pane ends on its edge: the pane is 41 x 19
    expect((await got(6)).slice(2)).toEqual(['<0;14;9M', '<32;18;10M', '<32;41;19M', '<0;41;19m']);
    tui.type('\x1b[<64;41;11M'); // the wheel is the program's now, not the scroll-back's
    expect((await got(7))[6]).toBe('<64;14;9M');
    expect(tui.screen()).not.toContain('scrolled back');
    tui.type('\x1b[<1;41;11M\x1b[<1;41;11m'); // the middle button too
    expect((await got(9)).slice(7)).toEqual(['<1;14;9M', '<1;14;9m']);
    // right-click is still the view's menu
    tui.rightClick(40, 10);
    await tui.shows('│ Send right-clicks to pane │');
    // … until the owner says this pane gets them; Ctrl+right-click is the menu then
    await tui.clickOn('│ Send right-clicks to pane');
    await tui.shows('Right-clicks go to the pane');
    tui.rightClick(40, 10);
    expect((await got(11)).slice(9)).toEqual(['<2;14;9M', '<2;14;9m']);
    tui.type('\x1b[<18;41;11M\x1b[<18;41;11m'); // with Ctrl held
    await tui.shows('│ Keep right-clicks here');
    await tui.clickOn('│ Keep right-clicks here');
    await tui.shows('Right-clicks open the menu again');
    tui.rightClick(40, 10);
    await tui.shows('│ Send right-clicks to pane │');
    tui.type('\x1b');
    await until('the menu closed', () => !tui.screen().includes('│ Close pane'));
    // a click on the sidebar, on a border or in another pane is not the program's; the click that brings the focus back
    // is (stage 6: it focuses the pane and reaches its program, as in the other app)
    tui.click(90, 10);
    await focused('web');
    tui.click(40, 10);
    await focused('api');
    expect((await got(13)).slice(11)).toEqual(['<0;14;9M', '<0;14;9m']);
    tui.click(SIDE, 10); // api's left border
    await Bun.sleep(300);
    expect((await typedMouse()).length).toBe(13);
    expect(await read(pane.web)).not.toContain('[<');
    // hidden and shown again, the request is still known: the pane stays attached meanwhile (hidden: for the host
    // nobody looks at it then)
    await tui.clickOn(' ops ', SIDE);
    await focused('ops');
    await until('api hidden', async () => (await attached()).api === 0);
    await tui.clickOn(' api ', SIDE);
    await focused('api');
    tui.click(41, 12);
    expect((await got(15)).slice(13)).toEqual(['<0;15;11M', '<0;15;11m']);
    // the program takes its request back: a drag selects text again, and nothing is passed on
    tui.type('\x03'); // drop the reports the shell collected on its line
    await Bun.sleep(300);
    tui.type("printf '\\033[?1006l\\033[?1002l\\033[?1000l'; clear\r");
    await until('the screen cleared', () => !tui.screen().includes('[<0;'));
    await Bun.sleep(300);
    tui.type('echo plain-$((3+4))\r');
    const at = await until('the answer', () => tui.find('plain-7', SIDE + 1));
    tui.drag([at.x, at.y], [at.x + 6, at.y]);
    await until('the copy', () => tui.copied().length === 6);
    expect(tui.copied()[5]).toBe('plain-7');
    expect(await read(pane.api)).not.toContain('[<');
    await until('the highlight gone once copied', () => tui.bg(at.x, at.y) !== BLUE);
    // a full-screen program that did not ask for the mouse gets the wheel as arrow keys, three a notch
    tui.type("printf '\\033[?1049h'\r");
    await until('the alternate screen, at its prompt', async () => (await read(pane.api)).trim() === '$');
    await Bun.sleep(150);
    tui.type('\x1b[<65;41;11M');
    await until('three down arrows', async () => (await read(pane.api)).includes('^[[B^[[B^[[B'));
    expect(tui.screen()).not.toContain('scrolled back');
    tui.type('\x03');
    await Bun.sleep(300);
    tui.type("printf '\\033[?1049l'\r");
    await until('the main screen again, at its prompt', async () => { const t = (await read(pane.api)).trimEnd(); return t.includes('plain-7') && t.slice(t.lastIndexOf('\n') + 1).trim() === '$'; });
    await Bun.sleep(150);
    await tui.clickOn(' ops ', SIDE);
    await focused('ops');
    await until('api hidden', async () => (await attached()).api === 0);
    await tui.clickOn(' api ', SIDE);
    await focused('api');
  }, 120_000);

  test('links: Ctrl over a web address underlines it, Ctrl+click opens it; an OSC 8 link too; the window is titled after the workspace', async () => {
    const opened = join(base, 'opened.txt');
    writeFileSync(join(base, 'open.sh'), `#!/bin/sh\necho "$1" >> ${opened}\n`, { mode: 0o755 });
    expect(tui.raw()).toContain(`\x1b]2;${hostname()}: `); // the window's title: the computer and the workspace
    expect(tui.raw()).toContain('\x1b[22;0t'); // the terminal's own title kept, to go back to on leaving
    tui.type("clear; echo 'see https://example.com/a-b. or'; printf '\\033]8;;https://example.org/x\\033\\\\here\\033]8;;\\033\\\\\\n'\r");
    const here = await until('the link on screen', () => { const p = tui.find('here', SIDE + 1); return p && !tui.screen().includes('printf') ? p : null; });
    const at = tui.find('https://example.com/a-b', SIDE + 1)!;
    expect(at.y).toBe(here.y - 1);
    const under = (x: number, y: number) => tui.cell(x, y).isUnderline() !== 0;
    tui.type(`\x1b[<51;${at.x + 6};${at.y + 1}M`); // the pointer moves over it with Ctrl held
    await until('underlined', () => under(at.x, at.y) && under(at.x + 22, at.y));
    expect([under(at.x - 1, at.y), under(at.x + 23, at.y)]).toEqual([false, false]); // not the "see", not the full stop after it
    tui.type(`\x1b[<35;${at.x + 6};${at.y + 1}M`); // Ctrl let go
    await until('not underlined', () => !under(at.x, at.y));
    tui.type(`\x1b[<16;${at.x + 6};${at.y + 1}M\x1b[<16;${at.x + 6};${at.y + 1}m`); // Ctrl+click
    await until('opened', () => existsSync(opened) && readFileSync(opened, 'utf8').includes('https://example.com/a-b\n'));
    tui.type(`\x1b[<16;${here.x + 2};${here.y + 1}M\x1b[<16;${here.x + 2};${here.y + 1}m`); // an OSC 8 link: its address, not its text
    await until('opened too', () => readFileSync(opened, 'utf8').includes('https://example.org/x\n'));
    expect(tui.copied().length).toBe(6); // none of it selected text
  }, 90_000);

  test('a tab arranged by hand: split right and down at once, focus in four directions, resize by keys and by dragging a border; kept across a restart', async () => {
    tui.type('\x021'); // the first tab: one plain shell, no box
    await until('the first tab', () => tui.bg(SIDE + 3, 0) === BLUE && corners().length === 0);
    const tabId = (await tabOf(shells[0]))!;
    posts.length = 0;
    // split down: a new shell at once, under the pane, in the folder the person is in; nothing is asked
    tui.type('\x02-');
    await until('the request', () => shellAsks().length === 1);
    expect(shellAsks()[0]).toEqual({ path: '/api/terminal/shell', body: expect.objectContaining({ cwd: work, tab: tabId }), headers: owner });
    await boxes([26, 1], [26, 12]); // two panes: each in its box now, one above the other
    await blueBox(26, 12); // the new one has the focus
    await sizes({ [shells[0]]: '84x9', [shells[1]]: '84x8' });
    expect(tui.lines()[11].slice(SIDE)).toBe('└' + '─'.repeat(84) + '┘');
    expect(tui.lines()[12].slice(SIDE)).toBe('┌' + '─'.repeat(84) + '┐'); // a plain terminal has no name: a plain border
    // split right, from the upper one
    tui.type('\x02k');
    await blueBox(26, 1);
    tui.type('\x02v');
    await until('the request', () => shellAsks().length === 2);
    expect(shellAsks()[1].body).toMatchObject({ cwd: work, tab: tabId });
    await boxes([26, 1], [69, 1], [26, 12]);
    await blueBox(69, 1);
    await sizes({ [shells[0]]: '41x9', [shells[2]]: '41x9', [shells[1]]: '84x8' });
    const arranged = { dir: 'col', ratio: 0.5, a: { dir: 'row', ratio: 0.5, a: { pane: shells[0] }, b: { pane: shells[2] } }, b: { pane: shells[1] } };
    await until('the arrangement saved', () => !!prefs().layouts);
    expect({ ...prefs(), where: undefined }).toEqual({ side: 'open', agents: 'grouped', host: expect.any(String), layouts: { [tabId]: arranged }, where: undefined }); // `where` (stage 6) is apart
    // focus in four directions, as the boxes stand; typing goes where the focus is
    const where = async (id: string, word: string) => { tui.type(`echo ${word}\r`); await until(`${word} typed where the focus is`, async () => (await read(id)).includes(word)); };
    await where(shells[2], 'upper-right');
    tui.type('\x02h');
    await blueBox(26, 1);
    await where(shells[0], 'upper-left');
    tui.type('\x02j');
    await blueBox(26, 12);
    await where(shells[1], 'the-lower-one');
    tui.type('\x02\x1b[A'); // both upper boxes share half of its edge: the left one
    await blueBox(26, 1);
    tui.type('\x02l');
    await blueBox(69, 1);
    tui.type('\x02\x1b[B');
    await blueBox(26, 12);
    tui.type('\x02\x1b[B'); // nothing under it: it stays
    await Bun.sleep(300);
    await blueBox(26, 12);
    tui.type('\x02k');
    await blueBox(26, 1);
    // resize mode: the arrows or h j k l move the focused pane's border; nothing of it is typed
    tui.type('\x02r');
    await tui.shows(' RESIZE   h/l width  j/k height  esc done');
    tui.type('ll'); // a twentieth of the width each
    await sizes({ [shells[0]]: '49x9', [shells[2]]: '33x9' });
    await boxes([26, 1], [77, 1], [26, 12]);
    tui.type('x'); // a key that is not resize mode's does nothing, and it stays
    await Bun.sleep(200);
    expect(tui.screen()).toContain(' RESIZE ');
    tui.type('\x1b[B'); // down: the border under it
    await sizes({ [shells[0]]: '49x10', [shells[1]]: '84x7' });
    await boxes([26, 1], [77, 1], [26, 13]);
    tui.type('\r');
    await until('resize mode over', () => !tui.screen().includes('RESIZE'));
    expect(await read(shells[0])).not.toMatch(/ll\s*$/);
    await until('the new shares saved', () => prefs().layouts[tabId].ratio === 0.5714 && prefs().layouts[tabId].a.ratio === 0.593);
    // drag a border with the mouse: the one between the two upper boxes, then the one above the lower box
    tui.drag([77, 5], [73, 5], [69, 5]);
    await sizes({ [shells[0]]: '41x10', [shells[2]]: '41x10' });
    tui.drag([40, 13], [40, 12]);
    await sizes({ [shells[0]]: '41x9', [shells[1]]: '84x8' });
    await boxes([26, 1], [69, 1], [26, 12]);
    const dragged = { ...arranged, ratio: 0.5238 }; // the upper boxes have 11 of the 21 rows, as they had
    await until('saved when the drag ended', () => JSON.stringify(prefs().layouts[tabId]) === JSON.stringify(dragged));
    tui.click(68, 5); // a press on a border that does not move it changes nothing
    await Bun.sleep(200);
    expect(prefs().layouts[tabId]).toEqual(dragged);
    expect(tui.copied().length).toBe(6); // and a drag on a border selects no text
    // zoom shows the focused pane alone, without a box, and gives the arrangement back
    tui.type('\x02z');
    await until('one pane, no box', () => corners().length === 0);
    await sizes({ [shells[0]]: '86x21' });
    tui.type('\x02l'); // while zoomed the directions still follow the arrangement
    await until('the pane to the right, alone', async () => corners().length === 0 && (await attached())[shells[2]] === 1);
    tui.type('\x02z');
    await boxes([26, 1], [69, 1], [26, 12]);
    await blueBox(69, 1);
    // leaving and starting again: the tab is arranged as it was left
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
    tui = startTui(api!.port!);
    await boxes([26, 1], [69, 1], [26, 12]);
    await sizes({ [shells[0]]: '41x9', [shells[2]]: '41x9', [shells[1]]: '84x8' });
    expect(shellAsks().length).toBe(2); // it opened on what was there: no new shell
    // a pane that appears in the tab without the view gets a place: the largest box is split
    const extra = await c.call('spawn', { argv: ['sh'], cwd: work, name: '', label: '', agent: 'shell', env: shellEnv, tab: tabId });
    await boxes([26, 1], [69, 1], [26, 12], [69, 12]);
    // a pane that ends without the view: its place closes
    await c.call('close', { pane: extra.pane_id });
    await boxes([26, 1], [69, 1], [26, 12]);
    await c.call('close', { pane: shells[2] });
    await c.call('close', { pane: shells[1] });
    await until('one pane again, without a box', () => corners().length === 0);
    await sizes({ [shells[0]]: '86x21' });
    await until('nothing left to arrange', () => !prefs().layouts);
  }, 90_000);

  test('stage 5: the host keeps what a tab looks like; a script zooms, resizes and swaps and the open view follows; swap by keys and by the menu; clear', async () => {
    const first = shells[0];
    const tabId = (await tabOf(first))!;
    const asked0 = shellAsks().length;
    tui.type('\x02v'); // two panes side by side
    await until('the split', () => shellAsks().length === asked0 + 1);
    await boxes([26, 1], [69, 1]);
    const second = shells[shells.length - 1];
    await blueBox(69, 1);
    const arr = async () => (await hostTabs()).find((t) => t.tab_id === tabId)?.arrangement;
    const order = async () => { const a = await arr(); const walk = (n: any): string[] => (!n ? [] : n.pane ? [n.pane] : [...walk(n.a), ...walk(n.b)]); return walk(a?.tree); };
    // the view tells the host what it draws
    await until('the host knows the arrangement', async () => JSON.stringify(await order()) === JSON.stringify([first, second]));
    // prefix H swaps the focused pane with the one on its left; the focus stays with it
    tui.type('\x02H');
    await until('swapped', async () => JSON.stringify(await order()) === JSON.stringify([second, first]));
    await blueBox(26, 1);
    tui.type('echo moved-left\r');
    await until('typed into the pane that moved', async () => (await read(second)).includes('moved-left'));
    // a script moves the border: the open view takes it
    await c.call('layout_resize', { pane: second, side: 'right', amount: 0.1 });
    await until('wider on the left', async () => Number((await sizeOf(second))!.split('x')[0]) > Number((await sizeOf(first))!.split('x')[0]) + 10);
    // a script zooms a pane: only it shows, and it has the focus; and off again
    await c.call('zoom', { pane: first, mode: 'on' });
    await until('one pane, no box', () => corners().length === 0);
    await sizes({ [first]: '86x21' });
    expect((await arr()).zoom).toBe(first);
    await c.call('zoom', { pane: first, mode: 'off' });
    await until('both boxes again', () => corners().length === 2);
    // the menu of the pane that does not have the focus offers to swap with the focused one
    tui.click(30, 5); // the left box: second has the focus
    await blueBox(26, 1);
    tui.rightClick(100, 5);
    await tui.shows('│ Swap with focused pane');
    await tui.clickOn('│ Swap with focused pane');
    await until('swapped back', async () => JSON.stringify(await order()) === JSON.stringify([first, second]));
    // clear: the scroll-back and the screen above the cursor's line go, here and in the view; nothing is typed
    await c.call('clear', { pane: second });
    await until('cleared', async () => !(await read(second)).includes('moved-left'));
    await until('the view shows it cleared', () => !tui.screen().includes('moved-left'));
    await c.call('close', { pane: second });
    await until('one pane again', () => corners().length === 0);
  }, 60_000);

  test('a new tab: a small box with one field holding the next number; Enter opens it at once', async () => {
    posts.length = 0;
    tui.type('\x02c');
    await tui.shows('│new tab');
    // the box in the middle of the screen, as wide as 56 columns
    expect(tui.lines().slice(7, 14).map((l) => l.slice(28, 84))).toEqual([
      '┌──────────────────────────────────────────────────────┐',
      '│new tab                                               │',
      '│                                                      │',
      '│ 4                                                    │',
      '│           ↵ save    ^c clear    esc cancel           │',
      '│                                                      │',
      '└──────────────────────────────────────────────────────┘',
    ]);
    expect(tui.screen()).not.toMatch(/Folder|Claude Code/);
    expect([tui.term.buffer.active.cursorX, tui.term.buffer.active.cursorY]).toEqual([31, 10]); // the cursor after the number
    expect(tui.bg(30, 10)).toBe(BLUE); // the number is selected: what is typed replaces it
    tui.type('\r');
    await until('the request', () => shellAsks().length === 1);
    // it names the workspace the person is in and the folder they are in. The number was left as it came: no name
    const space = (await hostSpaces())[0].workspace_id;
    expect(shellAsks()[0]).toEqual({ path: '/api/terminal/shell', body: { cwd: work, workspace: space, cols: 86, rows: 21 }, headers: owner });
    await until('the new tab, current', () => tui.main()[0] === tabRow(1, 'api', 'ops', 4) && tui.bg(SIDE + 29, 0) === BLUE);
    await until('its shell, alone', () => corners().length === 0 && tui.main()[1] === '$');
    tui.type('echo in-$((1+1))-new\r'); // it is a shell, ready to type in
    await until('the shell answers', async () => (await read(shells[shells.length - 1])).includes('in-2-new'));
    // a name typed over the number replaces it
    tui.type('\x02c');
    await tui.shows('│ 5   ');
    tui.type('build\r');
    await until('the request', () => shellAsks().length === 2);
    expect(shellAsks()[1].body).toEqual({ name: 'build', cwd: work, workspace: space, cols: 86, rows: 21 });
    await until('the named tab', () => tui.main()[0] === tabRow(1, 'api', 'ops', 4, 'build'));
    // the + on the tab row is the same box; a refusal is shown in it, in the server's words
    await tui.clickOn('+', SIDE);
    await tui.shows('│ 6   ');
    tui.type('\x03taken\r');
    await tui.shows('Another tab is called taken.');
    oldServer = true; // a server from before this call existed
    tui.type('\x7f\x7f\x7f\x7f\x7fother\r');
    await tui.shows('This needs a newer ShiftBoss server.');
    oldServer = false;
    tui.type('\x1b');
    await until('the box closed', () => !tui.screen().includes('│new tab'));
    expect((await hostTabs()).length).toBe(5);
  }, 120_000);

  test('names: a tab, a pane and a workspace are renamed in the same one-field box; a new workspace opens at once; the picker', async () => {
    // T: the tab's name
    tui.type('\x02T');
    await tui.shows('│rename tab');
    await tui.shows('│ build  ');
    // the field's keys: the name is selected; the arrows keep it and move, Home, words, cuts (as in the terminal app people come from)
    tui.type('\x1b[D\x1b[Hx'); // Left, Home, "x" put in before it
    await tui.shows('│ xbuild  ');
    tui.type('\x05\x17deploys\r'); // Ctrl+e, Ctrl+w cuts the word back to the start, the new name
    await until('the new name on the tab row', () => tui.main()[0] === tabRow(1, 'api', 'ops', 4, 'deploys'));
    expect((await hostTabs()).map((t) => t.label)).toContain('deploys');
    // P: a pane's name. A session's name is what ShiftBoss knows it by: it follows the rule for session names
    await clickAgent('api');
    await focused('api');
    tui.type('\x02P');
    await tui.shows('│rename pane');
    await tui.shows('│ api  ');
    tui.type('\x03Bad Name\r');
    await tui.shows('Name: lowercase letters');
    tui.type('\x03web\r');
    await tui.shows('Another one is called web.');
    tui.type('\x03api-two\r');
    await until('the new name in the host', async () => (await hostPanes()).some((p) => p.pane_id === pane.api && p.name === 'api-two'));
    await until('on its box and under agents', () => tui.main()[1].startsWith('┌─ api-two ─') && tui.side().some((l) => l.startsWith('   api-two ')));
    tui.type('\x02P');
    await tui.shows('│ api-two  ');
    tui.type('\x03api\r');
    await until('the old name again', async () => (await hostPanes()).some((p) => p.pane_id === pane.api && p.name === 'api'));
    await until('on screen too', () => tui.main()[1].startsWith('┌─ api ─'));
    // W: the workspace's name. It is the folder's until the person gives it one; an empty name gives it back to the folder
    tui.type('\x02W');
    await tui.shows('│rename workspace');
    await tui.shows('│ work  ');
    tui.type('\x03shop\r');
    await until('the new name in the host', async () => { const w = (await hostSpaces())[0]; return w.label === 'shop' && w.custom === true; });
    await until('under spaces and on the agents\' lines', () => tui.side()[2] === ' ● shop                  │' && tui.side().some((l) => l.startsWith(' ○ shop · api')) && !tui.side().some((l) => l.includes('work')));
    tui.type('\x02W');
    await tui.shows('│ shop  ');
    tui.type('\x03\r');
    await until('the folder\'s name again', async () => { const w = (await hostSpaces())[0]; return w.label === 'work' && w.custom === false; });
    await until('on screen too', () => tui.side()[2] === ' ● work                  │');
    // N: a new workspace at once, in the folder the person is in
    posts.length = 0;
    const tabs = (await hostTabs()).length;
    tui.type('\x02N');
    await until('the request', () => shellAsks().length === 1);
    expect(shellAsks()[0]).toEqual({ path: '/api/terminal/shell', body: { cwd: work, newWorkspace: true, cols: 86, rows: 21 }, headers: owner });
    await until('its shell has the focus', async () => corners().length === 0 && (await attached())[shells[shells.length - 1]] === 1);
    // a second workspace, under the first; its tabs are counted from 1
    await until('the new workspace, current', () => tui.side().slice(2, 4).join('|') === ' ● work                  │| · work                  │' && tui.bg(3, 3) === NAVY && tui.main()[0] === tabRow(1));
    expect((await hostSpaces()).map((w) => w.number)).toEqual([1, 2]);
    tui.type('\x02x'); // its tab and its workspace would go with it: asked first, in the red box (stage 6)
    await tui.shows('Close workspace?');
    await tui.shows('work — 1 pane');
    tui.type('\r');
    await until('closed again', async () => (await hostTabs()).length === tabs && (await hostSpaces()).length === 1);
    await until('back in the first workspace', () => tui.side()[3].trim() === '│' && tui.bg(3, 2) === NAVY);
    // "new" in the sidebar is the same
    await tui.clickOn(' new ');
    await until('the request', () => shellAsks().length === 2);
    expect(shellAsks()[1].body).toEqual({ cwd: work, newWorkspace: true, cols: 86, rows: 21 });
    await until('its shell has the focus', async () => corners().length === 0 && (await attached())[shells[shells.length - 1]] === 1);
    tui.type('\x02x');
    await tui.shows('Close workspace?');
    await tui.clickOn('↵ confirm'); // its buttons take clicks
    await until('closed again', async () => (await hostTabs()).length === tabs);
    // w: navigate mode, its cursor on the current workspace's row; Esc leaves it
    tui.type('\x02w');
    await tui.shows(' NAVIGATE  esc back  ↑/↓ workspace  tab pane  ? keybinds');
    await until('the cursor on the workspace', () => tui.bg(3, 2) === HEX.selectionBg);
    tui.type('\x1b');
    await until('navigate mode left', () => !tui.screen().includes('NAVIGATE') && tui.bg(3, 2) === NAVY);
    // D: closing a workspace asks first
    tui.type('\x02D');
    await tui.shows('Close workspace?');
    await tui.shows(/work — \d+ panes/);
    await tui.shows('↵ confirm    esc cancel');
    tui.click(3, 18); // a click outside the box: it closes, nothing else
    await until('kept', () => !tui.screen().includes('Close workspace?'));
    tui.type('\x02D');
    await tui.shows('Close workspace?');
    await tui.clickOn('esc cancel'); // its buttons take clicks
    await until('kept', () => !tui.screen().includes('Close workspace?'));
    expect((await hostTabs()).length).toBe(tabs);
    // the keys screen: its "esc close" is a button
    tui.type('\x02?');
    await tui.shows('│keybinds ');
    await tui.clickOn(' esc close ');
    await until('the keys closed', () => !tui.screen().includes('│keybinds '));
    tui.type('\x02?');
    await tui.shows('│keybinds ');
    tui.click(3, 1);
    await until('the keys closed by a click outside', () => !tui.screen().includes('│keybinds '));
  }, 60_000);

  test('right-click: a pane, a tab and a workspace have their menus, with exactly these rows; "menu" opens settings, keybinds, reload config and detach', async () => {
    await clickAgent('api');
    await focused('api');
    tui.rightClick(75, 6); // inside web's box
    await tui.shows('│ Send right-clicks to pane │');
    expect(tui.lines().slice(6, 15).map((l) => l.slice(75, 104))).toEqual([
      '┌───────────────────────────┐', '│ Rename pane             P │', '│ Swap with focused pane    │', '│ Split right             v │', '│ Split down              - │',
      '│ Zoom                    z │', '│ Send right-clicks to pane │', '│ Close pane              x │', '└───────────────────────────┘',
    ]); // its corner is at the pointer; it is not the focused pane, so it offers to swap with it
    expect(tui.bg(77, 7)).toBe(BLUE); // the first item is selected, on blue
    expect(tui.fg(77, 13)).toBe(0xff5a4f); // closing is red
    tui.type('\x1b[B\x1b[B\x1b[B\x1b[B\r'); // with the arrows: Zoom
    await until('web alone, without a box', async () => corners().length === 0 && (await sizeOf(pane.web)) === '86x21');
    await focused('web');
    tui.rightClick(110, 20); // near the corner the menu moves to stay on the screen
    await tui.shows('│ Leave zoom');
    expect(tui.find('┌───────────────────────────┐', SIDE)).toEqual({ x: 83, y: 14 });
    await tui.clickOn('│ Leave zoom');
    await boxes([26, 1], [69, 1]);
    // on a session's entry under agents: the same menu, for that pane
    tui.rightClick(5, await until('api under agents', () => { const i = tui.side().findIndex((l) => l.startsWith('   api ')); return i >= 0 ? i : null; }));
    await tui.shows('│ Rename pane');
    tui.type('\x1b'); // Esc closes it
    await until('the menu closed', () => !tui.screen().includes('│ Rename pane'));
    // on a tab
    await tui.rightClickOn(' ops ', SIDE);
    await tui.shows('│ New tab');
    const t = tui.find('│ New tab', SIDE)!;
    expect(tui.lines().slice(t.y - 1, t.y + 4).map((l) => l.slice(t.x, t.x + 16))).toEqual(['┌──────────────┐', '│ New tab    c │', '│ Rename     T │', '│ Close      X │', '└──────────────┘']);
    await tui.clickOn('│ Rename     T');
    await tui.shows('│rename tab');
    await tui.shows('│ ops  '); // for the tab that was clicked, not the current one
    tui.type('\x1b');
    await until('the box closed', () => !tui.screen().includes('│rename tab'));
    // on a workspace's row
    tui.rightClick(5, 2);
    await tui.shows('│ Rename     W │');
    const w = tui.find('│ Rename     W │')!;
    expect(tui.lines().slice(w.y - 1, w.y + 3).map((l) => l.slice(w.x, w.x + 16))).toEqual(['┌──────────────┐', '│ Rename     W │', '│ Close      D │', '└──────────────┘']);
    tui.type('\x1b');
    await until('the menu closed', () => !tui.screen().includes('│ Rename     W │'));
    // "menu" in the sidebar, with a plain click
    await tui.clickOn('menu');
    await tui.shows('│ settings        s │');
    const m = tui.find('│ settings        s │')!;
    expect(tui.lines().slice(m.y - 1, m.y + 5).map((l) => l.slice(m.x, m.x + 21))).toEqual(['┌───────────────────┐', '│ settings        s │', '│ keybinds        ? │', '│ reload config   R │', '│ detach          q │', '└───────────────────┘']);
    // a click elsewhere only closes a menu: it does nothing more
    tui.type('\x1b');
    await until('the menu closed', () => !tui.screen().includes('│ detach'));
    await clickAgent('api');
    await focused('api');
    await tui.clickOn('menu');
    await tui.shows('│ detach          q │');
    tui.click(90, 10); // on web's box
    await until('the menu closed', () => !tui.screen().includes('│ detach'));
    await Bun.sleep(200);
    await focused('api');
    tui.click(90, 10); // the next click is a click
    await focused('web');
    // empty space has no menu
    tui.rightClick(10, 6);
    await Bun.sleep(300);
    expect(tui.screen()).not.toMatch(/│ (keybinds|Rename|New tab|Close)/);
    expect(tui.screen()).not.toMatch(/Move (all|here)|New session/);
  }, 120_000);

  test('closing: a plain terminal closes at once; a session asks first, and the host refuses one that is working or at a question', async () => {
    await clickAgent('ops');
    await focused('ops');
    tui.type('echo esc to interrupt\r'); // the screen text the host reads as "working"
    await until('ops working', () => stateOf('ops') === 'working', 15_000); // a filled yellow mark; no word beside the name
    expect(tui.side()[nameRow('ops')]).toBe('   ops                   │');
    tui.type('\x02x');
    await tui.shows('│close pane');
    await tui.shows('Close ops? It ends the session.');
    tui.type('n');
    await until('kept', () => !tui.screen().includes('Close ops?'));
    tui.type('\x02xy');
    await tui.shows('│ Not closed: it is working │'); // the host's own words, in the corner
    tui.type('\x02X'); // the tab: the host names the session that holds it back
    await tui.shows('Close tab ops? It ends its session.');
    tui.type('y');
    await tui.shows('│ Not closed: ops is working; closing would end it │');
    tui.type('clear; echo Do you want to proceed\\?; echo "1. Yes"; echo "2. No"\r');
    await until('ops needs you', () => stateOf('ops') === 'needs you', 15_000);
    // X: closing a tab ends its sessions, so that is asked too; the host refuses here as well
    tui.type('\x02X');
    await tui.shows('│close tab');
    await tui.shows('Close tab ops? It ends its session.');
    tui.type('\r'); // Enter closes, as y does
    await tui.shows('│ Not closed: ops is waiting on a question; closing would end it │'); // the host's sentence
    expect((await hostPanes()).some((p) => p.name === 'ops')).toBe(true);
    tui.type('clear\r');
    await until('ops idle again', () => stateOf('ops') === 'idle', 15_000);
    // a tab of plain terminals closes at once
    const tabs = (await hostTabs()).length;
    await tui.clickOn(' deploys ', SIDE);
    await until('the tab', () => corners().length === 0 && tui.bg(tui.find(' deploys ', SIDE)!.x, 0) === BLUE);
    tui.type('\x02X');
    await until('the tab closed', async () => (await hostTabs()).length === tabs - 1);
    expect(tui.screen()).not.toContain('│close tab');
    // a session that is free closes, from its menu, after the question
    await clickAgent('ops');
    await focused('ops');
    tui.rightClick(60, 10);
    await tui.clickOn('│ Close pane');
    await tui.shows('Close ops? It ends the session.');
    tui.type('y');
    await until('ops gone', async () => !(await hostPanes()).some((p) => p.name === 'ops'));
    await until('and its entry and its tab', () => !tui.side().some((l) => l.startsWith('   ops')) && !tui.main()[0].includes(' ops '));
  }, 90_000);

  test('after a close the focus goes back to the pane that had it before; a closed tab gives way to the one before it; zoom is per tab and says Z', async () => {
    await clickAgent('api');
    await focused('api');
    const tabId = (await tabOf(pane.api))!;
    const inTab = async () => (await hostPanes()).filter((p) => p.tab_id === tabId).map((p) => p.pane_id);
    const n = (await inTab()).length;
    tui.type('\x02v');
    await until('a pane more in the tab', async () => (await inTab()).length === n + 1);
    const added = shells[shells.length - 1];
    await until('the new pane focused', async () => (await hostPanes()).find((p) => p.pane_id === added)?.focused);
    await clickAgent('web');
    await focused('web');
    await until('the host knows', async () => (await hostPanes()).find((p) => p.pane_id === pane.web)?.focused);
    const mid = await until('three boxes', () => (corners().length === 3 ? corners()[1] : null)); // the new pane is right of api, left of web
    tui.click(mid[0] + 5, mid[1] + 5);
    await until('the new pane focused again', async () => (await hostPanes()).find((p) => p.pane_id === added)?.focused);
    tui.type('\x02x'); // a plain terminal closes at once: the focus goes back to web, which had it before (not to the tab's first pane)
    await until('closed', async () => (await inTab()).length === n);
    shells.pop();
    await focused('web');
    // zoom is the tab's: it says " Z" on the tab, stays with the tab, and does nothing to a tab of one pane
    tui.type('\x02z');
    await until('web alone, the tab says Z', () => corners().length === 0 && tui.main()[0].includes(' api Z '));
    tui.type('\x021');
    await until('the first tab, not zoomed', () => tui.bg(SIDE + 3, 0) === BLUE);
    tui.type('\x02z'); // one pane: nothing to zoom
    await Bun.sleep(200);
    expect(tui.main()[0]).not.toMatch(/^ *1 Z/);
    expect(tui.main()[0]).toContain(' api Z ');
    await clickAgent('web');
    await until('still zoomed there', () => corners().length === 0);
    tui.type('\x02z');
    await until('both boxes again', () => corners().length >= 2 && !tui.main()[0].includes(' Z '));
    // tabs: closing the current one goes to the tab before it, not the first
    const order = async () => (await hostTabs()).filter((t) => t.pane_count > 0).sort((a, b) => a.number - b.number).map((t) => t.tab_id);
    const before = await order();
    tui.type('\x02c\r');
    await until('a new tab', async () => (await order()).length === before.length + 1);
    tui.type('\x02c\r');
    await until('another', async () => (await order()).length === before.length + 2);
    const [, middle] = (await order()).slice(-2);
    tui.type('\x02p');
    await until('the one before it', async () => (await hostTabs()).find((t) => t.focused)?.tab_id === middle);
    tui.type('\x02X');
    await until('closed', async () => (await order()).length === before.length + 1);
    shells.splice(shells.length - 2, 1);
    await until('the tab before it is current', async () => (await hostTabs()).find((t) => t.focused)?.tab_id === before[before.length - 1]);
    tui.type('\x02n\x02X'); // the last one, closed: the one before it again
    await until('closed too', async () => (await order()).length === before.length);
    shells.pop();
    await until('the tab before it is current', async () => (await hostTabs()).find((t) => t.focused)?.tab_id === before[before.length - 1]);
  }, 60_000);

  test('tabs and workspaces are dragged to a new place in their order; a plain click still goes there, on release; the order is the host\'s and is kept', async () => {
    await clickAgent('api');
    await focused('api');
    const wsId = (await hostPanes()).find((p) => p.pane_id === pane.api)!.workspace_id;
    const order = async () => (await hostTabs()).filter((t) => t.workspace_id === wsId && t.pane_count > 0).sort((a, b) => a.number - b.number).map((t) => t.tab_id);
    const apiTab = (await tabOf(pane.api))!;
    const before = await order();
    expect(before.indexOf(apiTab)).toBeGreaterThan(0);
    // pressed on the tab "api" and moved to the front of the row: a bar in the accent colour shows where it lands
    const a = tui.find(' api ', SIDE)!;
    tui.type(`\x1b[<0;${a.x + 3};1M\x1b[<32;${a.x + 2};1M\x1b[<32;${SIDE + 2};1M`);
    await until('the drop bar at the front', () => tui.cell(SIDE, 0).getChars() === '│' && tui.fg(SIDE, 0) === HEX.blueHi);
    expect(await order()).toEqual(before); // nothing moves before it is let go
    tui.type(`\x1b[<0;${SIDE + 2};1m`);
    await until('api first', async () => (await order())[0] === apiTab);
    expect(await order()).toEqual([apiTab, ...before.filter((t) => t !== apiTab)]);
    await until('the tab row too', () => tui.main()[0].trimStart().startsWith('api'));
    // kept by the host in its layout, in that order: it comes back so after a restart. The write can be held up to 5 s
    // (LAYOUT_LOSS_GRACE_MS): the test before closed tabs a moment ago, and a layout that lost panes is written only
    // 5 s after the loss, this change with it. Waiting only 5 s here made this test fail now and then.
    await until('in the layout', () => { try { const l = JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')); const ids = l.tabs.map((t: any) => t.id); return ids.indexOf(apiTab) < ids.indexOf(before[0]); } catch { return false; } }, 9000);
    // a press and a release where it was pressed is a click: it goes to that tab
    const n = (await hostTabs()).find((t) => t.tab_id === before[0])!.number; // it shows its new number now
    expect(n).toBe(2);
    const one = await until('that tab on the row', () => { const f = tui.find(` ${n} `, SIDE); return f && f.y === 0 ? f : null; });
    tui.click(one.x + 1, 0);
    await until('that tab is current', async () => (await hostTabs()).find((t) => t.focused)?.tab_id === before[0]);
    // the keys: < and > move the current tab one place
    await clickAgent('api');
    await focused('api');
    tui.type('\x02>');
    await until('api second again', async () => (await order())[1] === apiTab);
    tui.type('\x02<');
    await until('api first again', async () => (await order())[0] === apiTab);
    // workspaces: a second one, dragged above the first
    const spaces = async () => (await hostSpaces()).sort((x, y) => x.number - y.number).map((w) => w.workspace_id);
    tui.type('\x02N');
    await until('two workspaces', async () => (await spaces()).length === 2);
    const second = (await spaces())[1];
    await until('its row', () => tui.side()[3].trim().length > 2);
    tui.type('\x1b[<0;6;4M\x1b[<32;6;3M');
    await until('the drop mark on the first row', () => tui.cell(0, 2).getChars() === '▌');
    tui.type('\x1b[<0;6;3m');
    await until('it is first now', async () => (await spaces())[0] === second);
    tui.type('\x02x'); // its plain terminal closes, and the workspace with it, once confirmed
    await tui.shows('Close workspace?');
    tui.type('y');
    shells.pop();
    await until('one workspace again', async () => (await spaces()).length === 1);
    await clickAgent('api');
    await focused('api');
    tui.type('\x02>'); // api back where it was
    await until('as before', async () => JSON.stringify(await order()) === JSON.stringify(before));
  }, 60_000);

  test('settings: a look shows as the cursor moves over it and is kept with Enter; Esc puts the old one back; the marks as symbols', async () => {
    const onRow0 = (c: number) => Array.from({ length: COLS }, (_, x) => x).some((x) => tui.bg(x, 0) === c); // the current tab is on the accent
    tui.type('\x02s');
    await tui.shows('│ settings');
    await tui.shows('│ theme   indicators   sound   toasts');
    await tui.shows('│ ▸ shiftboss ✓');
    await tui.shows('↵ apply     esc close');
    tui.type('j'); // catppuccin, shown at once
    await tui.shows('│ ▸ catppuccin ');
    await until('the accent of that look', () => onRow0(0x89b4fa) && !onRow0(BLUE));
    tui.type('\x1b'); // Esc: the look of before
    await until('closed, blue again', () => !tui.screen().includes('│ settings') && onRow0(BLUE));
    expect(prefs().theme).toBeUndefined();
    tui.type('\x02sjj\r'); // catppuccin-latte, kept
    await until('kept', () => prefs().theme === 'catppuccin-latte' && !tui.screen().includes('│ settings'));
    tui.type('\x02s');
    await tui.shows('│ ▸ catppuccin-latte ✓');
    tui.type('l'); // the next tab: the state marks
    await tui.shows('│agent status indicators');
    tui.type('j\r'); // distinct symbols: applied at once, the box stays
    await until('symbols kept', () => prefs().symbols === true);
    await until('a mark as a symbol in the sidebar', () => /^ [×◐✓○] /m.test(tui.side().join('\n')) && tui.side().some((l) => /^ [×◐✓]/.test(l)));
    tui.type('k\r'); // and back to dots
    await until('dots again', () => prefs().symbols === false);
    tui.type('h'); // back to the looks, and ShiftBoss's own again
    await tui.shows('│ ▸ catppuccin-latte ✓');
    tui.type('kk\r');
    await until('shiftboss kept', () => prefs().theme === 'shiftboss' && !tui.screen().includes('│ settings'));
    await until('blue again', () => onRow0(BLUE));
    // from the sidebar's menu too
    await tui.clickOn('menu');
    await tui.clickOn('│ settings');
    await tui.shows('│ settings ');
    tui.click(3, 1); // a click outside closes it
    await until('closed', () => !tui.screen().includes('│ theme   indicators'));
  }, 90_000);

  test('commands of the owner\'s own from the config: a key with no prefix, a popup, one in the background; prefix e opens the scroll-back in $EDITOR over the tab', async () => {
    const cfgPath = join(base, 'shiftboss.config.json');
    const marker = join(work, 'ran-in-background');
    writeFileSync(cfgPath, JSON.stringify({ tui: { keys: {
      goto: ['prefix+g', 'ctrl+alt+g'],
      zoom: 'z', // a plain letter with no prefix: not used, and said
      command: [
        { key: 'prefix+alt+t', type: 'popup', command: 'printf "in-popup %s\\n" "$SHIFTBOSS_ACTIVE_PANE_ID"; read x', width: '50%', height: '8', description: 'a popup' },
        { key: 'prefix+alt+b', type: 'shell', command: `pwd > ${marker}` },
      ],
    } } }));
    tui.type('\x02R'); // read the config again
    await tui.shows('"z" needs the prefix or Ctrl or Alt'); // a yellow line at the top right
    const d = tui.find('"z" needs the prefix')!;
    expect([d.y, tui.fg(d.x, d.y)]).toEqual([0, HEX.yellow]);
    tui.type('\x1b\x07'); // Ctrl+Alt+g: Go to, with no prefix
    await tui.shows('┌─ Go to ─');
    tui.type('\x1b');
    await until('closed', () => !tui.screen().includes('Go to'));
    tui.type('\x02?/popup'); // the keys screen lists the commands
    await tui.shows(/│ prefix\+alt\+t +a popup/);
    tui.type('\x1b'); // out of the filter, then closed
    await until('out of the filter', () => tui.screen().includes(' esc close '));
    tui.type('\x1b');
    await until('closed', () => !tui.screen().includes('│keybinds '));
    // a popup: a box over the panes; every key is its program's until it ends
    tui.type('\x02\x1bt');
    await tui.shows(/│in-popup p\d+/);
    const box = tui.find('in-popup')!;
    expect(tui.fg(box.x - 1, box.y)).toBe(BLUE); // its border
    tui.type('\x02'); // even the prefix
    await Bun.sleep(200);
    expect(tui.screen()).not.toContain('PREFIX');
    tui.type('\r');
    await until('the popup gone', () => !tui.screen().includes('in-popup'));
    // in the background: nothing on screen, it ran in the focused pane's folder
    tui.type('\x02\x1bb');
    await until('it ran', () => existsSync(marker));
    expect(readFileSync(marker, 'utf8').trim()).toBe(work);
    // the scroll-back in the editor, over the tab; the file goes when the editor ends
    writeFileSync(join(base, 'editor.sh'), '#!/bin/sh\necho "EDITING $(grep -c early- "$1") lines"; read x\n', { mode: 0o755 });
    tui.type('\x02e');
    await tui.shows(/│EDITING \d+ lines/);
    await tui.shows('│● opened scrollback');
    const files = () => readdirSync(tmpdir()).filter((f) => f.startsWith('shiftboss-scrollback-'));
    expect(files().length).toBe(1);
    tui.type('\r');
    await until('the editor gone', () => !tui.screen().includes('EDITING'));
    await until('its file gone', () => files().length === 0);
    writeFileSync(cfgPath, '{}');
    tui.type('\x02R');
    await tui.shows('Config reloaded');
  }, 120_000);

  test('the keys: a box titled keybinds, with a filter line and a scroll bar', async () => {
    tui.type('\x02?');
    await tui.shows('│keybinds ');
    await tui.shows(/ esc close  │/);
    await tui.shows('│ / press / to filter by command or shortcut');
    await tui.shows('│ global');
    await tui.shows(/│ prefix\+\? +keybinds/);
    const top = tui.find('│keybinds ')!;
    expect(top.x).toBe(18); // 76 columns, in the middle of the screen
    expect(tui.lines()[top.y + 3][top.x + 74]).toBe('▐'); // more keys than rows: a scroll bar
    tui.type('split'); // not filtering yet: these letters do nothing
    tui.type('/split');
    await until('filtered', () => tui.screen().includes('│ / split') && tui.screen().includes('split vertical') && !tui.screen().includes('new workspace') && tui.screen().includes(' esc back '));
    tui.type('\x1b'); // Esc leaves the filter and clears it
    await until('all again', () => tui.screen().includes('│ global') && tui.screen().includes(' esc close '));
    tui.type('jjjj\x1b[6~\x1b[6~\x1b[6~\x1b[6~\x1b[6~\x1b[6~\x1b[6~\x1b[6~'); // to the end
    await tui.shows('last pane');
    expect(tui.screen()).not.toContain('│ global');
    tui.type('\x1b[H'); // Home: the top again
    await tui.shows('│ global');
    tui.type('?'); // ? closes it too
    await until('closed', () => !tui.screen().includes('│keybinds '));
    await tui.clickOn('menu'); // and from the sidebar's menu
    await tui.clickOn('│ keybinds');
    await tui.shows('│keybinds ');
    tui.type('\x1b');
    await until('closed', () => !tui.screen().includes('│keybinds '));
  }, 90_000);

  test('the sidebar folds to a rail of 3 columns and opens again: by click and by key; remembered', async () => {
    await clickAgent('api');
    await focused('api');
    tui.click(24, 21); // « in its bottom right corner
    await until('the rail', () => tui.lines()[0].startsWith('1 ●│'));
    // the workspaces in the upper half, a line, the agents by their place in the list, and » in the last row
    expect(tui.lines().map((l) => l.slice(0, 4))).toEqual(['1 ●│', ...Array(10).fill('   │'), '───│', '1 ○│', '2 ●│', ...Array(7).fill('   │'), ' » │']);
    expect([tui.fg(2, 0), tui.fg(2, 12), tui.fg(2, 13)]).toEqual([HEX.red, HEX.green, HEX.red]);
    expect([tui.bg(0, 0), tui.bg(0, 12), tui.bg(0, 13)]).toEqual([NAVY, NAVY, BG]); // the current workspace and the focused session
    tui.click(1, 13); // an agent's row goes to that session
    await blueBox(58, 1);
    await until('web has the focus', () => tui.bg(0, 13) === NAVY && tui.bg(0, 12) === BG);
    tui.click(1, 12);
    await blueBox(4, 1);
    expect(tui.lines()[0].slice(4)).toBe(tabRow(1, 'api', 3)); // (the host counts its tabs again when one closes)
    expect(prefs()).toMatchObject({ side: 'folded' });
    await boxes([4, 1], [58, 1]); // the panes got the room: (112 - 4) / 2 columns each
    await sizes({ [pane.api]: '52x19', [pane.web]: '52x19' });
    tui.click(1, 21); // »
    await until('open', () => tui.lines()[0].startsWith(' spaces'));
    expect(prefs().side).toBe('open');
    tui.type('\x02b');
    await until('the rail', () => tui.lines()[0].startsWith('1 ●│'));
    tui.type('\x02b');
    await until('open', () => tui.lines()[0].startsWith(' spaces'));
    await boxes([26, 1], [69, 1]);
    // the switch beside "agents": by workspace and tab, or the ones that need the owner first
    await tui.clickOn('grouped');
    await until('the ones that need the owner first', () => tui.side()[ROW_AGENTS] === ' agents          priority│' && tui.side()[ROW_LIST + 1].startsWith('   web '));
    expect(prefs().agents).toBe('priority');
    await tui.clickOn('priority');
    await until('grouped again', () => tui.side()[ROW_AGENTS] === ' agents           grouped│' && tui.side()[ROW_LIST + 1].startsWith('   api '));
  }, 90_000);

  test('the sidebar\'s edge is dragged like a drawer: the panes follow at once, it stops at 18 and at 36 columns, and the width is remembered', async () => {
    const edge = () => tui.lines()[3].indexOf('│');
    const press = (x: number, y: number) => tui.type(`\x1b[<0;${x + 1};${y + 1}M`), move = (x: number, y: number) => tui.type(`\x1b[<32;${x + 1};${y + 1}M`), release = (x: number, y: number) => tui.type(`\x1b[<0;${x + 1};${y + 1}m`);
    expect(edge()).toBe(25);
    press(25, 6); // the rule at its right, held
    move(29, 6);
    await until('30 columns', () => edge() === 29);
    await boxes([30, 1], [71, 1]); // drawn again while it is still held
    await sizes({ [pane.api]: '39x19', [pane.web]: '39x19' }); // and each program was told its new size
    expect(tui.lines()[ROW_FOOT].slice(0, 30)).toBe(' new                     menu│');
    expect(prefs().sideWidth).toBeUndefined(); // not written while it is held
    move(70, 9);
    await until('no wider than 36', () => edge() === 35);
    move(2, 9);
    await until('no narrower than 18', () => edge() === 17);
    expect(tui.lines().slice(ROW_FOOT, ROW_LIST + 2).map((l) => l.slice(0, 18))).toEqual([' new         menu│', '─────────────────│', ' agents   grouped│', '                 │', ' ○ work · api    │', '   api           │']);
    move(21, 9);
    release(21, 9);
    await until('22 columns', () => edge() === 21);
    await until('remembered once it is let go', () => prefs().sideWidth === 22);
    await boxes([22, 1], [67, 1]);
    await sizes({ [pane.api]: '43x19', [pane.web]: '43x19' });
    // the keyboard still goes to the pane that had the focus
    tui.type('echo after-$((40+2))\r');
    await until('typed into api', async () => (await read(pane.api)).includes('after-42'));
    // two quick presses on the edge: its usual width again, and nothing remembered
    tui.click(21, 6);
    tui.click(21, 6);
    await until('26 columns again', () => edge() === 25);
    await until('forgotten', () => prefs().sideWidth === undefined);
    await boxes([26, 1], [69, 1]);
    await sizes({ [pane.api]: '41x19', [pane.web]: '41x19' });
    // the line between spaces and agents is dragged the same way: more rows for the agents
    press(8, ROW_RULE);
    move(8, 6);
    await until('the line on row 6', () => tui.side()[6] === '─'.repeat(25) + '│' && tui.side()[5] === ' new                 menu│' && tui.side()[9] === ' ○ work · api            │');
    // down to where one entry fits: the list scrolls, by the wheel, and has a thin scroll bar
    move(8, 17);
    await until('one entry', () => tui.side()[17] === '─'.repeat(25) + '│' && tui.side()[20] === ' ○ work · api           ▕│' && tui.side()[21] === '   api                  «│');
    tui.type('\x1b[<65;6;21M'); // the wheel, down, over the list
    await until('the next entry', () => tui.side()[20] === ' ● work · api           ▕│' && tui.side()[21] === '   web                  «│');
    tui.type('\x1b[<65;6;21M');
    await Bun.sleep(150);
    expect(tui.side()[21]).toBe('   web                  «│'); // the end of the list
    tui.type('\x1b[<64;6;21M');
    await until('back up', () => tui.side()[21] === '   api                  «│');
    move(8, ROW_RULE);
    release(8, ROW_RULE);
    await until('half each again', () => tui.side()[ROW_RULE] === '─'.repeat(25) + '│' && tui.side()[ROW_LIST] === ' ○ work · api            │');
    await until('remembered', () => prefs().sideSplit === 0.5);
    await focused('api');
  }, 120_000);

  test('sessions still in the other terminal come over by themselves: listed dim under agents with why, no button, a note when they arrive', async () => {
    posts.length = 0;
    others.set('billing', 'waiting on a permission prompt or a question');
    const row = await until('billing under agents', () => { const i = tui.side().findIndex((l) => l.startsWith('   billing ')); return i >= 0 ? i : null; }, 60_000);
    await until('why it is not here yet', () => tui.side()[row - 1] === ' ● waiting on a question │'); // one entry, as any agent's: the mark, then why in a few words
    expect([tui.fg(1, row - 1), tui.fg(3, row - 1), tui.fg(3, row)]).toEqual([HEX.overlay0, HEX.overlay0, HEX.overlay0]); // quiet: it is not here
    expect(tui.side().filter((l) => l.startsWith('   billing')).length).toBe(1);
    // the view asked the server once, as the owner, to bring them over and to keep following; it asked nobody
    await until('the one request', () => moveAsks().length === 1);
    expect(moveAsks()[0]).toEqual({ path: '/api/terminal/move', body: { all: true, follow: true }, headers: owner });
    // the copy of the one that is moving arrives under its temporary name: still one entry for it, now the one moving, and it goes to that pane
    const copy = await c.call('spawn', { argv: ['sh'], cwd: work, name: 'billing-moving', label: 'billing-moving', agent: 'claude', env: shellEnv });
    await until('billing is the one moving', () => tui.side()[nameRow('billing') - 1] === ' ● moving now · other te…│', 15_000);
    expect(tui.side().filter((l) => l.includes('billing')).length).toBe(1); // never "billing-moving" beside it
    tui.click(5, nameRow('billing'));
    await until('its pane has the focus', () => tui.bg(3, nameRow('billing')) === NAVY);
    await c.call('close', { pane: copy.pane_id });
    await until('waiting again', () => tui.side()[nameRow('billing') - 1] === ' ● waiting on a question │');
    await clickAgent('api');
    await focused('api');
    // one that is free: its turn comes; the server brings it
    others.set('legacy', null);
    await until('legacy next', () => { const i = nameRow('legacy'); return i >= 0 && tui.side()[i - 1] === ' ○ next · other terminal │'; }, 60_000);
    expect(nameRow('legacy')).toBeLessThan(nameRow('billing')); // the ones whose turn comes before the ones that wait
    await comesOver('legacy');
    await tui.shows('│ 1 session came over │'); // a note in the corner
    await until('it is a session here now', () => { const i = tui.side().findIndex((l) => l.startsWith('   legacy ')); return i >= 0 && tui.side()[i - 1] === ' ○ work · legacy         │' && tui.main()[0].includes(' legacy '); });
    await focused('api'); // the focus stays where the owner is
    expect(tui.side().some((l) => l.startsWith('   billing '))).toBe(true); // the busy one still waits there
    expect(moveAsks().length).toBe(1);
    expect(tui.screen()).not.toMatch(/Move (all|here)/);
    tui.type('\x02H'); // no key for it either
    await Bun.sleep(400);
    expect(moveAsks().length).toBe(1);
    for (const id of [pane.api, pane.web, pane.legacy]) expect(await read(id)).not.toMatch(/billing|moving now|came over/);
    expect(tui.screen()).not.toMatch(/coming over|coming soon/);
    expect(tui.screen().toLowerCase()).not.toContain('herdr');
  }, 60_000);

  test('the emulator answers the program\'s terminal questions while attached (the host does not then)', async () => {
    await clickAgent('api');
    await focused('api');
    // With echo on, the answer written to the pane comes back on its screen as ^[[... text.
    tui.type("printf '\\033[c'\r");
    await until('the device attributes answer', async () => /\^\[\[\?[0-9;]+c/.test(await read(pane.api)));
    tui.type('\x03');
    await Bun.sleep(300);
    // The keyboard protocol question is answered too, with the flags in force (none here), as the host answers it
    // while nobody is attached: a program finds the same terminal either way.
    tui.type("printf '\\033[?u'\r");
    await until('the keyboard flags answer', async () => /\^\[\[\?0u/.test(await read(pane.api)));
    tui.type('\x03');
    await Bun.sleep(300);
    expect(await read(pane.web)).not.toContain('^[[');
  }, 60_000);

  test('the outer terminal follows the focused pane\'s modes, and gets them back when the focus moves', async () => {
    tui.type("printf '\\033[?1h\\033[?2004h'\r");
    await until('application cursor keys on the outer terminal', () => tui.term.modes.applicationCursorKeysMode);
    tui.type('\x02l'); // web did not ask for them
    await until('plain cursor keys', () => !tui.term.modes.applicationCursorKeysMode);
    expect(tui.term.modes.bracketedPasteMode).toBe(true);
    tui.type('\x02h');
    await until('mirrored again', () => tui.term.modes.applicationCursorKeysMode);
    // a paste goes in with its markers (the program asked), and a prefix byte inside it is text, not a command
    tui.type('\x1b[200~echo pasted\x02q\x1b[201~');
    await until('the paste', async () => (await read(pane.api)).includes('echo pasted'));
    expect(tui.term.buffer.active.type).toBe('alternate'); // "Ctrl+b q" inside a paste did not leave
    tui.type('\x03'); // drop that line (the shell here does not read paste markers)
    await Bun.sleep(300);
    tui.type("printf '\\033[?1l'\r");
    await until('plain cursor keys again', () => !tui.term.modes.applicationCursorKeysMode);
  }, 60_000);

  test('colours come through the emulator into the frame; a program\'s own background is kept', async () => {
    tui.type("clear; printf '\\033[1;31mRED\\033[0m \\033[48;5;22mBG\\033[0m \\033[38;2;10;20;30mRGB\\033[0m\\n'\r");
    await until('the coloured line', () => tui.lines().some((l) => /│RED BG RGB/.test(l)));
    const y = tui.lines().findIndex((l) => /│RED BG RGB/.test(l));
    const x0 = tui.lines()[y].indexOf('│RED') + 1;
    const cell = (x: number) => tui.cell(x0 + x, y);
    expect([cell(0).getChars(), cell(0).getFgColor(), !!cell(0).isBold(), tui.bg(x0, y)]).toEqual(['R', 1, true, BG]);
    expect([cell(4).getChars(), cell(4).getBgColor()]).toEqual(['B', 22]);
    expect([cell(7).getChars(), cell(7).isFgRGB() && cell(7).getFgColor()]).toEqual(['R', 0x0a141e]);
  }, 60_000);

  test('a narrower terminal has no sidebar; the pane is told its size', async () => {
    tui.type('\x021');
    await until('the first tab', () => corners().length === 0 && tui.bg(SIDE + 3, 0) === BLUE);
    tui.proc.terminal!.resize(60, 20);
    tui.term.resize(60, 20);
    await until('no sidebar: the tab row starts at the left edge', () => tui.lines()[0].startsWith('   1       api '));
    await sizes({ [shells[0]]: '60x19' });
    tui.proc.terminal!.resize(COLS, ROWS);
    tui.term.resize(COLS, ROWS);
    await until('wide again', () => tui.lines()[0].startsWith(' spaces                  │   1       api '));
    await sizes({ [shells[0]]: '86x21' });
  }, 60_000);

  test('leaving gives the terminal back as it was; the host and everything in it keep running', async () => {
    tui.type('\x02b'); // fold the sidebar: the next start remembers it
    await until('the rail', () => tui.lines()[0].startsWith('1 '));
    tui.type('\x02b');
    await until('open', () => tui.lines()[0].startsWith(' spaces'));
    tui.type('\x02b');
    await until('the rail', () => tui.lines()[0].startsWith('1 '));
    tui.type('\x02d'); // d leaves as q does
    expect(await tui.proc.exited).toBe(0);
    await Bun.sleep(100);
    expect(tui.term.buffer.active.type).toBe('normal'); // the alternate screen is left
    expect(tui.cursorShown()).toBe(true);
    expect(tui.term.modes).toMatchObject({ bracketedPasteMode: false, mouseTrackingMode: 'none', applicationCursorKeysMode: false, sendFocusMode: false });
    expect(tui.raw().endsWith('\x1b[?1049l\x1b[?25h')).toBe(true);
    expect(tui.screen().trim()).toBe(''); // nothing left behind
    const panes = await hostPanes();
    expect(panes.map((p) => p.name).filter(Boolean).sort()).toEqual(['api', 'legacy', 'web']);
    expect(panes.every((p) => p.attached === 0)).toBe(true);
    // and they still run: the server's way of typing (not the TUI's) gets an answer
    await c.call('prompt', { pane: pane.web, text: 'echo still-$((40+2))' });
    await until('web still answers', async () => (await read(pane.web)).includes('still-42'));
  }, 60_000);

  test('starting again: plain shiftboss, the fold remembered, the 256 colours still blue; a killed view still restores the terminal', async () => {
    tui = startTui(api!.port!, [], { env: { COLORTERM: '' } }); // plain `shiftboss` at a terminal opens it too
    await until('the rail, as it was left', () => /^1 [●○·]│ {3}1 {7}api /.test(tui.lines()[0]));
    expect(tui.term.buffer.active.type).toBe('alternate');
    const tab = tui.cell(7, 0), rule = tui.cell(3, 5), back = tui.cell(60, 12);
    expect([tab.isBgPalette() && tab.getBgColor(), tab.isFgPalette() && tab.getFgColor()]).toEqual([75, 233]); // the nearest of the 256 colours
    expect([rule.getChars(), rule.isFgPalette() && rule.getFgColor()]).toEqual(['│', 60]); // the rule stays a blue, not a grey
    expect([back.isBgPalette() && back.getBgColor(), back.isFgPalette() && back.getFgColor()]).toEqual([233, 255]); // and its own background
    tui.type('\x02b');
    await until('open', () => tui.lines()[0].startsWith(' spaces'));
    tui.type('echo again-$((1+2))\r');
    await until('the shell to answer', async () => (await read(shells[0])).includes('again-3'));
    await tui.shows('again-3');
    tui.proc.kill('SIGTERM');
    expect(await tui.proc.exited).toBe(143);
    await Bun.sleep(100);
    expect(tui.term.buffer.active.type).toBe('normal');
    expect(tui.cursorShown()).toBe(true);
    expect(tui.term.modes).toMatchObject({ bracketedPasteMode: false, mouseTrackingMode: 'none' });
    // A terminal that speaks the kitty keyboard protocol: the program's question is answered with its flags, and
    // the flags it then asks for are set on the outer terminal while it has the focus, and taken back after.
    tui = startTui(api!.port!, ['tui'], { kitty: true });
    await until('the shell attached', async () => (await attached())[shells[0]] === 1);
    await Bun.sleep(300);
    tui.type("printf '\\033[>5u\\033[>4;2m\\033[?u'\r");
    await until('the answer with the flags in force', async () => (await read(shells[0])).includes('^[[?5u'));
    await until('the flags mirrored', () => tui.raw().includes('\x1b[>5u') && tui.raw().includes('\x1b[>4;2m'));
    tui.type('\x1b[98;5u'); // the prefix as this terminal now sends it
    await until('a plain keyboard for the TUI\'s own keys', () => tui.raw().lastIndexOf('\x1b[<u') > tui.raw().lastIndexOf('\x1b[>5u'));
    tui.type('\x1b');
    await until('mirrored again', () => tui.raw().lastIndexOf('\x1b[>5u') > tui.raw().lastIndexOf('\x1b[<u'));
    tui.proc.kill('SIGHUP');
    expect(await tui.proc.exited).toBe(129);
    expect(tui.raw().endsWith('\x1b[?1049l\x1b[?25h')).toBe(true);
    expect(tui.raw().lastIndexOf('\x1b[<u')).toBeGreaterThan(tui.raw().lastIndexOf('\x1b[>5u')); // the keyboard protocol is undone
    expect(tui.raw().lastIndexOf('\x1b[>4;0m')).toBeGreaterThan(tui.raw().lastIndexOf('\x1b[>4;2m'));
    expect((await hostPanes()).length).toBe(5);
  }, 120_000);

  test('the prefix is a setting: with "ctrl+\\" the corner and the keys say so, and Ctrl+b is typed into the pane', async () => {
    tui = startTui(api!.port!, ['tui'], { env: { SHIFTBOSS_TUI_PREFIX: 'ctrl+\\' } });
    await until('the shell attached', async () => (await attached())[shells[0]] === 1);
    await tui.shows('$');
    tui.type('\x15\x02'); // Ctrl+b is not the prefix now: the shell gets it
    await until('Ctrl+b in the pane', async () => /\$ \^B$/.test((await read(shells[0])).trimEnd()));
    tui.type('\x15\x1c');
    await tui.shows(' PREFIX  esc cancel  Ctrl+\\ send prefix');
    tui.type('?');
    await tui.shows('│keybinds ');
    await tui.shows(/ctrl\+\\ +prefix mode/);
    expect(tui.screen().toLowerCase()).not.toContain('ctrl+b');
    tui.type('\x1b');
    await until('the keys closed', () => !tui.screen().includes('│keybinds '));
    tui.type('\x1cq');
    expect(await tui.proc.exited).toBe(0);
  }, 60_000);

  test('the cursor as a cell (Windows, or SHIFTBOSS_TUI_CURSOR=cell): drawn inverted in the frame; the terminal\'s own is never shown or moved', async () => {
    tui = startTui(api!.port!, ['tui'], { env: { SHIFTBOSS_TUI_CURSOR: 'cell' } });
    await until('the shell attached', async () => (await attached())[shells[0]] === 1);
    tui.type('\x15echo cell-$((2+2))\r');
    await until('the answer', async () => (await read(shells[0])).includes('cell-4'));
    await tui.shows('cell-4');
    const prompt = await until('the prompt after it', () => { const l = tui.lines(); let y = l.length - 1; while (y >= 0 && !/^│?\$$/.test(l[y].slice(SIDE - 1))) y--; return y >= 0 ? y : null; });
    await until('the cell after the prompt inverted', () => !!tui.cell(SIDE + 2, prompt).isInverse());
    expect(tui.raw().slice(tui.raw().indexOf('\x1b[?1049h'))).not.toContain('\x1b[?25h'); // hidden from the start, never shown again
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
  }, 60_000);

  test('when the last pane closes while the view is open, a new shell opens by itself; when that fails, a note says why', async () => {
    tui = startTui(api!.port!);
    await until('the shell attached', async () => (await attached())[shells[0]] === 1);
    posts.length = 0;
    for (const p of await hostPanes()) await c.call('close', { pane: p.pane_id });
    await until('the request for a shell', () => shellAsks().length === 1, 15_000);
    expect(shellAsks()[0]).toEqual({ path: '/api/terminal/shell', body: { cwd: work, newWorkspace: true, cols: 86, rows: 21 }, headers: owner });
    await until('the new shell, alone', async () => (await hostPanes()).length === 1 && tui.main()[1] === '$' && tui.main()[0] === tabRow(1));
    expect(tui.side().some((l) => / [●○] work · /.test(l))).toBe(false); // no session left: nothing under agents
    tui.type('echo fresh-$((2+2))\r');
    await until('it is ready to type in', async () => (await read(shells[shells.length - 1])).includes('fresh-4'));
    // a server from before this call existed: the screen stays empty, and the corner says why
    oldServer = true;
    await c.call('close', { pane: shells[shells.length - 1] });
    await tui.shows('No terminal was opened: This needs a newer ShiftBoss server.', 15_000);
    expect(tui.main()[0]).toBe(tabRow()); // the tab row is still there, with +
    expect(tui.side()[0]).toBe(' spaces                  │');
    expect((await hostPanes()).length).toBe(0);
    oldServer = false;
    // the + still works once the server can: one field, Enter
    await tui.clickOn('+', SIDE);
    await tui.shows('│new tab');
    tui.type('\r');
    await until('a shell again', async () => (await hostPanes()).length === 1 && tui.main()[1] === '$');
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
  }, 60_000);

  test('opening on an empty terminal: the tabs of last time come back first; the view opens a shell of its own only when there are none', async () => {
    for (const p of await hostPanes()) await c.call('close', { pane: p.pane_id });
    await until('an empty terminal', async () => (await hostPanes()).length === 0);
    posts.length = 0;
    // the server brings two panes back (it starts the host, which restores them) and says so
    restore = async () => { await spawnPane('back-one'); await spawnPane('back-two'); return 2; };
    tui = startTui(api!.port!);
    await until('they are on screen', () => ['back-one', 'back-two'].every((n) => tui.side().some((l) => l.startsWith(`   ${n} `))) && tui.main()[0] === tabRow('back-one', 'back-two'));
    await Bun.sleep(1500);
    expect(asked()).toEqual(['/api/terminal/restore']); // asked once, as the owner; no shell of its own
    expect(posts.find((p) => p.path === '/api/terminal/restore')!.headers).toEqual(owner);
    // they close while the view is open: the terminal is found empty again, so it asks again; nothing comes back, and it opens a shell
    restore = () => 0;
    for (const p of await hostPanes()) await c.call('close', { pane: p.pane_id });
    await until('a shell of its own', () => shellAsks().length === 1, 15_000);
    expect(asked()).toEqual(['/api/terminal/restore', '/api/terminal/restore', '/api/terminal/shell']);
    await until('the shell, alone', async () => (await hostPanes()).length === 1 && tui.main()[1] === '$');
    // the server says tabs are coming and none does: after a few seconds the view opens a shell after all
    restore = () => 3;
    await c.call('close', { pane: shells[shells.length - 1] });
    await until('asked again', () => posts.filter((p) => p.path === '/api/terminal/restore').length === 3, 15_000);
    await Bun.sleep(2000);
    expect(shellAsks().length).toBe(1); // it waits for them first
    expect(tui.screen()).toContain('opening a terminal…');
    await until('a shell after all', () => shellAsks().length === 2, 15_000);
    await until('the shell, alone', async () => (await hostPanes()).length === 1 && tui.main()[1] === '$');
    restore = () => 0;
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
  }, 90_000);

  test('never an empty main area while sessions are coming over: the view opens its shell at once, and they arrive beside it', async () => {
    for (const p of await hostPanes()) await c.call('close', { pane: p.pane_id });
    await until('an empty terminal', async () => (await hostPanes()).length === 0);
    const before = new Map(others);
    others.clear();
    others.set('slow', null); // free to come, and the move takes its time
    others.set('later', null);
    moveMs = 4000;
    posts.length = 0;
    try {
      tui = startTui(api!.port!);
      await until('a shell of its own', () => shellAsks().length === 1, 3000); // long before the move is done
      expect(others.has('slow')).toBe(true); // nothing has come over yet
      expect(asked()).toEqual(['/api/terminal/restore', '/api/terminal/shell']); // right after the answer that there is nothing to bring back
      await until('the shell on screen, with the keyboard', () => tui.main()[1] === '$' && tui.cursorShown());
      tui.type('echo here-$((1+1))\r');
      await tui.shows('here-2');
      // meanwhile the ones on their way are listed, quiet: one is moving, the other's turn comes
      await until('one moving, one next', () => tui.side()[nameRow('slow') - 1] === ' ○ moving now · other te…│' && tui.side()[nameRow('later') - 1] === ' ○ next · other terminal │');
      expect(tui.screen().match(/moving now/g)!.length).toBe(1);
      expect(moveAsks().length).toBe(1);
      // they arrive: entries like any other, in tabs of their own; the owner stays in the shell
      await until('both are here', () => stateOf('slow') === 'idle' && stateOf('later') === 'idle', 15_000);
      await tui.shows('│ 2 sessions came over │');
      expect(tui.main()[1]).toBe('$ echo here-$((1+1))');
      expect(tui.screen()).not.toMatch(/moving now|next · other|other terminal/); // nobody is on the way any more
      expect(shellAsks().length).toBe(1);
      tui.type('\x02q');
      expect(await tui.proc.exited).toBe(0);
    } finally {
      moveMs = 700;
      for (const n of ['slow', 'later']) { if (pane[n]) await c.call('close', { pane: pane[n] }).catch(() => {}); delete pane[n]; }
      others.clear();
      for (const [k, v] of before) others.set(k, v);
    }
    await until('the shell alone again', async () => (await hostPanes()).length === 1);
  }, 60_000);

  test('the trace, when a file is named for it: where the time goes, and nothing that was typed or shown; a frame is one write the terminal shows in one go', async () => {
    const file = join(base, 'trace.log');
    tui = startTui(api!.port!, ['tui'], { env: { SHIFTBOSS_TUI_TRACE: file } });
    await until('the shell attached', async () => (await attached())[shells[shells.length - 1]] === 1);
    await until('its prompt', () => tui.main().some((l) => l.startsWith('$')));
    tui.type('echo hunter2-$((20+1))\r');
    await tui.shows('hunter2-21');
    tui.click(60, 10);
    tui.type('\x02b');
    await until('the rail', () => tui.lines()[0].startsWith('1 '));
    tui.type('\x02b');
    await until('open', () => tui.lines()[0].startsWith(' spaces'));
    tui.type('\x1b[<0;4'); // half a report and nothing more: given up on after a while, never typed
    await Bun.sleep(900);
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
    const text = readFileSync(file, 'utf8');
    const rows = text.trimEnd().split('\n');
    for (const l of rows) expect(l).toMatch(/^ *\d+\.\d [A-Za-z0-9:/._-]+( [a-z_]+=[A-Za-z0-9:/._-]+)*$/); // a time, a kind, name=value
    const kinds = new Set(rows.map((l) => l.trim().split(' ')[1]));
    for (const k of ['start', 'screen', 'in', 'timeout', 'gave-up', 'frame', 'list', 'attach', 'api:GET/api/snapshot', 'summary']) expect([k, kinds.has(k)]).toEqual([k, true]);
    // what came in: sizes and kinds; the half report was dropped, and said so
    expect(rows.some((l) => / in bytes=\d+ tokens=\d+ text=1 pending=0$/.test(l))).toBe(true);
    expect(rows.some((l) => / in bytes=\d+ tokens=\d+ .*\bmouse=2 .*\bpress=1 release=1 pending=0$/.test(l))).toBe(true); // (the click may share its chunk with the keys after it)
    expect(rows.some((l) => / gave-up bytes=0 tokens=0 pending=0 dropped=1$/.test(l))).toBe(true);
    // a frame: how long it took to make, how long it waited, how long the terminal took, and how long after what the owner did
    expect(rows.some((l) => / frame build=[\d.]+ wait=[\d.]+ drain=[\d.]+ bytes=\d+ cells=\d+ input=[\d.]+$/.test(l))).toBe(true);
    for (const of of ['frame.build', 'frame.wait', 'frame.drain', 'frame.input', 'list.ms', 'attach.ms', 'api:GET/api/snapshot.ms']) expect([of, rows.some((l) => new RegExp(` summary of=${of.replace(/[.]/g, '\\.')} n=\\d+ median_ms=[\\d.]+ worst_ms=[\\d.]+$`).test(l))]).toEqual([of, true]);
    // nothing typed, nothing a pane showed, no name and no folder
    expect(text).not.toMatch(/hunter2|echo|\$\(\(|;4/);
    for (const secret of [work, base, 'work', shells[shells.length - 1]]) expect(text.includes(secret)).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await read(shells[shells.length - 1])).not.toMatch(/\[<0|\^\[/); // and the half report did not reach the pane
    // the screen side of the same run: the terminal is taken with rows that do not wrap and given back with wrapping on;
    // every frame's cells, its hidden cursor and the cursor's return are inside the marks that show it in one go
    const raw = tui.raw();
    expect(raw.startsWith('\x1b[?1049h\x1b[0m\x1b[2J\x1b[H\x1b[?1016l\x1b[?1015l\x1b[?1006l\x1b[?1005l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?9l\x1b[?7l')).toBe(true);
    expect(raw.endsWith('\x1b[?7h\x1b[0m\x1b[?1049l\x1b[?25h')).toBe(true);
    expect(tui.term.modes).toMatchObject({ wraparoundMode: true, mouseTrackingMode: 'none' });
    const frames = raw.split('\x1b[?2026h').slice(1).map((f) => f.split('\x1b[?2026l'));
    expect(frames.length).toBeGreaterThan(3);
    expect(frames.every((f) => f.length === 2)).toBe(true); // each begun frame ends
    const outside = raw.split('\x1b[?2026h').map((f, i) => (i === 0 ? f : f.split('\x1b[?2026l')[1] ?? '')).join('');
    expect(outside).not.toMatch(/\x1b\[\d+;\d+H[^\x1b]/); // no cell is written outside a frame
    expect(outside.slice(0, -30)).not.toContain('\x1b[?25l'); // the cursor is never hidden for a frame before that frame begins
  }, 120_000);

  test('the host stops and starts again while the view is open: the view connects again by itself, to the same panes, arranged as they were', async () => {
    tui = startTui(api!.port!);
    await until('the shell attached', async () => (await attached())[shells[shells.length - 1]] === 1);
    posts.length = 0;
    tui.type('\x02v'); // two panes, the border moved: an arrangement made by hand
    await until('the split', () => shellAsks().length === 1);
    await boxes([26, 1], [69, 1]);
    tui.type('\x02rll\r');
    await boxes([26, 1], [77, 1]);
    const [left, right] = [shells[shells.length - 2], shells[shells.length - 1]];
    await sizes({ [left]: '49x19', [right]: '33x19' });
    tui.type('echo before-$((1+1))\r');
    await until('typed into the right one', async () => (await read(right)).includes('before-2'));
    const ids = (await hostPanes()).map((p) => p.pane_id).sort();
    const tabs = (await hostTabs()).map((t) => t.tab_id);
    await until('the layout written', () => existsSync(join(dir, 'layout.json')) && readFileSync(join(dir, 'layout.json'), 'utf8').includes(right));
    // the server's part when asked to bring the tabs back: it starts the host, which restores them with their ids
    restore = async () => {
      hostProc = Bun.spawn([process.execPath, join(ROOT, 'server', 'terminal', 'builtin', 'host.ts'), dir], { stdout: 'ignore', stderr: 'ignore' });
      c = await until('the next host', () => openHost(dir));
      return (await until('its panes', async () => { const p = await hostPanes(); return p.length ? p : null; })).length;
    };
    posts.length = 0;
    const old = hostProc!;
    await c.call('stop', { force: true }); // every connection is ended, the view's too
    await old.exited;
    expect(tui.proc.exitCode).toBeNull(); // the view did not end
    await until('the view asked for the tabs of last time', () => posts.some((p) => p.path === '/api/terminal/restore'), 20_000);
    await until('the next host has them', async () => (await hostPanes().catch(() => [])).length === ids.length, 20_000); // (the screen may still show the frame from before the stop)
    await boxes([26, 1], [77, 1]); // the same two panes, the border where it was
    expect((await hostPanes()).map((p) => p.pane_id).sort()).toEqual(ids);
    expect((await hostTabs()).map((t) => t.tab_id)).toEqual(tabs);
    await blueBox(77, 1); // and the focus where it was
    await until('both attached again', async () => { const a = await attached(); return a[left] === 1 && a[right] === 1; });
    tui.type('echo after-$((2+2))\r');
    await until('typing reaches the same pane of the next host', async () => (await read(right)).includes('after-4'));
    expect(await read(left)).not.toContain('after-');
    expect(asked()).toEqual(['/api/terminal/restore']); // no shell of its own
    expect(tui.screen()).not.toMatch(/disconnected|closed the connection/);
    restore = () => 0;
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
  }, 90_000);

  test('`shiftboss terminal move` ends in the view: at a terminal, when a session moved', async () => {
    others.set('reports', null); // free to move; billing still waits
    const before = posts.length;
    tui = startTui(api!.port!, ['terminal', 'move', '--all']);
    await tui.shows(' agents           grouped│', 20_000);
    expect(tui.term.buffer.active.type).toBe('alternate');
    const said = tui.raw().slice(0, tui.raw().indexOf('\x1b[?1049h')).replace(/\r/g, '');
    expect(said).toMatch(/billing +waiting: waiting on a permission prompt or a question\n/);
    expect(said).toMatch(/reports +moving\S+ moved\n/);
    expect(said).toContain('1 moved, 1 waiting, 0 failed.');
    expect(said).toContain("Opening ShiftBoss's terminal on them (shiftboss tui)");
    expect(posts.slice(before)[0].body).toEqual({ sessions: ['reports'] });
    await until('the moved session is there', () => tui.side().some((l) => l.startsWith('   reports ')));
    tui.type('\x02d');
    expect(await tui.proc.exited).toBe(0);
    expect(tui.term.buffer.active.type).toBe('normal');
  }, 120_000);

  test('`shiftboss terminal move` only prints: when nothing moved, with --no-tui, with --dry-run, and without a terminal', async () => {
    const run = async (args: string[]) => { const t = startTui(api!.port!, args); const code = await t.proc.exited; await Bun.sleep(50); return { code, out: t.raw().replace(/\r/g, ''), alt: t.raw().includes('\x1b[?1049h') }; };
    const nothing = await run(['terminal', 'move', '--all']); // only billing is left, and it waits
    expect(nothing).toMatchObject({ code: 0, alt: false });
    expect(nothing.out).toContain('0 moved, 1 waiting, 0 failed.');
    others.set('archive', null);
    const dry = await run(['terminal', 'move', '--all', '--dry-run']);
    expect(dry).toMatchObject({ code: 0, alt: false });
    expect(dry.out).toMatch(/archive +can move now/);
    const noTui = await run(['terminal', 'move', '--no-tui', 'archive']);
    expect(noTui).toMatchObject({ code: 0, alt: false });
    expect(noTui.out).toContain('1 moved, 0 waiting, 0 failed.');
    expect(noTui.out).not.toContain('Opening');
    others.set('notes', null);
    // not a terminal (async: the stand-in API lives in this process and must be able to answer)
    const piped = Bun.spawn([process.execPath, join(ROOT, 'cli', 'shiftboss.ts'), 'terminal', 'move', '--all'], { env: { ...process.env, SHIFTBOSS_DATA_DIR: base, SHIFTBOSS_PORT: String(api!.port), SHIFTBOSS_TERMINAL: 'builtin' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(piped.stdout).text();
    expect(await piped.exited).toBe(0);
    expect(out).toContain('1 moved, 1 waiting, 0 failed.');
    expect(out).not.toContain('\x1b[?1049h');
    expect(out).not.toContain('Opening');
  }, 60_000);

  test('without a terminal it says so and touches nothing; --help and plain shiftboss without a tty print usage', async () => {
    const run = (args: string[]) => Bun.spawnSync([process.execPath, join(ROOT, 'cli', 'shiftboss.ts'), ...args], { env: { ...process.env, SHIFTBOSS_DATA_DIR: base, SHIFTBOSS_PORT: String(api!.port), SHIFTBOSS_TERMINAL: 'builtin' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000 });
    const noTty = run(['tui']);
    expect(noTty.exitCode).toBe(2);
    expect(noTty.stderr.toString()).toBe('shiftboss tui needs a terminal.\n');
    expect(noTty.stdout.toString()).toBe('');
    const help = run(['tui', '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain('Ctrl+b first, then:');
    expect(help.stdout.toString()).toContain('"tuiPrefix": "ctrl+\\\\"');
    const bare = run([]);
    expect(bare.stdout.toString()).toContain('shiftboss: tell ShiftBoss what happened');
    expect(bare.stdout.toString()).toContain('shiftboss tui');
    expect(run(['--help']).stdout.toString()).toContain('shiftboss: tell ShiftBoss what happened');
    expect(existsSync(join(base, 'shiftboss.db'))).toBe(false); // none of this started a server in the temporary folder
  }, 60_000);
});

// ---------- a host that knows workspaces ----------

/**
 * The view against a stand-in for the newer terminal host: it speaks the host's protocol and the contract the view
 * codes against (workspaces in `list`, tabs numbered within their workspace, `cwd_now`, `workspace_rename`,
 * `workspace_close`, `tab_close`), and starts no program: a pane's screen is one line saying which pane it is.
 */
describe.skipIf(isWin)('shiftboss tui, with a host that knows workspaces', () => {
  const base2 = isWin ? '' : mkdtempSync(join(tmpdir(), 'hj-tui-ws-'));
  const dir2 = join(base2, 'terminal');
  const ws = [{ workspace_id: 'w1', number: 1, label: 'acme', custom: false }, { workspace_id: 'w2', number: 2, label: 'notes', custom: true }];
  const tabs = [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }, { tab_id: 't2', workspace_id: 'w1', number: 2, label: 'build' }, { tab_id: 't3', workspace_id: 'w2', number: 1, label: '' }];
  const pane = (pane_id: string, tab_id: string, o: Record<string, unknown> = {}) => ({ pane_id, tab_id, name: '', label: '', cwd: '/path/to/acme', cwd_now: '/path/to/acme/src', agent: 'shell', status: 'idle', session: null, title: '', focused: false, cols: 80, rows: 24, attached: 0, ...o });
  const panes = [pane('p1', 't1'), pane('p2', 't2', { name: 'api', label: 'api', agent: 'claude', status: 'working' }), pane('p3', 't3', { cwd: '/path/to/notes', cwd_now: '/path/to/notes' })];
  /** What the view asked the host to do, and what it asked the local API for. */
  const ops: any[] = [];
  const asks: any[] = [];
  let made = 0;
  /** The stand-in plays a host of 0.3.0: no workspaces in its list, and none of the operations that came with them. */
  let legacy = false;
  /** Revision 13: the last pane a script asked the view to show. */
  let showAsk: { pane_id: string; seq: number } | null = null;
  let server: Server | null = null;
  let api2: ReturnType<typeof Bun.serve> | null = null;
  let tui: ReturnType<typeof startTui>;
  const renumber = () => { ws.forEach((w, i) => { w.number = i + 1; tabs.filter((t) => t.workspace_id === w.workspace_id).forEach((t, k) => { t.number = k + 1; }); }); };
  const dropTab = (tab: string) => { for (let i = panes.length - 1; i >= 0; i--) if (panes[i].tab_id === tab) panes.splice(i, 1); tabs.splice(tabs.findIndex((t) => t.tab_id === tab), 1); };
  const current = () => { const y = tui.side().findIndex((_, i) => i >= 2 && tui.bg(3, i) === NAVY); return y >= 0 ? tui.side()[y].slice(3, 25).trimEnd() : null; };

  afterAll(() => { if (isWin) return; server?.close(); api2?.stop(true); rmSync(base2, { recursive: true, force: true }); });
  /** Take out where the view was left (stage 6, tui.json `where`), so it opens on the first workspace again. */
  const forgetWhere = () => { try { const f = join(base2, PREFS_FILE); const j = JSON.parse(readFileSync(f, 'utf8')); delete j.where; writeFileSync(f, JSON.stringify(j)); } catch { /* none yet */ } };

  test('the stand-in host and the stand-in for the local API', async () => {
    mkdirSync(dir2, { recursive: true, mode: 0o700 });
    const sock = join(dir2, 'host.sock'); // host.json says where it listens
    const handle = (m: any, send: (x: unknown) => void): unknown => {
      if (!['hello', 'list', 'read', 'resize', 'attach_resize', 'detach', 'focus'].includes(m.op)) ops.push(m);
      if (legacy && ['workspace_rename', 'workspace_close', 'tab_close'].includes(m.op)) throw new Error('unknown op ' + m.op);
      switch (m.op) {
        case 'hello': return { protocol: m.protocol, pid: process.pid }; // the protocol the client speaks
        case 'list': return legacy ? { tabs: tabs.map((t, i) => ({ tab_id: t.tab_id, number: i + 1, label: t.label })), panes } : { workspaces: ws, tabs, panes, ...(showAsk ? { show: showAsk } : {}) };
        case 'read': return { text: '' };
        case 'attach': send({ ev: 'data', b64: Buffer.from(`\x1b[H\x1b[2Jpane ${m.pane} here`).toString('base64') }); return {};
        case 'workspace_rename': { const w = ws.find((x) => x.workspace_id === m.workspace)!; w.label = m.label || 'acme'; w.custom = !!m.label; return {}; }
        case 'workspace_close': { for (const t of tabs.filter((x) => x.workspace_id === m.workspace).map((x) => x.tab_id)) dropTab(t); ws.splice(ws.findIndex((x) => x.workspace_id === m.workspace), 1); renumber(); return {}; }
        case 'tab_close': {
          const busy = panes.find((p) => p.tab_id === m.tab && p.status === 'working');
          if (busy && !m.force) throw Object.assign(new Error(`${busy.name} is working`), { code: 'working' });
          dropTab(m.tab); renumber(); return {};
        }
        case 'tab_rename': tabs.find((t) => t.tab_id === m.tab)!.label = m.label; return {};
        case 'close': { const p = panes.find((x) => x.pane_id === m.pane)!; panes.splice(panes.indexOf(p), 1); if (!panes.some((x) => x.tab_id === p.tab_id)) dropTab(p.tab_id); renumber(); return {}; }
        default: return {};
      }
    };
    server = createServer((s) => {
      const send = (x: unknown) => s.write(JSON.stringify(x) + '\n');
      // One JSON object per line, as the host's protocol has it.
      let buf = '';
      const one = (m: any) => {
        try { const result = handle(m, send); if (typeof m.id === 'number') send({ re: m.id, ok: true, result }); }
        catch (e) { if (typeof m.id === 'number') send({ re: m.id, ok: false, error: (e as Error).message, code: (e as any).code ?? 'error' }); }
      };
      s.on('data', (d) => { buf += d.toString(); let i: number; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) one(JSON.parse(line)); } });
      s.on('error', () => {});
    });
    await new Promise<void>((ok) => server!.listen(sock, ok));
    writeFileSync(join(dir2, 'host.json'), JSON.stringify({ pid: process.pid, socket: sock, token: 'stand-in', protocol: 1, started: 'stand-in-1' }), { mode: 0o600 });
    api2 = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/update') return Response.json({ supported: false });
        if (u.pathname === '/api/version') return Response.json({ version: PKG_VERSION, supervised: false }); // the same version as the view: nothing to start again
        if (u.pathname === '/api/snapshot') return Response.json({ sessions: [{ name: 'api', paneId: 'p2', status: 'working', contextPct: 30 }], tasks: [], needs: [] });
        if (u.pathname === '/api/terminal/shell' && req.method === 'POST') {
          const b = await req.json() as any;
          asks.push(b);
          // What the server does with the three things the view can mean: a pane in that tab, a tab in that workspace, a new workspace.
          let tab = b.tab as string | undefined, w = b.workspace as string | undefined;
          if (b.newWorkspace) { w = 'w' + (10 + ++made); ws.push({ workspace_id: w, number: ws.length + 1, label: folderName(b.cwd), custom: false }); }
          if (!tab) { tab = 't' + (10 + ++made); tabs.push({ tab_id: tab, workspace_id: w!, number: tabs.filter((t) => t.workspace_id === w).length + 1, label: b.name ?? '' }); }
          const p = pane('p' + (10 + ++made), tab, { cwd: b.cwd, cwd_now: b.cwd });
          panes.push(p);
          return Response.json({ pane_id: p.pane_id, tab_id: tab, workspace_id: tabs.find((t) => t.tab_id === tab)!.workspace_id });
        }
        return new Response('not found', { status: 404 });
      },
    });
  }, 60_000);

  test('spaces lists the workspaces, the tab row shows the tabs of the current one, agents the sessions of all', async () => {
    forgetWhere(); // stage 6: the view would open where it was left; these start from the first pane
    tui = startTui(api2!.port!, ['tui'], { env: { SHIFTBOSS_DATA_DIR: base2 } });
    await tui.shows('pane p1 here');
    expect(tui.lines().slice(0, 5)).toEqual([
      ' spaces                  │   1       build    +',
      '                         │pane p1 here',
      ' ● acme                  │',
      ' · notes                 │',
      BLANK,
    ]);
    expect(tui.lines().slice(ROW_FOOT, ROW_LIST + 3)).toEqual([
      ' new                 menu│',
      '─────────────────────────│',
      ' agents           grouped│',
      BLANK,
      ' ● acme · build          │',
      '   api                   │',
      BLANK,
    ]);
    expect(current()).toBe('acme');
    expect([tui.fg(1, 2), tui.fg(1, ROW_LIST)]).toEqual([HEX.yellow, HEX.yellow]); // a session in it is working: its mark says so, and the workspace's
    expect(asks.length).toBe(0); // there were panes: none was opened
    // a click on a workspace's row goes to it: its own tabs, numbered from 1
    tui.click(5, 3);
    await tui.shows('pane p3 here');
    expect(tui.main()[0]).toBe(tabRow(1));
    expect(current()).toBe('notes');
    // navigate mode: Up moves its cursor to the workspace above, Enter goes there; a digit goes straight there
    tui.type('\x02w');
    await tui.shows(' NAVIGATE ');
    await until('the cursor on notes', () => tui.bg(3, 3) === HEX.selectionBg);
    tui.type('\x1b[A');
    await until('the cursor on acme', () => tui.bg(3, 2) === HEX.selectionBg && tui.bg(3, 3) !== HEX.selectionBg);
    expect(current()).toBe('notes'); // only the cursor moved
    tui.type('\r');
    await tui.shows('pane p1 here');
    expect(current()).toBe('acme');
    expect(tui.screen()).not.toContain('NAVIGATE');
    tui.type('\x02w2');
    await tui.shows('pane p3 here');
    expect(current()).toBe('notes');
    tui.type('\x02w1');
    await tui.shows('pane p1 here');
    // a click on a session's entry goes to its workspace and its tab
    tui.click(5, 3);
    await tui.shows('pane p3 here');
    tui.click(5, ROW_LIST + 1);
    await tui.shows('pane p2 here');
    expect([current(), tui.bg(SIDE + 11, 0)]).toEqual(['acme', BLUE]);
    // tabs by number are the current workspace's
    tui.type('\x021');
    await tui.shows('pane p1 here');
  }, 90_000);

  test('a host older than revision 7 keeps the order: a dragged tab stays, the corner says why; a click on a tab still goes there', async () => {
    ops.length = 0;
    const t = tui.find(' build ', SIDE)!;
    tui.type(`\x1b[<0;${t.x + 3};1M\x1b[<32;${SIDE + 2};1M\x1b[<0;${SIDE + 2};1m`);
    await tui.shows('Reordering needs a newer ShiftBoss terminal host');
    expect(ops.some((m) => m.op === 'tab_move')).toBe(false);
  }, 60_000);

  test('a session whose pane the host calls a shell for a moment keeps its entry and its mark; one that stays a shell loses them', async () => {
    const api = panes.find((p) => p.pane_id === 'p2')!;
    const there = () => tui.side().some((l) => l.startsWith('   api ')) && tui.side()[2].startsWith(' ● acme');
    expect(there()).toBe(true);
    // a restart or a resume: "shell" for a second or two, then a session again. The entry and the workspace's mark never go
    let gaps = 0;
    const watch = async (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (!there()) gaps++; await Bun.sleep(50); } };
    api.agent = 'shell';
    await watch(1800);
    api.agent = 'claude';
    await watch(1500);
    expect(gaps).toBe(0);
    // Claude Code was left for good: after a moment the pane is a plain terminal, with no entry and no state
    api.agent = 'shell';
    await until('no entry, no mark', () => !tui.side().some((l) => l.startsWith('   api ')) && tui.side()[2] === ' · acme                  │', 15_000);
    api.agent = 'claude';
    await until('a session again', there);
  }, 90_000);

  test('notifications inside the view (a setting): a session that finished or needs you, in a card; prefix o or a click goes there; none for the tab on screen', async () => {
    const api = panes.find((p) => p.pane_id === 'p2')!;
    tui.type('\x02s');
    await tui.shows('│ settings');
    tui.type('lll'); // the toasts tab
    await tui.shows('│notification popups');
    tui.type('j\r\x1b'); // inside ShiftBoss
    await until('closed', () => !tui.screen().includes('│ settings'));
    expect(JSON.parse(readFileSync(join(base2, PREFS_FILE), 'utf8')).toasts).toBe('inside');
    tui.type('\x02w2'); // the other workspace: api's tab is not on screen
    await until('in notes', () => current() === 'notes');
    api.status = 'idle'; // it was working
    await tui.shows('│● api finished');
    await tui.shows('│  acme · build');
    const card = tui.find('│● api finished')!;
    expect([tui.fg(card.x + 1, card.y), tui.fg(card.x, card.y)]).toEqual([BLUE, HEX.overlay0]); // the dot, the quiet border
    tui.type('\x02o'); // to the pane it is about
    await until('in acme, on build', () => current() === 'acme' && !tui.screen().includes('api finished'));
    // the tab on screen: nothing is said
    api.status = 'working';
    await Bun.sleep(1500);
    api.status = 'blocked';
    await Bun.sleep(2500);
    expect(tui.screen()).not.toContain('needs attention');
    api.status = 'working';
    await Bun.sleep(1500); // the view lists once a second: it sees it working
    tui.type('\x02w2');
    await until('in notes', () => current() === 'notes');
    api.status = 'blocked';
    await tui.shows('│● api needs attention');
    const c2 = tui.find('│● api needs attention')!;
    expect(tui.fg(c2.x + 1, c2.y)).toBe(HEX.red);
    tui.click(c2.x + 5, c2.y); // a click on the card goes there too
    await until('in acme again', () => current() === 'acme' && !tui.screen().includes('needs attention'));
    api.status = 'working';
    tui.type('\x02slllk\r\x1b'); // off again
    await until('off', () => JSON.parse(readFileSync(join(base2, PREFS_FILE), 'utf8')).toasts === 'off' && !tui.screen().includes('│ settings'));
  }, 120_000);

  test('a new tab names the current workspace and the folder the person is in now; a split names the tab; a new workspace says so', async () => {
    tui.type('\x02c');
    await tui.shows('│ 3   '); // the next number in this workspace
    tui.type('\r');
    await until('the request', () => asks.length === 1);
    expect(asks[0]).toEqual({ cwd: '/path/to/acme/src', workspace: 'w1', cols: 86, rows: 21 }); // cwd_now, not the folder it started in
    await until('the new tab, current', () => tui.main()[0] === tabRow(1, 'build', 3) && tui.bg(SIDE + 21, 0) === BLUE);
    const tab = tabs[tabs.length - 1].tab_id;
    tui.type('\x02v');
    await until('the request', () => asks.length === 2);
    expect(asks[1]).toEqual({ cwd: '/path/to/acme/src', tab, cols: 41, rows: 19 }); // half of the pane area, inside its box
    await until('two boxes', () => tui.main()[1].startsWith('┌') && (tui.main()[1].match(/┌/g) ?? []).length === 2);
    tui.type('\x02N');
    await until('the request', () => asks.length === 3);
    expect(asks[2]).toEqual({ cwd: '/path/to/acme/src', newWorkspace: true, cols: 86, rows: 21 });
    await until('the new workspace, current, named after its folder', () => current() === 'src' && tui.main()[0] === tabRow(1));
    expect(tui.side().slice(2, 5)).toEqual([' ● acme                  │', ' · notes                 │', ' · src                   │']);
  }, 90_000);

  test('a workspace is renamed and closed through the host; the host refuses a tab whose session is working', async () => {
    ops.length = 0;
    tui.type('\x02W');
    await tui.shows('│rename workspace');
    await tui.shows('│ src  ');
    tui.type('\x03scratch\r');
    await until('the host was asked', () => ops.some((m) => m.op === 'workspace_rename'));
    expect(ops.find((m) => m.op === 'workspace_rename')).toMatchObject({ workspace: ws[2].workspace_id, label: 'scratch' });
    await until('its new name', () => current() === 'scratch');
    // from its row's menu: Close asks first
    tui.rightClick(5, 4);
    await tui.clickOn('│ Close      D');
    await tui.shows('Close workspace?'); // stage 6: the red box, with the workspace and its panes
    await tui.shows(/scratch — \d+ panes?/);
    tui.type('y');
    await until('the host was asked', () => ops.some((m) => m.op === 'workspace_close'));
    await until('gone', () => !tui.side().some((l) => l.includes('scratch')) && current() !== null);
    expect(ws.length).toBe(2);
    // a tab with a working session: the question, then the host's refusal in its own words
    tui.click(5, ROW_LIST + 1); // api, under agents
    await tui.shows('pane p2 here');
    tui.type('\x02X');
    await tui.shows('Close tab build? It ends its session.');
    tui.type('y');
    await tui.shows('Not closed: api is working');
    expect(ops.filter((m) => m.op === 'tab_close').map((m) => m.tab)).toEqual(['t2']);
    expect(ops.some((m) => m.op === 'close')).toBe(false); // the one operation, not pane by pane
    // a tab of plain terminals closes at once, through the same operation
    tui.type('\x023');
    await until('the third tab', () => tui.bg(SIDE + 21, 0) === BLUE);
    tui.type('\x02X');
    await until('closed', () => tui.main()[0] === tabRow(1, 'build'));
    expect(ops.filter((m) => m.op === 'tab_close').length).toBe(2);
    expect(ops.some((m) => m.op === 'input')).toBe(false); // nothing was typed into any pane for any of this
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
  }, 120_000);

  test('a host that sends no workspaces (0.3.0 and older) still shows: one workspace named after its first pane\'s folder; what it cannot do is said, or done another way', async () => {
    legacy = true;
    ops.length = 0; asks.length = 0;
    forgetWhere(); // stage 6: the view would open where it was left; these start from the first pane
    tui = startTui(api2!.port!, ['tui'], { env: { SHIFTBOSS_DATA_DIR: base2 } });
    await tui.shows('pane p1 here');
    // every tab in the one workspace, with the numbers the host gives; the workspace is the first pane's folder
    expect(tui.lines()[0]).toBe(' spaces                  │' + tabRow(1, 'build', 3));
    expect(tui.side().slice(2, 4)).toEqual([' ● src                   │', '                         │']);
    expect(tui.side().some((l) => l === ' ● src · build           │')).toBe(true);
    // its name cannot be changed with this host: the corner says what is needed
    tui.type('\x02W');
    await tui.shows('Renaming a workspace needs a newer ShiftBoss terminal host');
    expect(tui.screen()).not.toContain('│rename workspace');
    // a new tab names no workspace (the host has none): the server finds one by the folder
    tui.type('\x02c\r');
    await until('the request', () => asks.length === 1);
    expect(asks[0]).toEqual({ cwd: '/path/to/acme/src', cols: 86, rows: 21 });
    await until('the new tab', () => tui.main()[0] === tabRow(1, 'build', 3, 4));
    // closing a tab: the host does not know the one operation, so its panes are closed one by one
    tui.type('\x02X');
    await until('the tab closed', () => tui.main()[0] === tabRow(1, 'build', 3));
    expect(ops.filter((m) => m.op === 'tab_close' || m.op === 'close').map((m) => m.op)).toEqual(['tab_close', 'close']);
    // a tab with a session still asks first; the host's refusal of the pane is shown
    tui.type('\x022');
    await tui.shows('pane p2 here');
    tui.type('\x02X');
    await tui.shows('Close tab build? It ends its session.');
    tui.type('\x1b');
    await until('kept', () => !tui.screen().includes('│close tab'));
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
    legacy = false;
  }, 120_000);

  test('revision 13: a pane a script asked to show is shown, once; a split a script made sits where it asked', async () => {
    ops.length = 0;
    const first = panes[0];
    showAsk = { pane_id: first.pane_id, seq: 4 }; // an ask from before the view opened: not acted on
    forgetWhere();
    tui = startTui(api2!.port!, ['tui'], { env: { SHIFTBOSS_DATA_DIR: base2 } });
    await tui.shows(`pane ${first.pane_id} here`);
    // A script opens a tab with two terminals, the second asked to go under the first, and asks the view to show it.
    tabs.push({ tab_id: 't90', workspace_id: ws[0].workspace_id, number: 9, label: 'script' });
    panes.push(pane('p90', 't90'), pane('p91', 't90', { place: { beside: 'p90', dir: 'down' } }));
    showAsk = { pane_id: 'p91', seq: 5 };
    await tui.shows('pane p91 here');
    // one box over the other: two top corners in the same column
    const corners = () => tui.lines().flatMap((l, y) => [...l.matchAll(/┌/g)].map((m) => [m.index!, y]));
    await until('stacked', () => { const c = corners(); return c.length === 2 && c[0][0] === c[1][0] && c[0][1] < c[1][1]; });
    // The same ask again changes nothing: the owner moves on, and the view stays where they went.
    tui.type('\x02n');
    await until('another tab', () => !tui.screen().includes('pane p91 here') || tui.main()[0].length > 0);
    showAsk = { pane_id: 'p91', seq: 5 };
    await Bun.sleep(1500);
    expect(ops.some((m) => m.op === 'input')).toBe(false); // nothing typed into a pane for any of it
    tui.type('\x02q');
    expect(await tui.proc.exited).toBe(0);
    showAsk = null;
  }, 120_000);

});

describe('faint text under the view\'s own colours', () => {
  test('is mixed halfway into its background (VTE terminals do not dim an exact colour); inverse and unthemed cells keep SGR 2', async () => {
    const { Grid, DIM, INVERSE, RGB, DEFAULT, mixRgb, sgr } = await import('../server/terminal/tui/grid');
    const g = new Grid(3, 1);
    g.text(0, 0, 'abc', { fg: DEFAULT, bg: DEFAULT, at: DIM });
    g.at[1] |= INVERSE;
    const ink = RGB | 0xffffff, bg = RGB | 0x000000;
    g.base(ink, bg);
    expect(g.fg[0]).toBe(mixRgb(ink, bg, 0.5));
    expect(g.at[0] & DIM).toBe(0);
    expect(g.at[1] & DIM).toBe(DIM); // the cursor cell stays as drawn
    const plain = new Grid(1, 1);
    plain.text(0, 0, 'x', { fg: DEFAULT, bg: DEFAULT, at: DIM });
    expect(sgr(plain.fg[0], plain.bg[0], plain.at[0])).toContain(';2');
    expect(mixRgb(RGB | 0xff0000, RGB | 0x0000ff, 0.5)).toBe(RGB | 0x800080);
  });
});
