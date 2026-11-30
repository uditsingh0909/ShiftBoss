// Claude Code's prompts as its screen shows them: a permission prompt ("Do you want to proceed?" and its numbered
// options) and a question Claude asks with choices (its AskUserQuestion selector). Pure, so every rule is unit tested
// against screens; the host reads the prompt again with the same rules right before it types an answer, and types
// nothing unless what it reads then is the very prompt that was answered (samePrompt).
//
// The shapes follow what Claude Code 2.1.332 draws (docs/TERMINAL-CORE.md → "Prompt shapes"):
//  - every dialog sits under a solid rule ("────"), its title and body indented one or two columns;
//  - text longer than 80 columns or with a line break (a question, a command's description) is drawn with a left
//    gutter ("│ ") on every line: the gutter is not part of the text;
//  - an option row is "❯ 1. Label" (the pointer only on the focused row; ↑ or ↓ in its place on a list that scrolls),
//    a ✔ after the label of the option chosen before, its description on the lines under it;
//  - a multi-select row is "❯ 1. [ ] Label" / "  2. [✔] Label", with a "Submit" (or "Next") row under the options;
//  - Claude's question: a row of tabs on top (" ☐ Header " per question, "✔ Submit" and ← → when there are several),
//    the question, its options, the free-text row ("Type something."), a rule, "N. Chat about this", and the key
//    hint ("Enter to select · ↑/↓ to navigate · Esc to cancel"; "Tab/Arrow keys to navigate" with several questions);
//    after the last of several questions a page "Review your answers" with 1. Submit answers / 2. Cancel;
//  - an option with a preview draws the options in a 30-column list beside the preview ("n to add notes").
// On a terminal whose TERM is "linux" the symbols are ASCII: ">" for ❯, "[ ]" / "[×]" for ☐ / ☒, "√" for ✔.
//
// Being unsure is safe: a prompt not read with confidence (sure: false) is shown, never answered from the dashboard.
import type { NeedPrompt, PromptChoice, PromptChoiceKind } from '../../shared/types';

export type { NeedPrompt, PromptChoice, PromptChoiceKind };

/** A prompt as read from a screen, before this computer decides whether it applies answers to it (remote). `focus`:
 *  the option the pointer is on (not part of what makes two reads the same prompt). */
export type ScreenPrompt = Omit<NeedPrompt, 'remote'> & { focus?: number };

/** One numbered row: "❯ 1. Yes", "  2. No", "↓ 5. More". The label starts right after the number. */
const OPTION = /^(\s*)(?:([❯>›↑↓])\s*)?([1-9])[.)](?!\d)\s*(\S.*)$/;
/** How far short of the widest line a line may end and still count as cut by the pane's edge (a word that did not fit). */
const WRAP_SLACK = 16;
/** Lines that follow an option list directly and are never the rest of an option: Submit/Next, notes, key hints. */
const NOT_WRAPPED = /^\s*(?:[❯>]\s*)?(?:Submit|Next)$|^\s*Notes:|\b(?:Esc|Enter|Tab) to\b|↑\/↓|\bctrl\+|\bshift\+tab\b/i;
/** A solid rule (the top of a dialog). It may carry a name ("──── monitor ─"). */
const RULE = /^\s*[─━]{8,}/;
/** A dashed rule (around a command or a diff inside the dialog). */
const DASHED = /^\s*[╌┄┈-]{8,}\s*$/;
/** The corners or a crossing of a drawn box: the line is a rule. */
const BOX_EDGE = /^\s*[╭╰┌└├┏┗][─━┄╌]{3,}.*$/;
/** The question of a permission prompt. */
const PERM_Q = /^(?:(?:Do you want to|Would you like to)\b.*\?|Allow this .*\?)$/;
/** The free-text row of Claude's question selector (shown as its placeholder while empty). */
const TYPE_ROW = /^(?:Type something\.?|Other)$/;
/** The row of a permission prompt's option that takes words (its placeholder while empty). */
const WORDS_ROW = /^(?:Tell Claude what to change|and tell Claude what to do differently|and tell Claude what to do next)$/;
/** A checkbox in the row of questions above Claude's question. */
const TAB_BOX = /[☐☒☑]|\[[ x×]\]/g;
/** A multi-select option's box at the start of its label: "[ ]", "[✔]" ("[√]" on a linux console). */
const ROW_BOX = /^\[([ ✔√×x])\]\s*/;
/** The key hints of Claude's question selector. */
const ASK_HINT = /\bEnter to select\b|\bTab\/Arrow keys to navigate\b|\bto add notes\b|\bswitch questions\b/;
/** Claude Code's own setup and sign-in screens: never a prompt answered from elsewhere, whatever their wording. */
const NOT_A_TOOL_PROMPT = [/\bAPI key\b/i, /\btrust (?:this folder|the files|these settings)\b/i, /\bone you trust\b/i, /\bBypass Permissions mode\b/i,
  /\bSecurity notes:/i, /\bterminal setup\b/i, /\bSelect login method\b/i, /\bChoose the text style\b/i, /\bTerms\b[\s\S]*\b(?:accept|agree)\b/i];
const HINT_SUFFIX = /\s*\((?:esc|shift\+tab|tab|enter)\)$/i;

/** What a permission prompt's option does, from its wording; null when the wording is not one ShiftBoss knows. */
export function choiceKind(label: string): PromptChoiceKind | null {
  const l = label.replace(HINT_SUFFIX, '').trim();
  if (/^Yes[.!]?$/i.test(l) || /^Allow once$/i.test(l) || /^Yes, but ask again next time$/i.test(l)) return 'allow';
  // A plan sent to the cloud, or anything else that does more than answer: not a plain yes or no.
  if (/\bUltraplan\b/i.test(l)) return null;
  // "Yes, and don't ask again for …", "Yes, allow all edits during this session", "Yes, and always allow access to …",
  // "Yes, allow reading from …", "Yes, clear context and auto-accept edits": anything beyond a plain yes keeps working
  // after this prompt.
  if (/^Yes\b/i.test(l) || /^(?:Always allow|Allow)\b/i.test(l)) return 'allow_always';
  if (/^(?:No|Deny|Reject)\b/i.test(l) || WORDS_ROW.test(l) && !/next$/.test(l)) return 'deny';
  return null;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** A screen line with a drawn gutter or box side taken off ("│ text" → "  text"); `gutter` says one was there. */
interface Line { text: string; gutter: boolean }

function unbox(raw: string): Line {
  const l = raw.replace(/\s+$/, '');
  if (BOX_EDGE.test(l)) return { text: '─'.repeat(8), gutter: false };
  const m = l.match(/^(\s*)[│┃](?= |$)(.*)$/);
  if (!m) return { text: l, gutter: false };
  return { text: (m[1] + ' ' + m[2].replace(/\s[│┃]$/, '')).replace(/\s+$/, ''), gutter: true };
}

interface Row { n: number; label: string; more: string[]; line: number; pointer: string; box?: string }

/** The numbered rows that end lowest on the screen, 1..k in order; null when there are none. */
function optionBlock(lines: Line[]): { rows: Row[]; start: number; end: number } | null {
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].text.match(OPTION);
    if (m && m[3] === '1' && !/^Chat about this$/.test(clean(m[4]))) { start = i; break; }
  }
  if (start < 0) return null;
  const rows: Row[] = [];
  // How wide the screen's text runs: a line that reaches near it and goes on below with less indent was wrapped by
  // a pane narrower than the prompt (the terminal breaks it at a smaller indent, or at the first column).
  const width = Math.max(0, ...lines.map((l) => l.text.length));
  let col = 0, i = start, blanks = 0;
  for (; i < lines.length; i++) {
    const line = lines[i].text;
    const m = line.match(OPTION);
    if (m) {
      const n = Number(m[3]);
      if (n !== rows.length + 1) break;
      let label = m[4];
      const box = label.match(ROW_BOX);
      if (box) label = label.slice(box[0].length);
      // An option beside a preview: the list is 30 columns wide, the preview starts after a gap or a box side.
      label = label.split(/\s{3,}|\s?[│┃]/)[0];
      // The ✔ after the option chosen before (a question visited again).
      label = clean(label).replace(/\s+[✔√]$/, '');
      rows.push({ n, label, more: [], line: i, pointer: m[2] ?? '', ...(box ? { box: box[1] } : {}) });
      col = line.length - m[4].length + (box ? box[0].length : 0);
      blanks = 0;
      continue;
    }
    if (!line.trim()) { if (++blanks > 1) break; continue; }
    if (RULE.test(line) || DASHED.test(line)) break;
    // A wrapped label or the description under an option: indented at least to where the label starts, or, in a
    // narrow pane, any line right under one that ran to the edge (never a Submit row, notes or the key hints).
    const indent = line.length - line.trimStart().length;
    const prev = lines[i - 1]?.text ?? '';
    const wrapped = !blanks && indent < col - 1 && prev.trim() !== '' && prev.length >= width - WRAP_SLACK && !NOT_WRAPPED.test(line);
    if (blanks || (indent < col - 1 && !wrapped)) break;
    if (wrapped) {
      // The rest of the line it was cut from: the label (or the description) goes on.
      const r = rows[rows.length - 1];
      const text = clean(line.trim());
      if (r.more.length) r.more[r.more.length - 1] = clean(r.more[r.more.length - 1] + ' ' + text);
      else r.label = clean(r.label + ' ' + text);
      continue;
    }
    rows[rows.length - 1].more.push(clean(line.trimStart().split(/\s{3,}|\s?[│┃]/)[0]));
  }
  return { rows, start, end: i };
}

/** The lines right above `at` (skipping up to two blank lines), up to a rule or a blank line. A gutter line with no
 *  text is a blank line inside the text (a paragraph break of a question), not its end. */
function paragraphAbove(lines: Line[], at: number, max: number): { from: number; lines: string[] } {
  let i = at - 1, skipped = 0;
  while (i >= 0 && !lines[i].text.trim() && !lines[i].gutter && skipped < 2) { i--; skipped++; }
  const out: string[] = [];
  for (; i >= 0 && out.length < max; i--) {
    const l = lines[i];
    if ((!l.text.trim() && !l.gutter) || RULE.test(l.text) || DASHED.test(l.text)) break;
    out.unshift(l.text);
  }
  return { from: i + 1, lines: out };
}

/** The row of tabs over Claude's question: one box per question, "✔ Submit" and arrows when there are several. */
function tabRow(text: string): { headers: string[]; submit: boolean } | null {
  const t = clean(text);
  const boxes = t.match(TAB_BOX)?.length ?? 0;
  const submit = /(?:^|\s)[✔√]\s*Submit\b/.test(t);
  if (!boxes && !submit) return null;
  if (!boxes && !/^←/.test(t)) return null;
  const headers = t.replace(/^←\s*/, '').replace(/\s*→$/, '').replace(/(?:^|\s)[✔√]\s*Submit\b/, '')
    .split(TAB_BOX).map(clean).filter(Boolean);
  return { headers, submit };
}

/**
 * Read the prompt on a pane's visible screen (not its scrollback). Null when no numbered prompt is on it. `sure` says
 * whether every part was found and understood; only a sure, single-choice prompt may be answered from elsewhere.
 */
export function readPrompt(screen: string): ScreenPrompt | null {
  const lines = screen.split('\n').slice(-100).map(unbox);
  const block = optionBlock(lines);
  if (!block) return null;
  const all = block.rows;
  // What is under the options: the Submit row of a multi-select, "N. Chat about this" after a rule, the key hints.
  const below = lines.slice(block.end, block.end + 10).map((l) => l.text);
  const chatAt = all.findIndex((r) => r.label === 'Chat about this');
  let chat = chatAt >= 0 && chatAt === all.length - 1;
  if (!chat) chat = below.some((l) => { const m = l.match(OPTION); return !!m && Number(m[3]) === all.length + 1 && clean(m[4]) === 'Chat about this'; });
  // "Chat about this" leaves the question unanswered: never offered as an answer.
  const rows = chatAt >= 0 && chatAt === all.length - 1 ? all.slice(0, -1) : all;
  if (rows.length < 2) return null;
  const submitRow = below.slice(0, 2).some((l) => /^\s*(?:[❯>]\s*)?(?:Submit|Next)$/.test(l));
  const hints = below.join('\n');
  const multiSelect = rows.some((r) => r.box !== undefined) || submitRow;
  const preview = /\bto add notes\b/.test(hints) || lines.some((l) => /^\s*Notes:/.test(l.text) || /No preview available/.test(l.text));
  const typeRow = rows.findIndex((r) => TYPE_ROW.test(r.label));
  const review = rows.length === 2 && rows[0].label === 'Submit answers' && rows[1].label === 'Cancel';

  const para = paragraphAbove(lines, block.start, 30);
  const texts = para.lines.map(clean);
  // A permission prompt: its question is the last line(s) above the options, "Do you want to …?".
  let qi = -1;
  for (let k = texts.length - 1; k >= 0 && k >= texts.length - 3; k--) if (/^(?:Do you want to|Would you like to|Allow this)\b/.test(texts[k])) { qi = k; break; }
  const permQ = qi >= 0 ? clean(texts.slice(qi).join(' ')) : '';
  const asks = typeRow >= 0 || chat || multiSelect || preview || review || ASK_HINT.test(hints);
  const setup = NOT_A_TOOL_PROMPT.some((re) => re.test(lines.map((l) => l.text).join('\n')));
  let p: ScreenPrompt;
  if (permQ && PERM_Q.test(permQ) && !asks) p = permission(lines, para.from + qi, permQ, rows);
  else p = question(lines, para, rows, { typeRow, multiSelect, preview, review, hints, asks });
  if (setup) p.sure = false;
  const focus = rows.find((r) => r.pointer === '❯' || r.pointer === '>' || r.pointer === '›');
  return focus ? { ...p, focus: focus.n } : p;
}

function permission(lines: Line[], qLine: number, question: string, rows: Row[]): ScreenPrompt {
  // The frame: from the solid rule above the question (at most 60 lines up) down to it.
  let top = qLine - 1;
  while (top >= 0 && qLine - top < 60 && !RULE.test(lines[top].text)) top--;
  const framed = top >= 0 && RULE.test(lines[top].text);
  let body = lines.slice(framed ? top + 1 : Math.max(0, qLine - 12), qLine).map((l) => l.text);
  // Unframed (an older or a squeezed screen): only the block of lines touching the question.
  if (!framed) { const p = paragraphAbove(lines, qLine, 12); body = lines.slice(p.from, qLine).map((l) => l.text); }
  const dashed = body.map((l, i) => (DASHED.test(l) ? i : -1)).filter((i) => i >= 0);
  const firstText = body.findIndex((l) => l.trim() && !DASHED.test(l));
  const title = firstText >= 0 ? clean(body[firstText]) : '';
  let detailLines: string[];
  if (dashed.length >= 2) detailLines = body.slice(dashed[0] + 1, dashed[dashed.length - 1]).filter((l) => !DASHED.test(l));
  else detailLines = body.slice(firstText + 1).filter((l) => !DASHED.test(l));
  const detail = cut(detailLines.map((l) => l.trim()).filter(Boolean).join('\n'), 2000);
  const choices: PromptChoice[] = rows.map((r) => {
    // A permission option's extra lines are its label, wrapped; a key hint under it ("shift+tab to approve with
    // this feedback") is its description.
    let at = r.more.findIndex((m) => /^(?:shift\+tab|ctrl\+|tab|esc)\b/i.test(m));
    if (at < 0) at = r.more.length;
    const desc = r.more.slice(at);
    const label = cut(clean([r.label, ...r.more.slice(0, at)].join(' ')), 200);
    const kind = choiceKind(label);
    return { n: r.n, label, kind: kind ?? 'other', ...(desc.length ? { description: cut(clean(desc.join(' ')), 300) } : {}), ...(WORDS_ROW.test(label) ? { input: true } : {}) };
  });
  const kinds = choices.map((c) => choiceKind(c.label));
  const sure = rows.length <= 9 && rows.every((r) => r.box === undefined)
    && kinds.every((k) => k !== null)
    && kinds.some((k) => k === 'allow' || k === 'allow_always') && kinds.some((k) => k === 'deny');
  return { type: 'permission', title, question: cut(question, 2000), detail, choices, multi: false, sure };
}

function question(lines: Line[], para: { from: number; lines: string[] }, rows: Row[],
  o: { typeRow: number; multiSelect: boolean; preview: boolean; review: boolean; hints: string; asks: boolean }): ScreenPrompt {
  // Above the question: the row of tabs, on its own line (after a blank line) or as the paragraph's first line.
  let texts = para.lines.map(clean);
  let tabs: ReturnType<typeof tabRow> = null;
  let tabText = '';
  if (texts.length && tabRow(texts[0])) { tabText = texts[0]; tabs = tabRow(texts[0]); texts = texts.slice(1); }
  else {
    const above = paragraphAbove(lines, para.from, 2).lines.map(clean);
    const last = above[above.length - 1];
    if (last && tabRow(last)) { tabText = last; tabs = tabRow(last); }
  }
  // Several questions: a box per question in the tabs, or the hint for moving between them.
  const several = (tabs?.headers.length ?? 0) >= 2 || /\bTab\/Arrow keys to navigate\b|\bswitch questions\b/.test(o.hints) || o.review;
  const choices: PromptChoice[] = rows.map((r, i) => {
    if (i === o.typeRow) return { n: r.n, label: cut(r.label, 200), kind: 'other', input: true };
    const description = r.more.length ? cut(clean(r.more.join(' ')), 300) : undefined;
    if (o.review) return { n: r.n, label: r.label, kind: i === 0 ? 'allow' : 'deny' };
    return { n: r.n, label: cut(r.label, 200), kind: 'allow', ...(description ? { description } : {}) };
  });
  // The page that sends the answers to several questions: its heading is the question.
  const q = o.review && lines.some((l) => clean(l.text) === 'Review your answers') ? 'Review your answers' : cut(clean(texts.join(' ')), 2000);
  // Sure only with what marks Claude's own question selector: its free-text row, last, and a question above; one
  // question, one choice, no preview beside the options.
  const sure = !!q && o.asks && o.typeRow === rows.length - 1 && !several && !o.multiSelect && !o.preview && !o.review
    && rows.length <= 9 && rows.every((r) => r.label !== '');
  const title = tabs ? cut(tabs.headers.join(' · ') || clean(tabText), 200) : '';
  return { type: 'question', title, question: q, detail: '', choices, multi: several || o.multiSelect, sure };
}

/**
 * One page of Claude's question form as the screen shows it, for typing an answer page by page (server/terminal/form.ts):
 * a question page (its question, its numbered rows with their boxes, the Submit/Next row of a multi-select, where the
 * pointer is) or the page that sends the answers ("Review your answers", its text). Null when neither is on screen.
 */
export interface FormPage {
  kind: 'question' | 'review';
  /** The question as shown, its lines joined ('Review your answers' on that page). */
  question: string;
  /** The numbered rows, "Chat about this" left out. `checked`: a multi-select row's box. `label`: a free-text row's
   *  placeholder while empty, else the words in it (their first line). */
  rows: { n: number; label: string; checked?: boolean }[];
  /** Rows with boxes, or a Submit/Next row under them. */
  multi: boolean;
  /** The row under a multi-select's options: 'Submit' (last question) or 'Next'. */
  submit: 'Submit' | 'Next' | null;
  /** Where the pointer is: a row's number, the Submit/Next row, the "Chat about this" row, or not found. */
  focus: number | 'submit' | 'chat' | null;
  /** Options beside a preview box ("n to add notes"): a digit only moves the pointer there. */
  preview: boolean;
  /** The review page's text between its heading and its options, whitespace collapsed ('' on a question page). */
  text: string;
}

const POINTER = /^[❯>›]$/;

export function readFormPage(screen: string): FormPage | null {
  const lines = screen.split('\n').slice(-100).map(unbox);
  const block = optionBlock(lines);
  if (!block) return null;
  const all = block.rows;
  const below = lines.slice(block.end, block.end + 10).map((l) => l.text);
  let focus: FormPage['focus'] = null;
  const chatAt = all.findIndex((r) => r.label === 'Chat about this');
  const rows = chatAt >= 0 && chatAt === all.length - 1 ? all.slice(0, -1) : all;
  if (chatAt >= 0 && chatAt === all.length - 1 && POINTER.test(all[chatAt].pointer)) focus = 'chat';
  for (const l of below) {
    const m = l.match(OPTION);
    if (m && clean(m[4]) === 'Chat about this' && POINTER.test(m[2] ?? '')) focus = 'chat';
  }
  let submit: FormPage['submit'] = null;
  for (const l of below.slice(0, 2)) {
    const m = l.match(/^\s*([❯>›])?\s*(Submit|Next)$/);
    if (m) { submit = m[2] as 'Submit' | 'Next'; if (m[1]) focus = 'submit'; break; }
  }
  const at = rows.find((r) => POINTER.test(r.pointer));
  if (at) focus = focus === null ? at.n : null; // two pointers: not a page to type into
  const hints = below.join('\n');
  const preview = /\bto add notes\b/.test(hints) || lines.some((l) => /^\s*Notes:/.test(l.text) || /No preview available/.test(l.text));
  const out = (kind: FormPage['kind'], question: string, text = ''): FormPage => ({
    kind, question, text, preview, submit, focus,
    multi: rows.some((r) => r.box !== undefined) || submit !== null,
    rows: rows.map((r) => ({ n: r.n, label: r.label, ...(r.box !== undefined ? { checked: r.box !== ' ' } : {}) })),
  });
  const heading = lines.findIndex((l) => clean(l.text) === 'Review your answers');
  if (rows.length === 2 && rows[0].label === 'Submit answers' && rows[1].label === 'Cancel') {
    if (heading < 0 || heading > block.start) return null;
    return out('review', 'Review your answers', clean(lines.slice(heading + 1, block.start).map((l) => l.text).join(' ')));
  }
  const para = paragraphAbove(lines, block.start, 30);
  let texts = para.lines.map(clean);
  if (texts.length && tabRow(texts[0])) texts = texts.slice(1);
  const q = clean(texts.join(' '));
  return q ? out('question', q) : null;
}

/** What identifies a prompt: two reads are the same prompt exactly when these are equal. */
export function promptKey(p: Pick<ScreenPrompt, 'type' | 'title' | 'question' | 'detail' | 'choices' | 'multi'>): string {
  return JSON.stringify([p.type, p.title, p.question, p.detail, p.multi, p.choices.map((c) => [c.n, c.label, c.kind, c.description ?? '', !!c.input])]);
}

export const samePrompt = (a: Parameters<typeof promptKey>[0], b: Parameters<typeof promptKey>[0]) => promptKey(a) === promptKey(b);

/** Is a prompt on this screen, by its shape: a permission question over its options, or Claude's question selector? */
export function promptOnScreen(screen: string): boolean {
  const p = readPrompt(screen);
  if (!p) return false;
  if (p.type === 'permission') return true;
  return p.sure || p.multi || p.choices.some((c) => c.input);
}

/** The words that may go with an answer, as they are typed: one line, no control characters, at most 2,000 characters. */
export function answerText(text: unknown): string {
  return typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
}
