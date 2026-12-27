"use client";

/**
 * LyricsProvider — ONE owner of the lyrics request/state for the whole app.
 *
 * WHY THIS EXISTS (Phase 8, in-rail lyrics): lyrics are now shown in TWO places
 * at once — the FullPlayer's pane and the album-art rail overlay in Shell. Both
 * must show the same lines for the same track, and a second fetch path would
 * double the request volume, drift on cache eviction, and let the two surfaces
 * disagree about which track is loaded. So the fetch, the generation guard, the
 * per-key cache and the loading flag move here, and both surfaces subscribe.
 *
 * CONTRACT COMPATIBILITY: the state object is byte-identical in shape to the
 * `LyricsResponse` FullPlayer already consumed, so its lyrics pane is unchanged
 * except for where the value comes from. The fetch itself (`/api/lyrics`, its
 * params, its dedupe key) is a verbatim move — no query, header or cache rule
 * was altered.
 *
 * WHY A PROVIDER AND NOT A MODULE-LEVEL STORE (as the toast store does): lyrics
 * depend on the *current track*, which lives in the player context. A provider
 * inside PlayerProvider can read it with a hook; a module store would need the
 * player to push into it, inverting the ownership for no gain.
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePlayer } from "@/lib/client/PlayerContext";
import type { LyricLine } from "@/lib/client/lyricsParser";
import { getApiUrl } from "@/lib/api";
import { cleanArtist, cleanTitle, stripYouTubeChannelNoise } from "@/lib/shared/text";

/** Success envelope of GET /api/lyrics — mirrors the route's LyricsResponse. */
export interface LyricsResponse {
  ok: boolean;
  plain?: string;
  synced?: LyricLine[];
  code?: string;
  message?: string;
}

/** Joined key for a lyric request, so we can dedupe by the exact request params. */
function lyricKey(title: string, artist: string, album: string | undefined, duration: number): string {
  return `${title}\u0001${artist}\u0001${album ?? ""}\u0001${duration}`;
}

interface LyricsApi {
  /** The response for the CURRENT track, or null while unknown. */
  lyrics: LyricsResponse | null;
  /** True while a request for the current track is in flight. */
  loading: boolean;
  /** Sorted synced lines when the response carries any. */
  synced: LyricLine[] | undefined;
  /** Plain text fallback when no timings were found. */
  plain: string | undefined;
}

const LyricsContext = createContext<LyricsApi | null>(null);

const MAX_LYRICS_CACHE_ENTRIES = 100;

function writeLruCache(
  map: Map<string, LyricsResponse>,
  key: string,
  value: LyricsResponse
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_LYRICS_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function LyricsProvider({ children }: { children: React.ReactNode }) {
  const { currentTrack } = usePlayer();
  const [lyrics, setLyrics] = useState<LyricsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  // Cache keyed by request signature so reselecting the same track does not
  // refetch. A ref, so a hit never triggers a render by itself.
  const cache = useRef<Map<string, LyricsResponse>>(new Map());
  // Generational token so an in-flight fetch for an old track is ignored.
  const abort = useRef<number>(0);

  // Besides the full-player pane, the in-rail overlay shows lyrics whenever a
  // track is loaded — so the feed is no longer gated on `nowPlayingOpen`. The
  // request is identical either way; only the gate changed.
  const active = !!currentTrack;

  useEffect(() => {
    if (!currentTrack || !active) return;
    const dur =
      typeof currentTrack.duration === "number" &&
      Number.isFinite(currentTrack.duration) &&
      currentTrack.duration > 0
        ? Math.round(currentTrack.duration)
        : 0;
    const cleanedTitle = cleanTitle(currentTrack.title) || currentTrack.title;
    const cleanedArtist =
      stripYouTubeChannelNoise(cleanArtist(currentTrack.artist)) || currentTrack.artist;
    const key = lyricKey(cleanedTitle, cleanedArtist, currentTrack.album, dur);

    const cached = cache.current.get(key);
    if (cached) {
      cache.current.delete(key);
      cache.current.set(key, cached);
      setLyrics(cached);
      setLoading(false);
      return;
    }

    // Bump the generation to invalidate any fetch for a previous track. The
    // value is ALSO captured as `token` for this effect's cleanup, which is the
    // copy the rules-of-hooks guidance asks for (a ref read inside a cleanup
    // closure sees whatever the ref holds by then, not what it held at setup).
    const token = ++abort.current;
    setLyrics(null);
    setLoading(true);

    const params = new URLSearchParams({
      title: cleanedTitle,
      artist: cleanedArtist,
    });
    if (currentTrack.album) params.set("album", currentTrack.album);
    if (dur > 0) {
      params.set("duration", String(dur));
    }

    (async () => {
      try {
        const res = await fetch(getApiUrl(`/api/lyrics?${params.toString()}`));
        let data: LyricsResponse | null = null;
        try {
          data = (await res.json()) as LyricsResponse;
        } catch {
          if (token !== abort.current) return;
          setLyrics({
            ok: false,
            code: "LYRICS_UNAVAILABLE",
            message: "Lyrics service returned an invalid response.",
          });
          return;
        }
        if (token !== abort.current) return; // superseded by a newer track
        const norm: LyricsResponse =
          data && data.ok
            ? data
            : { ok: false, code: data?.code, message: data?.message };
        const isDefinitiveHit = res.ok && norm.ok === true;
        const isDefinitiveMiss =
          res.status === 404 && !norm.ok && norm.code === "NO_LYRICS";
        if (isDefinitiveHit || isDefinitiveMiss) {
          writeLruCache(cache.current, key, norm);
          setLyrics(norm);
        } else {
          // Transient failures (502, 5xx, rate-limits) must never be cached.
          setLyrics({
            ok: false,
            code: "LYRICS_UNAVAILABLE",
            message: norm.message || "Lyrics service is temporarily unavailable.",
          });
        }
      } catch {
        if (token !== abort.current) return;
        setLyrics({
          ok: false,
          code: "LYRICS_UNAVAILABLE",
          message: "Lyrics service is temporarily unavailable.",
        });
      } finally {
        if (token === abort.current) setLoading(false);
      }
    })();

    return () => {
      // Invalidate this generation on unmount/track change so a late response
      // cannot land in the new track's state. Written as a direct increment: the
      // comparison would read the ref inside a cleanup closure, which is exactly
      // what the exhaustive-deps rule warns about, and the intent here does not
      // depend on the comparison — a bump is only ever safe when it moves the
      // generation FORWARD, which this does unconditionally.
      abort.current += 1;
    };
  }, [currentTrack, active]);

  const value = useMemo<LyricsApi>(
    () => ({
      lyrics,
      loading,
      synced: lyrics?.ok ? lyrics.synced : undefined,
      plain: lyrics?.ok ? lyrics.plain : undefined,
    }),
    [lyrics, loading],
  );

  return <LyricsContext.Provider value={value}>{children}</LyricsContext.Provider>;
}

/** Read the shared lyrics feed. Throws outside the provider, like usePlayer. */
export function useLyrics(): LyricsApi {
  const ctx = useContext(LyricsContext);
  if (!ctx) throw new Error("useLyrics must be used within a LyricsProvider");
  return ctx;
}

/** Optional variant for decorative consumers that must tolerate a missing
 *  provider (a surface mounted outside AppProviders in a test or a story). */
export function useLyricsOptional(): LyricsApi | null {
  return useContext(LyricsContext);
}
