// Stage 6: the question a close asks when a workspace would go. As the other app does, the view asks whenever a
// workspace would go (closing a workspace, its last tab, or the last pane of its last tab), in a red box with the
// workspace and how many panes it has; `tui.confirm_close: false` turns that question off. ShiftBoss's own question
// stays for the rest: closing a Claude Code session ends it, so that is asked even when no workspace goes (app.ts).
// Pure.
import { isPlain, tabsOf, workspaceText, type HostList } from './sidebar';

export interface CloseQuestion { title: string; detail: string }

/** The question when closing this would take a workspace away (and the setting does not turn it off); else null. */
export function closeQuestion(list: HostList, what: 'pane' | 'tab' | 'workspace', id: string, o: { confirmClose?: boolean } = {}): CloseQuestion | null {
  const pane = what === 'pane' ? list.panes.find((p) => p.pane_id === id) : undefined;
  const tabId = what === 'tab' ? id : pane?.tab_id;
  const tab = tabId ? list.tabs.find((t) => t.tab_id === tabId) : undefined;
  const wsId = what === 'workspace' ? id : tab?.workspace_id;
  const ws = list.workspaces.find((w) => w.workspace_id === wsId);
  if (!ws || (what !== 'workspace' && !tab) || (what === 'pane' && !pane)) return null;
  const liveTabs = tabsOf(list, ws.workspace_id).filter((t) => list.panes.some((p) => p.tab_id === t.tab_id));
  const wsPanes = list.panes.filter((p) => liveTabs.some((t) => t.tab_id === p.tab_id));
  const tabPanes = tab ? list.panes.filter((p) => p.tab_id === tab.tab_id) : [];
  const goes = what === 'workspace' || (what === 'tab' ? liveTabs.length <= 1 : liveTabs.length <= 1 && tabPanes.length <= 1);
  const ending = (what === 'pane' ? [pane!] : what === 'tab' ? tabPanes : wsPanes).filter((p) => !isPlain(p)).length;
  const sessions = ending === 1 ? 'It ends a Claude Code session.' : `It ends ${ending} Claude Code sessions.`;
  if (!goes || o.confirmClose === false) return null;
  const n = wsPanes.length;
  return { title: 'Close workspace?', detail: `${workspaceText(ws)} — ${n} pane${n === 1 ? '' : 's'}${ending ? '. ' + sessions : ''}` };
}
