// What the person typed, split into tokens: bytes for the focused pane (untouched), the prefix key, mouse events,
// and the outer terminal's replies to the TUI's own questions. Pure, unit tested (test/tui.test.ts).
//
// The prefix is Ctrl+b (byte 0x02, or its kitty-keyboard and modifyOtherKeys encodings), pressed twice to send
// Ctrl+b itself (Claude Code uses it to send a running command to the background). "tuiPrefix": "ctrl+\\" in
// shiftboss.config.json (or SHIFTBOSS_TUI_PREFIX) makes it Ctrl+\ instead, for people inside tmux, whose own prefix
// is Ctrl+b.

import { DEFAULT_KEYMAP, resolve } from './keymap';
/** The key that starts every TUI command. */
export interface PrefixKey { id: 'ctrl+b' | 'ctrl+\\'; /** As the terminal sends it. */ byte: number; /** Its code in the kitty and modifyOtherKeys encodings. */ code: number; /** As it is printed. */ label: string }
export const PREFIX_CTRL_B: PrefixKey = { id: 'ctrl+b', byte: 0x02, code: 98, label: 'Ctrl+b' };
export const PREFIX_CTRL_BACKSLASH: PrefixKey = { id: 'ctrl+\\', byte: 0x1c, code: 92, label: 'Ctrl+\\' };

/** Is this a prefix the view knows (Ctrl+b, Ctrl+\\, written any of the usual ways)? */
export function prefixKnown(value: string): boolean {
  const v = value.trim().toLowerCase().replace(/\s+/g, '').replace(/^c(trl)?[-+^]/, 'ctrl+').replace(/\\{2,}$/, '\\');
  return v === '' || v === 'ctrl+b' || v === 'ctrl+\\' || v === 'ctrl+backslash';
}

/** The prefix a config value names; anything else is the default, Ctrl+b. */
export function prefixFrom(value: string | undefined | null): PrefixKey {
  const v = (value ?? '').trim().toLowerCase().replace(/\s+/g, '').replace(/^c(trl)?[-+^]/, 'ctrl+').replace(/\\{2,}$/, '\\');
  return v === 'ctrl+\\' || v === 'ctrl+backslash' ? PREFIX_CTRL_BACKSLASH : PREFIX_CTRL_B;
}

const ESC = 0x1b;
const INTR = 0x03;
const PASTE_END = [ESC, 0x5b, 0x32, 0x30, 0x31, 0x7e]; // ESC [ 2 0 1 ~
export const PASTE_START_SEQ = '\x1b[200~';
export const PASTE_END_SEQ = '\x1b[201~';

export type Token =
  /** A run of typed bytes with no escape sequence in it. `paste` when it is the inside of a bracketed paste. */
  | { t: 'text'; data: Uint8Array; paste?: boolean }
  /** One whole escape sequence (an arrow key, a function key, Alt+key), never split. */
  | { t: 'seq'; data: Uint8Array }
  /** The Esc key by itself. */
  | { t: 'esc' }
  /** Ctrl+C. */
  | { t: 'intr' }
  | { t: 'prefix' }
  /**
   * The mouse, in screen cells from 0. `button` 0 left, 1 middle, 2 right, 3 none (the pointer moving with nothing
   * held). `wheel` -1 is up, 1 is down. `motion` is the pointer moving, with or without a button.
   */
  | { t: 'mouse'; x: number; y: number; button: number; down: boolean; wheel: -1 | 0 | 1; motion: boolean; shift: boolean; alt: boolean; ctrl: boolean; /** Stage 5: the wheel tilted left (-1) or right (1). */ hwheel?: -1 | 1 }
  /** The outer terminal answering the TUI (keyboard protocol flags, device attributes). Never typed, never forwarded. */
  | { t: 'reply'; kind: 'kitty' | 'da'; flags?: number }
  /** Stage 5: the outer terminal's light or dark look (CSI ? 997 ; 1|2 n), or its background colour (OSC 11), for the theme's auto_switch. */
  | { t: 'reply'; kind: 'scheme'; dark: boolean }
  | { t: 'reply'; kind: 'bg'; rgb: number }
  | { t: 'paste-start' }
  | { t: 'paste-end' };

const ascii = (d: Uint8Array, from: number, to: number) => { let s = ''; for (let i = from; i < to; i++) s += String.fromCharCode(d[i]); return s; };

/** Modifier field of a kitty or xterm key report: Ctrl and nothing else (Caps Lock and Num Lock do not count). */
function ctrlOnly(field: string | undefined): boolean {
  const m = (parseInt((field ?? '1').split(':')[0], 10) || 1) - 1;
  return (m & ~(64 | 128)) === 4;
}

/** Is this byte a digit or ";" (the inside of a mouse report)? */
const reportByte = (b: number) => (b >= 0x30 && b <= 0x39) || b === 0x3b;

/**
 * Input arrives in pieces of any size: a terminal may hand over a mouse report or a key's sequence split across
 * several reads, down to one byte at a time (Windows consoles do). The rules that keep that from ever showing:
 *  - the start of a sequence at the end of a chunk is kept until the rest comes; nothing of it is passed on;
 *  - when nothing follows for a moment (flush), an ESC by itself is the Esc key and "ESC [" or "ESC O" is Alt
 *    with that key; a sequence that has parameters already and no end is not something a person typed: it is kept
 *    for longer, and then thrown away (flush(true)), never typed into a pane;
 *  - the rest of a mouse report that comes after its start was given up on (as the Esc key, as Alt+[, or thrown
 *    away) is thrown away too: a late "[<0;12;5M" is never text. It is told from typing by being exactly that
 *    rest, right at the start of what comes next; bytes that only begin like it are held until it is clear which
 *    they are (or until the next flush), and are then typed as they came.
 */
export class InputParser {
  private pend: Uint8Array = new Uint8Array(0);
  private inPaste = false;
  /** What the last flush gave up on, for the chunk that comes next: its start may be the rest of that mouse report. */
  private late: 'esc' | 'csi' | 'report' | null = null;
  /** The bytes since then that are, so far, exactly the start of such a rest (null when none is being looked for). */
  private held: number[] | null = null;
  private heldFor: 'esc' | 'csi' | 'report' = 'esc';
  /** How often a half sequence was thrown away, and how often the late rest of a mouse report was (for the trace). */
  drops = 0;
  lates = 0;

  /**
   * Stage 5: until when an OSC answer (the background colour the view asked for) may come. Only then is ESC ] read as
   * the start of one; at any other time it is Alt+] as typed.
   */
  oscUntil = 0;

  constructor(private prefix: PrefixKey = PREFIX_CTRL_B) {}

  /** True while the end of the last chunk may be the start of a sequence: call flush() if nothing follows soon. */
  get pending(): boolean { return this.pend.length > 0 || (this.held?.length ?? 0) > 0; }

  feed(chunk: Uint8Array): Token[] {
    let d: Uint8Array = chunk;
    if (this.late) { if (!this.pend.length) { this.held = []; this.heldFor = this.late; } this.late = null; }
    if (this.pend.length) { d = new Uint8Array(this.pend.length + chunk.length); d.set(this.pend); d.set(chunk, this.pend.length); this.pend = new Uint8Array(0); }
    else if (this.held && d.length) d = this.lateRest(d);
    const out: Token[] = [];
    let i = 0;
    while (i < d.length) {
      if (this.inPaste) { i = this.paste(d, i, out); continue; }
      const b = d[i];
      if (b === this.prefix.byte) { out.push({ t: 'prefix' }); i++; continue; }
      if (b === INTR) { out.push({ t: 'intr' }); i++; continue; }
      if (b !== ESC) {
        let j = i + 1;
        while (j < d.length && d[j] !== ESC && d[j] !== this.prefix.byte && d[j] !== INTR) j++;
        out.push({ t: 'text', data: d.subarray(i, j) });
        i = j; continue;
      }
      if (i + 1 >= d.length) { this.pend = d.slice(i); break; }
      const n = d[i + 1];
      if (n === 0x5d && Date.now() < this.oscUntil) { // an OSC answer the view asked for: ends with BEL or ESC \
        let j = i + 2;
        while (j < d.length && d[j] !== 0x07 && !(d[j] === ESC && d[j + 1] === 0x5c)) j++;
        if (j >= d.length || (d[j] === ESC && j + 1 >= d.length)) { if (d.length - i > 256) i = d.length; else this.pend = d.slice(i); break; }
        const body = ascii(d, i + 2, j);
        const rgb = parseOscColour(body);
        if (rgb !== null) { out.push({ t: 'reply', kind: 'bg', rgb }); this.oscUntil = 0; }
        i = j + (d[j] === 0x07 ? 1 : 2); continue;
      }
      if (n === 0x5b && d[i + 2] === 0x4d) { // the mouse in its oldest form: ESC [ M and three bytes
        if (i + 6 > d.length) { this.pend = d.slice(i); break; }
        const b = d[i + 3] - 32, x = d[i + 4] - 33, y = d[i + 5] - 33;
        if (b >= 0 && x >= 0 && y >= 0) {
          out.push({ t: 'mouse', x, y, button: b & 3, down: (b & 3) !== 3 || !!(b & 64), wheel: b & 64 && !(b & 2) ? (b & 1 ? 1 : -1) : 0, motion: !!(b & 32), shift: !!(b & 4), alt: !!(b & 8), ctrl: !!(b & 16), ...((b & 64) && (b & 2) ? { hwheel: b & 1 ? 1 as const : -1 as const } : {}) });
          i += 6; continue;
        }
      }
      if (n === 0x5b) { // CSI: parameters and intermediates, then one final byte
        let j = i + 2;
        while (j < d.length && d[j] >= 0x20 && d[j] <= 0x3f) j++;
        if (j >= d.length) {
          if (d.length - i > 64) { out.push({ t: 'seq', data: d.slice(i) }); i = d.length; } // not a sequence any terminal sends
          else this.pend = d.slice(i);
          break;
        }
        if (d[j] < 0x40 || d[j] > 0x7e) { out.push({ t: 'seq', data: d.slice(i, j) }); i = j; continue; } // broken off: pass on as typed
        this.csi(d, i, j, out);
        i = j + 1; continue;
      }
      if (n === 0x4f) { // SS3: arrow and function keys in application mode
        if (i + 2 >= d.length) { this.pend = d.slice(i); break; }
        out.push({ t: 'seq', data: d.slice(i, i + 3) });
        i += 3; continue;
      }
      out.push({ t: 'seq', data: d.slice(i, i + 2) }); // Alt+key
      i += 2;
    }
    return out;
  }

  /**
   * Nothing followed for a moment. A single ESC is the Esc key; "ESC [" and "ESC O" are Alt with that key. A
   * sequence with more in it than that, and the possible start of a paste's end, are kept (`pending` stays true)
   * until `force`: nothing followed for much longer, and what is left is thrown away (a paste's tail is its text).
   */
  flush(force = false): Token[] {
    if (this.held) { // what was held as the possible rest of a mouse report is typing after all
      const typed = Uint8Array.from(this.held);
      this.held = null;
      return typed.length ? this.feed(typed) : [];
    }
    const p = this.pend;
    if (!p.length) return [];
    if (this.inPaste) {
      if (!force) return [];
      this.pend = new Uint8Array(0);
      return [{ t: 'text', data: p, paste: true }];
    }
    if (p.length === 1 && p[0] === ESC) { this.pend = new Uint8Array(0); this.late = 'esc'; return [{ t: 'esc' }]; }
    if (p.length === 2 && p[0] === ESC && (p[1] === 0x5b || p[1] === 0x4f)) { this.pend = new Uint8Array(0); if (p[1] === 0x5b) this.late = 'csi'; return [{ t: 'seq', data: p }]; }
    if (!force) return [];
    this.pend = new Uint8Array(0);
    this.drops++;
    if (p.length >= 3 && p[1] === 0x5b && p[2] === 0x3c) this.late = 'report'; // half a mouse report: its rest may still come
    return [];
  }

  /**
   * What comes after a flush gave up on the start of a sequence. While it is, byte for byte, the rest of a mouse
   * report ("[<" after the Esc key, "<" after Alt+[, then digits and ";" and a final M or m) it is held; when the
   * report is complete it is thrown away, and when a byte does not fit, what was held is typing after all and goes
   * on with the rest. Returns what is left to parse.
   */
  private lateRest(d: Uint8Array): Uint8Array {
    const held = this.held!, lead = this.heldFor === 'esc' ? [0x5b, 0x3c] : this.heldFor === 'csi' ? [0x3c] : [];
    for (let i = 0; i < d.length; i++) {
      const b = d[i], n = held.length;
      const fits = n < lead.length ? b === lead[n] : reportByte(b) && (n > lead.length || this.heldFor === 'report' || b !== 0x3b);
      if (fits) { held.push(b); continue; }
      this.held = null;
      if ((b === 0x4d || b === 0x6d) && (n > lead.length || this.heldFor === 'report')) { this.lates++; return d.subarray(i + 1); } // the whole rest: gone
      if (!n) return d.subarray(i);
      const back = new Uint8Array(n + d.length - i); // not a report: typed, as it came
      back.set(held); back.set(d.subarray(i), n);
      return back;
    }
    return d.subarray(d.length);
  }

  /** Inside a bracketed paste: everything is text until ESC [ 201 ~, the prefix byte included. */
  private paste(d: Uint8Array, i: number, out: Token[]): number {
    for (let j = i; j + PASTE_END.length <= d.length; j++) {
      if (d[j] !== ESC) continue;
      let hit = true;
      for (let k = 1; k < PASTE_END.length; k++) if (d[j + k] !== PASTE_END[k]) { hit = false; break; }
      if (!hit) continue;
      if (j > i) out.push({ t: 'text', data: d.slice(i, j), paste: true });
      out.push({ t: 'paste-end' });
      this.inPaste = false;
      return j + PASTE_END.length;
    }
    // No end yet: keep back a tail that may be the start of the end marker.
    let keep = 0;
    for (let k = Math.min(PASTE_END.length - 1, d.length - i); k > 0; k--) {
      let hit = true;
      for (let m = 0; m < k; m++) if (d[d.length - k + m] !== PASTE_END[m]) { hit = false; break; }
      if (hit) { keep = k; break; }
    }
    if (d.length - keep > i) out.push({ t: 'text', data: d.slice(i, d.length - keep), paste: true });
    this.pend = d.slice(d.length - keep);
    return d.length;
  }

  private csi(d: Uint8Array, start: number, end: number, out: Token[]): void {
    const final = String.fromCharCode(d[end]);
    const params = ascii(d, start + 2, end);
    if ((final === 'M' || final === 'm') && params.startsWith('<')) {
      const [b, x, y] = params.slice(1).split(';').map((v) => parseInt(v, 10));
      if ([b, x, y].every(Number.isFinite)) {
        // The wheel tilted left or right (stage 5) goes to a program that asked for the mouse, as the other wheel does.
        const tilt = (b & 64) && (b & 2);
        out.push({ t: 'mouse', x: x - 1, y: y - 1, button: b & 3, down: final === 'M', wheel: b & 64 && !tilt ? (b & 1 ? 1 : -1) : 0, motion: !!(b & 32), shift: !!(b & 4), alt: !!(b & 8), ctrl: !!(b & 16), ...(tilt ? { hwheel: b & 1 ? 1 as const : -1 as const } : {}) });
        return;
      }
    }
    if (final === 'u') {
      if (params.startsWith('?')) { out.push({ t: 'reply', kind: 'kitty', flags: parseInt(params.slice(1), 10) || 0 }); return; }
      const f = params.split(';');
      if (parseInt(f[0].split(':')[0], 10) === this.prefix.code && ctrlOnly(f[1])) {
        if (f[1]?.split(':')[1] !== '3') out.push({ t: 'prefix' }); // the key going up again is not a second press
        return;
      }
    }
    if (final === 'c' && params.startsWith('?')) { out.push({ t: 'reply', kind: 'da' }); return; }
    if (final === 'n' && /^\?997;[12]$/.test(params)) { out.push({ t: 'reply', kind: 'scheme', dark: params.endsWith('1') }); return; } // the look, asked for or changed
    if (final === '~') {
      const f = params.split(';');
      if (f[0] === '200') { out.push({ t: 'paste-start' }); this.inPaste = true; return; }
      if (f[0] === '201') return; // an end with no start: nothing to pass on
      if (f[0] === '27' && f.length === 3 && f[2] === String(this.prefix.code) && ctrlOnly(f[1])) { out.push({ t: 'prefix' }); return; } // modifyOtherKeys
    }
    out.push({ t: 'seq', data: d.slice(start, end + 1) });
  }
}

/** The colour in an OSC 10/11 answer (`11;rgb:RRRR/GGGG/BBBB`, two or four hex digits a channel), as 0xrrggbb. */
export function parseOscColour(body: string): number | null {
  const m = /^1[01];rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(body);
  if (!m) return null;
  const ch = (h: string) => Math.round((parseInt(h, 16) / (16 ** h.length - 1)) * 255);
  return (ch(m[1]) << 16) | (ch(m[2]) << 8) | ch(m[3]);
}

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const enc = new TextEncoder();

/** Is this sequence Esc or Ctrl+C in the form the kitty keyboard protocol or modifyOtherKeys gives them (a press, nothing else held)? */
function isInterrupt(t: Extract<Token, { t: 'seq' }>): boolean {
  if (t.data.length < 4 || t.data[1] !== 0x5b) return false; // not ESC ESC, which is Alt+Esc
  const [k] = decodeKeys(t);
  if (!k || k.alt || k.shift) return false;
  return (k.name === 'esc' && !k.ctrl) || (k.name === 'char' && k.ch === 'c' && !!k.ctrl);
}

/**
 * Stage 6: pasted text for a pane on Windows (ConPTY), every line ending as CR LF, as the console expects a pasted
 * line; a lone LF would join the lines there. Elsewhere a paste goes as it came.
 */
export function pasteCrlf(data: Uint8Array): Uint8Array {
  const s = Buffer.from(data).toString('latin1');
  return s.includes('\n') || s.includes('\r') ? Uint8Array.from(Buffer.from(s.replace(/\r\n|\r|\n/g, '\r\n'), 'latin1')) : data;
}

/**
 * Typed tokens as the `input` messages for the focused pane: the same bytes in the same order. Esc by itself and
 * Ctrl+C each go as a message of their own, in whichever form the terminal writes them (the host notes "the owner
 * interrupted" only for a message that is just that key), and a sequence is never cut. Paste markers are passed on only to a program that asked for bracketed paste.
 * Tokens that are not typing (prefix, mouse, replies) are not for a pane and are skipped.
 */
export function inputMessages(tokens: Token[], bracketedPaste: boolean, crlf = false): Uint8Array[] {
  const out: Uint8Array[] = [];
  let run: Uint8Array[] = [];
  const end = () => { if (run.length) { out.push(join(run)); run = []; } };
  for (const t of tokens) {
    if (t.t === 'seq' && isInterrupt(t)) { end(); out.push(t.data); } // Esc or Ctrl+C as a terminal with the keyboard protocol on writes them
    else if (t.t === 'text' && t.paste && crlf) run.push(pasteCrlf(t.data));
    else if (t.t === 'text' || t.t === 'seq') run.push(t.data);
    else if (t.t === 'esc') { end(); out.push(Uint8Array.of(ESC)); }
    else if (t.t === 'intr') { end(); out.push(Uint8Array.of(INTR)); }
    else if (t.t === 'paste-start') { if (bracketedPaste) run.push(enc.encode(PASTE_START_SEQ)); }
    else if (t.t === 'paste-end') { if (bracketedPaste) run.push(enc.encode(PASTE_END_SEQ)); }
  }
  end();
  return out;
}

/** A key as the TUI's own screens (after the prefix, in a list, in a text field) understand it. */
export interface Key { name: 'char' | 'enter' | 'esc' | 'backspace' | 'tab' | 'up' | 'down' | 'left' | 'right' | 'pageup' | 'pagedown' | 'home' | 'end' | 'delete' | 'prefix'; ch?: string; ctrl?: boolean; alt?: boolean; shift?: boolean; paste?: boolean }

const CSI_KEYS: Record<string, Key['name']> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end' };
const TILDE_KEYS: Record<string, Key['name']> = { '1': 'home', '3': 'delete', '4': 'end', '5': 'pageup', '6': 'pagedown', '7': 'home', '8': 'end' };
const KITTY_KEYS: Record<number, Key['name']> = { 13: 'enter', 27: 'esc', 127: 'backspace', 9: 'tab', 57414: 'enter' };

function mods(field: string | undefined): { shift: boolean; alt: boolean; ctrl: boolean } {
  const m = (parseInt((field ?? '1').split(':')[0], 10) || 1) - 1;
  return { shift: !!(m & 1), alt: !!(m & 2), ctrl: !!(m & 4) };
}

/** The keys in one token, for the TUI's own screens. Tokens that are not keys give none. */
export function decodeKeys(t: Token, dec: TextDecoder = new TextDecoder()): Key[] {
  if (t.t === 'esc') return [{ name: 'esc' }];
  if (t.t === 'intr') return [{ name: 'char', ch: 'c', ctrl: true }];
  if (t.t === 'prefix') return [{ name: 'prefix' }];
  if (t.t === 'text') {
    const out: Key[] = [];
    for (const ch of dec.decode(t.data, { stream: true })) {
      const cp = ch.codePointAt(0)!;
      if (t.paste) { if (cp >= 0x20 && cp !== 0x7f) out.push({ name: 'char', ch, paste: true }); else if (cp === 0x0a || cp === 0x0d || cp === 0x09) out.push({ name: 'char', ch: ' ', paste: true }); continue; }
      if (cp === 0x0d || cp === 0x0a) out.push({ name: 'enter' });
      else if (cp === 0x7f || cp === 0x08) out.push({ name: 'backspace' });
      else if (cp === 0x09) out.push({ name: 'tab' });
      else if (cp < 0x20) out.push({ name: 'char', ch: String.fromCharCode(cp + 0x60), ctrl: true });
      else out.push({ name: 'char', ch });
    }
    return out;
  }
  if (t.t !== 'seq') return [];
  const d = t.data;
  if (d.length === 2 && d[0] === ESC) { // Alt+key
    const ch = String.fromCharCode(d[1]);
    if (d[1] >= 0x20 && d[1] < 0x7f) return [{ name: 'char', ch, alt: true }];
    if (d[1] === ESC) return [{ name: 'esc' }];
    if (d[1] === 0x7f || d[1] === 0x08) return [{ name: 'backspace', alt: true }];
    if (d[1] === 0x0d) return [{ name: 'enter', alt: true }];
    if (d[1] === 0x09) return [{ name: 'tab', alt: true }];
    if (d[1] >= 1 && d[1] < 0x20) return [{ name: 'char', ch: String.fromCharCode(d[1] + 0x60), ctrl: true, alt: true }]; // Ctrl+Alt+key
    return [];
  }
  if (d.length === 3 && d[0] === ESC && d[1] === 0x4f) { const k = CSI_KEYS[String.fromCharCode(d[2])]; return k ? [{ name: k }] : []; }
  if (d.length < 3 || d[0] !== ESC || d[1] !== 0x5b) return [];
  const final = String.fromCharCode(d[d.length - 1]);
  const f = ascii(d, 2, d.length - 1).split(';');
  if (CSI_KEYS[final] && /^[0-9:;]*$/.test(f.join(';'))) return [{ name: CSI_KEYS[final], ...mods(f[1]) }];
  if (final === 'Z') return [{ name: 'tab', shift: true }]; // Shift+Tab
  if (final === '~') {
    if (f[0] === '27' && f.length === 3) return keyFromCode(parseInt(f[2], 10), undefined, f[1]);
    const k = TILDE_KEYS[f[0]];
    return k ? [{ name: k, ...mods(f[1]) }] : [];
  }
  if (final === 'u') {
    if (f[1]?.split(':')[1] === '3') return []; // key release
    const [code, shifted] = f[0].split(':').map((v) => parseInt(v, 10));
    return keyFromCode(code, shifted, f[1]);
  }
  return [];
}

function keyFromCode(code: number, shifted: number | undefined, modField: string | undefined): Key[] {
  if (!Number.isFinite(code)) return [];
  const m = mods(modField);
  const named = KITTY_KEYS[code];
  if (named) return [{ name: named, ...m }];
  if (code < 0x20 || (code >= 57344 && code <= 63743)) return []; // modifier and function keys with no meaning here
  let ch = String.fromCodePoint(code);
  if (m.shift) ch = shifted && Number.isFinite(shifted) ? String.fromCodePoint(shifted) : SHIFTED[ch] ?? ch.toUpperCase();
  return [{ name: 'char', ch, ...m }];
}

/** Shift with a key that is not a letter, when the terminal does not say what it makes (a US keyboard is assumed). */
const SHIFTED: Record<string, string> = { '/': '?', '-': '_', '[': '{', ']': '}' };

/** What the key after the prefix does. The keys themselves are in keymap.ts (the owner may change them). */
export type CommandName =
  | 'send-prefix' | 'leave' | 'help' | 'sidebar' | 'settings' | 'reload' | 'open-toast'
  | 'focus-left' | 'focus-down' | 'focus-up' | 'focus-right' | 'swap-left' | 'swap-down' | 'swap-up' | 'swap-right' | 'pane-next' | 'pane-prev' | 'last-pane'
  | 'goto-tab' | 'tab-next' | 'tab-prev' | 'new-tab' | 'close-tab' | 'rename-tab'
  | 'new-workspace' | 'rename-workspace' | 'close-workspace' | 'navigate' | 'goto' | 'workspace-prev' | 'workspace-next' | 'goto-workspace'
  | 'agent-prev' | 'agent-next' | 'focus-agent'
  | 'split-side' | 'split-stack' | 'close-pane' | 'rename-pane' | 'zoom' | 'resize' | 'resize-left' | 'resize-down' | 'resize-up' | 'resize-right'
  | 'edit-scrollback' | 'clear-pane'
  | 'scroll' | 'scroll-page' | 'mouse' | 'tab-move-prev' | 'tab-move-next';
export interface Command { name: CommandName; /** With goto-tab, goto-workspace, focus-agent: the number, 1 to 9. */ n?: number }

/**
 * The command a key gives after the prefix with the default keys; null for a key that has none (it is dropped,
 * never typed). Pasted text gives none. The prefix twice sends the prefix itself.
 */
export function commandFor(k: Key): Command | null {
  if (k.paste) return null;
  if (k.name === 'prefix') return { name: 'send-prefix' };
  const r = resolve(DEFAULT_KEYMAP, k, true);
  return r && 'name' in r ? r : null;
}

/** Is this token the Esc key, however the terminal writes it? */
export function isEsc(t: Token): boolean {
  return t.t === 'esc' || (t.t === 'seq' && decodeKeys(t)[0]?.name === 'esc');
}

/** Is this token something the person typed (a key, a paste), and not the terminal saying its window got or lost the focus? */
export function typedKey(t: Token): boolean {
  if (t.t === 'text' || t.t === 'esc' || t.t === 'intr' || t.t === 'paste-start') return true;
  if (t.t !== 'seq') return false;
  const d = t.data;
  return !(d.length === 3 && d[0] === ESC && d[1] === 0x5b && (d[2] === 0x49 || d[2] === 0x4f)); // CSI I, CSI O
}
