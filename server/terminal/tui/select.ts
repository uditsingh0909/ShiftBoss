// Selecting text in one pane with the mouse: which cells a drag covers, the text they hold, the word under a
// double-click, and the sequence that puts text on the clipboard of the terminal the owner sits at (OSC 52).
// A selection never leaves its pane: the list, the borders and the other panes are not part of it. Pure, unit
// tested (test/tui.test.ts).

/** A cell of a pane's text: a line counted from the top of everything it has kept (history, then the screen), and a column. */
export interface Pos { line: number; col: number }

/** The pane's lines, as far as selecting needs them. */
export interface LineSource {
  cols: number;
  /** One string per column: the character, ' ' for an empty cell, '' for the second half of a wide character. */
  cells(line: number): string[];
  /** Does this line continue the one above (a long line the terminal wrapped)? */
  wrapped(line: number): boolean;
}

/** Two ends of a drag, first one first. */
export function ordered(a: Pos, b: Pos): [Pos, Pos] {
  return a.line < b.line || (a.line === b.line && a.col <= b.col) ? [a, b] : [b, a];
}

/** The columns of `line` a selection from `a` to `b` covers (both ends included), or null when it does not reach that line. */
export function rowSpan(a: Pos, b: Pos, line: number, cols: number): [number, number] | null {
  const [from, to] = ordered(a, b);
  if (line < from.line || line > to.line || cols <= 0) return null;
  const c0 = line === from.line ? Math.max(0, from.col) : 0;
  const c1 = line === to.line ? Math.min(cols - 1, to.col) : cols - 1;
  return c0 <= c1 ? [c0, c1] : null;
}

/**
 * The text between two cells, both included, as it would be typed: spaces at the end of a line are dropped, a
 * line the terminal wrapped is joined to the one before it, and a wide character cut in half comes whole.
 */
export function selectedText(src: LineSource, a: Pos, b: Pos): string {
  const [from, to] = ordered(a, b);
  let out = '';
  for (let line = from.line; line <= to.line; line++) {
    const span = rowSpan(from, to, line, src.cols);
    const cells = src.cells(line);
    let piece = '';
    if (span) {
      let c0 = span[0];
      if (c0 > 0 && cells[c0] === '') c0--; // started on the second half of a wide character
      piece = cells.slice(c0, span[1] + 1).join('');
    }
    const joins = line < to.line && src.wrapped(line + 1);
    out += joins ? piece : piece.replace(/\s+$/, '');
    if (line < to.line && !joins) out += '\n';
  }
  return out;
}

/** Characters that end a word: blanks, quotes, brackets and the lines boxes are drawn with. A path or an address stays one word. */
const WORD_BREAK = /[\s"'`()[\]{}<>|,;─-╿]/;
/** Stage 6: what a word does not end with: a full stop, a comma, a colon after a path ("file.ts:"), and the like. */
const WORD_TAIL = /[.,:;!?]/;
const QUOTES = new Set(['"', "'", '`']);
/** A web or file address: it is one word, a trailing full stop or bracket of the sentence around it left out. */
const URL_RE = /\b(?:https?|ftp|file):\/\/[^\s"'`<>]+/g;

/**
 * The columns of the word at `col` (both included), or null on a blank or a character that separates words. Stage 6,
 * as the other app picks a word: an address is whole (https://… with its query and brackets that are its own); text in
 * quotes that holds a path (a / or \) is whole, spaces and all; otherwise the word between blanks, quotes and
 * brackets, without a full stop, comma or colon at its end.
 */
export function wordSpan(cells: string[], col: number): [number, number] | null {
  if (col < 0 || col >= cells.length) return null;
  let at = col;
  if (cells[at] === '' && at > 0) at--;
  // The row as text, with where each cell starts in it (a wide character's second cell is part of the first).
  const starts: number[] = [];
  let text = '';
  for (const c of cells) { starts.push(text.length); text += c === '' ? '' : c; }
  const cellOf = (i: number) => { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= i) k++; return k; };
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // A bracket at the end belongs to the address only when it opened one inside it.
    while (/[.,:;!?'")\]}>]$/.test(url)) {
      const last = url[url.length - 1], open = last === ')' ? '(' : last === ']' ? '[' : last === '}' ? '{' : '';
      if (open && url.split(open).length > url.split(last).length - 1) break;
      url = url.slice(0, -1);
    }
    const c0 = cellOf(m.index!), c1 = cellOf(m.index! + url.length - 1);
    if (at >= c0 && at <= c1) return [c0, c1];
  }
  const quoted = quotedSpan(cells, at);
  if (quoted) return quoted;
  const inWord = (c: number) => c >= 0 && c < cells.length && (cells[c] === '' || !WORD_BREAK.test(cells[c]));
  if (!inWord(at)) return null;
  let c0 = at, c1 = at;
  while (inWord(c0 - 1)) c0--;
  while (inWord(c1 + 1)) c1++;
  while (c1 > c0 && WORD_TAIL.test(cells[c1]) && c1 > at) c1--;
  return [c0, c1];
}

/** Text between two quotes of the same kind on the row around `at`, when it holds a path: its columns, quotes left out. */
function quotedSpan(cells: string[], at: number): [number, number] | null {
  if (QUOTES.has(cells[at])) return null;
  for (let l = at - 1; l >= 0; l--) {
    if (!QUOTES.has(cells[l])) continue;
    const q = cells[l];
    let r = at + 1;
    while (r < cells.length && cells[r] !== q) r++;
    if (r >= cells.length) return null;
    const inside = cells.slice(l + 1, r).join('');
    return /[\/\\]/.test(inside) && inside.trim() === inside ? [l + 1, r - 1] : null;
  }
  return null;
}

/** Stage 6: the second press of a double-click: within DOUBLE_CLICK_MS of the first and at most one cell away. Pure. */
export function isDoubleClick(first: { x: number; y: number; at: number } | null, now: { x: number; y: number; at: number }, ms = 350): boolean {
  return !!first && Math.abs(first.x - now.x) <= 1 && Math.abs(first.y - now.y) <= 1 && now.at - first.at < ms;
}

/**
 * Stage 6: how far a selection drag past a pane's edge scrolls at once: 3 lines for each row of distance, 3 to 15;
 * positive is up (back into the scroll-back), 0 inside the pane. Pure.
 */
export function edgeScrollLines(y: number, top: number, height: number): number {
  const above = top - y, below = y - (top + height - 1);
  if (above > 0) return Math.min(15, 3 * above);
  if (below > 0) return -Math.min(15, 3 * below);
  return 0;
}

/** "Copied 3 lines", "Copied 12 characters": the note after a copy. */
export function copiedNote(text: string): string {
  const lines = text.split('\n').length;
  if (lines > 1) return `Copied ${lines} lines`;
  const n = [...text].length;
  return `Copied ${n} character${n === 1 ? '' : 's'}`;
}

/**
 * The sequence that asks the outer terminal to put `text` on the clipboard (OSC 52). The text travels as base64, so
 * nothing in it can act as a sequence of its own.
 */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}
