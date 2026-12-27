/**
 * Source orchestrator for browsing (YouTube via `youtubei.js`, unofficial
 * search/metadata interface) and server-side preview fallback (iTunes 30-second
 * public preview).
 *
 * Full-track playback runs client-side through the official YouTube IFrame
 * Player API; this resolver never extracts YouTube/JioSaavn streams or uses
 * cookies, proxies, or decryption.
 */
import { YouTubeSource } from "@/lib/server/sources/YouTubeSource";
import { iTunesSource, enrichTracksBatch } from "@/lib/server/sources/iTunesSource";
import { streamCache } from "@/lib/server/cache";
import { shareInflight } from "@/lib/server/inflight";
import { sanitizeLogText } from "@/lib/server/log";
import { filterSongCandidates, loadSearchFilterConfig } from "@/lib/server/searchFilter";
import { bumpCounter, recordResolution } from "@/lib/server/telemetry";
import type { StreamAttempt, StreamSourceId, Track } from "@/lib/types";
import type { ServiceError } from "@/lib/server/sources/types";

/** Single shared instances — never recreate per request (reuse caches + Innertube). */
export const sources: {
  youtube: YouTubeSource;
  itunes: iTunesSource;
} = {
  youtube: new YouTubeSource(),
  itunes: new iTunesSource(),
};

/** Backends that can answer a server stream resolution. */
export type StreamSource = StreamSourceId;

/** Result of resolving a playable preview stream, with which backend answered. */
export interface ResolvedStream {
  url: string;
  format: string;
  source: StreamSource;
  expiresSec: number;
  resolveMs?: number;
  cached?: boolean;
}

/** Default time budget for iTunes/Deezer enrichment on `/api/search` (ms). */
export const SEARCH_ENRICH_BUDGET_MS = 2_000;
/** Larger enrichment budget used for `/api/trending` hourly builds (ms). */
export const TRENDING_ENRICH_BUDGET_MS = 2_500;

export function getSearchEnrichBudgetMs(): number {
  const raw = process.env.SEARCH_ENRICH_BUDGET_MS;
  if (!raw) return SEARCH_ENRICH_BUDGET_MS;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : SEARCH_ENRICH_BUDGET_MS;
}

export interface SearchTracksOptions {
  enrichBudgetMs?: number;
  /** Called in the background once all straggler iTunes enrichments settle. */
  onEnriched?: (tracks: Track[]) => void;
}

function rankEnrichedTracks(tracks: Track[], query: string): Track[] {
  const queryWantsCover = /\bcover\b/i.test(query);
  return [...tracks].sort((a, b) => {
    const aCover = !queryWantsCover && /\bcover\b/i.test(a.title);
    const bCover = !queryWantsCover && /\bcover\b/i.test(b.title);
    if (aCover !== bCover) return aCover ? 1 : -1;
    const aMatched = a.matched ? 1 : 0;
    const bMatched = b.matched ? 1 : 0;
    return bMatched - aMatched;
  });
}

/** Searches YouTube and time-boxes ONE batched iTunes (+ optional Deezer) enrichment call. */
export async function searchTracks(
  q: string,
  limit?: number,
  opts?: SearchTracksOptions,
): Promise<Track[]> {
  const tracks = await sources.youtube.search(q, { limit });
  if (tracks.length === 0) return [];

  const budgetMs = opts?.enrichBudgetMs ?? getSearchEnrichBudgetMs();
  const batchPromise = enrichTracksBatch(q, tracks).then((full) => rankEnrichedTracks(full, q));

  if (budgetMs <= 0) {
    if (opts?.onEnriched) {
      const onEnriched = opts.onEnriched;
      void batchPromise.then(onEnriched).catch(() => undefined);
    } else {
      void batchPromise.catch(() => undefined);
    }
    return tracks;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const raceResult = await Promise.race([
    batchPromise.then((full) => ({ timedOut: false as const, full })),
    new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), budgetMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);

  if (!raceResult.timedOut) {
    return raceResult.full;
  }

  if (opts?.onEnriched) {
    const onEnriched = opts.onEnriched;
    void batchPromise.then(onEnriched).catch(() => undefined);
  } else {
    void batchPromise.catch(() => undefined);
  }
  return tracks;
}

function extractFailureInfo(
  err: unknown,
  fallbackKind: string,
): { kind: string; detail: string } {
  if (err && typeof err === "object") {
    const obj = err as { code?: unknown; message?: unknown };
    const kind = typeof obj.code === "string" && obj.code ? obj.code : fallbackKind;
    const rawMsg = typeof obj.message === "string" ? obj.message : "";
    return { kind, detail: sanitizeLogText(rawMsg, 200) };
  }
  return { kind: fallbackKind, detail: sanitizeLogText(String(err ?? ""), 200) };
}

/**
 * Resolves a public 30-second iTunes preview fallback for a track.
 * Concurrent requests for the same track share one in-flight lookup, and
 * successful proxy URLs are cached under `stream:<id>:<quality>`.
 */
export async function resolveStream(
  track: Track,
  opts?: { quality?: "best" | "low" },
): Promise<ResolvedStream> {
  const startMs = Date.now();
  const quality = opts?.quality ?? "best";
  const safeId = sanitizeLogText(track.videoId || track.id || "unknown", 64);

  const cacheKey = streamCacheKey(track, quality);
  const cached = streamCache.get(cacheKey);
  if (cached) {
    const hit = parseCachedStream(cached);
    if (hit && hit.url) {
      const totalMs = Date.now() - startMs;
      console.info(
        `[resolveStream] id=${safeId} served=${hit.source} cached=true ms=${totalMs}`,
      );
      recordResolution({
        served: hit.source,
        cached: true,
        ms: totalMs,
        attempts: [{ source: hit.source, outcome: "ok", ms: totalMs }],
      });
      return { ...hit, resolveMs: totalMs, cached: true };
    }
  }

  return shareInflight(
    "resolveStream",
    cacheKey,
    () => resolveStreamLeader(track, cacheKey, safeId, startMs),
    { onJoin: () => bumpCounter("streamInflightJoins") },
  );
}

async function resolveStreamLeader(
  track: Track,
  cacheKey: string,
  safeId: string,
  startMs: number,
): Promise<ResolvedStream> {
  const attempts: StreamAttempt[] = [];
  let resolved: ResolvedStream | undefined;

  const t0 = Date.now();
  try {
    const it = await sources.itunes.resolvePreviewFor(track);
    const ms = Date.now() - t0;
    resolved = { ...it, source: "itunes" };
    attempts.push({ source: "itunes", outcome: "ok", ms });
  } catch (err) {
    const ms = Date.now() - t0;
    const info = extractFailureInfo(err, "NO_PREVIEW");
    attempts.push({ source: "itunes", outcome: "fail", ms, ...info });
  }

  const totalMs = Date.now() - startMs;

  if (!resolved) {
    console.warn(`[resolveStream] id=${safeId} served=none cached=false ms=${totalMs}`);
    recordResolution({ served: "none", cached: false, ms: totalMs, attempts });
    const noSource: ServiceError = {
      ok: false,
      code: "NO_SOURCE",
      message: "No 30-second preview available for this track",
      source: "itunes",
      attempts,
    };
    throw noSource;
  }

  console.info(`[resolveStream] id=${safeId} served=itunes cached=false ms=${totalMs}`);
  recordResolution({ served: "itunes", cached: false, ms: totalMs, attempts });

  if (resolved.url && resolved.format) {
    resolved = {
      ...resolved,
      url: tagProxyUrl(resolved.url, cacheKey),
      resolveMs: totalMs,
      cached: false,
    };
    try {
      const advertisedMs = resolved.expiresSec > 0 ? resolved.expiresSec * 1000 : undefined;
      streamCache.set(cacheKey, serializeCachedStream(resolved), advertisedMs);
    } catch (err) {
      console.warn(
        `[resolveStream] cache write failed for id=${safeId} (${sanitizeLogText((err as Error)?.message ?? String(err), 120)})`,
      );
    }
  }
  return { ...resolved, resolveMs: totalMs, cached: false };
}

function tagProxyUrl(proxyUrl: string, cacheKey: string): string {
  if (!proxyUrl.startsWith("/api/proxy") || proxyUrl.includes("&ck=")) return proxyUrl;
  return `${proxyUrl}&ck=${encodeURIComponent(cacheKey)}`;
}

/** Drops a cached preview resolution by its proxy-URL `ck` tag. */
export function invalidateStreamByTag(tag: string): boolean {
  if (!tag) return false;
  try {
    return streamCache.delete(tag);
  } catch {
    return false;
  }
}

function streamCacheKey(track: Track, quality: "best" | "low"): string {
  return `stream:${track.id}:${quality}`;
}

function serializeCachedStream(r: ResolvedStream): string {
  return JSON.stringify({ ...r });
}

function parseCachedStream(raw: string): ResolvedStream | undefined {
  try {
    const o = JSON.parse(raw) as Partial<ResolvedStream>;
    if (typeof o.url === "string" && o.url && typeof o.format === "string") {
      return {
        url: o.url,
        format: o.format,
        source: "itunes",
        expiresSec: typeof o.expiresSec === "number" ? o.expiresSec : 3600,
      };
    }
  } catch {
    // Treat corrupt entries as a miss.
  }
  return undefined;
}

/** Returns similar tracks for radio autoplay (best-effort, never throws). */
export async function getRelatedTracks(
  videoId: string,
  title?: string,
  artist?: string,
  limit?: number,
): Promise<Track[]> {
  const cap = clampPositive(limit);

  try {
    const related = await sources.youtube.getRelated(videoId);
    const others = related.filter((t) => t.videoId !== videoId);
    if (others.length >= 1) return others.slice(0, cap);
  } catch {
    // Fall through to search-based fallback.
  }

  const query = artist?.trim?.() || title?.trim?.();
  if (query) {
    try {
      const results = await sources.youtube.search(query, { limit: cap });
      const strictFiltered = filterSongCandidates(results, "", loadSearchFilterConfig()).kept;
      const others = strictFiltered.filter((t) => t.videoId !== videoId);
      if (others.length >= 1) return others.slice(0, cap);
    } catch {
      // Search failed too — return empty list.
    }
  }

  return [];
}

function clampPositive(limit?: number): number {
  const n = Math.floor(Number(limit ?? 15));
  return Number.isFinite(n) && n > 0 ? n : 15;
}

export interface SourceProbeResult {
  status: "up" | "down";
  latencyMs: number;
  detail?: string;
}

const HEALTH_PROBE_TIMEOUT_MS = 8_000;

async function probeSource(fn: () => Promise<boolean>): Promise<SourceProbeResult> {
  const startMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const up = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("probe timed out")), HEALTH_PROBE_TIMEOUT_MS);
      }),
    ]);
    const latencyMs = Date.now() - startMs;
    return up
      ? { status: "up", latencyMs }
      : { status: "down", latencyMs, detail: "source unavailable" };
  } catch (err) {
    const latencyMs = Date.now() - startMs;
    const msg = err instanceof Error ? err.message : "probe failed";
    return { status: "down", latencyMs, detail: sanitizeLogText(msg, 120) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Probes the public preview fallback source with an ~8s timeout. */
export async function sourceHealthDetailed(): Promise<
  Record<StreamSourceId, SourceProbeResult>
> {
  const itunes = await probeSource(() => sources.itunes.isAvailable());
  return { itunes };
}
