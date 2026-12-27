/**
 * Pure search-result duration/compilation filtering and channel-artist
 * normalization for YouTube search, trending, and related tracks.
 */
import type { Track } from "@/lib/types";

/** Bump when filtering/enrichment rules change so cached `/api/search` & `/api/trending` rows roll cleanly. */
export const SEARCH_FILTER_VERSION = 4;

export const DEFAULT_SEARCH_MIN_DURATION_SEC = 30;
export const DEFAULT_SEARCH_MAX_DURATION_SEC = 900;
export const DEFAULT_SEARCH_COMPILATION_SEC = 480;

export interface SearchFilterConfig {
  readonly minDurationSec: number;
  readonly maxDurationSec: number;
  readonly compilationSec: number;
}

export type DropReason = "live" | "short" | "long" | "compilation";

export interface DroppedCandidate {
  id: string;
  reason: DropReason;
}

export interface SearchFilterResult {
  kept: Track[];
  dropped: DroppedCandidate[];
  demotedCount: number;
  backfilled: boolean;
}

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Math.floor(Number(raw.trim()));
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * Loads search duration filter bounds from environment variables with sane
 * clamping (`minDurationSec <= compilationSec <= maxDurationSec`).
 */
export function loadSearchFilterConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SearchFilterConfig {
  const minDurationSec = parseClampedInt(
    env.SEARCH_MIN_DURATION_SEC,
    DEFAULT_SEARCH_MIN_DURATION_SEC,
    1,
    300,
  );
  const maxDurationSec = parseClampedInt(
    env.SEARCH_MAX_DURATION_SEC,
    DEFAULT_SEARCH_MAX_DURATION_SEC,
    Math.max(60, minDurationSec),
    7_200,
  );
  const compilationSec = parseClampedInt(
    env.SEARCH_COMPILATION_SEC,
    DEFAULT_SEARCH_COMPILATION_SEC,
    minDurationSec,
    maxDurationSec,
  );
  return { minDurationSec, maxDurationSec, compilationSec };
}

const LONG_FORM_INTENT_RE =
  /(?:^|[^\p{L}\p{N}])(?:full\s+album|album|mix|megamix|mashup|playlist|compilation|non-?stop|jukebox|hours?|live|concert|podcast|audiobook|ambient|sleep|study|lo-?fi)(?=$|[^\p{L}\p{N}])/iu;

/**
 * True when the user's query expresses explicit long-form/live/mix intent as
 * whole words (so `hourglass`, `Alive`, and `Sleepwalker` do NOT match).
 */
export function hasLongFormIntent(query: string): boolean {
  if (!query) return false;
  return LONG_FORM_INTENT_RE.test(query);
}

const COMPILATION_MARKER_RE =
  /\b(?:full\s+album|greatest\s+hits|best\s+songs|best\s+of|top\s+\d+|\d+\s+songs?|non-?stop|playlist|mix|megamix|compilation|jukebox|\d+\s+hours?)\b/i;

const DEMOTE_MARKER_RE_LIST: readonly { termRe: RegExp }[] = [
  { termRe: /\breaction\b/i },
  { termRe: /\btutorial\b/i },
  { termRe: /\blesson\b/i },
  { termRe: /\bkaraoke\b/i },
  { termRe: /\binterview\b/i },
  { termRe: /\bbehind\s+the\s+scenes\b/i },
  { termRe: /\btrailer\b/i },
  { termRe: /\bteaser\b/i },
  { termRe: /\breview\b/i },
  { termRe: /\bhow\s+to\s+play\b/i },
  { termRe: /\bv2edit\b/i },
  { termRe: /[\(\[]\s*[^)\]]*\bedits?\b[^)\]]*[\)\]]/i },
  { termRe: /•/ },
  { termRe: /\bspeed\s*up\b/i },
  { termRe: /\bsped\s*up\b/i },
  { termRe: /\bslowed\b/i },
  { termRe: /\breverb\b/i },
  { termRe: /\bloop\b/i },
  { termRe: /\b\d+\s*hours?\b/i },
  { termRe: /\bcover\b/i },
  { termRe: /\bscene\s*pack\b/i },
  { termRe: /\bmontage\b/i },
  { termRe: /\bamv\b/i },
  { termRe: /\btribute\b/i },
  { termRe: /\bshorts?\b/i },
  { termRe: /\btiktok\b/i },
];

/** Obvious non-music gaming / commentary / fan-edit uploads dropped in strict mode. */
const NON_MUSIC_DROP_RE =
  /\b(?:gorilla\s*tag|starboyvr|dark\s*knight\s*trilogy|frauds|gaming|gameplay|commentary|scene\s*pack|v2edit)\b/i;

/** Fan-edit bullet pattern (`Bruce Wayne • Starboy`, `Tony Stark • Starboy`, etc.). */
const FAN_EDIT_BULLET_RE = /•/;

function isNonMusicOrFanEdit(title: string, query: string): boolean {
  if (NON_MUSIC_DROP_RE.test(title) && !NON_MUSIC_DROP_RE.test(query)) return true;
  if (FAN_EDIT_BULLET_RE.test(title) && !FAN_EDIT_BULLET_RE.test(query)) return true;
  return false;
}

function shouldDemoteTitle(title: string, query: string): boolean {
  for (const { termRe } of DEMOTE_MARKER_RE_LIST) {
    if (termRe.test(title) && !termRe.test(query)) {
      return true;
    }
  }
  return false;
}

/**
 * Applies song-quality filtering, non-song demotion, and empty-result safety
 * backfill while preserving YouTube's relevance order.
 */
export function filterSongCandidates(
  tracks: readonly Track[],
  query: string,
  cfg: SearchFilterConfig = loadSearchFilterConfig(),
): SearchFilterResult {
  if (tracks.length === 0) {
    return { kept: [], dropped: [], demotedCount: 0, backfilled: false };
  }

  const relaxed = hasLongFormIntent(query);
  const keptNormal: Track[] = [];
  const keptDemoted: Track[] = [];
  const dropped: DroppedCandidate[] = [];
  const fallbackPool: Track[] = [];

  for (const track of tracks) {
    const dur = typeof track.duration === "number" && Number.isFinite(track.duration)
      ? track.duration
      : 0;

    // 1. Live / unknown-duration rows are never streamable as tracks.
    if (dur <= 0) {
      dropped.push({ id: track.id, reason: "live" });
      continue;
    }

    // 2. Short clips (< MIN) dropped in both strict and relaxed mode.
    if (dur < cfg.minDurationSec) {
      dropped.push({ id: track.id, reason: "short" });
      fallbackPool.push(track);
      continue;
    }

    // 3. Long / compilation / non-music fan-edit checks in strict mode only.
    if (!relaxed) {
      if (isNonMusicOrFanEdit(track.title, query)) {
        dropped.push({ id: track.id, reason: "compilation" });
        fallbackPool.push(track);
        continue;
      }
      if (dur > cfg.maxDurationSec) {
        dropped.push({ id: track.id, reason: "long" });
        fallbackPool.push(track);
        continue;
      }
      if (dur > cfg.compilationSec && COMPILATION_MARKER_RE.test(track.title)) {
        dropped.push({ id: track.id, reason: "compilation" });
        fallbackPool.push(track);
        continue;
      }
      if (dur > cfg.compilationSec && shouldDemoteTitle(track.title, query)) {
        dropped.push({ id: track.id, reason: "long" });
        fallbackPool.push(track);
        continue;
      }
    }

    // 4. Demote non-song videos unless the query specifically requested that marker.
    if (shouldDemoteTitle(track.title, query)) {
      keptDemoted.push(track);
    } else {
      keptNormal.push(track);
    }
  }

  const kept = [...keptNormal, ...keptDemoted];

  // 5. Safety valve: return up to 5 shortest non-live dropped rows if everything was filtered out.
  if (kept.length === 0 && fallbackPool.length > 0) {
    const shortest = [...fallbackPool]
      .sort((a, b) => a.duration - b.duration)
      .slice(0, 5);
    return {
      kept: shortest,
      dropped,
      demotedCount: keptDemoted.length,
      backfilled: true,
    };
  }

  return {
    kept,
    dropped,
    demotedCount: keptDemoted.length,
    backfilled: false,
  };
}

/**
 * Strips common YouTube upload channel suffixes (` - Topic`, `VEVO`, ` Official`)
 * from a channel display name without guessing artist identities from titles.
 */
export function normalizeChannelArtist(rawChannel: string): string {
  const original = (rawChannel ?? "").replace(/\s+/g, " ").trim();
  if (!original) return "";

  let cleaned = original.replace(/\s*-\s*topic$/i, "").trim();
  cleaned = cleaned.replace(/\s*vevo$/i, "").trim();
  cleaned = cleaned.replace(/\s+official$/i, "").trim();
  cleaned = cleaned.replace(/\s+/g, " ").trim();

  return cleaned || original;
}
