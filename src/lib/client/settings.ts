/**
 * Client-side app settings store (Phase 4 §4.3).
 *
 * Keeps `theme` resolved through `resolveTheme(stored, prefersLight)` so the
 * store and pre-paint boot script (`ThemeScript.tsx`) always agree. Never
 * persists a `theme` value that the user did not explicitly choose.
 */

import { useSyncExternalStore } from "react";
import {
  DEFAULT_THEME,
  THEME_COLOR,
  isTheme,
  resolveTheme,
  type Theme,
} from "@/lib/client/theme";

/** User-controllable app preferences. Shape is the public contract. */
export interface AppSettings {
  /** Stream quality for playback. */
  quality: "best" | "low";
  /** Preferred artwork tile size in lists. */
  artworkSize: "small" | "large";
  /** Auto-play the next track when the current one ends. */
  radio: boolean;
  /** Active resolved colour theme. */
  theme: Theme;
}

/** Safe starting point used whenever stored JSON is missing or corrupt. */
export const DEFAULT_SETTINGS: AppSettings = {
  quality: "best",
  artworkSize: "large",
  radio: true,
  theme: DEFAULT_THEME,
};

/** Fixed storage key so multiple sessions read/write the same slot. */
const STORAGE_KEY = "sonic:app-settings";

function getPrefersLight(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: light)").matches
    );
  } catch {
    return false;
  }
}

/**
 * Pure helper to merge raw stored settings JSON with defaults and OS preference.
 * Returns both the resolved `settings` snapshot and `explicitTheme` (undefined
 * when the user never explicitly chose a theme).
 */
export function parseStoredSettings(
  raw: string | null,
  prefersLight: boolean,
): { settings: AppSettings; explicitTheme?: Theme } {
  let parsed: Partial<Record<keyof AppSettings, unknown>> = {};
  if (raw) {
    try {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === "object") {
        parsed = obj as Partial<Record<keyof AppSettings, unknown>>;
      }
    } catch {
      parsed = {};
    }
  }
  const explicitTheme = isTheme(parsed.theme) ? parsed.theme : undefined;
  const settings: AppSettings = {
    quality: parsed.quality === "low" ? "low" : DEFAULT_SETTINGS.quality,
    artworkSize: parsed.artworkSize === "small" ? "small" : DEFAULT_SETTINGS.artworkSize,
    radio: typeof parsed.radio === "boolean" ? parsed.radio : DEFAULT_SETTINGS.radio,
    theme: resolveTheme(explicitTheme, prefersLight),
  };
  return { settings, explicitTheme };
}

/** Pure helper that builds the persisted payload without inventing an unchosen theme. */
export function buildPersistedSettingsPayload(
  settings: AppSettings,
  explicitTheme?: Theme,
): Omit<AppSettings, "theme"> & { theme?: Theme } {
  const payload: Omit<AppSettings, "theme"> & { theme?: Theme } = {
    quality: settings.quality,
    artworkSize: settings.artworkSize,
    radio: settings.radio,
  };
  if (explicitTheme !== undefined) {
    payload.theme = explicitTheme;
  }
  return payload;
}

function readFromStorage(): { settings: AppSettings; explicitTheme?: Theme } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return parseStoredSettings(raw, getPrefersLight());
  } catch {
    return parseStoredSettings(null, getPrefersLight());
  }
}

function hasStorage(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
  } catch {
    return false;
  }
}

const initial = hasStorage()
  ? readFromStorage()
  : { settings: { ...DEFAULT_SETTINGS }, explicitTheme: undefined };

let current: AppSettings = initial.settings;
let explicitThemeChoice: Theme | undefined = initial.explicitTheme;

/** Stable server snapshot (referentially constant) for useSyncExternalStore. */
const SSR_SNAPSHOT: AppSettings = { ...DEFAULT_SETTINGS };

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function initCrossTabSync(): void {
  try {
    if (typeof window === "undefined") return;
    window.addEventListener(
      "storage",
      (e) => {
        if (e.key !== null && e.key !== STORAGE_KEY) return;
        const fresh = readFromStorage();
        current = fresh.settings;
        explicitThemeChoice = fresh.explicitTheme;
        applyTheme(fresh.settings.theme);
        for (const fn of listeners) fn();
      },
      false,
    );
  } catch {
    // No window/listener support in this environment.
  }
}
initCrossTabSync();

function getSnapshot(): AppSettings {
  return current;
}

export function getSettings(): AppSettings {
  return current;
}

export function setSettings(patch: Partial<AppSettings>): void {
  let invalidThemePassed = false;
  if (patch.theme !== undefined) {
    if (isTheme(patch.theme)) {
      explicitThemeChoice = patch.theme;
    } else {
      explicitThemeChoice = undefined;
      invalidThemePassed = true;
    }
  }
  const nextQuality = patch.quality ?? current.quality;
  const nextArtworkSize = patch.artworkSize ?? current.artworkSize;
  const nextRadio = patch.radio ?? current.radio;
  const nextTheme = invalidThemePassed
    ? DEFAULT_THEME
    : resolveTheme(explicitThemeChoice, getPrefersLight());

  current = {
    quality: nextQuality === "low" ? "low" : "best",
    artworkSize: nextArtworkSize === "small" ? "small" : "large",
    radio: Boolean(nextRadio),
    theme: nextTheme,
  };

  try {
    const payload = buildPersistedSettingsPayload(current, explicitThemeChoice);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Non-persistent fallback.
  }

  applyTheme(current.theme);
  for (const fn of listeners) fn();
}

function applyTheme(theme: Theme): void {
  try {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.style.colorScheme = theme;
    root.classList.toggle("dark", theme === "dark");
    const color = THEME_COLOR[theme];
    document
      .querySelectorAll('meta[name="theme-color"]')
      .forEach((m) => m.setAttribute("content", color));
  } catch {
    // Ignore locked-down DOM.
  }
}

export function useAppSettings(): [AppSettings, (patch: Partial<AppSettings>) => void] {
  const settings = useSyncExternalStore(subscribe, getSnapshot, () => SSR_SNAPSHOT);
  return [settings, setSettings];
}
