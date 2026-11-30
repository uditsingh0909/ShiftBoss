// How the terminal host and its clients (the server's BuiltinDriver, `shiftboss attach`, `shiftboss terminal ls`)
// find and talk to each other: a local socket (Unix socket, or a named pipe on Windows), a token from a file only
// this user can read, and one JSON object per line. Pty output travels base64-encoded inside JSON, or, to a client
// that asks (revision 11), as binary frames between the lines (`dataFrame`).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, type Stats } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';

/** Bumped when a message changes shape; a client tells the owner to restart an older host. */
export const PROTOCOL = 1;

/**
 * The first host revision that reads a prompt only below Claude's input box while the box is on screen
 * (status.ts questionArea): a reply or a diff that shows prompt words is not "needs you". Also the current revision.
 */
export const SCREEN_TEXT_REVISION = 21;

/** Bumped whenever the host's own behaviour changes, so a source checkout (whose version string does not move) still
 *  notices that its running host is older code. */
export const HOST_REVISION = SCREEN_TEXT_REVISION;

/**
 * Stage 4: the first host revision with `show` (a script asks the view to show a pane), `spawn { beside, dir }` (a
 * scripted split, which the view places beside or under that pane), a caller's own `env` checked by name, and every
 * pane told where it is (SHIFTBOSS_ENV=1 and its workspace, tab and pane ids; the outer terminal's handles removed).
 */
export const SCRIPT_REVISION = 13;

/**
 * Stage 5: the first host revision that keeps each tab's arrangement (`arrange` from the view; `zoom`, `layout_resize`
 * and `swap` from a script, which an open view takes) and can `clear` a pane's scroll-back.
 */
export const ARRANGE_REVISION = 14;

/**
 * Stage 6: the first host revision that keeps what the view showed over a restart (each tab's arrangement and focused
 * pane, each workspace's tab, the pane the owner was at, in layout.json; `active_tab` and `focus_pane` in `list`),
 * types the resumes 100 ms apart with every shell started at once, drops output to a client that falls behind (and
 * repaints it when it drains), and caps host.log. `attach { focus: false }` attaches without moving the focus.
 */
export const KEEPS_VIEW_REVISION = 15;

/**
 * The first host revision that says when an attached keyboard last typed into a pane (`typed_at` in `list`): an
 * update of the terminal (handover.ts) waits while the owner is typing in the full-screen view or `shiftboss attach`.
 */
export const TYPED_REVISION = 16;

/** Stage 6: the gap between two resume lines typed after a restart, the first at once (`terminalResumeGapMs`). */
export const RESUME_GAP_MS = 100;

/** How a host is started (stage 6): bring the tabs back, type the resumes, and how far apart. Flags, not variables:
 *  Windows starts the host with none of the caller's environment. */
export interface HostFlags { restore?: boolean; resume?: boolean; resumeGapMs?: number }
export function hostFlagArgs(f: HostFlags): string[] {
  const out: string[] = [];
  if (f.restore === false) out.push('--no-restore');
  if (f.resume === false) out.push('--no-resume');
  if (typeof f.resumeGapMs === 'number' && Number.isInteger(f.resumeGapMs) && f.resumeGapMs >= 0 && f.resumeGapMs <= 10_000 && f.resumeGapMs !== RESUME_GAP_MS) out.push(`--resume-gap=${f.resumeGapMs}`);
  return out;
}
export function readHostFlags(argv: string[]): HostFlags {
  const gap = argv.map((a) => /^--resume-gap=(\d{1,5})$/.exec(a)?.[1]).find(Boolean);
  return { restore: !argv.includes('--no-restore'), resume: !argv.includes('--no-resume'), resumeGapMs: gap !== undefined && Number(gap) <= 10_000 ? Number(gap) : RESUME_GAP_MS };
}


/** The first host revision with `spawn { temp }`: a pane in a tab of its own that is never saved, which the view shows
 *  over the tab or in a box while a command runs in it (edit the scroll-back, the owner's own commands). */
export const TEMP_REVISION = 12;

/** The first host revision with `choose` (typing a person's answer into the prompt it was given for). */
export const CHOOSE_REVISION = 6;

/** The first host revision with `view` (a pane kept attached while the view does not show it). */
export const VIEW_REVISION = 7;

/** The first host revision that reads every prompt shape of Claude Code 2.1.332 (prompt.ts: the gutter, the row of
 *  questions, multi-select, previews, plan approval) and checks the pointer before typing words into a row. */
export const SHAPES_REVISION = 8;

/** The first host revision with `styled` (a read of the screen with its colours; this terminal reads text only). */
export const STYLED_REVISION = 9;

/** The first host revision with `form` (a person's answers to Claude's question form, typed page by page). */
export const FORM_REVISION = 10;

/**
 * Stage 2 of the terminal parity plan: the first host revision that replays a pane's screen in colour on attach
 * (vt.ts `repaint`) and leaves the program alone when the client says `redraw: false`; that tells a control
 * connection which asked (`watch`) when its list changes (`{ev: 'changed'}`); that keeps each pane's screen as
 * read until it prints again; and that sends a pane's output as binary frames to a client that asks in hello.
 */
export const REPAINT_REVISION = 11;

/**
 * Revision 11: a client that says `binary: true` in hello (and a host that answers `binary: true`) gets a pane's
 * output as binary frames instead of base64 inside JSON: one byte 0 (never the start of a JSON line), the length as
 * 4 bytes little-endian, then the bytes. Everything else stays JSON lines. A host that does not answer it sends JSON.
 */
export const FRAME_DATA = 0;
/** The largest frame a reader takes (a pty read is far smaller): anything larger is a peer gone mad. */
export const FRAME_MAX = 8 * 1024 * 1024;

/** A pane's output as one binary frame. */
export function dataFrame(d: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head[0] = FRAME_DATA;
  head.writeUInt32LE(d.length, 1);
  return Buffer.concat([head, d]);
}

/** The first host revision that keeps its tabs in layout.json and writes it one last time on `stop`: the oldest one an
 *  update of the terminal (handover.ts) may stop, since its tabs come back with the next host. */
export const HANDOVER_MIN_REVISION = 5;

/** What the host says in reply to hello. */
export interface HostHello { protocol: number; pid: number; version?: string; revision?: number; binary?: boolean }

/**
 * A running host from another ShiftBoss build keeps hosting its sessions (stopping it would end them), but the owner
 * must know: the host's code is what refuses keys on a permission prompt. Null when it is the same build.
 */
export function hostNotice(host: { version?: string; revision?: number }, mine: { version: string; revision: number }): string | null {
  if (host.version === mine.version && host.revision === mine.revision) return null;
  return `The terminal host is from another ShiftBoss build (${host.version ?? 'unknown'} r${host.revision ?? 0}; this is ${mine.version} r${mine.revision}). `
    + ((host.revision ?? 0) >= HANDOVER_MIN_REVISION
      ? 'Your sessions keep running on it. ShiftBoss moves the terminal to the new version by itself once every session is idle: its tabs come back and Claude Code sessions resume (shiftboss terminal update says what it waits for).'
      : 'Your sessions keep running on it. It is too old to bring its tabs back, so it is not updated by itself: once nothing runs in it, shiftboss terminal stop --force ends it and the next session starts the new one.');
}

export interface HostInfo { pid: number; socket: string; token: string; protocol: number; started: string }

export interface HostPaths {
  dir: string; info: string; log: string; lock: string; hooks: string; settings: string;
  /** The folder put first on every pane's PATH: it holds the `claude` shim (shell.ts). */
  bin: string;
  /** Tabs and panes as they were, for the next host to bring back (layout.ts). */
  layout: string;
}

export function hostPaths(dir: string): HostPaths {
  return { dir, info: join(dir, 'host.json'), log: join(dir, 'host.log'), lock: join(dir, 'host.lock'), hooks: join(dir, 'hooks'), settings: join(dir, 'claude-hooks.json'), bin: join(dir, 'bin'), layout: join(dir, 'layout.json') };
}

/**
 * Where the host listens. A Unix socket lives in the private terminal folder; a path too long for a socket
 * (~104 bytes) goes in a private per-user folder under /tmp instead (/tmp/shiftboss-<uid>, 0700, checked like the
 * terminal folder), never loose in /tmp where another user could take the name first. Windows uses a named pipe
 * whose name carries a random part (`nonce`) that only host.json (in the private folder) records: another user can
 * neither guess it to squat on it nor find it to connect, and the token is still needed after that.
 */
export function socketPath(dir: string, platform: NodeJS.Platform = process.platform, nonce = ''): string {
  const h = createHash('sha256').update(dir).digest('hex').slice(0, 12);
  if (platform === 'win32') return `\\\\.\\pipe\\shiftboss-terminal-${h}${nonce ? '-' + nonce : ''}`;
  const p = join(dir, 'host.sock');
  return Buffer.byteLength(p) < 100 ? p : join(shortSocketDir(), `${h}.sock`);
}

/** The private folder for a socket whose normal path is too long. */
export function shortSocketDir(): string { return `/tmp/shiftboss-${process.getuid?.() ?? 0}`; }

/** A random part for the Windows pipe name. */
export const pipeNonce = () => randomBytes(12).toString('hex');

/**
 * Is this folder safe to keep a token and a socket in? It must be a real folder (not a symlink someone could point
 * elsewhere), owned by this user, with no access for group or others. Returns why not, or null. Pure over the stats.
 */
export function privateDirProblem(st: Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'uid' | 'mode'>, uid: number | null, platform: NodeJS.Platform = process.platform): string | null {
  if (st.isSymbolicLink()) return 'is a symbolic link';
  if (!st.isDirectory()) return 'is not a folder';
  if (platform === 'win32' || uid === null) return null; // Windows: the folder sits in the user's profile; see TERMINAL-CORE.md
  if (st.uid !== uid) return `belongs to another user (uid ${st.uid})`;
  if (st.mode & 0o077) return `can be read or entered by other users (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}

/**
 * Create the folder 0700, or check an existing one: a folder of ours with loose permissions is tightened to 0700;
 * a symlink, something that is not a folder, or a folder of another user is refused. Throws HostError('unsafe').
 */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.() ?? null;
  let st = lstatSync(dir);
  let why = privateDirProblem(st, uid);
  if (why && uid !== null && !st.isSymbolicLink() && st.isDirectory() && st.uid === uid) {
    chmodSync(dir, 0o700); st = lstatSync(dir); why = privateDirProblem(st, uid);
  }
  if (why) throw new HostError(`refusing to use ${dir} for the built-in terminal: it ${why}`, 'unsafe');
}

/** The socket must be a socket of ours before we hand it the token (Unix; a named pipe has no owner to check here). */
export function socketProblem(path: string): string | null {
  if (process.platform === 'win32') return null;
  let st: Stats;
  try { st = lstatSync(path); } catch { return null; } // not there: connect reports it
  if (!st.isSocket()) return 'is not a socket';
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return `belongs to another user (uid ${st.uid})`;
  return null;
}

/** Token check in constant time: both sides are hashed to 32 bytes first, so their lengths never differ. */
export function tokenMatches(given: unknown, want: string): boolean {
  if (typeof given !== 'string' || !want) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}

/** host.json, if there is one. A terminal folder that is not private is refused (HostError 'unsafe'): the token in
 *  it may have been read, or host.json written, by someone else. */
export function readHostInfo(dir: string): HostInfo | null {
  const p = hostPaths(dir).info;
  if (!existsSync(p)) return null;
  const why = privateDirProblem(lstatSync(dir), process.getuid?.() ?? null);
  if (why) throw new HostError(`refusing to use ${dir} for the built-in terminal: it ${why}`, 'unsafe');
  try { return JSON.parse(readFileSync(p, 'utf8')) as HostInfo; } catch { return null; }
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Splits a byte stream into JSON lines, and binary data frames (`dataFrame`) into `{ev: 'data', bytes}`. Works on
 * bytes: a frame's payload may hold any byte, a line is decoded only once it is whole.
 */
export class LineReader {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private on: (msg: any) => void) {}
  push(chunk: Buffer | string): void {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b;
    let at = 0;
    while (at < this.buf.length) {
      if (this.buf[at] === FRAME_DATA) {
        if (this.buf.length - at < 5) break;
        const n = this.buf.readUInt32LE(at + 1);
        if (n > FRAME_MAX) { this.buf = Buffer.alloc(0); return; } // a peer gone mad
        if (this.buf.length - at < 5 + n) break;
        const bytes = new Uint8Array(this.buf.subarray(at + 5, at + 5 + n)); // a copy: the buffer is reused
        at += 5 + n;
        try { this.on({ ev: 'data', bytes }); } catch { /* the listener's own problem */ }
        continue;
      }
      const i = this.buf.indexOf(10, at);
      if (i < 0) break;
      const line = this.buf.toString('utf8', at, i);
      at = i + 1;
      if (!line.trim()) continue;
      try { this.on(JSON.parse(line)); } catch { /* not JSON: ignore */ }
    }
    this.buf = at >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(at);
    if (this.buf.length > FRAME_MAX + 5) this.buf = Buffer.alloc(0); // a peer gone mad
  }
}

/** A host error with the code the host gave ('blocked', 'working', 'no_pane', ...). */
export class HostError extends Error { constructor(msg: string, public code: string) { super(msg); } }

/** One connection to the host: requests by id, replies matched back; events go to onEvent. */
export class HostConnection {
  private seq = 0;
  private waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void; t: ReturnType<typeof setTimeout> }>();
  closed = false;
  /** The host's reply to hello: protocol, version, revision. */
  hello: HostHello | null = null;
  onEvent: (msg: any) => void = () => {};
  onClose: () => void = () => {};

  private constructor(private sock: Socket) {
    const r = new LineReader((m) => {
      if (typeof m?.re === 'number') {
        const w = this.waiting.get(m.re); if (!w) return;
        this.waiting.delete(m.re); clearTimeout(w.t);
        if (m.ok) w.ok(m.result); else w.no(new HostError(m.error ?? 'the terminal host said no', m.code ?? 'error'));
      } else this.onEvent(m);
    });
    sock.on('data', (d) => r.push(d));
    const end = () => {
      if (this.closed) return;
      this.closed = true;
      for (const w of this.waiting.values()) { clearTimeout(w.t); w.no(new HostError('the terminal host closed the connection', 'closed')); }
      this.waiting.clear();
      this.onClose();
    };
    sock.on('close', end); sock.on('error', end);
  }

  /** Connect and say hello with the token. Rejects with the socket error code (ENOENT, ECONNREFUSED) when nobody listens. */
  /** `binary`: ask for a pane's output as binary frames (revision 11; `hello.binary` says whether the host does). */
  static open(path: string, token: string, timeoutMs = 3000, o: { binary?: boolean } = {}): Promise<HostConnection> {
    const bad = socketProblem(path);
    if (bad) return Promise.reject(new HostError(`refusing to connect to ${path}: it ${bad}`, 'unsafe'));
    return new Promise((resolve, reject) => {
      const sock = connect(path);
      const t = setTimeout(() => { sock.destroy(); reject(new HostError('the terminal host did not answer', 'timeout')); }, timeoutMs);
      sock.once('error', (e) => { clearTimeout(t); reject(e); });
      sock.once('connect', async () => {
        clearTimeout(t);
        const c = new HostConnection(sock);
        try {
          const hello = await c.call('hello', { token, protocol: PROTOCOL, ...(o.binary ? { binary: true } : {}) }, timeoutMs);
          c.hello = hello;
          if (hello?.protocol !== PROTOCOL) { c.close(); return reject(new HostError(`the terminal host is an older version (protocol ${hello?.protocol}); run shiftboss terminal stop, then try again`, 'protocol')); }
          resolve(c);
        } catch (e) { c.close(); reject(e); }
      });
    });
  }

  call(op: string, args: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<any> {
    if (this.closed) return Promise.reject(new HostError('the terminal host connection is closed', 'closed'));
    const id = ++this.seq;
    return new Promise((ok, no) => {
      const t = setTimeout(() => { this.waiting.delete(id); no(new HostError(`the terminal host did not answer ${op}`, 'timeout')); }, timeoutMs);
      this.waiting.set(id, { ok, no, t });
      this.sock.write(JSON.stringify({ id, op, ...args }) + '\n');
    });
  }

  /** Fire and forget (attach input, resize). */
  send(op: string, args: Record<string, unknown> = {}): void {
    if (!this.closed) this.sock.write(JSON.stringify({ op, ...args }) + '\n');
  }

  close(): void { this.sock.end(); this.sock.destroy(); }
}
