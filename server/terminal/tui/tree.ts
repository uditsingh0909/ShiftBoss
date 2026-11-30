// A tab's panes arranged by hand: a tree of splits. A split puts two parts side by side ('row') or one above the
// other ('col') and gives the first one a share of the room. Here: placing the tree in a rectangle, splitting a
// pane, taking one out, giving a new one a place, moving the border between two parts (keys or a drag), and which
// pane lies in a direction. A tab without a tree keeps the automatic arrangement (layout.ts). Pure, unit tested
// (test/tui.test.ts).
import type { Rect } from './grid';

export type SplitDir = 'row' | 'col';
export type Tree = { pane: string } | { dir: SplitDir; /** The first part's share, 0 to 1. */ ratio: number; a: Tree; b: Tree };
export type Side = 'left' | 'right' | 'up' | 'down';

/** The smallest box a pane is drawn in: the host's smallest pane (20 x 5) and its border. */
export const MIN_BOX_W = 22;
export const MIN_BOX_H = 7;
const MAX_DEPTH = 16;
const MAX_LEAVES = 64;

const isLeaf = (t: Tree): t is { pane: string } => 'pane' in t;
const share = (r: number) => Math.max(0.02, Math.min(0.98, Math.round(r * 10000) / 10000));

/** The panes in the tree, first part first. */
export function leaves(t: Tree | null): string[] {
  if (!t) return [];
  return isLeaf(t) ? [t.pane] : [...leaves(t.a), ...leaves(t.b)];
}

/** A tree read from a file: null unless every part of it is well formed and no pane is in it twice. */
export function parseTree(j: unknown): Tree | null {
  const seen = new Set<string>();
  const walk = (n: any, depth: number): Tree | null => {
    if (!n || typeof n !== 'object' || depth > MAX_DEPTH) return null;
    if (typeof n.pane === 'string') {
      if (!n.pane || n.pane.length > 64 || seen.has(n.pane) || seen.size >= MAX_LEAVES) return null;
      seen.add(n.pane);
      return { pane: n.pane };
    }
    if ((n.dir !== 'row' && n.dir !== 'col') || typeof n.ratio !== 'number' || !Number.isFinite(n.ratio)) return null;
    const a = walk(n.a, depth + 1), b = a && walk(n.b, depth + 1);
    return a && b ? { dir: n.dir, ratio: share(n.ratio), a, b } : null;
  };
  return walk(j, 0);
}

/** The automatic arrangement as a tree: the panes side by side, each as wide as the others. */
export function rowOf(panes: string[]): Tree | null {
  if (!panes.length) return null;
  const build = (i: number): Tree => (i === panes.length - 1 ? { pane: panes[i] } : { dir: 'row', ratio: share(1 / (panes.length - i)), a: { pane: panes[i] }, b: build(i + 1) });
  return build(0);
}

/** The tree without a pane: the part beside it takes its room. Null when it was the only one. */
export function removePane(t: Tree | null, pane: string): Tree | null {
  if (!t) return null;
  if (isLeaf(t)) return t.pane === pane ? null : t;
  const a = removePane(t.a, pane), b = removePane(t.b, pane);
  if (!a) return b;
  if (!b) return a;
  return a === t.a && b === t.b ? t : { ...t, a, b };
}

/** Split `target` in two: it keeps the first half, `pane` gets the second (to its right, or under it). */
export function splitPane(t: Tree, target: string, pane: string, dir: SplitDir): Tree {
  if (isLeaf(t)) return t.pane === target ? { dir, ratio: 0.5, a: t, b: { pane } } : t;
  const a = splitPane(t.a, target, pane, dir);
  if (a !== t.a) return { ...t, a };
  const b = splitPane(t.b, target, pane, dir);
  return b !== t.b ? { ...t, b } : t;
}

/** The smallest rectangle the tree can be drawn in. */
export function minSize(t: Tree): { w: number; h: number } {
  if (isLeaf(t)) return { w: MIN_BOX_W, h: MIN_BOX_H };
  const a = minSize(t.a), b = minSize(t.b);
  return t.dir === 'row' ? { w: a.w + b.w, h: Math.max(a.h, b.h) } : { w: Math.max(a.w, b.w), h: a.h + b.h };
}

/** A split's two rectangles inside `r`: the first part gets its share, and neither goes under its smallest size. */
function cut(t: Extract<Tree, { dir: SplitDir }>, r: Rect): [Rect, Rect] {
  const ma = minSize(t.a), mb = minSize(t.b);
  if (t.dir === 'row') {
    const w = Math.max(ma.w, Math.min(r.w - mb.w, Math.round(r.w * t.ratio)));
    return [{ x: r.x, y: r.y, w, h: r.h }, { x: r.x + w, y: r.y, w: r.w - w, h: r.h }];
  }
  const h = Math.max(ma.h, Math.min(r.h - mb.h, Math.round(r.h * t.ratio)));
  return [{ x: r.x, y: r.y, w: r.w, h }, { x: r.x, y: r.y + h, w: r.w, h: r.h - h }];
}

/** Every pane's box inside `r`, or null when `r` is too small for the tree. The boxes fill `r` exactly. */
export function place(t: Tree, r: Rect): Map<string, Rect> | null {
  const m = minSize(t);
  if (r.w < m.w || r.h < m.h) return null;
  const out = new Map<string, Rect>();
  const walk = (n: Tree, rect: Rect): void => {
    if (isLeaf(n)) { out.set(n.pane, rect); return; }
    const [ra, rb] = cut(n, rect);
    walk(n.a, ra); walk(n.b, rb);
  };
  walk(t, r);
  return out;
}

/** A border between two parts: which split it belongs to (`path`: 'a' and 'b' steps from the top), and where it is. */
export interface Divider {
  path: string; dir: SplitDir;
  /** The split's whole rectangle. */
  rect: Rect;
  /** Where the second part starts: a column for 'row', a row for 'col'. The border is that cell and the one before it. */
  at: number;
}

/** Every border between two parts, outermost first. Empty when `r` is too small for the tree. */
export function dividers(t: Tree, r: Rect): Divider[] {
  if (!place(t, r)) return [];
  const out: Divider[] = [];
  const walk = (n: Tree, rect: Rect, path: string): void => {
    if (isLeaf(n)) return;
    const [ra, rb] = cut(n, rect);
    out.push({ path, dir: n.dir, rect, at: n.dir === 'row' ? rb.x : rb.y });
    walk(n.a, ra, path + 'a'); walk(n.b, rb, path + 'b');
  };
  walk(t, r, '');
  return out;
}

/** The border under a point: the two cells where two boxes meet, along the whole split. */
export function dividerAt(t: Tree, r: Rect, x: number, y: number): Divider | null {
  for (const d of dividers(t, r)) {
    const inside = x >= d.rect.x && x < d.rect.x + d.rect.w && y >= d.rect.y && y < d.rect.y + d.rect.h;
    if (inside && (d.dir === 'row' ? x === d.at || x === d.at - 1 : y === d.at || y === d.at - 1)) return d;
  }
  return null;
}

/** The tree with the split at `path` changed by `f`. */
function update(t: Tree, path: string, f: (n: Extract<Tree, { dir: SplitDir }>) => Tree): Tree {
  if (isLeaf(t)) return t;
  if (!path) return f(t);
  return path[0] === 'a' ? { ...t, a: update(t.a, path.slice(1), f) } : { ...t, b: update(t.b, path.slice(1), f) };
}

/**
 * Move a border so that the second part starts at `at` (a column for 'row', a row for 'col'), as near as the
 * smallest sizes on both sides allow. `d` is the border as `dividers` gave it for the same tree and rectangle.
 */
export function moveDivider(t: Tree, d: Divider, at: number): Tree {
  return update(t, d.path, (n) => {
    const ma = minSize(n.a), mb = minSize(n.b);
    const total = n.dir === 'row' ? d.rect.w : d.rect.h, from = n.dir === 'row' ? d.rect.x : d.rect.y;
    const lo = n.dir === 'row' ? ma.w : ma.h, hi = total - (n.dir === 'row' ? mb.w : mb.h);
    if (hi < lo || total <= 0) return n;
    const size = Math.max(lo, Math.min(hi, at - from));
    return { ...n, ratio: share(size / total) };
  });
}

/** Does the part at `path` hold the pane? */
function holds(t: Tree, pane: string): boolean { return leaves(t).includes(pane); }

/**
 * The border a resize key moves for `pane`: the nearest one on its right (left and right keys) or under it (up
 * and down keys); for a pane at the right or bottom edge, the nearest one on its other side.
 */
export function dividerFor(t: Tree, r: Rect, pane: string, side: Side): Divider | null {
  const want: SplitDir = side === 'left' || side === 'right' ? 'row' : 'col';
  const all = dividers(t, r).filter((d) => d.dir === want);
  const node = (path: string): Tree => { let n = t; for (const s of path) n = isLeaf(n) ? n : s === 'a' ? n.a : n.b; return n; };
  const around = all.filter((d) => holds(node(d.path), pane)).sort((x, y) => y.path.length - x.path.length); // innermost first
  return around.find((d) => holds(node(d.path + 'a'), pane)) ?? around[0] ?? null;
}

/** Move the pane's border by `cells` to the left, right, up or down. The same tree when there is no border to move. */
export function resizePane(t: Tree, r: Rect, pane: string, side: Side, cells: number): Tree {
  const d = dividerFor(t, r, pane, side);
  if (!d) return t;
  return moveDivider(t, d, d.at + (side === 'left' || side === 'up' ? -cells : cells));
}

/** A character cell is about twice as tall as it is wide: a box wider than this many times its height is split side by side. */
const WIDE_BOX = 2.5;

/** Give a pane with no place one: the largest box is split, side by side when it is wide, stacked when it is not. */
export function addPane(t: Tree | null, r: Rect, pane: string): Tree {
  if (!t) return { pane };
  if (holds(t, pane)) return t;
  const boxes = place(t, r) ?? place(t, { x: 0, y: 0, w: Math.max(r.w, minSize(t).w), h: Math.max(r.h, minSize(t).h) })!;
  let best = leaves(t)[0], area = -1;
  for (const [id, b] of boxes) if (b.w * b.h > area) { area = b.w * b.h; best = id; }
  const b = boxes.get(best)!;
  return splitPane(t, best, pane, b.w >= b.h * WIDE_BOX ? 'row' : 'col');
}

/** Where a pane that is on its way should go: beside or under `target`. */
export interface PlaceHint { target: string; dir: SplitDir }

/**
 * The tree brought in line with the panes the tab really has: a place whose pane is gone closes, and a pane with
 * no place gets one (where `hint` says, else by splitting the largest box). Null when no pane is left.
 */
export function reconcile(t: Tree | null, panes: string[], r: Rect, hint?: (pane: string) => PlaceHint | undefined): Tree | null {
  const here = new Set(panes);
  let out = t;
  for (const p of leaves(t)) if (!here.has(p)) out = removePane(out, p);
  const placed = new Set(leaves(out));
  for (const p of panes) {
    if (placed.has(p)) continue;
    const h = hint?.(p);
    out = out && h && placed.has(h.target) ? splitPane(out, h.target, p, h.dir) : addPane(out, r, p);
    placed.add(p);
  }
  return out;
}

/**
 * The pane next to `from` in a direction: the nearest box on that side that shares part of its edge, the one
 * sharing most of it first. Null with none on that side: the focus stays (it never goes round the edge).
 */
export function neighbour(boxes: { id: string; box: Rect }[], from: string, side: Side): string | null {
  const f = boxes.find((b) => b.id === from)?.box;
  if (!f) return null;
  const horizontal = side === 'left' || side === 'right';
  const lo = (b: Rect) => (horizontal ? b.x : b.y), hi = (b: Rect) => (horizontal ? b.x + b.w : b.y + b.h);
  const overlap = (b: Rect) => (horizontal ? Math.min(b.y + b.h, f.y + f.h) - Math.max(b.y, f.y) : Math.min(b.x + b.w, f.x + f.w) - Math.max(b.x, f.x));
  const others = boxes.filter((b) => b.id !== from && overlap(b.box) > 0);
  const before = side === 'left' || side === 'up';
  const beside = others.filter((b) => (before ? hi(b.box) <= lo(f) : lo(b.box) >= hi(f)));
  const gap = (b: Rect) => (before ? lo(f) - hi(b) : lo(b) - hi(f));
  const across = (b: Rect) => (horizontal ? b.y : b.x);
  const pick = (list: typeof others, dist: (b: Rect) => number) => [...list].sort((p, q) => dist(p.box) - dist(q.box) || overlap(q.box) - overlap(p.box) || across(p.box) - across(q.box))[0]?.id ?? null;
  // With none on that side nothing happens, as in the terminal app people come from (it does not go round the edge).
  return beside.length ? pick(beside, gap) : null;
}
