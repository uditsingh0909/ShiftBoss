# CLAUDE.md — ShiftBoss

Guide for Claude Code (and people) working on this repo. The README is the user guide; this file is
how to change the code without breaking what it promises.

## What ShiftBoss is

A local control room for Claude Code sessions running in its own built-in terminal (or, for sessions started
before 0.2, [herdr](https://herdr.dev)). One Bun process polls the terminal, the session transcripts and the status line every 2 s, keeps tasks / decisions / promises
in SQLite, and streams a live snapshot to a React UI over server-sent events. Sessions report into it
through MCP tools or the `shiftboss` CLI, both thin clients of the same local HTTP API.

ShiftBoss is the free, open-source edition: single-machine and local, no account, no cloud. Keep it that way.
`test/open-core.test.ts` fails on an import of a module of the paid product, on its cloud protocol, and on its name
anywhere but the one upgrade section in the README.

## Layout

| Path | What |
|---|---|
| `server/index.ts` | Entry point. Binds `127.0.0.1` only, runs the promise backfill, starts the engine |
| `server/engine.ts` | The poll loop: the terminal, transcripts, status line, auto "needs you" for blocked panes, answer sending, dispatch, releases, GitHub moves |
| `server/transcripts.ts` | Incremental reader for `~/.claude/projects/<slug>/<session>.jsonl` (new bytes only; first read = last 4 MB) |
| `server/statusline.ts` | Exact usage from `data/status/<session>.json` (the tap), else parsed from the terminal's footer |
| `server/analysis.ts` | Pure health and overlap rules |
| `server/github.ts` | PR → task links and "does dev/prod run this merge" checks |
| `server/db.ts` | SQLite store and in-place migrations |
| `server/api.ts` | HTTP API |
| `server/terminal/` | The terminal runtime behind `TerminalDriver` (`driver.ts`, the one door: import only it): `combined.ts` (the default: built-in for new sessions, herdr's running sessions kept), `herdr.ts` (`SHIFTBOSS_TERMINAL=herdr`), `stub.ts` (TEST ONLY, `SHIFTBOSS_TERMINAL=stub`), and `builtin/` (`docs/TERMINAL-CORE.md`): `host.ts` the detached pty host, `vt.ts` the headless screen, `status.ts` the status rules, `workspaces.ts`, `shell.ts` (the person's shell and the `claude` shim that makes Claude Code typed by hand a session), `layout.ts` (what comes back after a restart), `named.ts` (named terminals), `handover.ts` (replacing an older host after an update), `attach.ts` (`shiftboss attach`, `terminal ls`), `check.ts` / `speed.ts` (self-checks) |
| `server/terminal/tui/` | `shiftboss tui` (and plain `shiftboss` at a terminal): the built-in terminal full screen in the terminal it was typed in: a sidebar with the workspaces (one per folder) and every Claude Code session (the lead tagged), the current workspace's tabs, a box per pane once a tab is split, right-click menus, mouse selection, copy mode, Go to, key bindings, themes, notifications. A client of the host only (one connection per visible pane); it sends a pane only what was typed at its keyboard (`typeToFocused`) and the terminal's own answers to that pane's questions. Pure parts: `layout.ts`, `keys.ts`, `modes.ts`, `grid.ts`, `theme.ts`, `sidebar.ts`, `menu.ts`, `draw.ts`, `prefs.ts`, `copy.ts`, `goto.ts`, `keymap.ts`, `help.ts`, `settings.ts`, `notify.ts`; `emu.ts` wraps `@xterm/headless`; `app.ts` is the program; `start.ts` starts the server when it is down. `test/tui.test.ts`, `test/tui-view.test.ts`, `test/stage6.test.ts` |
| `server/gitstatus.ts` | The git row under each workspace in the view: `git status --porcelain=v2` read, `GitWatch` (the folders a view asked about through `GET /api/git/status`), the snapshot's `git` |
| `server/worktree.ts` | Git worktrees through an argument list (never a shell): list, add, remove, branch names, which workspace a worktree is listed under. A remove never deletes the branch. `/api/worktrees` |
| `server/terminal/prompt.ts`, `form.ts` | Pure: a Claude Code prompt read from a pane's visible screen (permission prompt or question, its choices, `sure`, `multi`), Claude's question form; the host uses them again right before `choose` / `form` types. `test/prompt.test.ts`, `test/prompt-answer.test.ts` |
| `server/automation.ts` | Scripting: waits pinned to a pane (`waitForStatus`, `waitForOutput`), the exit codes (`EXIT`), the typed event stream (`eventView`, `diffEvents`). Pure plus one loop over a clock the caller gives. `test/automation.test.ts` |
| `server/schema.ts` | The OpenAPI document of the routes scripts use (`GET /api/schema`, `shiftboss api schema`); `test/stage5.test.ts` keeps it in step with the API. Add a route there when a script command gains one |
| `cli/script.ts`, `cli/layout.ts`, `cli/worktree.ts` | `shiftboss prompt --wait`, `wait`, `events`, the `--json` shapes; `shiftboss workspace\|tab\|pane …` (owner only; a Claude Code session needs `--as-owner`); `shiftboss worktree` (asks twice before a forced remove) |
| `cli/completion.ts` | `shiftboss completion <shell>` from one table of commands (`COMMANDS`); keep it in step when a command is added |
| `mcp/parity.ts`, `mcp/arrange.ts` | Every `shiftboss` command beside the MCP tool that does the same, or why it has none; `terminal_arrange` builds its requests exactly as `cli/layout.ts`. `test/parity.test.ts` checks the table both ways and runs the real MCP server and CLI against the API. A new command or tool goes in the table, with its other side |
| `server/move.ts` | Pure rules for moving sessions off herdr into the built-in terminal; `Engine.moveSessions` runs the move |
| `server/hostupdate.ts` | After an update: hands an older terminal host over to this version's once every session is idle (`autoHostUpdate`); `shiftboss terminal update` |
| `server/entry.ts` | The compiled server's entry (desktop): also runs the terminal host (`__terminal-host`) and `attach` |
| `cli/terminal.ts` | `shiftboss attach` and `shiftboss terminal ls\|stop\|update\|check\|speed\|move\|delete`, `shiftboss terminals` |
| `server/panes.ts` | Pure rules for sharing terminal tabs: which tab a new session joins, which pane to split, tab names, the Tidy plan |
| `shared/floor.ts` | The Floor's rules: who sits where (pods per lane, lead office, ops desk, lounge for idle), desk states, KPIs |
| `web/floor/scene.ts` | The Floor: the three.js office (loaded only on that page), rebuilt when someone moves, updated in place otherwise |
| `web/pages/floor.tsx` | The Floor page: full screen, no sidebar, panels that follow what you click |
| `server/fleet.ts` | Pure rules for starting many sessions and replacing one through a handoff (names, handoff check, prompts); the engine runs the replacement state machine |
| `server/config.ts` | Defaults + `shiftboss.config.json` (gitignored) + `SHIFTBOSS_*` env overrides |
| `shared/types.ts` | Types shared by server and UI, plus small pure helpers (`resolveLead`) |
| `shared/notify.ts` | Pure rules for browser notifications: which snapshot items notify, which are new, the tab title |
| `web/notify.tsx` | Browser notifications (one leader tab, no service worker) and the Notifications settings section |
| `server/slack.ts` | The optional Slack bot: Web API client, message text, threads, quiet-hours digest, the sender loop (`SlackNotifier`) |
| `web/slack.tsx` | Settings → Slack: create from `slack/manifest.json`, connect the token, DM/channel, which alerts go where |
| `web/filters.tsx` | Shared list controls: date range (max 90 days custom), filter bar, search, pager |
| `web/source.tsx` | "Open in Slack" button, ↓/↑ direction chip, "No source link" marker and the "Add link" field |
| `web/` | React 18 UI, no build step: Bun bundles `web/index.html` on request |
| `mcp/server.ts` | MCP server (`shiftboss`), 57 tools over the HTTP API: every action in the UI, so Claude can do it too |
| `server/monitors.ts` | Pure rules for monitors (schedule, alerting, due-check selection, prompts); the engine sends checks only through `Engine.sendMonitorCheck` |
| `scripts/setup.ts` | One-shot setup (checks, config, start, and opt-in MCP / status line / login / intake). `SETUP.md` is the runbook Claude Code follows with it |
| `server/update.ts` | Self-update: fetch, fast-forward only, reinstall packages if needed, build check, roll back, exit 75 for run.sh |
| `server/outside.ts` | Claude sessions outside the terminal, for bringing them in with `--resume` |
| `shared/port.ts` | The install's port for the CLI, MCP and scripts: env, then config, then 4400 |
| `cli/shiftboss.ts` | CLI over the HTTP API |
| `cli/statusline-tap.cjs` | Status line tap: copies Claude Code's status JSON to `data/status/`, then runs the user's own command |
| `desktop/` | Tauri 2 app (Windows built; macOS/Linux on hold). Reuses a running server or starts the compiled sidecar |
| `docs/INTAKE.md` | Instructions the intake session follows |
| `docs/MONITOR.md` | Instructions the monitor session follows |
| `web/nav.tsx` | The sidebar (desktop), top bar and drawer (phone), with per-screen counts |
| `web/tour.tsx` | First-visit guided tour per page |
| `scripts/run.sh` | Restart loop; exits if ShiftBoss already answers on its port |
| `test/core.test.ts` | Unit tests |
| `test/e2e.ts` | Browser check: every screen at 1920 and 390 px, fails on errors or sideways scroll |
| `test/shots.ts` | Screenshots for docs |

## Commands

```bash
bun install
bun run dev              # server with reload, http://127.0.0.1:4400
bun test                 # unit tests — must pass before every commit
bunx tsc --noEmit -p .   # typecheck — must be clean
bun test/e2e.ts          # with the server running: every screen, desktop + phone width
```

Desktop (Windows): see README → "Desktop app (Windows)". Needs Rust and the VS C++ Build Tools.

## Rules that keep ShiftBoss safe

These are product promises. Do not weaken them without the owner asking.

- **Local only.** The server binds `127.0.0.1`. Every non-GET request needs the header `X-ShiftBoss: 1`
  (a page on another origin cannot send it without a preflight we never allow). Do not add CORS.
- **Only the owner answers a prompt in the terminal.** A blocked pane becomes a "needs you" item carrying the prompt
  read from its screen (`server/terminal/prompt.ts`). Its choices are answered by exactly one path besides the
  terminal itself: the owner's own click in the dashboard (no `x-shiftboss-by`, no `by` in the body: never CLI
  `--as-owner`, MCP or a session, whatever the delegate setting). Never the lead, a session, a prompt, an interrupt or
  anything ShiftBoss decides itself. Only when the prompt was read with confidence (`sure`), takes one choice (not
  `multi`), and the pane's terminal can type it (`canChoose`; `remote` on the need). The item is closed before
  anything is typed (one answer applies once); then the host reads the screen again and types the option's digit only
  if it shows that very prompt, otherwise nothing. Every other key to a blocked pane is refused (`refuseKeys`).
- **The terminal runtime is behind `TerminalDriver`.** Import `server/terminal/driver` only; never import a runtime's
  module or spawn its binary elsewhere (`test/terminal.test.ts` enforces it). User-facing text says "the terminal",
  not herdr, except where it means herdr itself (moving sessions off it, its workspace setting). Every driver sends
  keys only through `refuseKeys` and types prompts only as `promptText`; the built-in host checks both again against
  the live screen right before each write, and only `shiftboss attach` (the owner's keyboard) writes unguarded. The
  one line the host types by itself is `claude --resume <session id>` into a shell it just brought back after a
  restart, built by `resumeCommand` from a UUID and a known model name only. ShiftBoss stops the host by itself only
  to hand it over to a newer one after an update (`builtin/handover.ts`), only while every session is idle or done,
  every shell at its prompt and nobody typing; `autoHostUpdate: false` turns that off.
- **Never post as the user.** Approving a Slack draft asks the owning session to post it; the daily
  report is copied, not sent. The only thing ShiftBoss posts itself is its optional Slack bot
  (`server/slack.ts`): as the bot, only to the DM and channel the owner set, only ShiftBoss's own alert
  summaries (never session output or transcript text). The bot token lives in the `secrets` table, never in
  settings, the snapshot or anything a session can read; only the owner connects it.
- **Answers are undoable.** A decision answer waits 10 s (`UNDO_MS`) before the engine sends it; keep the
  undo and reopen paths working.
- **Tasks only move forward automatically**, and never to "Requester told" — only a session or person
  sets that.
- **Every promise belongs to a task.** `addPromise` files one if needed; `linkOrphanPromises` backfills.
- **One bad poll never crashes the server.** Catch per item, log to the feed, retry next tick. The DB
  uses `busy_timeout`; process-level handlers log instead of exiting.
- **Transcripts are sensitive.** Read them locally only; never send their contents anywhere.

## Conventions

- **No team-specific details in the repo.** Names, channels, repos, URLs and paths belong in
  `shiftboss.config.json` (gitignored) or the database, never in code, tests, docs or examples. Use
  placeholders (`Sam`, `acme/api`, `C:/path/to/…`). The repo is public.
- **The name is ShiftBoss** (display) / `shiftboss` (CLI, package, files, env vars `SHIFTBOSS_*`).
- **Migrations live in `Store.migrate()`** and must be safe to re-run: `CREATE TABLE IF NOT EXISTS`,
  `PRAGMA table_info` before `ALTER TABLE`. Never rewrite an existing column in place.
- **UI**: black and white, colour only for state (red / amber / green). No gradients, no glow, no emoji.
  Use the helpers in `web/lib.tsx` (`Card`, `Seg`, `Hero`, `Bar`, `Dot`, `act`, `api`). Every screen must
  work at 390 px wide (the e2e check enforces no sideways scroll). Real `<button>`, `<a href>`,
  `<label>`. Copy in plain words.
- **Live data**: screens render from the SSE snapshot (`useSnap()`). Anything fetched separately must
  re-fetch when `snap.now` changes, so it stays live.
- **Tests**: new rules get a unit test in `test/core.test.ts` (pure functions and the in-memory `Store`).
  Changes to screens get a run of `bun test/e2e.ts` against a running server.
- **Commits**: small, with a body explaining why. No secrets, no `data/`, no binaries.

## Gotchas

- **Restarting**: if the server runs under `scripts/run.sh`, `npx kill-port 4400` restarts it with new code
  within ~3 s. Don't start a second copy. Server changes need that restart; for `web/` changes a page reload
  is enough under `bun run dev`.
- **Windows shells**: Git Bash rewrites arguments that start with `/` into paths. When sending slash
  commands to a herdr pane (`herdr agent prompt <pane> "/exit"`), set `MSYS_NO_PATHCONV=1`.
- **Names**: a pane's `name` (from `renameAgent`) wins over its terminal title.
- **Tests and the live terminal**: the real-host tests in `test/terminal-core.test.ts` and `test/stage7.test.ts` start
  their own hosts in throwaway folders. Run `bun test` with `SHIFTBOSS_DATA_DIR` and `HOME` pointing at a scratch
  folder, so nothing touches your own install.
- **Lead session**: `settings.leadSession` is a base name; `resolveLead` picks the highest
  `name-vN` running, so a replaced lead takes over the big card automatically.
- **Compiled server** (`bun build --compile`): `import.meta.dir` is virtual there, so the desktop app
  passes `SHIFTBOSS_DATA_DIR` and `SHIFTBOSS_PORT`.
