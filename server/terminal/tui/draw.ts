// Painting everything that is not a pane's own content into the frame: the sidebar (`spaces` and `agents`, or
// folded to a rail), the tab row of the current workspace, the box around each pane when two or more show, a
// pane's scroll bar, the small boxes (a note in the corner, the one-field box for a new tab or a name, a question,
// the keys) and the right-click menu. There is no status line. The sidebar and the tab row
// are drawn the way the terminal app people come from draws them, cell for cell (docs/TERMINAL-CORE.md lists the
// rules); blue is the accent, and the state colours are a session's state and nothing else (theme.ts). Pure over
// the Grid, unit tested (test/tui.test.ts).
import { viewport } from './field';
import { BOLD, clip, DEFAULT, DIM, type Grid, type Rect, type Style, textWidth } from './grid';
import { type ListScroll, listReveal, listScroll, listThumb, railRows, scrollThumb, SIDE_SPLIT, sideRows, tabStrip, tabWidth, windowTop } from './layout';
import { type Menu, menuRowY } from './menu';
import { type AgentRow, gitRowText, type HostTab, type PaneState, type SpaceRow, tabText } from './sidebar';
import type { Theme } from './theme';

/**
 * The state mark: a filled dot for working (yellow), needs you (red) and done (teal), a ring for idle (green), a
 * small dot for a workspace that holds no session. A session whose connection the view lost has a filled dot of
 * its own colour.
 */
export function dot(state: PaneState | null, th: Theme): { ch: string; fg: number } {
  // With the distinct symbols (settings, indicators): × needs you, ◐ working, ✓ done, ○ idle.
  if (state === null) return { ch: '·', fg: th.overlay0 };
  if (state === 'working') return { ch: th.symbols ? '◐' : '●', fg: th.yellow };
  if (state === 'blocked') return { ch: th.symbols ? '×' : '●', fg: th.red };
  if (state === 'done') return { ch: th.symbols ? '✓' : '●', fg: th.teal };
  if (state === 'stuck') return { ch: th.symbols ? '!' : '●', fg: th.peach };
  return { ch: '○', fg: th.green };
}

export interface Span { x0: number; x1: number }
type RowSpan = Span & { y: number };

/** A part of a sidebar row: a state mark (never cut) or a piece of text that may be. */
export interface RowPart { text: string; style: Style; mark?: boolean }

/**
 * A sidebar row's parts fitted into `max` columns. A blank follows a mark; " · " stands between two texts. When
 * there is not room for all of it every text is cut, each ending in …: by turns one column at a time, so short
 * ones show whole and long ones share what is left (`inOrder`: the first text gets what it needs, then the next;
 * a last text left with fewer than `minTail` columns is dropped). When not even one column of each text fits, the
 * texts nearest the end are kept.
 */
export function fitRow(parts: RowPart[], max: number, sep: Style, o: { inOrder?: boolean; minTail?: number } = {}): { text: string; style: Style }[] {
  const ps = parts.filter((p) => p.text);
  const fixed = ps.map((p) => (p.mark ? textWidth(p.text) : 0)), flex = ps.map((p) => (p.mark ? 0 : textWidth(p.text)));
  const sepOf = (i: number) => (ps[i].mark ? ' ' : ' · ');
  const idx = (on: boolean[]) => on.flatMap((a, i) => (a ? [i] : []));
  const seps = (on: boolean[]) => idx(on).slice(0, -1).reduce((n, i) => n + sepOf(i).length, 0);
  const least = (on: boolean[]) => idx(on).reduce((n, i) => n + fixed[i] + (flex[i] > 0 ? 1 : 0), 0) + seps(on);
  const on = ps.map(() => true);
  if (least(on) > max) {
    flex.forEach((f, i) => { if (f > 0) on[i] = false; });
    for (let i = ps.length - 1; i >= 0; i--) if (flex[i] > 0) { on[i] = true; if (least(on) > max) on[i] = false; }
  }
  const budget: number[] = flex.map((f, i) => (on[i] && f > 0 ? 1 : 0));
  let left = Math.max(0, max - seps(on) - idx(on).reduce((n, i) => n + fixed[i], 0) - budget.reduce((a, c) => a + c, 0));
  if (o.inOrder) {
    for (let i = 0; i < ps.length && left > 0; i++) if (budget[i] > 0) { const add = Math.min(flex[i] - budget[i], left); budget[i] += add; left -= add; }
    const texts = idx(on).filter((i) => flex[i] > 0), last = texts[texts.length - 1];
    if (texts.length > 1 && budget[last] < Math.min(flex[last], o.minTail ?? 0)) return fitRow(ps.filter((_, i) => i !== last), max, sep, o);
  } else {
    for (let grew = true; left > 0 && grew;) {
      grew = false;
      for (let i = 0; i < ps.length && left > 0; i++) if (budget[i] > 0 && budget[i] < flex[i]) { budget[i]++; left--; grew = true; }
    }
  }
  const out: { text: string; style: Style }[] = [];
  const shown = idx(on);
  shown.forEach((i, k) => {
    if (k > 0) out.push({ text: sepOf(shown[k - 1]), style: sep });
    out.push({ text: ps[i].mark ? ps[i].text : clip(ps[i].text, budget[i]), style: ps[i].style });
  });
  return out;
}

/** A list's scroll bar as drawn: its column, first row and height. */
export interface BarAt { x: number; y: number; h: number }

/** What of the sidebar a click can land on. */
export interface SideHits {
  /** Screen row to workspace, and to session (both lines of its entry). */
  spaces: Map<number, string>;
  agents: Map<number, string>;
  newAt: RowSpan | null; menuAt: RowSpan | null; orderAt: RowSpan | null; foldAt: RowSpan | null;
  /** The open sidebar's edge (its rule), which can be dragged: its column. */
  edgeX: number | null;
  /** The line between `spaces` and `agents`, which can be dragged: its row. */
  ruleY: number | null;
  /** Where the workspaces and the entries are listed (the wheel scrolls them), how far each is scrolled, and its scroll bar when it has one. */
  spacesBody: Rect | null; agentsBody: Rect | null;
  spaceScroll: ListScroll; agentScroll: ListScroll;
  spaceBar: BarAt | null; agentBar: BarAt | null;
}
const NO_SCROLL: ListScroll = { start: 0, max: 0, shown: 0 };
export const noSideHits = (): SideHits => ({ spaces: new Map(), agents: new Map(), newAt: null, menuAt: null, orderAt: null, foldAt: null, edgeX: null, ruleY: null, spacesBody: null, agentsBody: null, spaceScroll: NO_SCROLL, agentScroll: NO_SCROLL, spaceBar: null, agentBar: null });

/** What the open sidebar shows. `spaceScroll` and `agentScroll`: the first workspace and the first entry drawn; `reveal…`: move that so the current workspace, the focused session, shows. */
export interface SideView { spaces: SpaceRow[]; agents: AgentRow[]; order: 'grouped' | 'priority'; split?: number; spaceScroll?: number; agentScroll?: number; revealSpace?: boolean; revealAgent?: boolean }

/** A list's scroll bar: a thin track on the list's last column, the thumb brighter. */
function drawListBar(g: Grid, bar: BarAt, th: Theme, s: ListScroll, bg: number): void {
  const t = listThumb(bar.h, s);
  if (!t) return;
  for (let i = 0; i < bar.h; i++) g.set(bar.x, bar.y + i, '▕', i >= t.top && i < t.top + t.size ? th.overlay0 : th.surfaceDim, bg);
}

/** The parts of an entry's first line. */
function agentParts(a: AgentRow, th: Theme, bg: number): { parts: RowPart[]; inOrder: boolean } {
  const d = dot(a.state, th), dim: Style = { fg: th.overlay0, bg };
  if (a.kind === 'coming') return { parts: [{ text: d.ch, style: dim, mark: true }, { text: a.why, style: dim }, { text: a.from, style: dim }], inOrder: true };
  return { parts: [{ text: d.ch, style: { fg: d.fg, bg }, mark: true }, { text: a.workspace, style: { fg: a.focused ? th.ink : th.subtext0, bg, at: BOLD } }, { text: a.tab, style: dim }], inOrder: false };
}

/**
 * The open sidebar: its columns and a rule at the right, which is its edge. `spaces`: the heading, a blank row, a
 * row per workspace (state mark, name; the current one bold on the row colour), and "new" and "menu" in the
 * area's last row. Under a line, `agents` with the order switch at the right, a blank row, and an entry of two
 * lines per session (state mark, workspace and tab; then its name, dim), the focused one on the row colour; a
 * session that is not here yet has, in place of where it is, why it is not and where it runs, all dim. A list
 * longer than its area shows whole entries from where it is scrolled to, with a thin scroll bar on its last
 * column. The fold control lies on the last row.
 */
export function drawSide(g: Grid, r: Rect, th: Theme, o: SideView): SideHits {
  const hits = noSideHits();
  const side = th.sidebarBg;
  g.fill(r, ' ', { bg: side });
  const w = r.w - 1, x = r.x, edge = r.x + w - 1; // text columns x..edge; the rule is the column after
  for (let y = r.y; y < r.y + r.h; y++) g.set(x + w, y, '│', th.surfaceDim, side);
  hits.edgeX = x + w;
  if (w < 1 || r.h < 1) return hits;
  const rows = sideRows(r.h, o.split ?? SIDE_SPLIT);
  const at = (row: number) => r.y + row;
  const head: Style = { fg: th.overlay0, bg: side, at: BOLD }, quiet: Style = { fg: th.overlay0, bg: side };
  const put = (px: number, y: number, text: string, st: Style, max: number) => { if (max > 0) g.text(px, y, text, st, Math.min(max, edge + 1 - px)); };
  const line = (px: number, y: number, pieces: { text: string; style: Style }[]) => { let cx = px; for (const p of pieces) cx += g.text(cx, y, p.text, p.style, edge + 1 - cx); };

  // spaces
  put(x + 1, at(0), 'spaces', head, w - 1);
  const sBody: Rect = { x, y: at(rows.spacesTop), w, h: rows.spacesRoom };
  hits.spacesBody = sBody;
  const cursor = o.spaces.findIndex((s) => s.selected), current = cursor >= 0 ? cursor : o.spaces.findIndex((s) => s.current);
  const sHeights = o.spaces.map((s) => (s.git ? 2 : 1)); // stage 6: a workspace in a git repository has its git row
  const sScroll = listScroll(sHeights, sBody.h, o.revealSpace && current >= 0 ? listReveal(sHeights, sBody.h, o.spaceScroll ?? 0, current) : o.spaceScroll ?? 0);
  hits.spaceScroll = sScroll;
  const sBar = sScroll.max > 0 && w > 1;
  const sW = w - (sBar ? 1 : 0);
  for (let i = 0, y = sBody.y; i < sScroll.shown; y += sHeights[sScroll.start + i], i++) {
    const s = o.spaces[sScroll.start + i];
    // Navigate mode's cursor is on the selection colour; the current workspace on the row colour.
    const bg = s.selected ? th.selectionBg : s.current ? th.activeRowBg : side;
    if (s.current || s.selected) g.fill({ x, y, w: sW, h: 1 }, ' ', { bg });
    const d = dot(s.state, th);
    // A worktree under its repository's workspace: one step in, with a corner before its mark.
    line(x + 1, y, fitRow([...(s.child ? [{ text: '└', style: { fg: th.overlay0, bg }, mark: true }] : []), { text: d.ch, style: { fg: d.fg, bg }, mark: true }, { text: s.label, style: s.current ? { fg: th.ink, bg, at: BOLD } : { fg: th.subtext0, bg } }], Math.max(0, sW - 3), { fg: th.overlay0, bg }));
    hits.spaces.set(y, s.id);
    if (s.git && y + 1 < sBody.y + sBody.h) {
      // The second row: the branch, dim, under the name; the counts after it.
      if (s.current || s.selected) g.fill({ x, y: y + 1, w: sW, h: 1 }, ' ', { bg });
      const t = gitRowText(s.git), indent = s.child ? 4 : 3;
      line(x + indent, y + 1, fitRow([{ text: t.branch, style: { fg: th.overlay0, bg } }, ...(t.counts ? [{ text: t.counts, style: { fg: th.subtext0, bg }, mark: true }] : [])], Math.max(0, sW - indent - 1), { fg: th.overlay0, bg }));
      hits.spaces.set(y + 1, s.id);
    }
  }
  if (sBar) { hits.spaceBar = { x: x + w - 1, y: sBody.y, h: sBody.h }; drawListBar(g, hits.spaceBar, th, sScroll, side); }
  if (rows.footY >= 0 && rows.footY < r.h) {
    put(x + 1, at(rows.footY), 'new', quiet, w - 1);
    hits.newAt = { y: at(rows.footY), x0: x, x1: x + Math.min(5, w) - 1 };
    put(edge - 3, at(rows.footY), 'menu', quiet, 4);
    hits.menuAt = { y: at(rows.footY), x0: Math.max(x, edge - 5), x1: edge };
  }

  // agents
  if (rows.ruleY < r.h) { for (let c = x; c <= edge; c++) g.set(c, at(rows.ruleY), '─', th.surfaceDim, side); if (r.h >= 6) hits.ruleY = at(rows.ruleY); }
  if (rows.agentsY < r.h) {
    put(x + 1, at(rows.agentsY), 'agents', head, w - 1);
    const label = clip(o.order, w), lw = textWidth(label);
    put(edge - lw + 1, at(rows.agentsY), label, head, lw);
    hits.orderAt = { y: at(rows.agentsY), x0: edge - lw + 1, x1: edge };
  }
  const aBody: Rect = { x, y: at(rows.listTop), w, h: rows.listRoom };
  hits.agentsBody = aBody;
  const focused = o.agents.findIndex((a) => a.focused);
  const aHeights = o.agents.map(() => 2);
  const aScroll = listScroll(aHeights, aBody.h, o.revealAgent && focused >= 0 ? listReveal(aHeights, aBody.h, o.agentScroll ?? 0, focused) : o.agentScroll ?? 0);
  hits.agentScroll = aScroll;
  const aBar = aScroll.max > 0 && w > 1;
  const aW = w - (aBar ? 1 : 0);
  for (let i = 0; i < aScroll.shown; i++) {
    const a = o.agents[aScroll.start + i], y = aBody.y + 2 * i;
    const bg = a.focused ? th.activeRowBg : side;
    if (a.focused) g.fill({ x, y, w: aW, h: 2 }, ' ', { bg });
    const first = agentParts(a, th, bg);
    line(x + 1, y, fitRow(first.parts, Math.max(0, aW - 1), { fg: th.overlay0, bg }, first.inOrder ? { inOrder: true, minTail: 6 } : {}));
    const second = a.name;
    // The lead session: a dim "lead" after its name, in the interface blue (never a state colour).
    // A session past the warn line: its context % at the end, amber, red past the replace line (a state colour: wear).
    if (a.kind === 'agent' && (a.lead || a.ctx)) {
      const parts: RowPart[] = [{ text: second, style: { fg: th.overlay0, bg } }];
      if (a.lead) parts.push({ text: 'lead', style: { fg: th.blue, bg, at: DIM }, mark: true });
      if (a.ctx) parts.push({ text: a.ctx.pct + '%', style: { fg: a.ctx.tone === 'red' ? th.red : th.yellow, bg }, mark: true });
      line(x + 3, y + 1, fitRow(parts, Math.max(0, aW - 3), { fg: th.overlay0, bg }));
    } else put(x + 3, y + 1, clip(second, Math.max(0, aW - 3)), { fg: th.overlay0, bg }, aW - 3);
    const pane = a.paneId;
    if (pane) { hits.agents.set(y, pane); hits.agents.set(y + 1, pane); }
  }
  if (aBar) { hits.agentBar = { x: x + w - 1, y: aBody.y, h: aBody.h }; drawListBar(g, hits.agentBar, th, aScroll, side); }

  // The fold control lies over the end of the last row.
  g.set(edge, at(rows.foldY), '«', th.overlay0, side);
  hits.foldAt = { y: at(rows.foldY), x0: Math.max(x, edge - 2), x1: edge };
  return hits;
}

/**
 * The folded sidebar: 3 columns and a rule. In the upper half a row per workspace (its number, then its state
 * mark), the current one on the row colour; under a line a row per session (its place in the list, then its
 * mark), the focused one on the row colour and those that are not here yet dim; the control that opens it again
 * in the last row.
 */
export function drawRail(g: Grid, r: Rect, th: Theme, o: { spaces: SpaceRow[]; agents?: AgentRow[] }): SideHits {
  const hits = noSideHits();
  const side = th.sidebarBg;
  g.fill(r, ' ', { bg: side });
  const w = r.w - 1, x = r.x;
  for (let y = r.y; y < r.y + r.h; y++) g.set(x + w, y, '│', th.surfaceDim, side);
  if (w < 1 || r.h < 1) return hits;
  const rows = railRows(r.h);
  const row = (y: number, n: number, mark: { ch: string; fg: number }, on: boolean, cursor = false) => {
    const bg = cursor ? th.selectionBg : on ? th.activeRowBg : side;
    if (on || cursor) g.fill({ x, y, w, h: 1 }, ' ', { bg });
    g.text(x, y, String(n).slice(0, 2), { fg: on || cursor ? th.ink : th.overlay0, bg }, Math.min(2, w));
    if (w > 2) g.set(x + 2, y, mark.ch, mark.fg, bg);
  };
  const sel = o.spaces.findIndex((s) => s.selected);
  const top = windowTop(o.spaces.length, rows.spacesRoom, Math.max(0, sel >= 0 ? sel : o.spaces.findIndex((s) => s.current)));
  for (let i = 0; i < rows.spacesRoom && top + i < o.spaces.length; i++) {
    const s = o.spaces[top + i], y = r.y + i;
    row(y, s.number, dot(s.state, th), s.current, !!s.selected);
    hits.spaces.set(y, s.id);
  }
  if (rows.ruleY >= 0) for (let c = x; c < x + w; c++) g.set(c, r.y + rows.ruleY, '─', th.surfaceDim, side);
  const agents = o.agents ?? [];
  const first = windowTop(agents.length, rows.agentsRoom, Math.max(0, agents.findIndex((a) => a.focused)));
  for (let i = 0; i < rows.agentsRoom && first + i < agents.length; i++) {
    const a = agents[first + i], y = r.y + rows.agentsTop + i, d = dot(a.state, th);
    row(y, first + i + 1, a.kind === 'coming' ? { ch: d.ch, fg: th.overlay0 } : d, !!a.focused);
    if (a.paneId) hits.agents.set(y, a.paneId);
  }
  g.set(x + Math.floor(w / 2), r.y + rows.foldY, '»', th.overlay0, side);
  hits.foldAt = { y: r.y + rows.foldY, x0: x, x1: x + w - 1 };
  return hits;
}

export interface TabHit extends Span { tabId: string }
export interface TabRowHits { tabs: TabHit[]; plus: Span | null; /** " < " and " > ", when the tabs do not all fit. */ left: Span | null; right: Span | null; /** The first tab drawn, and the last one that can be first. */ scroll: number; max: number }

/**
 * The tab row of the current workspace, on the bar colour: a block per tab, its name (or its number when it has
 * none) in the middle with at least two columns each side and never under eight columns in all; the current one
 * on blue (bold when it was named), the others on the surface colour (a named one slightly brighter); one column
 * between two, then " + ". `zoomed`: the current tab shows one pane alone by the owner's choice, and says " Z"; `zoomedTabs`: every tab that does.
 * When the tabs do not all fit, " < " and " > " scroll them and a … stands where tabs are hidden; `reveal` starts
 * the row where the current tab sits nearest the middle.
 */
export function drawTabRow(g: Grid, r: Rect, th: Theme, o: { tabs: HostTab[]; tab: string | null; scroll?: number; reveal?: boolean; zoomed?: boolean; /** Every tab the owner zoomed: each says " Z". */ zoomedTabs?: ReadonlySet<string>; /** T-102: each tab's state (tabStates): a tab with sessions shows its dot before its name, as the sidebar does. */ states?: ReadonlyMap<string, PaneState | null> }): TabRowHits {
  g.fill(r, ' ', { bg: th.panelBg });
  const tabs = [...o.tabs].sort((a, b) => a.number - b.number);
  const marks = tabs.map((t) => { const st = o.states?.get(t.tab_id); return st ? dot(st, th) : null; });
  // The dot sits in the tab's left padding (two columns at least), so a tab is as wide with it as without it.
  const names = tabs.map((t) => tabText(t) + ((o.zoomed && t.tab_id === o.tab) || o.zoomedTabs?.has(t.tab_id) ? ' Z' : ''));
  const strip = tabStrip(names.map((n) => tabWidth(textWidth(n))), r.x, r.w, o.scroll ?? 0, o.reveal ? tabs.findIndex((t) => t.tab_id === o.tab) : null);
  const hits: TabRowHits = { tabs: [], plus: null, left: null, right: null, scroll: strip.scroll, max: strip.max };
  for (const s of strip.tabs) {
    const t = tabs[s.index], name = names[s.index], on = t.tab_id === o.tab, named = !!t.label;
    const pad = s.full - textWidth(name), lead = Math.floor(pad / 2);
    g.text(s.x, r.y, ' '.repeat(lead) + name + ' '.repeat(Math.max(0, pad - lead)), on ? { fg: th.onBlue, bg: th.blue, at: named ? BOLD : 0 } : { fg: named ? th.overlay1 : th.overlay0, bg: th.surface0 }, s.w);
    const m = marks[s.index];
    if (m && lead >= 2 && lead - 2 < s.w) g.set(s.x + lead - 2, r.y, m.ch, m.fg, on ? th.blue : th.surface0);
    hits.tabs.push({ x0: s.x, x1: s.x + s.w - 1, tabId: t.tab_id });
  }
  const arrow = (x0: number, text: string, live: boolean): Span => { g.text(x0, r.y, text, { fg: live ? th.overlay1 : th.overlay0, bg: th.surface0 }, r.x + r.w - x0); return { x0, x1: Math.min(r.x + r.w, x0 + text.length) - 1 }; };
  if (strip.left !== null) hits.left = arrow(strip.left, ' < ', strip.scroll > 0);
  if (strip.right !== null) hits.right = arrow(strip.right, ' > ', strip.scroll < strip.max);
  if (strip.plus.w > 0) { g.text(strip.plus.x, r.y, ' + ', { fg: th.overlay1, bg: th.panelBg }, strip.plus.w); hits.plus = { x0: strip.plus.x, x1: strip.plus.x + strip.plus.w - 1 }; }
  for (const mx of [strip.moreLeft, strip.moreRight]) if (mx !== null && mx >= r.x && mx < r.x + r.w) g.set(mx, r.y, '…', th.overlay0, g.bg[r.y * g.cols + mx]);
  return hits;
}

/**
 * A pane's box, when two or more show: a thin border, blue with the focus. A pane that was given a name has it in
 * the top border; `note` (scrolled back, ended) goes into the bottom border. The program's screen is drawn inside,
 * by the caller.
 */
export function drawPaneBox(g: Grid, b: Rect, th: Theme, o: { focused: boolean; name?: string; note?: string }): void {
  if (b.w < 4 || b.h < 2) return;
  frame(g, b, o.focused ? th.blue : th.surface1, false);
  const name = o.name ? clip(o.name, b.w - 6) : '';
  if (name && b.w >= 10) g.text(b.x + 2, b.y, ` ${name} `, o.focused ? { fg: th.blueHi, at: BOLD } : { fg: th.overlay1 });
  const note = o.note ? clip(o.note, b.w - 6) : '';
  if (note && b.w >= 10) g.text(b.x + 2, b.y + b.h - 1, ` ${note} `, { fg: th.overlay1 });
}

/**
 * A pane's scroll bar: the thumb, on the `h` rows from (x, y). On a box it lies on the right border; where it is
 * and how long says which part of the pane's text shows. Nothing is drawn without scroll-back.
 */
export function drawScrollBar(g: Grid, x: number, y: number, h: number, th: Theme, o: { max: number; scroll: number; focused: boolean }): void {
  const t = scrollThumb(h, o.max, o.scroll);
  if (!t) return;
  for (let i = 0; i < t.size; i++) g.set(x, y + t.top + i, '┃', o.focused ? th.blueHi : th.overlay1);
}

/** A rectangle with a thin border, cleared unless told not to. */
function frame(g: Grid, r: Rect, colour: number, clear = true): void {
  if (clear) g.fill(r, ' ');
  const x1 = r.x + r.w - 1, y1 = r.y + r.h - 1;
  for (let x = r.x + 1; x < x1; x++) { g.set(x, r.y, '─', colour); g.set(x, y1, '─', colour); }
  for (let y = r.y + 1; y < y1; y++) { g.set(r.x, y, '│', colour); g.set(x1, y, '│', colour); }
  g.set(r.x, r.y, '┌', colour); g.set(x1, r.y, '┐', colour); g.set(r.x, y1, '└', colour); g.set(x1, y1, '┘', colour);
}

/** A piece of the mode bar: the mode's name, a key, or the words between them. */
export interface BarPart { text: string; kind: 'mode' | 'key' | 'text' }

/**
 * The mode bar: the last row of the pane area, over the pane, while a mode has the keyboard (PREFIX, NAVIGATE,
 * RESIZE, COPY), as the terminal app people come from draws it: the mode's name on the accent (the resize mode's on
 * mauve), the keys in the accent and bold, the words dim, on the bar colour. `right`: a word at its right end.
 */
export function drawModeBar(g: Grid, r: Rect, th: Theme, parts: BarPart[], o: { resize?: boolean; right?: string } = {}): void {
  if (r.w <= 0 || r.h <= 0) return;
  const y = r.y + r.h - 1, end = r.x + r.w;
  const base: Style = { fg: th.overlay0, bg: th.panelBg };
  g.fill({ x: r.x, y, w: r.w, h: 1 }, ' ', base);
  const mode: Style = { fg: th.panelBg === DEFAULT ? th.surfaceDim : th.panelBg, bg: o.resize ? th.mauve : th.blue, at: BOLD };
  const key: Style = { fg: th.blue, bg: th.panelBg, at: BOLD };
  let x = r.x;
  for (const p of parts) { if (x >= end) break; x += g.text(x, y, p.text, p.kind === 'mode' ? mode : p.kind === 'key' ? key : base, end - x); }
  if (o.right) { const t = clip(o.right, r.w); g.text(end - textWidth(t), y, t, key, textWidth(t)); }
}

/**
 * Copy mode's search line in the mode bar: ` COPY `, `/` (or `?` searching backward), the field, and what Enter and
 * Esc do when there is room. Returns where the cursor goes.
 */
export function drawSearchBar(g: Grid, r: Rect, th: Theme, o: { back: boolean; text: string; cursor: number }): { x: number; y: number } | null {
  if (r.w <= 0 || r.h <= 0) return null;
  const y = r.y + r.h - 1;
  drawModeBar(g, { x: r.x, y, w: r.w, h: 1 }, th, [{ text: ' COPY ', kind: 'mode' }]);
  if (r.w < 8) return null;
  g.text(r.x + 7, y, o.back ? '?' : '/', { fg: th.blue, bg: th.panelBg, at: BOLD });
  const footer = '  enter search  esc cancel', fw = r.w >= 50 ? footer.length : 0;
  const width = r.w - 8 - fw;
  const view = viewport({ text: o.text, cursor: o.cursor }, width);
  g.text(r.x + 8, y, view.text, { fg: th.ink, bg: th.panelBg }, width);
  if (fw) g.text(r.x + r.w - fw, y, footer, { fg: th.overlay0, bg: th.panelBg });
  return width > 0 ? { x: r.x + 8 + view.cursor, y } : null;
}

/** A short note in a small box in the bottom right corner of `area`; it goes away by itself. */
export function drawNote(g: Grid, area: Rect, th: Theme, text: string): Rect | null {
  const t = clip(text, area.w - 4);
  const w = textWidth(t) + 4;
  if (!t || area.w < 8 || area.h < 3) return null;
  const r = { x: area.x + area.w - w, y: area.y + area.h - 3, w, h: 3 };
  frame(g, r, th.blue);
  g.text(r.x + 2, r.y + 1, t, {});
  return r; // stage 6: where it is, so a click takes it away
}

/**
 * Where a dialog is, for the mouse: its box (a click outside closes it), its buttons (each the key it stands for)
 * and its rows, by index.
 */
export interface DialogHits { box: Rect | null; buttons: { x0: number; x1: number; y: number; key: string }[]; rows: { y: number; index: number }[] }
export const noDialog = (): DialogHits => ({ box: null, buttons: [], rows: [] });

/** What a click at a point on a dialog is: a button's key, a row, inside it (nothing), or outside it. */
export function dialogAt(h: DialogHits, x: number, y: number): { kind: 'button'; key: string } | { kind: 'row'; index: number } | { kind: 'inside' } | { kind: 'outside' } {
  const b = h.buttons.find((k) => k.y === y && x >= k.x0 && x <= k.x1);
  if (b) return { kind: 'button', key: b.key };
  const r = h.rows.find((k) => k.y === y);
  const inBox = !!h.box && x >= h.box.x && x < h.box.x + h.box.w && y >= h.box.y && y < h.box.y + h.box.h;
  if (r && inBox) return { kind: 'row', index: r.index };
  return inBox ? { kind: 'inside' } : { kind: 'outside' };
}

/** A line of keys under a box's field: [key, what it does] pairs, in the middle; each pair is a button. */
function keyLine(g: Grid, x: number, y: number, w: number, th: Theme, keys: [string, string][], hits?: DialogHits): void {
  const width = keys.reduce((n, [k, what]) => n + textWidth(k) + 1 + textWidth(what), 0) + 4 * (keys.length - 1);
  let cx = x + Math.max(0, Math.floor((w - width) / 2));
  for (const [k, what] of keys) {
    const x0 = cx;
    cx += g.text(cx, y, k, { fg: th.blueHi }, x + w - cx);
    cx += g.text(cx, y, ' ' + what, { fg: th.overlay1 }, x + w - cx);
    hits?.buttons.push({ x0: x0 - 1, x1: cx, y, key: k });
    cx += 4;
  }
}

/** The box in the middle of `area`, 56 columns wide where there is room, `h` rows high, with its title inside at the top left. */
function panel(g: Grid, area: Rect, th: Theme, title: string, h: number, width = 56): Rect | null {
  const w = Math.min(width, area.w - 2), rows = Math.min(h, area.h);
  if (w < 16 || rows < 5) return null;
  const r = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.floor((area.h - rows) / 2), w, h: rows };
  frame(g, r, th.blue);
  g.text(r.x + 1, r.y + 1, clip(title, w - 2), { fg: th.blueHi, at: BOLD });
  return r;
}

/**
 * The one-field box: a new tab's name, or another name for a tab, a pane or a workspace. The title, the field, and
 * under it the keys (or why the name was not taken). Returns where the cursor goes.
 */
export function drawPrompt(g: Grid, area: Rect, th: Theme, o: { title: string; value: string; error?: string; busy?: boolean; /** Where the cursor is in `value` (its end when left out). */ cursor?: number; /** The text is selected: typing replaces it. */ selected?: boolean }, hits?: DialogHits): { x: number; y: number } | null {
  const r = panel(g, area, th, o.title, 7);
  if (!r) return null;
  if (hits) hits.box = r;
  const inner = r.w - 2;
  const view = viewport({ text: o.value, cursor: o.cursor ?? o.value.length }, inner - 3);
  g.text(r.x + 2, r.y + 3, view.text, o.selected && view.text ? { fg: th.onBlue, bg: th.blue, at: BOLD } : { at: BOLD });
  if (o.error) { const t = clip(o.error, inner - 2); g.text(r.x + 1 + Math.max(0, Math.floor((inner - textWidth(t)) / 2)), r.y + 4, t, { fg: th.yellow, at: BOLD }); }
  else if (o.busy) g.text(r.x + 1 + Math.floor((inner - 8) / 2), r.y + 4, 'opening…', { fg: th.overlay1 });
  else keyLine(g, r.x + 1, r.y + 4, inner, th, [['↵', 'save'], ['^c', 'clear'], ['esc', 'cancel']], hits);
  return o.busy ? null : { x: r.x + 2 + view.cursor, y: r.y + 3 };
}

/** A question in the same small box: what will close, and the two answers. */
export function drawConfirm(g: Grid, area: Rect, th: Theme, o: { title: string; text: string; red?: boolean }, hits?: DialogHits): void {
  if (o.red) return drawWorkspaceConfirm(g, area, th, o, hits);
  const r = panel(g, area, th, o.title, 7);
  if (!r) return;
  if (hits) hits.box = r;
  g.text(r.x + 2, r.y + 3, clip(o.text, r.w - 4), {});
  keyLine(g, r.x + 1, r.y + 4, r.w - 2, th, [['↵', 'close'], ['esc', 'keep']], hits);
}

/**
 * Stage 6: the question when a workspace would go, as the other app draws it: a red box 64 wide and 6 high, the
 * title in bold red, the workspace and its panes under it, and two buttons, ` ↵ confirm ` and ` esc cancel `.
 */
function drawWorkspaceConfirm(g: Grid, area: Rect, th: Theme, o: { title: string; text: string }, hits?: DialogHits): void {
  const w = Math.min(64, area.w - 2), h = Math.min(6, area.h);
  if (w < 20 || h < 5) return;
  const r = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.floor((area.h - h) / 2), w, h };
  g.fill(r, ' ', {});
  frame(g, r, th.red);
  if (hits) hits.box = r;
  g.text(r.x + 2, r.y + 1, clip(o.title, w - 4), { fg: th.red, at: BOLD });
  g.text(r.x + 2, r.y + 2, clip(o.text, w - 4), {});
  const buttons: [string, string][] = [['↵', 'confirm'], ['esc', 'cancel']];
  let x = r.x + 2;
  for (const [k, what] of buttons) {
    const label = ` ${k} ${what} `, x0 = x;
    x += g.text(x, r.y + 4, label, k === '↵' ? { fg: th.onBlue, bg: th.red, at: BOLD } : { fg: th.overlay1, bg: th.surface1 }, r.x + w - 2 - x);
    hits?.buttons.push({ x0, x1: x - 1, y: r.y + 4, key: k });
    x += 2;
  }
}

/**
 * The right-click menu at `r` (from placeMenu): a blue border, the heading when there is one, the items with their
 * key at the right, the selected one on blue, one that ends something in red.
 */
export function drawMenu(g: Grid, r: Rect, th: Theme, m: Menu, sel: number): void {
  if (r.w < 8 || r.h < 3) return;
  frame(g, r, th.blue);
  const inner = r.w - 2, bottom = r.y + r.h - 1;
  const rule = (y: number) => { if (y < bottom) for (let x = r.x + 1; x < r.x + 1 + inner; x++) g.set(x, y, '─', th.surface1); };
  if (m.title) { g.text(r.x + 2, r.y + 1, clip(m.title, inner - 2), { fg: th.blueHi, at: BOLD }, inner - 2); rule(r.y + 2); }
  m.rows.forEach((row, i) => {
    const y = menuRowY(m, r, i);
    if (y >= bottom) return;
    if (!row) return rule(y);
    const on = i === sel;
    const bg = on ? (row.danger ? th.red : th.blue) : undefined;
    if (on) g.fill({ x: r.x + 1, y, w: inner, h: 1 }, ' ', { bg });
    const keyW = row.key ? textWidth(row.key) : 0;
    g.text(r.x + 2, y, clip(row.label, inner - 2 - (keyW ? keyW + 2 : 0)), on ? { fg: th.onBlue, bg, at: BOLD } : row.danger ? { fg: th.red } : {}, inner - 2);
    if (row.key) g.text(r.x + r.w - 2 - keyW, y, row.key, on ? { fg: th.onBlue, bg } : { fg: th.overlay1 });
  });
}

/**
 * What a pointer at (x, y) is over that reacts to a click, as the rectangle to light up, or null: a tab, `+`, the
 * overflow arrows, `new`, `menu`, the order label, the fold arrow, a workspace row or an agent entry (both its lines).
 */
export function hoverRect(x: number, y: number, o: { tabY: number | null; tabs: TabRowHits | null; side: SideHits; sideX: number; sideW: number }): Rect | null {
  const inSpan = (s: Span | null | undefined, sy: number | null) => !!s && sy !== null && y === sy && x >= s.x0 && x <= s.x1;
  const span = (s: Span, sy: number): Rect => ({ x: s.x0, y: sy, w: s.x1 - s.x0 + 1, h: 1 });
  if (o.tabs && o.tabY !== null && y === o.tabY) {
    for (const s of [...o.tabs.tabs, o.tabs.plus, o.tabs.left, o.tabs.right]) if (s && inSpan(s, o.tabY)) return span(s, o.tabY);
    return null;
  }
  const h = o.side;
  for (const s of [h.newAt, h.menuAt, h.orderAt, h.foldAt]) if (s && inSpan(s, s.y)) return span(s, s.y);
  if (x < o.sideX || x >= o.sideX + o.sideW - 1) return null; // the last column is the rule (the drag edge)
  const row = (y0: number, n: number): Rect => ({ x: o.sideX, y: y0, w: o.sideW - 1, h: n });
  if (h.spaces.has(y)) return row(y, 1);
  const id = h.agents.get(y);
  if (id !== undefined) {
    let top = y, bottom = y;
    while (h.agents.get(top - 1) === id) top--;
    while (h.agents.get(bottom + 1) === id) bottom++;
    return row(top, bottom - top + 1);
  }
  return null;
}

/** Light up `r` under the pointer: cells on the plain background get the hover colour; coloured ones (the current tab) keep theirs. */
export function paintHover(g: Grid, r: Rect, th: Theme): void {
  const plain = new Set([DEFAULT, th.panelBg, th.sidebarBg, th.surface0, th.activeRowBg, th.bg]);
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
    const bg = g.bgAt(x, y);
    if (bg === null || !plain.has(bg)) continue;
    g.setBg(x, y, th.hoverBg);
  }
}

/** Lines in the middle of an area (the terminal is too small, a pane is connecting). */
export function drawCentered(g: Grid, area: Rect, lines: string[], st: Style = { at: DIM }): void {
  const y0 = area.y + Math.max(0, Math.floor((area.h - lines.length) / 2));
  lines.forEach((l, i) => {
    if (i >= area.h) return;
    const t = clip(l, area.w);
    g.text(area.x + Math.max(0, Math.floor((area.w - textWidth(t)) / 2)), y0 + i, t, st, area.w);
  });
}
