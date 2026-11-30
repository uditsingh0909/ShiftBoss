// Stage 5: Claude Code sessions in a named terminal (`shiftboss tui --terminal <name>`) are on the board like those in
// the main one. The engine keeps one driver; this wraps it and adds every named terminal whose host runs: their
// sessions are listed with the terminal's name, and a pane id carries it (`@<name>/p3`), so a prompt, an Esc, an
// answer or a close reaches that terminal's host. Each named host is the same host code with the same guards
// (refuseKeys and the screen checks right before a write), so every safety rule holds there as in the main one.
// Listing never starts a named host: only the ones running are asked.
import type { ChooseRequest, ChooseResult, FormRequest, FormResult, PaneRect, TerminalAgent, TerminalDriver } from './types';

/** `@<name>/<id>`: a pane or tab of a named terminal. The main terminal's ids (p3, t2) and the other terminal's (w5:p1) never start with @. */
const NAMED_ID = /^@([a-z][a-z0-9_-]{0,31})\/([pt]\d{1,6})$/;

export const namedId = (name: string, id: string) => `@${name}/${id}`;

/** The terminal's name and its own id, or null for an id of the main terminal. */
export function splitNamedId(id: string): { name: string; inner: string } | null {
  const m = NAMED_ID.exec(id);
  return m ? { name: m[1], inner: m[2] } : null;
}

/** Where the named terminals come from: the names whose host runs now, and one driver per name (made once). */
export interface NamedSource { running(): string[]; driver(name: string): TerminalDriver }

/** A named terminal's agents, with ids that say which terminal they are in. */
export function tagAgents(name: string, agents: TerminalAgent[]): TerminalAgent[] {
  return agents.map((a) => ({ ...a, pane_id: namedId(name, a.pane_id), ...(a.tab_id ? { tab_id: namedId(name, a.tab_id) } : {}), workspace_id: `@${name}/${a.workspace_id}`, terminal: name }));
}

/** The main driver with the named terminals beside it. Every method the main driver has keeps working as it did. */
export function withNamed(main: TerminalDriver, src: NamedSource): TerminalDriver {
  const route = <T>(id: string, onNamed: (d: TerminalDriver, inner: string, name: string) => T, onMain: () => T): T => {
    const n = splitNamedId(id);
    return n ? onNamed(src.driver(n.name), n.inner, n.name) : onMain();
  };
  const fromNamed = async (workspace: string): Promise<TerminalAgent[]> => {
    const all = await Promise.all(src.running().map(async (name) => {
      try { return tagAgents(name, await src.driver(name).list(workspace)); } catch { return []; } // a named host that does not answer: not listed this round
    }));
    return all.flat();
  };
  const own: Partial<TerminalDriver> & { namedDriver(name: string): TerminalDriver } = {
    namedDriver: (name: string) => src.driver(name),
    async list(workspace: string) { const [a, b] = await Promise.all([main.list(workspace), fromNamed(workspace)]); return [...a, ...b]; },
    ...(main.listOwn ? { async listOwn(workspace: string) { const [a, b] = await Promise.all([main.listOwn!(workspace), fromNamed(workspace)]); return [...a, ...b]; } } : {}),
    legacyPane: (pane: string) => (splitNamedId(pane) ? false : main.legacyPane?.(pane) ?? false),
    read: (pane: string, lines?: number) => route(pane, (d, p) => d.read(p, lines), () => main.read(pane, lines)),
    layout: (pane: string): Promise<PaneRect[]> => route(pane, async () => [], () => main.layout(pane)),
    prompt: (pane: string, text: string) => route(pane, (d, p) => d.prompt(p, text), () => main.prompt(pane, text)),
    interrupt: (pane: string) => route(pane, (d, p) => d.interrupt(p), () => main.interrupt(pane)),
    focus: (pane: string) => route(pane, (d, p) => d.focus(p), () => main.focus(pane)),
    close: (pane: string) => route(pane, (d, p) => d.close(p), () => main.close(pane)),
    renamePane: (pane: string, label: string) => route(pane, (d, p) => d.renamePane(p, label), () => main.renamePane(pane, label)),
    renameAgent: (pane: string, name: string) => route(pane, (d, p) => d.renameAgent(p, name), () => main.renameAgent(pane, name)),
    renameTab: (tab: string, label: string) => route(tab, (d, t) => d.renameTab(t, label), () => main.renameTab(tab, label)),
    movePane: (pane: string, tab: string, target: string, split: 'right' | 'down') => {
      const a = splitNamedId(pane), b = splitNamedId(tab);
      if ((a?.name ?? null) !== (b?.name ?? null)) return Promise.reject(new Error('a session cannot move between terminals; it stays where it is'));
      return a ? src.driver(a.name).movePane(a.inner, b!.inner, splitNamedId(target)?.inner ?? target, split) : main.movePane(pane, tab, target, split);
    },
    movePaneToNewTab: (pane: string, label: string) => route(pane, async (d, p, name) => namedId(name, await d.movePaneToNewTab(p, label)), () => main.movePaneToNewTab(pane, label)),
  };
  // The optional ones, only when the main driver has them (a caller checks for them).
  if (main.screen) own.screen = (pane: string) => route(pane, (d, p) => (d.screen ? d.screen(p) : Promise.reject(new Error('that terminal cannot read a screen'))), () => main.screen!(pane));
  if (main.canChoose) own.canChoose = (pane: string) => route(pane, (d, p) => !!d.canChoose?.(p), () => main.canChoose!(pane));
  if (main.choose) own.choose = (pane: string, req: ChooseRequest): Promise<ChooseResult> => route(pane, (d, p) => (d.choose ? d.choose(p, req) : Promise.reject(new Error('that terminal cannot take an answer'))), () => main.choose!(pane, req));
  if (main.canAnswerForm) own.canAnswerForm = (pane: string) => route(pane, (d, p) => !!d.canAnswerForm?.(p), () => main.canAnswerForm!(pane));
  if (main.answerForm) own.answerForm = (pane: string, req: FormRequest): Promise<FormResult> => route(pane, (d, p) => (d.answerForm ? d.answerForm(p, req) : Promise.reject(new Error('that terminal cannot take answers'))), () => main.answerForm!(pane, req));
  return new Proxy(main, {
    get(target, key, recv) {
      if (Object.hasOwn(own, key)) return (own as any)[key];
      const v = Reflect.get(target, key, recv);
      return typeof v === 'function' ? v.bind(target) : v;
    },
    has(target, key) { return Object.hasOwn(own, key) || Reflect.has(target, key); },
  });
}
