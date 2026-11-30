// Copy mode: a cursor that moves over a pane's text with the keys (by cell, word, line, paragraph, page and the
// whole history), a selection made from it, and a search through everything the pane kept. The rules are those of
// the terminal app people come from (its copy mode, read from its source): words are runs of one class (blanks, the
// ASCII punctuation, everything else), a line the terminal wrapped is one line for words and for the search, the
// search is literal and ignores case unless what is searched for has a capital, and it goes round at the end.
// Pure over a LineSource, unit tested (test/tui.test.ts).
import { charWidth } from '../builtin/vt';
import type { LineSource, Pos } from './select';

/** The text of a pane as copy mode reads it: `count` lines, counted from the first one kept. */
export interface CopySource extends LineSource { count: number }

/** The punctuation that makes a word of its own (`w`, `b`, `e`); everything else that is not blank is a word character. */
const SEPARATORS = '!"#$%&\'()*+,-./:;<=>?@[\\]^`{|}~';

type Klass = 0 | 1 | 2; // blank, separator, word
const klass = (s: string): Klass => (!s || /^\s/u.test(s) ? 0 : s.length === 1 && SEPARATORS.includes(s) ? 1 : 2);

/** One cell's worth of text for the motions: where it is (null for the end of a line), and its class. */
interface Atom { at: Pos | null; end: number; k: Klass }

/** The atoms of lines `from` to `to` (excluded): one per character, and a blank one where a line really ends. */
function atoms(src: CopySource, from: number, to: number): Atom[] {
  const out: Atom[] = [];
  for (let line = from; line < to; line++) {
    const cells = src.cells(line);
    for (let col = 0; col < cells.length; col++) {
      const c = cells[col];
      if (c === '') continue; // the second half of a wide character
      out.push({ at: { line, col }, end: cells[col + 1] === '' ? col + 1 : col, k: klass(c) });
    }
    if (!(line + 1 < src.count && src.wrapped(line + 1))) out.push({ at: null, end: 0, k: 0 });
  }
  return out;
}

export type WordMotion = 'w' | 'b' | 'e' | 'W' | 'B' | 'E';

const nextPoint = (a: Atom[], i: number): Pos | null => { for (; i < a.length; i++) if (a[i].at) return a[i].at; return null; };
const prevPoint = (a: Atom[], i: number): Pos | null => { for (; i >= 0; i--) if (a[i]?.at) return a[i].at; return null; };

function wordIn(a: Atom[], cur: number, m: WordMotion): Pos | null {
  const k = (i: number) => a[i]?.k;
  const big = m === 'W' || m === 'B' || m === 'E';
  const same = (i: number, cls: Klass) => (big ? k(i) !== undefined && k(i) !== 0 : k(i) === cls);
  if (m === 'w' || m === 'W') {
    let n = cur + 1;
    const cls = a[cur].k;
    if (cls !== 0) while (n < a.length && (big ? k(n) !== 0 : k(n) === cls)) n++;
    while (n < a.length && k(n) === 0) n++;
    return nextPoint(a, n);
  }
  if (m === 'b' || m === 'B') {
    let p = cur - 1;
    while (p >= 0 && k(p) === 0) p--;
    if (p < 0) return null;
    const cls = a[p].k;
    while (p > 0 && same(p - 1, cls)) p--;
    return prevPoint(a, p);
  }
  let n = cur + 1;
  while (n < a.length && k(n) === 0) n++;
  if (n >= a.length) return null;
  const cls = a[n].k;
  while (n + 1 < a.length && same(n + 1, cls)) n++;
  return prevPoint(a, n);
}

/**
 * Where a word motion goes from `p`: `w` the next word's start, `b` the start of this or the previous word, `e` the
 * end of this or the next one; capitals count anything that is not blank as one word. Lines are read in a window
 * around `p` that grows while the answer may lie beyond it. Stays at `p` when there is nowhere to go.
 */
export function wordMotion(src: CopySource, p: Pos, m: WordMotion): Pos {
  if (p.line < 0 || p.line >= src.count) return p;
  const back = m === 'b' || m === 'B';
  for (let win = 64; ; win *= 2) {
    const from = back ? Math.max(0, p.line - win + 1) : p.line, to = back ? p.line + 1 : Math.min(src.count, p.line + win);
    const a = atoms(src, from, to);
    const cur = a.findIndex((x) => x.at && x.at.line === p.line && p.col >= x.at.col && p.col <= x.end);
    if (cur < 0) return p;
    const t = wordIn(a, cur, m);
    const edge = back ? from === 0 : to === src.count;
    // A target at the window's own edge may be cut by it: a wider window decides.
    const cut = t && (back ? t.line === from && from > 0 && src.wrapped(from) : !edge && t.line === to - 1);
    if ((t && !cut) || edge) return t ?? p;
  }
}

/** The next (1) or previous (-1) line that is blank, as `{` and `}` go; at most 1000 lines away. Null when none. */
export function paragraphLine(src: CopySource, line: number, dir: 1 | -1): number | null {
  for (let d = 1; d < Math.min(src.count, 1000); d++) {
    const l = line + dir * d;
    if (l < 0 || l >= src.count) return null;
    if (src.cells(l).every((c) => c === '' || /^\s*$/u.test(c))) return l;
  }
  return null;
}

/** The column of the first character that is not blank (`^`), 0 on a blank line. */
export function firstNonBlank(cells: string[]): number {
  const i = cells.findIndex((c) => c !== '' && !/^\s*$/u.test(c));
  return i < 0 ? 0 : i;
}

/** The column of the last character (`$`, End), 0 on a blank line. */
export function lineEnd(cells: string[]): number {
  for (let i = cells.length - 1; i >= 0; i--) if (cells[i] !== '' && !/^\s*$/u.test(cells[i])) return i;
  return 0;
}

/** How far a page key moves: the height less two, or half of it (Ctrl+u, Ctrl+d). */
export function pageLines(height: number, half: boolean): number {
  return height <= 2 ? 1 : half ? Math.floor(height / 2) : height - 2;
}

/** A place in the text found by a search: its first and last cell. */
export interface Match { start: Pos; end: Pos }

const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col < b.col);

/** The lines of the text as the search reads them: a wrapped line joined to the one before, blanks at the end dropped; each character with the cell it came from. */
function logicalLines(src: CopySource): { text: string; at: Pos[]; ends: number[] }[] {
  const out: { text: string; at: Pos[]; ends: number[] }[] = [];
  let cur = { text: '', at: [] as Pos[], ends: [] as number[] };
  for (let line = 0; line < src.count; line++) {
    const cells = src.cells(line);
    for (let col = 0; col < cells.length; col++) {
      const c = cells[col];
      if (c === '') continue;
      for (let i = 0; i < c.length; i++) { cur.at.push({ line, col }); cur.ends.push(cells[col + 1] === '' ? col + 1 : col); }
      cur.text += c;
    }
    if (line + 1 < src.count && src.wrapped(line + 1)) continue;
    const trimmed = cur.text.replace(/\s+$/u, '');
    out.push({ text: trimmed, at: cur.at.slice(0, trimmed.length), ends: cur.ends.slice(0, trimmed.length) });
    cur = { text: '', at: [], ends: [] };
  }
  return out;
}

/** Every place `query` is found, in order. Literal; case does not count unless the query has a capital letter. */
export function findAll(src: CopySource, query: string): Match[] {
  if (!query) return [];
  const sensitive = /\p{Lu}/u.test(query);
  const q = sensitive ? query : query.toLowerCase();
  const out: Match[] = [];
  for (const l of logicalLines(src)) {
    const t = sensitive ? l.text : l.text.toLowerCase();
    if (t.length !== l.text.length) continue; // a letter whose lower case is longer: its cells cannot be told
    for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + Math.max(1, q.length))) {
      out.push({ start: l.at[i], end: { line: l.at[i + q.length - 1].line, col: l.ends[i + q.length - 1] } });
    }
  }
  return out;
}

/**
 * Which match a search goes to from the cursor: forward the first that starts after it, backward the last that
 * ends before it, round to the first (or the last) when there is none. `previous`: the match the cursor stands on,
 * for `n` and `N` (the search goes on from its end, or its start). Null when nothing matches.
 */
export function pickMatch(matches: Match[], cursor: Pos, dir: 1 | -1, previous?: Match | null): number | null {
  if (!matches.length) return null;
  const origin = previous ? (dir > 0 ? previous.end : previous.start) : cursor;
  if (dir > 0) { const i = matches.findIndex((m) => before(origin, m.start)); return i >= 0 ? i : 0; }
  for (let i = matches.length - 1; i >= 0; i--) if (before(matches[i].end, origin)) return i;
  return matches.length - 1;
}

/** Cells of a string, as columns (a wide character is two), for text that is not from a pane. */
export const columns = (s: string) => [...s].reduce((n, c) => n + charWidth(c.codePointAt(0)!), 0);
