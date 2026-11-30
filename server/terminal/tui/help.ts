// The keys screen (prefix ?): the live bindings in groups, a filter, scrolling. Drawn and worded as the terminal app
// people come from draws its keybind help (76 x 22, `keybinds`, an ` esc close ` button, ` / press / to filter by
// command or shortcut`, the groups, a scroll bar, the keys at the bottom). Pure, unit tested (test/tui-view.test.ts).
import { type Field, viewport } from './field';
import { BOLD, type Grid, type Rect, textWidth } from './grid';
import type { helpGroups } from './keymap';
import type { Theme } from './theme';

/** A line of the keys screen: a group's name, a key and what it does, a blank line, or the line that says nothing matched. */
export type HelpLine = { kind: 'group'; text: string } | { kind: 'key'; key: string; what: string } | { kind: 'blank' } | { kind: 'none' };

/** The groups as lines: the keys padded to the widest, a blank line after each group. */
export function helpLines(groups: ReturnType<typeof helpGroups>): HelpLine[] {
  if (!groups.length) return [{ kind: 'none' }];
  const out: HelpLine[] = [];
  for (const g of groups) {
    out.push({ kind: 'group', text: g.group });
    for (const r of g.rows) out.push({ kind: 'key', key: r.key, what: r.what });
    out.push({ kind: 'blank' });
  }
  return out;
}

export interface HelpView { filter: Field; search: boolean; scroll: number }

export interface HelpHits { box: Rect | null; close: Rect | null; bar: Rect | null; body: Rect | null; maxScroll: number }

/** The keys screen. Returns where the cursor goes (while filtering), where things are, and how far it can scroll. */
export function drawHelp(g: Grid, area: Rect, th: Theme, lines: HelpLine[], v: HelpView): { cursor: { x: number; y: number } | null; hits: HelpHits } {
  const hits: HelpHits = { box: null, close: null, bar: null, body: null, maxScroll: 0 };
  const w = Math.min(76, area.w - 4), h = Math.min(22, area.h - 2);
  if (w < 22 || h < 8) return { cursor: null, hits };
  const q: Rect = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.floor((area.h - h) / 2), w, h };
  hits.box = q;
  const bg = th.panelBg;
  g.fill(q, ' ', { bg });
  for (let x = q.x; x < q.x + w; x++) { g.set(x, q.y, '─', th.blue, bg); g.set(x, q.y + h - 1, '─', th.blue, bg); }
  for (let y = q.y; y < q.y + h; y++) { g.set(q.x, y, '│', th.blue, bg); g.set(q.x + w - 1, y, '│', th.blue, bg); }
  g.set(q.x, q.y, '┌', th.blue, bg); g.set(q.x + w - 1, q.y, '┐', th.blue, bg); g.set(q.x, q.y + h - 1, '└', th.blue, bg); g.set(q.x + w - 1, q.y + h - 1, '┘', th.blue, bg);
  const i: Rect = { x: q.x + 1, y: q.y + 1, w: w - 2, h: h - 2 };
  g.text(i.x, i.y, 'keybinds', { fg: th.ink, bg, at: BOLD });
  const close: Rect = { x: i.x + i.w - 13, y: i.y, w: 13, h: 1 };
  hits.close = close;
  g.fill(close, ' ', { bg: th.blue });
  const label = v.search ? ' esc back ' : ' esc close ';
  g.text(close.x + Math.floor((13 - label.length) / 2), close.y, label, { fg: th.onBlue, bg: th.blue, at: BOLD });
  g.text(i.x, i.y + 1, v.search ? ' / ' : ' / press / to filter by command or shortcut', { fg: v.search ? th.ink : th.overlay0, bg }, i.w);
  let cursor: { x: number; y: number } | null = null;
  if (v.search) {
    const vp = viewport(v.filter, i.w - 3);
    g.text(i.x + 3, i.y + 1, vp.text, { fg: th.ink, bg }, i.w - 3);
    cursor = { x: i.x + 3 + vp.cursor, y: i.y + 1 };
  }
  const body: Rect = { x: i.x, y: i.y + 3, w: i.w, h: Math.max(1, i.h - 5) };
  hits.body = body;
  const bar = lines.length > body.h;
  const tw = body.w - (bar ? 1 : 0);
  const keyW = Math.max(8, ...lines.map((l) => (l.kind === 'key' ? textWidth(l.key) : 0)));
  const max = Math.max(0, lines.length - body.h), scroll = Math.max(0, Math.min(max, v.scroll));
  hits.maxScroll = max;
  for (let k = 0; k < body.h && scroll + k < lines.length; k++) {
    const l = lines[scroll + k], y = body.y + k;
    if (l.kind === 'group') g.text(body.x, y, ` ${l.text}`, { fg: th.blue, bg, at: BOLD }, tw);
    else if (l.kind === 'none') g.text(body.x, y, ' no matching keybinds', { fg: th.overlay1, bg }, tw);
    else if (l.kind === 'key') {
      const x = body.x + g.text(body.x, y, ` ${l.key}${' '.repeat(Math.max(0, keyW - textWidth(l.key)))} `, { fg: th.mauve, bg, at: BOLD }, tw);
      g.text(x, y, l.what, { fg: th.ink, bg }, body.x + tw - x);
    }
  }
  if (bar) {
    hits.bar = { x: body.x + body.w - 1, y: body.y, w: 1, h: body.h };
    const size = Math.max(1, Math.round((body.h * body.h) / lines.length)), top = max ? Math.round(((body.h - size) * scroll) / max) : 0;
    for (let k = 0; k < body.h; k++) g.set(body.x + body.w - 1, body.y + k, '▐', k >= top && k < top + size ? th.overlay1 : th.overlay0, bg);
  }
  g.text(i.x, i.y + i.h - 1, v.search ? ' edit ←→/home/end · kill ^u/^k · yank ^y · scroll ↑↓ · back esc' : ' search / · scroll j/k/↑↓/pgup/pgdn · close esc/enter', { fg: th.overlay0, bg }, i.w);
  return { cursor, hits };
}
