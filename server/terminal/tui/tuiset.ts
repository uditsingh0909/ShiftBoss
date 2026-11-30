// Stage 6: the view's numeric settings from the other app's [ui] that ShiftBoss reads under "tui" in
// shiftboss.config.json, each with its range. Pure; `shiftboss config check` uses the same table.

/** A setting, its range, and what it does (for the config check). */
export const TUI_NUMBERS: Record<string, { min: number; max: number; what: string }> = {
  mouse_scroll_lines: { min: 1, max: 20, what: 'lines one turn of the wheel scrolls a pane back' },
  sidebar_width: { min: 18, max: 36, what: "the open sidebar's width in columns, until it is dragged" },
};
/** The yes/no settings read under "tui" (stage 6), for the config check. */
export const TUI_SWITCHES = ['prompt_new_tab_name', 'sidebar_start_collapsed', 'confirm_close', 'copy_on_select'];

/** A numeric setting when it is a whole number in its range; else undefined (the default applies). */
export function tuiSetting(tui: Record<string, unknown> | undefined, key: keyof typeof TUI_NUMBERS & string): number | undefined {
  const v = tui?.[key], r = TUI_NUMBERS[key];
  return typeof v === 'number' && Number.isInteger(v) && r && v >= r.min && v <= r.max ? v : undefined;
}

/** What is wrong with these settings under "tui", for `shiftboss config check`. Pure. */
export function tuiSettingProblems(tui: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  for (const [k, r] of Object.entries(TUI_NUMBERS)) if (tui?.[k] !== undefined && tuiSetting(tui, k) === undefined) out.push(`tui.${k}: must be a whole number from ${r.min} to ${r.max} (${r.what})`);
  for (const k of TUI_SWITCHES) if (tui?.[k] !== undefined && typeof tui[k] !== 'boolean') out.push(`tui.${k}: must be true or false`);
  return out;
}
