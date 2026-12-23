"use client";

/**
 * Shared trending feed store + hook for Home and Search browse surfaces.
 *
 * WHY shared & non-aborting: HomeView and SearchPage both display `/api/trending`.
 * Sharing one in-memory row and one un-aborted in-flight fetch means navigating
 * Home → Search → Home triggers at most one HTTP request per cache window,
 * returns cached rows synchronously on remount, and never cancels an in-flight
 * fetch just because one consumer unmounted mid-navigation.
 */
import { useEffect, useState } from "react";
import type { SearchResponse, Track } from "@/lib/types";
import { getApiUrl } from "@/lib/api";

const CLIENT_TRENDING_TTL_MS = 5 * 60 * 1000;

let cachedTracks: Track[] | null = null;
let cachedAt = 0;
let inFlightFetch: Promise<{ ok: boolean; results: Track[] }> | null = null;

/** Returns the cached full trending list if any has been fetched in this session. */
export function getCachedTrending(): Track[] | null {
  return cachedTracks;
}

/** True when the client memory cache is past its fresh window and should revalidate. */
export function isTrendingCacheStale(): boolean {
  return !cachedTracks || Date.now() - cachedAt >= CLIENT_TRENDING_TTL_MS;
}

/**
 * Fetches `/api/trending` (full row) with in-flight coalescing.
 * Never aborted when individual components unmount.
 */
export async function fetchTrendingShared(
  force = false,
): Promise<{ ok: boolean; results: Track[] }> {
  if (!force && cachedTracks && !isTrendingCacheStale()) {
    return { ok: true, results: cachedTracks };
  }
  if (inFlightFetch) {
    return inFlightFetch;
  }

  inFlightFetch = (async () => {
    try {
      const res = await fetch(getApiUrl("/api/trending"));
      const data = (await res.json().catch(() => null)) as SearchResponse | null;
      if (res.ok && data?.ok && data.results.length > 0) {
        cachedTracks = data.results;
        cachedAt = Date.now();
        return { ok: true, results: data.results };
      }
      return { ok: Boolean(data?.ok), results: cachedTracks ?? [] };
    } catch {
      return { ok: false, results: cachedTracks ?? [] };
    } finally {
      inFlightFetch = null;
    }
  })();

  return inFlightFetch;
}

export default function useTrending(limit = 12): Track[] {
  const [tracks, setTracks] = useState<Track[]>(() =>
    cachedTracks ? cachedTracks.slice(0, limit) : [],
  );

  useEffect(() => {
    let cancelled = false;
    if (cachedTracks && !isTrendingCacheStale()) {
      return;
    }
    void fetchTrendingShared(Boolean(cachedTracks)).then((res) => {
      if (cancelled) return;
      if (res.results.length > 0) {
        setTracks(res.results.slice(0, limit));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [limit]);

  return tracks;
}
