// "Go to" (prefix g): every terminal of every workspace on a row of its own, grouped under its workspace, searched
// by name, agent, tab, workspace or folder, and filtered by state. The rows, the labels, the keys and the box are
// those of the terminal app people come from (its navigator, read from its source). Pure, unit tested
// (test/tui-view.test.ts).
import { dot } from './draw';
import { field, type Field, viewport } from './field';
import { BOLD, clip, type Grid, type Rect, type Style, textWidth } from './grid';
import { agentState, type HostList, isPlain, paneName, type PaneState, type Snap, tabText, workspaceText } from './sidebar';
import type { Theme } from './theme';

export type GotoFilter = 'blocked' | 'working' | 'idle' | 'done';
export type GotoTarget = { kind: 'workspace' | 'pane'; id: string };

export interface GotoRow {
  target: GotoTarget;
  /** 0 a workspace, 1 a terminal under it. */
  depth: 0 | 1;
  label: string;
  /** The folder (a terminal), shown under the list when the row is picked. */
  meta: string;
  /** Where it is: workspace / tab / pane. */
  detail: string;
  /** The agent running there ("claude"), null in a plain terminal. */
  agent: string | null;
  /** A terminal's state (null for a plain terminal); undefined for a workspace. */
  state?: PaneState | null;
  /** The pane that has the focus now. */
  current: boolean;
}

/** What is open in the Go to box: the search field (and whether it has the keys), the state filter, the picked row, how far the list is scrolled. */
export interface GotoView { query: Field; search: boolean; filter: GotoFilter | null; sel: GotoTarget | null; scroll: number }

export const gotoView = (): GotoView => ({ query: field('', { max: 128 }), search: false, filter: null, sel: null, scroll: 0 });

const sameTarget = (a: GotoTarget | null, b: GotoTarget) => !!a && a.kind === b.kind && a.id === b.id;

/**
 * The rows, workspace by workspace, each followed by its terminals (tab by tab). A search keeps a terminal whose
 * label, folder, agent, tab or workspace has every word of it; a filter keeps the terminals in that state. A
 * workspace shows when nothing is searched for, when it keeps a terminal, or when its own name matches.
 */
export function gotoRows(list: HostList, snap: Snap | null, o: { query: string; filter: GotoFilter | null; focus: string | null; stuck?: ReadonlySet<string> }): GotoRow[] {
  const q = o.query.trim().toLowerCase(), words = q.split(/\s+/).filter(Boolean);
  const text = (v: string | null | undefined) => !words.length || (!!v && words.every((w) => v.toLowerCase().includes(w)));
  const filtering = !!o.filter || !!q;
  const rows: GotoRow[] = [];
  for (const w of [...list.workspaces].sort((a, b) => a.number - b.number)) {
    const wsLabel = workspaceText(w), wsMatches = text(wsLabel);
    const tabs = list.tabs.filter((t) => t.workspace_id === w.workspace_id).sort((a, b) => a.number - b.number);
    const many = tabs.length > 1;
    const children: GotoRow[] = [];
    let folder = '';
    for (const t of tabs) {
      const panes = list.panes.filter((p) => p.tab_id === t.tab_id);
      const tabMatches = wsMatches || text(t.label);
      panes.forEach((p, i) => {
        const agent = isPlain(p) ? null : (p.agent ?? 'claude');
        const state = agentState(p, snap, o.stuck?.has(p.pane_id));
        const name = p.name || p.label || null;
        const tabName = t.label || null;
        const label = panes.length === 1
          ? name ?? tabName ?? (many ? `${agent ?? 'terminal'} · ${tabText(t)}` : wsLabel)
          : (() => { const pn = name ?? agent ?? 'terminal'; return tabName && tabName !== pn ? `${tabName} · ${pn} · ${i + 1}` : `${pn} · ${i + 1}`; })();
        const meta = p.cwd_now || p.cwd || '';
        if (!folder) folder = meta;
        const keep = (!o.filter || state === o.filter) && (tabMatches || text(label) || text(meta) || text(p.cwd) || text(agent) || text(p.pane_id) || text(paneName(p)));
        if (keep) children.push({ target: { kind: 'pane', id: p.pane_id }, depth: 1, label, meta, detail: `${wsLabel} / ${tabText(t)} / ${p.pane_id}`, agent, state, current: p.pane_id === o.focus });
      });
    }
    if (!filtering || children.length || (!o.filter && q && wsMatches)) {
      rows.push({ target: { kind: 'workspace', id: w.workspace_id }, depth: 0, label: wsLabel, meta: '', detail: folder, agent: null, current: false });
      rows.push(...children);
    }
  }
  return rows;
}

/** The picked row: the one asked for when it is still listed, else the first terminal, else the first row. */
export function gotoSelected(rows: GotoRow[], sel: GotoTarget | null): number | null {
  if (!rows.length) return null;
  if (sel) { const i = rows.findIndex((r) => sameTarget(sel, r.target)); if (i >= 0) return i; }
  const p = rows.findIndex((r) => r.target.kind === 'pane');
  return p >= 0 ? p : 0;
}

/** The row `delta` rows from the picked one, kept inside the list. */
export function gotoMove(rows: GotoRow[], sel: GotoTarget | null, delta: number): GotoTarget | null {
  const i = gotoSelected(rows, sel);
  if (i === null) return null;
  return rows[Math.max(0, Math.min(rows.length - 1, i + delta))].target;
}

/** The first terminal of the next (or previous) workspace that has one, from the picked row (Right, Left). */
export function gotoSection(rows: GotoRow[], sel: GotoTarget | null, forward: boolean): GotoTarget | null {
  const i = gotoSelected(rows, sel);
  if (i === null) return sel;
  let section = i;
  for (let k = i; k >= 0; k--) if (rows[k].target.kind !== 'pane') { section = k; break; }
  const heads: number[] = [];
  for (let k = 0; k + 1 < rows.length; k++) if (rows[k].target.kind === 'workspace' && rows[k + 1].target.kind === 'pane' && (forward ? k > section : k < section)) heads.push(k);
  const k = forward ? heads[0] : heads[heads.length - 1];
  return k === undefined ? sel : rows[k + 1].target;
}

const STATE_TEXT: Record<PaneState, string> = { working: 'working', blocked: 'blocked', done: 'done', idle: 'idle', stuck: 'lost' };

/** Where the Go to box was drawn, for the mouse. */
export interface GotoHits { box: Rect | null; rows: { y: number; x0: number; x1: number; index: number }[]; bar: Rect | null; body: Rect | null }

/**
 * The Go to box: as wide as the area less four (116 at most), as high as it less two (42 at most), titled ` Go to `
 * in its top border; the search line with the count of terminals at its right, a rule, the rows (the picked one on
 * the accent, a workspace bold, tree lines before the terminals, `◆ ` on the one with the focus, its state mark, and
 * at the right its agent and its state when there is room), a scroll bar when they do not fit; under them where the
 * picked row is and its folder, then the keys. Returns where the cursor goes (while searching) and where things are.
 */
export function drawGoto(g: Grid, area: Rect, th: Theme, rows: GotoRow[], v: GotoView): { cursor: { x: number; y: number } | null; hits: GotoHits; scroll: number } {
  const hits: GotoHits = { box: null, rows: [], bar: null, body: null };
  const w = Math.min(116, area.w - 4), h = Math.min(42, area.h - 2);
  if (w < 4 || h < 9) return { cursor: null, hits, scroll: v.scroll };
  const q: Rect = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.floor((area.h - h) / 2), w, h };
  hits.box = q;
  const bg = th.panelBg, base: Style = { bg };
  g.fill(q, ' ', base);
  for (let x = q.x; x < q.x + w; x++) { g.set(x, q.y, '─', th.blue, bg); g.set(x, q.y + h - 1, '─', th.blue, bg); }
  for (let y = q.y; y < q.y + h; y++) { g.set(q.x, y, '│', th.blue, bg); g.set(q.x + w - 1, y, '│', th.blue, bg); }
  g.set(q.x, q.y, '┌', th.blue, bg); g.set(q.x + w - 1, q.y, '┐', th.blue, bg); g.set(q.x, q.y + h - 1, '└', th.blue, bg); g.set(q.x + w - 1, q.y + h - 1, '┘', th.blue, bg);
  g.text(q.x + 2, q.y, ' Go to ', { fg: th.blue, bg }, w - 4);
  const i: Rect = { x: q.x + 1, y: q.y + 1, w: w - 2, h: h - 2 };
  const terminals = rows.filter((r) => r.target.kind === 'pane').length;
  const count = `${terminals} ${terminals === 1 ? 'terminal' : 'terminals'}`;
  const search = v.search ? ' / ' : v.filter ? ` / ${v.filter}` : v.query.text ? ` / ${v.query.text}` : ' / search agents and terminals';
  g.text(i.x, i.y, search, { fg: v.search ? th.ink : th.overlay0, bg }, Math.max(0, i.w - textWidth(count) - 1));
  let cursor: { x: number; y: number } | null = null;
  if (v.search) {
    const fw = Math.max(0, i.w - 4 - textWidth(count));
    const vp = viewport(v.query, fw);
    g.text(i.x + 3, i.y, vp.text, { fg: th.ink, bg }, fw);
    cursor = { x: i.x + 3 + vp.cursor, y: i.y };
  }
  g.text(i.x + i.w - textWidth(count), i.y, count, { fg: th.overlay0, bg });
  for (let x = i.x; x < i.x + i.w; x++) g.set(x, i.y + 1, '─', th.surface1, bg);
  const body: Rect = { x: i.x, y: i.y + 2, w: i.w, h: Math.max(0, i.h - 5) };
  hits.body = body;
  const selected = gotoSelected(rows, v.sel) ?? 0;
  const max = Math.max(0, rows.length - body.h);
  const scroll = Math.min(max, Math.min(selected, Math.max(v.scroll, selected - Math.max(0, body.h - 1))));
  const bar = max > 0 && body.w > 1;
  const rw = body.w - (bar ? 1 : 0);
  if (!rows.length) g.text(body.x, body.y, ' No matching agents or terminals', { fg: th.overlay0, bg }, body.w);
  for (let k = scroll; k < rows.length && k - scroll < body.h; k++) {
    const r = rows[k], y = body.y + k - scroll, on = k === selected, pane = r.target.kind === 'pane';
    hits.rows.push({ y, x0: body.x, x1: body.x + rw - 1, index: k });
    let st: Style = on ? { fg: th.onBlue, bg: th.blue, at: BOLD } : { fg: th.ink, bg };
    if (!pane) st = { ...st, at: (st.at ?? 0) | BOLD };
    g.fill({ x: body.x, y, w: rw, h: 1 }, ' ', st);
    const connector = !pane ? '' : rows[k + 1]?.target.kind === 'pane' ? '├─ ' : '└─ ';
    const pad = (pane ? r.depth - 1 : r.depth) * 2 + 1;
    const cols = pane ? (rw >= 64 ? 24 : rw >= 36 ? 12 : 0) : 0;
    const mark = pane ? dot(r.state ?? null, th) : null;
    const lead = ' '.repeat(pad) + connector + (r.current ? '◆ ' : '');
    let x = body.x;
    x += g.text(x, y, lead, st, rw - cols);
    if (pane) g.text(body.x + pad, y, connector.slice(0, 2), on ? st : { ...st, fg: th.overlay0 }, 2);
    if (mark) { x += g.text(x, y, mark.ch, on ? st : { fg: mark.fg, bg }, Math.max(0, body.x + rw - cols - x)); x += g.text(x, y, ' ', st, Math.max(0, body.x + rw - cols - x)); }
    g.text(x, y, r.label, st, Math.max(0, body.x + rw - cols - x));
    const meta: Style = on ? st : { ...st, fg: th.overlay0, at: 0 };
    if (cols > 0) g.text(body.x + rw - cols + 1, y, clip(r.agent ?? 'terminal', 11), meta, 11);
    if (cols === 24) g.text(body.x + rw - 11, y, clip(r.agent ? (r.state ? STATE_TEXT[r.state] : 'unknown') : 'shell', 11), meta, 11);
  }
  if (bar) {
    hits.bar = { x: body.x + body.w - 1, y: body.y, w: 1, h: body.h };
    const size = Math.max(1, Math.round((body.h * body.h) / rows.length)), top = max ? Math.round(((body.h - size) * scroll) / max) : 0;
    for (let k = 0; k < body.h; k++) g.set(body.x + body.w - 1, body.y + k, '▐', k >= top && k < top + size ? th.overlay1 : th.surface1, bg);
  }
  const picked = rows[selected];
  if (picked) {
    g.text(i.x, i.y + i.h - 3, ` ${picked.detail}`, { fg: th.subtext0, bg }, i.w);
    g.text(i.x, i.y + i.h - 2, ` ${picked.meta}`, { fg: th.overlay0, bg }, i.w);
  }
  g.text(i.x, i.y + i.h - 1, v.search ? ' search type · move ↑↓/ctrl+n/p · open enter · back esc' : ' ↑↓/j/k rows · ←→ workspace · / search · a/b/w/i/d filter · enter open · esc close', { fg: th.overlay0, bg, at: 0 }, i.w);
  return { cursor, hits, scroll };
}
