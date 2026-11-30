# The built-in terminal core

ShiftBoss runs Claude Code sessions in terminals it does not own today: the terminal runtime it drives through a
command line (see `server/terminal/herdr.ts`). This document records why ShiftBoss gets a terminal core of its own,
how it is built, and what is still missing before it can be the default.

Status: **the default** from 0.2.0 on Linux, and on Windows and macOS when herdr is not installed. Where herdr is
installed on Windows or macOS it stays the runtime until the built-in terminal has had a real run there
(`BUILTIN_VERIFIED` in `server/terminal/driver.ts`; add the platform once the checklist below passes). `"terminal"` in `shiftboss.config.json` (or
`SHIFTBOSS_TERMINAL`) picks the runtime:

| Value | New sessions | Sessions already running in herdr |
|---|---|---|
| unset / `auto` (default) | the built-in terminal; herdr only if the built-in one cannot start here | listed, readable and controllable until they end |
| `herdr` | herdr, exactly as before 0.2 | as before |
| `builtin` | the built-in terminal | not shown |

The default is `CombinedDriver` (`server/terminal/combined.ts`). Ids tell the two runtimes apart (the built-in
terminal's are `p<n>` / `t<n>`, herdr's carry a workspace, `w5:p1`), so each prompt, Esc, close, focus and rename
goes to the runtime that owns the pane, and each runtime applies its own guard. Listing never starts a host: a
computer that only has herdr sessions gets a host with its first new session. A herdr that is not running is
skipped quietly and asked again after 30 s. A session cannot be moved between the two runtimes; Tidy reports such a
move as failed and leaves the session where it is.

**Fallback.** When the built-in terminal cannot start (a build without pseudo-terminals, a host that does not come
up within 8 s, an unsafe terminal folder), new sessions start in herdr if it is installed; the owner is told once
in the feed (`notice`), and the built-in terminal is tried again after 5 minutes. With no herdr either, starting a
session fails with that reason; the server keeps running. A question at startup or a missing `claude` is not a
terminal failure and never falls back.

## Moving off herdr

Sessions running in herdr can be moved into the built-in terminal (`shiftboss terminal move`, the dashboard,
the `terminal_move` tool, or by itself with `autoMoveFromHerdr`; README → "Moving off herdr" has the user side).
The rules are in `server/move.ts`, the steps in `Engine.moveOne`:

1. **Only when nothing can be cut off.** Idle or done; not working, not `blocked` (a permission prompt or any
   question), no scheduled job (`CronCreate`), no background Bash or agent started in the last 30 minutes, not
   being replaced or moved, nothing ShiftBoss is about to type into it (an answer, a brief, a monitor check), and its
   Claude session id and transcript known. The herdr pane's status is read again, live, right before starting.
2. **Start it here, only here.** `claude --resume <session id>` in the folder the session started in (the first
   `cwd` in its transcript: `--resume` looks a session up by that folder), the same model, `builtinOnly` so
   `CombinedDriver` never falls back to herdr, under a temporary name `<name>-moving`.
   **It keeps its place.** The engine reads what the session's tab and workspace are called in herdr
   (`TerminalDriver.tabs`, `workspaces`) and passes them on (`tabLabel`, `workspaceLabel` in
   `SpawnAgentOptions`); the built-in driver puts the session into the workspace that shows that name and the tab
   that shows that name there, and makes them when they are missing (`placeByLabels`; a new workspace is named by
   hand only when its folder's name would not give that name). Sessions that shared a workspace and a tab in herdr
   share them here. A tab without a name is shared through the session that moved from it before (`beside`). The
   reply of `herdr workspace list` is read the way `tab list` is (`result.workspaces`, `workspace_id`, `label`);
   herdr was not run to check that, so a reply of another shape gives no workspace name and the session lands in
   the workspace of its folder, with its tab's name.
3. **Confirm.** The new pane must be ready, not blocked, and report the same Claude session id (from the
   SessionStart hook) for 0.5 s (`MOVE_STEADY_MS`, looked at every 250 ms; it was 1.5 s), within 20 s. A different
   id, a question or a timeout fails the move. Only ShiftBoss's own terminal is asked while it waits
   (`TerminalDriver.listOwn`): the herdr pane is read again in step 4 anyway.
4. **Close the herdr pane** after reading its status once more; `HerdrDriver.close` refuses a working or blocked
   pane itself. The old process is idle, so nothing it would write is lost.
5. **Rename** the new pane to the session's name. Everything ShiftBoss keeps per session is keyed by the name (tasks,
   `session_meta`, needs, the lead setting through `resolveLead`, the monitor session), so nothing is copied.

Any failure after step 2 closes the new pane (idle, so `close` is allowed) and leaves the herdr pane untouched. A
new pane that stops at a question is never answered or closed with keys; the result says so, and the owner
attaches. Panes of the built-in terminal never inherit herdr's `HERDR_*` variables: herdr's Claude Code hook would
otherwise report every new session as the session of the herdr pane ShiftBoss was started from.

**Several at once.** Up to three sessions move at the same time (`MOVE_AT_ONCE`): starting each copy stays one at
a time (the tab a copy joins depends on the copies started before it, and a second session from the same unnamed
tab goes beside the first as soon as that one has started), the wait for Claude Code to come up and the rest run
side by side, so a batch takes about as long as its slowest session. The herdr side is listed once per session
before the move (both checks of step 1 read the same list) and once before closing; its tabs and workspaces are
read once for the batch. In the engine's test four sessions moved in 1.6 s, where one after another took more than
5 s. Every check stays: nothing starts in herdr, the new copy is confirmed before the herdr pane closes, a failure
closes the copy, and an update waits while moves run.

When herdr has no sessions left, `shiftboss status` says it is no longer used and how to uninstall it.

## What the engine needs

Everything goes through `TerminalDriver` (`server/terminal/types.ts`):

- list the Claude Code panes with a stable id, a name, the working folder, the Claude session id and a status
  (`working`, `idle`, `done`, `blocked`);
- start `claude` (with `--model` / `--resume`) in a folder and wait until it takes input;
- type a prompt and press Enter, press Esc, close a pane;
- read the screen and recent scrollback as text (the Screen view and the status footer);
- rename panes, sessions and tabs, group panes into tabs, focus a pane;
- refuse every key while a pane waits on a permission prompt, except `choose` (host revision 6): the owner's own
  answer to that prompt, from Needs you or the ShiftBoss app. The host reads the screen again with
  `server/terminal/prompt.ts` and types the option's digit (no Enter) only if the screen shows exactly the prompt
  that was answered (same question, detail and options, read with confidence, one choice); otherwise nothing
  (code `changed`). Words go with a "No" only once Claude waits for input, as a guarded prompt, or into a
  question's free-text row followed by Enter. A host older than revision 6 has no `choose`: its prompts are
  answered in the terminal until it is restarted. Every prompt shape and the keys for it: "Prompt shapes" below.

## Options considered

The runtime's source is public: `herdrdev/herdr` (the TUI), `herdrdev/herdr-core` (the headless core, `hc`) and
`herdrdev/herdr-app`, all **Apache-2.0**, all **Rust**. The core embeds a VT emulator built from Ghostty
(`vendor/ghostty`, a git submodule, Zig, MIT).

**(a) Fork and vendor the core.** Licence-wise fine: Apache-2.0 allows it with the LICENSE and NOTICE kept, changed
files marked, and the name and logo not used. But it is a second program in Rust plus Zig. ShiftBoss ships as one
`bun build --compile` binary for five targets; a fork means a Rust and Zig toolchain in the release workflow, a
second binary to download, sign and update, a second updater, and following upstream's fixes forever. The owner
would have "our own herdr" in name only: a separate program we do not otherwise touch.

**(b) TypeScript on Bun, from scratch.** Bun 1.3.5+ has pseudo-terminals built in (`Bun.Terminal`, the `terminal`
option of `Bun.spawn`): openpty on Linux and macOS, ConPTY on Windows. What is left is small and ours: a host
process that owns the terminals, a socket protocol, a text-only screen model (no rendering), and the status rules.
All of it compiles into the same `shiftboss` binary.

**(c) Hybrid** (our host, upstream's VT emulator through FFI) brings back the native toolchain for the one part that
is easiest to write.

## Decision: (b), written from scratch in TypeScript

- **One binary, nothing to install.** The host is the `shiftboss` binary itself, started as
  `shiftboss __terminal-host`. No Rust, Zig, node-pty or native add-on.
- **No licence questions.** No upstream code is copied, so there is no NOTICE to carry and no name to avoid. The only
  things taken from the runtime are ideas that are not copyrightable: a detach key, read-without-attach.
- **Only what the engine uses.** The host draws nothing: ShiftBoss's web UI is the overview, `shiftboss attach <name>`
  looks at and types into one session, and `shiftboss tui` (added later, a client like the other two; see "The TUI")
  shows them all in one terminal.

## How it works

```
shiftboss server ──(BuiltinDriver)──┐
shiftboss attach ───────────────────┼── local socket ── terminal host ── pty ── claude
shiftboss tui ──────────────────────┤    (token)        (detached)
shiftboss terminal ls ──────────────┘
```

- **The host** (`server/terminal/builtin/host.ts`) is a detached process (own process group, stdio to
  `terminal/host.log`). It owns every pty, so sessions keep running when the server restarts, crashes or updates.
  The server starts it on first use and reconnects to it afterwards. `shiftboss terminal stop` ends it; its tabs
  come back with the next host (see "Coming back after a restart").
- **The socket** is a Unix socket in `<data dir>/terminal/` or, on Windows, a named pipe. Every connection must
  first send the token from `terminal/host.json`. Messages are JSON lines. See Safety for how the folder, the
  socket, the pipe and the token are protected.
- **The screen** (`vt.ts`) is a headless VT parser: cursor movement, erase, scroll regions, the alternate screen,
  wide characters and 5000 lines of scrollback (text only). The visible cells keep their colours and styles (revision
  9), so attach replays the screen in colour (revision 11, `repaint`). It answers cursor-position and device-attribute
  queries so TUIs that ask do not hang. Attach then streams the raw bytes (`shiftboss tui` feeds them to an emulator
  of its own).
- **Status** (`status.ts`) comes from two sources:
  1. **Claude Code hooks.** Each session starts with `--settings <terminal/claude-hooks.json>`, which adds hooks for
     SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, PreCompact and SessionEnd (the
     names were checked against Claude Code 2.1.332). The hook command only appends
     the hook's JSON to a per-pane log (`{ cat; echo; } >> "$SHIFTBOSS_HOOK_LOG"`). It prints nothing, so it can never
     allow, deny or change anything. This also gives the Claude session id, which the engine needs for transcripts
     (new sessions also get `--session-id`, so the id is known even if hooks do not run).
  2. **The screen.** A permission question ("Do you want to proceed?", a numbered `1. Yes` list, the folder-trust
     question) means `blocked`; "esc to interrupt" means `working`.

  Blocked wins over everything; the screen is checked at the moment a key would be written.
- **Claude Code started by hand.** A tab is a plain terminal: the person's shell (`agent: 'shell'`). When they type
  `claude` in it, the pane becomes a session (`agent: 'claude'`) for as long as Claude Code runs, and a plain
  terminal again afterwards. See "A session started by hand" below.
- **Environment.** A pane gets the host's environment minus the markers of a running Claude Code session
  (`PARENT_SESSION_VARS` in `host.ts`). Without that, a ShiftBoss started from inside Claude Code (as setup does)
  would start sessions that think they are its children: no transcript and a different session id.
- **Workspaces, tabs and panes.** Every pane belongs to a tab and every tab to a workspace; they are groups, not
  windows. Ids are `p<n>`, `t<n>` and `w<n>`, unique for the life of the host (and kept across a restart, see
  "Coming back after a restart"). See "Workspaces" below.
- **Focus** marks the pane seen and opens a terminal window running `shiftboss attach <pane>` when a desktop is
  available and nobody is attached yet. Set `SHIFTBOSS_TERMINAL_WINDOW=0` to never open windows.

## Workspaces

A workspace is a group of tabs named after a folder, as in the terminal app people come from. The rules are pure
(`workspaces.ts`); the host keeps the state.

- **Its name** is the person's own when they gave one (`workspace_rename`; `custom: true`), else the last part of
  the folder its first pane is in now (the first pane of its first tab). It follows that pane: after `cd` the
  workspace is called after the new folder. `workspace_rename` with `''` goes back to the folder's name.
- **Where a pane's shell is now** (`cwd_now`): Linux reads `/proc/<pid>/cwd` once a second; macOS asks
  `lsof -a -p <pid> -d cwd -Fn` every three seconds without waiting for it (not run on a Mac yet); Windows has no
  cheap way, so `cwd_now` is the folder the pane started in. While Claude Code runs in a plain terminal the folder
  from its SessionStart hook stands in where the shell's is not known. A pane whose program is Claude Code itself is
  not followed: `cwd_now` is its start folder.
- **`list`** returns `workspaces: [{ workspace_id, number, label, custom, folder, focused }]` in order (`label`
  ready to show, `folder` the folder it stands for), `tabs: [{ tab_id, workspace_id, number, label, pane_count,
  focused }]` (`number` counts within the workspace; `label` is `''` for a tab nobody named) and panes with
  `workspace_id`, `cwd`, `cwd_now`, `kind` (how it started: `shell` or `claude`) and `model`.
- **`spawn`** takes `tab` (join it), `workspace` (a new tab in it), `new_workspace: true` (optional
  `workspace_label`, the person's name for it), or `workspace_label` alone (the workspace that shows that name, made
  when there is none: where a session moved from the other terminal lands). With none of them the pane goes to the
  first workspace whose folder is the pane's folder, and a new workspace when there is none: a session ShiftBoss
  starts by itself appears under its folder. `tab_label` names a new tab (`''`: no name, it shows its number); a
  caller that does not send it gets the tab named after the pane, as before revision 5, so a session ShiftBoss
  starts still names its tab.
- **`tab_close { tab, force? }` and `workspace_close { workspace, force? }`** end every pane inside. They are
  refused while a Claude Code session inside is working or waiting on a question, and the error names it
  ("web is waiting on a question; closing would end it", code `working` or `blocked`); `force` closes anyway. A
  plain terminal never holds a close back. Closing ends processes and sends no key. Only the full-screen view (the
  owner) calls them; the server has no route to them.
- **`move`** takes `tab`, or for a new tab `workspace`, `new_workspace` (+ `workspace_label`), else the pane's own
  workspace. Empty tabs and workspaces go away; numbers are counted again.
- **The engine still sees one workspace.** `BuiltinDriver` reports `workspace_id: 'local'` for every pane and tab
  and numbers tabs across workspaces, because the engine groups Tidy and tab names by that id and herdr's own ids
  are `w<n>` too. Two rules keep the engine out of the person's way: a new session shares a tab (Sessions per tab)
  only inside its folder's workspace (`tabsOfFolder`), and a plain terminal counts as "someone's shell" for the tab
  rules even while Claude Code runs in it (`paneAgentForTabs`), so ShiftBoss never renames, fills or tidies that tab.
  Tidy can still move a ShiftBoss-started session into a tab of another workspace.
- **The local API**: `POST /api/terminal/shell { name?, cwd?, tab?, workspace?, newWorkspace? }` answers
  `{ pane_id, tab_id, workspace_id }`. With none of the three it is the workspace whose folder is `cwd`.

## Coming back after a restart

After the computer restarts, every workspace, tab and pane is there again, and the Claude Code sessions that were
running resume their conversations. Scrollback is not kept. The rules are in `layout.ts`.

- **`<terminal dir>/layout.json`** (mode 600, written to a temporary file, synced and renamed, so it is whole or
  not there): the workspaces in order with the person's own names, the tabs in order with their workspace and
  label, and for each pane its id, tab, label, name, the folder its shell is in, how it was started (`shell` or
  `claude`), the Claude Code session id when one runs in it, and the model when known. `last` holds the highest
  ids ever given out, so a closed pane's id is not used again.
- **When it is written.** One second after any change (several changes, one write): a pane started, renamed,
  moved, a tab or workspace renamed, a `cd`, a session started by hand. A pane or a session that is **gone** leaves
  the file only five seconds after it went (`LAYOUT_LOSS_GRACE_MS`): when the computer shuts down, the sessions and
  the host are ended at the same moment, and what ended then must not be forgotten. A pane the person closed, or
  whose shell exited, is removed; a Claude Code the person left is no longer resumed.
- **When the host stops**, the file is left as it is. On a signal (shutdown, the service stopping) nothing more is
  written at all. `shiftboss terminal stop --force` writes it one last time, ends the sessions, and says that the
  tabs come back; `--forget` deletes it instead. A killed or crashed host has written nothing since its last save.
- **A starting host** that finds a layout with panes makes the same workspaces, tabs and panes with the same ids,
  each pane the person's shell in its folder (the home folder when the folder is gone), and sets its counters past
  every id. Into each pane that had a session it types `claude --resume <id>` (plus `--model <m>` when known) and
  Enter, once the shell has drawn its prompt (quiet for 0.4 s, at most 8 s); since revision 15 every shell gets
  ready at the same time and the lines go 100 ms apart ("Restore pace" in Stage 6). A pane ShiftBoss started as Claude Code comes back the same way, a shell and then the line, so
  the tab stays if Claude Code exits. Through the shim the resumed Claude Code reports in, and the pane is the
  same session under the same name. A session whose folder is gone is not resumed (Claude Code finds a
  conversation by its folder), but kept for when the folder is back (revision 11, "A missing folder keeps the
  resume").
- **Nothing from the file is trusted.** The session id and the model came from the pane's hook log, which the
  program in the pane writes. `parseLayout` checks every field (ids `p<n>`, `t<n>`, `w<n>`, labels made one line
  without control characters, at most 200 panes, at most 1 MB, owned by this user). The typed line is built by
  `resumeCommand` only: the id must be a UUID, the model a known family (`MODELS` in `fleet.ts`) or a full
  `claude-…` id; anything else and the pane comes back as a plain terminal, or without `--model`, and `host.log`
  says why. The line goes through the same guard as every key the host writes for someone else (`refuseKeys`). A
  file that is not a layout is set aside as `layout.bad.json`.
- **A resume that did not work** (Claude Code ended without reporting a session) is not tried again. One that was
  never typed (the shell showed a question) is tried at the next start.
- **The server starts the host itself** at its own start when the layout holds panes and no host runs
  (`TerminalDriver.restore`), so after a reboot the sessions are back without anyone opening anything; the feed
  says so. It does this once, at start: after `shiftboss terminal stop` the tabs come back with the next new tab or
  session, or the next start of ShiftBoss. On Windows the logon launcher starts the host, which restores by itself.
- **`POST /api/terminal/restore`** (owner only) does the same on request and answers `{ panes }`: the full-screen
  view calls it when it opens on a stopped terminal, before it opens a shell of its own.
- **Turning it off**: `"terminalRestore": false` in `shiftboss.config.json` or `SHIFTBOSS_TERMINAL_RESTORE=0`. The
  server then starts no host for an old layout, and a host it starts gets `--no-restore` (a flag, because Windows
  starts the host without the caller's environment). Such a host starts empty; the old file stays until something
  changes.
- **Stopping is clean.** A stop closes the door at once (no new connection, open ones ended, requests refused
  with `stopping`), ends the panes, waits until they are gone (SIGKILL after 3 s) and only then removes
  `host.json`: a new host, which would resume the same sessions, cannot start beside it. A driver that wanted to
  start something meanwhile waits and starts the next host.

Checked for real on Linux in a container (bash, the stand-in for Claude Code): two workspaces, one renamed, a
session typed by hand and one started through the API; `kill -9` of the host and the server; the server started
again and brought back both workspaces, four panes with their ids, and both sessions under their names and
session ids; stop and start; `--forget`; restoring turned off. Not run: macOS, Windows, zsh and fish, and a real
Claude Code (`claude --resume` with a real conversation).

## A session started by hand

ShiftBoss-started panes run `claude --settings <terminal dir>/claude-hooks.json`. A person who types `claude` gets
the same hooks through a small shim (`shell.ts`):

- **The shim** is `<terminal dir>/bin/claude` (a POSIX script; `claude.cmd` on Windows), written by the host at
  start. The host puts that folder first on every pane's `PATH`. The shim finds the real `claude` (the first on
  `PATH` that is not itself, also when its folder is spelled another way or reached through a link, so it can never
  run itself), adds `--settings <hooks file>` in front of what was typed, and becomes it with `exec`: the same
  process, so the terminal, signals and the exit code are Claude Code's own. Everything typed is passed on unchanged.
- **It adds nothing** when the arguments already carry `--settings`, in print mode (`-p`, `--print`: not a session
  in this pane), when a running Claude Code started it (`CLAUDECODE` is set: its Bash tool, a script) and outside a
  ShiftBoss pane (no `SHIFTBOSS_HOOK_LOG`). `--settings` before a subcommand (`claude --settings f mcp list`) is
  accepted by Claude Code 2.1; checked with `--help` only.
- **Start files reorder `PATH`.** Many `~/.bashrc` files put `~/.local/bin` (where Claude Code installs itself) in
  front again, and the real `claude` would win. For bash the pane therefore also gets a function named `claude` that
  calls the shim (`BASH_FUNC_claude%%` in the environment: bash defines functions from such variables, and a
  function is found before `PATH`). zsh, fish and PowerShell have nothing like it: there the shim is used only when
  its folder is still first on `PATH` after the start files ran. An alias to a full path goes around it in any shell.
  Where the shim is not used, Claude Code runs as always; ShiftBoss just does not know the pane as a session.
- **The host** reads every plain terminal's hook log once a second. The first hook event with a session id makes
  the pane `agent: 'claude'` with that id, the folder Claude Code started in and its model (both from SessionStart).
  The session's name is the pane's `name` if it has one and no other pane has it; else a name made from its label
  (`sessionName` in `layout.ts`: valid for `NAME_RE`, "My API" becomes `my-api`, a second one `my-api-2`). The
  engine keys tasks, lanes and questions by that name, so it never changes while the pane lives.
- **The end** is the SessionEnd hook (the hooks file asks for it; reasons `clear` and `resume` are not the end:
  the program stays and the next SessionStart brings the new id). A Claude Code that was killed writes no SessionEnd,
  so the shim also writes one line with its process id before `exec` (`ShiftBossClaude`), and the host ends the
  session when that process is gone. The pane keeps its name: the same pane is the same session next time.
- **Hook logs** are named `<pane>-<random per host>.jsonl`, so a program left over from an earlier host can never
  write into a new pane's log.

Checked for real on Linux with bash and a stand-in for Claude Code (`test/fake-claude.js`, which runs the hooks of
`--settings` the way Claude Code does): a start file that puts the real claude's folder first, `claude --model
opus` typed, the session listed by the server under its name, `/clear`, exit with a code, and a kill.

Not run: zsh, fish, macOS, and all of Windows. On Windows the batch shim cannot read its arguments safely, so it
always puts `--settings` first (a `--settings` typed after it is the one Claude Code uses), and cannot `exec` (it
waits and then writes an exit line, `ShiftBossClaudeExit`).

**Hooks on Windows (revision 11).** The hook used to be a POSIX shell line. Claude Code runs a hook through Git Bash
when it is installed and through PowerShell when it is not, where that line fails: without Git Bash no hook ran,
Claude Code started by hand was not seen as a session (no id, so no resume after a restart) and status came from the
screen only, never "done". Claude Code 2.1.332 (read from its code, not run) takes `"shell": "powershell"` on a
command hook and then runs it in PowerShell, which every Windows has, Git Bash or not. So on Windows the hooks file
(`hookSettings('win32')`) has one PowerShell command (`HOOK_COMMAND_PS`): it copies stdin byte for byte to the end of
`$env:SHIFTBOSS_HOOK_LOG` and a newline (no console code page in the way of a folder name), prints nothing, and ends
with 0 whatever happens. A PowerShell starts for every hook, which costs a moment on Windows, so only the events that
are not around every tool call are recorded there: SessionStart, UserPromptSubmit, Notification, Stop and SessionEnd.
The session id, a turn starting and ending, and the permission notice still come; while a tool runs the screen's
"esc to interrupt" says working. **Not run on Windows**: the script's behaviour in PowerShell 5.1 and 7, and Claude
Code's `shell` field, are read, not run.

## Safety

- The host refuses keys from the driver while the pane is `blocked` (`refuseKeys` in `server/terminal/types.ts`,
  shared with the herdr driver): prompts, Esc and close all go through it, and the host re-reads the live screen
  right before writing. Only `shiftboss attach` and `shiftboss tui`, which are the owner typing at the keyboard,
  write unguarded.
- The hooks ShiftBoss adds print nothing and exit 0: they record, they never decide.
- **Prompts are text.** The driver and the host both pass every prompt through `promptText` (the sanitizer the herdr
  driver uses): ESC, CR, Ctrl-C, the C1 range and DEL are dropped, so a prompt cannot end the bracketed paste
  (ESC [201~), press Enter or send "1" + Enter to a question. `promptBytes` in `host.ts` builds the bytes; Enter is a
  separate write, guarded again. The other prompt rules (no `!` shell command from another session, nothing typed
  into a session waiting on a prompt) are applied above the driver, in `api.ts` and the engine, so they hold for every
  runtime.
- **The token** is 24 random bytes per host start, kept in `host.json`. The host compares it in constant time
  (`tokenMatches`: both sides hashed to 32 bytes, then `timingSafeEqual`), so a guess learns nothing from timing or
  length. A connection without it is closed.
- **The folder** (`<data dir>/terminal`) must be a real folder of this user with no access for anyone else:
  `ensureDir` creates it 0700, tightens a loose folder of ours to 0700, and refuses a symlink, a non-folder or a
  folder owned by someone else; `readHostInfo` refuses to read a token from such a folder. The host listens and
  writes `host.json` under umask 077 and then sets both to 0600 (an old `host.json` with a looser mode is fixed).
- **The Unix socket** must be a socket owned by this user before a client sends it the token (`socketProblem`).
  When the folder's path is too long for a socket, it goes in `/tmp/shiftboss-<uid>/` (created 0700 and checked like
  the terminal folder), never loose in `/tmp` where another user could take the name first.
- **The Windows named pipe** is named `shiftboss-terminal-<hash of the folder>-<24 random hex>`; the random part is
  chosen at each host start and recorded only in `host.json`, inside the user's profile. Another user can neither
  squat on the name before the host starts nor find it to connect, and still needs the token. Node and Bun cannot
  set a pipe's DACL, so the pipe keeps Windows' default security for a pipe created by this user (full control for
  the user, SYSTEM and Administrators; read for Everyone, which is not enough to write a request). A real run on
  Windows should confirm that another account cannot open it for writing.

## What was checked

On Linux (x64) against Claude Code v2.1, in throwaway folders, from a source checkout and from a
`bun build --compile` binary:

- the folder-trust question at startup is `blocked` and reported as `agent_not_ready`, like the other runtime;
- a real Bash permission prompt ("Do you want to proceed? ❯ 1. Yes …") is `blocked`, and prompt, Esc and close
  are all refused while it shows;
- readiness (about 3 s), `working` → `done` through the hooks, the session id passed with `--session-id` is the
  one the hooks report;
- `shiftboss attach` through a real tty, typing, Ctrl+\ detaching, and the terminal modes reset afterwards.

`test/terminal-core.test.ts` repeats the same flow with a stand-in for Claude Code on every `bun test`.

## Compared with the runtime it replaces

Works: listing, start (with model, resume, session id), prompt, Esc, close, read screen and scrollback, status,
session id, names, tab grouping, Tidy, focus, attach with a detach key (Ctrl+\\), surviving server restarts, and a
full-screen view of every session with tabs and panes side by side (`shiftboss tui`, below).

Missing or weaker:

- Shift+Enter in a Claude Code session is a key of its own only when the terminal `shiftboss tui` or `shiftboss
  attach` runs in speaks the kitty keyboard protocol (see "The keyboard protocol" below); in any other terminal it
  is a plain Enter, as it is there without ShiftBoss. A backslash then Enter, or Ctrl+J, starts a new line.
- A session's process does not survive the **host** restarting (an update that replaces the host, a reboot): the
  pty belongs to the host process. The tabs come back and Claude Code is resumed in them (see "Coming back after a
  restart"); what was on screen and scrolled back is not kept, and a command that was running is not started again.
- No viewer from another computer: ShiftBoss is local to this one.
- Status relies on Claude Code's hooks and screen text; a change in Claude Code's wording can make the screen rules
  miss a permission question (the Notification hook still catches it, for a few seconds, see Risks).

## Host fixes of revision 5

- **`stop` ends at once.** It used to wait in `server.close()` for every connection to end, and the server, an
  attached terminal and the full-screen view keep theirs open for good. A stop now ends the open connections
  itself, refuses whatever still arrives (`stopping`), and is gone once its panes are (see "Coming back after a
  restart" for the order).
- **A pane made shorter keeps its text.** `Screen.resize` dropped rows from the top whenever the cursor was not on
  the first row, also when everything below the cursor was empty: a shell with two lines of output shrank to an
  empty screen with the two lines one scroll up. Now empty rows below the cursor go first; only then do rows
  leave at the top, into the scrollback. A pane made taller with the cursor on its last row gets lines back from
  the scrollback (what a terminal does, and what the view's own emulator does); otherwise empty rows are added
  below. The alternate screen never touches the scrollback. Reproduced and checked with unit tests on `Screen` and
  with a real bash in a pane (two lines, 30 rows down to 8, `stty size` says 8).
- **A size sent right after attach is kept.** Attach at the pane's own size makes the program redraw by going one
  column narrower and back 60 ms later; a size that arrived in those 60 ms used to be undone by the way back. The
  way back is now skipped when a newer size came meanwhile, so a client need not wait before it sends one.
- **The keyboard protocol.** Claude Code (2.1) asks its terminal "which keyboard flags are on?" (`CSI ? u`) once
  at startup and turns the kitty keyboard protocol on only when that is answered. A session ShiftBoss starts, or
  resumes after a restart, starts with nobody attached, and the host did not answer: Claude Code stayed on the
  legacy keyboard for good, where Shift+Enter is Enter. Now:
  - the host's screen answers `CSI ? u` with the flags in force (`CSI ? 0 u` at first), like its other answers
    only while nobody is attached (an attached terminal answers for itself);
  - the screen keeps the modes a program asked for (`Screen.modes`: bracketed paste, application cursor keys and
    keypad, focus reports, hidden cursor and its shape, the kitty flags per screen, modifyOtherKeys), and `list`
    reports them per pane (`modes`);
  - on attach the host sends them first (`modeReplay`), each on/off mode said outright, the kitty flags as one
    push, then the screen as before. `shiftboss attach` passes that to the real terminal; the view's `ModeTracker`
    reads it out of the pane's output like anything else and mirrors it. Mouse modes and the alternate screen are
    not replayed (as before);
  - keys the server asks for are sent in the program's encoding (`keyBytes`): with the protocol on, Esc is
    `CSI 27 u` and Ctrl+C `CSI 99;5 u`; Enter stays `\r`, so a prompt is submitted as before. Esc and Ctrl+C from
    an attached keyboard count as an interrupt in either form (`isInterruptKey`), when sent as one message;
  - `shiftboss attach` also detaches on Ctrl+\\ in the forms a terminal sends with the protocol or modifyOtherKeys
    on (`CSI 92;5 u`, `CSI 27;5;92 ~`), and undoes those modes on the way out.

  Checked with a real program in a pane that asks, turns modes on and records what it is sent (`bun test`, also in
  a container). **Not checked against a real Claude Code**: that it turns the protocol on after this answer and
  then takes Shift+Enter (`CSI 13;2 u`) as a new line is its documented behaviour, not something run here. One
  thing follows from answering: Claude Code now turns the protocol on even when the terminal that later shows it
  does not speak it. Keys typed there arrive in the legacy form (Esc as one byte), which programs with the
  protocol on accept; the view can instead send Esc and Ctrl+letter to such a pane in the protocol's form.

## Host revision 7

- **`view {visible}`** on an attached connection: the view keeps panes attached while it does not show them, and
  says so. A hidden connection still gets the pane's output; it does not count among those looking at the pane
  (`attached` in `list` and the answer to `focus` count only shown ones), and being shown again marks the pane
  seen, as `attach` does. Nothing else changed: a host of revision 6 answers `unknown op`, and the view, seeing
  the older revision in `hello`, never sends it and lets hidden panes go as before.
- **`tab_move {tab, index}`** puts a tab at place `index` among its workspace's tabs, **`workspace_move {workspace,
  index}`** a workspace among the workspaces (`moveTo` in `workspaces.ts`). Both are layout operations: the new
  order is written to `layout.json` and comes back after a restart. A host of revision 6 answers `unknown op`; the
  view does not send them to it.

## Prompt shapes (host revision 8)

Every prompt Claude Code 2.1.332 draws, how ShiftBoss knows it, what the "needs you" item says, and what is typed
for a person's answer. The drawing rules come from 2.1.332's own code (its bundled JavaScript, read, never run);
`test/fake-claude.js` draws each shape the same way (`screens`), and `test/prompt.test.ts` reads every one at 120,
80, 60 and 44 columns, with the usual symbols and the linux console's ASCII ones (`>`, `[ ]`, `[×]`, `√`).

What every dialog has in common (2.1.332): a solid rule on top, the title (bold) and body indented one or two
columns. Text over 80 columns or with a line break (a question, a command's description, a plan) is drawn with a
left gutter, `│ ` on every line; it is a gutter, not a box, on every system (the "framed" Windows report was this),
and the reader takes it off. An option row is `❯ 1. Label` (the pointer on the focused row only, `↑`/`↓` in its
place on a list that scrolls, `✔` after the label of an answer given before), its description on the lines under
it. A row that takes words shows its placeholder while empty ("Type something.", "Tell Claude what to change").

| Shape | Detected by | Kind | multi | remote | Keys typed |
|---|---|---|---|---|---|
| Bash, short or long command (description with the gutter, command wrapped) | "Do you want to proceed?" over the options, title "Bash command" | permission | no | yes | the option's digit |
| Edit, MultiEdit (diff shown) | "Do you want to make this edit to `<file>`?" | permission | no | yes | digit |
| Write (create, overwrite) | "Do you want to create / overwrite / write to `<file>`?" | permission | no | yes | digit |
| NotebookEdit | "Do you want to insert this cell into / delete this cell from / make this edit to …?" | permission | no | yes | digit |
| WebFetch | "Do you want to allow Claude to fetch this content?" | permission | no | yes | digit |
| WebSearch, an MCP tool, SendMessage / Task and other tools | title "Tool use", "Do you want to proceed?" | permission | no | yes | digit |
| Network request outside the sandbox | "Do you want to allow this connection?" | permission | no | yes | digit |
| Read outside the working directories | "Allow this read outside the working directories?" (Yes, but ask again next time / No, and block … / No, and ask again …) | permission | no | yes | digit |
| "Yes, and don’t ask again for: `<prefix>`", "… for this session", "Yes, and switch to accept edits … (shift+tab)", "allow all edits", "always allow access to" | wording: any "Yes, …" beyond a plain yes is `allow_always` | — | — | — | digit (the prefix row accepts its shown prefix on the digit) |
| "No" / "No, and tell Claude what to do differently (esc)" with words | wording: `deny` | permission | no | yes | the digit; the words once Claude waits for input, as a guarded prompt |
| ExitPlanMode, plan approval | "Would you like to proceed?" with "Yes, clear context (N% used) and …", "Yes, auto-accept edits", "Yes, manually approve edits", "Tell Claude what to change" | permission | no | yes | a yes: digit. The words row: digit (it only moves there), read again: pointer on that row? then the words, read again, then Enter |
| "No, refine with Ultraplan in a cloud session" in a plan approval | wording not a plain yes or no | permission | no | no (not sure) | none |
| AskUserQuestion, one question, one choice (with or without descriptions, long and wrapped) | its free-text row "Type something.", the "N. Chat about this" row under a rule, the hint "Enter to select · ↑/↓ to navigate · Esc to cancel", the header tab " ☐ Header " | question | no | yes | the option's digit (picks and sends at once); "Type something.": digit, read again (pointer there), the words, read again, Enter |
| AskUserQuestion, one question, multiSelect | rows `❯ 1. [ ] Label` / `[✔]`, the free-text row `N. [ ] Type something`, a "Submit" row under them, tabs "← ☐ Header ✔ Submit →" | question | yes | yes, as a form (host revision 10) | each digit picked, a read (exactly those boxes), ↓ one row at a time to Submit (the pointer checked after each), Enter; then `1` on "Review your answers" (see below) |
| AskUserQuestion, several questions | tabs "← ☐ Q1 ☐ Q2 … ✔ Submit →", hint "Tab/Arrow keys to navigate"; the last page "Review your answers" with 1. Submit answers / 2. Cancel | question | yes | yes, as a form (host revision 10) | page by page: a one-choice page its digit (the free-text row: digit, words, Enter); a multi-select page as above; `1` on "Review your answers" once it lists the answers (see below) |
| AskUserQuestion, an option with a preview | options in a 30-column list beside the preview box, "Notes: press n to add notes", hint "… n to add notes …"; the transcript's option has `preview` | question | no | no (not sure; a form with a preview anywhere is not typed either) | none: there a digit only moves the pointer, Enter picks |
| "Chat about this" | the row after the rule | never offered as an answer | — | — | never typed (its digit leaves the question unanswered) |
| Setup, sign-in, trust, API key, model picker, any numbered list ShiftBoss does not know | wording | as read | — | no (not sure) | none |

Screen conditions, each with a test: output arriving above the dialog leaves it the same prompt; a pane too short
for the dialog (the top cut off) or a dialog half drawn (options missing) is never `sure`; a narrow pane wraps the
question, the labels and the descriptions, and they read back whole; a scrolled pane whose visible screen holds no
options shows no prompt. The engine reads every blocked pane twice 150 ms apart and keeps a prompt only when both
reads agree.

**When an item closes.** A prompt's item closes only when the prompt has been gone for three reads in a row over at
least two seconds (`GONE_READS`, `GONE_MS` in `server/engine.ts`): the pane not blocked, or blocked on nothing
readable. A status that flickers for one poll, a redraw caught mid-way or a pane being resized never closes it, and
never says "Answered in the terminal" while it is on screen. Claude's own question closes at once when its
transcript shows the answer (the tool result) or the person typing something new. Another prompt read with
confidence replaces it at once. An answer that arrives while the pane is not blocked types nothing and leaves the
item open (it used to close it).

**Several options, several questions: answered whole, page by page (host revision 10).** Every question form
(Claude's AskUserQuestion, one question or several) goes up with all its questions, read from the transcript's tool
call (`formOf`, `server/terminal/form.ts`): each question's options numbered as on screen from 1, and the free-text row
last as `kind: 'other'` ("Type something." on a one-choice question; "Type something", with a box, on a multi-select:
2.1.332 shows it on both and hides it only for one of its own confirmations, never for this tool). The need is kind
`question`; it keeps `options` (the first question's choices) and, for one question with one choice, the old answer
path, so older apps work. `need.new` / the snapshot:

```json
{ "local_id": "12", "kind": "question", "question": "1. Which database …\n2. Which checks …", "multi": true, "remote": true,
  "options": [ { "n": 1, "label": "Redis", "kind": "allow" }, … ],
  "questions": [ { "header": "Database", "question": "Which database should the cache use?", "multi": false,
                   "options": [ { "n": 1, "label": "Redis", "description": "Fast, in memory" }, { "n": 2, "label": "SQLite" },
                                { "n": 3, "label": "Type something.", "kind": "other" } ] },
                 { "header": "Checks", "question": "Which checks should run before the merge?", "multi": true, "options": [ … ] } ] }
```

`questions` is kept only whole and within these limits (at most 4 questions of at most 8 options with the
free-text row, n 1 to 99, labels 200, descriptions 500, questions 2,000 characters; `questionsOut` checks it field by
field), else left out. `remote` is true for a form of several questions or a multi-select only when the pane runs in
ShiftBoss's own terminal on a host of revision 10 or newer, no option has a preview, and two reads 150 ms apart show the
form's first page as Claude Code first draws it (the pointer on row 1, no box ticked); `multi` then too. Previews,
Ultraplan, auto mode and setup screens stay `remote: false`; an older host keeps such forms to the terminal. A form
that moves on at the keyboard is filed again, not remote.

The answer (`POST /api/needs/:id/answer`, the owner's click) carries
`answers: [{ question, options: [n…], text? }]`: `question` 1-based in the form's order, `text` only with an option of
kind 'other' (cleaned to one line, no control characters, as `answerText`). A one-question form still gets the old
`option` / `text` and is answered as before. The API, the engine and the host each check the whole
answer against the form (`checkFormAnswers`: every question once, one option on a one-choice question, at least one
on a multi-select, none twice, each one of its own, words exactly with the free-text row) and refuse it otherwise;
One option alone never answers a form of several. The item is closed first (one answer
applies once), no new item is filed for that session while the host types or for 8 s after (the transcript shows the
answer a moment later), then the host's `form` types, reading the screen before every key and stopping, typing
nothing more, at the first page that is not as expected:

- a one-choice page: its digit (Claude Code takes it and shows the next page);
- its free-text row: the digit (it only moves there), a read (the pointer on that row?), the words, a read (the words
  in that row, the pointer still there?), Enter;
- a multi-select page: only when it is as first drawn (nothing ticked, the pointer on row 1); each digit picked (a digit
  toggles that box and leaves the pointer), a read after each (exactly the boxes picked so far); with words, ↓ one row
  at a time to the free-text row (the pointer checked after each), the words (they tick the row), a read; then ↓ one
  row at a time, the pointer checked after each, until it is on Submit/Next, never past it (one more ↓ is "Chat about
  this", where Enter ends the form unanswered); Enter;
- "Review your answers" (several questions, or a multi-select): `1` (Submit answers), only once the page lists every
  question with exactly the answers typed and no "unanswered" warning.

A stop half way leaves what was typed typed (Claude Code keeps those answers on its pages); the item says where it
stopped, the feed says so, and the form is filed again for the terminal. In the container (the stand-in Claude,
`askq form`: three questions, the second a multi-select, the third answered with words) the keys received for
`answers: [{1,[2]}, {2,[1,3]}, {3,[3],"Loki"}]` were exactly `2` `1` `3` `↓↓↓↓` `Enter` `3` `Loki` `Enter` `1`, and
for a multi-select with words (`askq multi-other`, `[{1,[2,4],"Fuzz tests"}]`) `2` `↓↓↓` `Fuzz tests` `↓` `Enter` `1`.
**Not run against a real Claude Code**: the multi-select's keys (a digit toggles, words on the free-text row tick it,
↓ from its last row focuses Submit, ↓ from Submit focuses "Chat about this") are read from 2.1.332's code.

## Host revision 11: fast and safe underneath

Stage 2 of the terminal parity plan (against herdr). One revision for all of it (`REPAINT_REVISION`); an older host
keeps working with the behaviour described above, and every client checks the revision in `hello` first.

### Attach without the forced repaint

Attach used to replay the pane's screen as plain text, then make the program draw itself again by resizing the pty
one column narrower and back 60 ms later (revision 5, above). The person saw three states on the way (monochrome
text, a repaint one column narrower, the real one), the program had to repaint twice, and on Windows each resize goes
through ConPTY. Since revision 9 the screen keeps every visible cell's colours, so the host can draw the screen itself:

- `Screen.repaint()` (`vt.ts`) returns bytes that draw the visible screen again: the main screen, and over it the
  alternate one (`?1049h`) when the program is in it, so leaving the alternate screen later shows the main one; every
  cell in its colours (16, 256 and true colour) and styles (bold, dim, italic, underline, inverse, strikethrough; dim
  and strikethrough are kept for this only; `styled()` does not report them); the scroll region, autowrap,
  the cursor, a wrap that is due (the last cell is written again, so the next character wraps as it would have), and
  the pen the next character is drawn in. Unit tested by drawing a screen into a second `Screen` and comparing.
- `attach` sends `modeReplay()` + `repaint()` to every client (`shiftboss attach` gets colours too).
- A client that sends `redraw: false` with `attach` (the full-screen view, when the host's revision is 11 or newer)
  is not given the resize pair when the pane is already at its size: nothing more is drawn. A client that does not
  say it (an older view, `shiftboss attach`) gets the pair as before; a different size is still a resize.

Measured in the container with a stand-in for an Ink app (a full coloured screen, drawn again whole on every
resize), attached the way the view attaches (connect, resize, two reads, attach), 12 times each:

| | in colour | last output after attach | output after attach |
|---|---|---|---|
| revision 10 | 7.7 ms median (one column narrower) | 64 ms median | 5,245 bytes in 3 messages |
| revision 11 | 5.2 ms median | 3 ms median | 1,986 bytes in 1 message |

### Push instead of poll

The view listed the host once a second and the server every two seconds; every `list` read every pane's whole
screen with about 30 regular expressions and looked at every hook log. A status mark changed by itself showed up
to a second late, and an idle host still did all that work.

- **`watch`** (revision 11) on a control connection: the host sends `{ev: 'changed'}` whenever what `list` would
  answer differs from what watchers were last told (`listKey`: each pane's place, names, folder, what runs in it, its
  status, model, session, the words of its title, focus and who looks; the tabs and the workspaces in order; not
  its size, which changes when a view resizes it).
  It looks after every request that is not a read (at once), after a pane prints (within 250 ms, `CHANGE_LOOK_MS`),
  when a pane starts or ends, when a hook event is written (the hooks folder is watched, `fs.watch`; the one-second
  poll stays for what a watcher misses) and at every poll (a working or permission hook growing old). `watch {on:
  false}` stops it. Nothing is sent while nobody watches.
- **The status is cached per pane.** The screen as read (`readScreen`: its signals and whether it is blank) is kept
  until the pane prints or is resized (`outVer`), so a status asked for many times costs the regular expressions
  once; the time rules (the 20 s working grace, the 5 s permission notice, done after the last look) are applied
  fresh each time, and the permission guard still reads the hook log right before every write. The cache is exact:
  the screen changes only on output and resize.
- **The view** (`tui/app.ts`) asks for `watch` on its control connection when the host is revision 11 or newer and
  lists when told; on its own only when it has not listed for 5 s (`WATCHED_LIST_MS`). An older host is listed once a
  second as before.
- **The server** (`BuiltinDriver`) asks for `watch` too, keeps the last list and asks again only after a change, a
  request of its own that is not a read, or after 10 s (`WATCHED_STATE_MS`); callers get a copy. It tells listeners
  (`onChange`, `TerminalDriver.onChange?`), and the engine then runs a light tick (`Engine.tickSoon`, at most every
  250 ms): the sessions, their needs, answers waiting and dispatch, from ShiftBoss's own terminal only, with herdr's
  sessions as the last full tick listed them (herdr is not asked more often). Replacements, monitors, labels, Slack and
  the footer read wait for the regular tick, so "about once a minute" stays that.

Measured in the container with six shells, one at a time printing what reads as working, 10 times, a client listing
the way the view does:

| | status seen after it shows | lists in 10 quiet seconds | one list |
|---|---|---|---|
| revision 10, a list every second | 666 ms median, 843 ms worst | 10 | 1.91 ms |
| revision 11, `watch` | 42 ms median, 48 ms worst | 2 | 0.88 ms |

### Windows: never lose sessions to a launcher's job object

A terminal, an IDE or an app can put what it starts in a job object that ends every process in it when the job
closes (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). A host started as an ordinary child of such a process came up fine,
was accepted as detached, and died with the window, every session with it. The host start on Windows
(`startHostWindows`, `driver.ts`) now asks Windows first, as the terminal app people come from does
(`launch_server_daemon_command`):

- `winsys.ts` calls `IsProcessInJob(GetCurrentProcess(), NULL)` and, in a job,
  `QueryInformationJobObject(NULL, JobObjectExtendedLimitInformation)` through `bun:ffi` (kernel32), reading
  `BasicLimitInformation.LimitFlags` (offset 16 of the 144-byte 64-bit structure). `jobKillsOnClose` is the pure
  decision: not in a job, false; the flag set, true; anything Windows would not answer, null.
- Kills on close: the host is started through WMI only (`Win32_Process.Create`, `DETACHED_PROCESS`, hidden), which
  creates it outside the job. Otherwise, or when Windows could not be asked, the order stays: a detached child first,
  WMI only if no host comes up.
- WMI used to start the host with the system's environment, none of the caller's. The PowerShell that asks is
  started with the caller's environment and hands all of it on (`EnvironmentVariables` from its own `Env:`), so no
  variable is ever on a command line.

Unit tested with a made-up computer (what runs, in which order, for each answer). **Not run on Windows**: the FFI
calls, the structure offset and WMI with the environment need a real run.

### Windows: sign-out and shutdown do not forget panes

A pane that is gone is taken out of `layout.json` 5 s after it went. At a Windows sign-out or shutdown the panes end
one by one, and the host gets no signal before it is ended itself: a slow sign-out wrote layouts without the sessions
that had already ended, and they did not come back. Now (`host.ts`, `winsys.ts`):

- While `GetSystemMetrics(SM_SHUTTINGDOWN)` says the computer's session is ending (user32, through `bun:ffi`; it
  covers sign-out), nothing is written to `layout.json`. The host looks at every poll, at every pane's end and before
  every write, and each look holds writes for another 10 s; if the sign-out is cancelled, writing resumes after that.
- A pane whose program ended with `STATUS_CONTROL_C_EXIT` (`0xC000013A`: how Windows ends a console program at Ctrl+C,
  a console close or a sign-out it did not handle) holds writes for 60 s: the pane stays in the saved layout, as does
  anything else that ends meanwhile, and comes back if the host is ended too. If the host is still running after
  that, the layout is written as usual. An asked-for `terminal stop` still writes its last layout then.

The hold itself is tested on Linux with the session's end stood in for (`TerminalHost`'s `sessionEnding` option): a
pane closed while it holds is still in `layout.json` past the grace. **Not run on Windows**: the user32 call and the
exit code as Bun reports it.

### Earlier layouts are kept

There was one `layout.json`; a damaged one was set aside as `layout.bad.json` and nothing came back. Now
(`layout.ts`, as the terminal app people come from keeps 48 earlier ones and recovery copies; a handful is enough):

- Before `layout.json` is replaced, what it holds is kept in `layouts/` beside it (`layout-<UTC time>.json`, 0600, the
  folder 0700) when none is kept yet, when the newest kept one is 15 minutes old, and always when the new layout loses a
  pane or a session (what was there just before something went is the one worth having). A damaged file is never kept.
  The newest 8 stay (`LAYOUT_KEEP`).
- At the start, a `layout.json` that does not read as a layout is set aside as before, and the newest earlier one that
  does comes back instead (the host's log says which). A missing `layout.json` brings nothing back, as before.
- `terminal stop --forget` removes the earlier ones too.

### A missing folder keeps the resume

A pane whose folder was gone at a restart opened in the home folder and dropped its Claude Code session: Claude Code
finds a session by the folder it ran in (2.1.332, read from its code: `--resume <id>` elsewhere finds nothing; its
own `/resume` says "This session is from a different directory"), so the resume line could not be typed, and the
next write of `layout.json` forgot the folder and the session for good. Now (`restorePlan`, `host.ts`), as the terminal
app people come from does:

- The pane still opens in the home folder, and nothing is typed into it.
- It shows a note, in yellow above the shell's first prompt (written to its screen by the host, never to the shell):
  the folder is not there any more; its Claude Code session is kept and resumes there once the folder is back and
  ShiftBoss's terminal starts again, or `claude --resume <id>` in that folder.
- `layout.json` keeps the folder, the session and the model it had (`away`) for as long as no Claude Code runs in the
  pane, so the next restart with the folder back resumes it as usual.

Tested in the container: the plan, and a real host with a layout whose folder is gone (the note on screen, nothing
typed, folder and session still in `layout.json`).

### macOS: the host survives quitting the terminal app

The host was a plain detached child (`setsid`). On macOS that leaves it in the terminal app's coalition, and quitting
the app (Cmd-Q) ends the coalition: the host, and every session with it, unless the background service had started
the server. The terminal app people come from found this and starts its server through a one-shot launchd job;
ShiftBoss now does the same (`macspawn.ts`, used by `BuiltinDriver.startHost`):

- When the server is not running under the background service (`XPC_SERVICE_NAME` is not the agent's label,
  `dev.shiftboss.agent`) and not over SSH (no gui domain there), the host is started with `launchctl bootstrap
  gui/<uid> <plist>`: a job of its own (`dev.shiftboss.terminal-host.<pid>.<ms>`) with the host's command, the
  caller's environment and folder, its output to `host.log`, `RunAtLoad`, `KeepAlive` off (launchd never starts it
  again), `AbandonProcessGroup` on (the panes outlive the job), `ProcessType` Interactive and the caller's umask.
  The plist is written 0600 in a private temporary folder and removed once launchd has read it.
- Bun cannot fork, so the host stays the job's process (that app forks out of the job). Finished host jobs older than
  a minute are taken out of launchd (`bootout`) at the next start; a running one never is.
- When launchctl refuses, the host starts as a background process as before, and the server says so on stderr.

Unit tested: the decision, the plist, which jobs are finished, and the start with launchctl stood in for. **Not run on
a Mac**: that the job outlives Cmd-Q of the terminal app, and launchctl's answers.

### Binary frames for a pane's output

A pane's output went to an attached client as base64 inside a JSON line: a third more bytes, and an encode, a
`JSON.stringify`, a `JSON.parse` and a decode per chunk. A client that says `binary: true` in `hello` (the full-screen
view) gets it, from a host that answers `binary: true`, as binary frames between the JSON lines (`dataFrame`): a byte
0 (never the start of a JSON line), the length (4 bytes, little-endian), the bytes. Everything else (replies, `exit`,
`changed`) stays JSON, and so does what the view sends. `LineReader` now works on bytes, so a line split in the middle
of a character is also read right; a frame over 8 MB is a peer gone mad and dropped. An older host never answers
`binary`, and sends JSON as before; `shiftboss attach` does not ask.

Measured in the container, a pane printing 20 MB while attached, the same host: the time is the host's own reading of
the output either way (1.6-1.7 s); the client's CPU went from 190-252 ms to 133-162 ms.


## Another build's host

Updating ShiftBoss does not replace a running host at once: stopping it would end every session. The host reports its
version and `HOST_REVISION` (bumped when host code changes, so a source checkout notices too). When they differ from
the server's, the session keeps working on the old host and the owner is told once, in the feed, `shiftboss
terminal ls` and on stderr that the terminal moves to the new version by itself once every session is idle. An
incompatible protocol is refused outright.

### Updating the terminal after an update (the hand-over)

What a newer host does (answering prompts and forms from the dashboard, arranging tabs from a script, keeping the view over a
restart) stays off while an older host runs. So the server hands the terminal over to a new host by itself, once that
cuts nothing off (`builtin/handover.ts` the rules, `BuiltinDriver.hostSurvey` / `handOverHost` the run,
`server/hostupdate.ts` the loop):

- **When it looks:** 20 s after the server starts (an update has just restarted it), then every minute; also when
  asked (`shiftboss terminal update [--now]`, `POST /api/terminal/update`, Settings → Updates → **Update now if
  safe**). Only a host whose revision is lower than this build's `HOST_REVISION` is handed over; a newer one (a
  downgrade) is left alone, and so is one older than revision 5 (`HANDOVER_MIN_REVISION`), which cannot bring its tabs
  back: the notice says how it goes.
- **What must hold, every pane at once:** every Claude Code session idle or done (not working, not waiting on a
  permission prompt or a question, not starting); every plain terminal at its prompt with nothing in the foreground
  (`procinfo.ts`: the terminal's foreground process group, read from `/proc` on Linux and `ps` on macOS; on Windows,
  where it cannot be read, the visible screen must end at a shell prompt: `PS …>`, `C:\…>`, `$`, `#`, `%`, `>` or `❯`);
  no command the view opened in a box of its own; nobody typing into an attached pane (the view or `shiftboss attach`)
  in the last two minutes (`typed_at`, revision 16; an older host does not say, and the view reconnects to the new host
  by itself); nothing the server is sending into a session (`Engine.busyReason`: an answer, a brief, a new session, a
  move); restoring and resuming not turned off (`terminalRestore`, `terminalResume`).
- **Never lose a tab:** `layout.json` must hold every pane the host lists (and, for a Claude Code session, that very
  session) before anything stops; a pane the host has not written yet waits for the next look. The old host is stopped
  the way `shiftboss terminal stop --force` stops it (the layout written one last time and frozen, never `--forget`);
  if the layout it leaves holds fewer panes than it had, the one read before the stop is put back.
- **Then** the new host starts the usual way (its own process group, launchd on macOS, the detached process or WMI on
  Windows: the same `startHost` as for a new session) and brings the tabs, splits, zoom and focus back from
  `layout.json` and types `claude --resume <id>` into the panes that had a session (the restore path above, the
  resumes 100 ms apart). The view and `shiftboss attach` lose their connection for a moment and the view reconnects.
- **The board stays put:** the engine's poll is held while the host is replaced (`Engine.holdTerminal`), so sessions
  and their needs do not drop off the board for those seconds, and an update's own restart waits for it.
- **What the owner sees:** one feed line when it starts waiting ("The terminal will update to revision 16 once every
  session is idle (waiting: api is working; dev runs npm)"), one when it is done ("Updated the terminal to revision 16:
  3 panes back, 2 Claude Code sessions resumed"); the state in `shiftboss status`, Settings → Updates and `GET
  /api/terminal/update`. `shiftboss update` says the terminal follows once its sessions are
  idle.
- **Saying no:** Settings → Updates → **Update the terminal by itself** (`autoHostUpdate`, on by default) off only looks and says so; `shiftboss terminal update
  --now` still hands over when nothing would be cut off, and never through a busy session.
- **Named terminals** follow the same rule, each with its own host on its own: one busy terminal does not hold another
  back.
- **Ran for real** (Linux container, both users): a host compared with a revision one higher, a shell running `sleep`
  and then a Claude Code turn (the fake) keep it; once idle it is replaced, the three panes come back with their ids,
  the split, and the session resumed with its id; someone typing in an attached pane keeps the new host for two
  minutes. Windows (the screen rule, WMI start) and macOS (`ps`, launchd) are covered by unit tests and the start paths
  those platforms already use, not run there.

## Risks

Resolved in 0.2.0:

- ~~Startup questions other than folder trust are missed.~~ The theme picker, login method, browser code, "Login
  successful", security notes, terminal setup, custom API key, updated terms and the bypass-permissions warning are
  questions (`STARTUP_SCREENS` in `status.ts`, checked only while Claude's input box is not on screen and it is not
  working). They make the pane `blocked`: "needs you", never answered, no key sent.
- ~~Prompts reached the host unsanitized~~ (audit H7); ~~token compared with `!==`; socket folder and `/tmp` socket
  not checked~~. See Safety.

Still open:

1. **Windows and macOS have not been run.** ConPTY through `Bun.Terminal`, the named pipe and its default security,
   the WMI start, opening a window, and the launchd `AbandonProcessGroup` behaviour all need a real run (see "What a
   real run must check" below). Hooks on Windows run in PowerShell (`"shell": "powershell"`, revision 11), not yet run there.
   If the host does not start there, the fallback sends new sessions to herdr when it is installed; with no herdr,
   sessions cannot start on that computer until it is fixed or `SHIFTBOSS_TERMINAL=herdr` is set with herdr installed.
2. **Permission detection depends on screen wording.** Keep the patterns in `status.ts` in step with Claude Code;
   the unit tests list the prompts and startup screens they cover. The Notification hook is a second signal for
   permission questions (for 5 s before the question is drawn). Being wrong towards `blocked` is safe.
3. **Host upgrades** need the owner to restart the host (see "Another build's host"); there is no live hand-over
   of ptys to a new host yet. Stage 6 found that Bun can hand a pty's master fd to a new host it starts, and has a
   design for it ("Updating the host without ending sessions: findings"). From revision 5 the tabs come back with the new host and Claude Code sessions resume
   ("Coming back after a restart"); what a session was in the middle of is cut off, so stop when they are idle.
4. **The hook log** is appended to by every hook; it is trimmed at 1 MB. A burst exactly at trim time can lose an
   event, which only delays a status change until the next hook or screen read.
5. **Mixed runtimes.** While herdr sessions remain, Tidy cannot move a session between herdr and the built-in
   terminal, and a replacement for a herdr session starts in the built-in terminal (in a tab of its own).
   `shiftboss terminal move` restarts them here instead (see "Moving off herdr").

### What a real run must check

On Windows 11 and on macOS (Apple silicon), from the release binary, with a temporary data folder and port:

- `shiftboss start`, New session: the host starts (WMI on Windows, a one-shot launchd job on macOS), Claude Code comes up, the
  session reaches idle, a prompt is typed and answered, Esc and close work.
- A Bash permission question shows as `blocked`; prompt, Esc and close are refused; `shiftboss attach` answers it.
- On Windows: the pipe name in `host.json` has the random part, and a second (non-admin) account cannot open the
  pipe for writing; the hooks run (PowerShell) and the hook log fills, also without Git Bash; Claude Code typed by
  hand in a plain terminal becomes a session.
- Focus opens a terminal window attached to the session.
