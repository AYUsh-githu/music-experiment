/**
 * Pure keyboard-shortcut target guard shared by the global handler and QA tests.
 *
 * WHY outside DOM/React: `tsx` unit tests run cleanly without jsdom when target
 * inspection depends only on a small structural interface (`ShortcutTargetLike`).
 */

/** Attribute placed on controls (sliders) that own all keys while focused. */
export const OWNED_KEYS_ATTR = "data-sonic-keys";

/** Opt-in attribute allowing transport shortcuts inside a modal dialog. */
export const SHORTCUTS_PASSTHROUGH_ATTR = "data-sonic-shortcuts";
export const SHORTCUTS_PASSTHROUGH_VALUE = "transport";

/** Selector matching dialogs and menus whose roving focus / Esc rules conflict
 *  with global transport keys unless explicitly opted in. */
export const DIALOG_OR_MENU_SELECTOR = '[role="dialog"], [role="menu"]';
const OPTED_IN_DIALOG_SELECTOR =
  `[role="dialog"][${SHORTCUTS_PASSTHROUGH_ATTR}="${SHORTCUTS_PASSTHROUGH_VALUE}"]`;

export interface ShortcutTargetLike {
  tagName: string;
  isContentEditable: boolean;
  closest(selector: string): ShortcutTargetLike | null;
  hasAttribute(name: string): boolean;
}

/**
 * Returns true when global transport shortcuts must stand down for `target`:
 *  1. Text controls (`INPUT`, `TEXTAREA`, `SELECT`) and `contentEditable` nodes
 *     always own their keys — even inside an opted-in dialog.
 *  2. Otherwise, check the NEAREST ancestor matching `[role="dialog"], [role="menu"]`:
 *     - None → allow global shortcuts (`false`).
 *     - A `[role="menu"]` → always ignore (`true`).
 *     - A `[role="dialog"]` → ignore unless it carries `data-sonic-shortcuts="transport"`.
 */
export function shouldIgnoreShortcutTarget(target: ShortcutTargetLike | null): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;

  const nearest = target.closest(DIALOG_OR_MENU_SELECTOR);
  if (!nearest) return false;
  if (!nearest.hasAttribute(SHORTCUTS_PASSTHROUGH_ATTR)) return true;
  return nearest.closest(OPTED_IN_DIALOG_SELECTOR) !== nearest;
}
