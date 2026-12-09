"use client";

/**
 * useTrending — one read of the existing GET /api/trending for the search page's
 * browse state (the "Popular searches" panel and the sections shown before the
 * user types anything).
 *
 * WHY its own hook: the search page's request pipeline (debounce, abort,
 * generation guard) is deliberately untouched by this redesign, and this fetch
 * has nothing to do with it — different endpoint, different lifetime, no
 * debounce. Owning the AbortController here keeps the two concerns from
 * entangling. It is fetched once per mount, never per keystroke.
 *
 * Failure is silent by design: the route can answer with a typed ApiError or a
 * 502 when no source resolves, and a search page whose decorative panel is empty
 * is still a working search page. `tracks` simply stays empty and the caller
 * falls back to its own copy.
 */
import { useEffect, useState } from "react";
import type { SearchResponse, Track } from "@/lib/types";

export default function useTrending(limit = 12): Track[] {
  const [tracks, setTracks] = useState<Track[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`/api/trending?limit=${limit}`, {
          signal: controller.signal,
        });
        const data = (await res
          .json()
          .catch(() => null)) as SearchResponse | null;
        if (controller.signal.aborted) return;
        if (data?.ok) setTracks(data.results);
      } catch {
        // Aborted on unmount or offline: leave the empty state in place.
      }
    })();
    return () => controller.abort();
  }, [limit]);

  return tracks;
}
