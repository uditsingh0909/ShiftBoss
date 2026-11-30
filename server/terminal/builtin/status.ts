// What a Claude Code pane is doing, from two sources: the hook events Claude Code writes to the pane's hook log,
// and the text on its screen. Pure, so every rule is unit tested. Being wrong towards "blocked" is safe (ShiftBoss
// only holds back); being wrong away from it is not, so a permission question on screen always wins.

import { promptOnScreen } from '../prompt';

export type PaneStatus = 'working' | 'idle' | 'done' | 'blocked' | 'unknown';

/** One line of the hook log: the JSON Claude Code passes a hook on stdin. */
export interface HookEvent {
  event: string; session?: string; kind?: string; at: number;
  /** SessionEnd: why (clear, resume, logout, prompt_input_exit, other). */
  reason?: string;
  /** SessionStart: how it began (startup, resume, clear, compact, fork). */
  source?: string;
  /** The folder Claude Code runs in, and the model it says it uses (SessionStart). */
  cwd?: string;
  model?: string;
  /** The claude shim's own lines (shell.ts): the process id Claude Code runs as, or its exit code. */
  pid?: number;
  code?: number;
}

/** Hook events that mean Claude is in a turn. */
const WORKING_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'SubagentStop']);
/** After a working event, trust it this long without "esc to interrupt" on screen (Esc stops a turn silently). */
export const WORKING_GRACE_MS = 20_000;
/** A permission notification counts as blocked this long even before the question is drawn. */
export const NOTIFY_GRACE_MS = 5_000;

// Permission and startup questions. Each pattern is one Claude Code wording; keep them in step with it.
const QUESTION = [
  /Do you want to (?:proceed|make this edit|create|allow|run|overwrite|delete|apply|fetch|use|write)\b/i,
  /\bDo you trust the files in this folder\b/i,
  /\btrust this folder\b/i,
  /\bNo, and tell Claude what to do differently\b/i,
  /\bYes, and don't ask again\b/i,
  /\bWould you like to proceed\?/i,
  /\bEnter to confirm\b.*\bEsc to (?:cancel|exit|go back|skip)\b/i,
  /\bIs this a project you created or one you trust\b/i,
  // Claude's own question with choices (AskUserQuestion): its key hint under the options (one question, or several),
  // and the page that sends the answers to several questions.
  /\bEnter to select\b.*\bEsc to cancel\b/i,
  /\bTab\/Arrow keys to navigate\b/,
  /^\s*Review your answers\s*$/m,
];
/** A numbered choice list starting at "1. Yes" with a second option below: the shape of every permission prompt. */
const CHOICE_YES = /^\s*(?:[❯>›]\s*)?1[.)]\s+Yes\b/m;
const CHOICE_TWO = /^\s*(?:[❯>›]\s*)?2[.)]\s+\S/m;
const STARTUP = [/\bDo you trust the files in this folder\b/i, /\btrust this folder\b/i, /\bone you trust\b/i, /\bSelect login method\b/i, /\bChoose the text style\b/i];

/**
 * Screens Claude Code can show before its input box: first-run setup and sign-in. None is a permission prompt, but
 * a prompt typed into one would pick an option (a theme, a login method, "I accept"), so the pane counts as blocked
 * ("needs you") and ShiftBoss sends it nothing; the owner answers it in the terminal. Only checked while Claude's input
 * box is not on screen and it is not working, so a conversation that mentions these words is not caught.
 */
const STARTUP_SCREENS = [
  /\bChoose the text style\b/i,                         // theme picker (first run)
  /\bSelect login method\b/i,                           // sign-in: subscription or Console
  /\bPaste code here if prompted\b/i,                   // sign-in: waiting for the browser code
  /\bBrowser didn't open\?/i,
  /\bLogin successful\b.*\bPress Enter to continue\b/is,
  /\bSecurity notes:/i,                                  // first-run notes ("Press Enter to continue")
  /\bUse Claude Code's terminal setup\?/i,              // Shift+Enter setup offer
  /\bDetected a custom API key\b/i,                     // "Do you want to use this API key?"
  /\b(?:Consumer )?Terms(?: of Service| and Policies)?\b[\s\S]*\b(?:accept|agree)\b/i, // updated terms to accept
  /\bBypass Permissions mode\b/i,                       // the --dangerously-skip-permissions warning
  /\bYes, I accept\b/i,
  /\bPress Enter to continue\b/i,
  /\bInvalid API key\b.*\/login/is,                     // signed out: asks to /login
];

/**
 * Claude's input row (❯ or >, maybe with placeholder text or a few lines being typed) between two horizontal rules,
 * or inside a box. The rule above it may carry words: a named session shows its name there ("──── monitor ─"), so
 * a rule is a line that STARTS with rule characters, whatever follows on it.
 */
const INPUT_BOX = /^\s*[─━]{8,}[^\n]*\n\s*[❯>][^\n]*(?:\n(?!\s*[─━]{8,})[^\n]*){0,12}\n\s*[─━]{8,}|^\s*│\s*>\s/m;
/**
 * T-102: the same box, every one on the screen, its prompt row never a numbered option ("❯ 1. Yes" is a dialog's
 * row, not the input box), with the line it ends on.
 */
const INPUT_BOX_ALL = /^\s*[─━]{8,}[^\n]*\n\s*[❯>](?!\s*[1-9][.)])[^\n]*(?:\n(?!\s*[─━]{8,})[^\n]*){0,12}\n\s*[─━]{8,}[^\n]*|^\s*│\s*>\s[^\n]*/gm;
const INPUT_HINT_ALL = /^[^\n]*(?:\? for shortcuts|\(shift\+tab to cycle\)|\besc to undo\b)[^\n]*/gim;

/**
 * T-102: what a question could be in. Claude Code draws a permission prompt or its own question in place of its input
 * box, never beside it, so while the input box is on screen only what is drawn below the last one (its hints) is read
 * for a question: a reply above it that lists "1. Yes / 2. No" or asks "Do you want to proceed?" is conversation, not
 * a prompt waiting on the person. Without an input box, the whole screen is read, as before.
 */
export function questionArea(screen: string): string {
  let end = -1;
  for (const re of [INPUT_BOX_ALL, INPUT_HINT_ALL]) {
    re.lastIndex = 0;
    for (let m = re.exec(screen); m; m = re.exec(screen)) { end = Math.max(end, m.index + m[0].length); if (!m[0].length) re.lastIndex++; }
  }
  return end < 0 ? screen : screen.slice(end);
}
/** Hints Claude Code prints under its input box. Any of them means the box is there, whatever the status line says. */
const INPUT_HINT = /\? for shortcuts|\(shift\+tab to cycle\)|\besc to undo\b/i;

/**
 * Stage 6: `hold`: a screen of Claude Code's own that says nothing about whether it works (the transcript viewer, the
 * model picker): the state stays what it was.
 */
export interface ScreenSignals { question: boolean; startup: boolean; working: boolean; ready: boolean; hold?: boolean }

/** Stage 6: Claude Code waits for agents or tasks it started in the background: it is still working. */
const BACKGROUND_WORK = /\bWaiting for \d+ background (?:agents?|tasks?)\b/i;
/** Stage 6: Claude Code's own screens that leave the state as it was. */
const HOLD_SCREENS = [/\bShowing detailed transcript\b/i, /^\s*Select model\b/im];
/**
 * Stage 6: the window title Claude Code sets. While it works it animates a spinner of Braille dots in front of the
 * title; idle, it shows ✳. A spinner there is a sign of work even before "esc to interrupt" is drawn.
 */
export const titleWorking = (title: string | undefined): boolean => !!title && /^[\u2800-\u28ff]/.test(title.trimStart());

/** Read the visible screen (not old scrollback: a question answered long ago must not count), and the window's title. */
export function screenSignals(screen: string, title?: string): ScreenSignals {
  const hold = HOLD_SCREENS.some((re) => re.test(screen));
  const working = /\besc to interrupt\b/i.test(screen) || BACKGROUND_WORK.test(screen) || (!hold && titleWorking(title));
  const inputBox = INPUT_HINT.test(screen) || INPUT_BOX.test(screen);
  const setup = !inputBox && !working && STARTUP_SCREENS.some((re) => re.test(screen));
  const area = inputBox ? questionArea(screen) : screen;
  const question = QUESTION.some((re) => re.test(area)) || (CHOICE_YES.test(area) && CHOICE_TWO.test(area)) || setup
    || promptOnScreen(area);
  return {
    question,
    startup: setup || (!inputBox && STARTUP.some((re) => re.test(screen))),
    working,
    // Claude's input box: the "? for shortcuts" hint, or a prompt row between two rules.
    ready: !question && inputBox,
    ...(hold ? { hold: true } : {}),
  };
}

/** Parse new text of a hook log into events; bad lines (a partial write) are skipped. */
export function parseHookLines(text: string, now = Date.now()): HookEvent[] {
  const out: HookEvent[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const j = JSON.parse(t);
      if (typeof j?.hook_event_name !== 'string') continue;
      const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);
      const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 2 ** 31 ? v : undefined);
      out.push({ event: j.hook_event_name, session: typeof j.session_id === 'string' ? j.session_id : undefined,
        kind: typeof j.notification_type === 'string' ? j.notification_type : (typeof j.message === 'string' && /permission/i.test(j.message) ? 'permission_prompt' : undefined), at: now,
        reason: str(j.reason, 40), source: str(j.source, 40), cwd: str(j.cwd, 4096), model: str(j.model, 100), pid: int(j.pid), code: int(j.code) });
    } catch { /* a line cut in half */ }
  }
  return out;
}

export interface StatusInput {
  screen: string;
  /**
   * The screen already read (`screenSignals(screen)`, and whether it is blank): the host keeps them per pane until the
   * pane prints again, so a status asked for many times costs the screen's regular expressions once. `screen` is not
   * read when they are given.
   */
  read?: { signals: ScreenSignals; blank: boolean };
  last?: HookEvent | null;
  /** When the owner last looked at the pane (focus or attach): a finished turn seen since is idle, not done. */
  seenAt: number;
  now: number;
  /** When Esc last reached the pane (server interrupt or the owner's keyboard). Esc ends a turn without a Stop event. */
  escAt?: number;
}

/**
 * Does this SessionEnd mean Claude Code itself is gone? After /clear, or after picking another conversation with
 * /resume, the program stays and a SessionStart follows with the next session id; every other reason is the end.
 */
export function sessionOver(e: Pick<HookEvent, 'event' | 'reason'>): boolean {
  return e.event === 'SessionEnd' && e.reason !== 'clear' && e.reason !== 'resume';
}

/** The screen as paneStatus reads it: its signals, and whether nothing is on it. */
export function readScreen(screen: string, title?: string): { signals: ScreenSignals; blank: boolean } {
  return { signals: screenSignals(screen, title), blank: !screen.trim() };
}

/** Stage 6: working turns idle only after it has not been seen working for this long (3 looks 100 ms apart). */
export const IDLE_HOLD_MS = 300;

/** What the host remembers of a pane's status between two reads (stage 6). */
export interface StatusMemory { last?: PaneStatus; workingAt?: number; finishedAt?: number }

/**
 * Stage 6: the status as the other app settles it, over one read (`paneStatus`) and what was remembered: a screen of
 * Claude Code's own that says nothing (`hold`) keeps the state; working turns idle only after IDLE_HOLD_MS without
 * work; a turn that ended (working, then idle) while nobody looked (`looked` false) is done until the pane is seen
 * (`seenAt`), also when no Stop hook came (a pane known from its screen only). Blocked always wins. Pure: returns the
 * memory to keep.
 */
export function settleStatus(raw: PaneStatus, i: { now: number; seenAt: number; looked: boolean; hold?: boolean }, mem: StatusMemory): { status: PaneStatus; mem: StatusMemory } {
  const m = { ...mem };
  if (raw === 'blocked') { m.last = raw; m.finishedAt = undefined; return { status: raw, mem: m }; }
  if (i.hold && m.last) return { status: m.last, mem: m };
  if (raw === 'working') { m.workingAt = i.now; m.last = raw; m.finishedAt = undefined; return { status: raw, mem: m }; }
  if ((raw === 'idle' || raw === 'done') && m.last === 'working' && m.workingAt !== undefined && i.now - m.workingAt < IDLE_HOLD_MS) return { status: 'working', mem: m };
  if (raw === 'idle' && m.last === 'working' && !i.looked) m.finishedAt = i.now;
  const status: PaneStatus = raw === 'idle' && m.finishedAt !== undefined && m.finishedAt > i.seenAt ? 'done' : raw;
  if (status !== 'done') m.finishedAt = raw === 'idle' && m.finishedAt !== undefined && m.finishedAt > i.seenAt ? m.finishedAt : undefined;
  m.last = status;
  return { status, mem: m };
}

export function paneStatus(i: StatusInput): PaneStatus {
  const r = i.read ?? readScreen(i.screen);
  const s = r.signals;
  if (s.question) return 'blocked';
  const last = i.last;
  if (last?.event === 'Notification' && last.kind === 'permission_prompt' && i.now - last.at < NOTIFY_GRACE_MS) return 'blocked';
  if (s.working) return 'working';
  // The grace covers the moments before the spinner draws. An Esc after the working event ended that turn, and the
  // spinner is gone, so the pane is not working any more.
  const escaped = !!last && i.escAt != null && i.escAt >= last.at;
  if (last && WORKING_EVENTS.has(last.event) && i.now - last.at < WORKING_GRACE_MS && !escaped) return 'working';
  if (last?.event === 'Stop' && last.at > i.seenAt) return 'done';
  if (r.blank && !last) return 'unknown';
  return 'idle';
}
