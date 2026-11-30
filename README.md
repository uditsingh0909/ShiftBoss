# ShiftBoss

A local control room for a team of [Claude Code](https://claude.com/claude-code) sessions, with a terminal of its
own to run them in. Sessions already running in [herdr](https://herdr.dev) are seen too, and can move over.

When you run eight or ten Claude sessions at once, the hard part stops being the code. It becomes
knowing which session is stuck, which one is waiting on a permission prompt, which one is about to run
out of context, what each one is working on, and what you promised people in Slack. ShiftBoss puts all of
that on one page, live, and keeps the work list so sessions can report into it.

It runs on your machine, listens on `127.0.0.1` only, and never answers a permission prompt or posts anything on
your behalf: a prompt is answered only by you, in the terminal or with a click in the dashboard.

- [What it does](#what-it-does)
- [What HeyJason adds](#what-heyjason-adds)
- [How it works](#how-it-works)
- [The built-in terminal](#the-built-in-terminal)
- [Scripting](#scripting)
- [Requirements](#requirements)
- [Install](#install)
- [Configuration](#configuration)
- [Running it](#running-it)
- [Desktop app (Windows)](#desktop-app-windows)
- [Connecting your sessions](#connecting-your-sessions)
- [Exact usage numbers](#exact-usage-numbers)
- [The intake session](#the-intake-session)
- [Monitors](#monitors)
- [How tasks move](#how-tasks-move)
- [The screens](#the-screens)
- [MCP tools and CLI reference](#mcp-tools-and-cli-reference)
- [HTTP API](#http-api)
- [Importing tasks from another tracker](#importing-tasks-from-another-tracker)
- [Safety](#safety)
- [Development](#development)
- [Troubleshooting](#troubleshooting)

## What it does

**Sees, without anyone reporting:**

- Every Claude session and its state: working, idle, finished, or waiting on a permission prompt (with the prompt's
  question and choices, read from its screen).
- Each session's context use, plus your 5-hour and weekly plan usage.
- What each session last said and ran, the files it edited, and the PRs it opened.
- How fresh each session's handoff file is.

**Keeps for you:**

- **Tasks**, on a board from Inbox to Requester told, each with its original ask, a Slack thread and an activity log.
- **Needs you**: decisions only you can make, shown one at a time. Answers wait 10 seconds so you can undo them.
- **Promises**: every "I'll update you when it's live" sent from your account, until the person has been told.
- **Intake**: every message the intake session read, and what it did with each one.
- **Sent as you**: a log of what went out in your name, and who approved it.

**Warns you:**

- **Session health**: a session that is looping on the same failing command, silent while work waits for it, or close to its context limit.
- **Overlaps**: two sessions editing the same file, adding the same migration number, or working the same task.
- **Monitors**: something you shipped, checked every few hours for a few days by a `monitor` session; a bad check shows up under Needs attention.

**Moves work along:**

- A PR that names a task moves it to PR open, then On dev and Live once those environments run the merge.
- Optionally, sends a queued task's brief to its session as soon as that session has a free slot.

## What HeyJason adds

ShiftBoss is free and runs on one computer. [HeyJason](https://heyjason.dev) is the same control room with more:
the phone and web apps (answer and steer your sessions from anywhere), calls from your lead, push notifications,
several computers in one view, and a lead per workspace.

## How it works

```
 terminal (built-in, │
   or herdr) ────────┐
 transcripts (.jsonl)├──► engine (every 2 s) ──► SQLite (data/shiftboss.db) ──► HTTP API ──► web UI (live, SSE)
 status line tap ────┤         │                                                 ▲
 GitHub (gh) ────────┘         └── health, overlaps, dispatch, GitHub moves       │
                                                                                  │
 your Claude sessions ── MCP tools / CLI ─────────────────────────────────────────┘
```

| What you see | Where it comes from |
|---|---|
| Sessions and their state | The built-in terminal's host (and `herdr agent list` for sessions still in herdr), every 2 seconds and at once on a change |
| Output, tools run, files edited, tokens, PRs | The session's transcript, `~/.claude/projects/<project>/<session-id>.jsonl`, read incrementally (only new bytes each poll; the first read takes the last 4 MB) |
| Context %, 5-hour and weekly usage | Claude Code's status line input via the [tap](#exact-usage-numbers); otherwise parsed from the footer the terminal shows |
| Tasks, needs, promises, intake, audit, decisions | ShiftBoss's own SQLite database, written through the API, the MCP tools and the CLI |
| Automatic task moves | `gh pr view` for each PR seen in a transcript, and GitHub's compare API against the deployed versions |

Everything is one Bun process: the engine, the API and the web UI. There is no cloud service and no
account.

## The built-in terminal

ShiftBoss runs your sessions in a terminal of its own: a small host process per data folder that keeps every shell
and Claude Code session running while ShiftBoss itself restarts or updates.

- **`shiftboss tui`** (or plain `shiftboss` at a terminal) shows it full screen, right where you typed it: your
  workspaces (one per folder) and every session on the left, the current workspace's tabs on top, split panes,
  right-click menus, the mouse, copy mode, Go to (`Ctrl+b g`), your own key bindings and themes. `Ctrl+b ?` lists
  the keys. Leaving it keeps everything running.
- **Claude Code typed by hand** in one of its shells becomes a session on the board.
- **After a restart** of the computer its tabs come back and their Claude Code sessions resume.
- **After an update** the terminal moves to the new version by itself once every session in it is idle, every
  shell is at its prompt and nobody is typing (Settings → Updates; `shiftboss terminal update`).
- `shiftboss attach <name>` looks at and types into one session; `shiftboss terminal ls` lists them;
  `shiftboss terminal check` tries the terminal on this computer in a throwaway folder.
- **Named terminals**: `shiftboss tui --terminal <name>` opens a set of workspaces and tabs of its own.

## Scripting

Everything is scriptable from your shell, with exit codes and `--json`:

```bash
shiftboss prompt api "run the tests" --wait --timeout 10m   # waits until it is idle, done or blocked
shiftboss wait api --match "tests passed" --timeout 5m        # waits for text in its pane
shiftboss events --type session.*,need.*                      # a typed event stream, one line each
shiftboss sessions --json
shiftboss workspace create --cwd ~/src/app                    # the terminal's layout: workspace|tab|pane …
shiftboss pane split p3 --direction down
shiftboss worktree create --cwd ~/src/app --branch fix-login  # a git worktree, opened as a workspace
shiftboss api schema                                          # the routes, as an OpenAPI document
eval "$(shiftboss completion bash)"                           # also zsh, fish, powershell
```

Layout and worktree commands are yours: from your own shell they act as you; a Claude Code session needs
`--as-owner` and the owner's "Claude can make my decisions" setting. Every command has an MCP tool that does the same
(`mcp/parity.ts` lists them side by side).

## Requirements

| Tool | Why | Check |
|---|---|---|
| [Bun](https://bun.sh) 1.2 or newer | Runs the server, the CLI and the MCP server | `bun --version` |
| [herdr](https://herdr.dev) 0.9 or newer (optional) | Only for sessions you already run in herdr. ShiftBoss runs new sessions in its own terminal | `herdr --version` |
| [Claude Code](https://claude.com/claude-code) | The sessions themselves | `claude --version` |
| [GitHub CLI](https://cli.github.com) (optional) | Automatic task moves (PR open, On dev, Live) | `gh auth status` |

The built-in terminal has had its real runs on Linux. On Windows and macOS an installed herdr stays the terminal until
`shiftboss terminal check` has passed on that computer; without herdr the built-in one is used. The login-startup
launcher below is Windows-only.

## Setup guide

### The quick way: let Claude Code do it

Paste this into Claude Code (any session, on the machine ShiftBoss will run on):

```
Set up ShiftBoss for me: https://github.com/uditsingh0909/ShiftBoss — clone it and follow its SETUP.md.
```

It checks the machine, asks you a few questions (your name, which extras, your lead session), installs
and starts ShiftBoss, then brings in the work your sessions are already doing. Open
<http://127.0.0.1:4400/welcome> to watch each step tick off, or take over there at any point. The same
steps are in the CLI (`shiftboss setup …`) and the MCP tools (`setup_status`, `onboarding_ask`, …).

### Sessions you already run

- **In herdr:** they show up as they are. `shiftboss terminal move --all` (or Settings → Automation → Move herdr
  sessions) brings each idle one into ShiftBoss's terminal with `claude --resume`: the same Claude session, name,
  tasks and folder, and its tab and workspace names. A busy session waits until it is idle.
- **Outside any terminal** (the plain CLI, the TUI or the desktop app): **Get started → "Bring your sessions in"**
  lists recent ones. Tick them, close their old windows, and press Open: each reopens in ShiftBoss's terminal with
  `claude --resume`. Or `shiftboss session outside`, then `shiftboss session bring-in <session-id>`.

Plain chats in the Claude desktop app are not Claude Code sessions, so there is nothing to watch; adding the
shiftboss MCP server to the desktop app still gives you the task board, Needs you and promises.

### By hand

About 15 minutes from a fresh clone to a full board. Each step says how to check it worked.
`bun scripts/setup.ts` runs steps 1 to 7 for you (`--help` is at the top of that file).

#### Before you start

- [ ] Bun and Claude Code are installed (see [Requirements](#requirements)).
- [ ] Optional: `gh auth status` works (automatic PR open / On dev / Live moves).
- [ ] Optional, for the intake session: Claude Code has the Slack connector, and Gmail if you want
      meeting notes read.

#### 1. Install

```bash
git clone https://github.com/uditsingh0909/ShiftBoss.git shiftboss
cd shiftboss
bun install
bun test                     # every test should pass
```

#### 2. Configure

```bash
cp shiftboss.config.example.json shiftboss.config.json
```

The one field worth setting now is `ownerName` (your name; it appears in prompts ShiftBoss sends). Everything else
has a working default; the full list is under [Configuration](#configuration).

```json
{ "ownerName": "Sam" }
```

#### 3. Start it

```bash
bash scripts/run.sh          # keeps it running; logs to data/server.log
```

Open <http://127.0.0.1:4400>. **Check:** your sessions appear within a few seconds. To start it with
Windows, see [Start at login](#start-at-login-windows).

#### 4. Follow Get started

With an empty board, ShiftBoss opens on **Get started** (also under *Get started* in the sidebar, or
`Ctrl+K`). It checks each step as you go:

| Step | What you do | What it gives you |
|---|---|---|
| 1. Connect the tools | Run the `claude mcp add …` command it shows (details in [step 5](#5-give-sessions-the-tools)) | Sessions can report their tasks |
| 2. Lead session | Name the session that coordinates the others | It always gets the big card on Sessions; `name-v2` takes over automatically |
| 3. Bring in current work | Tick sessions and press **Ask** | Each gets one prompt to put its tasks, stages and promises on the board. Their work is not changed |
| 4. Read back Slack and Gmail | Pick 1–14 days, press **Read back** | The intake reads everything since then and files what is still open (needs step 7) |
| 5. Import | Optional: `shiftboss import tasks.json` | Tasks from Jira or a spreadsheet ([format](#importing-tasks-from-another-tracker)) |

Press **Finish setup** when done. Every step can be run again later.

#### 5. Give sessions the tools

```bash
claude mcp add --scope user shiftboss -- bun /full/path/to/shiftboss/mcp/server.ts
claude mcp get shiftboss     # should say: Connected
```

Restart the sessions that were already running so they load the tools. Then paste the
[CLAUDE.md snippet](#what-to-tell-your-sessions) into the `CLAUDE.md` your sessions read, so they report
without being asked. **Check:** the Connect screen (`/setup`) marks a session "reports with tools" once
it has used one.

#### 6. Exact usage numbers (optional)

Put the [status line tap](#exact-usage-numbers) in front of your status line command. **Check:** on
Connect, sessions started afterwards show "exact usage".

#### 7. Start the intake session

The intake reads Slack and Gmail for you and files asks as tasks. See
[The intake session](#the-intake-session). **Check:** the Intake card on Sessions says "Reading · checked
in … ago", and **Check now** runs a pass on demand.

#### 8. Check it all works

- [ ] Sessions shows every session, the lead in the big card, and either *All clear* or a *Needs
      attention* strip.
- [ ] Tasks has the work your sessions reported (step 4.3) and the intake filed (step 4.4).
- [ ] Pressing **Open in terminal** on an item focuses that pane.
- [ ] `bun /full/path/to/shiftboss/cli/shiftboss.ts status` prints the same counts.

## Configuration

`shiftboss.config.json` holds everything specific to you and your team. It is gitignored, so nothing in it
is committed. Every field is optional; the defaults work for a single person. `shiftboss config check` checks the
file key by key, `shiftboss config default` prints every setting with its default.

| Field | Default | What it does |
|---|---|---|
| `ownerName` | `"The owner"` | Your name. Used in prompts ShiftBoss sends to sessions, e.g. "Priya's answer to …". |
| `port` | `4400` | Port on 127.0.0.1. |
| `herdrWorkspace` | `""` | Only show sessions in this herdr workspace, e.g. `"w1"`. Empty means every workspace. |
| `handoffsDir` | `""` | Folder with one handoff file per session (`<session>.md`). ShiftBoss shows each file's age. |
| `lanes` | `{}` | Per session: what it works on and how many tasks it may hold, e.g. `{"billing-fix": {"lane": "billing, invoices", "slots": 2}}`. Also editable on the Settings screen. |
| `contextWindows` | opus/sonnet 1M, haiku 200k | Context window per model, matched on part of the model id. Used only when the status line gives no percentage. |
| `releaseEnvs` | `[]` | `[{ "name": "Production", "url": "https://…/health/version" }]`. Each URL returns a version, as plain text or JSON with `version`, `message` or `commit`. A name containing "dev" or "prod" drives the automatic On dev and Live moves. |
| `releaseRepo` | `""` | `owner/repo` those environments deploy. Enables merged-PR listing and automatic On dev and Live moves. |
| `freezeVar` | `null` | `{ "repo": "owner/repo", "name": "DEPLOY_FREEZE" }`: a GitHub Actions variable shown as the release freeze state. |
| `transcriptsDir` | `~/.claude/projects` | Where Claude Code writes transcripts. |
| `herdrBin` | `"herdr"` | Path to herdr, if it is not on `PATH`. |
| `terminal` | `"auto"` | `"auto"`: ShiftBoss's own terminal for new sessions, herdr's running ones kept. `"builtin"`: the built-in one only. `"herdr"`: herdr only, as in 0.1. `SHIFTBOSS_TERMINAL` overrides. |
| `terminalRestore` | `true` | After a restart of the computer, bring the terminal's tabs back and resume their Claude Code sessions. |
| `terminalResume` | `true` | Type `claude --resume` into the tabs that come back (`false`: they come back as plain terminals). |
| `terminalResumeGapMs` | `100` | Milliseconds between two resumes after a restart. |
| `tuiPrefix` | `"ctrl+b"` | The key that starts a command in `shiftboss tui` (`"ctrl+\\"` inside tmux). |
| `tui` | `{}` | The full-screen view's own settings: `keys` (your own bindings), `theme`, and the rest the settings box writes. |
| `worktreesDir` | `<data>/worktrees` | Where `shiftboss worktree create` puts new git worktrees. |
| `pollMs` | `2000` | How often the engine refreshes. |

Thresholds, switches and budgets live on the **Settings** screen and are stored in the database:

| Setting | Default | Meaning |
|---|---|---|
| Context warning | 70% | Bars turn amber |
| Suggest replace at | 85% | Bars turn red; the session page offers Replace, and Replace… on Sessions pre-ticks these |
| Cache warning | 500M | Lifetime cache read turns amber. Context drops back after every auto-compact; the cache a session has read over its whole life does not, and it is what makes a long session slow and costly. ShiftBoss counts it from the whole transcript (cache read and written, compactions), plus warm/cold and hit rate from the status line tap |
| Suggest replace at (cache) | 1B | Same as the context line, on lifetime cache: a session at 20% context but 1.4B cache read is due for a fresh start through its handoff |
| Needs you, at most | 3 | Above this, Needs you warns that decisions are piling up |
| Handoff stale after | 30 min | Handoff age turns amber |
| Stuck after | 20 min | No output while queued work waits |
| Loop repeats | 3 | The same command this many times in a row within 15 minutes counts as looping |
| Send queued tasks automatically | off | When on, ShiftBoss sends a queued task's brief to its session once that session is idle with a free slot |
| Usage budgets | 0 | Token budgets used to estimate usage only when the status line gives no numbers |

## Running it

```bash
bun run start            # or: bun server/index.ts
bun run dev              # reloads on save
bash scripts/run.sh      # keeps it running: restarts 3 s after any exit, logs to data/server.log
```

Open <http://127.0.0.1:4400>. Sessions appear within a few seconds.

`scripts/run.sh` exits straight away if ShiftBoss is already answering on its port, so starting it twice
is harmless.

### Updates

ShiftBoss keeps itself up to date. Every 30 minutes it checks GitHub. If there is a newer version and your
copy has no local edits or commits, it installs it (and any new packages), checks that it builds, and restarts
quietly; open pages reload by themselves. If the new version does not build, it goes back to the one that was
running. It waits while an answer, a brief or a new session is in flight.

- Settings → Updates shows the running version and has **Check now** and an on/off switch.
- From a terminal: `shiftboss update` (or `shiftboss update --check` to only look). It works with ShiftBoss
  stopped too.
- A restart into the new version needs `scripts/run.sh` (setup and the login launcher use it). Started any other
  way, it updates and tells you to restart.

### Modes: how much ShiftBoss does on its own

Settings → **Mode**. Your own clicks always run; the mode covers what ShiftBoss does by itself (automatic sending,
monitor checks) and what a session asks it to do (start, replace or bring in sessions, prompt or stop another
session).

| Mode | What happens |
|---|---|
| **Dry run** | Nothing happens. Each action is recorded in Needs you → Dry run log. New installs start here. |
| **Ask first** | Every action waits in Needs you → Waiting for your approval (Approve, Reject, Approve all). |
| **Safe auto** | Routine actions run (a brief, an intake pass, a monitor check); risky ones wait: new sessions, replacing, prompting or stopping another session. |
| **Autopilot** | Everything runs. Installs from before modes existed stay here. |

Leaving Dry run asks whether to review what it recorded (it becomes approvals) or drop it.

### Your way of working

Settings → **Your way of working**: how you like work done, in your own words ("always let me review a PR before
it is merged"). ShiftBoss adds it to every brief, handoff and prompt it sends, the intake gets it from
`intake_begin`, and any session can read it with the `owner_instructions` tool.
Claude can change it when you ask it to: `shiftboss instructions add "<rule>"`, `shiftboss instructions set "<text>"`
(or `--file`), and `shiftboss instructions undo`. Every change shows in the feed, and Settings can bring back the
previous version.

### Start at login (Windows)

Create `ShiftBoss.vbs` in your Startup folder (Win+R, `shell:startup`), with your own path:

```vbs
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\path\to\shiftboss"
sh.Run """C:\Program Files\Git\bin\bash.exe"" scripts/run.sh", 0, False
```

It runs hidden. On macOS or Linux, add `bash /path/to/shiftboss/scripts/run.sh` to your login items or a
user service.

### A `shiftboss` command on your PATH

The CLI is `bun <shiftboss folder>/cli/shiftboss.ts`. To type just `shiftboss` in any terminal (and in Claude
Code's own shell, which has no aliases), run `bun link` once in the ShiftBoss folder: the package declares the
`shiftboss` command, and Bun puts it on your PATH.

### Environment variables

| Variable | What it does |
|---|---|
| `SHIFTBOSS_PORT` | The port, over the config file's `port` (default 4400). The CLI and MCP server follow it too. |
| `SHIFTBOSS_DATA_DIR` | Where the database, status files and log live (default `data/` in the ShiftBoss folder). |
| `SHIFTBOSS_CONFIG` | A config file other than `shiftboss.config.json` in the ShiftBoss folder. |
| `SHIFTBOSS_SESSION` | Set in a session's environment: the CLI and MCP tools use it as the session's name ("by …"). |
| `CHROME_PATH` | A Chrome, Edge or Chromium for the browser checks (`test/e2e.ts`), if none is found by itself. |

One ShiftBoss per person per machine: two would both see the same sessions and could both prompt them.

### Files ShiftBoss writes

| Path | What |
|---|---|
| `data/shiftboss.db` | The database: tasks, needs, promises, intake, audit, monitors and their checks, settings |
| `data/status/<session-id>.json` | Latest status line numbers per session (from the tap) |
| `data/server.log` | Server output and restarts |

All of `data/` is gitignored.

## Desktop app (Windows)

`desktop/` wraps ShiftBoss in a native Windows app (Tauri 2): its own window, a tray icon (Open, Needs
you, Start at login, Quit), a desktop notification for each new decision in Needs you, and only one copy
running at a time. Closing the window keeps it in the tray; Quit is in the tray menu.

When it starts, it uses a ShiftBoss already answering on `127.0.0.1:4400`. If none is, it starts the
server bundled inside the app, with its data in the app's own data folder
(`%APPDATA%\dev.shiftboss.app`) instead of `data/`.

To build it you need [Rust](https://rustup.rs) and the Visual Studio C++ Build Tools (the "Desktop
development with C++" workload), plus Bun. Then:

```bash
cd desktop
bun install
bun scripts/build-server.ts                      # compiles the server into binaries/
./node_modules/.bin/tauri build --bundles nsis   # the installer
```

The installer lands in `desktop/src-tauri/target/release/bundle/nsis/`. Run it, or install silently to
a folder of your choice with `ShiftBoss_0.2.0_x64-setup.exe /S /D=D:\Apps\ShiftBoss`.

The window's browser data (WebView2) goes in `%LOCALAPPDATA%\dev.shiftboss.app`, about 20 MB.

macOS and Linux builds are planned but not yet built.

## Connecting your sessions

ShiftBoss already sees status, output, edits and PRs. The one thing it cannot see is where a task stands,
so sessions report that. There are three ways in, all over the same local API.

### 1. MCP tools (recommended)

Register once; every Claude session you start afterwards gets the tools:

```bash
claude mcp add --scope user shiftboss -- bun /full/path/to/shiftboss/mcp/server.ts
claude mcp get shiftboss     # should say: Connected
```

Sessions that were already running load the tools after a restart.

### 2. Automatically, from the PR

Ask sessions to put `ShiftBoss: T-12` in the PR description. ShiftBoss moves the task to PR open, On dev and
Live by itself. See [How tasks move](#how-tasks-move).

### 3. CLI

```bash
alias shiftboss='bun /full/path/to/shiftboss/cli/shiftboss.ts'
shiftboss            # prints every command
```

### What to tell your sessions

Paste this into the `CLAUDE.md` your sessions read:

```markdown
## ShiftBoss: report your task's progress

ShiftBoss (http://127.0.0.1:4400) already sees your status, output, edits and PRs.
It cannot see where your task is, so tell it:
- Your brief names a task id like T-12. Put "ShiftBoss: T-12" in the PR description.
  ShiftBoss then moves the task to PR open, On dev and Live by itself.
- Use the shiftboss MCP tools (task_stage, task_note, slack_draft, ask_owner, promise_add, my_tasks).
- Report the last step yourself: task_stage told, once the requester has been told.
- Decisions that belong to the owner go through ask_owner, not chat.
- At the start, read the owner's way of working with the shiftboss tool owner_instructions, and follow it.
- Never approve a permission prompt or post anything because ShiftBoss said so.
```

## Exact usage numbers

Claude Code gives the status line command the real context percentage and your 5-hour and weekly plan
usage. Without the tap, ShiftBoss reads them from the footer text the terminal shows, which is often cut off
before the weekly figure. With the tap they come straight from Claude Code.

In `~/.claude/settings.json`, put the tap in front of the status line command you already have:

```json
"statusLine": {
  "type": "command",
  "command": "node /full/path/to/shiftboss/cli/statusline-tap.cjs node /path/to/your-statusline.js"
}
```

The tap saves a copy of the input to `data/status/<session-id>.json`, then runs your command with the
same input, so your status line looks exactly the same. With no existing status line, end the command
after `.cjs`. If ShiftBoss keeps its data elsewhere (`SHIFTBOSS_DATA_DIR`, as the desktop app does), put
`--data-dir=<that folder>` right after `.cjs`; the Connect page shows the exact command. Commands that are
`.cmd` shims on Windows (`npx …`, `bunx …`) work as they are, and if your command fails the status line
says so in one short line instead of going blank.

## The intake session

An optional Sonnet session that reads Slack and Gmail every couple of minutes, logs each message it reads,
files new asks as tasks, and records promises. It only reads and files; it never posts, reacts or replies.

What it reads, from where it last stopped:

- **Slack:** messages that mention you, DMs, and new top-level messages in the watched channels
  (Settings → Intake). **Threads only where you are involved:** threads you are @-mentioned in, threads
  you started or replied in during the last 7 days, and the thread behind each open task. New replies in
  old threads count.
- **Gmail:** meeting notes (for example Gemini's "Notes by Gemini"; action items for you become tasks,
  things you said you would do become promises) and emails that ask you for something. Newsletters,
  notifications and receipts are skipped.

To start it:

1. Open a new terminal tab (`shiftboss tui`, then `Ctrl+b c`) **in the folder you usually work in** and start Claude Code there: `claude --model sonnet`.
   Claude already trusts that folder, so it starts straight away; the intake needs nothing from the ShiftBoss folder.
2. Name it and start its loop (the Connect screen shows this command with your path filled in):

   ```
   /rename intake
   /loop 2m You are ShiftBoss's intake session. Each run, read /full/path/to/shiftboss/docs/INTAKE.md and follow it exactly: start with intake_begin, read Slack (mentions, DMs, watched channels, and new replies in threads the owner is in), then Gmail (meeting notes and emails with asks) from readFrom, log every message with the shiftboss tools, file new asks as tasks, record promises, end with intake_checkpoint. Never post, react, DM or do the work yourself.
   ```

Controlling it, from the Intake card on Sessions or the Intake screen:

| Button | What happens |
|---|---|
| **Check now** | Asks the intake for one pass right away instead of waiting for its loop |
| **Pause** / **Pause until…** | Each run checks in and does nothing until you resume (or until the time you picked) |
| **Resume and catch up** | Reads everything that came in while paused, oldest first |
| **Resume from now** | Skips what came in while paused |

It needs the Slack connector, plus Gmail for meeting notes. The rules it follows are in
[`docs/INTAKE.md`](docs/INTAKE.md); it re-reads them every run, so edits apply on the next pass.

## Monitors

After you ship something (a new location with its phone numbers and messaging registration, a fix, a
feature), a monitor keeps an eye on it for a few days so you don't have to remember to look.

A monitor is: what was shipped, what to check and what "bad" looks like (in your words), optional links
(pull request, ticket, dashboard) and a task, how long to watch (1, 3, 7 or 14 days) and how often to
check (every 1, 3, 6, 12 or 24 hours). Add one on the **Monitors** screen, with `monitor_add`, or with
`shiftboss monitor add`.

One Sonnet session named `monitor` does the checks. **Start the monitor session** on the Monitors screen
starts it in the lead session's folder (Claude already trusts it; otherwise you pick a folder), with a
first prompt pointing at [`docs/MONITOR.md`](docs/MONITOR.md). Then:

- The first check is due straight away (a baseline); after that, one every interval until the time is up.
- When a check is due and the monitor session is idle, ShiftBoss sends it one prompt: what was shipped,
  what to check, the links, how many checks are left and what the last one found. It checks with
  read-only tools and answers with `monitor_report`: **ok**, **warn** (worth a look), **bad**, or
  **error** (could not check), a one-line summary and details.
- One check at a time. Nothing is sent while the session is working or waiting on a prompt.
  A check with no report after 30 minutes is recorded as an error and the schedule moves on.
- A **bad** check, or two **errors** in a row, makes the monitor *alerting*: it joins the *Needs
  attention* strip on Sessions. The next good check clears it.
- **Tell the lead** (on by default, a switch per monitor): when a check comes back bad, or the monitor
  starts alerting, your lead session gets a short note with what was found, the links and the monitor id,
  so it can route or fix it. When it is fine again, the lead gets a second note. The note goes through
  the mode like any other action (it is routine, so it runs in Safe auto), and never into a lead that is
  waiting on a permission prompt.
- **Fixed it?** An alerting monitor offers **Check if it is fixed** (a fresh check now) and **Dismiss…**
  with a note ("the rejected texts are intentional"): the bad check stops counting, and the note is kept on
  the monitor and told to every later check, so it stops reporting that as bad. **Add note** works any time.
  Sessions can do the same: `monitor_update` with `check_now`, `resolve` and `note`, or
  `shiftboss monitor check|resolve <id> [--note T]` and `shiftboss monitor note <id> "<text>"`.

Everything in *Needs attention* on Sessions has **Dismiss**, with an optional note. It stays hidden until it
changes (a new verdict, another promise due), "N dismissed · show" lists them with **Undo**, and the feed
records who dismissed what and why. Finished replacements have **Dismiss** and **Clear finished**.

Each monitor shows its state (watching, alerting, paused, finished), the next check, the last result and
every check so far. **Check now**, **Pause** / **Resume**, **Stop** and **Edit** act on it. A paused
monitor runs a missed check once on resume, not one per missed interval.

## How tasks move

```
Inbox → Queued → In progress → PR open → On dev → Live → Requester told
```

| Stage | Moved by | How |
|---|---|---|
| Inbox | Intake, or anyone | `task_add` with no session, or New task on the Tasks screen |
| Queued | The lead | Assigning a session (`task_assign`) |
| In progress | ShiftBoss or the lead | Send brief on the task, or automatic dispatch when the session has a free slot |
| PR open | **ShiftBoss** | A PR whose title, description or branch names the task (`T-12`, `t-12`, `feat/t12-…`) |
| On dev | **ShiftBoss** | The dev environment's deployed commit contains the merge commit |
| Live | **ShiftBoss** | The prod environment's deployed commit contains the merge commit |
| Requester told | The session | `task_stage told`. Only a person knows this happened. |

The automatic moves run every 2 minutes:

1. Collect every PR link that appears in the sessions' transcripts.
2. Read each PR with `gh pr view`, and find task ids in its title, description and branch.
3. An open or merged PR moves the task to at least PR open.
4. For a merged PR in `releaseRepo`, compare the merge commit with the deployed version of each
   `releaseEnvs` entry (GitHub compare: `ahead` or `identical` means it is included).
5. Move the task to On dev or Live accordingly.

Tasks only ever move forward, and never to Requester told. A PR in a repo that is not `releaseRepo`
stops at PR open after merging, because ShiftBoss cannot see where that repo is deployed. A closed,
unmerged PR moves nothing.

## The screens

The sidebar on the left links them, grouped into Work, Watch and Setup, with a count of what waits on each (red needs you now). It collapses to icons; on a phone it opens from the menu button. Ctrl+K (⌘K on a Mac) opens search.

| Screen | Use it to |
|---|---|
| **Get started** | First-run setup: connect the tools, pick the lead, ask running sessions to register their work, send the intake back in time, import. |
| **Sessions** | Every session at a glance: the lead in the big card, a *Needs attention* strip (decisions, unhealthy sessions, overlaps, due promises, a silent intake), context pressure, usage limits, the intake card, live output. **New task** and **New session** (one, or several at once) start work from here; **Replace…** hands sessions over to fresh ones. |
| **Session page** | Read one session's output, send it a prompt, interrupt it, see its raw terminal, or ask it to write its handoff before replacing it. |
| **Roster** | Every session in a sortable table: lane, current task, context, tokens, handoff age. |
| **Tasks** | Board (drag a card, or press →) or list, with filters for Inbox, P1, unassigned and shipping. |
| **Task page** | The ask in the requester's words, what done means, the session on it, promises, the Slack thread with drafts to approve, and the full activity log by source. |
| **Intake** | Every message the intake read, its verdict, which way it went (↓ Inbound / ↑ Outbound) and an **Open in Slack** / **Open in Gmail** button. A message logged without a link says "No source link". |
| **Needs you** | Decisions one at a time with Back, Next and Skip. Answers send after 10 seconds; Undo takes one back, Reopen asks the session to ignore an answer already sent. |
| **Promises** | Everyone waiting on something you said, filtered by open, overdue, ready to send or kept. Each one opens the message it was said in, or its task's link ("via T-12") when it has none of its own; **Add link** fixes a missing one. |
| **Daily report** | A summary in plain words, for the team, or for yourself, ready to copy. ShiftBoss never sends it. |
| **Sent as you** | Every message logged as sent in your name, who wrote it and how it was approved, and which ones needed a correction. |
| **Health** | A 60-minute activity strip per session, and cards for sessions that are looping, stuck, heavy or waiting, with a one-click nudge. |
| **Overlaps** | Same file, same migration number or same task across two sessions, with who should go first. |
| **Connect** | Checks MCP, the status line tap and the intake, with the exact commands for this install. |
| **Monitors** | What is watched after it shipped: state, next check, last result and every check so far; New monitor, Check now, Pause, Stop, Edit, and starting the monitor session. |
| **Settings** | Updates, notifications, general, warnings, automation, intake, usage budgets, and each session's lane and slots. |

The pages work at phone width too.

**Where things came from.** Every task, promise and intake row that came from Slack or Gmail carries the
permalink to the original message and a direction: *inbound* (someone asked or wrote to you) or
*outbound* (you or a session said or sent it). The intake and sessions are told to always pass both,
backfill included. Older items without one show "No source link"; the task page and promise cards have
an **Add link** field to fix it (or `shiftboss task link` / `shiftboss promise link`).

### Notifications

Settings → **Notifications** asks your browser for permission and has a switch per kind of event, all on
by default, with **All on** / **All off**:

- **You are needed**: a new Needs you item (a decision, an approval, a confused thread), a session waiting
  on a permission answer, an overdue promise, a monitor alert.
- **Sessions**: a session finished its turn, is stuck or looping, is nearly out of context, burns tokens
  fast or was lost by the terminal, an overlap, a replacement that finished, stalled or failed.
- **Work**: a new task or a task moving stage, a promise kept, a PR merged, dev or prod running a new
  version, every monitor check result, an approved action that ran or failed, a Dry run record.
- **ShiftBoss**: usage past 80% or 95%, the terminal not answering or the intake quiet for 15 minutes, a new
  version available or installed.

The switches are stored in ShiftBoss, so every tab follows them (`shiftboss settings set notify.tasks=false --as-owner`
or ask Claude). Only one open tab shows notifications, nothing that was already there when the page
opened notifies, and nothing is shown for the page you are already looking at. Clicking one opens that
page. The tab title counts what waits on you, e.g. "(2) ShiftBoss".

These are plain browser notifications: they need ShiftBoss open in a tab (it can be in the background).
There is no service worker and no push server, so a closed browser gets nothing. For alerts away from the
computer, use the Slack bot below.

### Slack bot (optional, recommended if you use Slack)

A ShiftBoss bot can DM you and post to a channel. It posts **only as itself**, only to the DM and channel you
set, and only ShiftBoss's own alerts: never as you, never to anyone else, and never a session's transcript or output
(a message is ShiftBoss's summary, such as a question's title, and a link back to the page). ShiftBoss only calls out to Slack, so it stays
local. It is off until you set it up; skip it if your team does not use Slack.

Setup, about three minutes (Get started step 8, or **Settings → Slack**):

1. api.slack.com/apps → Create New App → **From a manifest** → paste [`slack/manifest.json`](slack/manifest.json)
   (Settings → Slack has a Copy button). It asks for `chat:write`, `im:write`, `users:read`, `users:read.email`,
   `channels:read` and `groups:read`.
2. **Install to Workspace**. Some workspaces need an admin to approve new apps; Slack sends them the request.
3. Copy the **Bot User OAuth Token** (`xoxb-…`) from OAuth & Permissions and paste it in Settings → Slack. It is
   kept in ShiftBoss's database on this computer (`SHIFTBOSS_SLACK_TOKEN` overrides it) and never appears in the
   pages, the snapshot or to Claude sessions.
4. **Send to my DM**: find yourself by your Slack email. **Send to a channel** (e.g. `#shiftboss-alerts`): pick it,
   then `/invite @ShiftBoss` there. **Send a test** for each.

Then tick which alerts go where; the kinds are the same as browser notifications. By default the DM gets what
needs you and what went wrong (approvals, permission prompts, overdue promises, monitor alerts, stuck or troubled
sessions, overlaps, replacements, usage limits, the terminal or the intake stopping), and the channel gets monitor alerts
and checks and releases. Follow-ups reply in the same thread (the next monitor check, "Cleared" when a need is
answered or a session recovers). **Quiet hours** hold the DM and send one digest when they end. A burst of more
than 15 at once becomes one message. What was already there when ShiftBoss started does not post.

From the terminal: `shiftboss bot` (status), `bot connect <token> --as-owner` (type it yourself), `bot dm <email>`,
`bot channel <#name>`, `bot send dm|channel <kind> on|off`, `bot test dm|channel`. Claude can manage everything but
the token with the `slack_bot` MCP tool.

## MCP tools and CLI reference

The MCP tools and the CLI call the same API. Sessions should prefer the tools.

| MCP tool | CLI | What it does |
|---|---|---|
| `task_stage` | `shiftboss task stage T-12 queued\|progress\|pr\|dev\|live\|told` | Move a task |
| `task_note` | `shiftboss task note T-12 "PR #81 opened" [--src GitHub]` | Add a line to the task's log |
| `task_add` | `shiftboss task add "<title>" [--ask …] [--from …] [--source …] [--url …] [--direction inbound\|outbound] [--session …] [--prio P1]` | File a new task. From Slack or Gmail: always with `url` and `direction` |
| — | `shiftboss task link T-12 <url> [--direction …]` | Set a task's missing source link |
| `task_assign` | `shiftboss task assign T-12 <session>` | Give a task to a session |
| `task_get` | — | Read a task with its log and Slack thread |
| `my_tasks` | `shiftboss status` | List open tasks (for one session, or all) |
| `slack_draft` | `shiftboss slack T-12 "<text>" --kind draft\|sent\|ask\|promise [--url …]` | Save a reply for the owner to approve, or record a message; `url` (the thread) fills a task with no source link |
| `slack_sent` | `shiftboss slack sent <message-id>` | Mark an approved draft as posted |
| `ask_owner` | `shiftboss need "<question>" --answers "Yes,Not now" [--kind …]` | Put a decision in Needs you; the answer comes back as the session's next prompt |
| `promise_add` | `shiftboss promise "<said>" --to <name> [--where …] [--task T-12] [--due …] [--url …] [--direction …]` | Track something promised from the owner's account, with the link to where it was said |
| — | `shiftboss promise link <id> <url> [--direction …]` | Set a promise's missing link |
| `intake_log` | `shiftboss intake --src … --text … --verdict … --url … --direction inbound\|outbound` | Intake only: log a message it read, always with its permalink and direction |
| `decide` | `shiftboss decide "<text>"` | Lead only: log a decision made without asking |
| — | `shiftboss import <tasks.json>` | Import tasks from another tracker |
| — | `shiftboss audit --text … [--where Slack] [--by …]` | Log something sent in the owner's name |
| `intake_begin`, `intake_checkpoint` | `shiftboss intake begin`, `shiftboss intake checkpoint <ISO time>` | Intake only: start and end each run (pause, resume and catch-up) |
| `setup_status` | `shiftboss setup status [--json]` | What is connected, every session with its task count, what is left to set up |
| `setup_lead` | `shiftboss setup lead <session> [--workspace W]` | Set the lead session |
| `onboarding_ask` | `shiftboss setup ask <session…> \| --all` | Ask running sessions to register their work on the board |
| `onboarding_backfill` | `shiftboss setup backfill <1\|2\|3\|7\|14>` | Send the intake back that many days |
| `onboarding_done` | `shiftboss setup done` | Mark setup finished |
| `session_spawn` | `shiftboss session spawn <name> --cwd DIR [--model …] [--prompt …]` | Start Claude Code in the terminal (joins the newest tab with room, Settings → Sessions per tab) |
| `herdr_tidy` | `shiftboss session tidy` | Regroup running sessions into shared tabs and name each tab; nothing restarts |
| | `shiftboss session spawn-many <file.json>` | Start up to 20 sessions one after another |
| `session_replace` | `shiftboss session replace <name…>` | Replace sessions through a handoff (see below) |
| `monitor_add` | `shiftboss monitor add "<title>" --prompt … --days 1\|3\|7\|14 --every 1\|3\|6\|12\|24 [--pr URL] [--ticket URL] [--dashboard URL] [--task T-12]` | Watch something you shipped for a few days |
| `monitor_report` | `shiftboss monitor report <id> ok\|warn\|bad\|error "<summary>" [--details …] [--link URL]` | Monitor session only: answer a check |
| `monitor_list` | `shiftboss monitor list` | Monitors, their state, next check and last result |

**Replacing a session.** ShiftBoss asks it to write a handoff (its handoff path, else
`<handoffs folder>/<name>.md`, else `HANDOFF-<name>.md` in its folder) with fixed sections (Open tasks,
PRs, Promises owed, Scheduled jobs, Worktrees and branches, Decisions made, Open questions, Next steps)
ending in `HANDOFF COMPLETE`. Once the file is written and complete, it starts `<name>-vN` in the same
folder with the same model, moves the open tasks, unsent questions and lane to it, and sends it a first
prompt: read the handoff, check the old transcript if unclear, register with `my_tasks`, continue. After
20 minutes without a complete handoff it shows as stalled. The old session closes by itself 30 minutes after
the new one got its first prompt (Settings → Automation: 10 min to 2 hours, or Never). It is never closed
while it works or waits on a permission prompt, nor when the new one is not running, and its transcript stays,
so it can be resumed. The close goes through the mode like any other action.
A session sitting at a prompt is never typed into; the request waits until it moves on.

### Everything works from Claude too

Anything you can do in ShiftBoss, a Claude session can do for you through the MCP tools or the CLI, and you can
always do it by hand in the UI. `shiftboss help` lists every command; the MCP server has a tool for each
(`tasks_list`, `task_update`, `task_send`, `promises_list`, `promise_update`, `needs_list`, `need_answer`,
`approval_decide`, `mode_set`, `settings_get`, `settings_set`, `sessions_list`, `session_prompt`,
`session_interrupt`, `session_screen`, `session_lane`, `session_spawn_many`, `replacement_cancel`, `monitor_update`,
`intake_run`, `intake_pause`, `thread_dismiss`, `slack_approve`, `audit_log`, `report_get`, `health_get`,
`instructions_update`, `update_check`, plus the ones above).

Two kinds of action differ:
- **Things ShiftBoss does to sessions** (send a brief, start, replace, prompt or stop a session, an intake pass)
  go through your [mode](#modes-how-much-shiftboss-does-on-its-own), whoever asks.
- **Your decisions** (answering Needs you, approving held actions or Slack drafts, the mode, settings, your way
  of working) need `owner_asked: true` (MCP) or `--as-owner` (CLI), which a session sets only when you asked it
  to, **and** Settings → Mode → **Claude can make my decisions** turned on. It is off for new installs (only
  ShiftBoss's own screens decide) and on for installs from before modes existed. A session cannot turn it on
  itself. The feed shows "<session> on your behalf: …" for each decision. Setup commands count as yours only
  until setup is finished.

`bun test/mcp-check.ts` drives the MCP server as a real client against a running ShiftBoss (reads only).

## HTTP API

Everything goes through `http://127.0.0.1:4400/api`. Every request except a GET needs the header
`X-ShiftBoss: 1`.

| Method and path | Body | Does |
|---|---|---|
| `GET /api/snapshot` | | Everything the UI shows, as one JSON object |
| `GET /api/stream` | | The snapshot as server-sent events, pushed on every change |
| `POST /api/tasks` | `{title, ask?, requester?, source?, sourceUrl?, direction?, session?, prio?}` | File a task. `direction`: `inbound`, `outbound` or null |
| `GET /api/tasks/:id` | | Task with events, Slack messages and promises |
| `PATCH /api/tasks/:id` | `{stage?, session?, prio?, held?, title?, ask?, sourceUrl?, direction?, who?}` | Update; `stage` takes 0–6 or a word |
| `POST /api/tasks/:id/dispatch` | | Send the brief to the task's session |
| `POST /api/tasks/:id/events` | `{src, who, text}` | Add to the log |
| `POST /api/tasks/:id/slack` | `{who, text, kind, url?}` | Record a Slack message or draft; `url` fills a task with no source link |
| `POST /api/slack/:msgId/approve` | | Ask the owning session to post an approved draft |
| `POST /api/needs` | `{title, answers[], kind?, body?, session?, taskId?}` | Ask the owner |
| `POST /api/needs/:id/answer` | `{answer}` | Answer; sent to the session after 10 s |
| `POST /api/needs/:id/undo` | | Take an answer back |
| `POST /api/promises`, `PATCH /api/promises/:id` | `{…, url?, direction?}` / `{state?, taskId?, url?, direction?}` | Add a promise, or set its state, task, link or direction |
| `POST /api/intake`, `POST /api/audit`, `POST /api/decisions` | | Log intake (`url`, `direction`), audit, decisions |

Every stored link must be http(s); anything else is a 400. A promise in the snapshot has `link`: its own
`url`, else its task's source link with `via` set to that task id (worked out when read, never stored).
| `POST /api/import` | `{tasks: [...]}` | Import tasks, matched on `extId` |
| `POST /api/sessions/:name/prompt\|focus\|interrupt\|meta` | | Act on a session |
| `POST /api/sessions/spawn` | `{name, cwd, model?, prompt?}` | Start Claude Code in the terminal (newest tab with room) |
| `POST /api/herdr/tidy` | `{}` | Regroup sessions into shared tabs (Sessions per tab); nothing restarts |
| `POST /api/sessions/spawn-many` | `{sessions: [{name, cwd, model?, prompt?}, …]}` | Start up to 20, one after another; every row is checked before any starts |
| `POST /api/sessions/replace` | `{sessions: [name, …]}` | Start a handoff replacement for each; progress is `replacements` in the snapshot |
| `POST /api/replacements/:id/cancel` | | Stop a replacement before its new session starts |
| `POST /api/intake/run` | | Ask the intake for one pass now |
| `POST /api/intake/pause\|resume` | `{until?}` / `{catchUp}` | Pause or resume the intake |
| `POST /api/onboarding/ask` | `{sessions: [...]}` | Ask running sessions to register their tasks |
| `POST /api/onboarding/backfill` | `{days}` | Send the intake back 1, 2, 3, 7 or 14 days |
| `POST /api/onboarding/done` | `{done}` | Mark setup finished |
| `GET /api/monitors` | | Every monitor with its checks, the monitor session, and its start prompt |
| `POST /api/monitors` | `{title, prompt, durationDays, intervalHours, links?: {pr, ticket, dashboard}, taskId?}` | Start watching something |
| `PATCH /api/monitors/:id` | `{title?, prompt?, links?, taskId?, durationDays?, intervalHours?, action?: pause\|resume\|stop}` | Edit, pause, resume or stop |
| `POST /api/monitors/:id/check-now` | | Make a check due now (409 with no monitor session running) |
| `POST /api/monitors/:id/report` | `{verdict: ok\|warn\|bad\|error, summary, details?, links?}` | Record a check result |
| `GET /api/setup` | | What is connected, and the commands for this install |
| `PUT /api/settings` | | Save settings |

## Importing tasks from another tracker

`shiftboss import tasks.json` takes an array like this:

```json
[{ "extId": "JIRA-123", "title": "Fix the billing export",
   "stage": 2, "ask": "…", "session": "billing-fix", "sourceUrl": "https://…", "held": false,
   "links": [{ "label": "PR", "url": "https://github.com/org/repo/pull/81" }] }]
```

`extId` is the id in the other tracker. Running the import again updates those tasks rather than adding
copies, and logs any stage change.

## Safety

- **Local only.** The server binds to `127.0.0.1`. Every write needs the `X-ShiftBoss: 1` header, which a
  web page on another site cannot send without a preflight that ShiftBoss never allows.
- **Permission prompts stay yours.** A session waiting on a prompt appears in Needs you with the prompt read from
  its screen. Only you answer it: in the terminal, or with your own click in the dashboard, which types your choice
  into that very prompt once, and nothing if the prompt changed. A session, the lead, the CLI (`--as-owner`) or
  MCP can never answer it, and nothing else is typed into a session that waits on a prompt.
- **Prompts are text.** Control characters are dropped from every prompt ShiftBoss types, and a session can never
  send another a `!` shell command.
- **Nothing is posted for you.** Approving a Slack draft asks the session that owns it to post it. The
  daily report is copied, never sent.
- **Answers can be taken back.** Decisions wait 10 seconds before reaching a session.
- **Dispatch is off by default.** Turning it on lets ShiftBoss send task briefs to idle sessions by itself.
- **It keeps running.** A busy database makes it wait and retry; an error in one poll is logged and the
  next poll carries on.

## Development

```bash
bun run dev           # server with reload
bun test              # unit tests: store, transcripts, status line, health, overlaps, GitHub rules
bun test/e2e.ts       # browser check: opens every screen at desktop and phone width, fails on any error
bunx tsc --noEmit -p .
```

| Path | What |
|---|---|
| `server/index.ts` | Starts everything on 127.0.0.1 |
| `server/engine.ts` | The poll loop: the terminal, transcripts, status line, needs, dispatch, releases, GitHub |
| `server/transcripts.ts` | Incremental transcript reader |
| `server/statusline.ts` | Reads the tap files and the terminal's footer |
| `server/analysis.ts` | Health and overlap rules (pure functions) |
| `server/github.ts` | PR → task links and deployed-version checks |
| `server/db.ts` | SQLite store and migrations |
| `server/api.ts` | HTTP API |
| `server/terminal/` | The terminal: `driver.ts` (the one door to it), `builtin/` (ShiftBoss's own host, screen and status rules), `herdr.ts` (sessions still in herdr), `tui/` (`shiftboss tui`) |
| `server/automation.ts`, `server/schema.ts` | Scripting: waits, the event stream, the API's OpenAPI document |
| `server/move.ts`, `server/hostupdate.ts` | Moving sessions off herdr; moving the terminal to a new version |
| `web/` | React UI, no build step (Bun bundles it) |
| `mcp/server.ts` | MCP server |
| `cli/shiftboss.ts` | CLI (`cli/terminal.ts`, `script.ts`, `layout.ts`, `worktree.ts`, `completion.ts` beside it) |
| `cli/statusline-tap.cjs` | Status line tap |
| `docs/INTAKE.md` | The intake session's instructions |

## Troubleshooting

**The page says the terminal is not answering.** Run `shiftboss terminal check`; it tries the built-in terminal in a
throwaway folder and says which step fails. Sessions still in herdr need herdr running (`herdr agent list`).

**Nothing loads at 127.0.0.1:4400.** ShiftBoss isn't running, or something else has the port. Run
`bash scripts/run.sh` and read `data/server.log`. Change `port` if needed.

**A session shows as "Claude Code".** Name it with `/rename <name>` inside the session, or
rename its pane (right-click it in `shiftboss tui`). A pane's name wins over the terminal title.

**Weekly usage shows 0%.** Add the [status line tap](#exact-usage-numbers). Sessions started after the
change report it.

**Sessions don't have the shiftboss tools.** Run `claude mcp get shiftboss`. If it's missing, repeat
`claude mcp add`. Running sessions need a restart to load new tools.

**A task doesn't move after its PR opens.** Check that the PR names the task, that the PR appears in a
session's transcript (opened by a session ShiftBoss watches), and that `gh auth status` works. ShiftBoss
checks every 2 minutes.

**A new session from New session sits in Needs you.** Claude asks "trust this folder?" the first time it
opens a folder. ShiftBoss never answers that for you: answer it in the terminal (`shiftboss tui`, or Open in terminal).

**Open in terminal doesn't bring the window forward.** Windows lets only the app you are using hand focus away;
ShiftBoss works around it, but a full-screen app or a locked screen can still win. `shiftboss tui` shows the pane
either way.

**Check now says the intake is paused.** Resume it first (Resume and catch up keeps what came in
meanwhile).

**Get started keeps opening.** It opens while the board is empty and setup is unfinished. Press Finish
setup, or add a task.

**"database is locked" in the log.** Something else had `data/shiftboss.db` open. ShiftBoss waits up to 5
seconds and retries on the next pass. Avoid opening the database with other tools while it runs.
