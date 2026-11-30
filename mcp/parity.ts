// The CLI and the MCP server offer the same actions: every `shiftboss` command (cli/completion.ts COMMANDS, the one
// table of commands) next to the MCP tool(s) that do the same over the same API route, or why it has none. Both are
// thin clients of the local HTTP API, so the owner and lead checks live in the server and are the same for both.
// test/parity.test.ts fails when a command or a tool is missing here: add the other side, or say why it cannot be.

export interface Parity {
  /** `cmd` or `cmd sub`, as typed after `shiftboss`. A bare `cmd` with subs is its form without a sub (e.g. `promise "<said>"`). */
  cli: string;
  /** The MCP tools that do the same; empty when it is not one (then `why`). */
  mcp: string[];
  why?: string;
}

const LOCAL = "runs on the owner's own computer and terminal (a process, a file, a keyboard), not through the HTTP API";

export const PARITY: Parity[] = [
  // ----- on this computer: the program itself, not actions a session takes -----
  { cli: 'help', mcp: [], why: 'the tool list is the MCP help' },
  { cli: 'version', mcp: ['status_get'] },
  { cli: 'status', mcp: ['status_get'] },
  { cli: 'update', mcp: ['update_check'] },
  { cli: 'tui', mcp: [], why: "the owner's full-screen terminal" }, { cli: 'attach', mcp: [], why: "the owner's keyboard into a pane" },
  { cli: 'terminals', mcp: ['terminal_layout'] },
  { cli: 'terminal ls', mcp: ['terminal_layout'] },
  { cli: 'terminal stop', mcp: [], why: 'ends every session in the terminal: the owner, at their terminal' },
  { cli: 'terminal delete', mcp: [], why: "removes a named terminal's files: the owner, at their terminal" },
  { cli: 'terminal update', mcp: ['terminal_update_status'], why: 'updating now (--now) is the owner\'s from their own shell; a session cannot update the terminal it runs in' },
  { cli: 'terminal check', mcp: [], why: `${LOCAL} (a real run in a throwaway folder)` },
  { cli: 'terminal speed', mcp: [], why: `${LOCAL} (a self-test)` },
  { cli: 'terminal move', mcp: ['terminal_move'] },
  { cli: 'terminal help', mcp: [], why: 'help text' },
  { cli: 'config check', mcp: [], why: `${LOCAL} (reads shiftboss.config.json)` }, { cli: 'config path', mcp: [], why: LOCAL }, { cli: 'config default', mcp: [], why: LOCAL },
  { cli: 'completion bash', mcp: [], why: 'a shell script' }, { cli: 'completion zsh', mcp: [], why: 'a shell script' },
  { cli: 'completion fish', mcp: [], why: 'a shell script' }, { cli: 'completion powershell', mcp: [], why: 'a shell script' },

  // ----- what sessions report -----
  { cli: 'task add', mcp: ['task_add'] }, { cli: 'task stage', mcp: ['task_stage'] }, { cli: 'task assign', mcp: ['task_assign'] },
  { cli: 'task new-session', mcp: ['task_new_session'] }, { cli: 'task note', mcp: ['task_note'] }, { cli: 'task link', mcp: ['task_update'] },
  { cli: 'task show', mcp: ['task_get'] }, { cli: 'task update', mcp: ['task_update'] }, { cli: 'task send', mcp: ['task_send'] },
  { cli: 'tasks', mcp: ['tasks_list', 'my_tasks'] },
  { cli: 'slack', mcp: ['slack_draft'] }, { cli: 'slack sent', mcp: ['slack_sent'] }, { cli: 'slack approve', mcp: ['slack_approve'] },
  { cli: 'promise', mcp: ['promise_add'] }, { cli: 'promise list', mcp: ['promises_list'] },
  { cli: 'promise state', mcp: ['promise_update'] }, { cli: 'promise link', mcp: ['promise_update'] },
  { cli: 'need', mcp: ['ask_owner'] }, { cli: 'needs', mcp: ['needs_list'] },
  { cli: 'need answer', mcp: ['need_answer'] }, { cli: 'need undo', mcp: ['need_undo'] },
  { cli: 'intake', mcp: ['intake_log'] }, { cli: 'intake begin', mcp: ['intake_begin'] }, { cli: 'intake checkpoint', mcp: ['intake_checkpoint'] },
  { cli: 'intake pause', mcp: ['intake_pause'] }, { cli: 'intake resume', mcp: ['intake_pause'] }, { cli: 'intake run', mcp: ['intake_run'] },
  { cli: 'intake resolve', mcp: ['thread_dismiss'] },
  { cli: 'audit', mcp: ['audit_log'] }, { cli: 'audit correct', mcp: ['audit_log'] },
  { cli: 'decide', mcp: ['decide'] }, { cli: 'import', mcp: ['tasks_import'] },
  { cli: 'monitor add', mcp: ['monitor_add'] }, { cli: 'monitor list', mcp: ['monitor_list'] }, { cli: 'monitor report', mcp: ['monitor_report'] },
  { cli: 'monitor pause', mcp: ['monitor_update'] }, { cli: 'monitor resume', mcp: ['monitor_update'] }, { cli: 'monitor stop', mcp: ['monitor_update'] },
  { cli: 'monitor check', mcp: ['monitor_update'] }, { cli: 'monitor resolve', mcp: ['monitor_update'] }, { cli: 'monitor note', mcp: ['monitor_update'] },
  { cli: 'monitor edit', mcp: ['monitor_update'] },
  { cli: 'instructions', mcp: ['owner_instructions'] }, { cli: 'instructions add', mcp: ['instructions_update'] },
  { cli: 'instructions set', mcp: ['instructions_update'] }, { cli: 'instructions undo', mcp: ['instructions_update'] },

  // ----- setup -----
  { cli: 'setup status', mcp: ['setup_status'] }, { cli: 'setup lead', mcp: ['setup_lead'] }, { cli: 'setup ask', mcp: ['onboarding_ask'] },
  { cli: 'setup backfill', mcp: ['onboarding_backfill'] }, { cli: 'setup done', mcp: ['onboarding_done'] },

  // ----- sessions -----
  { cli: 'sessions', mcp: ['sessions_list'] },
  { cli: 'session prompt', mcp: ['session_prompt'] }, { cli: 'session wait', mcp: ['session_wait'] }, { cli: 'session get', mcp: ['session_get'] },
  { cli: 'session interrupt', mcp: ['session_interrupt'] }, { cli: 'session screen', mcp: ['session_screen'] }, { cli: 'session lane', mcp: ['session_lane'] },
  { cli: 'session tidy', mcp: ['herdr_tidy'] }, { cli: 'session spawn', mcp: ['session_spawn'] }, { cli: 'session spawn-many', mcp: ['session_spawn_many'] },
  { cli: 'session replace', mcp: ['session_replace'] }, { cli: 'session replacements', mcp: ['replacements_list'] },
  { cli: 'session outside', mcp: ['outside_sessions'] }, { cli: 'session bring-in', mcp: ['session_bring_in'] },
  { cli: 'session cancel-replace', mcp: ['replacement_cancel'] }, { cli: 'session hold-replace', mcp: ['replacement_cancel'] },
  { cli: 'session dismiss-replace', mcp: ['replacement_cancel'] },
  { cli: 'prompt', mcp: ['session_prompt'] }, { cli: 'wait', mcp: ['session_wait'] },
  { cli: 'events', mcp: [], why: 'a stream until stopped; an MCP call returns once (session_wait waits for one thing)' },

  // ----- the owner's decisions and settings -----
  { cli: 'approvals', mcp: ['needs_list'] }, { cli: 'approve', mcp: ['approval_decide'] }, { cli: 'reject', mcp: ['approval_decide'] },
  { cli: 'mode', mcp: ['mode_set', 'settings_get'] },
  { cli: 'mode dry', mcp: ['mode_set'] }, { cli: 'mode ask', mcp: ['mode_set'] }, { cli: 'mode safe', mcp: ['mode_set'] }, { cli: 'mode auto', mcp: ['mode_set'] },
  { cli: 'settings', mcp: ['settings_get'] }, { cli: 'settings set', mcp: ['settings_set'] },
  { cli: 'bot status', mcp: ['slack_bot'] }, { cli: 'bot manifest', mcp: ['slack_bot'] }, { cli: 'bot test', mcp: ['slack_bot'] },
  { cli: 'bot dm', mcp: ['slack_bot'] }, { cli: 'bot channel', mcp: ['slack_bot'] }, { cli: 'bot send', mcp: ['slack_bot'] }, { cli: 'bot disconnect', mcp: ['slack_bot'] },
  { cli: 'bot connect', mcp: [], why: 'the owner types the bot token themselves; it never passes through a session' },
  { cli: 'report', mcp: ['report_get'] }, { cli: 'report plain', mcp: ['report_get'] }, { cli: 'report team', mcp: ['report_get'] }, { cli: 'report me', mcp: ['report_get'] },
  { cli: 'health', mcp: ['health_get'] }, { cli: 'api schema', mcp: ['api_schema'] },

  // ----- the built-in terminal from a script (the owner's) -----
  ...['list', 'create', 'rename', 'move', 'close', 'help'].map((v) => ({ cli: `workspace ${v}`, mcp: v === 'list' ? ['terminal_layout'] : v === 'help' ? [] : ['terminal_arrange'], ...(v === 'help' ? { why: 'help text' } : {}) })),
  ...['list', 'create', 'rename', 'move', 'close', 'layout'].map((v) => ({ cli: `tab ${v}`, mcp: v === 'list' ? ['terminal_layout'] : ['terminal_arrange'] })),
  ...['list', 'split', 'focus', 'read', 'rename', 'move', 'close', 'zoom', 'resize', 'swap', 'neighbour', 'process', 'clear'].map((v) => ({ cli: `pane ${v}`, mcp: v === 'list' ? ['terminal_layout'] : ['terminal_arrange'] })),
  { cli: 'worktree list', mcp: ['worktree'] }, { cli: 'worktree create', mcp: ['worktree'] }, { cli: 'worktree open', mcp: ['worktree'] },
  { cli: 'worktree remove', mcp: ['worktree'], why: 'a forced remove (throws away changes not committed) is asked twice at the owner\'s terminal; the tool removes only a clean worktree' },
];
