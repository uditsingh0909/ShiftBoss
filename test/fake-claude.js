// TEST ONLY. A stand-in for Claude Code, run by bun (the tests copy it to a file named `claude` with a #! line).
// It does what the real one does as far as ShiftBoss's terminal can see:
//  - `--settings <file or JSON>`: for each event it runs the hook commands named there the way Claude Code does
//    (`sh -c <command>` with the event's JSON on stdin). Without --settings no hook runs, as with the real one.
//  - `--session-id <id>` / `--resume <id>` / `--model <m>`. A session is remembered with the folder it started in
//    (FAKE_CLAUDE_STATE, default ~/.fake-claude), and `--resume` finds it only from that folder.
//  - Lines typed: `exit` ends it (SessionEnd, prompt_input_exit), `quit <n>` ends it with that exit code, `/clear`
//    starts a new session id in the same program, `crash` kills it with no SessionEnd, `work` is a turn that takes
//    four seconds; anything else is a prompt (UserPromptSubmit, a reply, Stop).
//  - Prompts, drawn the way Claude Code 2.1.332 draws them (`screens` below, also used by test/prompt.test.ts):
//      ask [command]   a Bash permission prompt in the older wording (1. Yes / 2. Yes, and don't ask again … /
//                      3. No, and tell Claude what to do differently (esc))
//      perm <shape>    a permission prompt of 2.1.332: bash, bash-long, edit, write, multiedit, notebook, fetch,
//                      search, mcp, task, plan, read-outside, connection
//      askq            a question with choices (two options and "Type something.")
//      askq <shape>    long (a question with the gutter), multi (multiSelect), several (four questions), form (three
//                      questions, the second a multiSelect), preview
//    Like Claude Code it reads keys one by one then: a digit picks that option at once, no Enter (a digit on a row
//    that takes words moves to it; the words then Enter send them); ↑ ↓ move, Enter picks the focused row; on a
//    multi-select a digit toggles and Enter on Submit/Next goes on; with several questions an answer moves to the
//    next one and the last page sends them all with 1. Submit answers; the digit of "Chat about this" ends the
//    question without an answer; Esc refuses. Every key it gets while asking is appended to <state>/keys.log as
//    {prompt, key}, and every answer to <state>/answers.log, so a test sees exactly what was typed into a prompt.
//    With FAKE_CLAUDE_TRANSCRIPTS=1 a question is also written to the transcript as Claude Code writes it (its
//    AskUserQuestion tool call, then the tool result once answered).
// Every start is appended to <state>/calls.log as {args, cwd, session, pid} so a test can see what was typed.
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------- how Claude Code 2.1.332 draws its prompts (pure) ----------

const RULE_CH = '─';
const sym = (linux) => (linux
  ? { ptr: '>', off: '[ ]', on: '[×]', tick: '√' }
  : { ptr: '❯', off: '☐', on: '☒', tick: '✔' });

/** Word wrap to `width` columns (long words are cut), as Ink wraps a text box. */
function wrap(text, width) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/ +/)) {
      let w = word;
      while (w.length > width) { if (line) { out.push(line); line = ''; } out.push(w.slice(0, width)); w = w.slice(width); }
      if (!line) line = w;
      else if (line.length + 1 + w.length <= width) line += ' ' + w;
      else { out.push(line); line = w; }
    }
    out.push(line);
  }
  return out;
}

/** Text that is long (over 80 columns) or has a line break gets the left gutter ("│ "), on every line. */
function gutterText(text, width, indent) {
  const pad = ' '.repeat(indent);
  if (!(String(text).includes('\n') || String(text).length > 80)) return wrap(text, width - indent).map((l) => pad + l);
  return wrap(text, width - indent - 2).map((l) => (l ? pad + '│ ' + l : pad + '│'));
}

/** A multi-select's free-text row among its checked values (as Claude Code names it). */
const OTHER = '__other__';

const cutTo = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s);

/**
 * Claude's question (AskUserQuestion) as drawn: `questions` as the tool gets them, `page` the question shown (its
 * length: the page that sends the answers), `answers` {question: label}, `checked` {question: [labels]} for a
 * multi-select (OTHER for its free-text row), `others` {question: words} in a multi-select's free-text row, `focus` the
 * focused row (0-based; options, then the free-text row, then Submit, then the chat row).
 */
function askScreen({ questions, page = 0, answers = {}, checked = {}, others = {}, focus = 0, width = 80, linux = false, typing = null }) {
  const s = sym(linux);
  const L = [];
  const rule = RULE_CH.repeat(width);
  const single = questions.length === 1 && !questions[0].multiSelect;
  // the row of tabs
  const headers = questions.map((q, i) => q.header || `Q${i + 1}`);
  const box = (q) => (answers[q.question] !== undefined ? s.on : s.off);
  const room = width - 4 - (single ? 0 : 10);
  const each = Math.max(6, Math.floor(room / Math.max(1, questions.length)) - 4);
  const tabs = questions.map((q, i) => ` ${box(q)} ${headers.join('').length + questions.length * 4 > room ? cutTo(headers[i], each) : headers[i]} `).join('');
  L.push(rule);
  L.push(' ' + (single ? '' : '← ') + tabs + (single ? '' : ` ${s.tick} Submit  →`));
  L.push('');
  if (page >= questions.length) {
    // the page that sends the answers
    L.push(' Review your answers');
    L.push('');
    if (questions.some((q) => answers[q.question] === undefined)) { L.push(' ⚠ Some questions are unanswered'); L.push(''); }
    for (const q of questions) {
      if (answers[q.question] === undefined) continue;
      L.push(...gutterText(q.question, width, 2));
      L.push(`  → ${answers[q.question]}`);
    }
    L.push('');
    const opts = ['Submit answers', 'Cancel'];
    opts.forEach((o, i) => L.push(` ${focus === i ? s.ptr : ' '} ${i + 1}. ${o}`));
    return L.join('\n') + '\n';
  }
  const q = questions[page];
  L.push(...gutterText(q.question, width, 1));
  L.push('');
  const n = q.options.length + 1;
  const iw = String(n).length;
  if (q.options.some((o) => o.preview !== undefined)) {
    // options in a 30-column list beside the preview
    const left = q.options.map((o, i) => `${focus === i ? s.ptr : ' '} ${i + 1}. ${o.label}`.slice(0, 30).padEnd(30));
    const prev = String(q.options[Math.min(focus, q.options.length - 1)].preview || 'No preview available').split('\n');
    const rows = Math.max(left.length, prev.length + 2);
    const pw = width - 36;
    for (let i = 0; i < rows; i++) {
      const r = i === 0 ? '╭' + RULE_CH.repeat(pw) + '╮' : i === rows - 1 ? '╰' + RULE_CH.repeat(pw) + '╯' : '│ ' + (prev[i - 1] ?? '').slice(0, pw - 2).padEnd(pw - 2) + ' │';
      L.push(' ' + (left[i] ?? ' '.repeat(30)) + '  ' + r);
    }
    L.push('');
    L.push(' Notes: press n to add notes');
    L.push('');
    L.push(`   ${focus === q.options.length ? s.ptr : ' '} Chat about this`);
    L.push('');
    L.push(' Enter to select · ↑/↓ to navigate · n to add notes' + (questions.length > 1 ? ' · Tab to switch questions' : '') + ' · Esc to cancel');
    return L.join('\n') + '\n';
  }
  const picked = checked[q.question] ?? [];
  q.options.forEach((o, i) => {
    const ptr = focus === i ? s.ptr : ' ';
    if (q.multiSelect) {
      const head = ` ${ptr} ${`${i + 1}.`.padEnd(iw + 1)} [${picked.includes(o.label) ? s.tick : ' '}] `;
      const lw = width - head.length;
      wrap(o.label, lw).forEach((l, k) => L.push((k ? ' '.repeat(head.length) : head) + l));
      if (o.description) wrap(o.description, lw).forEach((l) => L.push(' '.repeat(head.length) + l));
    } else {
      const mark = answers[q.question] === o.label ? ` ${s.tick}` : '';
      const head = ` ${ptr} ${`${i + 1}.`.padEnd(iw + 1)} `;
      const lw = width - head.length;
      wrap(o.label + mark, lw).forEach((l, k) => L.push((k ? ' '.repeat(head.length) : head) + l));
      if (o.description) wrap(o.description, width - iw - 5).forEach((l) => L.push(' '.repeat(iw + 5) + l));
    }
  });
  const tptr = focus === q.options.length ? s.ptr : ' ';
  const placeholder = q.multiSelect ? 'Type something' : 'Type something.';
  // On a multi-select the free-text row has a box too, ticked by its digit or by words typed into it (2.1.332's d8).
  const words = q.multiSelect ? (others[q.question] ?? '') : typing;
  const otherBox = q.multiSelect ? `[${picked.includes(OTHER) ? s.tick : ' '}] ` : '';
  L.push(` ${tptr} ${`${n}.`.padEnd(iw + 1)} ${otherBox}${words === null || words === '' ? placeholder : words}`);
  if (q.multiSelect) L.push(` ${focus === n ? s.ptr : ' '}    ${page === questions.length - 1 ? 'Submit' : 'Next'}`);
  L.push(' ' + RULE_CH.repeat(width - 2));
  const chatAt = q.multiSelect ? n + 1 : n;
  L.push(` ${focus === chatAt ? s.ptr : ' '} ${n + 1}. Chat about this`);
  L.push('');
  L.push(' Enter to select · ' + (questions.length === 1 ? '↑/↓ to navigate' : 'Tab/Arrow keys to navigate') + ' · Esc to cancel');
  return L.join('\n') + '\n';
}

/**
 * A permission prompt as drawn: a rule, the title, what it is about (`body`: lines, with the gutter when long), the
 * question, the numbered options, the key hint. `focus` is the focused option (0-based).
 */
function permScreen({ title, body = [], question = 'Do you want to proceed?', options, hint = 'Esc to cancel · Tab to amend', focus = 0, width = 80, linux = false, above = [] }) {
  const s = sym(linux);
  const L = [...above, RULE_CH.repeat(width), ' ' + title];
  for (const b of body) {
    if (b === '---') L.push(' ' + '╌'.repeat(width - 2));
    else if (typeof b === 'object') L.push(...gutterText(b.text, width, b.indent ?? 2));
    else L.push(...wrap(b, width - 2).map((l) => '  ' + l));
  }
  L.push(...wrap(question, width - 1).map((l) => ' ' + l));
  options.forEach((o, i) => {
    const label = typeof o === 'string' ? o : o.label;
    const head = ` ${focus === i ? s.ptr : ' '} ${i + 1}. `;
    wrap(label, width - head.length).forEach((l, k) => L.push((k ? ' '.repeat(head.length) : head) + l));
    if (typeof o === 'object' && o.description) wrap(o.description, width - head.length).forEach((l) => L.push(' '.repeat(head.length) + l));
  });
  L.push('');
  L.push(' ' + hint);
  return L.join('\n') + '\n';
}

/** The prompts this stand-in can show (`perm <shape>`), with what each option answers. */
const PERMS = {
  bash: (cwd) => ({ title: 'Bash command', body: ['Create an empty probe file', 'touch probe-file.txt'], options: ['Yes', 'Yes, and don’t ask again for: touch *', 'No'] }),
  'bash-long': (cwd) => ({ title: 'Bash command', body: [{ text: 'Run the whole test suite for the API package with coverage and write the report next to the build output so it can be compared later', indent: 2 }, { text: 'bun test --coverage --coverage-reporter=lcov --coverage-dir=build/coverage packages/api/src packages/api/test --timeout 60000', indent: 2 }], options: ['Yes', 'Yes, and don’t ask again for: bun test *', 'No'] }),
  edit: (cwd) => ({ title: 'Edit file', body: ['src/app.ts', '---', ' 12 -  const port = 3000;', ' 12 +  const port = Number(process.env.PORT ?? 3000);', '---'], question: 'Do you want to make this edit to app.ts?', options: ['Yes', 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', 'No'], hint: 'Esc to cancel' }),
  write: (cwd) => ({ title: 'Create file', body: ['notes/todo.md', '---', '  1 # Todo', '  2 - one', '---'], question: 'Do you want to create todo.md?', options: ['Yes', 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', 'No'], hint: 'Esc to cancel' }),
  multiedit: (cwd) => ({ title: 'Edit file', body: ['src/server.ts', '---', ' 4 - import a from "a";', ' 4 + import a from "./a";', ' 9 - a();', ' 9 + await a();', '---'], question: 'Do you want to make this edit to server.ts?', options: ['Yes', 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', 'No'], hint: 'Esc to cancel' }),
  notebook: (cwd) => ({ title: 'Edit notebook', body: ['analysis.ipynb', '---', ' print(df.head())', '---'], question: 'Do you want to insert this cell into analysis.ipynb?', options: ['Yes', 'No'], hint: 'Esc to cancel' }),
  fetch: (cwd) => ({ title: 'Fetch', body: ['https://example.com/docs', 'Claude wants to fetch content from example.com'], question: 'Do you want to allow Claude to fetch this content?', options: ['Yes', 'Yes, and don’t ask again for example.com', 'No, and tell Claude what to do differently (esc)'], hint: 'Esc to cancel' }),
  search: (cwd) => ({ title: 'Tool use', body: ['WebSearch(query: "bun pty resize")', 'Claude wants to search the web'], options: ['Yes', 'Yes, and don’t ask again for WebSearch', 'No, and tell Claude what to do differently (esc)'], hint: 'Esc to cancel' }),
  mcp: (cwd) => ({ title: 'Tool use', body: ['github - create_issue(title: "Flaky test", repo: "acme/api") (MCP)', 'Create a new issue in a repository'], options: ['Yes', 'Yes, and don’t ask again for github - create_issue commands in ' + cwd, 'No, and tell Claude what to do differently (esc)'], hint: 'Esc to cancel' }),
  task: (cwd) => ({ title: 'Tool use', body: ['SendMessage(to: "reviewer", message: "Please look at the diff")'], options: ['Yes', 'Yes, and don’t ask again for SendMessage', 'No, and tell Claude what to do differently (esc)'], hint: 'Esc to cancel' }),
  plan: (cwd) => ({ title: 'Ready to code?', body: ['Here is Claude’s plan:', { text: '1. Add the setting\n2. Read it in the server\n3. Test both paths', indent: 2 }], question: 'Would you like to proceed?', options: ['Yes, clear context (23% used) and auto-accept edits', 'Yes, auto-accept edits', 'Yes, manually approve edits', { label: 'Tell Claude what to change', description: 'shift+tab to approve with this feedback' }], hint: 'ctrl-g to edit in Vim · Esc to cancel' }),
  'read-outside': (cwd) => ({ title: 'Read file', body: ['/etc/hosts'], question: 'Allow this read outside the working directories?', options: ['Yes, but ask again next time', 'No, and block reads outside the working directories from now on', 'No, and ask again next time'], hint: 'Esc to cancel' }),
  connection: (cwd) => ({ title: 'Network request outside of sandbox', body: ['Host: registry.npmjs.org'], question: 'Do you want to allow this connection?', options: ['Yes', 'Yes, and don’t ask again for registry.npmjs.org', 'No, and tell Claude what to do differently (esc)'], hint: 'Esc to cancel' }),
};
/** What the person answered, per option: the words the stand-in logs. */
const PERM_ANSWERS = { 'Yes': 'yes', 'Tell Claude what to change': 'no' };

const QUESTIONS = {
  short: [{ question: 'Which database should the cache use?', header: 'Database', multiSelect: false, options: [{ label: 'Redis', description: 'Fast, in memory' }, { label: 'SQLite', description: 'A file next to the app' }] }],
  long: [{ question: 'Should the promo badge on the pricing page show the yearly discount as a percentage, or the money saved per year, now that the plans have different prices in each currency?', header: 'Promo badge', multiSelect: false, options: [{ label: 'Percentage (Recommended)', description: 'Short and the same in every currency; the number is easy to compare across the three plans.' }, { label: 'Money saved', description: 'Says what it is worth, but the amount changes with the currency.' }, { label: 'No badge', description: 'Leave the page as it is.' }] }],
  multi: [{ question: 'Which checks should run before the merge?', header: 'Checks', multiSelect: true, options: [{ label: 'Unit tests', description: 'bun test' }, { label: 'Type check' }, { label: 'Lint' }] }],
  several: [
    { question: 'Which voice should the call use? Will sounds calm and clear; the others are there if you want a change.', header: 'Call voice', multiSelect: false, options: [{ label: 'Will (Recommended)', description: 'Calm, clear, the default' }, { label: 'Eric', description: 'Deeper' }, { label: 'Jessica', description: 'Brighter' }, { label: 'River', description: 'Softer' }] },
    { question: 'Which Floor should the phone show?', header: 'Floor', multiSelect: false, options: [{ label: 'Simple 2D Floor (Recommended)', description: 'Fast on every phone' }, { label: 'Same 3D Floor', description: 'Like the web' }, { label: 'Link to the web', description: 'Opens the browser' }] },
    { question: 'When should it be released?', header: 'Release', multiSelect: false, options: [{ label: 'Release overnight (Recommended)', description: 'Ready in the morning' }, { label: "Hold until I'm up", description: 'You press the button' }] },
    { question: 'When should it go to store review?', header: 'Store review', multiSelect: false, options: [{ label: 'Wait for my phone test (Recommended)', description: 'You test it first' }, { label: 'Submit when the audit is clean', description: 'No wait' }] },
  ],
  form: [
    { question: 'Which database should the cache use?', header: 'Database', multiSelect: false, options: [{ label: 'Redis', description: 'Fast, in memory' }, { label: 'SQLite', description: 'A file next to the app' }] },
    { question: 'Which checks should run before the merge?', header: 'Checks', multiSelect: true, options: [{ label: 'Unit tests', description: 'bun test' }, { label: 'Type check' }, { label: 'Lint' }] },
    { question: 'Where should the logs go?', header: 'Logs', multiSelect: false, options: [{ label: 'Files', description: 'Next to the app' }, { label: 'Standard output' }] },
  ],
  'multi-other': [{ question: 'Which checks should run before the merge?', header: 'Checks', multiSelect: true, options: [{ label: 'Unit tests', description: 'bun test' }, { label: 'Type check' }, { label: 'Lint' }] }],
  preview: [{ question: 'Which layout should the page use?', header: 'Layout', multiSelect: false, options: [{ label: 'Dark, rebuilt', preview: 'A dark page\nwith the Floor' }, { label: 'Light', preview: 'A light page' }] }],
};

const screens = { askScreen, permScreen, wrap, gutterText, PERMS, QUESTIONS };
module.exports = { screens };

// ---------- the stand-in itself ----------

if (require.main === module) main();

function main() {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const state = process.env.FAKE_CLAUDE_STATE || path.join(os.homedir(), '.fake-claude');
  fs.mkdirSync(state, { recursive: true });

  if (args.includes('--version')) { console.log('0.0.0 (fake Claude Code)'); process.exit(0); }

  let hooks = {};
  const settings = opt('--settings');
  if (settings) {
    try { hooks = JSON.parse(settings.trim().startsWith('{') ? settings : fs.readFileSync(settings, 'utf8')).hooks ?? {}; } catch { /* no hooks */ }
  }
  const resume = opt('--resume');
  const model = opt('--model');
  let sid = resume ?? opt('--session-id') ?? randomUUID();

  function hook(event, extra = {}) {
    const payload = JSON.stringify({ hook_event_name: event, session_id: sid, cwd: process.cwd(), ...extra });
    for (const g of hooks[event] ?? []) for (const h of g.hooks ?? []) spawnSync('sh', ['-c', h.command], { input: payload, env: process.env, stdio: ['pipe', 'ignore', 'ignore'] });
  }
  const remember = () => fs.writeFileSync(path.join(state, sid + '.session'), process.cwd());

  fs.appendFileSync(path.join(state, 'calls.log'), JSON.stringify({ args, cwd: process.cwd(), session: sid, pid: process.pid }) + '\n');
  if (resume) {
    let from = null;
    try { from = fs.readFileSync(path.join(state, sid + '.session'), 'utf8'); } catch { /* unknown session */ }
    if (from !== process.cwd()) { console.error(`No conversation found with session ID: ${sid}`); process.exit(1); }
  }
  remember();
  // T-105: as Claude Code does for --add-dir outside the folder it runs in: it asks first and waits (No, exit / Yes).
  const extra = opt('--add-dir');
  if (extra && path.relative(process.cwd(), path.resolve(extra)).startsWith('..')) {
    process.stdout.write(`\x1b[2J\x1b[H${'─'.repeat(60)}\n Adding a new directory: ${extra}\n\n Is this a directory you created or one you trust?\n\n ❯ 1. No, exit\n   2. Yes, add it\n\n Enter to confirm · Esc to cancel\n`);
    try { process.stdin.setRawMode?.(true); } catch { /* not a terminal */ }
    process.stdin.resume();
    return;
  }
  process.stdout.write('\x1b]0;✳ fake session\x07');
  console.log('fake claude ' + args.join(' '));
  hook('SessionStart', { source: resume ? 'resume' : 'startup', ...(model ? { model } : {}) });
  console.log('? for shortcuts');

  // With FAKE_CLAUDE_TRANSCRIPTS=1 every prompt and its reply are written where Claude Code writes them
  // (~/.claude/projects/<folder slug>/<session id>.jsonl), so ShiftBoss's chat (and a call) sees the lead answer.
  const replyTo = (line) => /Your call was just answered/.test(line) ? 'Hi, it is your lead. I called because: ' + line.replace(/^.*Why you called: /, '').slice(0, 80) : /Spoken on a voice call/.test(line) ? 'Short spoken answer to: ' + line.replace(/^.*?\) /, '').slice(0, 80) : 'Answer to: ' + line.slice(0, 80);
  const record = (entries) => {
    if (process.env.FAKE_CLAUDE_TRANSCRIPTS !== '1') return;
    const dir = path.join(os.homedir(), '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    fs.appendFileSync(path.join(dir, sid + '.jsonl'), entries.map((e) => JSON.stringify({ uuid: randomUUID(), timestamp: at, sessionId: sid, cwd: process.cwd(), ...e })).join('\n') + '\n');
  };
  function transcript(prompt, reply) {
    record([{ type: 'user', message: { role: 'user', content: prompt } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } }]);
  }

  const end = (reason, code) => { hook('SessionEnd', { reason }); process.exit(code); };
  const RULE = RULE_CH.repeat(60);
  const READY = `${RULE}\n❯ \n${RULE}\n  ? for shortcuts\n`;
  const width = () => Math.max(40, process.stdout.columns || 80);
  const linux = process.env.TERM === 'linux';
  // asking: { kind: 'perm' | 'question', what, shape, focus, typing?: string, ... }
  let asking = null;
  const log = (file, o) => fs.appendFileSync(path.join(state, file), JSON.stringify(o) + '\n');
  const raw = (on) => { try { process.stdin.setRawMode?.(on); } catch { /* not a terminal */ } };
  const draw = (text) => process.stdout.write('\x1b[2J\x1b[H' + text.replace(/\n/g, '\r\n'));

  function ask(command) {
    hook('PreToolUse');
    asking = { kind: 'perm', what: command, old: true };
    process.stdout.write(`\x1b[2J\x1b[H● Bash(${command})\n  ⎿  Waiting…\n\n${RULE}\n Bash command\n${'╌'.repeat(60)}\n ${command}\n${'╌'.repeat(60)}\n Do you want to proceed?\n`
      + ` ❯ 1. Yes\n   2. Yes, and don't ask again for ${command.split(' ')[0]} commands in ${process.cwd()}\n   3. No, and tell Claude what to do differently (esc)\n\n Esc to cancel\n`);
    hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    raw(true);
  }
  function perm(shape) {
    const make = PERMS[shape];
    if (!make) { console.log('no such prompt: ' + shape); return; }
    hook('PreToolUse');
    const spec = make(process.cwd());
    asking = { kind: 'perm', what: shape, spec, focus: 0 };
    drawPerm();
    hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    raw(true);
  }
  const drawPerm = () => draw(`● ${asking.spec.title}\n  ⎿  Waiting…\n\n` + permScreen({ ...asking.spec, focus: asking.focus, width: width(), linux }) + (asking.typing !== undefined ? '\n > ' + asking.typing : ''));
  function askq(shape) {
    hook('PreToolUse');
    const questions = QUESTIONS[shape] ?? QUESTIONS.short;
    const id = 'toolu_' + randomUUID().replace(/-/g, '').slice(0, 20);
    asking = { kind: 'question', what: questions[0].question, shape, questions, page: 0, answers: {}, checked: {}, others: {}, focus: 0, id };
    record([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] } }]);
    drawAsk();
    raw(true);
  }
  const drawAsk = () => draw(askScreen({ questions: asking.questions, page: asking.page, answers: asking.answers, checked: asking.checked, others: asking.others, focus: asking.focus, width: width(), linux, typing: asking.typing ?? null }));

  function answered(text, shown = text) {
    log('answers.log', { prompt: asking.kind, what: asking.what, answer: text });
    if (asking.kind === 'question') record([{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: asking.id, content: 'User has answered your questions: ' + text } ] } }]);
    asking = null;
    raw(false);
    process.stdout.write(`\x1b[2J\x1b[Hanswered ${shown}\r\n${READY.replace(/\n/g, '\r\n')}`);
    hook('PostToolUse'); hook('Stop');
  }

  function onPermKey(k) {
    const opts = asking.spec.options.map((o) => (typeof o === 'string' ? o : o.label));
    if (asking.typing !== undefined) {
      if (k === '\r' || k === '\n' || k === '\x1b[13u') return answered('no: ' + asking.typing);
      if (k.length === 1 && k >= ' ') { asking.typing += k; drawPerm(); }
      return;
    }
    if (k === '\x1b' || k === '\x1b[27u') return answered('esc');
    const pick = (i) => {
      const label = opts[i];
      if (label === 'Tell Claude what to change') { asking.focus = i; asking.typing = ''; drawPerm(); return; }
      // the label is logged; the screen says only which option, so it never looks like a prompt itself
      answered(PERM_ANSWERS[label] ?? label, 'option ' + (i + 1));
    };
    if (/^[1-9]$/.test(k)) { const i = Number(k) - 1; if (i < opts.length) pick(i); return; }
    if (k === '\x1b[A' || k === '\x1bOA') { asking.focus = Math.max(0, asking.focus - 1); drawPerm(); return; }
    if (k === '\x1b[B' || k === '\x1bOB') { asking.focus = Math.min(opts.length - 1, asking.focus + 1); drawPerm(); return; }
    if (k === '\r' || k === '\x1b[13u') pick(asking.focus);
  }

  function onAskKey(k) {
    const a = asking, qs = a.questions;
    const enter = k === '\r' || k === '\n' || k === '\x1b[13u';
    const q = qs[Math.min(a.page, qs.length - 1)];
    function next() { a.page++; a.focus = 0; if (qs.length === 1 && !q.multiSelect) return; drawAsk(); }
    function choose(label) {
      if (qs.length === 1 && !q.multiSelect) return answered(label);
      a.answers[q.question] = label.replace(/^text: /, '');
      next();
    }
    if (a.typing !== undefined) {
      if (enter) {
        const words = a.typing; a.typing = undefined;
        if (!words) { drawAsk(); return; }
        return choose('text: ' + words);
      }
      if (k === '\x1b' || k === '\x1b[27u') { a.typing = undefined; drawAsk(); return; }
      if (k.length === 1 && k >= ' ') { a.typing += k; drawAsk(); }
      return;
    }
    if (k === '\x1b' || k === '\x1b[27u') return answered('esc');
    if (a.page >= qs.length) {
      // the page that sends the answers
      const send = () => answered(qs.map((q) => `${q.header}=${a.answers[q.question] ?? '-'}`).join('; '));
      if (k === '1' || (enter && a.focus === 0)) return send();
      if (k === '2' || (enter && a.focus === 1)) return answered('cancel');
      if (k === '\x1b[A') { a.focus = 0; drawAsk(); }
      if (k === '\x1b[B') { a.focus = 1; drawAsk(); }
      if (k === '\x1b[D' || k === '\x1b[Z') { a.page--; a.focus = 0; drawAsk(); }
      return;
    }
    const n = q.options.length; // the free-text row is option n + 1
    const chatN = n + 2;
    const rows = q.multiSelect ? n + 3 : n + 2; // options, free text, (Submit), chat
    const lastRow = rows - 1;
    const list = a.checked[q.question] ?? (a.checked[q.question] = []);
    const toggle = (v) => { const at = list.indexOf(v); if (at >= 0) list.splice(at, 1); else list.push(v); };
    // A multi-select's free-text row while the pointer is on it: keys other than ↑ ↓ Tab Enter Esc are words in it,
    // and words tick it (empty words untick it), as 2.1.332's multi-select does.
    if (q.multiSelect && a.focus === n && k.length === 1 && k >= ' ' && k !== '\x7f') {
      const words = (a.others[q.question] ?? '') + k;
      a.others[q.question] = words;
      if (!list.includes(OTHER)) list.push(OTHER);
      drawAsk();
      return;
    }
    if (/^[1-9]$/.test(k)) {
      const d = Number(k);
      if (d === chatN && !q.multiSelect) return answered('chat about this');
      if (q.multiSelect) {
        // A digit toggles that row's box, the free-text row's too; the pointer stays where it is.
        if (d <= n) toggle(q.options[d - 1].label);
        else if (d === n + 1) toggle(OTHER);
        drawAsk();
        return;
      }
      if (d === n + 1) { a.focus = n; a.typing = ''; drawAsk(); return; }
      if (d > n) return;
      return choose(q.options[d - 1].label);
    }
    if (k === '\x1b[A' || k === '\x1bOA') { a.focus = Math.max(0, a.focus - 1); drawAsk(); return; }
    if (k === '\x1b[B' || k === '\x1bOB') { a.focus = Math.min(lastRow, a.focus + 1); drawAsk(); return; }
    if (k === '\x1b[C' || k === '\t') { if (qs.length > 1 || q.multiSelect) { a.page++; a.focus = 0; drawAsk(); } return; }
    if (k === '\x1b[D' || k === '\x1b[Z') { if (a.page > 0) { a.page--; a.focus = 0; drawAsk(); } return; }
    if (enter) {
      if (a.focus === lastRow) return answered('chat about this');
      if (a.focus === n && !q.multiSelect) { a.typing = ''; drawAsk(); return; }
      if (q.multiSelect && a.focus === n + 1) {
        // Submit/Next: the boxes in the order they were ticked, the free-text row's words last.
        a.answers[q.question] = [...list.filter((v) => v !== OTHER), ...(list.includes(OTHER) && a.others[q.question] ? [a.others[q.question]] : [])].join(', ');
        next();
        return;
      }
      if (q.multiSelect) { toggle(a.focus === n ? OTHER : q.options[a.focus].label); drawAsk(); return; }
      return choose(q.options[a.focus].label);
    }
  }

  function onKey(k) {
    log('keys.log', { prompt: asking.kind, key: k });
    if (asking.old) {
      if (asking.typing !== undefined) { if (k === '\r' || k === '\n') return answered('text: ' + asking.typing); asking.typing += k; process.stdout.write(k); return; }
      if (k === '\x1b') return answered('esc');
      if (k === '1') return answered('yes');
      if (k === '2') return answered('yes, always');
      if (k === '3') return answered('no');
      return; // anything else: nothing happens, as in Claude Code
    }
    if (asking.kind === 'perm') return onPermKey(k);
    return onAskKey(k);
  }

  function onLine(line) {
    const quit = line.match(/^quit (\d+)$/);
    if (line === 'exit' || line === '/exit') end('prompt_input_exit', 0);
    else if (quit) end('other', Number(quit[1]));
    else if (line === 'crash') process.kill(process.pid, 'SIGKILL');
    else if (line === '/clear') { hook('SessionEnd', { reason: 'clear' }); sid = randomUUID(); remember(); hook('SessionStart', { source: 'clear' }); console.log('cleared'); }
    else if (line === 'work') { hook('UserPromptSubmit'); console.log('✻ Thinking… (esc to interrupt)'); setTimeout(() => { process.stdout.write('\x1b[1A\x1b[2K? for shortcuts\n'); hook('Stop'); }, 4000); }
    else if (line === 'ask' || line.startsWith('ask ')) ask(line.slice(4).trim() || 'touch probe-file.txt');
    else if (line.startsWith('perm ')) perm(line.slice(5).trim());
    else if (line === 'askq' || line.startsWith('askq ')) askq(line.slice(5).trim() || 'short');
    else {
      hook('UserPromptSubmit');
      const reply = replyTo(line);
      transcript(line, reply);
      console.log('got: ' + line);
      hook('Stop');
    }
  }

  // Lines while nobody is asked (the terminal is in line mode then); single keys while a prompt is up (raw mode).
  // A key is one character, or one escape sequence (an arrow, a kitty-encoded key).
  let buf = '';
  process.stdin.on('data', (d) => {
    const text = d.toString();
    for (const k of text.match(/\x1b\[[0-9;:]*[A-Za-z~u]|\x1bO[A-Z]|\x1b|[\s\S]/g) ?? []) {
      if (asking) { onKey(k); continue; }
      for (const ch of k) {
        if (ch === '\n' || ch === '\r') { const line = buf; buf = ''; onLine(line); } else buf += ch;
      }
    }
  });
  process.stdin.on('end', () => end('other', 0));
  process.on('SIGHUP', () => end('other', 129));
  process.on('SIGTERM', () => end('other', 143));
}
