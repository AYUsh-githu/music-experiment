/**
 * Pure 3-tier playback waterfall state machine & mutual-exclusion helpers.
 *
 * Tier 1: YouTube IFrame Player API (client-side, user's own IP, keyless).
 * Tier 2: One alternate embeddable upload retry via `/api/search` when Tier 1
 *         fails with an embed/unavailable error (101, 150, 100, 2, 5) or timeout.
 * Tier 3: Existing server `/api/stream` -> HTML5 `<audio>` pipeline
 *         (yt-dlp locally, InnerTube, JioSaavn, iTunes 30s preview).
 *
 * Kept completely framework- and DOM-free so `tests/unit/playbackWaterfall.test.ts`
 * can verify every transition and mutual-exclusion invariant directly.
 */
import type { Track } from "@/lib/types";
import { scoreCandidate } from "@/lib/shared/match";

export type PlaybackEngine = "youtube-iframe" | "html-audio";

export type WaterfallTier =
  | "tier1_iframe"
  | "tier2_alt_iframe"
  | "tier3_html_audio"
  | "exhausted";

/** YouTube IFrame API error codes that qualify for Tier 2 alternate retry / Tier 3 fallback. */
export const YOUTUBE_RETRYABLE_ERROR_CODES = new Set<number>([2, 5, 100, 101, 150]);

/** Startup timeout (ms) waiting for YT.Player to enter PLAYING before cascading. */
export const YOUTUBE_STARTUP_TIMEOUT_MS = 8_000;

const SAFE_YT_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;

/**
 * Extracts a valid YouTube videoId from a Track (`track.videoId` or `yt:<id>`).
 * Returns `null` for non-YouTube tracks (e.g. `saavn:*`) or invalid IDs.
 */
export function extractYouTubeVideoId(
  track: Pick<Track, "id" | "videoId" | "source"> | null | undefined,
): string | null {
  if (!track) return null;
  if (track.source === "saavn") return null;

  const rawVideoId = typeof track.videoId === "string" ? track.videoId.trim() : "";
  if (rawVideoId && SAFE_YT_ID_RE.test(rawVideoId)) {
    return rawVideoId;
  }

  const rawId = typeof track.id === "string" ? track.id.trim() : "";
  if (rawId.startsWith("yt:")) {
    const sliced = rawId.slice(3).trim();
    if (SAFE_YT_ID_RE.test(sliced)) return sliced;
  }

  return null;
}

/** Picks the starting playback engine/tier for a track. */
export function initialEngineForTrack(
  track: Pick<Track, "id" | "videoId" | "source"> | null | undefined,
  iframeApiAvailable: boolean,
): { engine: PlaybackEngine; tier: WaterfallTier; videoId: string | null } {
  const videoId = extractYouTubeVideoId(track);
  if (videoId && iframeApiAvailable) {
    return { engine: "youtube-iframe", tier: "tier1_iframe", videoId };
  }
  return { engine: "html-audio", tier: "tier3_html_audio", videoId };
}

export type WaterfallFailureEvent =
  | { kind: "iframe_error"; code?: number }
  | { kind: "iframe_timeout" }
  | { kind: "iframe_api_unavailable" }
  | { kind: "alt_search_empty" }
  | { kind: "html_audio_exhausted" };

export interface WaterfallDecision {
  action: "retry_alt_iframe" | "fallback_html_audio" | "skip_or_stop" | "ignore";
  nextEngine: PlaybackEngine;
  nextTier: WaterfallTier;
}

/**
 * Pure transition function for the 3-tier waterfall.
 * Guarantees at most ONE Tier 2 alternate YouTube upload retry per track
 * before falling through cleanly to Tier 3 (`/api/stream` + `<audio>`).
 */
export function decideNextWaterfallStep(
  params: {
    currentTier: WaterfallTier;
    altRetryUsed: boolean;
    sessionMatches: boolean;
  },
  event: WaterfallFailureEvent,
): WaterfallDecision {
  if (!params.sessionMatches) {
    return {
      action: "ignore",
      nextEngine:
        params.currentTier === "tier3_html_audio" ? "html-audio" : "youtube-iframe",
      nextTier: params.currentTier,
    };
  }

  if (event.kind === "iframe_api_unavailable") {
    return {
      action: "fallback_html_audio",
      nextEngine: "html-audio",
      nextTier: "tier3_html_audio",
    };
  }

  if (event.kind === "html_audio_exhausted") {
    return {
      action: "skip_or_stop",
      nextEngine: "html-audio",
      nextTier: "exhausted",
    };
  }

  if (params.currentTier === "tier1_iframe") {
    if (event.kind === "alt_search_empty" || params.altRetryUsed) {
      return {
        action: "fallback_html_audio",
        nextEngine: "html-audio",
        nextTier: "tier3_html_audio",
      };
    }
    const retryable =
      event.kind === "iframe_timeout" ||
      event.code === undefined ||
      YOUTUBE_RETRYABLE_ERROR_CODES.has(event.code);
    if (retryable) {
      return {
        action: "retry_alt_iframe",
        nextEngine: "youtube-iframe",
        nextTier: "tier2_alt_iframe",
      };
    }
    return {
      action: "fallback_html_audio",
      nextEngine: "html-audio",
      nextTier: "tier3_html_audio",
    };
  }

  if (params.currentTier === "tier2_alt_iframe") {
    return {
      action: "fallback_html_audio",
      nextEngine: "html-audio",
      nextTier: "tier3_html_audio",
    };
  }

  if (params.currentTier === "tier3_html_audio") {
    return {
      action: "skip_or_stop",
      nextEngine: "html-audio",
      nextTier: "exhausted",
    };
  }

  return {
    action: "skip_or_stop",
    nextEngine: "html-audio",
    nextTier: "exhausted",
  };
}

/**
 * Picks the highest-scoring alternate YouTube search result whose videoId has
 * not already been attempted AND passes `scoreCandidate` when `sourceTrack` is
 * provided (preventing unrelated songs from playing on embed fallback).
 */
export function pickAlternateEmbeddableTrack(
  candidates: readonly Track[],
  triedVideoIds: ReadonlySet<string>,
  sourceTrack?: Pick<Track, "title" | "artist" | "duration">,
): { videoId: string; track: Track } | null {
  let best: { videoId: string; track: Track; score: number } | null = null;
  for (const cand of candidates) {
    const vid = extractYouTubeVideoId(cand);
    if (!vid) continue;
    if (triedVideoIds.has(vid)) continue;
    if (!sourceTrack) {
      return { videoId: vid, track: cand };
    }
    const decision = scoreCandidate(sourceTrack, {
      title: cand.title,
      artist: cand.artist,
      duration: cand.duration,
    });
    if (!decision.accepted) continue;
    if (!best || decision.score > best.score) {
      best = { videoId: vid, track: cand, score: decision.score };
    }
  }
  return best ? { videoId: best.videoId, track: best.track } : null;
}

/** Builds a clean search query targeting embeddable topic/audio uploads. */
export function buildAltEmbedSearchQuery(
  track: Pick<Track, "title" | "artist">,
): string {
  const cleanTitle = (track.title ?? "")
    .replace(/\s+\|.*$/, "")
    .replace(/\s*[\(\[](?:official\s*(?:music\s*|lyric(?:s)?\s*)?(?:video|audio|visualizer)|lyrics?|hd|4k|8k|remaster(?:ed)?|full\s*song)[\)\]]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cleanArtist = (track.artist ?? "")
    .replace(/\s*-\s*topic$/i, "")
    .replace(/\s*vevo$/i, "")
    .replace(/\s+official$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return `${cleanTitle} ${cleanArtist} topic audio`.replace(/\s+/g, " ").trim();
}

export interface MutualExclusionPlan {
  pauseHtmlAudio: boolean;
  stopYouTubeIframe: boolean;
  activeEngine: PlaybackEngine;
}

/**
 * Returns the exact stop/pause directives required whenever transitioning to
 * `targetEngine` so both engines can NEVER play simultaneously.
 */
export function planMutualExclusion(
  targetEngine: PlaybackEngine,
): MutualExclusionPlan {
  if (targetEngine === "youtube-iframe") {
    return {
      pauseHtmlAudio: true,
      stopYouTubeIframe: false,
      activeEngine: "youtube-iframe",
    };
  }
  return {
    pauseHtmlAudio: false,
    stopYouTubeIframe: true,
    activeEngine: "html-audio",
  };
}
