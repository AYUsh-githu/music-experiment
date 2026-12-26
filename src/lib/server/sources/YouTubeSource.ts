/**
 * YouTube metadata source (search, related tracks, and basic track info ONLY).
 *
 * Uses `youtubei.js` (an unofficial keyless interface) strictly for browsing
 * and metadata. Playback is handled client-side by the official YouTube IFrame
 * Player API; server-side YouTube stream extraction is intentionally disabled.
 */
import { getInnertube } from "@/lib/server/innertube";
import { healthCache } from "@/lib/server/cache";
import {
  filterSongCandidates,
  loadSearchFilterConfig,
  normalizeChannelArtist,
  type SearchFilterResult,
} from "@/lib/server/searchFilter";
import { parseYouTubeMetadata } from "@/lib/server/text";
import { bumpCounter } from "@/lib/server/telemetry";
import type { Track, SearchOpts, StreamResult } from "@/lib/types";
import type { MusicSource, ServiceError } from "@/lib/server/sources/types";

/** Max related/radio videos we normalize per request (route clamps on top). */
const RELATED_LIMIT = 40;
/** Extra raw candidates pulled per search before duration/compilation filtering. */
const SEARCH_OVERFETCH_BUFFER = 20;
const CONTINUATION_TIMEOUT_MS = 4_000;

function recordSearchFilterTelemetry(filtered: SearchFilterResult): void {
  let droppedLong = 0;
  let droppedShort = 0;
  let droppedLive = 0;
  for (const d of filtered.dropped) {
    if (d.reason === "live") droppedLive += 1;
    else if (d.reason === "short") droppedShort += 1;
    else droppedLong += 1; // covers "long" and "compilation"
  }
  if (droppedLong > 0) bumpCounter("searchDroppedLong", droppedLong);
  if (droppedShort > 0) bumpCounter("searchDroppedShort", droppedShort);
  if (droppedLive > 0) bumpCounter("searchDroppedLive", droppedLive);
  if (filtered.demotedCount > 0) bumpCounter("searchDemoted", filtered.demotedCount);
  if (filtered.backfilled) bumpCounter("searchBackfilled", 1);
}

/** Type guard / narrow helper for the youtubei.js video search results. */
interface YtVideo {
  id?: string;
  title?: { text?: string };
  author?: { name?: string };
  duration?: { seconds?: number };
  thumbnails?: { url?: string }[];
}

/** Shape of a watch-next feed node (CompactVideo in youtubei.js 18.3.0). */
interface RelatedNode {
  video_id?: string;
  id?: string;
  title?: { text?: string };
  author?: { name?: string };
  duration?: { seconds?: number };
  thumbnails?: { url?: string }[];
}

/** Maps raw youtubei.js video-shaped rows into normalized Tracks. */
function toTracks(videos: unknown[], limit: number): Track[] {
  const tracks: Track[] = [];
  for (const raw of videos) {
    if (tracks.length >= limit) break;
    const v = raw as YtVideo;
    const id = v.id;
    const title = v.title?.text;
    if (!id || !title) continue;

    const artwork =
      v.thumbnails && v.thumbnails.length > 0
        ? (v.thumbnails[v.thumbnails.length - 1].url ?? "")
        : "";

    const parsedMeta = parseYouTubeMetadata(
      title,
      normalizeChannelArtist(v.author?.name ?? "Unknown") || "Unknown",
    );

    tracks.push({
      id: `yt:${id}`,
      source: "youtube",
      videoId: id,
      title: parsedMeta.title || title,
      artist: parsedMeta.artist || "Unknown",
      duration: v.duration?.seconds ?? 0,
      artwork,
      matched: false,
    });
  }
  return tracks;
}

export class YouTubeSource implements MusicSource {
  readonly id = "youtube" as const;

  async search(q: string, opts?: SearchOpts): Promise<Track[]> {
    const yt = await withTimeout(getInnertube(), 10_000, "YouTube init timed out");
    const limit = opts?.limit ?? 20;
    const rawCap = limit + SEARCH_OVERFETCH_BUFFER;

    const search = await withTimeout(yt.search(q), 10_000, "YouTube search timed out");
    const firstVideos = (search.videos ?? []) as unknown[];
    const firstTracks = toTracks(firstVideos, rawCap);

    const cfg = loadSearchFilterConfig();
    let finalFiltered = filterSongCandidates(firstTracks, q, cfg);

    const minDesired = Math.min(limit, 8);
    if (finalFiltered.kept.length < minDesired && search.has_continuation) {
      try {
        bumpCounter("searchContinuationFetched", 1);
        const nextPage = await withTimeout(
          search.getContinuation(),
          CONTINUATION_TIMEOUT_MS,
          "YouTube search continuation timed out",
        );
        const nextVideos = (nextPage?.videos ?? []) as unknown[];
        const nextTracks = toTracks(nextVideos, rawCap);
        const seenIds = new Set(firstTracks.map((t) => t.id));
        const merged = [...firstTracks];
        for (const t of nextTracks) {
          if (seenIds.has(t.id)) continue;
          seenIds.add(t.id);
          merged.push(t);
        }
        finalFiltered = filterSongCandidates(merged, q, cfg);
      } catch {
        // Continuation failure is non-fatal; keep page 1's filtered result.
      }
    }

    recordSearchFilterTelemetry(finalFiltered);
    return finalFiltered.kept.slice(0, limit);
  }

  /**
   * Server-side YouTube stream extraction is disabled. Full playback uses the
   * official YouTube IFrame Player API on the client; `/api/stream` serves only
   * public 30-second iTunes previews as fallback.
   */
  async getStream(_id: string): Promise<StreamResult> {
    const err: ServiceError = {
      ok: false,
      code: "STREAM_UNAVAILABLE",
      message: "Server-side YouTube streaming is disabled; use the YouTube IFrame player",
      source: "youtube",
    };
    throw err;
  }

  /** Best-effort basic metadata lookup for a videoId-only `/api/stream` fallback call. */
  async getTrackInfo(videoId: string): Promise<{
    title: string;
    artist: string;
    duration: number;
  }> {
    try {
      const yt = await withTimeout(getInnertube(), 10_000, "YouTube init timed out");
      const info = await withTimeout(
        yt.getBasicInfo(videoId),
        10_000,
        "YouTube getInfo timed out",
      );
      const basic = info.basic_info ?? {};
      const parsedMeta = parseYouTubeMetadata(
        basic.title ?? "",
        normalizeChannelArtist(basic.author ?? ""),
      );
      return {
        title: parsedMeta.title || basic.title || "",
        artist: parsedMeta.artist || basic.author || "",
        duration: typeof basic.duration === "number" ? basic.duration : 0,
      };
    } catch {
      return { title: "", artist: "", duration: 0 };
    }
  }

  /** Returns similar tracks for radio autoplay (best-effort, never throws). */
  async getRelated(id: string): Promise<Track[]> {
    try {
      const yt = await withTimeout(getInnertube(), 10_000, "YouTube init timed out");
      const info = await withTimeout(yt.getInfo(id), 10_000, "YouTube getInfo timed out");
      const nodes = (info.watch_next_feed ?? []) as unknown as RelatedNode[];
      const shaped: YtVideo[] = [];
      for (const n of nodes) {
        const vidId =
          typeof n.video_id === "string"
            ? n.video_id
            : typeof n.id === "string"
              ? n.id
              : undefined;
        if (!vidId) continue;
        shaped.push({
          id: vidId,
          title: n.title,
          author: n.author,
          duration: n.duration,
          thumbnails: n.thumbnails,
        });
      }
      const rawTracks = toTracks(shaped, shaped.length);
      const filtered = filterSongCandidates(rawTracks, "", loadSearchFilterConfig());
      recordSearchFilterTelemetry(filtered);
      return filtered.kept.slice(0, RELATED_LIMIT);
    } catch {
      return [];
    }
  }

  /** Cheap health probe via a tiny search, cached ~60s. */
  async isAvailable(): Promise<boolean> {
    const cached = healthCache.get("youtube");
    if (cached !== undefined) return cached;

    let result = false;
    try {
      const yt = await getInnertube();
      await yt.search("aa");
      result = true;
    } catch {
      result = false;
    }
    healthCache.set("youtube", result);
    return result;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}
