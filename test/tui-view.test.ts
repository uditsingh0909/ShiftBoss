// `shiftboss tui`, stage 3 (everything on screen): copy mode's motions and search, the mode bar, and the other pure
// rules added with it. The end-to-end runs are in test/tui.test.ts.
import { describe, expect, test } from 'bun:test';
import { findAll, firstNonBlank, lineEnd, type CopySource, pageLines, paragraphLine, pickMatch, wordMotion } from '../server/terminal/tui/copy';
import { dot, drawModeBar, drawRail, drawSearchBar, drawSide } from '../server/terminal/tui/draw';
import { parsePrefs } from '../server/terminal/tui/prefs';
import { choices, choose, current, drawSettings, openSettings, SECTIONS } from '../server/terminal/tui/settings';
import { drawGoto, type GotoRow, gotoMove, gotoRows, gotoSection, gotoSelected, gotoView } from '../server/terminal/tui/goto';
import { type HostList, type PaneState, readList } from '../server/terminal/tui/sidebar';
import { Emulator, urlAt } from '../server/terminal/tui/emu';
import { changes, COPIED_MS, safeWebUrl, windowTitle, drawCopied, drawNotice, NOTICE_MS, osc9, soundCommand, systemNotify } from '../server/terminal/tui/notify';
import { field } from '../server/terminal/tui/field';
import { DEFAULT, Grid, RGB } from '../server/terminal/tui/grid';
import { drawHelp, helpLines } from '../server/terminal/tui/help';
import { decodeKeys, type Key, prefixKnown } from '../server/terminal/tui/keys';
import { overlayGeometry, popupSize } from '../server/terminal/tui/layout';
import { buildKeymap, type Combo, comboLabel, DEFAULT_KEYMAP, filterHelp, hasDirect, helpGroups, labelOf, parseCombo, resolve } from '../server/terminal/tui/keymap';
import { nearest256, pickTheme, THEME_NAMES, themeName } from '../server/terminal/tui/theme';

const TH = pickTheme({ COLORTERM: 'truecolor' }, 'linux');

/** Lines of text as a pane would hold them, `cols` wide; a line starting with `\t` continues the one before (wrapped). */
function src(lines: string[], cols = 20): CopySource {
  const rows = lines.map((l) => (l.startsWith('\t') ? { text: l.slice(1), wrapped: true } : { text: l, wrapped: false }));
  return {
    cols, count: rows.length,
    cells: (i) => { const out: string[] = []; for (const ch of [...(rows[i]?.text ?? '')]) { out.push(ch); if (/[　-鿿]/.test(ch)) out.push(''); } while (out.length < cols) out.push(' '); return out.slice(0, cols); },
    wrapped: (i) => !!rows[i]?.wrapped,
  };
}

describe('copy mode: motions', () => {
  const s = src(['foo bar.baz  qux', '', '  indented line', 'last'], 20);
  test('w goes to the next word: a run of word characters or of punctuation; blank lines and line ends are passed over', () => {
    expect(wordMotion(s, { line: 0, col: 0 }, 'w')).toEqual({ line: 0, col: 4 });
    expect(wordMotion(s, { line: 0, col: 4 }, 'w')).toEqual({ line: 0, col: 7 }); // "."
    expect(wordMotion(s, { line: 0, col: 7 }, 'w')).toEqual({ line: 0, col: 8 });
    expect(wordMotion(s, { line: 0, col: 8 }, 'w')).toEqual({ line: 0, col: 13 });
    expect(wordMotion(s, { line: 0, col: 13 }, 'w')).toEqual({ line: 2, col: 2 });
  });
  test('W and B take anything that is not blank as one word', () => {
    expect(wordMotion(s, { line: 0, col: 4 }, 'W')).toEqual({ line: 0, col: 13 });
    expect(wordMotion(s, { line: 0, col: 13 }, 'B')).toEqual({ line: 0, col: 4 });
    expect(wordMotion(s, { line: 0, col: 4 }, 'E')).toEqual({ line: 0, col: 10 });
  });
  test('b goes to the start of this or the previous word, e to the end of this or the next', () => {
    expect(wordMotion(s, { line: 0, col: 10 }, 'b')).toEqual({ line: 0, col: 8 });
    expect(wordMotion(s, { line: 0, col: 8 }, 'b')).toEqual({ line: 0, col: 7 });
    expect(wordMotion(s, { line: 2, col: 2 }, 'b')).toEqual({ line: 0, col: 13 });
    expect(wordMotion(s, { line: 0, col: 0 }, 'e')).toEqual({ line: 0, col: 2 });
    expect(wordMotion(s, { line: 0, col: 2 }, 'e')).toEqual({ line: 0, col: 6 });
    expect(wordMotion(s, { line: 3, col: 3 }, 'e')).toEqual({ line: 3, col: 3 }); // nowhere to go
    expect(wordMotion(s, { line: 0, col: 0 }, 'b')).toEqual({ line: 0, col: 0 });
  });
  test('a line the terminal wrapped is one line for words', () => {
    const w = src(['abcde', '\tfgh ij'], 5);
    expect(wordMotion(w, { line: 0, col: 0 }, 'w')).toEqual({ line: 1, col: 4 }); // "abcdefgh" is one word
    expect(wordMotion(w, { line: 0, col: 0 }, 'e')).toEqual({ line: 1, col: 2 });
  });
  test('a wide character is one cell of text in two columns', () => {
    const w = src(['ab 漢字 cd'], 20);
    expect(wordMotion(w, { line: 0, col: 0 }, 'w')).toEqual({ line: 0, col: 3 });
    expect(wordMotion(w, { line: 0, col: 4 }, 'w')).toEqual({ line: 0, col: 8 }); // from the second half of 漢
  });
  test('the window of lines read grows until it finds the word', () => {
    const many = src(['first', ...Array(200).fill(''), 'far'], 10);
    expect(wordMotion(many, { line: 0, col: 0 }, 'w')).toEqual({ line: 201, col: 0 });
    expect(wordMotion(many, { line: 201, col: 0 }, 'b')).toEqual({ line: 0, col: 0 });
  });
  test('{ and } go to the previous and next blank line; ^ and $ to the first and last character', () => {
    expect(paragraphLine(s, 0, 1)).toBe(1);
    expect(paragraphLine(s, 3, -1)).toBe(1);
    expect(paragraphLine(s, 2, 1)).toBeNull();
    expect(firstNonBlank(s.cells(2))).toBe(2);
    expect(lineEnd(s.cells(2))).toBe(14);
    expect([firstNonBlank(s.cells(1)), lineEnd(s.cells(1))]).toEqual([0, 0]);
  });
  test('a page is the height less two, half a page half the height', () => {
    expect([pageLines(20, false), pageLines(20, true), pageLines(2, false), pageLines(1, true)]).toEqual([18, 10, 1, 1]);
  });
});

describe('copy mode: search', () => {
  const s = src(['Error one', 'no error here', 'ERROR three', 'abcde', '\tfgh'], 5 + 15);
  test('literal, and case does not count unless the query has a capital', () => {
    expect(findAll(s, 'error').map((m) => m.start)).toEqual([{ line: 0, col: 0 }, { line: 1, col: 3 }, { line: 2, col: 0 }]);
    expect(findAll(s, 'Error').map((m) => m.start)).toEqual([{ line: 0, col: 0 }]);
    expect(findAll(s, 'e.e')).toEqual([]); // not a pattern
    expect(findAll(s, '')).toEqual([]);
  });
  test('a match may run over a wrapped line', () => {
    const w = src(['abcde', '\tfgh'], 5);
    expect(findAll(w, 'def')).toEqual([{ start: { line: 0, col: 3 }, end: { line: 1, col: 0 } }]);
  });
  test('forward: the first match after the cursor, round to the first; backward: the last before it, round to the last', () => {
    const m = findAll(s, 'error');
    expect(pickMatch(m, { line: 0, col: 0 }, 1)).toBe(1);
    expect(pickMatch(m, { line: 2, col: 0 }, 1)).toBe(0);
    expect(pickMatch(m, { line: 2, col: 0 }, -1)).toBe(1);
    expect(pickMatch(m, { line: 0, col: 0 }, -1)).toBe(2);
    expect(pickMatch([], { line: 0, col: 0 }, 1)).toBeNull();
    // n from a match the cursor stands on goes on from its end
    expect(pickMatch(m, m[1].start, 1, m[1])).toBe(2);
  });
});

describe('the mode bar', () => {
  test('the mode on the accent, keys bold in the accent, words dim, on the bar colour; resize on mauve', () => {
    const g = new Grid(60, 3);
    drawModeBar(g, { x: 0, y: 0, w: 60, h: 3 }, TH, [{ text: ' PREFIX ', kind: 'mode' }, { text: ' ', kind: 'text' }, { text: 'esc', kind: 'key' }, { text: ' cancel', kind: 'text' }]);
    expect(g.toText()[2]).toBe(' PREFIX  esc cancel');
    expect([g.bg[2 * 60 + 1], g.fg[2 * 60 + 1], g.bg[2 * 60 + 9], g.fg[2 * 60 + 9], g.fg[2 * 60 + 13], g.bg[2 * 60 + 50]]).toEqual([TH.blue, TH.panelBg, TH.panelBg, TH.blue, TH.overlay0, TH.panelBg]);
    drawModeBar(g, { x: 0, y: 0, w: 60, h: 3 }, TH, [{ text: ' RESIZE ', kind: 'mode' }], { resize: true });
    expect(g.bg[2 * 60 + 1]).toBe(TH.mauve);
  });
  test('the search line: COPY, the direction, the field and what Enter and Esc do', () => {
    const g = new Grid(60, 1);
    const at = drawSearchBar(g, { x: 0, y: 0, w: 60, h: 1 }, TH, { back: false, text: 'needle', cursor: 6 });
    expect(g.toText()[0]).toBe(' COPY  /needle                      enter search  esc cancel');
    expect(at).toEqual({ x: 14, y: 0 });
    drawSearchBar(g, { x: 0, y: 0, w: 30, h: 1 }, TH, { back: true, text: 'x', cursor: 1 });
    expect(g.toText()[0].slice(0, 30).trimEnd()).toBe(' COPY  ?x');
  });
});

describe('Go to', () => {
  const list: HostList = {
    legacy: false,
    workspaces: [{ workspace_id: 'w1', number: 1, label: 'acme' }, { workspace_id: 'w2', number: 2, label: 'notes' }],
    tabs: [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }, { tab_id: 't2', workspace_id: 'w1', number: 2, label: 'build' }, { tab_id: 't3', workspace_id: 'w2', number: 1, label: '' }],
    panes: [
      { pane_id: 'p1', tab_id: 't1', name: 'api', label: 'api', cwd: '/w/acme', status: 'working', agent: 'claude' },
      { pane_id: 'p2', tab_id: 't2', name: '', label: '', cwd: '/w/acme', cwd_now: '/w/acme/web', status: 'unknown', agent: 'shell' },
      { pane_id: 'p3', tab_id: 't2', name: 'web', label: 'web', cwd: '/w/acme', status: 'blocked', agent: 'claude' },
      { pane_id: 'p4', tab_id: 't3', name: '', label: '', cwd: '/w/notes', status: 'unknown', agent: 'shell' },
    ],
  };
  const labels = (rows: GotoRow[]) => rows.map((r) => `${'  '.repeat(r.depth)}${r.label}`);
  test('every terminal under its workspace, labelled as the terminal app people come from labels them', () => {
    const rows = gotoRows(list, null, { query: '', filter: null, focus: 'p3' });
    expect(labels(rows)).toEqual(['acme', '  api', '  build · terminal · 1', '  build · web · 2', 'notes', '  notes']);
    expect(rows[3]).toMatchObject({ current: true, agent: 'claude', state: 'blocked', detail: 'acme / build / p3', meta: '/w/acme' });
    expect(rows[2]).toMatchObject({ agent: null, state: null, meta: '/w/acme/web' });
    expect(gotoSelected(rows, null)).toBe(1); // the first terminal
  });
  test('a search keeps what has every word, a filter the terminals in that state; a workspace whose name matches stays', () => {
    expect(labels(gotoRows(list, null, { query: 'web', filter: null, focus: null }))).toEqual(['acme', '  build · terminal · 1', '  build · web · 2']);
    expect(labels(gotoRows(list, null, { query: 'w/acme', filter: null, focus: null }))).toEqual(['acme', '  api', '  build · terminal · 1', '  build · web · 2']);
    expect(labels(gotoRows(list, null, { query: '', filter: 'blocked', focus: null }))).toEqual(['acme', '  build · web · 2']);
    expect(labels(gotoRows(list, null, { query: '', filter: 'done', focus: null }))).toEqual([]);
    expect(labels(gotoRows(list, null, { query: 'notes', filter: null, focus: null }))).toEqual(['notes', '  notes']);
  });
  test('moving: rows within the list; left and right go to the first terminal of the workspace before or after', () => {
    const rows = gotoRows(list, null, { query: '', filter: null, focus: null });
    expect(gotoMove(rows, null, -5)).toEqual({ kind: 'workspace', id: 'w1' });
    expect(gotoMove(rows, { kind: 'pane', id: 'p3' }, 8)).toEqual({ kind: 'pane', id: 'p4' });
    expect(gotoSection(rows, { kind: 'pane', id: 'p1' }, true)).toEqual({ kind: 'pane', id: 'p4' });
    expect(gotoSection(rows, { kind: 'pane', id: 'p4' }, false)).toEqual({ kind: 'pane', id: 'p1' });
  });
  test('drawn: Go to in the border, the search line and the count, the rows with tree lines, the picked one on the accent', () => {
    const g = new Grid(90, 16);
    const rows = gotoRows(list, null, { query: '', filter: null, focus: 'p1' });
    const v = gotoView();
    v.sel = { kind: 'pane', id: 'p1' };
    const r = drawGoto(g, { x: 0, y: 0, w: 90, h: 16 }, TH, rows, v);
    const t = g.toText();
    expect(t.slice(1, 15)).toEqual([
      '  ┌─ Go to ────────────────────────────────────────────────────────────────────────────┐',
      '  │ / search agents and terminals                                           4 terminals│',
      '  │────────────────────────────────────────────────────────────────────────────────────│',
      '  │ acme                                                                               │',
      '  │ ├─ ◆ ● api                                                  claude      working    │',
      '  │ ├─ · build · terminal · 1                                   terminal    shell      │',
      '  │ └─ ● build · web · 2                                        claude      blocked    │',
      '  │ notes                                                                              │',
      '  │ └─ · notes                                                  terminal    shell      │',
      '  │                                                                                    │',
      '  │ acme / 1 / p1                                                                      │',
      '  │ /w/acme                                                                            │',
      '  │ ↑↓/j/k rows · ←→ workspace · / search · a/b/w/i/d filter · enter open · esc close  │',
      '  └────────────────────────────────────────────────────────────────────────────────────┘',
    ]);
    expect([g.bg[5 * 90 + 10], g.fg[5 * 90 + 10]]).toEqual([TH.blue, TH.onBlue]);
    expect(r.hits.rows.map((x) => x.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(r.cursor).toBeNull();
    const empty = drawGoto(new Grid(90, 16), { x: 0, y: 0, w: 90, h: 16 }, TH, [], { ...gotoView(), search: true });
    expect(empty.cursor).toEqual({ x: 6, y: 2 });
  });
});

describe('navigate mode', () => {
  test('the cursor is on the selection colour in the sidebar, open or folded; the current workspace keeps the row colour', () => {
    const spaces = [{ id: 'w1', number: 1, label: 'acme', state: null, current: true }, { id: 'w2', number: 2, label: 'notes', state: null, current: false, selected: true }];
    const g = new Grid(26, 12);
    drawSide(g, { x: 0, y: 0, w: 26, h: 12 }, TH, { spaces, agents: [], order: 'grouped' });
    expect([g.bg[2 * 26 + 3], g.bg[3 * 26 + 3]]).toEqual([TH.activeRowBg, TH.selectionBg]);
    const r = new Grid(4, 12);
    drawRail(r, { x: 0, y: 0, w: 4, h: 12 }, TH, { spaces });
    expect([r.bg[0], r.bg[4]]).toEqual([TH.activeRowBg, TH.selectionBg]);
  });
});

describe('key bindings', () => {
  const ch = (c: string, o: Partial<Key> = {}): Key => ({ name: 'char', ch: c, ...o });
  test('written as the terminal app people come from writes them', () => {
    expect(parseCombo('prefix+shift+n')).toEqual({ prefix: true, key: 'n', ctrl: false, alt: false, shift: true });
    expect(parseCombo('prefix+minus')).toMatchObject({ prefix: true, key: '-' });
    expect(parseCombo('ctrl+alt+g')).toMatchObject({ prefix: false, key: 'g', ctrl: true, alt: true });
    expect(parseCombo('prefix+1..9')).toMatchObject({ key: '1..9', range: true });
    expect(parseCombo('prefix+shift+tab')).toMatchObject({ key: 'tab', shift: true });
    expect(parseCombo('cmd+k')).toEqual({ error: 'cmd is not a key this view can read' });
    expect(parseCombo('prefix+f13')).toEqual({ error: 'f13 is not a key' });
    expect(comboLabel(parseCombo('prefix+minus') as Combo)).toBe('prefix+minus');
  });
  test('the defaults are the terminal app\'s keys; 1..9 says which', () => {
    expect(resolve(DEFAULT_KEYMAP, ch('N'), true)).toEqual({ name: 'new-workspace' });
    expect(resolve(DEFAULT_KEYMAP, ch('n', { shift: true }), true)).toEqual({ name: 'new-workspace' });
    expect(resolve(DEFAULT_KEYMAP, ch('n'), true)).toEqual({ name: 'tab-next' });
    expect(resolve(DEFAULT_KEYMAP, ch('3'), true)).toEqual({ name: 'goto-tab', n: 3 });
    expect(resolve(DEFAULT_KEYMAP, ch('R'), true)).toEqual({ name: 'reload' });
    expect(resolve(DEFAULT_KEYMAP, ch('s'), true)).toEqual({ name: 'settings' });
    expect(resolve(DEFAULT_KEYMAP, ch('e'), true)).toEqual({ name: 'edit-scrollback' });
    expect(resolve(DEFAULT_KEYMAP, ch('o'), true)).toEqual({ name: 'open-toast' });
    expect(resolve(DEFAULT_KEYMAP, { name: 'tab', shift: true }, true)).toEqual({ name: 'pane-prev' });
    expect(resolve(DEFAULT_KEYMAP, ch('c'), false)).toBeNull(); // nothing works without the prefix by default
    expect(hasDirect(DEFAULT_KEYMAP)).toBe(false);
    expect(DEFAULT_KEYMAP.problems).toEqual([]);
  });
  test('the owner\'s bindings: one takes its key from a default, "" unbinds, keys with no prefix, commands of their own', () => {
    const m = buildKeymap({ new_tab: 'prefix+t', zoom: '', goto: ['prefix+g', 'ctrl+alt+g'], command: [{ key: 'prefix+n', command: 'lazygit', type: 'popup', description: 'git' }] });
    expect(m.problems).toEqual([]);
    expect(resolve(m, ch('t'), true)).toEqual({ name: 'new-tab' });
    expect(resolve(m, ch('c'), true)).toBeNull();
    expect(resolve(m, ch('z'), true)).toBeNull();
    expect(resolve(m, ch('g', { ctrl: true, alt: true }), false)).toEqual({ name: 'goto' });
    expect(resolve(m, ch('n'), true)).toEqual({ custom: 0 }); // the default (next tab) gave the key up
    expect(labelOf(m, 'tab-next')).toBe('unset');
    expect(hasDirect(m)).toBe(true);
    expect(m.custom[0]).toMatchObject({ command: 'lazygit', type: 'popup', label: 'prefix+n', description: 'git' });
  });
  test('what cannot be used is not, and says why', () => {
    const m = buildKeymap({ zoom: 'z', split_vertical: 'prefix+q', detach: 'prefix+q', nope: 'prefix+y', close_tab: 'prefix+hyper+x', command: [{ key: 'prefix+u' }] });
    expect(m.problems).toEqual([
      'tui.keys.nope: not an action',
      'tui.keys.close_tab: "prefix+hyper+x": hyper is not a modifier',
      'tui.keys.command[0]: needs a key and a command',
      'tui.keys.zoom: "z" needs the prefix or Ctrl or Alt',
      '"prefix+q" is bound twice (split_vertical); not used',
      '"prefix+q" is bound twice (detach); not used',
    ]);
    expect(resolve(m, ch('q'), true)).toBeNull();
    expect(resolve(m, ch('z'), false)).toBeNull();
    expect(buildKeymap('nonsense').problems).toEqual(['tui.keys must be an object']);
  });
  test('the keys screen: the live bindings in groups, "unset" where none, the owner\'s commands; the filter matches a key or its words', () => {
    const m = buildKeymap({ command: [{ key: 'prefix+alt+g', command: 'lazygit' }] });
    const groups = helpGroups(m, 'Ctrl+b');
    expect(groups.map((g) => g.group)).toEqual(['global', 'navigation', 'workspaces / tabs', 'panes', 'custom', 'state dots (sidebar and tabs)']);
    expect(groups.at(-1)!.rows.map((r) => r.key)).toEqual(['red ●', 'orange ●', 'teal ●', 'yellow ●', 'green ○', 'grey ·']); // T-102: the legend, worst first
    expect(groups[0].rows[0]).toEqual({ key: 'ctrl+b', what: 'prefix mode' });
    expect(groups[2].rows.find((r) => r.what === 'previous workspace')).toEqual({ key: 'unset', what: 'previous workspace' });
    expect(groups[4].rows).toEqual([{ key: 'prefix+alt+g', what: 'custom command' }]);
    expect(filterHelp(groups, 'SPLIT').flatMap((g) => g.rows.map((r) => r.what))).toEqual(['split vertical', 'split horizontal']);
    expect(filterHelp(groups, 'shift+x').flatMap((g) => g.rows.map((r) => r.what))).toEqual(['close tab']);
    expect(JSON.stringify(groups).toLowerCase()).not.toContain('herdr');
    const g = new Grid(80, 24);
    const lines = helpLines(groups);
    const r = drawHelp(g, { x: 0, y: 0, w: 80, h: 24 }, TH, lines, { filter: field(), search: false, scroll: 0 });
    const t = g.toText();
    expect(t[2]).toBe('  │keybinds                                                       esc close  │');
    expect(t[3]).toBe('  │ / press / to filter by command or shortcut                               │');
    expect(t[5].startsWith('  │ global')).toBe(true);
    expect(t[6]).toMatch(/^  │ ctrl\+b +prefix mode +▐│$/);
    expect(t[21]).toBe('  │ search / · scroll j/k/↑↓/pgup/pgdn · close esc/enter                     │');
    expect(r.hits.maxScroll).toBe(lines.length - 15);
    expect(r.cursor).toBeNull();
    const f = new Grid(80, 24);
    drawHelp(f, { x: 0, y: 0, w: 80, h: 24 }, TH, helpLines(filterHelp(groups, 'zzz')), { filter: field('zzz'), search: true, scroll: 0 });
    expect(f.toText()[5]).toMatch(/│ no matching keybinds/);
    expect(f.toText()[2]).toContain(' esc back ');
  });
});

describe('themes and the settings box', () => {
  test('the 18 looks of the terminal app people come from, after ShiftBoss\'s own; names as that app reads them', () => {
    expect(THEME_NAMES).toEqual(['shiftboss', 'catppuccin', 'catppuccin-latte', 'terminal', 'tokyo-night', 'tokyo-night-day', 'dracula', 'nord', 'gruvbox', 'gruvbox-light', 'one-dark', 'one-light', 'solarized', 'solarized-light', 'kanagawa', 'kanagawa-lotus', 'rose-pine', 'rose-pine-dawn', 'vesper']);
    expect([themeName('Tokyo Night'), themeName('latte'), themeName('rosepine_dawn'), themeName('nope'), themeName(3)]).toEqual(['tokyo-night', 'catppuccin-latte', 'rose-pine-dawn', null, null]);
  });
  test('a look: its colours, in true colour or the nearest of 256; it leaves the terminal\'s own background', () => {
    const t = pickTheme({ COLORTERM: 'truecolor' }, 'linux', { name: 'dracula' });
    expect([t.name, t.paints, t.bg, t.blue, t.panelBg, t.onBlue, t.mauve]).toEqual(['dracula', false, DEFAULT, RGB | 0xbd93f9, RGB | 0x282a36, RGB | 0x282a36, RGB | 0xff79c6]);
    expect(pickTheme({ TERM: 'xterm-256color' }, 'linux', { name: 'dracula' }).blue).toBe(nearest256(0xbd93f9));
    const term = pickTheme({ COLORTERM: 'truecolor' }, 'linux', { name: 'terminal' });
    expect([term.blue, term.panelBg, term.onBlue, term.activeRowBg, term.ink]).toEqual([4, DEFAULT, 8, 8, DEFAULT]); // the terminal's own 16 colours
    const own = pickTheme({ COLORTERM: 'truecolor' }, 'linux');
    expect([own.name, own.paints, own.blue]).toEqual(['shiftboss', true, RGB | 0x5b9dff]);
    expect(pickTheme({ TERM: 'linux' }, 'linux', { name: 'nord' }).depth).toBe('basic'); // only the basic colours: the basic look
  });
  test('the state marks as distinct symbols', () => {
    const t = pickTheme({ COLORTERM: 'truecolor' }, 'linux', { symbols: true });
    expect((['blocked', 'working', 'done', 'idle', null] as const).map((s) => dot(s, t).ch)).toEqual(['×', '◐', '✓', '○', '·']);
    expect((['blocked', 'working', 'done', 'idle', null] as const).map((s) => dot(s, TH).ch)).toEqual(['●', '●', '●', '○', '·']);
  });
  test('the choices of each tab, which one is in use, and taking one', () => {
    const s = { theme: 'nord', symbols: false, sound: true, toasts: 'off' as const };
    expect(choices('indicators')).toEqual(['color dots  ● ● ● ○ ·', 'distinct symbols  × ◐ ✓ ○ ·']);
    expect(choices('toasts')).toEqual(['off', 'inside ShiftBoss', 'via terminal', 'via system']);
    expect(SECTIONS.map((x) => current(x, s))).toEqual([7, 0, 0, 0]);
    expect(choose('sound', 1, s).sound).toBe(false);
    expect(choose('toasts', 2, s).toasts).toBe('terminal');
    expect(choose('theme', 6, s).theme).toBe('dracula');
    expect(JSON.stringify(SECTIONS.map(choices)).toLowerCase()).not.toContain('herdr');
  });
  test('drawn: settings, the tabs in a row, the choices with ▸ on the picked one and ✓ on the one in use, the buttons', () => {
    const g = new Grid(80, 24);
    const s = { theme: 'shiftboss', symbols: false, sound: true, toasts: 'off' as const };
    const v = openSettings(s);
    v.selected = 2;
    const h = drawSettings(g, { x: 0, y: 0, w: 80, h: 24 }, TH, v, s);
    const t = g.toText();
    expect(t[2]).toBe('  │ settings                                                                 │');
    expect(t[3]).toBe('  │ theme   indicators   sound   toasts                                      │');
    expect(t[6]).toBe('  │   shiftboss ✓                                                            │');
    expect(t[8]).toBe('  │ ▸ catppuccin-latte                                                       │');
    expect(t[20]).toBe('  │ ↑↓ select  tab section                                                   │');
    expect(t[21]).toBe('  │                          ↵ apply     esc close                           │');
    expect(h.tabs.map((x) => x.index)).toEqual([0, 1, 2, 3]);
    expect(g.bg[8 * 80 + 10]).toBe(TH.blue);
    const o = new Grid(80, 24);
    drawSettings(o, { x: 0, y: 0, w: 80, h: 24 }, TH, { section: 2, selected: 0, original: 'shiftboss' }, s);
    expect(o.toText().slice(6, 11).map((l) => l.slice(0, -1).trimEnd())).toEqual(['  │sound alerts', '  │play sounds when agents change state in background', '  │', '  │ ▸ on', '  │   off']);
  });
  test('the choices are kept in tui.json', () => {
    expect(parsePrefs(JSON.stringify({ side: 'open', theme: 'nord', symbols: true, sound: false, toasts: 'inside' }))).toEqual({ side: 'open', agents: 'grouped', theme: 'nord', symbols: true, sound: false, toasts: 'inside' });
    expect(parsePrefs(JSON.stringify({ theme: '../x', toasts: 'loud' }))).toEqual({ side: 'open', agents: 'grouped' });
  });
});

describe('notifications', () => {
  const a = (state: PaneState | null) => ({ pane: 'p1', tab: 't1', name: 'api', where: 'acme · build', state });
  test('a session that now needs you, or was working and is done or idle; the first look tells nothing', () => {
    expect(changes(new Map(), [a('blocked')])).toEqual([]);
    expect(changes(new Map([['p1', 'working']]), [a('blocked')])).toEqual([{ pane: 'p1', kind: 'attention', title: 'api needs attention', body: 'acme · build' }]);
    expect(changes(new Map([['p1', 'working']]), [a('done')])).toEqual([{ pane: 'p1', kind: 'finished', title: 'api finished', body: 'acme · build' }]);
    expect(changes(new Map([['p1', 'idle']]), [a('done')])).toEqual([]);
    expect(changes(new Map([['p1', 'blocked']]), [a('blocked')])).toEqual([]);
    expect([NOTICE_MS.attention, NOTICE_MS.finished, COPIED_MS]).toEqual([8000, 5000, 2000]);
  });
  test('through the terminal (OSC 9), or the system\'s own; no control characters get through', () => {
    const n = { pane: 'p1', kind: 'finished' as const, title: 'api\x1b]2;x finished', body: 'acme · build' };
    expect(osc9(n)).toBe('\x1b]9;api ]2;x finished: acme · build\x1b\\');
    expect(systemNotify(n, 'linux')).toEqual(['notify-send', '--app-name=ShiftBoss', '--', 'api ]2;x finished', 'acme · build']);
    expect(systemNotify(n, 'darwin')![0]).toBe('/usr/bin/osascript');
    expect(systemNotify(n, 'win32')).toBeNull();
  });
  test('the sound: the system\'s own where there is one, else the terminal bell', () => {
    expect(soundCommand('attention', 'darwin')).toEqual(['/usr/bin/afplay', '/System/Library/Sounds/Ping.aiff']);
    expect(soundCommand('finished', 'linux', () => true)).toEqual(['/usr/bin/paplay', '/usr/share/sounds/freedesktop/stereo/complete.oga']);
    expect(soundCommand('finished', 'linux', () => false)).toBeNull();
    expect(soundCommand('attention', 'win32')![0]).toBe('powershell.exe');
  });
  test('drawn: the card at the bottom right, the copied toast in a green box at the bottom in the middle', () => {
    const g = new Grid(60, 10);
    const r = drawNotice(g, { x: 0, y: 0, w: 60, h: 10 }, TH, { pane: 'p1', kind: 'attention', title: 'api needs attention', body: 'acme · build' });
    expect(r).toEqual({ x: 35, y: 6, w: 25, h: 4 });
    expect(g.toText().slice(6, 10)).toEqual(['                                   ┌───────────────────────┐', '                                   │● api needs attention  │', '                                   │  acme · build         │', '                                   └───────────────────────┘']);
    expect(g.fg[7 * 60 + 36]).toBe(TH.red);
    const c = new Grid(60, 5);
    drawCopied(c, { x: 0, y: 0, w: 60, h: 5 }, TH);
    expect(c.toText()[3]).toBe('                  │● copied to clipboard│');
    expect([c.fg[3 * 60 + 18], c.fg[3 * 60 + 19]]).toEqual([TH.green, TH.green]);
  });
});

describe('panes over the tab: commands of the owner\'s own and the editor on the scroll-back', () => {
  const main = { x: 26, y: 1, w: 86, h: 21 };
  test('a pane command covers the pane area; a popup is a box in the middle, half each way unless told, 6 x 4 at least', () => {
    expect(overlayGeometry(main, 'pane')).toEqual({ box: main, body: main, boxed: false });
    expect(overlayGeometry(main, 'popup')).toEqual({ box: { x: 47, y: 6, w: 43, h: 10 }, body: { x: 48, y: 7, w: 40, h: 8 }, boxed: true });
    expect(overlayGeometry(main, 'popup', { width: '80%', height: '8' })!.box).toEqual({ x: 35, y: 7, w: 68, h: 8 });
    expect(overlayGeometry(main, 'popup', { width: '2', height: '1' })!.box).toMatchObject({ w: 6, h: 4 });
    expect(overlayGeometry(main, 'popup', { width: '500', height: '500%' })!.box).toMatchObject({ w: 86, h: 21 });
    expect([popupSize('80%', 100), popupSize('12', 100), popupSize('x', 100), popupSize(undefined, 100)]).toEqual([80, 12, null, null]);
  });
  test('such a pane is in a tab of its own that the host marks: it is in none of the lists', () => {
    const l = readList({ workspaces: [{ workspace_id: 'w1', number: 1, label: 'acme' }], tabs: [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }, { tab_id: 't2', workspace_id: 'w1', number: 2, label: '', temp: true }], panes: [{ pane_id: 'p1', tab_id: 't1' }, { pane_id: 'p2', tab_id: 't2' }] });
    expect([l.tabs.map((t) => t.tab_id), l.panes.map((p) => p.pane_id), l.temp?.map((p) => p.pane_id)]).toEqual([['t1'], ['p1'], ['p2']]);
  });
  test('Ctrl+Alt with a key reads as both', () => {
    expect(decodeKeys({ t: 'seq', data: Uint8Array.of(0x1b, 0x07) })).toEqual([{ name: 'char', ch: 'g', ctrl: true, alt: true }]);
    expect(decodeKeys({ t: 'seq', data: Uint8Array.of(0x1b, 0x0d) })).toEqual([{ name: 'enter', alt: true }]);
  });
});

describe('links and the window title', () => {
  test('a web address in the text under a column, without the punctuation after it', () => {
    const cells = (s: string) => [...s];
    expect(urlAt(cells('see https://example.com/a-b. or'), 10)).toEqual({ uri: 'https://example.com/a-b', x0: 4, x1: 26 });
    expect(urlAt(cells('see https://example.com/a-b. or'), 27)).toBeNull();
    expect(urlAt(cells('(https://x.dev/a_(b)) end'), 3)).toEqual({ uri: 'https://x.dev/a_(b)', x0: 1, x1: 19 });
    expect(urlAt(cells('no link here'), 3)).toBeNull();
  });
  test('an OSC 8 link: its address, over all of its text', async () => {
    const e = new Emulator(40, 3);
    await e.writeAsync('ab \x1b]8;;https://example.org/x\x07link\x1b]8;;\x07 cd');
    expect(e.linkAt(e.top(0), 5)).toEqual({ uri: 'https://example.org/x', x0: 3, x1: 6 });
    expect(e.linkAt(e.top(0), 0)).toBeNull();
    e.dispose();
  });
  test('only web addresses are opened', () => {
    expect(['https://example.com/x', 'http://a.b', 'file:///etc/passwd', 'javascript:alert(1)', 'https://', 'https://x y'].map(safeWebUrl)).toEqual([true, true, false, false, false, false]);
  });
  test('the window title: the computer and the workspace by default; tokens; no control characters', () => {
    const v = { hostname: 'box', workspace: 'acme', tab: 'build', pane: 'api', terminal_title: 'vim\x07x' };
    expect(windowTitle('{hostname}: {workspace}', v)).toBe('box: acme');
    expect(windowTitle('{workspace} / {tab} / {pane} — {terminal_title} {nope}', v)).toBe('acme / build / api — vim x {nope}');
  });
});

describe('a prefix the view does not know', () => {
  test('is said, and Ctrl+b is used', () => {
    expect(['ctrl+b', 'C-b', 'ctrl+\\', 'Ctrl+Backslash', ''].map(prefixKnown)).toEqual([true, true, true, true, true]);
    expect(['ctrl+a', 'f12', 'esc'].map(prefixKnown)).toEqual([false, false, false]);
  });
});
