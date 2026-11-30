// What ShiftBoss needs from the terminal runtime that hosts the Claude Code sessions. The rest of the server talks
// to it only through TerminalDriver (import it from './terminal/driver'); server/terminal/herdr.ts is today's one
// implementation, and the planned built-in terminal core will be the next. Nothing here names a runtime.
import type { PaneInfo, PaneRect, TabInfo } from '../panes';

export type { PaneInfo, PaneRect, TabInfo };

/** One agent (a Claude Code session) as the runtime reports it. Field names follow the runtime's JSON. */
export interface TerminalAgent {
  agent: string;
  agent_status: string; // working | idle | done | blocked | unknown
  agent_session?: { value: string } | null;
  cwd: string;
  focused: boolean;
  pane_id: string;
  tab_id?: string;
  name?: string; // a name given with renameAgent; wins over the terminal title
  terminal_title_stripped?: string;
  workspace_id: string;
  /** Stage 5: the named terminal it runs in (`shiftboss tui --terminal <name>`); none for the main one. */
  terminal?: string;
  /** The built-in terminal's workspace it sits in: its id, the name it shows, and the folder it stands for. */
  space?: { id: string; label: string; folder: string };
}

export interface SpawnAgentOptions {
  name: string;
  cwd: string;
  /** herdr's configured workspace (the built-in terminal does not read it). */
  workspace?: string;
  /** The built-in terminal's workspace asked for: its id (w<n>) or the name it shows. */
  space?: string;
  /** The session (or pane id) that started it: with no workspace asked for and none holding `cwd`, it goes in that one's. */
  from?: string;
  /** Set by the built-in terminal: the folder Claude Code was started in (its workspace's root; see rootStart). */
  startedIn?: string;
  model?: string;
  /** Claude session id to continue (claude --resume) */
  resume?: string;
  /** T-96: the session's own attachments folder (<data dir>/attachments/<name>), given to Claude Code with --add-dir so it reads files the owner sends it without a permission prompt. */
  addDir?: string;
  /** How many sessions share one tab as split panes */
  perTab?: number;
  avoidTabs?: Set<string>;
  /** Open it next to this pane when there is room (a replacement beside its predecessor) */
  beside?: string;
  /** Start it in the built-in terminal or fail: never fall back to herdr (moving a session off herdr). */
  builtinOnly?: boolean;
  /**
   * The tab it lands in, by the name the tab shows: an existing tab with that label (in the workspace of
   * `workspaceLabel` when given), else a new tab with it. '' is a new tab without a name. Sessions given the same
   * label share one tab. Only the built-in terminal reads it (a session moved from the other terminal keeps its tab).
   */
  tabLabel?: string;
  /** The workspace it lands in, by the name the workspace shows; made when there is none. Only the built-in terminal reads it. */
  workspaceLabel?: string;
}

/** A workspace of a runtime that has them, with the name it shows. */
export interface WorkspaceInfo { workspace_id: string; label: string }

export interface SpawnShellOptions {
  /** What the pane and its new tab are called; '' leaves the tab unnamed (it shows its number). */
  label: string;
  cwd: string;
  /** Join this tab (a split). */
  tab?: string;
  /** The size the pane will have where it is shown, so it starts at that size (the view knows it; else the host's default). */
  cols?: number; rows?: number;
  /** A new tab in this workspace (the built-in terminal's own id, w<n>). */
  workspace?: string;
  /** A new tab in a new workspace. With none of the three, the workspace whose folder is `cwd`, made when missing. */
  newWorkspace?: boolean;
  /** A new workspace's own name ('' or none: its folder's). */
  workspaceLabel?: string;
  /** A split from a script: the pane it goes beside ('right') or under ('down'); the view places it there (host revision 13). */
  beside?: string; dir?: 'right' | 'down';
  /** The caller's own variables for the pane (checked by name; ShiftBoss's own always win). */
  env?: Record<string, string>;
}

/** The arranging operations a script may ask of the built-in terminal's host (`arrange`). */
export const ARRANGE_OPS = ['workspace_rename', 'workspace_close', 'workspace_move', 'tab_rename', 'tab_close', 'tab_move', 'rename', 'close', 'show', 'move', 'zoom', 'layout_resize', 'swap', 'clear'] as const;
export type ArrangeOp = (typeof ARRANGE_OPS)[number];
/** The built-in terminal's workspaces, tabs and panes, as its host lists them. */
export interface TerminalLayout { workspaces: any[]; tabs: any[]; panes: any[] }

/** herdr next to the built-in terminal (the default runtime), for moving sessions off it and `shiftboss status`. */
export interface LegacyState { installed: boolean; answering: boolean }

/** Is the runtime installed and answering? For `shiftboss status`, setup and the installer. */
export interface RuntimeCheck { installed: boolean; answering: boolean; agents: number; detail: string }

export interface TerminalDriver {
  /** The runtime's name, for logs and the config only. User-facing text says "the terminal runtime". */
  readonly kind: string;
  check(): Promise<RuntimeCheck>;
  /** Stage 5: the driver of a named terminal, shared by the engine and the API (named-router.ts). */
  namedDriver?(name: string): TerminalDriver;
  /** Something the owner must know about the runtime (e.g. its host is an older build), or null. */
  notice?(): string | null;
  /** Does this pane run in herdr, with the built-in terminal able to take it over? Only the default runtime says yes. */
  legacyPane?(pane: string): boolean;
  /** herdr beside the built-in terminal: installed?, answering? Null when this runtime has no herdr side. */
  legacyState?(): LegacyState | null;
  /**
   * Call `fn` when the terminal's list changes (a pane, its status, a tab): the engine looks then instead of waiting
   * for its next tick. Only a built-in host of revision 11 or newer tells; returns how to stop listening.
   */
  onChange?(fn: () => void): () => void;
  /** Start the terminal again when it has tabs to bring back from before a restart; how many panes. Only the built-in terminal. */
  restore?(): Promise<number>;
  /**
   * Updating the terminal itself (builtin/handover.ts): replace a running host that is older code than this build
   * with a new one, only when that cuts nothing off; otherwise say what it waits for. `busy` is the server's own
   * reason to wait (Engine.busyReason); `mine` the revision to compare with (HOST_REVISION; tests pass a higher one).
   * Only the built-in terminal.
   */
  handOverHost?(o: { busy?: () => string | null; mine?: number; now?: number; apply?: boolean }): Promise<import('./builtin/handover').HandoverResult>;

  // Read
  list(workspace: string): Promise<TerminalAgent[]>;
  /** Only this runtime's own terminal (the built-in one), without the other terminal beside it: one call, no herdr. */
  listOwn?(workspace: string): Promise<TerminalAgent[]>;
  /** The pane's recent screen text (status footer, the Screen view). */
  read(pane: string, lines?: number): Promise<string>;
  panes(workspace?: string): Promise<PaneInfo[]>;
  tabs(workspace?: string): Promise<TabInfo[]>;
  /** The runtime's workspaces with their names, for a runtime that has them (to keep a moved session's workspace). */
  workspaces?(): Promise<WorkspaceInfo[]>;
  layout(pane: string): Promise<PaneRect[]>;

  // Act. None of these may answer a permission prompt: prompt refuses a blocked pane, interrupt and close check first.
  spawnAgent(opts: SpawnAgentOptions): Promise<string>;
  prompt(pane: string, text: string): Promise<void>;
  /** Esc: stops the current turn. Throws PaneBlockedError while the pane waits on a permission prompt. */
  interrupt(pane: string): Promise<void>;
  /** A plain terminal (the person's own shell), not a session: they start Claude Code in it themselves. Only the built-in terminal has it. */
  spawnShell?(opts: SpawnShellOptions): Promise<{ pane_id: string; tab_id: string; workspace_id: string }>;
  /** Bring the pane (and its window) forward. */
  focus(pane: string): Promise<void>;
  /** The pane's visible screen only (no scrollback), for reading the prompt it shows. Only the built-in terminal. */
  screen?(pane: string): Promise<string>;
  /** Can this pane take a person's answer to its prompt (choose)? The built-in terminal's panes, on a host that has it. */
  canChoose?(pane: string): boolean;
  /**
   * Type a person's answer into the prompt the pane shows: option `n` of `expect`, the prompt they answered. The host
   * reads the screen again first and types nothing unless it shows exactly that prompt (it throws, code 'changed').
   * `text`: their words, with a refusal or a question's free-text row only.
   */
  choose?(pane: string, req: ChooseRequest): Promise<ChooseResult>;
  /** Can this pane take a person's answers to Claude's question form (answerForm)? A host of FORM_REVISION or newer. */
  canAnswerForm?(pane: string): boolean;
  /**
   * Type a person's answers to Claude's question form, page by page (server/terminal/form.ts). The host checks every
   * page before every key and stops at the first one that is not as expected (it throws, code 'changed').
   */
  answerForm?(pane: string, req: FormRequest): Promise<FormResult>;
  /** Every workspace, tab and pane of the built-in terminal (scripts); empty while it does not run. Only the built-in terminal. */
  layoutList?(): Promise<TerminalLayout>;
  /** One arranging operation on the built-in terminal (scripts): the host checks it as for the view. Only the built-in terminal. */
  arrange?(op: ArrangeOp, args: Record<string, unknown>): Promise<any>;
  /** Close the pane; the transcript stays. Refuses while it works or waits on a permission prompt. */
  close(pane: string): Promise<void>;

  // Arrange
  renamePane(pane: string, label: string): Promise<void>;
  renameAgent(pane: string, name: string): Promise<void>;
  renameTab(tab: string, label: string): Promise<void>;
  movePane(pane: string, tab: string, target: string, split: 'right' | 'down'): Promise<void>;
  movePaneToNewTab(pane: string, label: string): Promise<string>;
}

/** The pane shows a permission prompt; ShiftBoss must not send it keys. */
export class PaneBlockedError extends Error {
  constructor() { super('It is waiting on a permission prompt: answer it in the terminal'); }
}

/**
 * Prompt text as it may be typed into a pane: line breaks become \n, and every other control character (ESC, a lone
 * CR, Ctrl-C, the C1 range, DEL) is dropped. A prompt is text, never keys: an ESC sequence such as the bracketed-paste
 * end marker (ESC [201~) or a CR inside the text would otherwise let one prompt break out of the paste and press keys
 * (Enter, arrows, a "1") in whatever the pane shows next, a permission prompt included.
 */
export function promptText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** A person's answer to a pane's prompt: the prompt as it was answered (server/terminal/prompt.ts), the option, their words. */
export interface ChooseRequest { expect: Omit<import('../../shared/types').NeedPrompt, 'remote'>; n: number; text?: string }
/** typed: the option's key went in; text: their words went in too. */
export interface ChooseResult { typed: boolean; text: boolean }

/** A person's answers to Claude's question form: the form as it was answered and one answer per question. */
export interface FormRequest { questions: import('../../shared/types').FormQuestion[]; answers: import('../../shared/types').FormAnswer[] }
/** pages: questions answered; sent: the answers were sent (the last page, or "Submit answers"). */
export interface FormResult { pages: number; sent: boolean }

/** What a key-sending action is, for refuseKeys. */
export type KeyAction = 'prompt' | 'interrupt' | 'close';

/**
 * The one rule every driver applies right before it sends keys to a pane: nothing while it waits on a permission
 * prompt (any key could answer it), and no close while it works. Returns the error to throw, or null to go ahead.
 */
export function refuseKeys(status: string | undefined, action: KeyAction): Error | null {
  if (status === 'blocked') return new PaneBlockedError();
  if (action === 'close' && status === 'working') return new Error('it is working');
  return null;
}

/** The runtime itself failed (not running, pane gone): the API answers 502, not 400. */
export class TerminalError extends Error {}

export function nameOf(a: TerminalAgent): string {
  return (a.name || a.terminal_title_stripped || a.pane_id).trim();
}
