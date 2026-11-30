// One pane's terminal emulator: @xterm/headless (MIT) fed with the pane's raw output, read back cell by cell into
// the TUI's frame. Raw pty bytes cannot go straight to the outer terminal when a sidebar and other panes share it.
import { Terminal, type IBufferCell } from '@xterm/headless';
import { BOLD, CONT, DEFAULT, DIM, type Grid, INVERSE, ITALIC, linkId, type Rect, RGB, STRIKE, UNDERLINE, WIDE } from './grid';

/** A line of a pane's text that is followed as it moves (Emulator.mark). */
export interface LineMark { line(): number; drop(): void }

/** A web address written in a line's text (cells, as `cells` gives them) that covers column `col`, with its columns. Pure. */
export function urlAt(cells: string[], col: number): { uri: string; x0: number; x1: number } | null {
  const text = cells.map((c) => (c === '' ? '\u0000' : c)).join('');
  for (const m of text.matchAll(/https?:\/\/[^\s\u0000<>"'`]+/g)) {
    // Punctuation at the end is the sentence's, and a closing bracket that opens nowhere in it is too.
    let uri = m[0];
    for (;;) {
      const last = uri[uri.length - 1];
      const unbalanced = (o: string, c: string) => last === c && (uri.split(o).length - 1) < (uri.split(c).length - 1);
      if ('.,;:!?\'"'.includes(last) || unbalanced('(', ')') || unbalanced('[', ']') || unbalanced('{', '}')) uri = uri.slice(0, -1); else break;
    }
    const x0 = [...text.slice(0, m.index)].length, x1 = x0 + [...uri].length - 1;
    if (col >= x0 && col <= x1) return { uri, x0, x1 };
  }
  return null;
}

/** Lines of scrollback kept per visible pane. */
export const SCROLLBACK = 5000;

export class Emulator {
  readonly term: Terminal;
  private cell: IBufferCell;

  /** The title the program set (OSC 0 or 2), for the window's title (`{terminal_title}`). */
  title = '';

  constructor(cols: number, rows: number, scrollback = SCROLLBACK) {
    this.term = new Terminal({ cols: Math.max(2, cols), rows: Math.max(1, rows), scrollback, allowProposedApi: true });
    this.cell = this.term.buffer.active.getNullCell();
    this.term.onTitleChange((t) => { this.title = t; });
  }

  /** The address of an OSC 8 link the program wrote (xterm's own number for it), or '' when it has none. */
  private linkUriOf(id: number): string {
    const data = (this.term as unknown as { _core?: { _oscLinkService?: { getLinkData(id: number): { uri?: string } | undefined } } })._core?._oscLinkService?.getLinkData(id);
    return data?.uri ?? '';
  }

  /** The link at a cell: the address an OSC 8 link there points to, else a web address written in the text there. */
  linkAt(line: number, col: number): { uri: string; x0: number; x1: number } | null {
    const l = this.term.buffer.active.getLine(line);
    if (!l) return null;
    const c = l.getCell(col) as (IBufferCell & { extended?: { urlId?: number } }) | undefined;
    const id = c?.extended?.urlId;
    if (id) {
      const data = { uri: this.linkUriOf(id) };
      if (data.uri) {
        let x0 = col, x1 = col;
        const same = (x: number) => (l.getCell(x) as (IBufferCell & { extended?: { urlId?: number } }) | undefined)?.extended?.urlId === id;
        while (x0 > 0 && same(x0 - 1)) x0--;
        while (x1 < this.term.cols - 1 && same(x1 + 1)) x1++;
        return { uri: data.uri, x0, x1 };
      }
    }
    return urlAt(this.cells(line), col);
  }

  get cols(): number { return this.term.cols; }
  get rows(): number { return this.term.rows; }

  /** Feed output; `done` runs when the emulator has taken it in. */
  write(data: Uint8Array | string, done?: () => void): void { this.term.write(data, done); }
  writeAsync(data: Uint8Array | string): Promise<void> { return new Promise((ok) => this.term.write(data, ok)); }

  /** The emulator's own answers to the program's questions (cursor position, device attributes). */
  onReply(f: (data: string) => void): void { this.term.onData(f); }

  resize(cols: number, rows: number): void {
    cols = Math.max(2, cols); rows = Math.max(1, rows);
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  /** Lines kept in all: the history and the screen. */
  get count(): number { return this.term.buffer.active.length; }

  /** Lines above the screen that can be scrolled back to. */
  get scrollMax(): number { return this.term.buffer.active.baseY; }

  /** The cursor on the screen (not in scrollback), kept inside it. */
  get cursor(): { x: number; y: number } {
    const b = this.term.buffer.active;
    return { x: Math.min(b.cursorX, this.term.cols - 1), y: Math.min(b.cursorY, this.term.rows - 1) };
  }

  /** Copy what is visible into the frame at `r`, `back` lines up into the scrollback. */
  paint(g: Grid, r: Rect, back = 0): void {
    const b = this.term.buffer.active;
    const top = Math.max(0, b.baseY - Math.max(0, back));
    const w = Math.min(r.w, this.term.cols), h = Math.min(r.h, this.term.rows);
    for (let y = 0; y < h; y++) {
      const line = b.getLine(top + y);
      if (!line) continue;
      for (let x = 0; x < w; x++) {
        const c = line.getCell(x, this.cell);
        if (!c) continue;
        const width = c.getWidth();
        let at = 0;
        if (c.isBold()) at |= BOLD;
        if (c.isDim()) at |= DIM;
        if (c.isItalic()) at |= ITALIC;
        if (c.isUnderline()) at |= UNDERLINE;
        if (c.isInverse()) at |= INVERSE;
        if (c.isStrikethrough()) at |= STRIKE;
        const fg = c.isFgDefault() ? DEFAULT : c.isFgRGB() ? RGB | c.getFgColor() : c.getFgColor();
        const bg = c.isBgDefault() ? DEFAULT : c.isBgRGB() ? RGB | c.getBgColor() : c.getBgColor();
        // Stage 5: an OSC 8 link is passed through to the outer terminal (grid.ts), by its address.
        // (the cell object is reused: its extended attributes are this cell's only when it says it has some)
        const xc = c as IBufferCell & { extended?: { urlId?: number }; hasExtendedAttrs?: () => number };
        const url = xc.hasExtendedAttrs?.() ? xc.extended?.urlId : 0;
        const link = url ? linkId(this.linkUriOf(url)) : 0;
        if (width === 0) { g.set(r.x + x, r.y + y, ' ', fg, bg, at | CONT); if (link) g.setLink(r.x + x, r.y + y, link); continue; }
        const ch = c.isInvisible() ? ' ' : c.getChars() || ' ';
        if (width === 2) {
          // A wide character needs both of its cells inside the pane.
          if (x + 1 < w) g.set(r.x + x, r.y + y, ch, fg, bg, at | WIDE); else g.set(r.x + x, r.y + y, ' ', fg, bg, at);
        } else g.set(r.x + x, r.y + y, ch, fg, bg, at);
        if (link) g.setLink(r.x + x, r.y + y, link);
      }
    }
  }

  /** The line at the top of what `paint` shows, `back` lines up into the scrollback, counted from the first line kept. */
  top(back = 0): number {
    const b = this.term.buffer.active;
    return Math.max(0, b.baseY - Math.max(0, back));
  }

  /** One line for selecting text (select.ts): a string per column, ' ' for an empty cell, '' for the second half of a wide character. */
  cells(line: number): string[] {
    const l = this.term.buffer.active.getLine(line);
    const out: string[] = [];
    if (!l) return out;
    for (let x = 0; x < this.term.cols; x++) {
      const c = l.getCell(x, this.cell);
      out.push(!c ? ' ' : c.getWidth() === 0 ? '' : c.isInvisible() ? ' ' : c.getChars() || ' ');
    }
    return out;
  }

  /** Does this line continue the one above it (a long line, wrapped)? */
  wrapped(line: number): boolean { return !!this.term.buffer.active.getLine(line)?.isWrapped; }

  /**
   * A mark on a line that stays on it while output scrolls and old lines are dropped. `line()` is where it is
   * now, or -1 once the line is gone.
   */
  mark(line: number): LineMark {
    const b = this.term.buffer.active;
    let m: { line: number; isDisposed: boolean; dispose(): void } | undefined;
    try { m = this.term.registerMarker(line - (b.baseY + b.cursorY)); } catch { /* no marks here: the line number is kept as it is */ }
    return m ? { line: () => (m!.isDisposed ? -1 : m!.line), drop: () => m!.dispose() } : { line: () => line, drop: () => {} };
  }

  /** The screen as text, for tests. */
  text(): string[] {
    const b = this.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < this.term.rows; y++) out.push(b.getLine(b.baseY + y)?.translateToString(true) ?? '');
    return out;
  }

  dispose(): void { this.term.dispose(); }
}
