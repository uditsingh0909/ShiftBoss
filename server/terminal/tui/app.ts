// `shiftboss tui`: the built-in terminal full screen, in the terminal it was typed in. A sidebar (`spaces`: the
// workspaces, named after their folders; `agents`: every Claude Code session, wherever it is), the tab row of the
// current workspace, and its panes to the last row: one pane fills the area, two or more each get a box. There is
// no status line; a note shows for a few seconds in a small box in the corner. A right-click menu on a pane, a
// tab and a workspace, and a prefix key (Ctrl+b) for everything.
//
// The TUI is only a client of the terminal host: one control connection for the list, and one connection per
// visible pane (a connection is attached to one pane at a time). Quitting, a crash or a lost terminal leaves every
// session running.
//
// Safety, the same rule as `shiftboss attach`: the only bytes written into a pane are what the person at this
// keyboard typed, into the pane they focused (typeToFocused), what their mouse did on that pane's screen when its
// program asked for the mouse (the same door), plus the terminal's own answers to that pane's questions
// (terminalReply: cursor position, device attributes, keyboard flags), which every terminal gives and which are
// not keys. Nothing from the ShiftBoss server or another pane's output reaches `input`,
// and nothing a pane shows is sent anywhere, except text the owner selects with the mouse, which goes to the
// clipboard of the terminal they sit at. A new terminal is one call to the local API as the owner; so is bringing
// the other terminal's sessions over, which the view starts once when it opens. Neither types anything.
import { resolveLead } from '../../../shared/types';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataDir as installDataDir, resolvePort } from '../../../shared/port';
import { loadConfig } from '../../config';
import { NAME_RE, NAME_RULE } from '../../fleet';
import { ARRANGE_REVISION, HostConnection, pidAlive, readHostInfo, REPAINT_REVISION, TEMP_REVISION, VIEW_REVISION } from '../builtin/protocol';
import { swapPanes } from '../builtin/arrangement';
import { type BarPart, drawModeBar, drawSearchBar, dialogAt, type DialogHits, noDialog, drawCentered, drawConfirm, hoverRect, paintHover, drawMenu, drawNote, drawPaneBox, drawPrompt, drawRail, drawScrollBar, drawSide, drawTabRow, noSideHits, type SideHits, type TabRowHits } from './draw';
import { drawGoto, type GotoHits, gotoMove, gotoRows, gotoSection, gotoSelected, type GotoView, gotoView } from './goto';
import { type AgentNow, changes, clipboardLine, readClipboard, writeClipboard, safeWebUrl, windowTitle, COPIED_MS, drawCopied, drawNotice, MAX_QUEUED, type Notice, NOTICE_DELAY_MS, NOTICE_MS, osc9, soundCommand, systemNotify } from './notify';
import { findAll, firstNonBlank, lineEnd, type Match, pageLines, paragraphLine, pickMatch, wordMotion } from './copy';
import { Emulator, type LineMark } from './emu';
import { editKey, type Field, field } from './field';
import { BOLD, clip, DEFAULT, diff, Grid, INVERSE, type Rect, textWidth, UNDERLINE } from './grid';
import { type Command, decodeKeys, prefixKnown, InputParser, inputMessages, isEsc, prefixFrom, type Key, type PrefixKey, type Token, typedKey } from './keys';
import { clampSideWidth, computeLayout, inRect, overlayGeometry, type Layout, listStartAtRow, listStartAtThumb, listThumb, type PaneSlot, scrollAtRow, sideSplitAt, sideWidthAt } from './layout';
import { drawHelp, type HelpHits, helpLines, type HelpView } from './help';
import { buildKeymap, filterHelp, hasDirect, helpGroups, prefixKeyLabel, type Keymap, resolve } from './keymap';
import { firstItem, MAIN_MENU, menuFor, menuRowAt, type Menu, type MenuItem, type MenuState, placeMenu, stepItem, targetAt } from './menu';
import { desiredOuter, kittyReply, ModeTracker, MOUSE_ANY, OUTER_BASE, outerSeq, seedModes, type OuterModes, wantsMouse } from './modes';
import { encodeMouse, type PaneMouse, toPane, WHEEL_LINES, wheelKeys } from './mouse';
import { keepLayouts, loadPrefs, openingPane, savePrefs, type TuiPrefs, withLayout } from './prefs';
import { tuiSetting } from './tuiset';
import { closeQuestion } from './close';
import { fileKey, replaced, STALE_CHECK_MS, STALE_NOTE_MS, STALE_REPEAT_MS, staleLine, watchedProgram } from './stale';
import { copiedNote, edgeScrollLines, isDoubleClick, osc52, type Pos, rowSpan, selectedText, wordSpan } from './select';
import { agentRows, agentState, arrived, cameOverNote, type GitRow, holdAgents, readGitRow, type HostList, type HostPane, type HostTab, isPlain, type PaneState, moveResultNotes, type MoveResult, NO_LIST, otherSessions, paneName, plainWords, readList, shownName, type Snap, spaceRows, tabStates, tabsOf, tabText, workspaceOf, workspaceText } from './sidebar';
import { apiBase, ensureServer, ERASE_LINE, OWNER_HEADERS, transientLine } from './start';
import { choices, choose, drawSettings, openSettings, SECTIONS, type Settings, type SettingsHits, type SettingsView } from './settings';
import { customFor, lightBackground, pickTheme, readThemeConfig, type Theme, themeFor, themeName } from './theme';
import { inputFields, openTrace, type Trace, TRACE_ENV } from './trace';
import { type Divider, dividerAt, leaves, moveDivider, neighbour, parseTree, place, type PlaceHint, reconcile, resizePane, rowOf, type Side, type SplitDir, type Tree } from './tree';
import { MAIN, namedDir, namedRoot } from '../builtin/named';
import { FORCE_QUESTIONS, realGit, repoOf, worktreeParents } from '../../worktree';

/**
 * At most this often is the screen redrawn for what the panes print. What the owner does is drawn at once (a key
 * after the prefix, a click, a drag), and for a moment after they typed the panes' output is drawn sooner too, so
 * that what they type shows without the wait.
 */
const FRAME_MS = 16;
const FRAME_FAST_MS = 8;
const TYPING_MS = 250;
/**
 * A pane that only got wider or narrower (the sidebar folded, its edge dragged, a border moved) is drawn in its
 * new place at once and has its text laid out for the new width right after that frame, and while a drag goes on
 * at most this often: laying out a long history again takes longer than drawing a frame, and would hold back
 * every step of the drag.
 */
const REFLOW_MS = 60;
/**
 * How long a single ESC waits for the rest of a sequence before it counts as the Esc key. Longer while the view
 * has the mouse: every click begins with an ESC, a terminal may deliver the rest a little later (a split of 33 ms
 * is known from a Windows console), and an Esc typed into a pane by mistake interrupts what runs there.
 */
const ESC_WAIT_MS = 30;
const ESC_WAIT_MOUSE_MS = 60;
/** How long a sequence that has begun is waited for before what came of it is thrown away (it is never typed). */
const SEQ_WAIT_MS = 500;
/**
 * The outer terminal as the view takes it: any mouse reporting a program before it left on is turned off first
 * (in every form: a stale one would make the reports unreadable), and a row never wraps onto the next one, so a
 * character the terminal draws wider than expected is cut at the edge and cannot push a row out of place.
 */
const OUTER_START = '\x1b[?1049h\x1b[0m\x1b[2J\x1b[H\x1b[?1016l\x1b[?1015l\x1b[?1006l\x1b[?1005l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?9l\x1b[?7l';
const OUTER_END = '\x1b[?7h\x1b[0m\x1b[?1049l\x1b[?25h';
/** Stage 5: the terminal's light or dark look: reports on (2031), asked now (996), and its background colour (OSC 11). */
const SCHEME_ASK = '\x1b[?2031h\x1b[?996n\x1b]11;?\x1b\\';
const SCHEME_STOP = '\x1b[?2031l';
const LIST_MS = 1000;
/**
 * With a host of revision 11 the view is told when the list changes (`watch`, `changed`) and lists then; it still
 * lists by itself when it has not for this long, in case a change was missed.
 */
export const WATCHED_LIST_MS = 5000;
const SNAP_MS = 3000;
/** Stage 6: how often the view asks for the git rows (the server reads each folder at most this often). */
const GIT_MS = 1500;
/** Lines of text history a pane starts with (the host keeps 5000). */
const HISTORY_LINES = 3000;
/**
 * A host older than revision 5 undoes a size sent in the 60 ms after attach (its second resize): a size of ours
 * waits this long. A newer host keeps the newer size, so nothing waits.
 */
const ATTACH_SETTLE_MS = 150;
const HOST_KEEPS_SIZE = 5;
/** From this revision on a pane, a tab and a workspace keep their ids over a stop and a start of the host. */
const HOST_KEEPS_IDS = 5;
/** A pane that was a Claude Code session a moment ago is still shown as one for this long (see holdAgents). */
const AGENT_HOLD_MS = 3000;
/** How long the view waits for the tabs of last time to show up, once the server said they are coming, before it opens a shell of its own. */
const BACK_WAIT_MS = 6000;
/** At most this much typed into a pane that is still being attached is kept for it. */
const EARLY_BYTES = 4096;
/** How long a note stays in its corner. */
const NOTE_MS = 5000;
/** Two clicks on the same cell within this long are a double-click. */
/** Stage 6: a second press within this long, and at most one cell away, is a double-click (as the other app has it). */
const DOUBLE_CLICK_MS = 350;
/** Stage 6: a drag held past a pane's top or bottom scrolls one line this often. */
const EDGE_SCROLL_MS = 30;
/** Two presses on the sidebar's edge within this long put it back to its usual width. */
const EDGE_DOUBLE_MS = 350;
/** How far one key press moves a border in resize mode: this share of the pane area's width or height. */
const RESIZE_STEP = 0.05;
/** With a host older than revision 7: at most this many hidden panes are kept attached because their program asked for the mouse. */
const KEPT_HIDDEN = 6;
/**
 * With a host of revision 7 or newer: the panes of the last tabs looked at stay attached while hidden, their
 * emulators alive (at most this many, the most recently shown first), so going back to them draws at once from
 * memory, in colour, with nothing asked of the host or the program. The host is told they are hidden (`view`): it
 * then counts nobody as looking at them.
 */
export const KEPT_VIEWS = 12;

/**
 * Which hidden views stay attached: the live ones whose pane is still there, most recently shown first, up to
 * `max`. Pure, for the test.
 */
export function keptViews(hidden: { id: string; live: boolean; shownAt: number }[], panes: Set<string>, max: number): Set<string> {
  return new Set(hidden.filter((v) => v.live && panes.has(v.id)).sort((a, b) => b.shownAt - a.shownAt).slice(0, max).map((v) => v.id));
}

type Ui =
  | { mode: 'pass' }
  | { mode: 'prefix' }
  /** Copy mode (this.copy holds where its cursor is). */
  | { mode: 'copy' }
  | { mode: 'resize' }
  /** The keys screen (help.ts): its filter, whether the filter has the keys, how far it is scrolled. */
  | { mode: 'help'; v: HelpView }
  /** The settings box (settings.ts). */
  | { mode: 'settings'; v: SettingsView }
  /** Navigate mode: the workspace the cursor is on in the sidebar. */
  | { mode: 'navigate'; ws: string | null }
  /** Go to: every terminal of every workspace, searched and filtered (goto.ts). */
  | { mode: 'goto'; v: GotoView }
  /** The one-field box. `initial` is what the field held when it opened (a new tab's number), selected: typing replaces it. */
  | { mode: 'prompt'; what: 'new-tab' | 'rename-tab' | 'rename-pane' | 'rename-workspace'; id: string; title: string; value: Field; initial: string; error: string; busy: boolean }
  | { mode: 'confirm'; what: 'pane' | 'tab' | 'workspace' | 'worktree'; id: string; title: string; text: string; /** Stage 6: a workspace would go: the other app's red box. */ red?: boolean; /** Where No goes back to (navigate mode, when it was asked from there). */ back?: Ui; /** A worktree's remove: its folder, and which question this is (0 the first; 1 and 2 the two before a forced one). */ path?: string; step?: number }
  | { mode: 'menu'; menu: Menu; rect: Rect; sel: number };

interface PaneView {
  id: string;
  emu: Emulator;
  modes: ModeTracker;
  conn: HostConnection | null;
  cols: number; rows: number;
  /** The size the host was last told, and when the host is done resizing the pane after attach. */
  sent: string;
  settleAt: number;
  /** Lines scrolled back from the bottom. */
  scroll: number;
  lastBase: number;
  state: 'connecting' | 'live' | 'ended' | 'lost';
  error: string;
  gone: boolean;
  /** Output arrived since the selection in this pane was last checked against what it copied. */
  changed: boolean;
  /** What was typed into this pane while it was still being attached: sent, in order, once it is. */
  early: Uint8Array[];
  /** Kept attached while its tab is not shown (KEPT_VIEWS); when it was last shown. */
  hidden: boolean;
  shownAt: number;
}

/**
 * Text selected with the mouse in one pane, from the cell the drag started on to the one it is on now. Both ends
 * are marks on lines, so they stay on their text while the pane scrolls.
 */
/**
 * Copy mode: the pane it is on, its cursor (a mark on a line, so it stays on its text while the pane prints) and
 * column, how far the pane was scrolled back when it began (where it goes back to), the selection made with the keys
 * (from `anchor` to the cursor; whole lines for `V`), the search line while it is open, and the last search: what,
 * which way, what it found (lines as they were when found, `matchMark` following the first one), which one is current.
 */
interface CopyState {
  pane: string;
  cursor: LineMark; col: number;
  entry: number;
  sel: { kind: 'char'; anchor: LineMark; col: number } | { kind: 'line'; anchor: LineMark } | null;
  prompt: { dir: 1 | -1; field: Field } | null;
  query: string; dir: 1 | -1 | null;
  matches: Match[]; current: number | null;
  matchMark: LineMark | null; matchLine: number;
}

interface Selection { pane: string; anchor: LineMark; anchorCol: number; head: LineMark; headCol: number; /** Still being dragged. */ live: boolean; /** What was copied. */ text: string }

/** What the mouse is doing between a press and its release. */
type Drag =
  | { kind: 'select'; pane: string; mark: LineMark; col: number; /** Stage 6: started by a double-click: it grows a word at a time; the first word's columns. */ word?: [number, number] }
  /** Held down in a program that asked for the mouse. */
  | { kind: 'program'; pane: string; button: number }
  /** A pane's scroll bar, held. */
  | { kind: 'scrollbar'; pane: string }
  /** A border between two panes, held: `grab` is how far from the border's second cell it was taken. */
  | { kind: 'border'; divider: Divider; grab: number; moved: boolean }
  /** The sidebar's edge, held: the sidebar is as wide as where the pointer is. */
  | { kind: 'side-width' }
  /** The line between `spaces` and `agents`, held. */
  | { kind: 'side-split' }
  /** The scroll bar of one of the sidebar's lists, held: `grab` is the row of its thumb it was taken at. */
  | { kind: 'list'; which: 'spaces' | 'agents'; grab: number }
  /**
   * A tab or a workspace's row, held: a click when let go where it was pressed, a move to a new place in the order
   * once dragged (`to`: where it would go now, an index in the order without it; null while not moved).
   */
  | { kind: 'tab-move'; tab: string; x0: number; to: number | null }
  | { kind: 'space-move'; ws: string; y0: number; to: number | null };

/**
 * Where a dragged tab would be put in, as a place in `order` (the tabs in their order, the dragged one too) counted
 * before taking it out: before the first tab drawn whose middle is right of the pointer, else after the last one
 * drawn. `hits`: the tabs drawn, left to right.
 */
export function tabInsertAt(hits: { id: string; x0: number; x1: number }[], order: string[], x: number): number {
  if (!hits.length) return order.length;
  for (const h of hits) {
    const mid = h.x0 + Math.floor((h.x1 - h.x0 + 1) / 2);
    if (x < mid) return order.indexOf(h.id);
    if (x <= h.x1) return order.indexOf(h.id) + 1;
  }
  return order.indexOf(hits[hits.length - 1].id) + 1;
}

/** A place counted with the dragged one still in `order` as a place in the order without it. */
export function dropIndex(order: string[], id: string, at: number): number {
  const i = order.indexOf(id);
  return i >= 0 && at > i ? at - 1 : at;
}

/** The workspaces of a list that hold a pane, in order. */
function withTabs(l: HostList) {
  return [...l.workspaces].sort((a, b) => a.number - b.number).filter((w) => tabsOf(l, w.workspace_id).some((t) => l.panes.some((p) => p.tab_id === t.tab_id)));
}

/** A side for each key that names one, in resize mode and after the prefix. */
export function sideOf(k: Key): Side | null {
  const ch = k.name === 'char' && !k.ctrl && !k.alt ? k.ch : '';
  if (k.name === 'left' || ch === 'h') return 'left';
  if (k.name === 'right' || ch === 'l') return 'right';
  if (k.name === 'up' || ch === 'k') return 'up';
  if (k.name === 'down' || ch === 'j') return 'down';
  return null;
}

/**
 * The text history above the screen: `recent` (history plus screen, from the host's `read`) without the lines
 * that are on screen now, which attach replays itself.
 */
export function historyOnly(recent: string, screen: string): string {
  if (!recent.trim()) return '';
  const all = recent.split('\n');
  const onScreen = screen.trim() ? screen.split('\n').length : 0;
  return all.slice(0, Math.max(0, all.length - onScreen)).join('\n');
}

/** The local API's call that opens a plain terminal (the owner's shell) in ShiftBoss's terminal. */
export const SHELL_PATH = '/api/terminal/shell';

/**
 * What a new terminal is for. The view always says what it means: a new tab names the workspace it is for, a
 * split names the tab it joins, a new workspace says so. `cwd` is the folder the person is in (the focused pane's).
 */
export type ShellAsk = (
  | { kind: 'tab'; /** The current workspace; left out for a host that knows none. */ workspace?: string | null; cwd?: string | null; /** The tab's name, when one was typed. */ name?: string }
  | { kind: 'split'; tab: string; cwd?: string | null }
  | { kind: 'workspace'; cwd?: string | null }
) & { /** The size the new pane will be shown at: it starts at that size. */ size?: { cols: number; rows: number } | null };

/** The request for a new terminal. */
export function shellRequest(a: ShellAsk): { path: string; body: { name?: string; cwd?: string; tab?: string; workspace?: string; newWorkspace?: true; cols?: number; rows?: number } } {
  const body: { name?: string; cwd?: string; tab?: string; workspace?: string; newWorkspace?: true; cols?: number; rows?: number } = {};
  if (a.kind === 'tab' && a.name && a.name.trim()) body.name = a.name.trim();
  if (a.cwd && a.cwd.trim()) body.cwd = a.cwd;
  if (a.kind === 'tab' && a.workspace) body.workspace = a.workspace;
  if (a.kind === 'split') body.tab = a.tab;
  if (a.kind === 'workspace') body.newWorkspace = true;
  if (a.size && a.size.cols >= 20 && a.size.rows >= 5) { body.cols = Math.min(500, a.size.cols); body.rows = Math.min(200, a.size.rows); }
  return { path: SHELL_PATH, body };
}

/**
 * The size a new pane will be shown at: a tab or a workspace of its own gets the whole pane area; a split gets half
 * of the box it splits (`box`, the pane's box, or the pane area when it is shown alone), inside its own border.
 */
export function newPaneSize(main: Rect, split?: { box: Rect; boxed: boolean; dir: 'row' | 'col' }): { cols: number; rows: number } {
  if (!split) return { cols: main.w, rows: main.h };
  const b = split.boxed ? split.box : main;
  return split.dir === 'row' ? { cols: Math.floor(b.w / 2) - 2, rows: b.h - 2 } : { cols: b.w - 2, rows: Math.floor(b.h / 2) - 2 };
}

/** Why the server did not open a terminal: its own words, or what a server without this call means. */
export function shellRefusal(status: number, body: unknown): string {
  if (status === 404) return 'This needs a newer ShiftBoss server.';
  const said = (body as { error?: unknown } | null)?.error;
  return typeof said === 'string' && said.trim() ? plainWords(said.trim()).slice(0, 200) : `ShiftBoss said no (HTTP ${status}).`;
}

/** Did the host say it does not know this operation (an older host)? */
export const unknownOp = (e: unknown) => /unknown op/i.test(String((e as Error)?.message ?? ''));
/** Did the host say that what was named is not there (it closed meanwhile)? */
export const gone = (e: unknown) => ['no_pane', 'no_tab', 'no_workspace'].includes(String((e as { code?: unknown } | null)?.code ?? ''));

/** A connection to the running terminal host of this folder, or null when none runs. */
export async function openHost(dir: string): Promise<HostConnection | null> {
  const info = readHostInfo(dir);
  if (!info || !pidAlive(info.pid)) return null;
  // A pane's output as binary frames when the host has them (revision 11); an older host sends base64 in JSON.
  return HostConnection.open(info.socket, info.token, 3000, { binary: true });
}

/**
 * How the cursor is shown: 'cell' draws it as an inverted cell in the frame and keeps the terminal's own cursor
 * hidden; 'native' moves and shows the terminal's cursor. On Windows 'cell', as the terminal app people come from
 * does there by default (the console's own cursor can flicker, jump or show a stale place when it is hidden, moved
 * and shown again every frame); elsewhere 'native'. SHIFTBOSS_TUI_CURSOR=cell|native says otherwise.
 */
export function cursorMode(platform: string = process.platform, env: string | undefined = process.env.SHIFTBOSS_TUI_CURSOR): 'cell' | 'native' {
  if (env === 'cell' || env === 'native') return env;
  return platform === 'win32' ? 'cell' : 'native';
}

/** Is this token the terminal saying its window got the focus (CSI I) or lost it (CSI O)? */
export function focusReport(t: Token): 'in' | 'out' | null {
  if (t.t !== 'seq' || t.data.length !== 3 || t.data[0] !== 0x1b || t.data[1] !== 0x5b) return null;
  return t.data[2] === 0x49 ? 'in' : t.data[2] === 0x4f ? 'out' : null;
}

/**
 * Pointer moves in one read, thinned: a move followed by another move with the same buttons is dropped (only the
 * last place counts). Used on Windows, where the console delivers moves in bursts while a frame is being drawn.
 */
export function coalesceMoves(tokens: Token[]): Token[] {
  return tokens.filter((t, i) => {
    if (t.t !== 'mouse' || !t.motion || t.wheel) return true;
    const n = tokens[i + 1];
    return !(n && n.t === 'mouse' && n.motion && !n.wheel && n.button === t.button);
  });
}

export interface TuiOptions {
  /** The built-in terminal's folder (<data dir>/terminal). */
  dir: string;
  dataDir: string;
  port: number;
  /** The key that starts a command: "ctrl+b" (default) or "ctrl+\\". */
  prefix?: string;
  /** The config's "tui" section (keys, and the settings' defaults). */
  tui?: { keys?: unknown; [k: string]: unknown };
  /** A file to append the trace to (SHIFTBOSS_TUI_TRACE); without it nothing is traced. */
  trace?: string;
  /** A named terminal (stage 4, builtin/named.ts): new shells and the tabs of last time are asked for it by name. */
  terminal?: string;
  /** Where the view keeps its settings (tui.json): a named terminal keeps its own. Default: dataDir. */
  prefsDir?: string;
  /**
   * Stage 6: checks that run behind the view once it is drawn (ShiftBoss's version, the server starting): what they
   * found, for a note, or null. Until it settles the view opens no shell of its own (that needs the server).
   */
  behind?: Promise<string | null>;
}

class Tui {
  private prefix: PrefixKey;
  private parser: InputParser;
  private dec = new TextDecoder();
  private th: Theme;
  private prefs: TuiPrefs;
  private escTimer: ReturnType<typeof setTimeout> | null = null;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private noteTimer: ReturnType<typeof setTimeout> | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private lastFrame = 0;
  private frameDue = 0;
  private frameSoon = false;
  private reflowTimer: ReturnType<typeof setTimeout> | null = null;
  private lastReflow = 0;
  private blocked = false;
  private dirty = false;
  /** When the owner last typed or used the mouse; `acting` while what they did is being handled; `inputGen` counts the chunks. */
  private lastInput = 0;
  private acting = false;
  private inputGen = 0;
  /** Where the time goes, when asked for (trace.ts). `askedAt`: when the frame now due was first asked for; `inputAt`: input not yet answered by a frame. */
  private tr: Trace;
  private askedAt = 0;
  private inputAt = 0;
  private parserSeen = { drops: 0, lates: 0 };

  private ctl: HostConnection | null = null;
  /** The control connection that was asked to tell the view of changes (revision 11), and when the view last listed. */
  private watchingOn: HostConnection | null = null;
  private listedAt = 0;
  private listing = false;
  /** A list was asked for while one was on its way: that one may be from before what changed, so another follows it at once. */
  private listAgain = false;
  private list: HostList = NO_LIST;
  private listKey = '';
  private snap: Snap | null = null;

  /**
   * The other terminal's sessions coming over: the ones the request runs for, what the server said about those
   * that did not come, its plan. `asked` once the one request of this run was sent; `seenOther` the names seen
   * there, to tell when one arrives; `came` how many arrived for the note that is showing.
   */
  private moving = new Set<string>();
  private moveNotes = new Map<string, string>();
  private asked = false;
  private seenOther = new Set<string>();
  private came = 0;
  private cameAt = 0;
  private plan: Map<string, string | null> | null = null;

  /** Where the owner is: the workspace, its tab, the pane with the focus; and where they last were in each. */
  private ws: string | null = null;
  private tab: string | null = null;
  private focus: string | null = null;
  private lastTab = new Map<string, string>();
  private lastFocus = new Map<string, string>();
  /** A terminal just opened (its pane id): focus it when it appears in the list. */
  private want: string | null = null;
  /**
   * The view never stays empty: when ShiftBoss's terminal has no pane at all (when the view opens, or when the
   * last one was closed), it opens one plain terminal by itself. `listed`: the host's list has arrived once;
   * `hadPanes`: the last list had panes; `needOne`: one is to be opened; `opening`: the call is running;
   * `holdUntil`: the tabs of last time are coming back, wait for the list that shows them.
   */
  private listed = false;
  /** Stage 6: the first list with panes was used to pick where the view opens (the host's focused pane). */
  private opened = false;
  private whereTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stage 6: the checks behind the view (`behind`) have not settled: no shell is opened yet. */
  private waitBehind = false;
  private hadPanes = false;
  private needOne = false;
  private opening = false;
  /** The server was asked to bring back the tabs of last time, this time the terminal was found empty. */
  private askedBack = false;
  /** When each pane was last listed as a Claude Code session: a pane that just stopped being one is held a moment. */
  private agentSeen = new Map<string, number>();
  private holdUntil = 0;
  /** Panes on their way into a tab with a place asked for them (a split), by pane id. */
  private hints = new Map<string, PlaceHint>();
  /** What git says of each workspace's folder (stage 4): a worktree is listed under its repository's workspace. Asked once per folder. */
  private wtInfo = new Map<string, { mainRoot: string; linked: boolean } | null>();
  private wtAsking = new Set<string>();
  /** Stage 6: what the server's git says of each workspace's folder (server/gitstatus.ts), for its second row. */
  private gitInfo = new Map<string, GitRow | null>();
  private gitAsking = false;
  /** Panes whose scripted place (host revision 13) was taken once: a later arrangement by hand is not undone. */
  private placed = new Set<string>();
  /** The last `show` ask from a script that was acted on; null until the first list (asks from before are old). */
  private showSeen: number | null = null;
  /** Which run of the host the tab ids belong to: arrangements saved for another run are not this one's. */
  private hostRun = '';
  /** An arrangement changed in memory and not yet written (a resize in progress). */
  private layoutDirty = false;
  /** The tabs zoomed by the owner: zoom is per tab, as in the terminal app people come from, and the tab says " Z". */
  private zoomed = new Set<string>();
  /**
   * Stage 5 (host revision 14): the host keeps what each tab looks like, so scripts can read and change it. The last
   * change of each tab this view took or made (`arrSeen`), what it last told the host (`arrSent`), and the timer that
   * tells it soon after a change here.
   */
  private arrSeen = new Map<string, number>();
  private arrSent = new Map<string, string>();
  private arrTimer: ReturnType<typeof setTimeout> | null = null;
  private get zoom(): boolean { return !!this.tab && this.zoomed.has(this.tab); }
  /** The pane each tab had the focus on before the one it has now: where the focus goes back when that one closes. */
  private prevFocus = new Map<string, string>();
  /** The list as it was at the last reconcile: where what just went away was. */
  private prevList: HostList = NO_LIST;
  private mouse = true;
  /** Panes whose right-clicks go to their program instead of opening the menu. */
  private rightClicks = new Set<string>();
  private ui: Ui = { mode: 'pass' };
  private note = '';
  private views = new Map<string, PaneView>();
  private sel: Selection | null = null;
  private copy: CopyState | null = null;
  private drag: Drag | null = null;
  private lastClick: { x: number; y: number; at: number } | null = null;
  /** Stage 6: a selection dragged past a pane's edge keeps scrolling while held there; where the pointer last was. */
  private edgeTimer: ReturnType<typeof setInterval> | null = null;
  private dragAt: { x: number; y: number } | null = null;

  private layout: Layout;
  private front: Grid | null = null;
  private back: Grid;
  private outer: OuterModes = { ...OUTER_BASE };
  private cursorAt = '';
  /** The cursor as a cell of the frame (Windows), or the terminal's own (cursorMode). */
  private cellCursor = cursorMode() === 'cell';
  private windows = process.platform === 'win32';
  private tabHits: TabRowHits = { tabs: [], plus: null, left: null, right: null, scroll: 0, max: 0 };
  private sideHits: SideHits = noSideHits();
  /** The first workspace, the first agent entry and the first tab drawn: what the wheel and the scroll bars move. */
  private spaceScroll = 0;
  private agentScroll = 0;
  private tabScroll = 0;
  /** What was current when the frame was last drawn: when it changes, the lists and the tab row move to show it. */
  private drawn: { ws: string | null; tab: string | null; focus: string | null; cols: number; nav: string | null } = { ws: null, tab: null, focus: null, cols: 0, nav: null };
  private lastEdgeClick = 0;
  /** Rows of the keys screen that fit, as last drawn. */
  private settingsHits: SettingsHits = { box: null, tabs: [], choices: [], apply: null, close: null };
  private helpHits: HelpHits = { box: null, close: null, bar: null, body: null, maxScroll: 0 };
  /** Where the open dialog's box, buttons and rows were last drawn. */
  private dialog: DialogHits = noDialog();
  /** Notifications: each session's state at the last look, the card showing (and where), those waiting; when text was last copied. */
  private agentStates = new Map<string, PaneState | null>();
  private notice: Notice | null = null;
  private noticeAt: Rect | null = null;
  /** Stage 6: where the corner note is drawn: a click there takes it away (as the other app's cards). */
  private cornerAt: Rect | null = null;
  private notices: Notice[] = [];
  /** The link under the pointer while Ctrl is held. */
  private linkHover: { pane: string; line: number; uri: string; x0: number; x1: number } | null = null;
  /** The window's title as last set (null: never set; the terminal's own is put back on leaving). */
  private titleSent: string | null = null;
  /** A pane over the tab or in a box while a command runs in it (`pane` null until the host made it). */
  private overlayShown: string | null = null;
  private overlay: { pane: string | null; type: 'pane' | 'popup'; size: { width?: string; height?: string }; remove?: string } | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private copiedAt = 0;
  /** The key bindings (the defaults with the owner's own over them), and whether any key works with no prefix. */
  private keymap: Keymap = buildKeymap();
  private direct = false;
  /** What in the config was not used: a line at the top right for a while (diagnostics). */
  private diag = '';
  private diagTimer: ReturnType<typeof setTimeout> | null = null;
  private gotoHits: GotoHits = { box: null, rows: [], bar: null, body: null };

  private finished = false;
  private resolve: (code: number) => void = () => {};
  private exitNote = '';

  constructor(private o: TuiOptions, private stdin: NodeJS.ReadStream = process.stdin, private stdout: NodeJS.WriteStream = process.stdout) {
    this.prefix = prefixFrom(o.prefix);
    this.setKeymap(o.tui?.keys);
    if (o.prefix && !prefixKnown(o.prefix)) this.diagnose(`config: tuiPrefix "${o.prefix.slice(0, 20)}" is not a prefix this view knows; ${this.prefix.label} is used`);
    this.parser = new InputParser(this.prefix);
    this.prefs = loadPrefs(o.prefsDir ?? o.dataDir);
    // Stage 6: the sidebar's width and fold from the config, where the owner has not dragged or folded it here yet.
    const w = tuiSetting(o.tui, 'sidebar_width');
    if (w !== undefined && this.prefs.sideWidth === undefined) this.prefs = { ...this.prefs, sideWidth: clampSideWidth(w) };
    if (o.tui?.sidebar_start_collapsed === true) this.prefs = { ...this.prefs, side: 'folded' };
    // Where the owner last was in each workspace and tab (stage 6): ids stay the same over a host's stop and start.
    for (const [w, t] of Object.entries(this.prefs.where?.tabs ?? {})) this.lastTab.set(w, t);
    for (const [t, p] of Object.entries(this.prefs.where?.focus ?? {})) this.lastFocus.set(t, p);
    const st = this.settings();
    this.th = pickTheme(process.env, process.platform, { name: st.theme, symbols: st.symbols, custom: customFor(this.themeCfg().cfg, this.dark) });
    for (const p of this.themeCfg().problems.slice(0, 1)) this.diagnose(`config: ${p}`);
    this.tr = openTrace(o.trace);
    this.layout = this.layoutFor([], 0);
    this.back = new Grid(this.cols, this.rows);
  }

  /** Stage 6: `tui.mouse_scroll_lines` (1 to 20; 3 when not set): how far one turn of the wheel scrolls a pane back. */
  private get wheelLines(): number { return tuiSetting(this.o.tui, 'mouse_scroll_lines') ?? WHEEL_LINES; }
  private get cols(): number { return this.stdout.columns || 80; }
  private get rows(): number { return this.stdout.rows || 24; }
  private get panes(): HostPane[] { return this.list.panes; }
  private get tabs(): HostTab[] { return this.list.tabs; }
  /** The running host's revision (0 when none answers, or it does not say). */
  private get hostRev(): number { return Number(this.ctl?.hello?.revision) || 0; }
  private layoutFor(panes: HostPane[], focus: number): Layout {
    const t = this.o.tui ?? {};
    const base = { cols: this.cols, rows: this.rows, focus, side: this.prefs.side, sideWidth: this.prefs.sideWidth, zoom: this.zoom,
      tabBar: t.tab_bar_position === 'bottom' ? 'bottom' as const : 'top' as const,
      borders: t.pane_borders === 'off' || t.pane_borders === false ? 'off' as const : t.pane_borders === 'always' ? 'always' as const : 'auto' as const };
    const ids = panes.map((p) => p.pane_id);
    const tree = this.tab ? this.treeFor(this.tab, ids, computeLayout({ ...base, panes: 0 }).main) : null;
    return computeLayout({ ...base, panes: ids.length, tree, ids });
  }

  /** The tab's arrangement made by hand, if it has one. */
  private savedTree(tab: string | null): Tree | null {
    return tab && this.prefs.host === this.hostRun && this.prefs.layouts && Object.hasOwn(this.prefs.layouts, tab) ? this.prefs.layouts[tab] : null;
  }

  /** Set (or with null, forget) a tab's arrangement; written to the file now, or later when a resize is still going on. */
  private setTree(tab: string, tree: Tree | null, write = true): void {
    this.prefs = withLayout(this.prefs, this.hostRun, tab, tree);
    this.arrSoon();
    if (write) { savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs); this.layoutDirty = false; } else this.layoutDirty = true;
  }

  /** Where the owner is, for the next time the view opens (stage 6): written a moment after the focus moves, and at exit. */
  private whereSoon(): void {
    if (this.whereTimer || this.finished) return;
    this.whereTimer = setTimeout(() => { this.whereTimer = null; this.saveWhere(); }, 1500);
  }

  private saveWhere(): void {
    const ids = new Set(this.panes.map((p) => p.pane_id)), tabs = new Set(this.panes.map((p) => p.tab_id));
    const keep = <T extends string>(m: Map<string, string>, ok: (k: string, v: string) => boolean) => Object.fromEntries([...m].filter(([k, v]) => ok(k, v)).slice(-64)) as Record<T, string>;
    const where = { ...(this.focus ? { pane: this.focus } : {}), tabs: keep(this.lastTab, (_w, t) => tabs.has(t)), focus: keep(this.lastFocus, (t, p) => tabs.has(t) && ids.has(p)) };
    if (!this.panes.length || JSON.stringify(where) === JSON.stringify(this.prefs.where)) return;
    this.prefs = { ...this.prefs, where };
    savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs);
  }

  private flushLayout(): void { if (this.layoutDirty) { savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs); this.layoutDirty = false; } }

  /**
   * The tab's arrangement, brought in line with the panes it has now: a place whose session ended closes, a
   * session with no place gets one. A tab that was never arranged by hand has none (the automatic row), until a
   * pane arrives that was asked for beside or under another one. With one pane left the arrangement is dropped.
   */
  private treeFor(tab: string, ids: string[], main: Rect): Tree | null {
    const saved = this.savedTree(tab);
    const hinted = ids.filter((id) => this.hints.has(id) && ids.includes(this.hints.get(id)!.target));
    if (!saved && !hinted.length) return null;
    const next = reconcile(saved ?? rowOf(ids.filter((id) => !hinted.includes(id))), ids, main, (id) => this.hints.get(id));
    for (const id of hinted) this.hints.delete(id);
    const keep = next && leaves(next).length > 1 ? next : null;
    if (JSON.stringify(keep) !== JSON.stringify(saved)) this.setTree(tab, keep);
    return keep;
  }

  /**
   * What a script asked of the view through the host (revision 13): a split it made goes beside or under the pane it
   * named, once (`place`); a pane it asked to show is focused, once per ask (`show`). An ask from before the view
   * opened is not acted on.
   */
  private scriptAsks(raw: any): void {
    for (const p of Array.isArray(raw?.panes) ? raw.panes : []) {
      const pl = p?.place;
      if (!pl || this.placed.has(p.pane_id) || typeof pl.beside !== 'string') continue;
      this.placed.add(p.pane_id);
      if (!this.hints.has(p.pane_id)) this.hints.set(p.pane_id, { target: pl.beside, dir: pl.dir === 'down' ? 'col' : 'row' });
    }
    const show = raw?.show;
    if (show && typeof show.seq === 'number' && typeof show.pane_id === 'string') {
      if (this.showSeen === null) this.showSeen = show.seq;
      else if (show.seq > this.showSeen) { this.showSeen = show.seq; this.want = null; setTimeout(() => this.focusPane(show.pane_id), 0); }
    } else if (this.showSeen === null) this.showSeen = 0;
  }

  /** Each worktree workspace's repository workspace, by id; folders not asked about yet are asked now, once, in the background. */
  private worktreeParents(): Map<string, string> {
    const spaces = this.list.workspaces.filter((w) => w.folder).map((w) => ({ id: w.workspace_id, folder: w.folder! }));
    for (const sp of spaces) {
      if (this.wtInfo.has(sp.folder) || this.wtAsking.has(sp.folder)) continue;
      this.wtAsking.add(sp.folder);
      void repoOf(realGit, sp.folder).then((r) => ({ mainRoot: r.mainRoot, linked: r.linked }), () => null).then((v) => {
        this.wtInfo.set(sp.folder, v); this.wtAsking.delete(sp.folder);
        if (v?.linked && !this.finished) this.invalidate();
      });
    }
    return worktreeParents(spaces, this.wtInfo);
  }

  // ---------- life ----------

  run(): Promise<number> {
    return new Promise<number>((resolve) => {
      this.resolve = resolve;
      const bail = (why: string, code: number) => () => { this.exitNote = why; void this.finish(code); };
      const signals: [NodeJS.Signals, number][] = [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]];
      for (const [sig, code] of signals) { try { process.on(sig, bail('', code)); } catch { /* not a signal here (Windows) */ } }
      const crash = (e: unknown) => { this.exitNote = 'shiftboss tui stopped on an error: ' + ((e as Error)?.stack ?? e); void this.finish(1); };
      process.on('uncaughtException', crash);
      // A call to the host or the server that failed with nobody waiting on it is not a reason to drop the screen.
      process.on('unhandledRejection', () => {});

      this.stdin.setRawMode(true);
      this.stdin.resume();
      this.stdin.on('data', this.onStdin);
      // The terminal went away without a signal (a dropped connection): leave, the sessions stay.
      this.stdin.once('end', bail('', 129));
      this.stdin.once('error', bail('', 129));
      this.stdout.once('error', bail('', 129));
      this.stdout.on('resize', this.onResize);
      // The alternate screen, cleared.
      this.stdout.write(OUTER_START);
      // Stage 5: with auto_switch, ask the terminal whether it looks light or dark, and to say so when that changes
      // (CSI ? 2031); a terminal that cannot say is asked for its background colour, and the theme follows that.
      if (this.themeCfg().cfg.autoSwitch) { this.parser.oscUntil = Date.now() + 2000; this.stdout.write(SCHEME_ASK); }
      // Once a second; told of changes by the host (revision 11), only when nothing was listed for WATCHED_LIST_MS.
      const tick = () => { if (this.ctl && this.watchingOn === this.ctl && !this.ctl.closed && Date.now() - this.listedAt < WATCHED_LIST_MS) return; void this.refresh(false); };
      this.timers.push(setInterval(tick, LIST_MS), setInterval(() => void this.refreshSnap(), SNAP_MS), setInterval(() => void this.refreshGit(), GIT_MS));
      if (this.tr.on) {
        this.tr.ev('screen', { cols: this.cols, rows: this.rows, depth: this.th.depth });
        // How late a timer fires says how long the view was busy with something else.
        let due = Date.now() + 100;
        this.timers.push(setInterval(() => { const late = Date.now() - due; due = Date.now() + 100; if (late >= 20) this.tr.ev('late', { ms: late }, ['ms']); }, 100));
      }
      // After an update this window still runs the old code: say so (stale.ts).
      const prog = watchedProgram(), startKey = prog ? fileKey(prog) : null;
      if (prog && startKey) {
        let toldAt = 0;
        this.timers.push(setInterval(() => {
          if (!replaced(startKey, fileKey(prog)) || Date.now() - toldAt < STALE_REPEAT_MS) return;
          toldAt = Date.now();
          let v: string | null = null;
          try { const r = Bun.spawnSync([prog, '--version'], { stdout: 'pipe', stderr: 'ignore', timeout: 5000, windowsHide: true }); v = r.exitCode === 0 ? r.stdout.toString().trim().split('\n')[0].slice(0, 20) || null : null; } catch { /* unreadable mid-swap */ }
          this.say(staleLine(v), STALE_NOTE_MS);
        }, STALE_CHECK_MS));
      }
      void this.refresh();
      void this.refreshSnap();
      this.invalidate();
      if (this.o.behind) {
        this.waitBehind = true;
        void this.o.behind.catch(() => null).then((note) => {
          this.waitBehind = false;
          if (this.finished) return;
          if (note) this.say(note, 12_000);
          void this.refreshSnap();
          this.ensureOne();
          this.invalidate();
        });
      }
    });
  }

  /** Give the terminal back exactly as found: modes undone, alternate screen left, cursor shown, raw mode off. */
  private async finish(code: number): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    if (this.escTimer) clearTimeout(this.escTimer);
    if (this.frameTimer) clearTimeout(this.frameTimer);
    if (this.reflowTimer) clearTimeout(this.reflowTimer);
    if (this.noteTimer) clearTimeout(this.noteTimer);
    for (const t of this.timers) clearInterval(t);
    if (this.whereTimer) { clearTimeout(this.whereTimer); this.whereTimer = null; }
    this.saveWhere();
    this.flushLayout();
    await this.arrFlush(); // the host keeps what the tabs look like for the next view and for scripts
    this.stdin.off('data', this.onStdin);
    this.stdout.off('resize', this.onResize);
    const restore = outerSeq(this.outer, OUTER_BASE) + (this.titleSent !== null ? '\x1b[23;0t' : '') + (this.themeCfg().cfg.autoSwitch ? SCHEME_STOP : '') + OUTER_END; // the terminal's own title back
    this.outer = { ...OUTER_BASE };
    await new Promise<void>((ok) => {
      const t = setTimeout(ok, 1000);
      try { this.stdout.write(restore, () => { clearTimeout(t); ok(); }); } catch { clearTimeout(t); ok(); } // the terminal is gone
    });
    try { this.stdin.setRawMode(false); } catch { /* not a tty any more */ }
    this.stdin.pause();
    for (const v of [...this.views.values()]) this.dropView(v);
    this.ctl?.close();
    this.tr.close();
    if (this.exitNote) { try { console.error(this.exitNote); } catch { /* nowhere to say it */ } }
    this.resolve(code);
  }

  // ---------- the host and the server ----------

  private connect(): Promise<HostConnection | null> { return openHost(this.o.dir); }

  /**
   * The workspaces, tabs and panes: once a second, and at once when something of the view's own doing changed them
   * (`atOnce`: a terminal was just opened, a pane ended). A host that is not running is an empty list, asked again
   * next time. A list asked for at once while another is on its way follows that one directly: the one on its way
   * may be from before the change, and waiting for the next second would show it that much later.
   */
  private async refresh(atOnce = true): Promise<void> {
    if (this.finished) return;
    if (this.listing) { if (atOnce) this.listAgain = true; return; }
    this.listing = true;
    let answered = true; // the host answered, or none runs: either way the list is what there is
    const t0 = this.tr.now();
    try {
      if (!this.ctl || this.ctl.closed) this.ctl = await this.connect();
      if (this.ctl && this.watchingOn !== this.ctl && this.hostRev >= REPAINT_REVISION) {
        // Revision 11: the host says when the list changes; the view lists then, not every second.
        const c = this.ctl;
        c.onEvent = (m) => { if (m?.ev === 'changed' && c === this.ctl) void this.refresh(); };
        await c.call('watch', {}, 3000);
        this.watchingOn = c;
      }
      const now = Date.now();
      const raw: any = this.ctl ? await this.ctl.call('list', {}, 3000) : null;
      this.list = raw ? holdAgents(readList(raw), this.agentSeen, now, AGENT_HOLD_MS) : NO_LIST;
      if (raw) this.scriptAsks(raw);
      this.listedAt = Date.now();
      if (this.tr.on) this.tr.ev('list', { ms: this.tr.now() - t0, panes: this.panes.length, tabs: this.tabs.length, host: !!this.ctl }, ['ms']);
      if (this.ctl) {
        // The host answered: arrangements of tabs that are gone are forgotten. A host that keeps its ids over a stop
        // and a start keeps the arrangements with them; an older one counts from 1 again, so they end with its run.
        if (this.hostRev >= HOST_KEEPS_IDS) this.hostRun = 'kept';
        else try { this.hostRun = String(readHostInfo(this.o.dir)?.started ?? ''); } catch { /* keep what was known */ }
        const kept = keepLayouts(this.prefs, this.hostRun, [...new Set(this.panes.map((p) => p.tab_id))]);
        if (JSON.stringify(kept) !== JSON.stringify(this.prefs)) {
          this.prefs = kept;
          // Not while something is held (a border, the sidebar's edge): what it changes is written once it is let go.
          if (this.drag) this.layoutDirty = true; else savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs);
        }
        // Stage 5: what the host keeps of each tab's look, once the host's run is known (the arrangements are kept per run).
        if (raw) this.takeArrangements(raw);
        // Revision 15: where the owner last was in each workspace and tab, as the host keeps it (over a restart too).
        if (raw) {
          for (const w of Array.isArray(raw.workspaces) ? raw.workspaces : []) if (typeof w?.active_tab === 'string' && typeof w.workspace_id === 'string' && !this.lastTab.has(w.workspace_id)) this.lastTab.set(w.workspace_id, w.active_tab);
          for (const t of Array.isArray(raw.tabs) ? raw.tabs : []) if (typeof t?.focus_pane === 'string' && typeof t.tab_id === 'string' && !this.lastFocus.has(t.tab_id)) this.lastFocus.set(t.tab_id, t.focus_pane);
        }
        for (const id of [...this.hints.keys()]) if (!this.panes.some((p) => p.pane_id === id)) this.hints.delete(id);
        for (const id of [...this.rightClicks]) if (!this.panes.some((p) => p.pane_id === id)) this.rightClicks.delete(id);
      }
    } catch {
      // The host stopped, or is stopping: its connections are gone. Nothing of it is shown meanwhile, and the next
      // list connects again by itself (to the next host, which has the same ids).
      this.ctl?.close(); this.ctl = null;
      this.list = NO_LIST;
      answered = false;
    } finally { this.listing = false; }
    if (this.finished) return;
    if (!this.panes.length && this.focus && !this.want) this.want = this.focus; // when the panes come back, back to where the owner was
    // Stage 6: the view opens where the owner was: the pane the host says has the focus, else the one of last time.
    if (answered && !this.opened && this.panes.length) {
      this.opened = true;
      if (!this.focus && !this.want) this.want = openingPane(this.panes, this.prefs.where);
    }
    if (answered) {
      if (!this.panes.length && (!this.listed || this.hadPanes)) this.needOne = true; // empty when it opens, or the last pane just went
      this.listed = true; this.hadPanes = this.panes.length > 0;
      if (this.panes.length) this.askedBack = false;
    }
    const key = JSON.stringify([this.list.workspaces, this.tabs, this.panes.map((p) => [p.pane_id, p.tab_id, p.name, p.label, p.status, p.agent])]);
    // A pane the view is waiting to go to may be in the list already (the host told of it before the request that made
    // it answered): then the same list is reconciled again.
    if (key !== this.listKey || (this.want && this.panes.some((p) => p.pane_id === this.want))) { this.listKey = key; this.reconcile(); }
    this.syncOverlay();
    this.watchAgents();
    this.ensureOne();
    if (this.listAgain) { this.listAgain = false; void this.refresh(); }
  }

  /** A call to the local API, timed for the trace. */
  private async api(path: string, init: RequestInit & { timeoutMs: number }): Promise<Response> {
    const { timeoutMs, ...rest } = init;
    const t0 = this.tr.now();
    let status = 0;
    try {
      const r = await fetch(apiBase(this.o.port) + path, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
      status = r.status;
      return r;
    } finally { if (this.tr.on) this.tr.ev(`api:${rest.method ?? 'GET'}${path}`, { ms: this.tr.now() - t0, status }, ['ms']); }
  }

  /**
   * Open one plain terminal when there is no pane at all, right away: sessions that are still coming over from
   * the other terminal are no reason to wait (they arrive in tabs of their own, one after another, and that can
   * take minutes). Once per time the terminal is found empty; when the call fails a note says why and the screen
   * stays empty.
   */
  private ensureOne(): void {
    if (this.finished || !this.needOne || this.opening || this.waitBehind) return;
    if (this.panes.length) { this.needOne = false; return; }
    if (Date.now() < this.holdUntil) return;
    this.needOne = false;
    this.opening = true; this.invalidate();
    // A stopped terminal's tabs of last time come back first; only when there is nothing to bring back does the
    // view open a shell of its own: a new workspace, named after the folder shiftboss was run from.
    void this.bringBack().then(async (back) => {
      if (back > 0) {
        // They arrive through the ordinary list. If none does within a few seconds, a shell is opened after all.
        this.opening = false; this.needOne = true; this.holdUntil = Date.now() + BACK_WAIT_MS;
        return this.invalidate();
      }
      const r = await this.callShell({ kind: 'workspace', cwd: process.cwd(), size: this.layout.tooSmall ? null : newPaneSize(this.layout.main) });
      this.opening = false;
      if (r.error) this.say(`No terminal was opened: ${r.error}`, 60_000);
      this.invalidate();
    });
  }

  /**
   * Ask the server to bring back the tabs of last time (it starts the host, which restores them). How many panes
   * come back; 0 when none, or it cannot say. Asked once each time the terminal is found empty: a second time
   * would only find the terminal running.
   */
  private async bringBack(): Promise<number> {
    if (this.askedBack) return 0;
    this.askedBack = true;
    try {
      const r = await this.api('/api/terminal/restore', { method: 'POST', headers: OWNER_HEADERS, body: JSON.stringify(this.o.terminal ? { terminal: this.o.terminal } : {}), timeoutMs: 20_000 });
      const d: any = await r.json().catch(() => ({}));
      return r.ok && Number.isFinite(d.panes) ? Math.max(0, Number(d.panes)) : 0;
    } catch { return 0; }
  }

  /**
   * Ask the local API, as the owner, for a new plain terminal (shellRequest). Returns its pane, which is focused
   * when it shows up in the list, or why there is none.
   */
  private async callShell(ask: ShellAsk): Promise<{ pane?: string; error?: string }> {
    const req = shellRequest(ask);
    try {
      const r = await this.api(req.path, { method: 'POST', headers: OWNER_HEADERS, body: JSON.stringify(this.o.terminal ? { ...req.body, terminal: this.o.terminal } : req.body), timeoutMs: 10_000 });
      const d: any = await r.json().catch(() => ({}));
      if (!r.ok) return { error: shellRefusal(r.status, d) };
      const pane = typeof d.pane_id === 'string' ? d.pane_id : '';
      if (pane && !this.finished) { this.want = pane; void this.refresh(); }
      return { pane };
    } catch { return { error: 'ShiftBoss is not answering.' }; }
  }

  /** What the ShiftBoss server knows, best effort: without it the list just shows less. */
  private async refreshSnap(): Promise<void> {
    if (this.finished) return;
    // A named terminal is not the one the server watches: its pane ids are its own, so nothing of the snapshot is
    // shown beside them (it would name the main terminal's sessions).
    if (this.o.terminal) return;
    let next: Snap | null = null;
    try {
      const r = await this.api('/api/snapshot', { timeoutMs: 2500 });
      if (r.ok) {
        const s: any = await r.json();
        // Only the few fields the list shows are kept.
        next = {
          sessions: (Array.isArray(s.sessions) ? s.sessions : []).map((x: any) => ({ name: String(x.name ?? ''), paneId: typeof x.paneId === 'string' ? x.paneId : undefined, status: typeof x.status === 'string' ? x.status : undefined, contextPct: typeof x.contextPct === 'number' ? x.contextPct : undefined })),
          // The lead (the sidebar's "lead" tag): Settings → Lead session, its newest replacement.
          lead: Array.isArray(s.sessions) && typeof s.settings?.leadSession === 'string' && s.settings.leadSession ? resolveLead(s.sessions, s.settings.leadSession)?.name ?? null : null,
          // The warn and replace lines, for the context % on a session's second row (T-91).
          ...(s.settings?.thresholds && typeof s.settings.thresholds.warn === 'number' && typeof s.settings.thresholds.replace === 'number' ? { thresholds: { warn: s.settings.thresholds.warn, replace: s.settings.thresholds.replace } } : {}),
          tasks: (Array.isArray(s.tasks) ? s.tasks : []).map((x: any) => ({ id: String(x.id ?? ''), session: x.session ?? null, stage: Number(x.stage) || 0 })),
          needs: (Array.isArray(s.needs) ? s.needs : []).map((x: any) => ({ id: Number(x.id) || 0, session: x.session ?? null, answer: x.answer ?? null, auto: x.auto === true })),
        };
      }
    } catch { /* the server is down: no extras */ }
    if (JSON.stringify(next) !== JSON.stringify(this.snap)) { this.snap = next; this.invalidate(); this.watchAgents(); }
    if (this.others().length) void this.refreshPlan(); else if (this.plan) { this.plan = null; this.moveNotes.clear(); }
  }

  private others() { return otherSessions(this.panes, this.snap); }

  /**
   * Stage 6: the git row of each workspace: the server reads its folder (every 1.5 s while asked) and answers what it
   * knows. A folder that is no repository has none. Best effort: without the server the rows are one line.
   */
  private async refreshGit(): Promise<void> {
    if (this.finished || this.gitAsking) return;
    const folders = [...new Set(this.list.workspaces.map((w) => w.folder).filter((f): f is string => !!f))].slice(0, 32);
    if (!folders.length) { if (this.gitInfo.size) { this.gitInfo.clear(); this.invalidate(); } return; }
    this.gitAsking = true;
    try {
      const r = await this.api('/api/git/status?' + folders.map((f) => 'folder=' + encodeURIComponent(f)).join('&'), { timeoutMs: 3000 });
      if (!r.ok) return;
      const d: any = await r.json();
      const next = new Map<string, GitRow | null>();
      for (const f of folders) { const g = d?.folders?.[f]; next.set(f, readGitRow(g)); }
      if (JSON.stringify([...next]) !== JSON.stringify([...this.gitInfo])) { this.gitInfo = next; this.invalidate(); }
    } catch { /* the server is down: the rows stay as they were */ } finally { this.gitAsking = false; }
  }

  /**
   * Which of the other terminal's sessions can come over now, and what the rest wait for. The first time the
   * server answers with any, the view asks it to bring them over (bringOver): once, with nobody asked.
   */
  private async refreshPlan(): Promise<void> {
    try {
      const r = await this.api('/api/terminal/move', { timeoutMs: 2500 });
      if (!r.ok) return;
      const d: any = await r.json();
      const next = new Map<string, string | null>((Array.isArray(d.plan) ? d.plan : []).map((x: any) => [String(x.name ?? ''), typeof x.wait === 'string' && x.wait ? x.wait : null] as [string, string | null]));
      if (JSON.stringify([...next]) !== JSON.stringify([...(this.plan ?? [])])) { this.plan = next; this.invalidate(); }
      for (const name of next.keys()) if (name && !this.panes.some((p) => p.name === name)) this.seenOther.add(name); // the server's own list of who is still there
      if (!this.asked && next.size) { this.asked = true; void this.bringOver([...next.keys()]); } // once: the first time the server names any
    } catch { /* not known: the rows just say less */ }
  }

  /**
   * Ask the server to bring the other terminal's sessions over: one call to the local API as the owner, the one
   * the dashboard's button makes, with `follow` so that it keeps bringing the busy ones when they are free. The
   * view sends it once, right after it opens; nobody is asked and nothing is typed anywhere. `names` are the
   * sessions the plan listed: while the request runs, the first of them that is free says "moving now".
   */
  private async bringOver(names: string[]): Promise<void> {
    for (const n of names) { this.moving.add(n); this.moveNotes.delete(n); }
    this.invalidate();
    try {
      const r = await this.api('/api/terminal/move', { method: 'POST', headers: OWNER_HEADERS, body: JSON.stringify({ all: true, follow: true }), timeoutMs: 900_000 });
      const d: any = await r.json().catch(() => ({}));
      if (r.ok && !d.held) {
        const results: MoveResult[] = Array.isArray(d.results) ? d.results.map((x: any) => ({ name: String(x.name ?? ''), result: String(x.result ?? 'failed'), why: typeof x.why === 'string' ? x.why : undefined })) : [];
        for (const [n, text] of moveResultNotes(results)) this.moveNotes.set(n, text);
      }
    } catch { /* the rows keep what the plan says */ }
    for (const n of names) this.moving.delete(n);
    this.invalidate();
    void this.refresh(); void this.refreshSnap();
  }

  private tabPanes(): HostPane[] { return this.panes.filter((p) => p.tab_id === this.tab); }
  /** The tabs of the current workspace that hold a pane, in order. */
  private wsTabs(ws = this.ws): HostTab[] { return tabsOf(this.list, ws).filter((t) => this.panes.some((p) => p.tab_id === t.tab_id)); }
  private cwdNow(): string | null { const p = this.panes.find((x) => x.pane_id === this.focus); return p ? p.cwd_now || p.cwd || null : null; }

  /** After the list changed: keep the workspace, the tab and the focus on something that exists, then attach what is visible. */
  private reconcile(): void {
    const byId = new Map(this.panes.map((p) => [p.pane_id, p]));
    const had = this.focus;
    if (this.want && byId.has(this.want)) {
      if (this.focus && this.focus !== this.want && byId.get(this.focus)?.tab_id === byId.get(this.want)!.tab_id) this.prevFocus.set(byId.get(this.want)!.tab_id, this.focus);
      this.focus = this.want; this.want = null;
    }
    // Sessions that were in the other terminal and are panes here now came over: say so, and stay where the owner is.
    const here = arrived(this.seenOther, this.panes);
    if (here.length) {
      for (const n of here) { this.seenOther.delete(n); this.moveNotes.delete(n); }
      if (Date.now() - this.cameAt > NOTE_MS) this.came = 0;
      this.came += here.length; this.cameAt = Date.now();
      this.say(cameOverNote(this.came));
    }
    if (this.focus && byId.has(this.focus)) { // it may have been moved: follow it
      this.tab = byId.get(this.focus)!.tab_id;
      this.ws = workspaceOf(this.list, byId.get(this.focus));
    } else {
      // The focused pane went away (or there was none yet). Where the focus goes follows the terminal app people
      // come from: the workspace stays (if it closed, the one now at its place, else the last); a tab that closed
      // gives way to the one before it (the next when it was the first); in the tab, the pane that had the focus
      // before (if still there), else the next pane in the tab's order (the one before when it was the last).
      const old = this.prevList, gone = this.focus;
      const oldTab = this.tab;
      const spaces = [...this.list.workspaces].sort((a, b) => a.number - b.number).filter((w) => this.wsTabs(w.workspace_id).length);
      if (!this.ws || !spaces.some((w) => w.workspace_id === this.ws)) {
        const before = withTabs(old).map((w) => w.workspace_id), at = this.ws ? before.indexOf(this.ws) : -1;
        this.ws = (at >= 0 ? spaces[Math.min(at, spaces.length - 1)] : spaces[0])?.workspace_id ?? null;
      }
      const tabs = this.wsTabs();
      if (!this.tab || !tabs.some((t) => t.tab_id === this.tab)) {
        const before = tabsOf(old, this.ws).filter((t) => old.panes.some((p) => p.tab_id === t.tab_id));
        const i = before.findIndex((t) => t.tab_id === this.tab);
        const near = i >= 0 ? [...before.slice(0, i).reverse(), ...before.slice(i + 1)].find((t) => tabs.some((n) => n.tab_id === t.tab_id))?.tab_id : undefined;
        const last = this.ws ? this.lastTab.get(this.ws) : undefined;
        this.tab = near ?? (last && tabs.find((t) => t.tab_id === last)?.tab_id) ?? tabs[0]?.tab_id ?? null;
      }
      const mine = this.tabPanes(), has = (id: string | undefined) => !!id && mine.some((p) => p.pane_id === id);
      let next: string | undefined;
      if (gone && this.tab && this.tab === oldTab) {
        const prev = this.prevFocus.get(this.tab);
        this.prevFocus.delete(this.tab);
        if (prev !== gone && has(prev)) next = prev;
        else {
          const ids = old.panes.filter((p) => p.tab_id === oldTab).map((p) => p.pane_id);
          const arranged = leaves(this.savedTree(oldTab));
          const order = arranged.includes(gone) ? arranged : ids;
          const pos = order.indexOf(gone);
          if (pos >= 0) next = order.slice(pos + 1).find(has) ?? order.slice(0, pos).reverse().find(has);
        }
      }
      const last = this.tab ? this.lastFocus.get(this.tab) : undefined;
      this.focus = next ?? (has(last) ? last! : mine[0]?.pane_id ?? null);
      if (this.ui.mode === 'resize') this.ui = { mode: 'pass' };
      if (this.copy && this.copy.pane !== this.focus) this.leaveCopy(false);
    }
    this.prevList = this.list;
    if (this.focus && this.focus !== had) this.ctl?.send('focus', { pane: this.focus }); // the host knows where the owner is
    for (const t of [...this.zoomed]) if (this.panes.filter((p) => p.tab_id === t).length < 2) this.zoomed.delete(t); // one pane left: nothing zoomed
    if (this.ws && this.tab) this.lastTab.set(this.ws, this.tab);
    if (this.tab && this.focus) this.lastFocus.set(this.tab, this.focus);
    if (this.focus !== had) this.whereSoon();
    this.arrSoon(); // a zoomed tab's pane, a tab gone: the host hears of it if it changed what it keeps
    this.syncViews(true); // the list changed: often because of what the owner just did
  }

  /**
   * One emulator and one host connection per visible pane; hidden panes are let go. A hidden pane whose program
   * asked for the mouse is kept attached (a few of them): the host replays text only, so what a program asked for
   * can be read from its output and from nowhere else, and letting go would forget it.
   */
  private syncViews(atOnce = false): void {
    const mine = this.tabPanes();
    this.layout = this.layoutFor(mine, Math.max(0, mine.findIndex((p) => p.pane_id === this.focus)));
    const visible = new Map(this.layout.panes.map((s) => [mine[s.index].pane_id, s.body] as const));
    const over = this.overlayRects();
    if (over) visible.set(over.pane, over.body);
    if (this.sel && !visible.has(this.sel.pane)) this.clearSel();
    if (this.drag && 'pane' in this.drag && !visible.has(this.drag.pane)) this.drag = null;
    const hidden = [...this.views.values()].filter((v) => !visible.has(v.id));
    const here = new Set(this.panes.map((p) => p.pane_id));
    const keep = this.hostRev >= VIEW_REVISION
      ? keptViews(hidden.map((v) => ({ id: v.id, live: v.state === 'live' || v.state === 'connecting', shownAt: v.shownAt })), here, KEPT_VIEWS)
      : new Set(hidden.filter((v) => v.state === 'live' && wantsMouse(v.modes.modes) && here.has(v.id)).slice(-KEPT_HIDDEN).map((v) => v.id));
    for (const v of hidden) {
      if (!keep.has(v.id)) this.dropView(v);
      else if (!v.hidden) { v.hidden = true; if (this.hostRev >= VIEW_REVISION) this.tellShown(v); }
    }
    let later = false;
    const now = Date.now();
    for (const [id, body] of visible) {
      const v = this.views.get(id);
      if (!v) { this.openView(id, body); continue; }
      v.shownAt = now;
      if (v.hidden) {
        // Back on screen from memory: nothing is fetched and the program is not made to redraw. Someone else may have
        // given the pane another size meanwhile (a window attached to it): then ours is sent again.
        v.hidden = false;
        this.tellShown(v);
        if (this.tr.on) this.tr.ev('show', { kept: 1 });
        const p = this.panes.find((x) => x.pane_id === id);
        if (p?.cols && p.rows && `${p.cols}x${p.rows}` !== v.sent) { v.sent = ''; this.tellSize(v); }
      }
      if (v.cols !== body.w || v.rows !== body.h) {
        if (this.sel?.pane === id) this.clearSel(); // its lines are laid out again
        const widthOnly = v.rows === body.h;
        v.cols = body.w; v.rows = body.h;
        if (widthOnly) later = true; else this.fit(v);
      }
    }
    if (later) this.reflowSoon();
    this.invalidate(atOnce);
  }

  /** Tell the host whether the view shows this kept pane now (revision 7): a hidden one is nobody looking. */
  private tellShown(v: PaneView): void {
    if (v.gone || v.state !== 'live' || !v.conn || this.hostRev < VIEW_REVISION) return;
    v.conn.send('view', { visible: !v.hidden });
  }

  /** Lay a pane's text out for the size its place has now, and tell the host. */
  private fit(v: PaneView): void {
    if (v.gone) return;
    if (v.emu.cols !== v.cols || v.emu.rows !== v.rows) v.emu.resize(v.cols, v.rows);
    this.tellSize(v);
  }

  /** The panes whose place changed in width only: laid out again right after the frame that shows them there (REFLOW_MS). */
  private reflowSoon(): void {
    if (this.reflowTimer || this.finished) return;
    this.reflowTimer = setTimeout(() => {
      this.reflowTimer = null;
      this.lastReflow = Date.now();
      const t0 = this.tr.now();
      let n = 0;
      for (const v of this.views.values()) if (v.emu.cols !== v.cols || v.emu.rows !== v.rows) { this.fit(v); n++; }
      if (!n) return;
      if (this.tr.on) this.tr.ev('reflow', { ms: this.tr.now() - t0, panes: n }, ['ms']);
      this.invalidate();
    }, Math.max(2, REFLOW_MS - (Date.now() - this.lastReflow)));
  }

  private tellSize(v: PaneView): void {
    const size = `${v.cols}x${v.rows}`;
    if (v.gone || v.state !== 'live' || !v.conn || v.sent === size) return;
    // Right after attach a host older than revision 5 makes the program redraw by resizing the pane twice, the
    // second time 60 ms later, back to the size attach gave: a new size sent before that would be undone, so it
    // waits. A newer host keeps the newer size (settleAt is 0 then).
    const wait = v.settleAt - Date.now();
    if (wait > 0) { setTimeout(() => this.tellSize(v), wait + 5); return; }
    v.sent = size;
    v.conn.send('attach_resize', { cols: v.cols, rows: v.rows });
  }

  private openView(id: string, body: Rect): void {
    const v: PaneView = { id, emu: new Emulator(body.w, body.h), modes: new ModeTracker(seedModes(this.panes.find((p) => p.pane_id === id)?.agent, this.hostRev)), conn: null, cols: body.w, rows: body.h, sent: '', settleAt: 0, scroll: 0, lastBase: 0, state: 'connecting', error: '', gone: false, changed: false, early: [], hidden: false, shownAt: Date.now() };
    v.emu.onReply((d) => this.terminalReply(v, d));
    this.views.set(id, v);
    this.attach(v).catch((e) => { if (!v.gone) { v.state = 'lost'; v.error = (e as Error).message; this.invalidate(); } });
  }

  private dropView(v: PaneView): void {
    if (this.sel?.pane === v.id) this.clearSel();
    if (this.drag && 'pane' in this.drag && this.drag.pane === v.id) this.drag = null;
    v.gone = true;
    this.views.delete(v.id);
    if (v.conn) { v.conn.send('detach'); v.conn.close(); v.conn = null; }
    v.emu.dispose();
  }

  private async attach(v: PaneView): Promise<void> {
    const t0 = this.tr.now();
    const c = await this.connect();
    if (!c) throw new Error('the terminal host is not running');
    if (v.gone) { c.close(); return; }
    v.conn = c;
    c.onClose = () => { if (!v.gone && v.state !== 'ended') { v.state = 'lost'; v.conn = null; this.invalidate(); } };
    // The pane takes the inside of its box as its size first, so the history read next and the screen the host
    // replays on attach are both laid out for it (the host moves lines into its history when a pane gets shorter).
    // The reads are sent right behind the resize, not after its answer: the host answers a connection's requests
    // in the order they came, and one round trip less is one less to wait for on a slow link to the host.
    const cols = v.cols, rows = v.rows;
    const t1 = this.tr.now();
    const sized = c.call('resize', { pane: v.id, cols, rows });
    const reads = Promise.all([c.call('read', { pane: v.id, lines: HISTORY_LINES }), c.call('read', { pane: v.id, source: 'screen' })]);
    reads.catch(() => {}); // looked at below, when the resize went through
    await sized;
    if (v.gone) return;
    let t2 = t1, lines = 0;
    // Earlier output, as text, goes into the scrollback (the host replays only the screen, also as text).
    try {
      const [recent, screen] = await reads;
      t2 = this.tr.now();
      const history = historyOnly(String(recent?.text ?? ''), String(screen?.text ?? ''));
      if (this.tr.on && history) lines = history.split('\n').length;
      if (history && !v.gone) {
        await v.emu.writeAsync(history.replace(/\n/g, '\r\n') + '\r\n');
        if (v.gone) return;
        // Push those lines off the screen, so the replay that clears the screen does not erase them.
        const used = v.emu.term.buffer.active.cursorY;
        await v.emu.writeAsync(`\x1b[${v.emu.rows};1H` + '\n'.repeat(used));
      }
    } catch { /* no history: the screen still comes */ }
    if (v.gone) return;
    const t3 = this.tr.now();
    c.onEvent = (m) => {
      if (v.gone) return;
      if (m?.ev === 'data' && m.bytes instanceof Uint8Array) this.paneOutput(v, m.bytes);
      else if (m?.ev === 'data' && typeof m.b64 === 'string') this.paneOutput(v, Buffer.from(m.b64, 'base64'));
      else if (m?.ev === 'exit') { v.state = 'ended'; this.invalidate(); void this.refresh(); }
    };
    // A host of revision 11 replays the screen in colour: the program need not be made to draw it again.
    await c.call('attach', { pane: v.id, cols, rows, focus: false, ...((Number(c.hello?.revision) || 0) >= REPAINT_REVISION ? { redraw: false } : {}) });
    if (v.gone) return;
    v.sent = `${cols}x${rows}`;
    v.settleAt = (Number(c.hello?.revision) || 0) >= HOST_KEEPS_SIZE ? 0 : Date.now() + ATTACH_SETTLE_MS;
    v.state = 'live';
    if (v.hidden) this.tellShown(v); // its tab was left while it was being attached
    // connect: a connection to the host; read: the pane's size set and its history fetched; history: that text put
    // into the pane's scroll-back (it grows with the number of lines); the rest is the attach itself.
    if (this.tr.on) this.tr.ev('attach', { ms: this.tr.now() - t0, connect: t1 - t0, read: t2 - t1, history: t3 - t2, lines, cols, rows }, ['ms', 'connect', 'read', 'history']);
    // What the person typed into this pane while it was being attached (they went to it and typed at once).
    for (const m of v.early.splice(0)) c.send('input', { b64: Buffer.from(m).toString('base64') });
    this.tellSize(v); // the terminal was resized meanwhile
    if (v.id === this.focus) this.ctl?.send('focus', { pane: v.id });
    this.invalidate(true);
  }

  private paneOutput(v: PaneView, data: Uint8Array): void {
    const { kittyQueries } = v.modes.feed(data);
    // "Which keyboard flags are on?" is a question the emulator does not know: the view answers it, with the
    // flags in force, as the host does while nobody is attached. It answers whatever the outer terminal speaks:
    // a session started with nobody attached got the same answer from the host, so a program behaves the same
    // either way. On a terminal without the protocol the keys still arrive in the old form, which programs that
    // turned the protocol on accept.
    for (let i = 0; i < kittyQueries; i++) this.terminalReply(v, kittyReply(v.modes.modes.kitty));
    v.changed = true;
    // A pane kept while its tab is not shown takes its output in, and nothing is drawn for it.
    v.emu.write(data, v.hidden ? undefined : () => this.invalidate());
  }

  /**
   * The terminal's own answer to a question the program in this pane asked (the host answers these itself only
   * while nobody is attached). Not typed text, and only ever for the pane that asked.
   */
  private terminalReply(v: PaneView, data: string): void {
    if (v.gone || v.state !== 'live' || !v.conn) return;
    v.conn.send('input', { b64: Buffer.from(data, 'utf8').toString('base64') });
  }

  /**
   * What the person typed, to the pane they focused. The only way typed bytes leave the TUI; what their mouse does
   * in a program that asked for the mouse goes the same way (mouseToFocused).
   */
  private typeToFocused(messages: Uint8Array[]): void {
    // A pane shown over the tab or in a box (a command of the owner's, the editor on the scroll-back) has every key.
    const v = this.overlayView() ?? (this.focus ? this.views.get(this.focus) : undefined);
    if (!v || !messages.length) return;
    if (v.state === 'connecting') {
      // Not attached yet (a tab just gone to): keep what was typed for this pane, a little of it, until it is.
      for (const m of messages) if (v.early.reduce((n, x) => n + x.length, 0) + m.length <= EARLY_BYTES) v.early.push(m);
      return;
    }
    if (v.state !== 'live' || !v.conn) return;
    if (v.scroll) { v.scroll = 0; this.invalidate(); }
    for (const m of messages) v.conn.send('input', { b64: Buffer.from(m).toString('base64') });
  }

  /** Is the mouse on this pane's screen the program's? It asked for it, the pane has the focus, and nothing of the TUI's is in the way. */
  /** Where the pointer is, for the hover light; null when it is not over the view (or nothing moved it yet). */
  private hover: { x: number; y: number } | null = null;
  private hoverKey = '';

  /** The pointer moved: in a menu the item under it is the picked one; elsewhere what reacts to a click lights up. Redraws only on a change. */
  private hoverAt(x: number, y: number): void {
    this.hover = { x, y };
    const ui = this.ui;
    if (ui.mode === 'menu') {
      const i = menuRowAt(ui.menu, ui.rect, x, y);
      if (i !== null && i !== ui.sel) { ui.sel = i; this.invalidate(); }
      return;
    }
    const r = this.hoverTarget();
    const key = r ? `${r.x},${r.y},${r.w},${r.h}` : '';
    if (key !== this.hoverKey) { this.hoverKey = key; this.invalidate(); }
  }

  private hoverTarget(): Rect | null {
    if (!this.hover || (this.ui.mode !== 'pass' && this.ui.mode !== 'copy') || this.drag) return null;
    const L = this.layout;
    return hoverRect(this.hover.x, this.hover.y, { tabY: L.tabRow ? L.tabRow.y : null, tabs: L.tabRow ? this.tabHits : null, side: this.sideHits, sideX: L.side?.x ?? 0, sideW: L.sideMode === 'open' && L.side ? L.side.w : 0 });
  }

  private programMouse(v: PaneView): boolean {
    return v.id === this.focus && v.state === 'live' && this.ui.mode === 'pass' && v.scroll === 0 && wantsMouse(v.modes.modes);
  }

  /** One thing the owner's mouse did on the focused pane's screen, as the report its program asked for (none when it did not ask for this kind). */
  private mouseToFocused(v: PaneView, slot: PaneSlot, m: Extract<Token, { t: 'mouse' }>, kind: PaneMouse['kind'], button: number): void {
    const at = toPane(slot.body, m.x, m.y);
    const report = encodeMouse(v.modes.modes, { kind, ...at, button, wheel: m.wheel || undefined, shift: m.shift, alt: m.alt, ctrl: m.ctrl });
    if (report) this.typeToFocused([report]);
  }

  // ---------- the keyboard and the mouse ----------

  private onStdin = (chunk: Buffer): void => {
    if (this.finished) return;
    this.inputGen++;
    if (this.escTimer) { clearTimeout(this.escTimer); this.escTimer = null; }
    const read = this.parser.feed(chunk);
    const tokens = this.windows ? coalesceMoves(read) : read;
    this.traceInput('in', chunk.length, tokens);
    this.acted(tokens);
    if (this.parser.pending) this.waitForRest(this.mouse ? ESC_WAIT_MOUSE_MS : ESC_WAIT_MS, false);
  };

  /**
   * The end of the last chunk may be the start of a sequence: when nothing follows for a moment, an ESC by itself
   * is the Esc key; a sequence that has begun is waited for longer, and then thrown away. Input that is already
   * there to be read comes first: the timer may fire late (the view was busy drawing), with the rest of the
   * sequence long arrived, and half a mouse report must not go out as the Esc key and typed text because of that.
   */
  private waitForRest(ms: number, force: boolean): void {
    const gen = this.inputGen;
    this.escTimer = setTimeout(() => {
      this.escTimer = null;
      setImmediate(() => {
        if (this.finished || gen !== this.inputGen) return; // more came in meanwhile
        const tokens = this.parser.flush(force);
        this.traceInput(force ? 'gave-up' : 'timeout', 0, tokens);
        this.acted(tokens);
        if (this.parser.pending && !force) this.waitForRest(SEQ_WAIT_MS - ms, true);
      });
    }, ms);
  }

  /** What the owner did, handled; what it changes on screen is drawn at once. */
  private acted(tokens: Token[]): void {
    if (!tokens.length) return;
    this.lastInput = Date.now();
    if (this.tr.on && !this.inputAt) this.inputAt = this.tr.now();
    this.acting = true;
    try { this.take(tokens); } finally { this.acting = false; }
  }

  /** A line of the trace for a chunk of input: sizes and kinds, never what it said. */
  private traceInput(kind: string, bytes: number, tokens: Token[]): void {
    if (!this.tr.on) return;
    const f = inputFields(bytes, tokens, this.parser.pending);
    const drops = this.parser.drops - this.parserSeen.drops, lates = this.parser.lates - this.parserSeen.lates;
    this.parserSeen = { drops: this.parser.drops, lates: this.parser.lates };
    if (drops) f.dropped = drops;
    if (lates) f.late_rest = lates;
    this.tr.ev(kind, f);
  }

  private onResize = (): void => {
    if (this.tr.on) this.tr.ev('resize', { cols: this.cols, rows: this.rows });
    this.front = null; // the terminal reflowed what was there: draw everything again
    if (this.ui.mode === 'menu') this.ui = { mode: 'pass' };
    this.syncViews();
  };

  private take(tokens: Token[]): void {
    let typed: Token[] = [];
    const send = () => {
      if (!typed.length) return;
      const v = this.overlayView() ?? (this.focus ? this.views.get(this.focus) : undefined);
      this.typeToFocused(inputMessages(typed, !!v?.modes.modes.bracketedPaste, process.platform === 'win32'));
      typed = [];
    };
    for (const t of tokens) {
      if (this.finished) return;
      if (t.t === 'reply') { // the outer terminal answering a question: never typed into a pane
        if (t.kind === 'scheme') this.appearance(t.dark, true);
        else if (t.kind === 'bg') this.appearance(!lightBackground(t.rgb), false);
        continue;
      }
      const fr = focusReport(t);
      if (fr) {
        // The window got the focus back: on Windows the console may have dropped the mouse modes meanwhile, so they are
        // set again. A focus report goes to the pane only when its program asked for them, and while keys go to it.
        if (fr === 'in' && this.windows && this.outer.mouse !== 'off') { try { this.stdout.write(outerSeq({ ...this.outer, mouse: 'off' }, this.outer)); } catch { /* gone */ } }
        const v = this.focus ? this.views.get(this.focus) : undefined;
        if (this.ui.mode === 'pass' && v?.modes.modes.focusEvents) typed.push(t);
        continue;
      }
      if (t.t === 'mouse') { send(); if (!this.overlayView()) this.onMouse(t); continue; } // over a pane in a box or over the tab, the mouse does nothing
      if (this.overlayView()) { typed.push(t.t === 'prefix' ? { t: 'text', data: Uint8Array.of(this.prefix.byte) } : t); continue; } // every key, the prefix too, is its program's
      if (this.ui.mode === 'pass') {
        if (t.t === 'prefix') { send(); this.setUi({ mode: 'prefix' }); continue; }
        // A key the owner bound with no prefix (keymap.ts) runs its action and is not typed.
        if (this.direct && this.takeDirect(t, typed, send)) continue;
        // With text selected, any key takes the selection away and is typed, Esc too (stage 6, as the other app does).
        // With copy_on_select off (stage 5) the selection stays until Ctrl+C, which copies it instead of reaching the pane.
        if (this.sel && !this.copyOnSelect && !this.sel.live && (t.t === 'intr' || (t.t === 'seq' && decodeKeys(t, this.dec).some((k) => k.name === 'char' && k.ch === 'c' && k.ctrl && !k.alt)))) { send(); this.copySel(); continue; }
        if (this.sel && typedKey(t)) this.clearSel();
        typed.push(t);
        continue;
      }
      if (t.t !== 'text' || t.paste) { for (const k of decodeKeys(t, this.dec)) this.onKey(k); continue; }
      // Typed text while one of the TUI's screens has the keyboard: key by key, and whatever follows the key that
      // closes it is typing again.
      const d = t.data;
      let i = 0;
      while (i < d.length && (this.ui as Ui).mode !== 'pass') {
        let j = i + 1;
        while (j < d.length && (d[j] & 0xc0) === 0x80) j++;
        for (const k of decodeKeys({ t: 'text', data: d.subarray(i, j) })) this.onKey(k);
        i = j;
      }
      if (i < d.length) typed.push({ t: 'text', data: d.subarray(i) });
    }
    send();
  }

  private setUi(ui: Ui): void { this.ui = ui; this.invalidate(); }

  /**
   * Keys bound with no prefix, looked for in what was typed (never in a paste): each one found runs its action;
   * what is around it is typed as it came. True when the token held one.
   */
  private takeDirect(t: Token, typed: Token[], send: () => void): boolean {
    const hit = (k: Key | undefined) => (k ? resolve(this.keymap, k, false) : null);
    const runIt = (r: NonNullable<ReturnType<typeof resolve>>) => { send(); if ('custom' in r) this.runCustom(r.custom); else this.act(r); };
    if (t.t === 'text') {
      if (t.paste) return false;
      const d = t.data;
      let start = 0, found = false;
      for (let i = 0; i < d.length;) {
        let j = i + 1;
        while (j < d.length && (d[j] & 0xc0) === 0x80) j++;
        const r = hit(decodeKeys({ t: 'text', data: d.subarray(i, j) })[0]);
        if (r) { if (i > start) typed.push({ t: 'text', data: d.subarray(start, i) }); runIt(r); start = j; found = true; }
        i = j;
      }
      if (found && start < d.length) typed.push({ t: 'text', data: d.subarray(start) });
      return found;
    }
    if (t.t !== 'seq' && t.t !== 'intr' && t.t !== 'esc') return false;
    const r = hit(decodeKeys(t)[0]);
    if (!r) return false;
    runIt(r);
    return true;
  }

  /** A note in the status line; it goes away by itself. */
  private say(text: string, ms = NOTE_MS): void {
    this.note = plainWords(text);
    if (this.noteTimer) clearTimeout(this.noteTimer);
    this.noteTimer = setTimeout(() => { this.noteTimer = null; this.note = ''; this.invalidate(); }, ms);
    this.invalidate();
  }

  private onKey(k: Key): void {
    const ui = this.ui;
    const ch = k.name === 'char' && !k.ctrl && !k.alt ? k.ch ?? '' : '';
    if (k.paste && ui.mode !== 'prompt' && !(ui.mode === 'help' && ui.v.search) && !(ui.mode === 'goto' && ui.v.search) && !(ui.mode === 'copy' && this.copy?.prompt)) return; // pasted text never runs a command
    switch (ui.mode) {
      case 'pass': return;
      case 'prefix': return this.command(k);
      case 'copy': return this.copyKey(k, ch);
      case 'resize': {
        const side = sideOf(k);
        if (side) return this.resizeFocused(side);
        // Esc, Enter or r again end it (as in the terminal app people come from); any other key does nothing.
        if (k.name !== 'esc' && k.name !== 'enter' && k.name !== 'prefix' && ch !== 'r') return;
        this.flushLayout();
        return this.setUi(k.name === 'prefix' ? { mode: 'prefix' } : this.rest);
      }
      case 'help': return this.helpKey(ui.v, k, ch);
      case 'confirm': {
        if (ch !== 'y' && ch !== 'Y' && k.name !== 'enter') return this.setUi(ui.back ?? this.rest); // Enter or y closes; Esc and any other key keep
        this.setUi(this.rest);
        if (ui.what === 'worktree') return void this.removeWorktree(ui.id, ui.path ?? '', ui.step ?? 0);
        if (ui.what === 'pane') this.closePane(ui.id);
        else if (ui.what === 'tab') void this.closeTab(ui.id);
        else void this.closeWorkspace(ui.id);
        return;
      }
      case 'menu': {
        if (k.name === 'esc' || ch === 'q') return this.setUi(this.rest);
        if (k.name === 'prefix') return this.setUi({ mode: 'prefix' });
        if (k.name === 'up' || ch === 'k') ui.sel = stepItem(ui.menu, ui.sel, -1);
        else if (k.name === 'down' || ch === 'j' || k.name === 'tab') ui.sel = stepItem(ui.menu, ui.sel, 1);
        else if (k.name === 'enter') { const row = ui.menu.rows[ui.sel]; this.ui = this.rest; if (row) this.runMenu(row); }
        return this.invalidate();
      }
      case 'navigate': return this.navigateKey(ui, k, ch);
      case 'goto': return this.gotoKey(ui.v, k, ch);
      case 'settings': return this.settingsKey(ui.v, k, ch);
      case 'prompt': {
        if (ui.busy) return;
        if (k.name === 'esc' || k.name === 'prefix') return this.setUi(this.rest);
        if (k.name === 'enter') return void this.submit(ui);
        const f = editKey(ui.value, k); // the field's keys; ^c clears it
        if (!f) return;
        ui.value = f;
        ui.error = '';
        return this.invalidate();
      }
    }
  }

  // ---------- keys from the config ----------

  private setKeymap(keys: unknown): void {
    this.keymap = buildKeymap(keys);
    this.direct = hasDirect(this.keymap);
    if (this.keymap.problems.length) this.diagnose(`config: ${this.keymap.problems[0]}${this.keymap.problems.length > 1 ? ` (and ${this.keymap.problems.length - 1} more)` : ''}`);
  }

  /** A line at the top right, in yellow, for ten seconds: something in the config was not used. */
  private diagnose(text: string): void {
    this.diag = plainWords(text).slice(0, 200);
    if (this.diagTimer) clearTimeout(this.diagTimer);
    this.diagTimer = setTimeout(() => { this.diagTimer = null; this.diag = ''; this.invalidate(); }, 10_000);
    this.invalidate();
  }

  /** Read the config again (prefix shift+r): the keys, the commands and the settings; everything is drawn again. */
  private reloadConfig(): void {
    let tui: { keys?: unknown } | undefined;
    try { tui = loadConfig().tui; } catch (e) { return this.diagnose(`config: ${(e as Error).message}`); }
    this.o.tui = tui;
    this.diag = '';
    this.setKeymap(tui?.keys);
    this.applyTheme(this.settings().theme);
    this.say('Config reloaded');
  }

  /** The sessions in the order the agents list shows them (what previous agent, next agent and 1-9 go through). */
  private agentOrder(): string[] {
    return agentRows({ list: this.list, snap: this.snap, focus: this.focus, order: this.prefs.agents }).flatMap((a) => (a.kind === 'agent' && a.paneId ? [a.paneId] : []));
  }

  /**
   * A command of the owner's own (tui.keys.command). `shell` runs it in the background, detached, in the focused
   * pane's folder, with SHIFTBOSS_ACTIVE_PANE_ID and SHIFTBOSS_ACTIVE_PANE_CWD set; nothing of it reaches a pane.
   */
  private runCustom(i: number): void {
    const c = this.keymap.custom[i];
    if (!c) return;
    const cwd = this.cwdNow() ?? process.cwd();
    const env = { ...process.env, SHIFTBOSS_ACTIVE_PANE_ID: this.focus ?? '', SHIFTBOSS_ACTIVE_PANE_CWD: cwd, SHIFTBOSS_ACTIVE_WORKSPACE_ID: this.ws ?? '', SHIFTBOSS_ACTIVE_TAB_ID: this.tab ?? '' };
    const argv = process.platform === 'win32' ? ['cmd.exe', '/d', '/c', c.command] : ['/bin/sh', '-c', c.command];
    if (c.type === 'shell') {
      try { const p = Bun.spawn(argv, { cwd: existsSync(cwd) ? cwd : process.cwd(), env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }); p.unref(); }
      catch (e) { this.say(`The command did not start: ${plainWords((e as Error).message)}`, 8000); }
      return;
    }
    void this.openTemporary(argv, cwd, env, c.type, { width: c.width, height: c.height });
  }

  /**
   * A command that runs in a pane of its own, over the tab (`pane`) or in a box (`popup`), until it ends: a tab of
   * its own in the host that is never saved (host revision 12). Every key goes to it meanwhile; the mouse does
   * nothing. `remove`: a file to delete when it is gone (the scroll-back given to the editor).
   */
  private async openTemporary(argv: string[], cwd: string, env: Record<string, string | undefined>, type: 'pane' | 'popup', size: { width?: string; height?: string }, remove?: string): Promise<boolean> {
    if (!this.ctl || this.hostRev < TEMP_REVISION || !this.ws || this.list.legacy) { this.say('This needs a newer ShiftBoss terminal host', 8000); return false; }
    if (this.overlay) { this.say('A command is open already', 5000); return false; }
    const rect = overlayGeometry(this.layout.main, type, size);
    if (!rect) return false;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && /^(SHIFTBOSS_ACTIVE_|EDITOR$|VISUAL$)/.test(k)) clean[k] = v;
    this.overlay = { pane: null, type, size, remove };
    try {
      const p = await this.ctl.call('spawn', { argv, cwd: existsSync(cwd) ? cwd : process.cwd(), workspace: this.ws, temp: true, agent: 'shell', name: '', label: '', env: clean, cols: rect.body.w, rows: rect.body.h });
      if (this.overlay) this.overlay.pane = String(p?.pane_id ?? '');
      void this.refresh();
      return true;
    } catch (e) {
      this.overlay = null;
      if (remove) try { rmSync(remove, { force: true }); } catch { /* gone */ }
      this.say(`The command did not start: ${plainWords((e as Error).message)}`, 8000);
      return false;
    }
  }

  /** The pane shown over the tab or in a box, while it runs; one the view did not open (it was left open) is taken up too. */
  private overlayView(): PaneView | undefined {
    const id = this.overlay?.pane;
    return id ? this.views.get(id) : undefined;
  }

  /** Where the pane over the tab, or in a box, is: its box and its screen. */
  private overlayRects(): { pane: string; box: Rect; body: Rect; boxed: boolean } | null {
    const o = this.overlay;
    if (!o?.pane || !(this.list.temp ?? []).some((p) => p.pane_id === o.pane)) return null;
    const r = overlayGeometry(this.layout.main, o.type, o.size);
    return r ? { pane: o.pane, ...r } : null;
  }

  /** After every list: the pane over the tab ended (its file goes), or one left open is taken up. */
  private syncOverlay(): void {
    const temp = this.list.temp ?? [];
    const o = this.overlay;
    if (o?.pane && !temp.some((p) => p.pane_id === o.pane)) {
      if (o.remove) try { rmSync(o.remove, { force: true }); } catch { /* gone */ }
      this.overlay = null;
      this.invalidate();
    }
    if (!this.overlay && temp.length) this.overlay = { pane: temp[0].pane_id, type: 'pane', size: {} };
    const shown = this.overlayRects()?.pane ?? null;
    if (shown !== this.overlayShown) { this.overlayShown = shown; this.syncViews(true); }
  }

  /** Prefix e: the focused pane's whole scroll-back in a file, opened with $EDITOR (vi without one) in a pane over the tab; the file goes when the editor ends. */
  private async editScrollback(): Promise<void> {
    const p = this.panes.find((x) => x.pane_id === this.focus);
    if (!p || !this.ctl) return;
    let text = '';
    try { text = String((await this.ctl.call('read', { pane: p.pane_id, lines: 5000 }))?.text ?? ''); } catch (e) { return this.say(plainWords((e as Error).message), 8000); }
    const file = join(tmpdir(), `shiftboss-scrollback-${process.pid}-${Date.now()}.txt`);
    try { writeFileSync(file, text.replace(/\n*$/, '\n'), { mode: 0o600 }); } catch (e) { return this.say(`The scroll-back could not be written: ${plainWords((e as Error).message)}`, 8000); }
    const argv = process.platform === 'win32' ? ['cmd.exe', '/d', '/c', `${process.env.EDITOR || 'notepad'} "${file}"`] : ['/bin/sh', '-c', '${EDITOR:-vi} "$1"; rm -f "$1"', 'sh', file];
    if (await this.openTemporary(argv, p.cwd_now || p.cwd, { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL }, 'pane', {}, file)) this.showNotice({ pane: p.pane_id, kind: 'finished', title: 'opened scrollback', body: `focused pane ${p.pane_id}` });
  }

  // ---------- settings ----------

  /** What is in use: the choices made in the settings box, else the config's (tui.theme, tui.indicators, tui.sound, tui.toasts), else the defaults. */
  private settings(): Settings {
    const c = this.o.tui ?? {}, p = this.prefs;
    const toasts = p.toasts ?? (['off', 'inside', 'terminal', 'system'].includes(String(c.toasts)) ? (c.toasts as Settings['toasts']) : 'off');
    // With auto_switch the terminal's light or dark look picks it (a pick in the settings lasts until that look changes).
    const tc = this.themeCfg().cfg;
    return { theme: themeFor(tc, this.dark, tc.autoSwitch ? null : themeName(p.theme)), symbols: p.symbols ?? c.indicators === 'symbols', sound: p.sound ?? c.sound !== false, toasts };
  }

  /** Stage 5: `tui.theme` from the config, read once per config (a name, or name, auto_switch, dark_name, light_name, custom). */
  private themeCfgOf: { raw: unknown; read: ReturnType<typeof readThemeConfig> } | null = null;
  private themeCfg(): ReturnType<typeof readThemeConfig> {
    const raw = this.o.tui?.theme;
    if (!this.themeCfgOf || this.themeCfgOf.raw !== raw) this.themeCfgOf = { raw, read: readThemeConfig(raw) };
    return this.themeCfgOf.read;
  }
  /** The outer terminal's look as it last said (true dark, false light), null while it has not; a report (997) wins over a guess from its background. */
  private dark: boolean | null = null;
  private darkFromReport = false;

  /** The terminal told its look (asked at the start, and again whenever it changes when it can say so): with auto_switch, the theme follows. */
  private appearance(dark: boolean, reported: boolean): void {
    if (!reported && this.darkFromReport) return;
    if (reported) this.darkFromReport = true;
    if (this.dark === dark) return;
    this.dark = dark;
    if (this.themeCfg().cfg.autoSwitch && this.ui.mode !== 'settings') this.applyTheme(this.settings().theme);
  }

  /** Show a look (`name`), with the marks as chosen; everything is drawn again in it. */
  private applyTheme(name: string, symbols = this.settings().symbols): void {
    this.th = pickTheme(process.env, process.platform, { name, symbols, custom: customFor(this.themeCfg().cfg, this.dark) });
    this.front = null;
    this.invalidate();
  }

  /** Keep a choice (tui.json) and use it. */
  private keepSetting(next: Settings): void {
    this.prefs = { ...this.prefs, theme: next.theme, symbols: next.symbols, sound: next.sound, toasts: next.toasts };
    savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs);
    this.applyTheme(next.theme, next.symbols);
  }

  /** The keys of the settings box: Tab or Left and Right the section, Up and Down the choice (a look shows at once), Enter or Space applies, Esc closes and puts the old look back. */
  private settingsKey(v: SettingsView, k: Key, ch: string): void {
    const s = this.settings(), section = SECTIONS[v.section], n = choices(section).length;
    const toSection = (d: number) => { v.section = (v.section + d + SECTIONS.length) % SECTIONS.length; const o = openSettings(this.settings(), v.section); v.selected = o.selected; if (section === 'theme') this.applyTheme(v.original); };
    if (k.name === 'esc' || k.name === 'prefix') { if (s.theme !== this.th.name) this.applyTheme(s.theme); return this.setUi(this.rest); }
    if ((k.name === 'tab' && !k.shift) || k.name === 'right' || ch === 'l') toSection(1);
    else if (k.name === 'tab' || k.name === 'left' || ch === 'h') toSection(-1);
    else if (k.name === 'up' || ch === 'k' || k.name === 'down' || ch === 'j') {
      v.selected = Math.max(0, Math.min(n - 1, v.selected + (k.name === 'up' || ch === 'k' ? -1 : 1)));
      if (section === 'theme') this.applyTheme(choices('theme')[v.selected]); // shown at once
    } else if (k.name === 'enter' || ch === ' ') return this.settingsApply(v);
    else return;
    this.invalidate();
  }

  /** Apply the picked choice: the look is kept and the box closes; the other choices are kept and it stays open. */
  private settingsApply(v: SettingsView): void {
    const section = SECTIONS[v.section];
    this.keepSetting(choose(section, v.selected, this.settings()));
    if (section === 'theme') { v.original = this.settings().theme; return this.setUi(this.rest); }
    this.invalidate();
  }

  /** The mouse on the settings box: a tab, a choice (applied at once, a look shown), the buttons; a click outside closes. */
  private settingsMouse(v: SettingsView, m: Extract<Token, { t: 'mouse' }>): void {
    const h = this.settingsHits;
    if (m.motion || !m.down || m.wheel) return;
    if (!h.box || !inRect(h.box, m.x, m.y) || (h.close && inRect(h.close, m.x, m.y))) return this.settingsKey(v, { name: 'esc' }, '');
    if (m.button !== 0) return;
    if (h.apply && inRect(h.apply, m.x, m.y)) return this.settingsApply(v);
    const tab = h.tabs.find((t) => inRect(t.rect, m.x, m.y));
    if (tab) {
      if (SECTIONS[v.section] === 'theme' && this.th.name !== v.original) this.applyTheme(v.original);
      v.section = tab.index; v.selected = openSettings(this.settings(), tab.index).selected;
      return this.invalidate();
    }
    const c = h.choices.find((t) => inRect(t.rect, m.x, m.y));
    if (!c) return;
    v.selected = c.index;
    if (SECTIONS[v.section] === 'theme') this.applyTheme(choices('theme')[c.index]);
    else this.settingsApply(v);
    this.invalidate();
  }

  // ---------- the keys screen ----------

  private openHelp(): void { this.setUi({ mode: 'help', v: { filter: field('', { max: 64 }), search: false, scroll: 0 } }); }

  private helpList(v: HelpView) { return helpLines(filterHelp(helpGroups(this.keymap, this.prefix.label), v.filter.text)); }

  /** The keys of the keys screen, as in the terminal app people come from: `/` filters, j k and the arrows scroll, Esc, Enter or ? close. */
  private helpKey(v: HelpView, k: Key, ch: string): void {
    const max = this.helpHits.maxScroll, by = (n: number) => { v.scroll = Math.max(0, Math.min(max, v.scroll + n)); };
    const ctrl = k.name === 'char' && k.ctrl && !k.alt ? k.ch : '';
    if (v.search) {
      if (k.name === 'esc') { v.search = false; v.filter = field('', { max: 64 }); v.scroll = 0; return this.invalidate(); }
      if (k.name === 'enter') return this.setUi(this.rest);
      if (k.name === 'up' || ctrl === 'p') by(-1);
      else if (k.name === 'down' || ctrl === 'n') by(1);
      else if (k.name === 'pageup') by(-8);
      else if (k.name === 'pagedown') by(8);
      else { const f = editKey(v.filter, k); if (!f) return; if (f.text !== v.filter.text) v.scroll = 0; v.filter = f; }
      return this.invalidate();
    }
    if (k.name === 'esc' || k.name === 'enter' || ch === '?' || k.name === 'prefix') return this.setUi(this.rest);
    if (k.name === 'home') v.scroll = 0;
    else if (k.name === 'end') v.scroll = max;
    else if (k.name === 'up' || ch === 'k') by(-1);
    else if (k.name === 'down' || ch === 'j') by(1);
    else if (k.name === 'pageup') by(-8);
    else if (k.name === 'pagedown') by(8);
    else if (ch === '/') { v.search = true; v.scroll = 0; }
    else return;
    this.invalidate();
  }

  /** The mouse on the keys screen: the wheel scrolls three rows, the scroll bar jumps, its button closes, and so does a click outside. */
  private helpMouse(v: HelpView, m: Extract<Token, { t: 'mouse' }>): void {
    const h = this.helpHits;
    if (m.motion || !m.down) return;
    if (m.wheel) { v.scroll = Math.max(0, Math.min(h.maxScroll, v.scroll + 3 * m.wheel)); return this.invalidate(); }
    if (!h.box || !inRect(h.box, m.x, m.y)) return this.setUi(this.rest);
    if (m.button !== 0) return;
    if (h.close && inRect(h.close, m.x, m.y)) return this.helpKey(v, { name: 'esc' }, '');
    if (h.bar && inRect(h.bar, m.x, m.y)) { v.scroll = Math.round((h.maxScroll * (m.y - h.bar.y)) / Math.max(1, h.bar.h - 1)); return this.invalidate(); }
  }

  // ---------- navigate mode ----------

  /** The workspaces in the sidebar's order, the ones the cursor of navigate mode goes over. */
  private navTargets(): string[] { return [...this.list.workspaces].sort((a, b) => a.number - b.number).map((w) => w.workspace_id); }

  /**
   * Navigate mode, as in the terminal app people come from: Up and Down move a cursor over the workspaces in the
   * sidebar (round at the ends), Enter goes there, 1-9 go straight to that workspace; h j k l and Left and Right move
   * the pane focus and stay; Tab and Shift+Tab go to the next or previous pane and leave; every key that works after
   * the prefix works here without it, and leaves (rename and close a workspace act on the one under the cursor). Esc
   * or the prefix leave.
   */
  private navigateKey(ui: Extract<Ui, { mode: 'navigate' }>, k: Key, ch: string): void {
    const ws = this.navTargets();
    if (k.name === 'esc' || k.name === 'prefix') return this.setUi(this.rest);
    if (k.name === 'up' || k.name === 'down') {
      if (!ws.length) return;
      const i = ui.ws ? ws.indexOf(ui.ws) : -1;
      ui.ws = ws[i < 0 ? (k.name === 'up' ? ws.length - 1 : 0) : (i + (k.name === 'up' ? -1 : 1) + ws.length) % ws.length];
      return this.invalidate();
    }
    if (k.name === 'enter') { this.ui = this.rest; this.invalidate(); if (ui.ws) this.gotoWorkspace(ui.ws); return; }
    if (/^[1-9]$/.test(ch)) {
      const w = ws[Number(ch) - 1];
      if (!w) return;
      this.ui = this.rest; this.invalidate();
      return this.gotoWorkspace(w);
    }
    if (k.name === 'tab') { this.ui = this.rest; this.invalidate(); return this.focusBeside(k.shift ? -1 : 1); }
    const side = k.name === 'left' ? 'left' : k.name === 'right' ? 'right' : !k.ctrl && !k.alt ? ({ h: 'left', j: 'down', k: 'up', l: 'right' } as const)[ch as 'h'] : undefined;
    if (side) { this.focusSide(side); return this.invalidate(); }
    const c = resolve(this.keymap, k, true);
    if (!c || ('name' in c && c.name === 'navigate')) return;
    if ('custom' in c) { this.ui = this.rest; this.invalidate(); return this.runCustom(c.custom); }
    if (c.name === 'rename-workspace') { this.ui = this.rest; return this.askRename('rename-workspace', ui.ws); }
    if (c.name === 'close-workspace') { this.ui = this.rest; return this.askCloseWorkspace(ui.ws, { mode: 'navigate', ws: ui.ws }); }
    const back: Ui = { mode: 'navigate', ws: ui.ws };
    this.command(k);
    // A close asked from here goes back here when the answer is no, as in the terminal app people come from.
    if (this.ui.mode === 'confirm' && !this.ui.back) this.ui.back = back;
  }

  // ---------- Go to ----------

  private gotoList(v: GotoView) {
    const stuck = new Set([...this.views.values()].filter((x) => x.state === 'lost').map((x) => x.id));
    return gotoRows(this.list, this.snap, { query: v.query.text, filter: v.filter, focus: this.focus, stuck });
  }

  /** Go to opens on the pane that has the focus. */
  private openGoto(): void {
    const v = gotoView();
    v.sel = this.focus ? { kind: 'pane', id: this.focus } : null;
    this.setUi({ mode: 'goto', v });
  }

  /** Open what the picked row is: a terminal gets the focus, a workspace is gone to. */
  private gotoAccept(v: GotoView): void {
    const rows = this.gotoList(v), i = gotoSelected(rows, v.sel);
    if (i === null) return;
    const t = rows[i].target;
    this.ui = this.rest;
    this.invalidate();
    if (t.kind === 'pane') this.focusPane(t.id); else this.gotoWorkspace(t.id);
  }

  /** The keys of the Go to box, as in the terminal app people come from: searching, or moving and filtering. */
  private gotoKey(v: GotoView, k: Key, ch: string): void {
    const rows = () => this.gotoList(v);
    if (k.name === 'esc') { if (v.search) v.search = false; else return this.setUi(this.rest); return this.invalidate(); }
    if (k.name === 'prefix') return this.setUi(this.rest);
    if (k.name === 'enter') return this.gotoAccept(v);
    const ctrl = k.name === 'char' && k.ctrl && !k.alt ? k.ch : '';
    if (v.search) {
      if (k.name === 'up' || ctrl === 'p') v.sel = gotoMove(rows(), v.sel, -1);
      else if (k.name === 'down' || ctrl === 'n') v.sel = gotoMove(rows(), v.sel, 1);
      else { const f = editKey(v.query, k); if (!f) return; if (f.text !== v.query.text) { v.filter = null; v.sel = null; } v.query = f; }
      return this.invalidate();
    }
    if (k.name === 'left' || k.name === 'right') v.sel = gotoSection(rows(), v.sel, k.name === 'right');
    else if (k.name === 'backspace') { if (v.filter) { v.filter = null; v.sel = null; } }
    else if (k.name === 'home') { v.sel = null; v.scroll = 0; }
    else if (k.name === 'end' || ch === 'G') { const r = rows(); v.sel = r.length ? r[r.length - 1].target : null; }
    else if (ch === '/') { v.search = true; v.filter = null; }
    else if (k.name === 'down' || ch === 'j') v.sel = gotoMove(rows(), v.sel, 1);
    else if (k.name === 'up' || ch === 'k') v.sel = gotoMove(rows(), v.sel, -1);
    else if (ctrl === 'd') v.sel = gotoMove(rows(), v.sel, 8);
    else if (ctrl === 'u') v.sel = gotoMove(rows(), v.sel, -8);
    else if (ch === 'b' || ch === 'w' || ch === 'i' || ch === 'd') { v.query = { ...v.query, text: '', cursor: 0 }; v.filter = ({ b: 'blocked', w: 'working', i: 'idle', d: 'done' } as const)[ch]; v.sel = null; }
    else if (ch === 'a') { v.query = { ...v.query, text: '', cursor: 0 }; v.filter = null; v.sel = null; }
    else return;
    this.invalidate();
  }

  /** The mouse on the Go to box: the row under the pointer is picked, a click opens it, the wheel scrolls three rows, the scroll bar jumps, a click outside closes. */
  private gotoMouse(v: GotoView, m: Extract<Token, { t: 'mouse' }>): void {
    const h = this.gotoHits, inBox = !!h.box && inRect(h.box, m.x, m.y);
    const row = h.rows.find((r) => r.y === m.y && m.x >= r.x0 && m.x <= r.x1);
    const rows = this.gotoList(v);
    if (m.motion && !m.wheel) { if (row && !(v.sel && rows[row.index] && rows[row.index].target.id === v.sel.id && rows[row.index].target.kind === v.sel.kind)) { v.sel = rows[row.index]?.target ?? v.sel; this.invalidate(); } return; }
    if (!m.down) return;
    if (m.wheel) {
      if (!h.body) return;
      const max = Math.max(0, rows.length - h.body.h), next = Math.max(0, Math.min(max, v.scroll + 3 * m.wheel));
      v.scroll = next;
      const i = gotoSelected(rows, v.sel) ?? 0, keep = Math.max(next, Math.min(next + h.body.h - 1, i));
      if (rows[keep]) v.sel = rows[keep].target;
      return this.invalidate();
    }
    if (!inBox) return this.setUi(this.rest);
    if (m.button !== 0) return;
    if (h.bar && inRect(h.bar, m.x, m.y) && h.body) {
      const max = Math.max(0, rows.length - h.body.h);
      v.scroll = Math.round((max * (m.y - h.bar.y)) / Math.max(1, h.bar.h - 1));
      const i = gotoSelected(rows, v.sel) ?? 0, keep = Math.max(v.scroll, Math.min(v.scroll + h.body.h - 1, i));
      if (rows[keep]) v.sel = rows[keep].target;
      return this.invalidate();
    }
    if (row && rows[row.index]) { v.sel = rows[row.index].target; return this.gotoAccept(v); }
  }

  /** The key after the prefix (keys.ts, commandFor). A key with no command is dropped. */
  private command(k: Key): void {
    this.ui = this.rest; // after the command, back to copy mode when it was on (and its pane still has the focus)
    this.invalidate();
    if (k.name === 'prefix') return this.act({ name: 'send-prefix' });
    const r = resolve(this.keymap, k, true);
    if (!r) return;
    if ('custom' in r) return this.runCustom(r.custom);
    this.act(r);
  }

  /** One action, whatever key gave it (keymap.ts). */
  private act(c: Command): void {
    switch (c.name) {
      case 'send-prefix': return this.typeToFocused([Uint8Array.of(this.prefix.byte)]); // prefix twice: the key itself
      case 'leave': return void this.finish(0);
      case 'help': return this.openHelp();
      case 'sidebar': return this.toggleSide();
      case 'focus-left': return this.focusSide('left');
      case 'focus-right': return this.focusSide('right');
      case 'focus-up': return this.focusSide('up');
      case 'focus-down': return this.focusSide('down');
      case 'pane-next': return this.focusBeside(1);
      case 'pane-prev': return this.focusBeside(-1);
      case 'goto-tab': return this.gotoTab([...this.wsTabs()].sort((a, b) => a.number - b.number)[(c.n ?? 1) - 1]?.tab_id); // the Nth tab in the row
      case 'goto-workspace': { const w = this.spaceOrderIds()[(c.n ?? 1) - 1]; return w ? this.gotoWorkspace(w) : undefined; }
      case 'workspace-prev': case 'workspace-next': {
        const order = this.spaceOrderIds(), i = this.ws ? order.indexOf(this.ws) : -1;
        if (order.length < 2) return;
        return this.gotoWorkspace(order[(Math.max(0, i) + (c.name === 'workspace-next' ? 1 : -1) + order.length) % order.length]);
      }
      case 'agent-prev': case 'agent-next': case 'focus-agent': {
        const ids = this.agentOrder();
        if (!ids.length) return;
        if (c.name === 'focus-agent') { const id = ids[(c.n ?? 1) - 1]; return id ? this.focusPane(id) : undefined; }
        const i = this.focus ? ids.indexOf(this.focus) : -1;
        return this.focusPane(ids[i < 0 ? (c.name === 'agent-next' ? 0 : ids.length - 1) : (i + (c.name === 'agent-next' ? 1 : -1) + ids.length) % ids.length]);
      }
      case 'last-pane': { const prev = this.tab ? this.prevFocus.get(this.tab) : undefined; return prev && this.panes.some((p) => p.pane_id === prev) ? this.focusPane(prev) : undefined; }
      case 'resize-left': case 'resize-down': case 'resize-up': case 'resize-right': {
        if (this.layout.panes.length < 2) return;
        this.resizeFocused(c.name.slice(7) as Side);
        return this.flushLayout();
      }
      case 'reload': return this.reloadConfig();
      case 'settings': return this.setUi({ mode: 'settings', v: openSettings(this.settings()) });
      case 'open-toast': return this.openNotice();
      case 'edit-scrollback': return void this.editScrollback();
      case 'clear-pane': {
        if (!this.focus) return;
        if (this.hostRev < ARRANGE_REVISION) return this.say('Clearing a pane needs a newer ShiftBoss terminal host', 5000);
        return void this.ctl?.call('clear', { pane: this.focus }, 3000).catch(() => {});
      }
      case 'swap-left': case 'swap-down': case 'swap-up': case 'swap-right': return this.swapWith(this.sideNeighbour(c.name.slice(5) as Side));
      case 'tab-next': return this.stepTab(1);
      case 'tab-prev': return this.stepTab(-1);
      case 'new-tab': return this.askNewTab();
      case 'close-tab': return this.askCloseTab(this.tab);
      case 'rename-tab': return this.askRename('rename-tab', this.tab);
      case 'new-workspace': return void this.newWorkspace();
      case 'rename-workspace': return this.askRename('rename-workspace', this.ws);
      case 'close-workspace': return this.askCloseWorkspace(this.ws);
      case 'goto': return this.openGoto();
      case 'navigate': return this.setUi({ mode: 'navigate', ws: this.ws });
      case 'split-side': return void this.split(this.focus, 'row');
      case 'split-stack': return void this.split(this.focus, 'col');
      case 'close-pane': return this.askClosePane(this.focus);
      case 'rename-pane': return this.askRename('rename-pane', this.focus);
      case 'zoom': return this.toggleZoom(this.focus);
      case 'resize': return this.startResize(this.focus);
      case 'scroll': return void this.enterCopy();
      case 'scroll-page': { if (this.enterCopy()) this.copyPage(-1, false); return; }
      case 'mouse': this.mouse = !this.mouse; return this.say(this.mouse ? 'Mouse on' : `Mouse off: your terminal selects text. ${this.prefix.label} M turns it back on`);
      case 'tab-move-prev': case 'tab-move-next': {
        const order = this.tabOrderIds(), i = this.tab ? order.indexOf(this.tab) : -1;
        const to = i + (c.name === 'tab-move-next' ? 1 : -1);
        if (i < 0 || to < 0 || to >= order.length) return;
        return void this.moveInOrder('tab_move', { tab: this.tab! }, order, this.tab!, to);
      }
    }
  }

  private scrollBy(v: PaneView, lines: number): void {
    v.scroll = Math.max(0, Math.min(v.emu.scrollMax, v.scroll + lines));
    v.lastBase = v.emu.scrollMax;
    this.invalidate();
  }

  // ---------- copy mode ----------

  /** Where the owner goes back to once a dialog, a menu or a command is done: copy mode while it is on for the focused pane. */
  private get rest(): Ui { return this.copy && this.copy.pane === this.focus ? { mode: 'copy' } : { mode: 'pass' }; }

  /**
   * Copy mode on the focused pane: a cursor of its own, starting where the pane's cursor is (or at the bottom left of
   * what shows when that is hidden or scrolled away); the pane's output keeps coming. False when there is no pane.
   */
  private enterCopy(): boolean {
    const v = this.focus ? this.views.get(this.focus) : undefined;
    if (!v || v.state !== 'live') return false;
    if (this.copy?.pane === v.id) { this.setUi({ mode: 'copy' }); return true; }
    if (this.copy) this.leaveCopy(false);
    this.clearSel();
    const c = v.emu.cursor, shown = v.scroll === 0 && !v.modes.modes.cursorHidden;
    const line = shown ? v.emu.top(0) + c.y : v.emu.top(v.scroll) + Math.max(0, Math.min(v.rows, v.emu.rows) - 1);
    this.copy = { pane: v.id, cursor: v.emu.mark(line), col: shown ? c.x : 0, entry: v.scroll, sel: null, prompt: null, query: '', dir: null, matches: [], current: null, matchMark: null, matchLine: 0 };
    this.setUi({ mode: 'copy' });
    return true;
  }

  /** Leave copy mode: with `copy`, the selection (or else the match the cursor is on) goes to the clipboard first. The pane goes back to where it was scrolled. */
  private leaveCopy(copy: boolean): void {
    const c = this.copy;
    if (!c) return;
    const v = this.views.get(c.pane);
    if (copy && v) {
      const range = c.sel ? this.selRange() : this.currentMatch();
      const text = range ? selectedText(v.emu, range[0], range[1]) : '';
      if (text.trim()) this.toClipboard(text);
    }
    this.copy = null;
    c.cursor.drop(); if (c.sel) c.sel.anchor.drop(); c.matchMark?.drop();
    this.clearSel();
    if (v) { v.scroll = Math.max(0, Math.min(v.emu.scrollMax, c.entry)); v.lastBase = v.emu.scrollMax; }
    if (this.ui.mode === 'copy') this.ui = { mode: 'pass' };
    this.invalidate();
  }

  /** The copy cursor's line now (it follows its text as the pane prints), or null once that line is gone. */
  private copyLine(): number | null {
    const l = this.copy?.cursor.line() ?? -1;
    return l < 0 ? null : l;
  }

  /** The matches of the last search where they are now (lines move when old ones are dropped), or none once that cannot be told. */
  private copyMatches(): Match[] {
    const c = this.copy;
    if (!c || !c.matches.length || !c.matchMark) return [];
    const now = c.matchMark.line();
    if (now < 0) return [];
    const d = now - c.matchLine;
    return d ? c.matches.map((m) => ({ start: { line: m.start.line + d, col: m.start.col }, end: { line: m.end.line + d, col: m.end.col } })) : c.matches;
  }

  private currentMatch(): [Pos, Pos] | null {
    const c = this.copy, m = c && c.current !== null ? this.copyMatches()[c.current] : undefined;
    return m ? [m.start, m.end] : null;
  }

  /** Put the copy cursor at a line and column (kept inside the text), show it, and carry the selection along. */
  private setCopyCursor(line: number, col: number, reserveBar = false): void {
    const c = this.copy, v = c ? this.views.get(c.pane) : undefined;
    if (!c || !v) return;
    const l = Math.max(0, Math.min(v.emu.count - 1, line));
    c.cursor.drop(); c.cursor = v.emu.mark(l);
    c.col = Math.max(0, Math.min(v.emu.cols - 1, col));
    // Bring it into view: the least scrolling that shows it (above the mode bar, after a search).
    const rows = Math.min(v.rows, v.emu.rows), base = v.emu.scrollMax, room = Math.max(0, rows - (reserveBar ? 2 : 1));
    let top = v.emu.top(v.scroll);
    if (l < top) top = l; else if (l > top + room) top = l - room;
    v.scroll = Math.max(0, Math.min(base, base - top)); v.lastBase = base;
    this.syncCopySel();
    this.invalidate();
  }

  /** The highlight follows the copy cursor while a selection is being made with the keys. */
  private syncCopySel(): void {
    const c = this.copy, v = c ? this.views.get(c.pane) : undefined, line = this.copyLine();
    if (!c || !v || !c.sel || line === null) return;
    const a = c.sel.anchor.line();
    if (a < 0) { c.sel = null; return this.clearSel(); }
    if (this.sel) { this.sel.anchor.drop(); this.sel.head.drop(); }
    const w = v.emu.cols;
    const [ac, hc] = c.sel.kind === 'char' ? [c.sel.col, c.col] : a <= line ? [0, w - 1] : [w - 1, 0];
    this.sel = { pane: c.pane, anchor: v.emu.mark(a), anchorCol: ac, head: v.emu.mark(line), headCol: hc, live: true, text: '' };
    this.invalidate();
  }

  /** A page up (-1) or down (1), or half of one: the cursor and the view move together. */
  private copyPage(dir: 1 | -1, half: boolean): void {
    const c = this.copy, v = c ? this.views.get(c.pane) : undefined, line = this.copyLine();
    if (!c || !v || line === null) return;
    const n = pageLines(Math.min(v.rows, v.emu.rows), half);
    v.scroll = Math.max(0, Math.min(v.emu.scrollMax, v.scroll - dir * n)); v.lastBase = v.emu.scrollMax;
    this.setCopyCursor(line + dir * n, c.col);
  }

  /** Search from the cursor (`repeat`: on from the match the cursor stands on, for n and N). */
  private copySearch(query: string, dir: 1 | -1, repeat: boolean): void {
    const c = this.copy, v = c ? this.views.get(c.pane) : undefined, line = this.copyLine();
    if (!c || !v || line === null || !query) return;
    const cur: Pos = { line, col: c.col };
    const prev = repeat ? this.copyMatches()[c.current ?? -1] : undefined;
    const on = prev && prev.start.line === cur.line && prev.start.col === cur.col ? prev : null;
    const matches = findAll(v.emu, query);
    c.matchMark?.drop();
    c.query = query;
    if (!repeat) c.dir = dir;
    c.matches = matches;
    c.current = pickMatch(matches, cur, dir, on);
    c.matchLine = matches.length ? matches[0].start.line : 0;
    c.matchMark = matches.length ? v.emu.mark(c.matchLine) : null;
    if (c.current !== null) { const m = matches[c.current]; this.setCopyCursor(m.start.line, m.start.col, true); }
    this.invalidate();
  }

  /** A key in copy mode. The keys are the ones of the terminal app people come from. */
  private copyKey(k: Key, ch: string): void {
    const c = this.copy, v = c ? this.views.get(c.pane) : undefined, line = this.copyLine();
    if (!c || !v || line === null) { if (c) this.leaveCopy(false); else this.setUi({ mode: 'pass' }); return; }
    if (c.prompt) { // the search line has the keys
      const p = c.prompt;
      if (k.name === 'esc') c.prompt = null;
      else if (k.name === 'enter') { c.prompt = null; this.copySearch(p.field.text, p.dir, false); }
      else if (k.name === 'char' && k.ctrl && !k.alt && k.ch === 'v') { // stage 5: the system clipboard, where this computer has one
        void readClipboard().then((t) => {
          if (t === null) return this.say('No clipboard to read here: paste with your terminal instead', 4000);
          const line = clipboardLine(t);
          if (this.copy === c && c.prompt === p && line) { for (const ch of line) { const f = editKey(p.field, { name: 'char', ch, paste: true }); if (f) p.field = f; } this.invalidate(); }
        });
      }
      else { const f = editKey(p.field, k); if (f) p.field = f; }
      return this.invalidate();
    }
    if (k.paste) return;
    if (k.name === 'prefix') return this.setUi({ mode: 'prefix' });
    if (k.name === 'esc') {
      // The first Esc clears a selection and a search; the next one leaves.
      if (c.sel || c.query || c.matches.length || c.dir) {
        if (c.sel) { c.sel.anchor.drop(); c.sel = null; }
        c.matchMark?.drop(); c.matchMark = null;
        c.query = ''; c.dir = null; c.matches = []; c.current = null;
        this.clearSel();
        return this.invalidate();
      }
      return this.leaveCopy(false);
    }
    if (k.name === 'enter') return this.leaveCopy(true);
    const ctrl = k.name === 'char' && !!k.ctrl && !k.alt ? k.ch : '';
    switch (k.name) {
      case 'left': return this.setCopyCursor(line, c.col - 1);
      case 'right': return this.setCopyCursor(line, c.col + 1);
      case 'up': return this.setCopyCursor(line - 1, c.col);
      case 'down': return this.setCopyCursor(line + 1, c.col);
      case 'pageup': return this.copyPage(-1, false);
      case 'pagedown': return this.copyPage(1, false);
      case 'home': return this.setCopyCursor(line, 0);
      case 'end': return this.setCopyCursor(line, lineEnd(v.emu.cells(line)));
    }
    if (ctrl === 'b') return this.copyPage(-1, false);
    if (ctrl === 'f') return this.copyPage(1, false);
    if (ctrl === 'u') return this.copyPage(-1, true);
    if (ctrl === 'd') return this.copyPage(1, true);
    if (!ch) return;
    switch (ch) {
      case 'q': return this.leaveCopy(false);
      case 'y': return this.leaveCopy(true);
      case 'v': case ' ': case 'V': {
        if (c.sel) c.sel.anchor.drop();
        c.sel = ch === 'V' ? { kind: 'line', anchor: v.emu.mark(line) } : { kind: 'char', anchor: v.emu.mark(line), col: c.col };
        return this.syncCopySel();
      }
      case 'h': return this.setCopyCursor(line, c.col - 1);
      case 'j': return this.setCopyCursor(line + 1, c.col);
      case 'k': return this.setCopyCursor(line - 1, c.col);
      case 'l': return this.setCopyCursor(line, c.col + 1);
      case 'g': { v.scroll = v.emu.scrollMax; return this.setCopyCursor(0, c.col); }
      case 'G': { v.scroll = 0; return this.setCopyCursor(v.emu.count - 1, c.col); }
      case '0': return this.setCopyCursor(line, 0);
      case '$': return this.setCopyCursor(line, lineEnd(v.emu.cells(line)));
      case '^': return this.setCopyCursor(line, firstNonBlank(v.emu.cells(line)));
      case '/': case '?': c.prompt = { dir: ch === '/' ? 1 : -1, field: field('', { max: 256 }) }; return this.invalidate();
      case 'n': case 'N': {
        if (!c.query || !c.dir) return;
        return this.copySearch(c.query, ch === 'n' ? c.dir : (-c.dir as 1 | -1), true);
      }
      case 'w': case 'b': case 'e': case 'W': case 'B': case 'E': {
        const t = wordMotion(v.emu, { line, col: c.col }, ch);
        return this.setCopyCursor(t.line, t.col);
      }
      case '{': case '}': {
        const t = paragraphLine(v.emu, line, ch === '}' ? 1 : -1);
        return t === null ? undefined : this.setCopyCursor(t, c.col);
      }
    }
  }

  private menuState(): MenuState { return { zoomed: this.zoom && this.layout.zoomed, focus: this.focus, rightClicks: this.rightClicks, worktrees: this.worktreeSpaces() }; }

  private openMenu(menu: Menu | null, x: number, y: number): void {
    if (!menu || !menu.rows.some((r) => r)) return;
    this.setUi({ mode: 'menu', menu, rect: placeMenu(menu, x, y, this.cols, this.rows), sel: firstItem(menu) });
  }

  /** What is on screen where, for a click. */
  private hits() {
    const mine = this.tabPanes();
    return {
      tabRowY: this.layout.tooSmall ? null : this.layout.tabRow.y, tabs: this.tabHits.tabs,
      side: this.layout.side, spaceRows: this.sideHits.spaces, agentRows: this.sideHits.agents,
      boxes: this.layout.panes.flatMap((s) => (mine[s.index] ? [{ box: s.box, pane: mine[s.index].pane_id }] : [])),
    };
  }

  /** The pane under a point, its place on screen, and whether the point is on its screen (not its border). */
  private paneAt(x: number, y: number): { pane: string; slot: PaneSlot; inBody: boolean } | null {
    const mine = this.tabPanes();
    for (const slot of this.layout.panes) {
      const p = mine[slot.index];
      if (p && inRect(slot.box, x, y)) return { pane: p.pane_id, slot, inBody: inRect(slot.body, x, y) };
    }
    return null;
  }

  private slotOf(pane: string): PaneSlot | null {
    const mine = this.tabPanes();
    return this.layout.panes.find((s) => mine[s.index]?.pane_id === pane) ?? null;
  }

  /**
   * Scroll a pane's history by the mouse. That changes no mode, as in the terminal app people come from: the
   * keyboard still types into the pane, and the first key typed brings it back to the bottom (typeToFocused).
   * Scroll-back by keys (prefix [) ends when the mouse brings it back to the bottom.
   */
  private scrollView(v: PaneView, lines: number): void {
    this.scrollBy(v, lines);
  }

  /** The scroll bar under a point: on a box's right border, or on the last column of a pane without a box while it is scrolled back. */
  private scrollBarAt(x: number, y: number): { pane: string; slot: PaneSlot } | null {
    const at = this.paneAt(x, y);
    if (!at) return null;
    const v = this.views.get(at.pane), s = at.slot;
    if (!v || v.emu.scrollMax <= 0 || y < s.body.y || y >= s.body.y + s.body.h) return null;
    const onBar = s.boxed ? x === s.box.x + s.box.w - 1 : x === s.body.x + s.body.w - 1 && v.scroll > 0;
    return onBar ? { pane: at.pane, slot: s } : null;
  }

  private onMouse(m: Extract<Token, { t: 'mouse' }>): void {
    const ui = this.ui;
    // The wheel tilted sideways (stage 5): to the focused pane's program when it asked for the mouse; nothing here
    // scrolls sideways, so otherwise nothing happens.
    if (m.hwheel) {
      const v = this.focus ? this.views.get(this.focus) : undefined, at = this.paneAt(m.x, m.y);
      if (v && this.programMouse(v) && at?.inBody && at.pane === v.id) {
        const report = encodeMouse(v.modes.modes, { kind: 'wheel', ...toPane(at.slot.body, m.x, m.y), button: 0, hwheel: m.hwheel, shift: m.shift, alt: m.alt, ctrl: m.ctrl });
        if (report) this.typeToFocused([report]);
      }
      return;
    }
    // Between a press and its release the mouse belongs to what the press started.
    if (this.drag && !m.wheel) {
      if (m.motion) return this.dragMove(m);
      if (!m.down) return this.dragEnd(m);
      this.dragEnd(m); // a press with no release before it: the release was lost
    }
    if (ui.mode === 'resize' && m.down && !m.motion && !m.wheel) { this.flushLayout(); this.ui = this.rest; this.invalidate(); } // the mouse ends resizing by keys
    else if (ui.mode === 'copy' && m.down && !m.motion && !m.wheel) this.leaveCopy(false); // a click leaves copy mode, and then does what it does
    else if (ui.mode === 'prefix') return;
    else if (ui.mode !== 'pass' && ui.mode !== 'copy' && ui.mode !== 'menu') return this.dialogMouse(m);
    if (m.motion && !m.wheel) {
      // The pointer moving with nothing held: what is under it lights up (a menu item, a tab, a button, a row), and
      // a program that asked for every move hears of it.
      this.hoverAt(m.x, m.y);
      this.linkHoverAt(m);
      const v = this.focus ? this.views.get(this.focus) : undefined, at = this.paneAt(m.x, m.y);
      if (v && this.programMouse(v) && (v.modes.modes.mouse & MOUSE_ANY) && at?.inBody && at.pane === v.id) this.mouseToFocused(v, at.slot, m, 'move', m.button);
      return;
    }
    if (!m.down) return;
    if (ui.mode === 'menu') {
      if (m.wheel) return;
      const i = m.button === 0 ? menuRowAt(ui.menu, ui.rect, m.x, m.y) : null;
      this.ui = this.rest;
      this.invalidate();
      if (i !== null) return this.runMenu(ui.menu.rows[i]!);
      return; // its border, or anywhere else: the menu only closes, and the click does nothing more
    }
    const at = this.paneAt(m.x, m.y);
    if (m.wheel) {
      if (this.wheelOutside(m)) return;
      if (!at) return;
      if (at.pane !== this.focus) this.focusPane(at.pane);
      const v = this.views.get(at.pane), now = this.paneAt(m.x, m.y);
      if (!v) return;
      // The wheel is the program's when it asked for the mouse, and arrow keys for a full-screen program that did not.
      if (this.programMouse(v)) { if (now?.inBody) this.mouseToFocused(v, now.slot, m, 'wheel', 0); return; }
      // Stage 6: the wheel during a selection drag scrolls and the selection grows with it.
      const d = this.drag;
      if (d?.kind === 'select' && d.pane === v.id) {
        this.scrollView(v, -m.wheel * this.wheelLines);
        const slot = this.slotOf(v.id);
        if (slot) this.extendSel(d, v, slot, m.x, m.y);
        return;
      }
      const keys = v.state === 'live' && this.ui.mode === 'pass' && v.scroll === 0 ? wheelKeys(v.modes.modes, m.wheel) : null;
      if (keys) return this.typeToFocused([keys]);
      this.scrollView(v, -m.wheel * this.wheelLines);
      return;
    }
    if (m.button === 0 && this.noticeAt && inRect(this.noticeAt, m.x, m.y)) return this.openNotice(); // a click on the card goes there
    if (m.button === 0 && this.cornerAt && this.note && inRect(this.cornerAt, m.x, m.y)) { // a click on a note takes it away
      this.note = ''; if (this.noteTimer) { clearTimeout(this.noteTimer); this.noteTimer = null; }
      return this.invalidate();
    }
    const target = targetAt(this.hits(), m.x, m.y);
    if (m.button === 2) {
      // The menu; or the program's own, for a pane the owner said gets the right-clicks (Ctrl+right-click is still the menu).
      const v = this.focus ? this.views.get(this.focus) : undefined;
      if (v && at?.inBody && at.pane === v.id && this.rightClicks.has(v.id) && this.programMouse(v) && !m.ctrl) { this.mouseToFocused(v, at.slot, m, 'down', 2); this.drag = { kind: 'program', pane: v.id, button: 2 }; return; }
      // Stage 6: a right-click on a tab goes to that tab first, then opens its menu.
      if (target.kind === 'tab' && target.tab !== this.tab) this.gotoTab(target.tab);
      return this.openMenu(menuFor(target, this.menuState()), m.x, m.y);
    }
    if (m.button === 1) { // the middle button means something only to a program
      const v = this.focus ? this.views.get(this.focus) : undefined;
      if (v && this.programMouse(v) && at?.inBody && at.pane === v.id) { this.mouseToFocused(v, at.slot, m, 'down', 1); this.drag = { kind: 'program', pane: v.id, button: 1 }; }
      return;
    }
    if (m.button !== 0) return;
    this.clearSel(); // a plain click takes a selection away
    const on = (s: { x0: number; x1: number; y?: number } | null, y: number) => !!s && m.x >= s.x0 && m.x <= s.x1 && m.y === y;
    const L = this.layout;
    if (inRect(L.side, m.x, m.y)) {
      const h = this.sideHits;
      if (h.foldAt && on(h.foldAt, h.foldAt.y)) return this.toggleSide();
      // The sidebar's edge: hold it and drag to make the sidebar wider or narrower; two quick presses put it back.
      // (Where the edge is comes from the layout, which is new the moment the width changes; the frame's own record of
      // it is one frame older.)
      if (L.sideMode === 'open' && L.side && m.x === L.side.x + L.side.w - 1) {
        const now = Date.now(), twice = now - this.lastEdgeClick <= EDGE_DOUBLE_MS;
        this.lastEdgeClick = twice ? 0 : now;
        if (twice) return this.setSideWidth(null, true);
        this.drag = { kind: 'side-width' };
        return this.setSideWidth(sideWidthAt(m.x), false);
      }
      // The line between the two areas: hold it and drag to give one more of the height.
      if (h.ruleY !== null && m.y === h.ruleY) { this.drag = { kind: 'side-split' }; return; }
      // A list's scroll bar: on its thumb, hold and drag; beside it, the thumb goes there.
      for (const which of ['spaces', 'agents'] as const) {
        const bar = which === 'spaces' ? h.spaceBar : h.agentBar, sc = which === 'spaces' ? h.spaceScroll : h.agentScroll;
        const t = bar ? listThumb(bar.h, sc) : null;
        if (!bar || !t || m.x !== bar.x || m.y < bar.y || m.y >= bar.y + bar.h) continue;
        const row = m.y - bar.y, onThumb = row >= t.top && row < t.top + t.size;
        if (!onThumb) this.setListScroll(which, listStartAtRow(bar.h, sc, row));
        this.drag = { kind: 'list', which, grab: onThumb ? row - t.top : Math.floor(t.size / 2) };
        return;
      }
      if (h.orderAt && on(h.orderAt, h.orderAt.y)) return this.toggleOrder();
      if (h.menuAt && on(h.menuAt, h.menuAt.y)) return this.openMenu(MAIN_MENU, m.x, m.y + 1);
      if (h.newAt && on(h.newAt, h.newAt.y)) return void this.newWorkspace();
      // A workspace's row: a click goes there when let go; dragged up or down, it moves in the order.
      if (target.kind === 'workspace') { this.drag = { kind: 'space-move', ws: target.workspace, y0: m.y, to: null }; return; }
      if (target.kind === 'pane') return this.focusPane(target.pane);
      return;
    }
    if (m.y === L.tabRow.y && inRect(L.tabRow, m.x, m.y)) {
      const t = this.tabHits;
      if (on(t.plus, L.tabRow.y)) return this.askNewTab();
      if (on(t.left, L.tabRow.y)) { this.tabScroll = Math.max(0, t.scroll - 1); return this.invalidate(); }
      if (on(t.right, L.tabRow.y)) { this.tabScroll = Math.min(t.max, t.scroll + 1); return this.invalidate(); }
      // A tab: a click goes there when let go; dragged sideways, it moves in the workspace's order.
      if (target.kind === 'tab') this.drag = { kind: 'tab-move', tab: target.tab, x0: m.x, to: null };
      return;
    }
    if (!at) return;
    // Ctrl and a click on a link: it opens in the browser (a web address only); anywhere else it is a plain click.
    if (m.ctrl && at.inBody) { const link = this.linkUnder(at.pane, at.slot, m.x, m.y); if (link && safeWebUrl(link.uri)) { this.linkHover = null; return this.openUrl(link.uri); } }
    const had = at.pane === this.focus;
    if (!had) this.focusPane(at.pane);
    // Its scroll bar: click or drag to scroll.
    const bar = this.scrollBarAt(m.x, m.y);
    if (bar) { this.drag = { kind: 'scrollbar', pane: bar.pane }; return this.dragMove(m); }
    // The border between two panes: hold it and drag to resize.
    const border = this.borderAt(m.x, m.y);
    if (border) { this.drag = { kind: 'border', divider: border, grab: (border.dir === 'row' ? m.x : m.y) - border.at, moved: false }; return; }
    const now = this.paneAt(m.x, m.y), v = this.focus ? this.views.get(this.focus) : undefined;
    if (!now || !now.inBody || now.pane !== this.focus) return;
    if (v && this.programMouse(v)) {
      // Stage 6: the click that brought the focus here also reaches the program (it is the focused pane's now), as in
      // the other app; before, the program got only the next one.
      void had;
      this.mouseToFocused(v, now.slot, m, 'down', 0); this.drag = { kind: 'program', pane: v.id, button: 0 };
      return;
    }
    this.pressInPane(m, now.slot);
  }

  /**
   * The mouse while a dialog is open (the keys, the workspace picker, the one-field box, a question): its buttons
   * and rows take clicks, the wheel scrolls its list, and a click outside closes it (and does nothing else).
   */
  private dialogMouse(m: Extract<Token, { t: 'mouse' }>): void {
    const ui = this.ui;
    if (ui.mode === 'goto') return this.gotoMouse(ui.v, m);
    if (ui.mode === 'help') return this.helpMouse(ui.v, m);
    if (ui.mode === 'settings') return this.settingsMouse(ui.v, m);
    if (m.motion || !m.down) return;
    if (m.wheel) {
      return;
    }
    const at = dialogAt(this.dialog, m.x, m.y);
    if (at.kind === 'outside') { if (ui.mode === 'prompt' && ui.busy) return; return this.setUi(this.rest); }
    if (m.button !== 0) return;
    if (at.kind !== 'button') return;
    const key: Key | null = at.key === '↵' ? { name: 'enter' } : at.key === 'esc' ? { name: 'esc' } : at.key === '^c' ? { name: 'char', ch: 'c', ctrl: true } : at.key.length === 1 ? { name: 'char', ch: at.key } : null;
    if (key) this.onKey(key);
  }

  /**
   * The wheel where it is not a pane's: over the tabs it goes to the tab before or after, over one of the
   * sidebar's lists it scrolls that list by one entry. False when the pointer is on neither.
   */
  private wheelOutside(m: Extract<Token, { t: 'mouse' }>): boolean {
    const L = this.layout, step = m.wheel > 0 ? 1 : -1;
    if (L.tooSmall) return false;
    if (m.y === L.tabRow.y && inRect(L.tabRow, m.x, m.y)) {
      const t = this.tabHits, on = (s: { x0: number; x1: number } | null) => !!s && m.x >= s.x0 && m.x <= s.x1;
      if (t.tabs.some(on) || on(t.plus) || on(t.left) || on(t.right)) this.stepTab(step);
      return true;
    }
    if (!inRect(L.side, m.x, m.y)) return false;
    const h = this.sideHits;
    if (inRect(h.agentsBody, m.x, m.y)) this.setListScroll('agents', h.agentScroll.start + step);
    else if (inRect(h.spacesBody, m.x, m.y)) this.setListScroll('spaces', h.spaceScroll.start + step);
    return true;
  }

  /** The current workspace's tabs, and the workspaces, in their order (what a drag reorders). */
  private tabOrderIds(): string[] { return [...this.wsTabs()].sort((a, b) => a.number - b.number).map((t) => t.tab_id); }
  private spaceOrderIds(): string[] { return withTabs(this.list).map((w) => w.workspace_id); }

  /**
   * Put a tab or a workspace at place `to` of the order without it (a drag, or `<` `>`): the host's `tab_move` or
   * `workspace_move` (revision 7), so the order is kept and comes back after a restart. An older host keeps the order
   * and the corner says why.
   */
  private async moveInOrder(op: 'tab_move' | 'workspace_move', what: Record<string, string>, order: string[], id: string, to: number): Promise<void> {
    const from = order.indexOf(id);
    if (from < 0 || to === from) return;
    if (!this.ctl || this.hostRev < VIEW_REVISION) return this.say('Reordering needs a newer ShiftBoss terminal host', 8000);
    // The host counts among all of a workspace's tabs (or all workspaces), the ones without panes too.
    const all = op === 'tab_move'
      ? tabsOf(this.list, this.list.tabs.find((t) => t.tab_id === id)?.workspace_id ?? null).sort((a, b) => a.number - b.number).map((t) => t.tab_id)
      : [...this.list.workspaces].sort((a, b) => a.number - b.number).map((w) => w.workspace_id);
    const rest = order.filter((x) => x !== id);
    const index = to >= rest.length ? all.length : all.filter((x) => x !== id).indexOf(rest[to]);
    try { await this.ctl.call(op, { ...what, index }); }
    catch (e) { this.say(unknownOp(e) ? 'Reordering needs a newer ShiftBoss terminal host' : plainWords(String((e as Error).message)), 8000); }
    void this.refresh();
  }

  /** Scroll one of the sidebar's lists so that entry `start` is its first, as far as the list goes. */
  private setListScroll(which: 'spaces' | 'agents', start: number): void {
    const sc = which === 'spaces' ? this.sideHits.spaceScroll : this.sideHits.agentScroll;
    const next = Math.max(0, Math.min(sc.max, start));
    if (which === 'spaces') this.spaceScroll = next; else this.agentScroll = next;
    if (next !== sc.start) this.invalidate();
  }

  /**
   * The open sidebar's width: `w` columns, or its usual width again (null). The panes take the room that is left
   * at once, also while the edge is still held; the file is written when it is let go (`write`).
   */
  private setSideWidth(w: number | null, write: boolean): void {
    const { sideWidth: had, ...rest } = this.prefs;
    const changed = (w ?? undefined) !== had;
    if (changed) this.prefs = w === null ? rest : { ...rest, sideWidth: w };
    if (write) savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs);
    if (changed) this.syncViews();
  }

  /** A left press on the focused pane's screen: the start of a selection, or the second click of a double-click. */
  private pressInPane(m: Extract<Token, { t: 'mouse' }>, slot: PaneSlot): void {
    const v = this.focus ? this.views.get(this.focus) : undefined;
    if (!v) return;
    const p = toPane(slot.body, m.x, m.y);
    const line = v.emu.top(v.scroll) + p.y;
    const now = Date.now();
    const twice = isDoubleClick(this.lastClick, { x: m.x, y: m.y, at: now }, DOUBLE_CLICK_MS);
    this.lastClick = twice ? null : { x: m.x, y: m.y, at: now };
    if (twice) {
      const word = wordSpan(v.emu.cells(line), p.x);
      if (!word) return;
      const mark = v.emu.mark(line);
      this.sel = { pane: v.id, anchor: mark, anchorCol: word[0], head: v.emu.mark(line), headCol: word[1], live: true, text: '' };
      // Held and dragged, the selection grows a word at a time; let go, it is copied (dragEnd).
      this.drag = { kind: 'select', pane: v.id, mark, col: word[0], word };
      return this.invalidate();
    }
    this.drag = { kind: 'select', pane: v.id, mark: v.emu.mark(line), col: p.x };
  }

  /** The tab's arrangement as it is drawn now: its tree, or the automatic row as one. Null when only one pane shows. */
  private shownTree(): Tree | null {
    if (this.layout.panes.length < 2) return null;
    return this.savedTree(this.tab) ?? rowOf(this.tabPanes().map((p) => p.pane_id));
  }

  /** The border between two panes under a point, if any. */
  private borderAt(x: number, y: number): Divider | null {
    const tree = this.shownTree();
    return tree ? dividerAt(tree, this.layout.main, x, y) : null;
  }

  private dragMove(m: Extract<Token, { t: 'mouse' }>): void {
    const d = this.drag;
    if (!d) return;
    if (d.kind === 'border') {
      const tree = this.shownTree();
      if (!tree || !this.tab) { this.drag = null; return; }
      const next = moveDivider(tree, d.divider, (d.divider.dir === 'row' ? m.x : m.y) - d.grab);
      if (JSON.stringify(next) === JSON.stringify(tree)) return;
      d.moved = true;
      this.setTree(this.tab, next, false);
      return this.syncViews();
    }
    if (d.kind === 'side-width') {
      if (sideWidthAt(m.x) !== this.layout.side?.w) this.lastEdgeClick = 0; // it was dragged: the next press is not the second of two
      return this.setSideWidth(sideWidthAt(m.x), false);
    }
    if (d.kind === 'side-split') {
      const side = this.layout.side;
      const share = side ? sideSplitAt(m.y, side.y, side.h) : undefined;
      if (share !== undefined && share !== this.prefs.sideSplit) { this.prefs = { ...this.prefs, sideSplit: share }; this.invalidate(); }
      return;
    }
    if (d.kind === 'tab-move') {
      if (d.to === null && m.x === d.x0) return; // not moved yet: still a click
      const order = this.tabOrderIds(), t = this.tabHits, on = (s: { x0: number; x1: number } | null) => !!s && m.x >= s.x0 && m.x <= s.x1 && m.y === this.layout.tabRow.y;
      // Stage 6: dropped on " < " it goes first, on " > " last, as in the other app.
      d.to = on(t.left) ? 0 : on(t.right) ? order.length : dropIndex(order, d.tab, tabInsertAt(t.tabs.map((x) => ({ id: x.tabId, x0: x.x0, x1: x.x1 })), order, m.x));
      return this.invalidate();
    }
    if (d.kind === 'space-move') {
      if (d.to === null && m.y === d.y0) return;
      const order = this.spaceOrderIds();
      const under = this.sideHits.spaces.get(m.y);
      const rows = [...this.sideHits.spaces.entries()].sort((a, b) => a[0] - b[0]);
      // On a row: it takes that workspace's place. Above the first shown or below the last: the first or the last place.
      const t = under ? order.indexOf(under) : rows.length && m.y < rows[0][0] ? order.indexOf(rows[0][1]) : order.length - 1;
      d.to = Math.max(0, t);
      return this.invalidate();
    }
    if (d.kind === 'list') {
      const h = this.sideHits, bar = d.which === 'spaces' ? h.spaceBar : h.agentBar;
      if (!bar) { this.drag = null; return; }
      return this.setListScroll(d.which, listStartAtThumb(bar.h, d.which === 'spaces' ? h.spaceScroll : h.agentScroll, m.y - bar.y - d.grab));
    }
    const v = this.views.get(d.pane), slot = this.slotOf(d.pane);
    if (!v || !slot) { this.dragEnd(m); return; }
    if (d.kind === 'scrollbar') {
      // The thumb's middle goes to the row under the pointer.
      v.scroll = Math.max(0, Math.min(v.emu.scrollMax, scrollAtRow(slot.body.h, v.emu.scrollMax, m.y - slot.body.y)));
      v.lastBase = v.emu.scrollMax;
      return this.invalidate();
    }
    if (d.kind === 'program') { if (this.programMouse(v)) this.mouseToFocused(v, slot, m, 'move', d.button); return; }
    // Past the top or the bottom of the pane's screen, the drag scrolls it: at once, 3 lines for each row of distance
    // (3 to 15), then one line every 30 ms while it is held there (stage 6).
    this.dragAt = { x: m.x, y: m.y };
    const n = edgeScrollLines(m.y, slot.body.y, slot.body.h);
    if (n) this.scrollView(v, n);
    if (n && !this.edgeTimer) this.edgeTimer = setInterval(() => this.edgeTick(), EDGE_SCROLL_MS);
    else if (!n) this.stopEdge();
    this.extendSel(d, v, slot, m.x, m.y);
  }

  /** A held drag past the edge: one more line, and the selection follows. */
  private edgeTick(): void {
    const d = this.drag, at = this.dragAt;
    if (!d || d.kind !== 'select' || !at || this.finished) return this.stopEdge();
    const v = this.views.get(d.pane), slot = this.slotOf(d.pane);
    if (!v || !slot) return this.stopEdge();
    const n = edgeScrollLines(at.y, slot.body.y, slot.body.h);
    if (!n) return this.stopEdge();
    this.scrollView(v, Math.sign(n));
    this.extendSel(d, v, slot, at.x, at.y);
  }

  private stopEdge(): void { if (this.edgeTimer) { clearInterval(this.edgeTimer); this.edgeTimer = null; } }

  /** The selection's moving end to the cell under the pointer (to its word's edge when it started with a double-click). */
  private extendSel(d: Extract<Drag, { kind: 'select' }>, v: PaneView, slot: PaneSlot, x: number, y: number): void {
    const p = toPane(slot.body, x, y);
    const line = v.emu.top(v.scroll) + p.y;
    let col = p.x;
    if (d.word && this.sel) {
      // A word at a time: forward, to the end of the word under the pointer and from the start of the first one;
      // backward, to its start and from the first word's end.
      const at = wordSpan(v.emu.cells(line), p.x) ?? [p.x, p.x];
      const first = d.mark.line(), back = line < first || (line === first && p.x < d.word[0]);
      this.sel.anchorCol = back ? d.word[1] : d.word[0];
      col = back ? at[0] : at[1];
    } else if (!this.sel) {
      if (line === d.mark.line() && p.x === d.col) return; // still on the cell it started on
      this.sel = { pane: d.pane, anchor: d.mark, anchorCol: d.col, head: v.emu.mark(line), headCol: p.x, live: true, text: '' };
      return this.invalidate();
    }
    this.sel.head.drop();
    this.sel.head = v.emu.mark(line); this.sel.headCol = col;
    this.invalidate();
  }

  private dragEnd(m: Extract<Token, { t: 'mouse' }>): void {
    const d = this.drag;
    this.drag = null;
    this.stopEdge(); this.dragAt = null;
    if (!d) return;
    if (d.kind === 'border') return this.flushLayout();
    if (d.kind === 'side-width' || d.kind === 'side-split') return savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs); // remembered once it is let go
    if (d.kind === 'scrollbar' || d.kind === 'list') return;
    if (d.kind === 'tab-move') {
      this.invalidate();
      if (d.to === null) return this.gotoTab(d.tab); // a click
      return void this.moveInOrder('tab_move', { tab: d.tab }, this.tabOrderIds(), d.tab, d.to);
    }
    if (d.kind === 'space-move') {
      this.invalidate();
      if (d.to === null) return this.gotoWorkspace(d.ws);
      return void this.moveInOrder('workspace_move', { workspace: d.ws }, this.spaceOrderIds(), d.ws, d.to);
    }
    if (d.kind === 'program') {
      // The program that got the press gets the release, wherever the pointer went meanwhile.
      const v = this.views.get(d.pane), slot = this.slotOf(d.pane);
      if (slot && v && this.programMouse(v)) this.mouseToFocused(v, slot, m, 'up', d.button);
      return;
    }
    if (this.sel?.live) { this.sel.live = false; if (this.copyOnSelect) this.copySel(); else this.invalidate(); }
    else if (!this.sel) d.mark.drop(); // a click, not a drag
  }

  /** `tui.copy_on_select` (default true): a drag or double-click copies at once; false keeps the selection until Ctrl+C. */
  private get copyOnSelect(): boolean { return this.o.tui?.copy_on_select !== false; }

  /** The two ends of the selection as lines and columns now, or null once a line it stood on is gone. */
  private selRange(): [Pos, Pos] | null {
    const s = this.sel;
    if (!s) return null;
    const a = s.anchor.line(), b = s.head.line();
    return a < 0 || b < 0 ? null : [{ line: a, col: s.anchorCol }, { line: b, col: s.headCol }];
  }

  private clearSel(): void {
    const s = this.sel;
    if (!s) return;
    this.sel = null;
    s.anchor.drop(); s.head.drop();
    this.invalidate();
  }

  /**
   * Copy the selected text: it goes to the clipboard of the terminal the owner sits at (OSC 52), at their own
   * drag or double-click, and nowhere else. The highlight stays until a click, Esc or typing.
   */
  private copySel(): void {
    const s = this.sel, v = s ? this.views.get(s.pane) : undefined, range = this.selRange();
    if (!s || !v || !range) return this.clearSel();
    const text = selectedText(v.emu, range[0], range[1]);
    if (!text.trim()) return this.clearSel(); // only blanks: nothing to copy
    s.text = text; v.changed = false;
    this.toClipboard(text);
    this.clearSel(); // copied: the highlight goes, as in the terminal app people come from
  }

  /**
   * Text to the clipboard at the owner's own gesture, and the note that says so: OSC 52 for the terminal they sit at
   * (it reaches over SSH), and on a local display the system clipboard too, since many terminals ignore OSC 52.
   */
  private toClipboard(text: string): void {
    try { this.stdout.write(osc52(text)); } catch { /* the terminal is gone */ }
    writeClipboard(text);
    this.copiedAt = Date.now();
    setTimeout(() => this.invalidate(), COPIED_MS + 5);
    this.invalidate();
  }

  // ---------- links ----------

  /** The link at a point of a pane's screen: an OSC 8 link, or a web address in the text. */
  private linkUnder(pane: string, slot: PaneSlot, x: number, y: number): { line: number; uri: string; x0: number; x1: number } | null {
    const v = this.views.get(pane);
    if (!v) return null;
    const p = toPane(slot.body, x, y), line = v.emu.top(v.scroll) + p.y;
    const l = v.emu.linkAt(line, p.x);
    return l ? { line, ...l } : null;
  }

  /** The pointer moved: with Ctrl held, the link under it is underlined. */
  private linkHoverAt(m: Extract<Token, { t: 'mouse' }>): void {
    const at = m.ctrl ? this.paneAt(m.x, m.y) : null;
    const l = at?.inBody ? this.linkUnder(at.pane, at.slot, m.x, m.y) : null;
    const next = at && l ? { pane: at.pane, ...l } : null;
    if (JSON.stringify(next) !== JSON.stringify(this.linkHover)) { this.linkHover = next; this.invalidate(); }
  }

  /** A web address, opened in the browser at the owner's Ctrl+click. Never through a shell. */
  private openUrl(uri: string): void {
    // SHIFTBOSS_TUI_OPEN names another program to open it with (the tests use one that only notes it).
    const argv = process.env.SHIFTBOSS_TUI_OPEN ? [process.env.SHIFTBOSS_TUI_OPEN, uri] : process.platform === 'darwin' ? ['open', uri] : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', uri] : ['xdg-open', uri];
    try { Bun.spawn(argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }).unref(); this.say(`Opened ${uri}`); } catch { this.say('No browser could be opened here'); }
  }

  // ---------- the window's title ----------

  /** The window's title as the config's `tui.window_title` makes it ("{hostname}: {workspace}" by default), or null to leave it alone. */
  private titleNow(): string | null {
    const tpl = this.o.tui?.window_title;
    const t = tpl === undefined ? '{hostname}: {workspace}' : typeof tpl === 'string' ? tpl : null;
    if (!t) return null;
    const w = this.list.workspaces.find((x) => x.workspace_id === this.ws), tab = this.tabs.find((x) => x.tab_id === this.tab), p = this.panes.find((x) => x.pane_id === this.focus);
    const v = this.focus ? this.views.get(this.focus) : undefined;
    return windowTitle(t, { hostname: hostname(), workspace: w ? workspaceText(w) : '', tab: tab ? tabText(tab) : '', pane: p ? paneName(p) : '', terminal_title: v?.emu.title ?? '' });
  }

  // ---------- notifications ----------

  /** The sessions as the notifications see them: name, where (workspace · tab) and state. */
  private agentsNow(): AgentNow[] {
    return this.panes.filter((p) => !isPlain(p)).map((p) => {
      const t = this.tabs.find((x) => x.tab_id === p.tab_id), w = this.list.workspaces.find((x) => x.workspace_id === t?.workspace_id);
      return { pane: p.pane_id, tab: p.tab_id, name: shownName(p, this.snap, this.panes), where: [w ? workspaceText(w) : '', t ? tabText(t) : ''].filter(Boolean).join(' · '), state: agentState(p, this.snap) };
    });
  }

  /**
   * After every list and snapshot: a session that now needs the owner, or finished, is told about a second later if
   * it still is, unless its tab is the one on screen (notify.ts).
   */
  private watchAgents(): void {
    const now = this.agentsNow();
    const found = changes(this.agentStates, now);
    this.agentStates = new Map(now.map((a) => [a.pane, a.state]));
    for (const n of found) setTimeout(() => {
      if (this.finished) return;
      const a = this.agentsNow().find((x) => x.pane === n.pane);
      if (!a || (n.kind === 'attention' ? a.state !== 'blocked' : a.state !== 'idle' && a.state !== 'done')) return; // it did not last
      if (a.tab === this.tab) return; // the owner is looking at it
      this.deliver(n);
    }, NOTICE_DELAY_MS);
  }

  /** A notification, where the settings say, and its sound. */
  private deliver(n: Notice): void {
    const st = this.settings();
    if (st.sound && process.env.SHIFTBOSS_TUI_SOUND !== '0') this.playSound(n.kind);
    if (st.toasts === 'inside') {
      if (this.notice) { if (this.notices.length < MAX_QUEUED) this.notices.push(n); return; }
      return this.showNotice(n);
    }
    if (st.toasts === 'terminal') { try { this.stdout.write(osc9(n)); } catch { /* gone */ } return; }
    if (st.toasts === 'system') {
      const argv = systemNotify(n);
      if (!argv) { try { this.stdout.write(osc9(n)); } catch { /* gone */ } return; }
      try { Bun.spawn(argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }).unref(); } catch { /* none here */ }
    }
  }

  private playSound(kind: Notice['kind']): void {
    const argv = soundCommand(kind, process.platform, existsSync);
    if (argv) { try { Bun.spawn(argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }).unref(); return; } catch { /* fall back to the bell */ } }
    try { this.stdout.write('\x07'); } catch { /* gone */ }
  }

  private showNotice(n: Notice): void {
    this.notice = n;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.dropNotice(), NOTICE_MS[n.kind]);
    this.invalidate();
  }

  /** The card goes; the next one waiting comes. */
  private dropNotice(): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    this.notice = null;
    const next = this.notices.shift();
    if (next) this.showNotice(next); else this.invalidate();
  }

  /** Prefix o, or a click on the card: to the pane it is about. */
  private openNotice(): void {
    const n = this.notice;
    if (!n) return;
    this.dropNotice();
    if (this.panes.some((p) => p.pane_id === n.pane)) this.focusPane(n.pane);
  }

  /** The highlight over the selected cells of a pane; it goes when the pane no longer shows the text that was copied. */
  private paintSel(g: Grid, body: Rect, v: PaneView): void {
    const s = this.sel, range = this.selRange();
    if (!s || !range) return this.clearSel();
    if (!s.live && v.changed) {
      v.changed = false;
      if (selectedText(v.emu, range[0], range[1]) !== s.text) return this.clearSel();
    }
    const top = v.emu.top(v.scroll), w = Math.min(body.w, v.emu.cols);
    for (let y = 0; y < body.h; y++) {
      const span = rowSpan(range[0], range[1], top + y, w);
      if (span) for (let x = span[0]; x <= span[1]; x++) g.tint(body.x + x, body.y + y, this.th.onBlue, this.th.blue);
    }
  }

  /** One of a menu's actions. Each is something the owner chose; none types into a pane. */
  private runMenu(row: MenuItem): void {
    switch (row.act) {
      case 'rename-pane': return this.askRename('rename-pane', row.pane ?? this.focus);
      case 'split-side': return void this.split(row.pane ?? this.focus, 'row');
      case 'split-stack': return void this.split(row.pane ?? this.focus, 'col');
      case 'zoom': return this.toggleZoom(row.pane ?? this.focus);
      case 'swap': return this.swapWith(row.pane ?? null);
      case 'right-clicks': return this.toggleRightClicks(row.pane ?? this.focus);
      case 'close-pane': return this.askClosePane(row.pane ?? this.focus);
      case 'new-tab': return this.askNewTab();
      case 'rename-tab': return this.askRename('rename-tab', row.tab ?? this.tab);
      case 'close-tab': return this.askCloseTab(row.tab ?? this.tab);
      case 'rename-workspace': return this.askRename('rename-workspace', row.workspace ?? this.ws);
      case 'close-workspace': return this.askCloseWorkspace(row.workspace ?? this.ws);
      case 'remove-worktree': return this.askRemoveWorktree(row.workspace ?? null);
      case 'keys': return this.openHelp();
      case 'settings': return this.act({ name: 'settings' });
      case 'reload': return this.reloadConfig();
      case 'leave': return void this.finish(0);
    }
  }

  // ---------- moving around, folding ----------

  private focusPane(id: string): void {
    const p = this.panes.find((x) => x.pane_id === id);
    if (!p) return;
    const old = this.focus ? this.views.get(this.focus) : undefined;
    if (old && old.id !== id) old.scroll = 0;
    if (this.sel && this.sel.pane !== id) this.clearSel();
    if (this.copy && this.copy.pane !== id) this.leaveCopy(false);
    if (this.focus && this.focus !== id && this.panes.find((x) => x.pane_id === this.focus)?.tab_id === p.tab_id) this.prevFocus.set(p.tab_id, this.focus);
    this.focus = id; this.tab = p.tab_id; this.ws = workspaceOf(this.list, p);
    if (this.ws) this.lastTab.set(this.ws, p.tab_id);
    this.lastFocus.set(p.tab_id, id);
    this.ctl?.send('focus', { pane: id });
    this.syncViews();
  }

  /** The tab's panes in the order they are drawn: as arranged by hand, else as the host lists them. */
  private tabOrder(): string[] {
    const ids = this.tabPanes().map((p) => p.pane_id);
    const arranged = leaves(this.savedTree(this.tab));
    return arranged.length === ids.length && arranged.every((id) => ids.includes(id)) ? arranged : ids;
  }

  /** The next (or previous) session in the tab, round and round. */
  private focusBeside(step: number): void {
    const order = this.tabOrder();
    const i = order.indexOf(this.focus ?? '');
    if (i >= 0 && order.length > 1) this.focusPane(order[(i + step + order.length) % order.length]);
  }

  /**
   * The session to the left, right, above or below the focused one, as the boxes stand; round the edge when
   * there is none. While only one pane shows (zoom), left and up are the one before, right and down the one after.
   */
  private sideNeighbour(side: Side): string | null {
    if (!this.focus) return null;
    const mine = this.tabPanes();
    let boxes = this.layout.panes.flatMap((s) => (mine[s.index] ? [{ id: mine[s.index].pane_id, box: s.box }] : []));
    if (boxes.length < 2) {
      const tree = this.savedTree(this.tab) ?? rowOf(mine.map((p) => p.pane_id)), placed = tree ? place(tree, this.layout.main) : null;
      if (!placed) return null;
      boxes = [...placed].map(([id, box]) => ({ id, box }));
    }
    return neighbour(boxes, this.focus, side);
  }

  private focusSide(side: Side): void {
    if (!this.focus) return;
    const mine = this.tabPanes();
    let boxes = this.layout.panes.flatMap((s) => (mine[s.index] ? [{ id: mine[s.index].pane_id, box: s.box }] : []));
    if (boxes.length < 2) {
      const tree = this.savedTree(this.tab), placed = tree ? place(tree, this.layout.main) : null;
      if (!placed) return this.focusBeside(side === 'left' || side === 'up' ? -1 : 1);
      boxes = [...placed].map(([id, box]) => ({ id, box }));
    }
    const next = neighbour(boxes, this.focus, side);
    if (next) this.focusPane(next);
  }

  private gotoTab(tabId: string | undefined): void {
    if (!tabId) return;
    const mine = this.panes.filter((p) => p.tab_id === tabId);
    if (!mine.length) return;
    const last = this.lastFocus.get(tabId);
    this.focusPane(mine.find((p) => p.pane_id === last)?.pane_id ?? mine[0].pane_id);
  }

  /** The next (or previous) tab of the current workspace, round and round. */
  private stepTab(step: number): void {
    const tabs = this.wsTabs();
    if (tabs.length < 2) return;
    const i = tabs.findIndex((t) => t.tab_id === this.tab);
    this.gotoTab(tabs[(Math.max(0, i) + step + tabs.length) % tabs.length].tab_id);
  }

  /** Switch to a workspace: to the tab the owner last had there. */
  private gotoWorkspace(ws: string): void {
    const tabs = this.wsTabs(ws);
    if (!tabs.length) return;
    const last = this.lastTab.get(ws);
    this.gotoTab(tabs.find((t) => t.tab_id === last)?.tab_id ?? tabs[0].tab_id);
  }

  private toggleZoom(pane: string | null): void {
    const target = pane ?? this.focus;
    const p = this.panes.find((x) => x.pane_id === target);
    if (!p || this.panes.filter((x) => x.tab_id === p.tab_id).length < 2) return; // one pane alone: nothing to zoom
    if (p.pane_id !== this.focus) { this.zoomed.add(p.tab_id); return this.focusPane(p.pane_id); }
    if (!this.zoomed.delete(p.tab_id)) this.zoomed.add(p.tab_id);
    this.arrSoon();
    this.syncViews();
  }

  /** What the host is told of a tab: its tree, and the pane shown alone when it is zoomed. */
  private arrKey(tab: string): string {
    const zoom = this.zoomed.has(tab) ? (tab === this.tab ? this.focus : this.lastFocus.get(tab)) ?? null : null;
    return JSON.stringify({ tree: this.savedTree(tab), zoom });
  }

  /** Tell the host what the tabs look like now, a moment after a change (a drag changes it many times). */
  private arrSoon(): void {
    if (this.arrTimer || this.hostRev < ARRANGE_REVISION) return;
    this.arrTimer = setTimeout(() => { this.arrTimer = null; void this.arrFlush(); }, 120);
  }

  /** Tell the host every tab whose look changed since it was last told; done when it has heard (leaving waits for it). */
  private arrFlush(): Promise<unknown> {
    if (this.arrTimer) { clearTimeout(this.arrTimer); this.arrTimer = null; }
    const c = this.ctl;
    if (!c || c.closed || this.hostRev < ARRANGE_REVISION) return Promise.resolve();
    const sent: Promise<unknown>[] = [];
    for (const t of this.tabs) {
      const key = this.arrKey(t.tab_id);
      if (this.arrSent.get(t.tab_id) === key) continue;
      this.arrSent.set(t.tab_id, key);
      sent.push(c.call('arrange', { tab: t.tab_id, ...JSON.parse(key) }, 1500)
        .then((r: any) => { if (typeof r?.rev === 'number') this.arrSeen.set(t.tab_id, Math.max(this.arrSeen.get(t.tab_id) ?? 0, r.rev)); }, () => {}));
    }
    return Promise.all(sent);
  }

  /**
   * What the host says each tab looks like (revision 14): a change made elsewhere (a script's zoom, resize or swap,
   * another view) is taken once. A tab the host knows nothing of keeps this view's own arrangement, and the host is told.
   */
  private takeArrangements(raw: any): void {
    if (this.hostRev < ARRANGE_REVISION) return;
    let changed = false;
    for (const t of Array.isArray(raw?.tabs) ? raw.tabs : []) {
      const a = t?.arrangement, id = t?.tab_id;
      if (typeof id !== 'string') continue;
      if (!a || typeof a.rev !== 'number') { if (!this.arrSent.has(id)) this.arrSent.set(id, JSON.stringify({ tree: null, zoom: null })); continue; }
      if (a.rev <= (this.arrSeen.get(id) ?? 0)) continue;
      this.arrSeen.set(id, a.rev);
      const tree = a.tree ? parseTree(a.tree) : null;
      if (JSON.stringify(tree) !== JSON.stringify(this.savedTree(id))) { this.prefs = withLayout(this.prefs, this.hostRun, id, tree); this.layoutDirty = true; changed = true; }
      const zoom = typeof a.zoom === 'string' && this.panes.some((p) => p.pane_id === a.zoom && p.tab_id === id) ? a.zoom : null;
      if (zoom) {
        if (!this.zoomed.has(id)) { this.zoomed.add(id); changed = true; }
        this.lastFocus.set(id, zoom);
        if (id === this.tab && this.focus !== zoom) setTimeout(() => this.focusPane(zoom), 0);
      } else if (this.zoomed.delete(id)) changed = true;
      this.arrSent.set(id, this.arrKey(id));
    }
    if (changed) { this.flushLayout(); this.syncViews(); } // the panes take their new sizes
    this.arrSoon(); // tabs with an arrangement of this view's own that the host has not heard of yet
  }

  /** Swap the focused pane with another of its tab; the focus stays on the pane it was on (now in the other place). */
  private swapWith(other: string | null): void {
    const f = this.focus, tab = this.tab;
    if (!f || !tab || !other || other === f || !this.tabPanes().some((p) => p.pane_id === other)) return;
    const tree = this.savedTree(tab) ?? rowOf(this.tabPanes().map((p) => p.pane_id));
    if (!tree) return;
    this.setTree(tab, swapPanes(tree, f, other));
    this.syncViews();
  }

  /** Fold the sidebar to a rail, or open it; remembered for the next run. */
  private toggleSide(): void {
    this.prefs = { ...this.prefs, side: this.prefs.side === 'open' ? 'folded' : 'open' };
    savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs);
    if (this.layout.sideMode === 'none') this.say(`The sidebar is ${this.prefs.side === 'open' ? 'open' : 'folded'}; this terminal is too narrow to show it`);
    this.syncViews();
  }

  /** The agents by workspace and tab, or the ones that need the owner first; remembered. */
  private toggleOrder(): void {
    this.prefs = { ...this.prefs, agents: this.prefs.agents === 'grouped' ? 'priority' : 'grouped' };
    savePrefs(this.o.prefsDir ?? this.o.dataDir, this.prefs);
    this.invalidate();
  }

  /** Right-clicks on this pane go to its program (when it asked for the mouse), or open the menu again. */
  private toggleRightClicks(pane: string | null): void {
    if (!pane) return;
    if (this.rightClicks.delete(pane)) return this.say('Right-clicks open the menu again');
    this.rightClicks.add(pane);
    this.say('Right-clicks go to the pane when its program uses the mouse. Ctrl+right-click is the menu', 8000);
  }

  // ---------- actions ----------

  /** A new tab: one field, holding the next number. Enter opens the tab at once, with a shell in the folder the person is in. */
  private askNewTab(): void {
    // Stage 6: `tui.prompt_new_tab_name: false` opens the tab at once, without a name (as the other app's setting).
    if (this.o.tui?.prompt_new_tab_name === false) {
      void this.callShell({ kind: 'tab', workspace: this.list.legacy ? null : this.ws, cwd: this.cwdNow(), name: '', size: newPaneSize(this.layout.main) }).then((r) => { if (r.error) this.say(`No tab was opened: ${r.error}`, 8000); });
      return;
    }
    const next = String(this.wsTabs().reduce((n, t) => Math.max(n, t.number), 0) + 1);
    this.setUi({ mode: 'prompt', what: 'new-tab', id: this.ws ?? '', title: 'new tab', value: field(next, { select: true }), initial: next, error: '', busy: false });
  }

  /** Another name for a tab, a pane or a workspace: the same one-field box, holding the name it has. */
  private askRename(what: 'rename-tab' | 'rename-pane' | 'rename-workspace', id: string | null): void {
    if (!id) return;
    const pane = this.panes.find((p) => p.pane_id === id), tab = this.tabs.find((t) => t.tab_id === id), ws = this.list.workspaces.find((w) => w.workspace_id === id);
    const value = what === 'rename-pane' ? pane?.name ?? null : what === 'rename-tab' ? tab?.label ?? null : ws ? workspaceText(ws) : null;
    if (value === null) return;
    if (what === 'rename-workspace' && this.list.legacy) return this.say('Renaming a workspace needs a newer ShiftBoss terminal host', 8000);
    this.setUi({ mode: 'prompt', what, id, title: what.replace('-', ' '), value: field(value, { select: true }), initial: value, error: '', busy: false });
  }

  /** Enter in the one-field box. */
  private async submit(ui: Extract<Ui, { mode: 'prompt' }>): Promise<void> {
    const text = ui.value.text.trim();
    const done = () => { if (this.ui === ui) this.setUi(this.rest); };
    const refuse = (why: string) => { ui.busy = false; ui.error = why; this.invalidate(); };
    if (ui.what === 'new-tab') {
      ui.busy = true; this.invalidate();
      // Left as the number it came with: a tab without a name.
      const r = await this.callShell({ kind: 'tab', workspace: this.list.legacy ? null : this.ws, cwd: this.cwdNow(), name: text === ui.initial ? '' : text, size: newPaneSize(this.layout.main) });
      if (this.ui !== ui) return;
      return r.error ? refuse(r.error) : done();
    }
    if (!this.ctl) return refuse('The terminal host is not running.');
    if (text === ui.initial) return done();
    try {
      if (ui.what === 'rename-tab') await this.ctl.call('tab_rename', { tab: ui.id, label: text });
      else if (ui.what === 'rename-workspace') await this.ctl.call('workspace_rename', { workspace: ui.id, label: text });
      else {
        const p = this.panes.find((x) => x.pane_id === ui.id);
        if (!p) return done();
        // A session's name is what ShiftBoss knows it by: it follows the rule for session names, and no two share one.
        if (!isPlain(p) && !NAME_RE.test(text)) return refuse('Name: ' + NAME_RULE + '.');
        if (text && (this.panes.some((x) => x.pane_id !== p.pane_id && x.name === text) || (this.snap?.sessions ?? []).some((x) => x.name === text && x.paneId !== p.pane_id))) return refuse(`Another one is called ${text}.`);
        await this.ctl.call('rename', { pane: p.pane_id, name: text });
      }
      done();
      void this.refresh();
    } catch (e) { refuse(unknownOp(e) ? 'This needs a newer ShiftBoss terminal host.' : plainWords((e as Error).message)); }
  }

  /** Split a pane: a new terminal at once, beside it ('row') or under it ('col'), in the folder the person is in. */
  private async split(pane: string | null, dir: SplitDir): Promise<void> {
    const p = this.panes.find((x) => x.pane_id === pane);
    if (!p) return;
    if (p.pane_id !== this.focus) this.focusPane(p.pane_id);
    const slot = this.slotOf(p.pane_id);
    const size = slot ? newPaneSize(this.layout.main, { box: slot.box, boxed: slot.boxed, dir }) : null;
    const r = await this.callShell({ kind: 'split', tab: p.tab_id, cwd: p.cwd_now || p.cwd, size });
    if (r.error) return this.say(`Not split: ${r.error}`, 8000);
    if (r.pane) { this.hints.set(r.pane, { target: p.pane_id, dir }); if (this.zoomed.delete(p.tab_id)) this.syncViews(); }
  }

  /** A new workspace at once, with a shell in the folder the person is in. */
  private async newWorkspace(): Promise<void> {
    const r = await this.callShell({ kind: 'workspace', cwd: this.cwdNow() ?? process.cwd(), size: newPaneSize(this.layout.main) });
    if (r.error) this.say(`No workspace was opened: ${r.error}`, 8000);
  }

  /** Resize mode: the arrows (or h j k l) move the focused pane's border; Esc or Enter ends it. */
  private startResize(pane: string | null): void {
    if (pane && pane !== this.focus) this.focusPane(pane);
    this.setUi({ mode: 'resize' }); // with one pane too: the keys then do nothing
  }

  private resizeFocused(side: Side): void {
    const tree = this.shownTree();
    if (!tree || !this.tab || !this.focus) return;
    // A step is a twentieth of the pane area, as the other app moves a split by 0.05.
    const m = this.layout.main, step = Math.max(1, Math.round(RESIZE_STEP * (side === 'left' || side === 'right' ? m.w : m.h)));
    const next = resizePane(tree, m, this.focus, side, step);
    if (JSON.stringify(next) === JSON.stringify(tree)) return;
    this.setTree(this.tab, next, false);
    this.syncViews();
  }

  /** Closing a Claude Code session ends it: that is asked first. A plain terminal closes at once. */
  private askClosePane(pane: string | null): void {
    const p = this.panes.find((x) => x.pane_id === pane);
    if (!p) return;
    if (this.askWorkspaceGoes('pane', p.pane_id)) return;
    if (isPlain(p)) return this.closePane(p.pane_id);
    this.setUi({ mode: 'confirm', what: 'pane', id: p.pane_id, title: 'close pane', text: `Close ${paneName(p)}? It ends the session.` });
  }

  /** Close goes to the host, which refuses a session that is working or waiting on a question: its words are shown. */
  private closePane(pane: string): void {
    if (!this.ctl) return this.say('Not closed: the terminal host is not running');
    this.ctl.call('close', { pane }).then(() => void this.refresh(), (e) => { this.notClosed(e); void this.refresh(); });
  }

  /**
   * The host refused to close something: its own words go in the corner ("web is waiting on a question; closing
   * would end it"). When it says the pane, tab or workspace is not there, it went meanwhile: nothing to say.
   */
  private notClosed(e: unknown): void {
    if (gone(e)) return;
    this.say(`Not closed: ${plainWords(String((e as Error)?.message ?? e))}`, 8000);
  }

  private askCloseTab(tab: string | null): void {
    const t = this.tabs.find((x) => x.tab_id === tab);
    if (!t) return;
    if (this.askWorkspaceGoes('tab', t.tab_id)) return;
    const sessions = this.panes.filter((p) => p.tab_id === t.tab_id && !isPlain(p)).length;
    if (!sessions) return void this.closeTab(t.tab_id);
    this.setUi({ mode: 'confirm', what: 'tab', id: t.tab_id, title: 'close tab', text: `Close tab ${tabText(t)}? It ends ${sessions === 1 ? 'its session' : `its ${sessions} sessions`}.` });
  }

  /** Close every pane of a tab or of a workspace through the host's `close`, for a host without the one operation for it. */
  private async closeEach(panes: HostPane[]): Promise<string> {
    let why = '';
    for (const p of panes) { try { await this.ctl!.call('close', { pane: p.pane_id }); } catch (e) { why = `${paneName(p)}: ${(e as Error).message}`; } }
    return why;
  }

  /** The host closes a tab unless a session in it is working or waiting on a question; it says which. */
  private async closeTab(tab: string): Promise<void> {
    if (!this.ctl) return this.say('Not closed: the terminal host is not running');
    try { await this.ctl.call('tab_close', { tab }); }
    catch (e) {
      if (!unknownOp(e)) this.notClosed(e);
      else { const why = await this.closeEach(this.panes.filter((p) => p.tab_id === tab)); if (why) this.say(`Not closed: ${plainWords(why)}`, 8000); }
    }
    void this.refresh();
  }

  /**
   * Stage 6: closing this would take a workspace away: asked in the other app's red box (`closeQuestion`), unless
   * `tui.confirm_close` is false. True when it asked.
   */
  private askWorkspaceGoes(what: 'pane' | 'tab' | 'workspace', id: string, back?: Ui): boolean {
    const q = closeQuestion(this.list, what, id, { confirmClose: this.o.tui?.confirm_close !== false });
    if (!q) return false;
    this.setUi({ mode: 'confirm', what, id, title: q.title, text: q.detail, red: true, ...(back ? { back } : {}) });
    return true;
  }

  private askCloseWorkspace(ws: string | null, back?: Ui): void {
    const w = this.list.workspaces.find((x) => x.workspace_id === ws);
    if (!w) return;
    if (this.askWorkspaceGoes('workspace', w.workspace_id, back)) return;
    // The question turned off: it closes at once unless it ends a Claude Code session.
    if (!this.panes.some((p) => !isPlain(p) && tabsOf(this.list, w.workspace_id).some((t) => t.tab_id === p.tab_id))) return void this.closeWorkspace(w.workspace_id);
    const tabs = tabsOf(this.list, w.workspace_id).length;
    this.setUi({ mode: 'confirm', what: 'workspace', id: w.workspace_id, title: 'close workspace', text: `Close ${workspaceText(w)}? It closes its ${tabs === 1 ? 'tab' : `${tabs} tabs`}.`, ...(back ? { back } : {}) });
  }

  /** The workspaces whose folder is a linked git worktree, as far as git was asked already. */
  private worktreeSpaces(): Set<string> {
    return new Set(this.list.workspaces.filter((w) => w.folder && this.wtInfo.get(w.folder)?.linked).map((w) => w.workspace_id));
  }

  /** Remove a workspace's worktree (stage 5): asked once; with changes not committed, the CLI's two questions before a forced one. */
  private askRemoveWorktree(ws: string | null): void {
    const w = this.list.workspaces.find((x) => x.workspace_id === ws);
    if (!w?.folder) return;
    this.setUi({ mode: 'confirm', what: 'worktree', id: w.workspace_id, path: w.folder, step: 0, title: 'remove worktree', text: `Remove the worktree at ${w.folder}? Its workspace closes; its branch stays.` });
  }

  private async removeWorktree(ws: string, path: string, step: number): Promise<void> {
    const force = step >= 2;
    if (step === 1) { this.setUi({ mode: 'confirm', what: 'worktree', id: ws, path, step: 2, title: 'remove worktree', text: FORCE_QUESTIONS(path)[1] }); return; }
    try {
      const q = this.o.terminal ? `?terminal=${encodeURIComponent(this.o.terminal)}` : '';
      const r = await this.api('/api/worktrees/remove' + q, { method: 'POST', headers: OWNER_HEADERS, body: JSON.stringify({ workspace: ws, force }), timeoutMs: 30_000 });
      const b = await r.json().catch(() => ({})) as any;
      if (r.ok) this.say(`Removed the worktree at ${path}; its branch stays`, 5000);
      else if (b.code === 'dirty' && !force) this.setUi({ mode: 'confirm', what: 'worktree', id: ws, path, step: 1, title: 'remove worktree', text: FORCE_QUESTIONS(path)[0] });
      else this.say(`Not removed: ${plainWords(String(b.error ?? r.status))}`, 8000);
    } catch (e) { this.say(`Not removed: ${(e as Error).message}`, 8000); }
    void this.refresh();
  }

  private async closeWorkspace(ws: string): Promise<void> {
    if (!this.ctl) return this.say('Not closed: the terminal host is not running');
    try { await this.ctl.call('workspace_close', { workspace: ws }); }
    catch (e) {
      const tabs = new Set(tabsOf(this.list, ws).map((t) => t.tab_id));
      if (!unknownOp(e)) this.notClosed(e);
      else { const why = await this.closeEach(this.panes.filter((p) => tabs.has(p.tab_id))); if (why) this.say(`Not closed: ${plainWords(why)}`, 8000); }
    }
    void this.refresh();
  }

  // ---------- drawing ----------

  /**
   * Ask for a frame. What the owner just did is drawn in this turn of the loop, and so is what came of it a moment
   * later (`atOnce`: the list with the tab they opened, the pane they went to now attached); what the panes print
   * is drawn at most every FRAME_MS, or every FRAME_FAST_MS for a moment after the owner typed (the echo of a key should not
   * wait for the next slot). A frame already due later is brought forward.
   */
  private invalidate(atOnce = false): void {
    if (!this.dirty && this.tr.on) this.askedAt = this.tr.now();
    this.dirty = true;
    if (this.finished || this.blocked) return;
    if (this.frameSoon) return;
    const now = Date.now();
    const gap = this.acting || atOnce ? 0 : now - this.lastInput < TYPING_MS ? FRAME_FAST_MS : FRAME_MS;
    const due = now + Math.max(0, gap - (now - this.lastFrame));
    if (due <= now) { // now: in this turn of the loop, after what is being handled (a timer of 0 would wait a millisecond)
      if (this.frameTimer) { clearTimeout(this.frameTimer); this.frameTimer = null; }
      this.frameSoon = true;
      setImmediate(() => { this.frameSoon = false; this.render(); });
      return;
    }
    if (this.frameTimer) { if (due >= this.frameDue) return; clearTimeout(this.frameTimer); }
    this.frameDue = due;
    this.frameTimer = setTimeout(() => { this.frameTimer = null; this.render(); }, due - now);
  }

  private render(): void {
    if (this.finished || this.blocked) return;
    this.dirty = false;
    this.lastFrame = Date.now();
    const t0 = this.tr.now();
    const cols = this.cols, rows = this.rows;
    if (this.back.cols !== cols || this.back.rows !== rows) { this.back = new Grid(cols, rows); this.front = null; }
    if (this.layout.cols !== cols || this.layout.rows !== rows) return this.syncViews();
    const g = this.back, L = this.layout, th = this.th;
    g.clear();
    let cursor: { x: number; y: number } | null = null;
    const focusView = this.overlayView() ?? (this.focus ? this.views.get(this.focus) : undefined); // the modes of the program that has the keys
    if (L.tooSmall) drawCentered(g, { x: 0, y: 0, w: cols, h: rows }, ['Too small', `${this.prefix.label} q leaves`]);
    else {
      const mine = this.tabPanes();
      const stuck = new Set([...this.views.values()].filter((v) => v.state === 'lost').map((v) => v.id));
      const was = this.drawn;
      if (L.side) {
        const navWs = this.ui.mode === 'navigate' ? this.ui.ws : null;
        const folderOf = new Map(this.list.workspaces.map((w) => [w.workspace_id, w.folder]));
        const spaces = spaceRows(this.list, this.snap, this.ws, stuck, this.worktreeParents()).map((r) => {
          const git = this.gitInfo.get(folderOf.get(r.id) ?? '') ?? undefined;
          return { ...r, ...(r.id === navWs ? { selected: true } : {}), ...(git ? { git } : {}) };
        });
        const agents = agentRows({ list: this.list, snap: this.snap, focus: this.focus, stuck, move: { moving: this.moving, results: this.moveNotes, plan: this.plan }, order: this.prefs.agents });
        this.sideHits = L.sideMode === 'open'
          ? drawSide(g, L.side, th, { spaces, agents, order: this.prefs.agents, split: this.prefs.sideSplit, spaceScroll: this.spaceScroll, agentScroll: this.agentScroll, revealSpace: was.ws !== this.ws || was.nav !== navWs, revealAgent: was.focus !== this.focus })
          : drawRail(g, L.side, th, { spaces, agents });
        if (L.sideMode === 'open') { this.spaceScroll = this.sideHits.spaceScroll.start; this.agentScroll = this.sideHits.agentScroll.start; }
      } else this.sideHits = noSideHits();
      // The tab row moves to show the current tab when another one became current (or the terminal's width changed).
      this.tabHits = drawTabRow(g, L.tabRow, th, { tabs: this.wsTabs(), tab: this.tab, scroll: this.tabScroll, reveal: was.tab !== this.tab || was.cols !== cols, zoomedTabs: this.zoomed, states: tabStates(this.list, this.snap, stuck) });
      this.tabScroll = this.tabHits.scroll;
      this.paintDrop(g, L);
      { const h = this.hoverTarget(); this.hoverKey = h ? `${h.x},${h.y},${h.w},${h.h}` : ''; if (h) paintHover(g, h, th); }
      this.drawn = { ws: this.ws, tab: this.tab, focus: this.focus, cols, nav: this.ui.mode === 'navigate' ? this.ui.ws : null };
      for (const slot of L.panes) {
        const p = mine[slot.index];
        if (!p) continue;
        const v = this.views.get(p.pane_id);
        const focused = p.pane_id === this.focus;
        if (v && v.scroll > 0) { // new output must not move what is being read
          const grown = v.emu.scrollMax - v.lastBase;
          if (grown > 0) v.scroll = Math.min(v.emu.scrollMax, v.scroll + grown);
          v.lastBase = v.emu.scrollMax;
        }
        // Two or more panes: each in its box, its name (when it has one) in the top border, what is unusual about it in the bottom one.
        if (slot.boxed) drawPaneBox(g, slot.box, th, { focused, name: p.name ? shownName(p, this.snap, this.panes) : '', note: v ? this.paneNote(v) : '' });
        if (v) v.emu.paint(g, slot.body, v.scroll);
        if (v && this.copy?.pane === v.id) this.paintMatches(g, slot.body, v, false);
        if (v && this.sel?.pane === v.id) this.paintSel(g, slot.body, v);
        if (v && this.copy?.pane === v.id) { this.paintMatches(g, slot.body, v, true); this.paintCopyCursor(g, slot.body, v); }
        if (v && this.linkHover?.pane === v.id) { // the link under the pointer while Ctrl is held: underlined
          const h = this.linkHover, y = h.line - v.emu.top(v.scroll);
          if (y >= 0 && y < slot.body.h) for (let x = h.x0; x <= Math.min(h.x1, slot.body.w - 1); x++) g.at[(slot.body.y + y) * g.cols + slot.body.x + x] |= UNDERLINE;
        }
        if (v && slot.boxed) drawScrollBar(g, slot.box.x + slot.box.w - 1, slot.body.y, slot.body.h, th, { max: v.emu.scrollMax, scroll: v.scroll, focused });
        else if (v && v.scroll > 0) drawScrollBar(g, slot.body.x + slot.body.w - 1, slot.body.y, slot.body.h, th, { max: v.emu.scrollMax, scroll: v.scroll, focused });
        if (!v || v.state === 'connecting') drawCentered(g, slot.body, ['connecting…'], { fg: th.overlay1 });
        if (focused && v && v.state === 'live' && this.ui.mode === 'pass' && v.scroll === 0 && !v.modes.modes.cursorHidden) {
          const c = v.emu.cursor;
          if (c.x < slot.body.w && c.y < slot.body.h) cursor = { x: slot.body.x + c.x, y: slot.body.y + c.y };
        }
      }
      if (!mine.length && (this.opening || this.needOne)) drawCentered(g, L.main, ['opening a terminal…'], { fg: th.overlay1 });
      // A command's pane over the tab, or in a box: drawn over the panes; the cursor is its program's.
      const over = this.overlayRects();
      if (over) {
        const v = this.views.get(over.pane);
        g.fill(over.box, ' ');
        if (over.boxed) drawPaneBox(g, over.box, th, { focused: true });
        cursor = null;
        if (v) v.emu.paint(g, over.body, v.scroll);
        if (!v || v.state === 'connecting') drawCentered(g, over.body, ['connecting…'], { fg: th.overlay1 });
        else if (v.state === 'live' && v.scroll === 0 && !v.modes.modes.cursorHidden) { const c = v.emu.cursor; if (c.x < over.body.w && c.y < over.body.h) cursor = { x: over.body.x + c.x, y: over.body.y + c.y }; }
      }
      const corner = this.cornerText(focusView, L);
      this.cornerAt = corner ? drawNote(g, { x: L.main.x, y: 0, w: L.main.w, h: rows }, th, corner) : null;
      if (Date.now() - this.copiedAt < COPIED_MS) drawCopied(g, { x: L.main.x, y: L.main.y, w: L.main.w, h: L.main.h - (this.ui.mode === 'pass' ? 0 : 1) }, th);
      this.noticeAt = this.notice ? drawNotice(g, { x: L.main.x, y: L.main.y, w: L.main.w, h: L.main.h }, th, this.notice, corner ? 3 : 0) : null;
      if (this.diag) { const t = ` ${clip(this.diag, cols - 2)} `; g.text(cols - textWidth(t), 0, t, { fg: th.yellow, bg: th.panelBg }); } // something in the config was not used
      const barCursor = this.drawBar(g, L.main);
      if (barCursor) cursor = barCursor;
      const box = this.drawOverlay(g, { x: 0, y: 0, w: cols, h: rows });
      if (box) cursor = box;
    }
    if (cursor && this.cellCursor) { // drawn as a cell: the terminal's own cursor stays hidden and is never moved
      const i = cursor.y * cols + cursor.x;
      if (i >= 0 && i < g.at.length) g.at[i] ^= INVERSE;
      cursor = null;
    }
    const want = desiredOuter(focusView?.modes.modes ?? null, { passthrough: this.ui.mode === 'pass', mouse: this.mouse, cursor: cursor !== null, windows: this.windows });
    if (th.paints && (th.bg !== DEFAULT || th.ink !== DEFAULT)) g.base(th.ink, th.bg); // the view's own background and text colour, whatever the terminal's theme
    const cells = diff(this.front, g);
    let out = '';
    if (cells) {
      // Hide the cursor while cells are written, so it does not flash across the screen.
      if (!this.outer.cursorHidden) { out += '\x1b[?25l'; this.outer = { ...this.outer, cursorHidden: true }; }
      out += cells;
      this.cursorAt = '';
    }
    const at = cursor ? `\x1b[${(cursor as { y: number }).y + 1};${(cursor as { x: number }).x + 1}H` : '';
    if (at && at !== this.cursorAt) out += at;
    this.cursorAt = at;
    out += outerSeq(this.outer, want);
    const title = this.titleNow();
    if (title !== null && title !== this.titleSent) { if (this.titleSent === null) out += '\x1b[22;0t'; out += `\x1b]2;${title}\x07`; this.titleSent = title; } // the old title is kept on the terminal's stack
    this.outer = want;
    // One frame is one write, and all of it is inside the marks that ask the terminal to show it in one go: the
    // changed cells, the cursor hidden for them, put where it belongs and shown again. A terminal that honours the
    // marks never shows a frame half drawn or the cursor on its way; one that does not ignores them.
    if (cells) out = '\x1b[?2026h' + out + '\x1b[?2026l';
    if (!this.front || this.front.cols !== cols || this.front.rows !== rows) this.front = new Grid(cols, rows);
    this.front.copyFrom(g);
    if (!out) { this.inputAt = 0; return; }
    let traced: (() => void) | undefined;
    if (this.tr.on) {
      const built = this.tr.now(), asked = this.askedAt, input = this.inputAt, bytes = out.length;
      this.inputAt = 0;
      // build: making the frame and finding what changed; wait: from when it was asked for to when it was made;
      // drain: until the terminal had taken the bytes; input: from what the owner did to the frame that answers it.
      traced = () => this.tr.ev('frame', { build: built - t0, wait: Math.max(0, t0 - asked), drain: this.tr.now() - built, bytes, cells: cells.length, ...(input ? { input: this.tr.now() - input } : {}) }, ['build', 'wait', 'drain', 'input']);
    }
    if (!this.stdout.write(out, traced)) {
      this.blocked = true;
      this.stdout.once('drain', () => { this.blocked = false; if (this.dirty) this.invalidate(); });
    }
  }

  /**
   * The mode bar on the last row of the pane area while a mode has the keyboard, with the keys of that mode (the
   * terminal app people come from words them so). Returns where the cursor goes while copy mode's search line is open.
   */
  private drawBar(g: Grid, main: Rect): { x: number; y: number } | null {
    const th = this.th, mode = this.ui.mode, P = this.prefix.label;
    const k = (text: string): BarPart => ({ text, kind: 'key' }), t = (text: string): BarPart => ({ text, kind: 'text' }), m = (text: string): BarPart => ({ text, kind: 'mode' });
    const bar = { x: main.x, y: main.y + main.h - 1, w: main.w, h: 1 };
    if (mode === 'prefix') { drawModeBar(g, bar, th, [m(' PREFIX '), t(' '), k('esc'), t(' cancel  '), k(P), t(' send prefix  '), k(prefixKeyLabel(this.keymap, 'navigate')), t(' workspace nav  '), k(prefixKeyLabel(this.keymap, 'help')), t(' keybinds')]); return null; }
    if (mode === 'navigate') { drawModeBar(g, bar, th, [m(' NAVIGATE '), t(' esc back  '), k('↑/↓'), t(' workspace  '), k('tab'), t(' pane  '), k(prefixKeyLabel(this.keymap, 'help')), t(' keybinds')]); return null; }
    if (mode === 'resize') { drawModeBar(g, bar, th, [m(' RESIZE '), t('  '), k('h/l'), t(' width  '), k('j/k'), t(' height  '), k('esc'), t(' done')], { resize: true }); return null; }
    if (mode !== 'copy' || !this.copy) return null;
    const c = this.copy;
    if (c.prompt) return drawSearchBar(g, bar, th, { back: c.prompt.dir < 0, text: c.prompt.field.text, cursor: c.prompt.field.cursor });
    const status = c.current !== null ? ` ${c.current + 1}/${c.matches.length}` : c.query ? ' 0/0' : '';
    const quiet = !c.query && !c.sel;
    drawModeBar(g, bar, th, [m(' COPY '), t(' '), k('h/j/k/l w/b/e { }'), t(' move  '), k('/ ?'), t(' search  '), k('n/N'), t(` repeat${status}  `), k('v/space'), t(` ${c.sel ? 'selecting' : 'select'}  `), k('y/enter'), t(' copy  '), k(quiet ? 'q/esc' : 'esc'), t(quiet ? ' exit' : ' clear  q exit')]);
    return null;
  }

  /** Copy mode's cursor: a cell on the accent, bold. */
  private paintCopyCursor(g: Grid, body: Rect, v: PaneView): void {
    const line = this.copyLine();
    if (line === null || !this.copy) return;
    const y = line - v.emu.top(v.scroll), x = this.copy.col;
    if (y < 0 || y >= body.h || x >= body.w) return;
    const i = (body.y + y) * g.cols + body.x + x;
    g.tint(body.x + x, body.y + y, this.th.panelBg === DEFAULT ? this.th.surfaceDim : this.th.panelBg, this.th.blue);
    g.at[i] |= BOLD;
  }

  /** What the last search found, where it shows: the others on a quiet colour, the current one (`current`) on the accent. */
  private paintMatches(g: Grid, body: Rect, v: PaneView, current: boolean): void {
    const c = this.copy;
    if (!c) return;
    const top = v.emu.top(v.scroll), w = Math.min(body.w, v.emu.cols);
    this.copyMatches().forEach((mt, i) => {
      if ((i === c.current) !== current || mt.end.line < top || mt.start.line > top + body.h - 1) return;
      for (let line = Math.max(top, mt.start.line); line <= Math.min(top + body.h - 1, mt.end.line); line++) {
        const span = rowSpan(mt.start, mt.end, line, w);
        if (!span) continue;
        for (let x = span[0]; x <= span[1]; x++) {
          g.tint(body.x + x, body.y + line - top, current ? this.th.onBlue : this.th.ink, current ? this.th.blue : this.th.surface1);
          if (current) g.at[(body.y + line - top) * g.cols + body.x + x] |= BOLD;
        }
      }
    });
  }

  /** While a tab or a workspace is dragged: a bar in the accent colour where it will land. */
  private paintDrop(g: Grid, L: Layout): void {
    const d = this.drag;
    if (!d || (d.kind !== 'tab-move' && d.kind !== 'space-move') || d.to === null) return;
    if (d.kind === 'tab-move') {
      const rest = this.tabOrderIds().filter((x) => x !== d.tab), hits = this.tabHits.tabs;
      const before = rest[d.to], hit = before ? hits.find((t) => t.tabId === before) : null;
      const last = hits.length ? hits[hits.length - 1] : null;
      // In front of the tab it goes before; past the last, after it.
      const x = hit ? Math.max(L.tabRow.x, hit.x0 - 1) : last ? Math.min(L.tabRow.x + L.tabRow.w - 1, last.x1 + 1) : -1;
      if (x >= L.tabRow.x) g.set(x, L.tabRow.y, '│', this.th.blueHi, g.bg[L.tabRow.y * g.cols + x]);
      return;
    }
    // On the row of the workspace whose place it takes.
    const rest = this.spaceOrderIds().filter((x) => x !== d.ws), target = rest[Math.min(d.to, rest.length - 1)];
    const y = [...this.sideHits.spaces.entries()].find(([, id]) => id === target)?.[0];
    if (y !== undefined && L.side) g.set(L.side.x, y, '▌', this.th.blueHi, g.bg[y * g.cols + L.side.x]);
  }

  /** What is unusual about a pane, for its box's bottom border: it ended, it was lost, it is scrolled back (`scrolling`: the keys scroll it now). */
  private paneNote(v: PaneView): string {
    if (v.state === 'ended') return 'ended';
    if (v.state === 'lost') return v.error || 'disconnected';
    return v.scroll > 0 ? `scrolled back ${v.scroll} of ${v.emu.scrollMax}` : '';
  }

  /**
   * The small box in the bottom right corner. There is no status line: while the view has the keyboard it says
   * what the keys do now; else the note of the last few seconds; else what is unusual about a pane that has no box.
   */
  private cornerText(v: PaneView | undefined, L: Layout): string {
    // A pane in a box says such things in its bottom border; one without a box has only this corner.
    const alone = L.panes.length === 1 && !L.panes[0].boxed;
    if (this.note) return this.note;
    return alone && v ? this.paneNote(v) : '';
  }

  private drawOverlay(g: Grid, area: Rect): { x: number; y: number } | null {
    const ui = this.ui, th = this.th;
    const hits = this.dialog = noDialog();
    if (ui.mode === 'menu') { drawMenu(g, ui.rect, th, ui.menu, ui.sel); return null; }
    if (ui.mode === 'confirm') { drawConfirm(g, area, th, { title: ui.title, text: ui.text, red: ui.red }, hits); return null; }
    if (ui.mode === 'prompt') return drawPrompt(g, area, th, { title: ui.title, value: ui.value.text, cursor: ui.value.cursor, selected: ui.value.replace, error: ui.error, busy: ui.busy }, hits);
    if (ui.mode === 'help') {
      const r = drawHelp(g, area, th, this.helpList(ui.v), ui.v);
      this.helpHits = r.hits;
      return r.cursor;
    }
    if (ui.mode === 'settings') { this.settingsHits = drawSettings(g, area, th, ui.v, this.settings()); return null; }
    if (ui.mode === 'goto') {
      const r = drawGoto(g, area, th, this.gotoList(ui.v), ui.v);
      ui.v.scroll = r.scroll;
      this.gotoHits = r.hits;
      return r.cursor;
    }
    return null;
  }
}

/** `shiftboss tui` with its options given. Returns the exit code once the terminal has been given back. */
export async function tuiCmd(o: TuiOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error('shiftboss tui needs a terminal.'); return 2; }
  // Refuse an unsafe terminal folder before anything is drawn (readHostInfo explains why).
  try { readHostInfo(o.dir); } catch (e) { console.error('shiftboss tui: ' + (e as Error).message); return 1; }
  // What is said while the server starts is on screen only until it answers: nothing of it is left in the
  // terminal's scroll-back when the view is left again.
  // Stage 6: with a host running there is something to show at once: the view is drawn first, and the server is
  // started behind it (what that finds is a note in the view). Without one the server must answer first: it brings
  // the tabs of last time back, or opens the first shell.
  if (hostRuns(o.dir)) {
    const server = ensureServer({ port: o.port, dataDir: o.dataDir, say: () => {} }).then((up) => (up.ok ? null : `ShiftBoss is not running and ${up.why}.`), (e) => `ShiftBoss could not be started (${(e as Error).message}).`);
    const behind = Promise.all([server, o.behind ?? Promise.resolve(null)]).then((notes) => notes.filter(Boolean).join(' ') || null);
    return new Tui({ ...o, behind }).run();
  }
  let said = false;
  const up = await ensureServer({ port: o.port, dataDir: o.dataDir, say: (line) => { said = true; process.stdout.write(transientLine(line, process.stdout.columns || 80)); } });
  if (said) process.stdout.write(ERASE_LINE);
  if (!up.ok) { console.error(`shiftboss tui: ShiftBoss is not running and ${up.why}.`); return 1; }
  return new Tui(o).run();
}

/** Does a terminal host run for this folder (stage 6: then the view is drawn before anything else is checked)? */
export function hostRuns(dir: string): boolean {
  try { const i = readHostInfo(dir); return !!i && pidAlive(i.pid); } catch { return false; }
}

/** This install's options: its data folder, port and prefix key, from the config file and the environment. */
export function tuiOptions(terminal?: string | null): TuiOptions {
  const cfg = loadConfig();
  const dataDir = cfg.dataDir ?? installDataDir();
  const named = terminal && terminal !== MAIN ? terminal : null;
  return { dir: namedDir(dataDir, named), dataDir, port: resolvePort(), prefix: cfg.tuiPrefix, tui: cfg.tui, trace: process.env[TRACE_ENV], ...(named ? { terminal: named, prefsDir: namedRoot(dataDir, named) } : {}) };
}

/** `shiftboss tui [--terminal NAME]`: open the TUI for this install (on a named terminal when one is named). */
export const openTui = (terminal?: string | null, behind?: Promise<string | null>): Promise<number> => tuiCmd({ ...tuiOptions(terminal), ...(behind ? { behind } : {}) });

/**
 * For commands that end by showing the sessions (`shiftboss terminal move`, `shiftboss migrate`): open the TUI now
 * if stdin and stdout are a terminal. Returns its exit code, or null when this is not a terminal and nothing was
 * opened.
 */
export async function openTuiIfTerminal(): Promise<number | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  return openTui();
}
