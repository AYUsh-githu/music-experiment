/**
 * qa-logic.ts — pure-logic and cross-module contract tests for Sonic.
 *
 * WHY A SCRIPT AND NOT A TEST FRAMEWORK: package.json has no test runner and the
 * plan forbids new dependencies, so this uses the `tsx` that is already installed
 * next to the other smoke scripts. Run it with:
 *
 *     npx tsx scripts/qa-logic.ts
 *
 * It exits 1 on any failure, so it is usable from CI or a pre-commit hook.
 *
 * WHAT IT COVERS, and why each group exists:
 *  1. `theme.ts` resolution — the rule that decides the palette on first paint.
 *  2. The PRE-PAINT BOOT SCRIPT, executed against a fake DOM. This is the
 *     regression home for a real bug: `resolveTheme` used to call `isTheme` and
 *     read `DEFAULT_THEME`, but its SOURCE is spliced into an inline `<head>`
 *     script where those module bindings do not exist. It threw, the script's own
 *     catch pinned everyone to dark, and nothing was logged. Test 2 below is
 *     exactly the case that was broken.
 *  3. The settings STORE against fake `localStorage` / `window` / `document`:
 *     corrupt payloads, partial payloads, unknown keys, invalid themes, the
 *     cross-tab listener, and a write that throws (quota).
 *  4. CROSS-MODULE CONTRACTS the two files cannot enforce between themselves —
 *     above all that the store and the boot script agree on the storage KEY,
 *     which is the one thing that silently breaks theming if it drifts.
 *  5. `searchGroups.ts` — the grouping the search, library and settings pages all
 *     derive artists/albums from. Sorting, case-folding and the skip rules are
 *     all behaviour the UI depends on but cannot see.
 *
 * No network, no IndexedDB, no browser.
 */

/* -------------------------------------------------------------------------- */
/* harness                                                                     */
/* -------------------------------------------------------------------------- */

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `got ${a}, want ${b}`);
}

function group(title: string): void {
  console.log(`\n  ${title}`);
}

/* -------------------------------------------------------------------------- */
/* fakes: a localStorage, a window, and a document small enough to audit       */
/* -------------------------------------------------------------------------- */

interface FakeMeta {
  content: string | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
}

function makeMeta(): FakeMeta {
  return {
    content: null,
    setAttribute(this: FakeMeta & { content?: string | null }, name, value) {
      (this as Record<string, unknown>)[name] = value;
    },
    getAttribute(this: Record<string, unknown>, name) {
      return (this[name] as string) ?? null;
    },
  } as FakeMeta;
}

interface FakeDom {
  /** Raw storage map, so a test can write "as another tab". */
  store: Map<string, string>;
  /** Set when a test wants writes to fail (quota / private mode). */
  writeThrows: { value: boolean };
  items: { key: string; value: string | null }[];
  meta: FakeMeta[];
  documentElement: {
    attrs: Record<string, string>;
    classes: Set<string>;
    style: Record<string, string>;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    classList: { add(c: string): void; remove(c: string): void; toggle(c: string, on: boolean): void; contains(c: string): boolean };
  };
  localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  window: {
    matchMedia(q: string): { matches: boolean };
    addEventListener(type: string, fn: (e: unknown) => void): void;
    removeEventListener(type: string, fn: unknown): void;
    listeners: Map<string, ((e: unknown) => void)[]>;
  };
  document: {
    documentElement: FakeDom["documentElement"];
    querySelectorAll(selector: string): FakeMeta[];
  };
  /** prefers-color-scheme: light answer used by every matchMedia call. */
  prefers: { light: boolean };
}

function makeDom(prefersLight = false): FakeDom {
  const store = new Map<string, string>();
  const writeThrows = { value: false };
  const attrs: Record<string, string> = {};
  const classes = new Set<string>();
  const style: Record<string, string> = {};
  const meta = [makeMeta(), makeMeta()];
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const prefers = { light: prefersLight };

  const documentElement = {
    attrs,
    classes,
    style,
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
    getAttribute(name: string) {
      return attrs[name] ?? null;
    },
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
      contains: (c: string) => classes.has(c),
    },
  };

  return {
    store,
    writeThrows,
    items: [],
    meta,
    documentElement,
    prefers,
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        if (writeThrows.value) throw new Error("QuotaExceededError");
        store.set(key, value);
      },
      removeItem: (key) => void store.delete(key),
    },
    window: {
      matchMedia: (q) => ({ matches: /light/.test(q) ? prefers.light : false }),
      addEventListener: (type, fn) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener: () => {},
      listeners,
    },
    document: {
      documentElement,
      querySelectorAll: (selector) => (/theme-color/.test(selector) ? meta : []),
    },
  };
}

/** Install the fakes as globals. Returns nothing; every module reads these. */
function install(dom: FakeDom): void {
  const g = globalThis as Record<string, unknown>;
  g.localStorage = dom.localStorage;
  g.window = dom.window;
  g.document = dom.document;
}

/* -------------------------------------------------------------------------- */
/* palette contrast (WCAG) — computed from globals.css, not from the browser   */
/* -------------------------------------------------------------------------- */

/** Relative luminance per WCAG 2.x, from a #rgb/#rrggbb string. */
function luminance(hex: string): number {
  const raw = hex.trim().replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Resolve the two palettes the way the browser would: walk every rule whose
 * selector mentions `:root` IN SOURCE ORDER and merge it into the themes it
 * applies to. Searching for one `:root {` block is not enough — globals.css has
 * several (fonts, motion, the shared `:root, :root[data-theme="dark"]` block,
 * then the dark overrides), and the first one holds no colours at all.
 */
function palettes(css: string): { light: Record<string, string>; dark: Record<string, string> } {
  const hexOf = (body: string) =>
    Object.fromEntries(
      [...body.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{3,6})/g)].map((m) => [m[1], m[2]]),
    );
  const light: Record<string, string> = {};
  const dark: Record<string, string> = {};
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1]
      .replace(/\/\*.*?\*\//gs, "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!selectors.length) continue;
    const colors = hexOf(rule[2]);
    if (!Object.keys(colors).length) continue;
    const darkOnly = selectors.every((s) => /\[data-theme=["']dark["']\]/.test(s));
    const lightApplies = selectors.some(
      (s) => /^:root$/.test(s) || /\[data-theme=["']light["']\]/.test(s),
    );
    const darkApplies = selectors.some((s) => /\[data-theme=["']dark["']\]/.test(s));
    if (lightApplies) Object.assign(light, colors);
    // A block that applies to both themes (plain `:root, :root[data-theme=dark]`)
    // seeds the dark palette before its own overrides land.
    if (!darkOnly && !lightApplies) Object.assign(light, colors);
    if (darkApplies || !lightApplies) Object.assign(dark, colors);
  }
  return { light, dark };
}

/**
 * The pairs the UI actually paints, with the bar each must clear.
 *
 * WHY THIS IS A TEST AND NOT A ONE-TIME CHECK: every component on the search,
 * library and settings pages takes its colours from these tokens, so a palette
 * edit is a contrast change everywhere at once. The settings page makes that
 * concrete — it now shows BOTH palettes side by side in the theme cards, which is
 * a poor idea if one of them fails to read. `text`/`bg` at 4.5 is body copy;
 * `accent` as a UI indicator (a selected card's border and tick) is non-text, so
 * 3.0 is the right bar; the washes (`bg-accent/8%`) are decorative and are not
 * listed, because the selection is never signalled by colour alone.
 */
const CONTRAST_PAIRS: { fg: string; bg: string; min: number; what: string }[] = [
  { fg: "--text", bg: "--bg", min: 4.5, what: "body text on the page" },
  { fg: "--text", bg: "--surface", min: 4.5, what: "body text on a card" },
  { fg: "--text", bg: "--surface-2", min: 4.5, what: "body text on a raised tile" },
  { fg: "--muted", bg: "--bg", min: 4.5, what: "captions on the page" },
  { fg: "--muted", bg: "--surface", min: 4.5, what: "captions on a card" },
  { fg: "--on-accent", bg: "--accent", min: 4.5, what: "label on a filled button" },
  { fg: "--accent", bg: "--bg", min: 3.0, what: "accent link / selected indicator" },
  { fg: "--accent", bg: "--surface", min: 3.0, what: "accent on a card" },
  { fg: "--danger", bg: "--surface", min: 4.5, what: "danger-zone text" },
];

/* -------------------------------------------------------------------------- */
/* tests                                                                       */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  console.log("Sonic QA — pure logic & cross-module contracts\n==============================");

  /* ---------------------------- 1. theme rules ---------------------------- */
  const theme = await import("../src/lib/client/theme");
  const { resolveTheme, isTheme, DEFAULT_THEME, THEME_COLOR, SETTINGS_STORAGE_KEY, THEME_FIELD } = theme;

  group("theme.ts — resolution");
  eq("stored dark beats prefers-light", resolveTheme("dark", true), "dark");
  eq("stored light beats prefers-dark", resolveTheme("light", false), "light");
  eq("nothing stored + prefers light", resolveTheme(undefined, true), "light");
  eq("nothing stored + prefers dark", resolveTheme(undefined, false), "dark");
  eq("null stored + prefers light", resolveTheme(null, true), "light");
  eq("garbage stored falls back to preference", resolveTheme("blue", false), "dark");
  eq("empty string stored is not a theme", resolveTheme("", true), "light");
  check("isTheme accepts only the two palettes", isTheme("dark") && isTheme("light") && !isTheme("system") && !isTheme(undefined));
  eq("default theme is dark", DEFAULT_THEME, "dark");
  eq("both palettes have a chrome colour", Object.keys(THEME_COLOR).sort(), ["dark", "light"]);

  /* --------------------- 2. the pre-paint boot script --------------------- */
  // Rendered as a string by the server layout and executed BEFORE React, so it
  // gets its own fake DOM per case. `new Function` here is deliberate: it is the
  // only way to run the same source the browser runs.
  const { buildThemeScript } = await import("../src/components/theme/ThemeScript");

  group("ThemeScript — pre-paint boot (the theme-persistence regression)");

  /** Run the boot script against a fresh fake DOM with `storedRaw` in storage. */
  function boot(storedRaw: string | null, prefersLight: boolean) {
    const dom = makeDom(prefersLight);
    if (storedRaw !== null) dom.store.set(SETTINGS_STORAGE_KEY, storedRaw);
    const script = buildThemeScript();
    const doc = dom.document as unknown as Record<string, unknown>;
    const win = dom.window as unknown as Record<string, unknown>;
    const storage = dom.localStorage as unknown as Record<string, unknown>;
    // The script is written against bare `localStorage` / `window` / `document`.
    const run = new Function("localStorage", "window", "document", script);
    let threw: string | null = null;
    try {
      run(storage, win, doc);
    } catch (error) {
      threw = String(error);
    }
    return { dom, threw, script };
  }

  const lightChoice = boot(JSON.stringify({ theme: "light" }), false);
  check("boot: does not throw on a stored light choice", lightChoice.threw === null, lightChoice.threw ?? "");
  eq("boot: stored light is APPLIED (was silently dark before the fix)", lightChoice.dom.documentElement.attrs["data-theme"], "light");
  eq("boot: color-scheme follows", lightChoice.dom.documentElement.style.colorScheme, "light");
  check("boot: dark class removed for light", !lightChoice.dom.documentElement.classes.has("dark"));
  eq("boot: browser chrome matches the palette", lightChoice.dom.meta[0].content, THEME_COLOR.light);

  const darkChoice = boot(JSON.stringify({ theme: "dark" }), true);
  eq("boot: stored dark is applied even when the OS prefers light", darkChoice.dom.documentElement.attrs["data-theme"], "dark");
  check("boot: dark class added for dark", darkChoice.dom.documentElement.classes.has("dark"));
  eq("boot: chrome colour for dark", darkChoice.dom.meta[0].content, THEME_COLOR.dark);

  const firstVisit = boot(null, true);
  eq("boot: first visit follows the OS", firstVisit.dom.documentElement.attrs["data-theme"], "light");

  const corrupt = boot("{not json", true);
  check("boot: corrupt JSON does not throw", corrupt.threw === null, corrupt.threw ?? "");
  eq("boot: corrupt JSON still honours the OS preference", corrupt.dom.documentElement.attrs["data-theme"], "light");

  const bogus = boot(JSON.stringify({ theme: "hot-pink" }), false);
  eq("boot: an invalid stored theme never leaves the page un-themed", bogus.dom.documentElement.attrs["data-theme"], "dark");

  // The structural reason the bug existed: a serialised function must be a
  // closed expression. Assert it, so a future edit to resolveTheme fails here
  // rather than in everyone's browser.
  const resolverSource = resolveTheme.toString();
  check(
    "boot: serialised resolver has no free module bindings",
    !/\b(isTheme|DEFAULT_THEME|THEME_COLOR|SETTINGS_STORAGE_KEY|THEME_FIELD)\b/.test(resolverSource),
    "resolveTheme references a module binding, which is undefined inside the inline script",
  );
  check("boot: script is self-contained (no import/export/require)", !/\b(import|export|require)\b/.test(lightChoice.script));

  /* --------------------------- 3. settings store -------------------------- */
  group("settings.ts — store, persistence, side effects");

  const dom = makeDom(false);
  install(dom);
  const settings = await import("../src/lib/client/settings");
  const { getSettings, setSettings, DEFAULT_SETTINGS } = settings;

  eq("empty storage yields the defaults", getSettings(), DEFAULT_SETTINGS);

  // A payload written by an OLDER version of the app: fewer fields. The merge
  // must supply the rest rather than leave `undefined` in the UI.
  dom.store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ quality: "low" }));
  dom.window.listeners.get("storage")?.forEach((fn) => fn({ key: SETTINGS_STORAGE_KEY }));
  eq("partial payload merges over defaults", getSettings(), { ...DEFAULT_SETTINGS, quality: "low" });

  dom.store.set(SETTINGS_STORAGE_KEY, "{ broken");
  dom.window.listeners.get("storage")?.forEach((fn) => fn({ key: SETTINGS_STORAGE_KEY }));
  eq("corrupt payload degrades to defaults, no throw", getSettings(), DEFAULT_SETTINGS);

  // A payload carrying a key the store has never heard of: it must not survive
  // the next write, or the shape contract drifts.
  dom.store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, theme: "light", volume: 11 }));
  dom.window.listeners.get("storage")?.forEach((fn) => fn({ key: SETTINGS_STORAGE_KEY }));
  setSettings({ quality: "low" });
  const persisted = JSON.parse(dom.store.get(SETTINGS_STORAGE_KEY) ?? "{}");
  eq("write stores exactly the contract's keys", Object.keys(persisted).sort(), ["artworkSize", "quality", "radio", "theme"]);
  check("unknown key did not survive the write", !("volume" in persisted));

  setSettings({ theme: "hot-pink" as unknown as typeof DEFAULT_SETTINGS.theme });
  eq("an invalid theme is rejected on write", getSettings().theme, DEFAULT_THEME);

  setSettings({ theme: "light", artworkSize: "small" });
  eq("theme reaches the DOM", dom.documentElement.attrs["data-theme"], "light");
  eq("native chrome follows", dom.documentElement.style.colorScheme, "light");
  check("Tailwind dark variant is dropped for light", !dom.documentElement.classes.has("dark"));
  eq("meta theme-color rewritten", dom.meta[0].content, THEME_COLOR.light);
  setSettings({ theme: "dark" });
  check("Tailwind dark variant returns for dark", dom.documentElement.classes.has("dark"));

  // Cross-tab sync: a `storage` event for OUR key must re-read AND re-apply the
  // theme (no setSettings call happens in the other tab, so nothing else would).
  const storageEvents = dom.window.listeners.get("storage") ?? [];
  check("store registers a storage listener", storageEvents.length > 0);
  dom.store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, radio: false, theme: "light" }));
  storageEvents.forEach((fn) => fn({ key: SETTINGS_STORAGE_KEY }));
  eq("other tab's write is picked up", getSettings().radio, false);
  eq("other tab's theme repaints this tab", dom.documentElement.attrs["data-theme"], "light");

  // An unrelated key must be ignored, or every other feature's storage write
  // would clobber this tab's settings.
  dom.store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, radio: true }));
  storageEvents.forEach((fn) => fn({ key: "some-other-slot" }));
  eq("a foreign storage key is ignored", getSettings().radio, false);

  // Blocked/quota-limited storage: the tab must still work for its lifetime.
  dom.writeThrows.value = true;
  let threw = "";
  try {
    setSettings({ radio: true });
  } catch (error) {
    threw = String(error);
  }
  dom.writeThrows.value = false;
  check("a failing write does not throw", threw === "", threw);
  eq("a failing write still updates in memory", getSettings().radio, true);
  eq("a failing write still notifies", dom.documentElement.attrs["data-theme"], "light");

  /* ------------------------- 4. cross-module contracts -------------------- */
  group("contracts between files that cannot see each other");
  eq("store and boot script share one storage key", SETTINGS_STORAGE_KEY, "sonic:app-settings");
  eq("store and boot script share one theme field", THEME_FIELD, "theme");
  eq(
    "DEFAULT_SETTINGS carries a theme the boot script would accept",
    isTheme(DEFAULT_SETTINGS.theme),
    true,
  );
  check(
    "useAppSettings is exported for React consumers",
    typeof settings.useAppSettings === "function",
  );

  /* --------------------------- 5. palette contrast ------------------------ */
  group("globals.css palette — WCAG contrast of the pairs the UI paints");
  const css = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8"),
  );
  const { light, dark } = palettes(css);
  check("light palette parsed from globals.css", Object.keys(light).length >= 8, JSON.stringify(Object.keys(light)));
  check("dark palette parsed from globals.css", Object.keys(dark).length >= 8, JSON.stringify(Object.keys(dark)));
  check(
    "the two palettes really differ (a merge bug would silently test one twice)",
    light["--bg"] !== dark["--bg"],
    `both ${light["--bg"]}`,
  );
  for (const theme of [
    ["light", light] as const,
    ["dark", dark] as const,
  ]) {
    const [name, map] = theme;
    for (const pair of CONTRAST_PAIRS) {
      const fg = map[pair.fg];
      const bg = map[pair.bg];
      if (!fg || !bg) {
        check(`${name}: ${pair.what}`, false, `missing ${pair.fg} or ${pair.bg}`);
        continue;
      }
      const ratio = contrast(fg, bg);
      check(
        `${name}: ${pair.what} (need ${pair.min}:1)`,
        ratio >= pair.min - 0.01,
        `${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
      );
    }
  }

  /* --------------------------- 6. search grouping ------------------------- */
  group("searchGroups.ts — the derived Artists/Albums sections");
  const { groupByArtist, groupByAlbum, topArtistNames, kindOfQuery } = await import("../src/lib/client/searchGroups");
  type Track = import("../src/lib/types").Track;

  const t = (over: Partial<Track> & { id: string; title: string; artist: string }): Track => ({
    source: "youtube",
    videoId: over.id.replace(/^yt:/, ""),
    duration: 200,
    artwork: "https://img/a",
    ...over,
  } as Track);

  const tracks: Track[] = [
    t({ id: "yt:1", title: "Alpha", artist: "Tame Impala", album: "Currents" }),
    t({ id: "yt:2", title: "Beta", artist: "Tame Impala", album: "Currents" }),
    t({ id: "yt:3", title: "Gamma", artist: "tame impala", album: "Currents" }),
    t({ id: "yt:4", title: "Delta", artist: "Daft Punk", album: "Discovery" }),
    t({ id: "yt:5", title: "Epsilon", artist: "  ", album: "Homework" }),
    t({ id: "yt:6", title: "Zeta", artist: "Daft Punk" }),
  ];

  const artists = groupByArtist(tracks);
  eq("artist groups, most matches first", artists.map((g) => [g.name, g.tracks.length]), [
    ["Tame Impala", 3],
    ["Daft Punk", 2],
  ]);
  check("blank artist is skipped, not rendered as an empty row", !artists.some((g) => g.name === ""));
  eq("sample is the group's first track", artists[0].sample.title, "Alpha");
  eq(
    "case variants of one artist merge into ONE row (they are one person)",
    artists.filter((g) => g.name.toLowerCase() === "tame impala").length,
    1,
  );
  eq("the merged row keeps the first-seen casing", artists[0].name, "Tame Impala");
  const tied = groupByArtist([
    t({ id: "yt:z", title: "Z", artist: "Zara" }),
    t({ id: "yt:a", title: "A", artist: "Abe" }),
  ]);
  eq("ties break alphabetically so a re-render never reshuffles", tied.map((g) => g.name), ["Abe", "Zara"]);

  const albums = groupByAlbum(tracks);
  eq("albums keyed artist+album", albums.map((g) => `${g.artist} / ${g.name}`), [
    "Tame Impala / Currents",
    "Daft Punk / Discovery",
    "Unknown artist / Homework",
  ]);
  check("tracks with no album are not grouped", albums.every((g) => g.name !== "Zeta"));
  eq("album sample follows the merged group", albums[0].sample.title, "Alpha");
  // Same album title, different artist: merging them would be a real error.
  const clash = groupByAlbum([
    t({ id: "yt:a", title: "A", artist: "Artist One", album: "Greatest Hits" }),
    t({ id: "yt:b", title: "B", artist: "Artist Two", album: "Greatest Hits" }),
  ]);
  eq("same album title from two artists stays two groups", clash.length, 2);
  // Case-folded merge: the API returns "CURRENTS" and "currents" for one album.
  const cased = groupByAlbum([
    t({ id: "yt:c", title: "C", artist: "X", album: "CURRENTS" }),
    t({ id: "yt:d", title: "D", artist: "x", album: "currents" }),
  ]);
  eq("artist/album case differences merge into one group", cased.length, 1);
  eq("the merged group keeps the first-seen casing", cased[0].name, "CURRENTS");

  eq("popular artists need a minimum mention count", topArtistNames(tracks, 5, 2), ["Tame Impala", "Daft Punk"]);
  eq("limit is respected", topArtistNames(tracks, 1, 1), ["Tame Impala"]);
  eq("threshold counts the MERGED group, not each casing", topArtistNames(tracks, 5, 3), ["Tame Impala"]);
  eq("no candidate above the threshold", topArtistNames(tracks, 5, 4), []);

  eq("exact artist match", kindOfQuery("daft punk", tracks), "Artist");
  eq("exact artist match ignores the user's casing", kindOfQuery("TAME IMPALA", tracks), "Artist");
  eq("exact album match", kindOfQuery("currents", tracks), "Album");
  const dominant: Track[] = [
    t({ id: "yt:d1", title: "D1", artist: "Arijit Singh" }),
    t({ id: "yt:d2", title: "D2", artist: "Arijit Singh" }),
    t({ id: "yt:d3", title: "D3", artist: "arijit singh" }),
    t({ id: "yt:d4", title: "D4", artist: "Arijit Singh" }),
    t({ id: "yt:d5", title: "D5", artist: "Arijit Singh" }),
    t({ id: "yt:d6", title: "D6", artist: "Someone Else" }),
  ];
  eq("dominant artist inside a longer query", kindOfQuery("arijit singh best songs", dominant), "Artist");
  // Regression for the case-merge: without it, the same artist's tracks split
  // across two groups and neither reaches the 60% dominance bar, so a query that
  // plainly names an artist gets captioned "Song".
  const splitCase: Track[] = [
    t({ id: "yt:m1", title: "M1", artist: "Tame Impala" }),
    t({ id: "yt:m2", title: "M2", artist: "Tame Impala" }),
    t({ id: "yt:m3", title: "M3", artist: "tame impala" }),
    t({ id: "yt:m4", title: "M4", artist: "tame impala" }),
    t({ id: "yt:m5", title: "M5", artist: "Other One" }),
    t({ id: "yt:m6", title: "M6", artist: "Other Two" }),
  ];
  eq("a query naming a case-split artist still reads Artist", kindOfQuery("tame impala best songs", splitCase), "Artist");
  eq("plain song search", kindOfQuery("get lucky", tracks), "Song");
  eq("empty query", kindOfQuery("", tracks), "Song");
  eq("no results", kindOfQuery("daft punk", []), "Song");
  eq("query is trimmed and case-folded", kindOfQuery("  DAFT PUNK ", tracks), "Artist");

  /* ------------------------------ summary -------------------------------- */
  const total = passed + failures.length;
  console.log(`\n${passed}/${total} passed`);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}):`);
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log("all green");
  }
}

main().catch((error) => {
  console.error("\nQA script crashed:", error);
  process.exitCode = 1;
});
