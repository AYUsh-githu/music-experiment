/**
 * YouTube music source (primary search/metadata backend).
 *
 * STREAMING STATUS (verified Wave 4, youtubei.js 18.3.0): search and metadata
 * work on the WEB session. Streaming works by overriding the client PER-REQUEST
 * with the mobile streaming client (STREAM_CLIENT from innertube.ts) via
 * `getBasicInfo(id, { client })` — that client returns non-empty, deciphered
 * audio URLs (verified GET Range -> HTTP 206) where the plain WEB client returns
 * URL-less formats (PO-Token wall). getStream still guards: if getInfo yields
 * zero usable audio (byte-for-byte no URL), it throws a typed STREAM_UNAVAILABLE
 * so the resolver transparently fails over to iTunes previews.
 */
import {
  classifyYoutubeError,
  createFreshVisitorInnertube,
  getInnertube,
  promoteInnertubeSession,
  RETRY_STREAM_CLIENTS,
  STREAM_CLIENT,
  STREAM_CLIENT_GROUPS,
  tryGetStreamingFormats,
  type StreamingInfo,
  type YoutubeFailureKind,
} from "@/lib/server/innertube";
import {
  createProxyTunnelFetch,
  getYoutubeSafeProxies,
  YT_SAFE_PROXY_TIMEOUT_MS,
} from "@/lib/server/ytSafeProxy";
import { healthCache } from "@/lib/server/cache";
import { buildProxyUrl, mimeOf } from "@/lib/server/http";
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

/**
 * Shape of a watch-next feed node (CompactVideo in youtubei.js 18.3.0).
 * Surfaced so getRelated can normalize it into the shared YtVideo shape.
 */
interface RelatedNode {
  video_id?: string;
  id?: string;
  title?: { text?: string };
  author?: { name?: string };
  duration?: { seconds?: number };
  thumbnails?: { url?: string }[];
}

/**
 * Maps raw youtubei.js video-shaped rows into normalized Tracks.
 *
 * WHY it's shared: search (query results) and getRelated (radio autoplay) both
 * reduce the same Innertube video shape into Tracks. Keeping one mapper here
 * guarantees every track — search, stream, radio — has the identical contract
 * (plan §3.6). Rows we can't key or display (no id → no stream resolution; no
 * title → unusable in the queue UI) are skipped defensively; never throws.
 */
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

/** Preferred audio format selector passed to youtubei.js chooseFormat. */
type StreamQualityOpts = { quality?: "best" | "low" };

export class YouTubeSource implements MusicSource {
  readonly id = "youtube" as const;

  /**
   * Searches YouTube and normalizes the top video hits into Tracks.
   *
   * WHY: search results carry no playable stream yet — streams must be resolved
   * lazily at play time because YouTube URLs expire (~6h). So search only builds
   * metadata + metadata-based ids (`yt:${videoId}`).
   * Never throws for bad input: rows without an id/title are skipped defensively.
   *
   * The Innertube init + search are wrapped in a 10s timeout (mirroring getStream/
   * getRelated) so a hung network/DNS can't stall /api/search or every /api/trending
   * seed indefinitely (final audit finding) — it fails over or 502s promptly.
   */
  async search(q: string, opts?: SearchOpts): Promise<Track[]> {
    const yt = await withTimeout(getInnertube(), 10_000, "YouTube init timed out");
    const limit = opts?.limit ?? 20;
    const rawCap = limit + SEARCH_OVERFETCH_BUFFER;

    const search = await withTimeout(yt.search(q), 10_000, "YouTube search timed out");
    const firstVideos = (search.videos ?? []) as unknown[];
    const firstTracks = toTracks(firstVideos, rawCap);

    const cfg = loadSearchFilterConfig();
    let finalFiltered = filterSongCandidates(firstTracks, q, cfg);

    // If strict filtering left too few songs and a second page exists, pull ONE
    // time-boxed continuation page before hitting safety backfill.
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
   * Resolves a playable stream URL for a track's source-native id.
   *
   * WHY the client MATRIX (fallback): the default WEB client returns URL-less
   * formats (PO-Token wall), so getStream walks the CLIENT MATRIX from innertube
   * (IOS → ANDROID_VR → MWEB → TV → WEB) via tryGetStreamingFormats until one
   * inner client hands back a non-empty, deciphered https audio URL. No single
   * client is guaranteed for every video, so trying the matrix in order with
   * graceful per-client failure maximizes the odds of a playable stream. If NO
   * client yields a usable URL, we throw a typed STREAM_UNAVAILABLE so the
   * resolver transparently fails over to iTunes — never a URL-less success.
   *
   * A 10s timeout wraps the whole matrix walk (plan §3.1) so a hung Innertube /
   * getInfo chain can't stall playback — the resolver fails over promptly.
   *
   * `opts.quality` (plan §4.3) lets the resolver request the leanest available
   * audio format ('low') for constrained connections; absent it, we keep the
   * best audio quality. When 'low' is requested but no low-bitrate audio exists
   * on the video, chooseFormat throws — we degrade to 'best' rather than fail.
   */
  async getStream(id: string, opts?: StreamQualityOpts): Promise<StreamResult> {
    const quality = opts?.quality ?? "best";
    const diagnostics: string[] = [];
    const kindCounts = new Map<YoutubeFailureKind, number>();
    const bumpKind = (k: YoutubeFailureKind) => {
      kindCounts.set(k, (kindCounts.get(k) ?? 0) + 1);
    };

    const selectDirectFormat = (info: StreamingInfo): StreamResult | null => {
      let chosen: { url?: string } | undefined;
      if (quality === "low") {
        try {
          chosen = info.chooseFormat({ quality: "low", type: "audio" }) as unknown as {
            url?: string;
          };
        } catch {
          chosen = info.chooseFormat({ quality: "best", type: "audio" }) as unknown as {
            url?: string;
          };
        }
      } else {
        chosen = info.chooseFormat({ quality: "best", type: "audio" }) as unknown as {
          url?: string;
        };
      }
      if (!chosen?.url) return null;
      const mime = mimeOf(chosen);
      return { url: buildProxyUrl(chosen.url, mime), format: mime, expiresSec: 6 * 3600 };
    };

    const pickPrimaryKind = (): YoutubeFailureKind => {
      const priorityOrder: YoutubeFailureKind[] = [
        "bot_check",
        "po_token",
        "http_403",
        "timeout",
        "video_unavailable",
        "empty_formats",
        "STREAM_UNAVAILABLE",
      ];
      return (
        priorityOrder.find((k) => (kindCounts.get(k) ?? 0) > 0) ?? "STREAM_UNAVAILABLE"
      );
    };

    const pinnedVisitorData = Boolean(process.env.YTM_VISITOR_DATA?.trim());

    try {
      // 1) Walk all 9 clients in strict priority order across 3 major groups:
      //    Group 1: ANDROID_VR -> TV -> TV_SIMPLY (shared session)
      //    Group 2: WEB_EMBEDDED -> VISIONOS     (fresh visitorData when unpinned)
      //    Group 3: ANDROID -> IOS -> MWEB -> WEB (fresh visitorData when unpinned)
      for (let groupIdx = 0; groupIdx < STREAM_CLIENT_GROUPS.length; groupIdx += 1) {
        const groupClients = STREAM_CLIENT_GROUPS[groupIdx];
        const useFresh = groupIdx > 0 && !pinnedVisitorData;

        let ytSession;
        try {
          ytSession = useFresh
            ? await withTimeout(
                createFreshVisitorInnertube(),
                8_000,
                "YouTube fresh visitor init timed out",
              )
            : await withTimeout(getInnertube(), 8_000, "YouTube init timed out");
        } catch (initErr) {
          const msg = initErr instanceof Error ? initErr.message : String(initErr ?? "");
          const k = classifyYoutubeError(msg);
          bumpKind(k);
          diagnostics.push(`g${groupIdx + 1}_init:${k}`);
          continue;
        }

        const attempt = await withTimeout(
          tryGetStreamingFormats(id, {
            clients: groupClients,
            innertube: ytSession,
            perClientTimeoutMs: 5_000,
            quality,
          }),
          15_000,
          `YouTube group ${groupIdx + 1} timed out`,
        );

        if (attempt.hls) {
          if (useFresh) promoteInnertubeSession(ytSession);
          return {
            url: buildProxyUrl(attempt.hls.playlistUrl, attempt.hls.format),
            format: attempt.hls.format,
            expiresSec: 6 * 3600,
          };
        }

        if (attempt.info) {
          const picked = selectDirectFormat(attempt.info);
          if (picked) {
            if (useFresh) promoteInnertubeSession(ytSession);
            return picked;
          }
          bumpKind("empty_formats");
          diagnostics.push(`${attempt.client ?? "direct"}:empty_formats`);
        } else {
          if (attempt.clientErrors.length > 0) {
            diagnostics.push(...attempt.clientErrors);
          }
          bumpKind(attempt.primaryKind);
        }
      }

      // 2) Optional explicit safe proxy layer (ONLY when YT_SAFE_PROXIES is configured).
      //    If unset/empty, this block is skipped completely (pure direct client behaviour).
      const safeProxies = getYoutubeSafeProxies();
      if (safeProxies.length > 0) {
        for (const proxy of safeProxies) {
          const proxiedFetch = createProxyTunnelFetch(proxy, YT_SAFE_PROXY_TIMEOUT_MS);
          console.info(`[youtube] trying safe proxy ${proxy.label} for id=${id}`);
          try {
            const proxyYt = await withTimeout(
              createFreshVisitorInnertube({ fetch: proxiedFetch }),
              YT_SAFE_PROXY_TIMEOUT_MS + 1_000,
              "YouTube proxy init timed out",
            );
            const proxyAttempt = await withTimeout(
              tryGetStreamingFormats(id, {
                clients: RETRY_STREAM_CLIENTS,
                innertube: proxyYt,
                perClientTimeoutMs: YT_SAFE_PROXY_TIMEOUT_MS,
                quality,
                fetchFn: proxiedFetch,
              }),
              YT_SAFE_PROXY_TIMEOUT_MS * RETRY_STREAM_CLIENTS.length,
              "YouTube proxy extract timed out",
            );
            if (proxyAttempt.hls) {
              console.info(`[youtube] safe proxy succeeded: ${proxy.label}`);
              return {
                url: buildProxyUrl(proxyAttempt.hls.playlistUrl, proxyAttempt.hls.format),
                format: proxyAttempt.hls.format,
                expiresSec: 6 * 3600,
              };
            }
            if (proxyAttempt.info) {
              const picked = selectDirectFormat(proxyAttempt.info);
              if (picked) {
                console.info(`[youtube] safe proxy succeeded: ${proxy.label}`);
                return picked;
              }
            }
            diagnostics.push(`proxy(${proxy.label}):${proxyAttempt.primaryKind}`);
          } catch (proxyErr) {
            const msg = proxyErr instanceof Error ? proxyErr.message : String(proxyErr ?? "");
            diagnostics.push(`proxy(${proxy.label}):${classifyYoutubeError(msg)}`);
          }
        }
      }

      const primaryKind = pickPrimaryKind();
      const detail =
        diagnostics.length > 0
          ? diagnostics.join("; ").slice(0, 190)
          : "YouTube stream extraction failed";
      const err: ServiceError = {
        ok: false,
        code: primaryKind,
        message: detail,
        source: "youtube",
      };
      throw err;
    } catch (e) {
      const maybeSvc = e as Partial<ServiceError>;
      if (maybeSvc?.source === "youtube" && typeof maybeSvc?.code === "string" && maybeSvc.code) {
        throw e;
      }
      const rawMsg = e instanceof Error ? e.message : String(e ?? "YouTube stream unavailable");
      const kind = classifyYoutubeError(rawMsg);
      const err: ServiceError = {
        ok: false,
        code: kind,
        message: rawMsg.slice(0, 190),
        source: "youtube",
      };
      throw err;
    }
  }

  /**
   * Best-effort metadata lookup for a video id (Bug #6).
   *
   * WHY: /api/stream can be called with ONLY a videoId (no title/artist), which
   * left the iTunes/Saavn fallbacks nothing to search with → NO_SOURCE. This
   * resolves that metadata server-side from getInfo so the route can populate a
   * real track. It is deliberately best-effort: any failure (PO-Token, network,
   * extraction) returns empty values instead of throwing, so the route falls
   * through to its existing failover rather than 5xxing.
   *
   * youtubei.js exposes `basic_info.title` / `basic_info.author` /
   * `basic_info.duration` (verified in 18.3.0's MediaInfo.d.ts) — the same
   * author string that search's `v.author?.name` reads.
   */
  async getTrackInfo(videoId: string): Promise<{
    title: string;
    artist: string;
    duration: number;
  }> {
    try {
      const yt = await withTimeout(getInnertube(), 10_000, "YouTube init timed out");
      // Use the streaming client like getStream so a videoId-only lookup resolves
      // against the same client that will serve the stream; basic_info (title /
      // author / duration) is present on getBasicInfo regardless of client.
      const info = await withTimeout(
        yt.getBasicInfo(videoId, { client: STREAM_CLIENT }),
        10_000,
        "YouTube getInfo timed out"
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
      // Never let metadata resolution break the stream request — empty values
      // keep the route's normal failover path intact.
      return { title: "", artist: "", duration: 0 };
    }
  }

  /**
   * Returns similar tracks for radio autoplay (plan §3.6 / §4.1).
   *
   * WHY best-effort: getInfo is PO-Token affected and can throw for many reasons
   * (network, extraction, permission), and related tracks are an enhancement,
   * not a hard dependency. We return [] on ANY failure so the /api/related route
   * never 5xxes for a missing radio list; the resolver has a search-based
   * fallback upstream.
   *
   * NOTE (verified against youtubei.js 18.3.0): VideoInfo exposes the related
   * back-half through `watch_next_feed` (CompactVideo nodes) — there is no
   * `getRelated()` method. We read that feed and normalize each node into the
   * same YtVideo shape search produces, so toTracks maps both uniformly.
   */
  async getRelated(id: string): Promise<Track[]> {
    try {
      const yt = await withTimeout(getInnertube(), 10_000, "YouTube init timed out");
      const info = await withTimeout(yt.getInfo(id), 10_000, "YouTube getInfo timed out");
      const nodes = (info.watch_next_feed ?? []) as unknown as RelatedNode[];
      const shaped: YtVideo[] = [];
      for (const n of nodes) {
        // CompactVideo keys its id as `video_id` (the deprecated `id` getter
        // just forwards it); other node types may surface plain `id`. Accept
        // either, then drop anything we still can't key.
        const vidId = typeof n.video_id === "string" ? n.video_id : typeof n.id === "string" ? n.id : undefined;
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
      // Never leak a PO-token / extraction failure into the radio pipeline.
      return [];
    }
  }

  /**
   * Cheap health probe via a tiny search, cached ~60s.
   *
   * WHY: isAvailable() decides failover ordering without paying a full request
   * on every call. The result is cached in healthCache so repeated lookups in a
   * short window reuse the same answer.
   */
  async isAvailable(): Promise<boolean> {
    const cached = healthCache.get("youtube");
    if (cached !== undefined) return cached;

    const probe = async (): Promise<boolean> => {
      try {
        const yt = await getInnertube();
        await yt.search("aa");
        return true;
      } catch {
        return false;
      }
    };

    return probeAndCache("youtube", probe);
  }
}

/**
 * Runs a health probe and stores its result in healthCache for 60s.
 *
 * WHY: keeping the probe-and-cache logic here (rather than inside each source)
 * guarantees every source caches identically — read once, reuse for a minute.
 */
async function probeAndCache(key: string, probe: () => Promise<boolean>): Promise<boolean> {
  const result = await probe();
  healthCache.set(key, result);
  return result;
}

/**
 * Races a promise against a timeout, rejecting with a clear Error on exceed.
 *
 * WHY: youtubei.js network calls don't always accept an AbortSignal, so we race
 * them against an AbortSignal.timeout to enforce the plan's 10s cap without
 * depending on the library to honour cancellation.
 */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}
