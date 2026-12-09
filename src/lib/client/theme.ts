/**
 * Theme types + the pure resolution rules (Phase 9).
 *
 * Why this is a separate module from `settings.ts`: `ThemeScript` is rendered
 * from the SERVER layout and inlined into `<head>` before any bundle runs, so
 * the boot script must not import the settings store (which touches
 * `localStorage` at module scope and would be evaluated on the server). This
 * file is dependency-free — types, a storage key, and one resolver.
 *
 * The two modules must agree on the storage SHAPE. They agree because
 * `ThemeScript` reads the same `sonic:app-settings` object the store writes,
 * and takes only its `theme` field; every other key is ignored. That keeps a
 * theme choice in one settings row alongside quality/artwork, so the Settings
 * page writes it through the normal store instead of a second persistence path.
 */

/** The two palettes the app ships. There is deliberately no "system" option:
 *  a media-query preference is honoured only as the INITIAL default (see
 *  `resolveTheme`), after which the user's explicit choice always wins. Two
 *  themes, two buttons — a third state that silently re-themes a page the user
 *  already looked at is worse than one extra tap. */
export type Theme = "dark" | "light";

/** Matches STORAGE_KEY in settings.ts. Kept literal here so the inline boot
 *  script is standalone (see the note above). */
export const SETTINGS_STORAGE_KEY = "sonic:app-settings";

/** Persisted theme field name on AppSettings. */
export const THEME_FIELD = "theme";

/** Neutral default used when nothing is stored: dark, because the app was
 *  designed on a dark ground and a first-ever visitor should see the intended
 *  look before they have expressed a preference. */
export const DEFAULT_THEME: Theme = "dark";

export function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light";
}

/**
 * THE SINGLE RESOLUTION RULE, shared by the boot script and the client store so
 * they can never disagree and produce a flash.
 *
 *   1. An explicit stored choice wins, always.
 *   2. Otherwise follow `prefers-color-scheme` — a user who has told their OS
 *      they want light gets light on the first visit.
 *   3. Otherwise dark.
 *
 * `prefersLight` is passed in rather than read here so this stays a pure,
 * testable function with no `window` access.
 *
 * ⚠ THIS BODY MUST HAVE NO FREE VARIABLES. `ThemeScript.buildThemeScript()` splices
 * `resolveTheme.toString()` into an inline `<head>` script, so any module binding it
 * referenced — `isTheme`, `DEFAULT_THEME` — would be undefined at boot, the script's
 * `try` would throw, and its `catch` would silently pin EVERY user to the dark
 * fallback. That is what happened for six phases: a light-theme choice never
 * survived a reload. The literals below are therefore deliberate, and the dev-mode
 * guard in ThemeScript.tsx fails loudly if this ever grows a reference again.
 */
export function resolveTheme(stored: unknown, prefersLight: boolean): Theme {
  if (stored === "dark" || stored === "light") return stored;
  return prefersLight ? "light" : "dark";
}

/**
 * The token every piece of browser chrome needs to match: the address bar on
 * Android, the iOS status bar, and the PWA splash. These are literal hexes
 * rather than `var(--bg)` because `<meta name="theme-color">` does not resolve
 * custom properties, and the browser reads it before the stylesheet applies.
 *
 * WHY duplicated from globals.css: a meta tag cannot read CSS. The alternative
 * (write the meta from JS after boot) leaves the wrong bar colour on screen for
 * the entire first paint, which is exactly the flash this feature exists to
 * avoid. These two values MUST be kept in step with `--bg` in each palette
 * block — they are the only colour constants in the codebase that are duplicated
 * on purpose, and they are the topic of the Phase 9 journal entry.
 */
export const THEME_COLOR: Record<Theme, string> = {
  dark: "#06111a",
  light: "#faf7f2",
};
