/**
 * Shared Innertube client singleton (`youtubei.js`) for public search,
 * related tracks, and basic track metadata ONLY.
 *
 * Unofficial interface: used strictly keyless on the WEB client for browsing
 * metadata. Full playback runs client-side through the official YouTube IFrame
 * Player API — never server-side stream extraction, cookies, or proxies.
 *
 * SERVER-ONLY — never import this module from a client component.
 */
import { Innertube, ClientType, Log } from "youtubei.js";
import type { Innertube as InnertubeType } from "youtubei.js";

export type YtJsLogLevelName = "none" | "error" | "warning" | "info" | "debug";

export const DEFAULT_YTJS_LOG_LEVEL: YtJsLogLevelName = "error";

const LOG_LEVEL_MAP: Record<YtJsLogLevelName, number> = {
  none: Log.Level.NONE,
  error: Log.Level.ERROR,
  warning: Log.Level.WARNING,
  info: Log.Level.INFO,
  debug: Log.Level.DEBUG,
};

/** Maps `YTJS_LOG_LEVEL` (case-insensitive) to youtubei.js `Log.Level` value. */
export function resolveYoutubeLogLevel(raw?: string | null): {
  name: YtJsLogLevelName;
  level: number;
} {
  const clean = (raw ?? "").trim().toLowerCase();
  if (
    clean === "none" ||
    clean === "error" ||
    clean === "warning" ||
    clean === "info" ||
    clean === "debug"
  ) {
    return { name: clean, level: LOG_LEVEL_MAP[clean] };
  }
  return { name: DEFAULT_YTJS_LOG_LEVEL, level: LOG_LEVEL_MAP[DEFAULT_YTJS_LOG_LEVEL] };
}

/** Sets youtubei.js library verbosity once per route bundle load / session init. */
export function configureYoutubeLogLevel(
  env: Readonly<Record<string, string | undefined>> = process.env,
): YtJsLogLevelName {
  const resolved = resolveYoutubeLogLevel(env.YTJS_LOG_LEVEL);
  Log.setLevel(resolved.level);
  return resolved.name;
}

configureYoutubeLogLevel();

/** Public keyless WEB session client (used for search, related, and metadata). */
const SESSION_CLIENT = ClientType.WEB;

const INNERTUBE_CACHE_KEY = "__sonic_innertube_session_v1__";

interface InnertubeGlobalSlot {
  cached: Promise<InnertubeType> | null;
}

function getInnertubeSlot(): InnertubeGlobalSlot {
  const g = globalThis as Record<string, unknown>;
  const existing = g[INNERTUBE_CACHE_KEY] as InnertubeGlobalSlot | undefined;
  if (existing && "cached" in existing) return existing;
  const fresh: InnertubeGlobalSlot = { cached: null };
  g[INNERTUBE_CACHE_KEY] = fresh;
  return fresh;
}

/**
 * Returns the shared keyless WEB Innertube instance, creating it on first call.
 * Memoized on `globalThis` so route bundles reuse the same session; clears on
 * failure so a transient startup error does not poison the process.
 */
export function getInnertube(): Promise<InnertubeType> {
  configureYoutubeLogLevel();
  const slot = getInnertubeSlot();
  if (!slot.cached) {
    slot.cached = Innertube.create({ client_type: SESSION_CLIENT }).catch((err: unknown) => {
      slot.cached = null;
      throw err;
    });
  }
  return slot.cached;
}

/** Type re-export so route handlers don't import the heavy lib directly. */
export type { InnertubeType };
