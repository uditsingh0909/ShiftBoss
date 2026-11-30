// A one-line text field (the names in the one-field box, the filters of the keys screen and the workspace picker):
// a cursor that moves, word by word too, and the editing keys of the terminal app people come from. A field that
// opens holding a name has it selected: the first character typed replaces it, a movement keeps it. Pure.
import type { Key } from './keys';
import { textWidth } from './grid';

export interface Field {
  text: string;
  /** Where the cursor is, in UTF-16 units of `text`, always at the edge of a character. */
  cursor: number;
  /** The text is selected: typing replaces it, Backspace clears it. */
  replace: boolean;
  /** What the last cut took (Ctrl+y puts it back). */
  killed: string;
  /** At most this many characters. */
  max: number;
}

const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (s: string): { index: number; segment: string }[] => [...seg.segment(s)].map((g) => ({ index: g.index, segment: g.segment }));
const count = (s: string) => graphemes(s).length;

/** A field holding `text`, the cursor at its end; `select`: typing replaces what it holds. */
export function field(text = '', o: { select?: boolean; max?: number } = {}): Field {
  const max = o.max ?? 64;
  const t = clean(text, max);
  return { text: t, cursor: t.length, replace: !!o.select && t.length > 0, killed: '', max };
}

/** Typed or pasted text as one line: line ends and tabs become spaces, other control characters go. */
function clean(s: string, max = Infinity): string {
  const one = s.replace(/\r\n?|\n|\t/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const g = graphemes(one);
  return g.length <= max ? one : g.slice(0, max).map((x) => x.segment).join('');
}

function previous(f: Field): number {
  const g = graphemes(f.text.slice(0, f.cursor));
  return g.length ? g[g.length - 1].index : 0;
}

function next(f: Field): number {
  const g = graphemes(f.text.slice(f.cursor));
  return f.cursor + (g[0]?.segment.length ?? 0);
}

/** Blanks, word characters (letters, digits, _), anything else: a word is a run of one kind. */
const kind = (g: string) => (/^\s/u.test(g) ? 0 : /^[\p{L}\p{N}_]/u.test(g) ? 1 : 2);

function wordEdge(f: Field, back: boolean): number {
  let edge = f.cursor, run = 0;
  if (back) {
    const g = graphemes(f.text.slice(0, f.cursor)).reverse();
    for (const x of g) { const k = kind(x.segment); if (run !== 0 && k !== run) break; run = k; edge = x.index; }
  } else {
    for (const x of graphemes(f.text.slice(f.cursor))) { const k = kind(x.segment); if (run !== 0 && k !== run) break; run = k; edge = f.cursor + x.index + x.segment.length; }
  }
  return edge;
}

/** Put text in at the cursor (replacing the whole text while it is selected). */
export function insert(f: Field, s: string): Field {
  const add = clean(s);
  if (!add) return f;
  const base = f.replace ? { ...f, text: '', cursor: 0, replace: false } : f;
  const room = base.max - count(base.text);
  if (room <= 0) return { ...base, replace: false };
  const put = count(add) <= room ? add : graphemes(add).slice(0, room).map((x) => x.segment).join('');
  return { ...base, text: base.text.slice(0, base.cursor) + put + base.text.slice(base.cursor), cursor: base.cursor + put.length, replace: false };
}

function remove(f: Field, start: number, end: number, kill = false): Field {
  if (start === end) return { ...f, replace: false };
  return { ...f, text: f.text.slice(0, start) + f.text.slice(end), cursor: start, replace: false, killed: kill ? f.text.slice(start, end) : f.killed };
}

/**
 * A key in the field: the new field, or null when the key is not the field's (Enter, Esc, Tab, Up, Down, keys of
 * the box itself). Ctrl+c clears the field.
 */
export function editKey(f: Field, k: Key): Field | null {
  const plain = !k.ctrl && !k.alt;
  const ch = k.name === 'char' ? k.ch ?? '' : '';
  const move = (to: number): Field => ({ ...f, cursor: to, replace: false });
  if (k.paste) return k.name === 'char' ? insert(f, ch) : null;
  if (k.name === 'left' && plain) return move(previous(f));
  if (k.name === 'right' && plain) return move(next(f));
  if (k.name === 'left' && k.ctrl) return move(wordEdge(f, true));
  if (k.name === 'right' && k.ctrl) return move(wordEdge(f, false));
  if (k.name === 'home' || (k.ctrl && ch === 'a')) return move(0);
  if (k.name === 'end' || (k.ctrl && ch === 'e')) return move(f.text.length);
  if (k.ctrl && ch === 'b') return move(previous(f));
  if (k.ctrl && ch === 'f') return move(next(f));
  if (k.alt && ch === 'b') return move(wordEdge(f, true));
  if (k.alt && ch === 'f') return move(wordEdge(f, false));
  if (k.name === 'backspace' && (k.alt || k.ctrl)) return remove(f, wordEdge(f, true), f.cursor, true);
  if (k.name === 'backspace' || (k.ctrl && ch === 'h')) return f.replace ? { ...f, text: '', cursor: 0, replace: false } : remove(f, previous(f), f.cursor);
  if (k.name === 'delete' || (k.ctrl && ch === 'd')) return remove(f, f.cursor, next(f));
  if (k.ctrl && ch === 'u') return remove(f, 0, f.cursor, true);
  if (k.ctrl && ch === 'k') return remove(f, f.cursor, f.text.length, true);
  if (k.ctrl && ch === 'w') return remove(f, wordEdge(f, true), f.cursor, true);
  if (k.alt && ch === 'd') return remove(f, f.cursor, wordEdge(f, false), true);
  if (k.ctrl && ch === 'y') return f.killed ? insert({ ...f, replace: false }, f.killed) : f;
  if (k.ctrl && ch === 'c') return { ...f, text: '', cursor: 0, replace: false };
  if (k.name === 'char' && plain && ch) return insert(f, ch);
  return null;
}

/**
 * What of the field shows in `width` cells, and the cursor's column in it: the text scrolls sideways so that the
 * cursor is always inside, with as much as fits before it.
 */
export function viewport(f: { text: string; cursor: number }, width: number): { text: string; cursor: number } {
  if (width <= 0) return { text: '', cursor: 0 };
  let start = f.cursor, cells = 0;
  for (const g of graphemes(f.text.slice(0, f.cursor)).reverse()) {
    const w = textWidth(g.segment);
    if (cells + w >= width) break;
    start = g.index; cells += w;
  }
  let end = f.cursor, used = cells;
  for (const g of graphemes(f.text.slice(f.cursor))) {
    used += textWidth(g.segment);
    if (used > width) break;
    end = f.cursor + g.index + g.segment.length;
  }
  return { text: f.text.slice(start, end), cursor: cells };
}
