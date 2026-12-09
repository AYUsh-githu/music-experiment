/**
 * ThemeScript — the pre-paint theme boot (Phase 9).
 *
 * THE PROBLEM IT SOLVES: the theme lives in localStorage, which is only
 * readable from JavaScript. React's first paint happens after that JS has
 * parsed, mounted and reconciled — so a light-theme user reloading the page
 * would see a full-screen DARK page for 100–400ms, then watch it snap to light.
 * That flash is worse than having no light theme at all, and it is the single
 * most common way theme toggles ship broken.
 *
 * THE FIX: one small blocking script rendered by the SERVER layout into `<head>`
 * before the first paint, which reads the stored theme and writes onto <html>:
 *
 *   data-theme   which palette block in globals.css applies
 *   class dark   Tailwind's `dark:` variant (over-artwork surfaces only — see
 *                the specificity note at the top of globals.css)
 *   color-scheme native scrollbars / form controls / caret
 *
 * and rewrites `<meta name="theme-color">` so the mobile address bar matches.
 * The chrome is therefore correct on the very first frame, not the second.
 *
 * WHY INLINE AND NOT A MODULE IMPORT: an import is another network round-trip
 * inserted before first paint and, on a cold cache, the most expensive byte in
 * the critical path. This runs in well under a millisecond.
 *
 * WHY THE SERVER DOES NOT SET data-theme ITSELF: it cannot know the stored value
 * without a cookie, and a cookie-backed theme makes every page dynamic — a large
 * cost for a colour preference. The attribute is written here instead, and
 * `suppressHydrationWarning` on `<html>` (layout.tsx) tells React the server HTML
 * deliberately differs at that node.
 *
 * A plain `<script>` and not `next/script`: this must be BLOCKING. `next/script`
 * is asynchronous by design and would reintroduce the flash it exists to prevent.
 *
 * FAILURE MODE: if anything throws (blocked storage, strict CSP, corrupt JSON),
 * the catch still sets a theme. globals.css defines the LIGHT palette on plain
 * `:root` and the dark palette only under `[data-theme="dark"]`, so a failure
 * degrades to a fully legible light page — never an un-themed one.
 */

import { DEFAULT_THEME, SETTINGS_STORAGE_KEY, THEME_COLOR, resolveTheme } from "@/lib/client/theme";

/**
 * The boot body, as a string.
 *
 * It is a module-level CONSTANT: the only values interpolated are compile-time
 * constants from theme.ts, JSON-encoded rather than spliced raw. Nothing from
 * props, the request or storage ever reaches this string as code, so the
 * `dangerouslySetInnerHTML` below has no injection surface.
 *
 * `resolveTheme` is serialised with `.toString()` rather than reimplemented, so
 * the boot script and the React store run literally the same resolution rule and
 * cannot drift apart into a flash.
 */
export function buildThemeScript(): string {
  const key = JSON.stringify(SETTINGS_STORAGE_KEY);
  const colors = JSON.stringify(THEME_COLOR);
  const fallback = JSON.stringify(DEFAULT_THEME);
  const resolver = resolveTheme.toString();

  // THE GUARD THAT WAS MISSING. A free variable in the serialised body is a
  // boot-time ReferenceError inside the script's own `try`, whose `catch` sets the
  // dark fallback and returns — so the failure is invisible: no console error, no
  // broken page, just every light-theme user quietly pinned to dark on every load.
  // This file shipped that way for six phases. Throw in development instead, where
  // someone is looking; production keeps the graceful degradation.
  if (
    process.env.NODE_ENV !== "production" &&
    /\b(isTheme|THEME_FIELD|DEFAULT_THEME|THEME_COLOR|SETTINGS_STORAGE_KEY)\b/.test(resolver)
  ) {
    throw new Error(
      "theme.ts: resolveTheme() must not reference module bindings — its source is " +
        "spliced into the pre-paint boot script, where those names do not exist. " +
        "Use literals (see the warning above resolveTheme).",
    );
  }

  return `(function(){try{
var stored=null;
try{var raw=localStorage.getItem(${key});if(raw){var parsed=JSON.parse(raw);stored=parsed&&parsed.theme}}catch(e){}
var prefersLight=false;
try{prefersLight=window.matchMedia("(prefers-color-scheme: light)").matches}catch(e){}
var theme=(${resolver})(stored,prefersLight);
var root=document.documentElement;
root.setAttribute("data-theme",theme);
root.style.colorScheme=theme;
if(theme==="dark"){root.classList.add("dark")}else{root.classList.remove("dark")}
document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.setAttribute("content",(${colors})[theme])});
}catch(e){
try{document.documentElement.setAttribute("data-theme",${fallback})}catch(_){}
}})()`;
}

/**
 * Rendered in `<head>`. No markup side effects — serving a page with this
 * component mounts nothing and shows nothing.
 */
export default function ThemeScript(): React.JSX.Element {
  return (
    <script
      // Stable id keeps the script single-instance even if the layout tree is
      // mounted twice by a test harness.
      id="sonic-theme-boot"
      // Content is a module-level constant (see buildThemeScript): nothing from
      // props or storage is ever interpolated as code.
      dangerouslySetInnerHTML={{ __html: buildThemeScript() }}
    />
  );
}
