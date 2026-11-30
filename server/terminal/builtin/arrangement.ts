// A tab's arrangement as the host keeps it (host revision 14): the tree of splits the open view draws (tui/tree.ts),
// and the pane it shows alone (zoom). The view tells the host what it draws (`arrange`); a script changes it through
// the host (`zoom`, `resize`, `swap`) and the open view takes the change. Reading it (`pane layout`, `pane neighbour`)
// needs no view: the boxes are worked out in a nominal area, the same way the view cuts its own. Pure.
import { leaves, minSize, neighbour, parseTree, place, reconcile, resizePane, rowOf, type PlaceHint, type Side, type Tree } from '../tui/tree';
import type { Rect } from '../tui/grid';

export interface Arrangement { tree: Tree | null; zoom: string | null; rev: number }

/** The area boxes are worked out in when no view says how big it is: a common full-screen terminal less the sidebar. */
export const NOMINAL: Rect = { x: 0, y: 0, w: 200, h: 56 };
/** How far one resize step moves a border by default: a twentieth of the area, as the view's resize mode does. */
export const RESIZE_STEP = 0.05;
export const SIDES: readonly Side[] = ['left', 'right', 'up', 'down'];

export const isSide = (v: unknown): v is Side => typeof v === 'string' && (SIDES as readonly string[]).includes(v);

/** Where a scripted split asked its pane to go (`place` in the host's list), as the view reads it. */
export function placeHints(panes: { pane_id: string; place?: { beside?: unknown; dir?: unknown } }[]): (id: string) => PlaceHint | undefined {
  const m = new Map<string, PlaceHint>();
  for (const p of panes) if (p.place && typeof p.place.beside === 'string') m.set(p.pane_id, { target: p.place.beside, dir: p.place.dir === 'down' ? 'col' : 'row' });
  return (id) => m.get(id);
}

/**
 * The tab's tree for exactly these panes, as the view would draw it: the one kept, brought in line, else the
 * automatic row; a pane a script split off goes beside or under the pane it named.
 */
export function treeFor(kept: unknown, panes: string[], hint?: (id: string) => PlaceHint | undefined): Tree | null {
  if (!panes.length) return null;
  const t = parseTree(kept);
  const hinted = hint ? panes.filter((id) => { const h = hint(id); return !!h && panes.includes(h.target) && h.target !== id; }) : [];
  const base = t ?? rowOf(panes.filter((id) => !hinted.includes(id)));
  return reconcile(base, panes, areaFor(base), hint);
}

/** The nominal area, grown when the tree needs more room than it has. */
export function areaFor(t: Tree | null): Rect {
  if (!t) return NOMINAL;
  const m = minSize(t);
  return { x: 0, y: 0, w: Math.max(NOMINAL.w, m.w), h: Math.max(NOMINAL.h, m.h) };
}

/** Every pane's box in the nominal area, as fractions of it (0 to 1, four places), so a script can draw the tab. */
export function boxesOf(t: Tree | null): { pane: string; x: number; y: number; w: number; h: number }[] {
  if (!t) return [];
  const r = areaFor(t);
  const m = place(t, r);
  if (!m) return [];
  const f = (n: number, of: number) => Math.round((n / of) * 10000) / 10000;
  return [...m].map(([pane, b]) => ({ pane, x: f(b.x - r.x, r.w), y: f(b.y - r.y, r.h), w: f(b.w, r.w), h: f(b.h, r.h) }));
}

/** The pane next to `pane` on that side, or null (it never goes round the edge). */
export function neighbourOf(t: Tree | null, pane: string, side: Side): string | null {
  if (!t || !leaves(t).includes(pane)) return null;
  const m = place(t, areaFor(t));
  return m ? neighbour([...m].map(([id, box]) => ({ id, box })), pane, side) : null;
}

/** The tree with two panes' places swapped: the shape and the shares stay. */
export function swapPanes(t: Tree, a: string, b: string): Tree {
  const walk = (n: Tree): Tree => ('pane' in n ? (n.pane === a ? { pane: b } : n.pane === b ? { pane: a } : n) : { ...n, a: walk(n.a), b: walk(n.b) });
  return a === b ? t : walk(t);
}

/** Move the pane's border towards `side` by `amount` of the area (0.05 when not said). The same tree with no border there. */
export function resizeBy(t: Tree, pane: string, side: Side, amount = RESIZE_STEP): Tree {
  const r = areaFor(t);
  const cells = Math.max(1, Math.round(Math.max(0.001, Math.min(1, amount)) * (side === 'left' || side === 'right' ? r.w : r.h)));
  return resizePane(t, r, pane, side, cells);
}

/** A zoom asked for: on, off or the other way. One pane alone is never zoomed. */
export function zoomAfter(now: string | null, pane: string, mode: 'on' | 'off' | 'toggle', panesInTab: number): string | null {
  if (panesInTab < 2) return null;
  if (mode === 'on') return pane;
  if (mode === 'off') return null;
  return now === pane ? null : pane; // as the view's own key: another pane zoomed hands the zoom over
}
