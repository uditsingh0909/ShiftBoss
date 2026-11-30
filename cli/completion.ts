// `shiftboss completion <bash|zsh|fish|powershell>`: the script that completes shiftboss's commands in that shell.
// One table of commands and their words; each shell's script is made from it, so they never disagree. Session names
// complete from the running ShiftBoss (`shiftboss sessions --json`), quietly nothing when it is not running.

/** Each command, the words that may follow it, and whether a session name comes next. */
export const COMMANDS: Record<string, { subs?: string[]; session?: boolean; flags?: string[] }> = {
  status: {}, update: { flags: ['--check'] }, version: {}, help: {},
  tui: { flags: ['--help', '--nested', '--terminal'] }, attach: { session: true, flags: ['--terminal'] }, terminals: { flags: ['--json'] },
  terminal: { subs: ['ls', 'stop', 'update', 'delete', 'check', 'speed', 'move', 'help'], flags: ['--json', '--force', '--forget', '--now', '--all', '--dry-run', '--no-tui', '--terminal'] },
  sessions: { flags: ['--json'] }, api: { subs: ['schema'] },
  session: { subs: ['prompt', 'wait', 'get', 'interrupt', 'screen', 'lane', 'tidy', 'spawn', 'spawn-many', 'replace', 'replacements', 'outside', 'bring-in', 'cancel-replace', 'hold-replace', 'dismiss-replace'], session: true },
  prompt: { session: true, flags: ['--wait', '--status', '--timeout', '--json'] },
  wait: { session: true, flags: ['--status', '--timeout', '--match', '--regex', '--lines', '--screen', '--json'] },
  events: { flags: ['--json', '--type', '--session'] },
  workspace: { subs: ['list', 'create', 'rename', 'move', 'close', 'help'], flags: ['--cwd', '--label', '--env', '--focus', '--force', '--json'] },
  tab: { subs: ['list', 'create', 'rename', 'move', 'close', 'layout'], flags: ['--workspace', '--cwd', '--label', '--env', '--focus', '--force', '--json'] },
  pane: { subs: ['list', 'split', 'focus', 'read', 'rename', 'move', 'close', 'zoom', 'resize', 'swap', 'neighbour', 'process', 'clear'], flags: ['--direction', '--amount', '--with', '--on', '--off', '--toggle', '--cwd', '--label', '--env', '--focus', '--lines', '--screen', '--tab', '--new-tab', '--new-workspace', '--force', '--json'] },
  worktree: { subs: ['list', 'create', 'open', 'remove'], flags: ['--cwd', '--branch', '--base', '--path', '--label', '--focus', '--force', '--yes', '--json'] },
  task: { subs: ['add', 'stage', 'assign', 'new-session', 'note', 'link', 'show', 'update', 'send'] },
  tasks: { flags: ['--stage', '--session', '--json'] }, needs: { flags: ['--json'] }, need: { subs: ['answer', 'undo'] },
  promise: { subs: ['list', 'state', 'link'] }, monitor: { subs: ['add', 'list', 'report', 'pause', 'resume', 'stop', 'check', 'resolve', 'note', 'edit'] },
  intake: { subs: ['begin', 'checkpoint', 'pause', 'resume', 'run', 'resolve'] }, setup: { subs: ['status', 'lead', 'ask', 'backfill', 'done'], flags: ['--workspace', '--json'] },
  bot: { subs: ['status', 'manifest', 'connect', 'disconnect', 'test', 'dm', 'channel', 'send'] },
  settings: { subs: ['set'] }, mode: { subs: ['dry', 'ask', 'safe', 'auto'] }, instructions: { subs: ['add', 'set', 'undo'] },
  approvals: {}, approve: {}, reject: {}, report: { subs: ['plain', 'team', 'me'] }, health: {}, slack: { subs: ['sent', 'approve'] }, decide: {}, import: {}, audit: { subs: ['correct'] },
  config: { subs: ['check', 'path', 'default'] }, completion: { subs: ['bash', 'zsh', 'fish', 'powershell'] },
};

const names = () => Object.keys(COMMANDS).sort();
/** What `shiftboss sessions --json` gives, as one name a line, for a shell to read. */
const SESSIONS_SH = `shiftboss sessions --json 2>/dev/null | tr ',{' '\\n\\n' | sed -n 's/^ *"name": *"\\([^"]*\\)".*/\\1/p'`;

export const SHELLS = ['bash', 'zsh', 'fish', 'powershell'] as const;
export type Shell = (typeof SHELLS)[number];

export function completionScript(shell: Shell): string {
  const cmds = names();
  const cases = (fmt: (cmd: string, words: string) => string) => cmds.map((c) => { const x = COMMANDS[c]; const w = [...(x.subs ?? []), ...(x.flags ?? [])].join(' '); return w ? fmt(c, w) : ''; }).filter(Boolean).join('\n');
  const withSessions = cmds.filter((c) => COMMANDS[c].session);
  if (shell === 'bash') return `# shiftboss completion for bash. Add to ~/.bashrc:  eval "$(shiftboss completion bash)"
_shiftboss() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" cmd="\${COMP_WORDS[1]}" words=""
  if [ "$COMP_CWORD" -eq 1 ]; then COMPREPLY=( $(compgen -W "${cmds.join(' ')}" -- "$cur") ); return; fi
  case "$cmd" in
${cases((c, w) => `    ${c}) words="${w}" ;;`)}
  esac
  case "$cmd" in ${withSessions.join('|')}) [[ "$cur" != -* ]] && words="$words $(${SESSIONS_SH})" ;; esac
  COMPREPLY=( $(compgen -W "$words" -- "$cur") )
}
complete -F _shiftboss shiftboss
`;
  if (shell === 'zsh') return `#compdef shiftboss
# shiftboss completion for zsh. Add to ~/.zshrc:  eval "$(shiftboss completion zsh)"
_shiftboss() {
  local -a opts
  if (( CURRENT == 2 )); then opts=(${cmds.join(' ')}); compadd -a opts; return; fi
  case "$words[2]" in
${cases((c, w) => `    ${c}) opts=(${w}) ;;`)}
    *) opts=() ;;
  esac
  case "$words[2]" in ${withSessions.join('|')}) opts+=(\${(f)"$(${SESSIONS_SH})"}) ;; esac
  compadd -a opts
}
if (( $+functions[compdef] )); then compdef _shiftboss shiftboss; else autoload -Uz compinit && compinit && compdef _shiftboss shiftboss; fi
`;
  if (shell === 'fish') return `# shiftboss completion for fish. Save as ~/.config/fish/completions/shiftboss.fish:
#   shiftboss completion fish > ~/.config/fish/completions/shiftboss.fish
complete -c shiftboss -f
complete -c shiftboss -n __fish_use_subcommand -a "${cmds.join(' ')}"
${cases((c, w) => `complete -c shiftboss -n "__fish_seen_subcommand_from ${c}" -a "${w}"`)}
function __shiftboss_sessions
  shiftboss sessions --json 2>/dev/null | string match -rg '"name": *"([^"]*)"'
end
complete -c shiftboss -n "__fish_seen_subcommand_from ${withSessions.join(' ')}" -a "(__shiftboss_sessions)"
`;
  // PowerShell
  const table = cmds.map((c) => { const x = COMMANDS[c]; return `  '${c}' = @(${[...(x.subs ?? []), ...(x.flags ?? [])].map((w) => `'${w}'`).join(', ')})`; }).join('\n');
  return `# shiftboss completion for PowerShell. Add to your profile:  shiftboss completion powershell | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName shiftboss, shiftboss.exe -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $words = @{
${table}
  }
  $parts = $commandAst.CommandElements | ForEach-Object { $_.ToString() }
  if ($parts.Count -le 1 -or ($parts.Count -eq 2 -and $wordToComplete)) { $list = $words.Keys }
  else {
    $list = @($words[$parts[1]])
    if (@(${withSessions.map((c) => `'${c}'`).join(', ')}) -contains $parts[1] -and -not $wordToComplete.StartsWith('-')) {
      try { $list += (shiftboss sessions --json 2>$null | ConvertFrom-Json) | ForEach-Object { $_.name } } catch { }
    }
  }
  $list | Where-Object { $_ -like "$wordToComplete*" } | Sort-Object | ForEach-Object { [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_) }
}
`;
}
