/**
 * iTunes music source — public 30-second preview fallback & batched metadata
 * enrichment.
 *
 * Uses ONE iTunes Search API call per search (`limit=50`) and matches rows
 * locally with `scoreCandidate` to stay well under Apple's ~20 req/min rate
 * limit. Unmatched rows may optionally fall back to ONE cached public Deezer
 * search (`https://api.deezer.com/search`).
 */
import { TTLCache, healthCache } from "@/lib/server/cache";
import { buildProxyUrl, fetchJson } from "@/lib/server/http";
import { shareInflight } from "@/lib/server/inflight";
import { pickBestScoredCandidate, scoreCandidate } from "@/lib/shared/match";
import { isYouTubeLabelChannel, parseTrackQuery } from "@/lib/shared/text";
import { itunesFetchJson } from "@/lib/server/throttle";
import type { Track, SearchOpts, StreamResult } from "@/lib/types";
import type { MusicSource, ServiceError } from "@/lib/server/sources/types";

/** Shape of one result row returned by the iTunes Search API. */
export interface ItunesResult {
  trackName?: string;
  artistName?: string;
  trackTimeMillis?: number;
  artworkUrl100?: string;
  previewUrl?: string;
  collectionName?: string;
}

/** Shape of the iTunes Search API response. */
interface ItunesSearchResponse {
  resultCount: number;
  results: ItunesResult[];
}

/** Shape of one result row returned by the public Deezer Search API. */
export interface DeezerResult {
  title?: string;
  duration?: number;
  artist?: { name?: string };
  album?: { title?: string; cover_xl?: string; cover_big?: string; cover_medium?: string };
}

interface DeezerSearchResponse {
  data?: DeezerResult[];
}

const ART_SMALL = "100x100bb";
const DEEZER_CACHE_KEY = "__sonic_deezer_meta_cache_v1__";
const DEEZER_TTL_MS = 60 * 60 * 1000;

function getDeezerCache(): TTLCache<DeezerResult[]> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[DEEZER_CACHE_KEY] as TTLCache<DeezerResult[]> | undefined;
  if (existing instanceof TTLCache) return existing;
  const fresh = new TTLCache<DeezerResult[]>(DEEZER_TTL_MS, 256);
  g[DEEZER_CACHE_KEY] = fresh;
  return fresh;
}

/** Pure matcher: enriches tracks locally from one batched iTunes response. */
export function matchTracksWithItunesBatch(
  tracks: readonly Track[],
  results: readonly ItunesResult[],
): Track[] {
  if (tracks.length === 0 || results.length === 0) return [...tracks];

  return tracks.map((track) => {
    const labelChannel = isYouTubeLabelChannel(track.artist);
    const matchInput = {
      title: track.title,
      artist: labelChannel ? "" : track.artist,
      duration: track.duration,
    };
    let best: { item: ItunesResult; score: number } | null = null;
    for (const r of results) {
      if (!r.trackName) continue;
      const candDuration =
        typeof r.trackTimeMillis === "number" && Number.isFinite(r.trackTimeMillis)
          ? Math.round(r.trackTimeMillis / 1000)
          : 0;
      const decision = scoreCandidate(matchInput, {
        title: r.trackName,
        artist: r.artistName ?? "",
        duration: candDuration,
      });
      if (!decision.accepted) continue;
      if (!best || decision.score > best.score) {
        best = { item: r, score: decision.score };
      }
    }
    if (!best) return track;

    const upgradedArt = best.item.artworkUrl100
      ? best.item.artworkUrl100.replace(ART_SMALL, "600x600bb")
      : "";
    const artist = best.item.artistName?.trim() || track.artist;
    const album = best.item.collectionName?.trim() || track.album;
    return {
      ...track,
      artist,
      ...(album ? { album } : {}),
      artwork: upgradedArt || track.artwork,
      matched: true,
    };
  });
}

/** Pure matcher: enriches ONLY unmatched tracks locally from one Deezer response. */
export function matchUnmatchedWithDeezerBatch(
  tracks: readonly Track[],
  results: readonly DeezerResult[],
): Track[] {
  if (tracks.length === 0 || results.length === 0) return [...tracks];

  return tracks.map((track) => {
    if (track.matched) return track;
    const labelChannel = isYouTubeLabelChannel(track.artist);
    const matchInput = {
      title: track.title,
      artist: labelChannel ? "" : track.artist,
      duration: track.duration,
    };
    let best: { item: DeezerResult; score: number } | null = null;
    for (const r of results) {
      if (!r.title) continue;
      const decision = scoreCandidate(matchInput, {
        title: r.title,
        artist: r.artist?.name ?? "",
        duration: typeof r.duration === "number" ? r.duration : 0,
      });
      if (!decision.accepted) continue;
      if (!best || decision.score > best.score) {
        best = { item: r, score: decision.score };
      }
    }
    if (!best) return track;

    const art =
      best.item.album?.cover_xl ||
      best.item.album?.cover_big ||
      best.item.album?.cover_medium ||
      "";
    const artist = best.item.artist?.name?.trim() || track.artist;
    const album = best.item.album?.title?.trim() || track.album;
    return {
      ...track,
      artist,
      ...(album ? { album } : {}),
      artwork: art || track.artwork,
      matched: true,
    };
  });
}

async function fetchDeezerBatch(query: string): Promise<DeezerResult[]> {
  const norm = query.trim().toLowerCase();
  if (!norm) return [];
  const cache = getDeezerCache();
  const cached = cache.get(norm);
  if (cached !== undefined) return cached;

  return shareInflight("deezer_meta", norm, async () => {
    try {
      const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=50`;
      const data = await fetchJson<DeezerSearchResponse>(url, undefined, 5_000);
      const rows = Array.isArray(data?.data) ? data.data : [];
      cache.set(norm, rows);
      return rows;
    } catch {
      return [];
    }
  });
}

/**
 * Enriches an entire search batch using AT MOST ONE iTunes request (`limit=50`)
 * and, only if some rows remain unmatched, ONE cached public Deezer search.
 * On 403/429/network errors, preserves original YouTube track metadata cleanly.
 */
export async function enrichTracksBatch(
  query: string,
  tracks: readonly Track[],
): Promise<Track[]> {
  if (tracks.length === 0) return [];
  const cleanQ = query.trim();
  if (!cleanQ) return [...tracks];

  let enriched: Track[] = [...tracks];
  try {
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&media=music&entity=song&limit=50`;
    const data = await itunesFetchJson<ItunesSearchResponse>(itunesUrl);
    enriched = matchTracksWithItunesBatch(tracks, data.results ?? []);
  } catch {
    // 403/429/timeout: keep YouTube metadata as-is.
  }

  if (enriched.some((t) => !t.matched)) {
    const deezerRows = await fetchDeezerBatch(cleanQ);
    if (deezerRows.length > 0) {
      enriched = matchUnmatchedWithDeezerBatch(enriched, deezerRows);
    }
  }

  return enriched;
}

export class iTunesSource implements MusicSource {
  readonly id = "itunes" as const;

  async search(_q: string, _opts?: SearchOpts): Promise<Track[]> {
    return [];
  }

  async getStream(_id: string): Promise<StreamResult> {
    const err: ServiceError = {
      ok: false,
      code: "NO_PREVIEW",
      message: "iTunes requires full track metadata to resolve a preview",
      source: "itunes",
    };
    throw err;
  }

  async resolvePreviewFor(track: Track): Promise<StreamResult> {
    const parsed = parseTrackQuery({
      title: track.title ?? "",
      artist: track.artist ?? "",
    });
    const query = parsed.query || parsed.coreTitle;
    if (!query) {
      const err: ServiceError = {
        ok: false,
        code: "NO_PREVIEW",
        message: "No iTunes preview found",
        source: "itunes",
      };
      throw err;
    }

    const runLookup = async (q: string) => {
      const term = encodeURIComponent(q);
      const url = `https://itunes.apple.com/search?term=${term}&media=music&entity=song&limit=5`;
      const data = await itunesFetchJson<ItunesSearchResponse>(url);
      return pickBestScoredCandidate("itunes", track, data.results ?? [], (r) => {
        if (!r.previewUrl || !r.trackName) return null;
        return {
          title: r.trackName,
          artist: r.artistName ?? "",
          duration:
            typeof r.trackTimeMillis === "number" && Number.isFinite(r.trackTimeMillis)
              ? Math.round(r.trackTimeMillis / 1000)
              : 0,
        };
      });
    };

    let picked = await runLookup(query);
    if (!picked?.item.previewUrl && parsed.fallbackQuery && !parsed.hasVersionQualifier) {
      picked = await runLookup(parsed.fallbackQuery);
    }

    if (!picked?.item.previewUrl) {
      const err: ServiceError = {
        ok: false,
        code: "NO_PREVIEW",
        message: "No iTunes preview found",
        source: "itunes",
      };
      throw err;
    }

    return {
      url: buildProxyUrl(picked.item.previewUrl, "audio/x-m4a"),
      format: "audio/x-m4a",
      expiresSec: 3600,
    };
  }

  async getRelated(_id: string): Promise<Track[]> {
    return [];
  }

  async isAvailable(): Promise<boolean> {
    const cached = healthCache.get("itunes");
    if (cached !== undefined) return cached;

    let result = false;
    try {
      await fetchJson(
        "https://itunes.apple.com/search?term=test&media=music&entity=song&limit=1",
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            Accept: "application/json",
          },
        },
        9_000,
      );
      result = true;
    } catch {
      result = false;
    }
    healthCache.set("itunes", result);
    return result;
  }
}

/** Legacy single-track helper kept for compatibility; prefers batch helper in resolver. */
export async function enrichFromItunes(track: Track): Promise<Track> {
  const [res] = await enrichTracksBatch(
    parseTrackQuery({ title: track.title, artist: track.artist }).query || track.title,
    [track],
  );
  return res ?? track;
}
