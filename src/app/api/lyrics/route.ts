/**
 * GET /api/lyrics — Keyless lyrics lookup via LRCLIB with duration guard,
 * matching, sync tolerance, tri-state error honesty, and globalThis caching.
 *
 * Lookup order (verified live against lrclib.net on 2026-12-17: `album_name`
 * and `duration` are both optional on `/api/get`; `duration` is restricted to
 * 1..3600s, returning HTTP 400 ValidationError outside that window):
 *   1. Cleaned `/api/get` with `track_name`, `artist_name`, optional `album_name` & `duration`.
 *   2. Cleaned `/api/get` without `duration`.
 *   3. Structured `/api/search?track_name=...&artist_name=...` scored with match.ts.
 *
 * Duration guard: requests with duration > 1500s (25 min) return 404 NO_LYRICS
 * immediately without upstream calls (long compilations/mixes have no lyrics).
 */
import { NextRequest, NextResponse } from "next/server";
import { parseLRC, type LyricLine } from "@/lib/client/lyricsParser";
import {
  clampNumericParam,
  parseBoundedOptionalText,
  parseRequiredTextParam,
} from "@/lib/server/apiGuard";
import { TTLCache } from "@/lib/server/cache";
import { normalizeLrclibBase } from "@/lib/server/lrclibConfig";
import {
  LYRICS_MAX_TRACK_SEC,
  lookupLrcLibSteps,
} from "@/lib/server/lyricsUpstream";
import { cachedQuery } from "@/lib/server/queryCache";
import { bumpCounter } from "@/lib/server/telemetry";
import {
  buildLyricsQuery,
  type AcceptedLyricsMatch,
  type LyricsMatchDiagnostic,
} from "@/lib/server/lyricsMatch";
import type { ApiError } from "@/lib/types";

const LYRICS_CLIENT_HEADER = "Sonic v1.0 (personal-project)";
const UPSTREAM_TIMEOUT_MS = 8_000;
const LYRICS_HIT_TTL_MS = 24 * 60 * 60 * 1000;
const LYRICS_HIT_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const LYRICS_MISS_TTL_MS = 30 * 60 * 1000;
const LYRICS_MISS_MAX_ENTRIES = 128;
const LYRICS_MISS_CACHE_KEY = "__sonic_lyrics_miss_cache_v1__";

export type LyricsResponse =
  | {
      ok: true;
      plain?: string;
      synced?: LyricLine[];
      match?: LyricsMatchDiagnostic;
    }
  | ApiError;

type LyricsOutcome =
  | { kind: "hit"; payload: Extract<LyricsResponse, { ok: true }> }
  | { kind: "miss" }
  | { kind: "error" };

function getMissCache(): TTLCache<true> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[LYRICS_MISS_CACHE_KEY] as TTLCache<true> | undefined;
  if (existing instanceof TTLCache) return existing;
  const fresh = new TTLCache<true>(LYRICS_MISS_TTL_MS, LYRICS_MISS_MAX_ENTRIES);
  g[LYRICS_MISS_CACHE_KEY] = fresh;
  return fresh;
}

function buildSuccessPayload(
  accepted: AcceptedLyricsMatch
): Extract<LyricsResponse, { ok: true }> {
  const payload: Extract<LyricsResponse, { ok: true }> = {
    ok: true,
    match: accepted.match,
  };
  if (accepted.plain) payload.plain = accepted.plain;
  const parsed = accepted.synced ? parseLRC(accepted.synced) : null;
  if (parsed && parsed.length > 0) {
    payload.synced = parsed;
  }
  return payload;
}

async function resolveFromLrcLib(
  query: ReturnType<typeof buildLyricsQuery>
): Promise<LyricsOutcome> {
  const base = normalizeLrclibBase(process.env.LRCLIB_API_BASE);
  const res = await lookupLrcLibSteps(base, query, {
    timeoutMs: UPSTREAM_TIMEOUT_MS,
    clientHeader: LYRICS_CLIENT_HEADER,
    onMiss4xx: () => bumpCounter("lyricsMiss4xx"),
  });

  if (res.kind === "hit") {
    return { kind: "hit", payload: buildSuccessPayload(res.value) };
  }
  return res.kind === "error" ? { kind: "error" } : { kind: "miss" };
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const titleCheck = parseRequiredTextParam(sp.get("title"), "track title");
  if (!titleCheck.ok) {
    return NextResponse.json(titleCheck.error, { status: 400 });
  }
  const artistCheck = parseRequiredTextParam(sp.get("artist"), "artist");
  if (!artistCheck.ok) {
    return NextResponse.json(artistCheck.error, { status: 400 });
  }
  const rawTitle = titleCheck.value;
  const rawArtist = artistCheck.value;
  const rawAlbum = parseBoundedOptionalText(sp.get("album"));
  const rawDuration = clampNumericParam(sp.get("duration"), 0, 0, 21_600);

  if (rawDuration > LYRICS_MAX_TRACK_SEC) {
    bumpCounter("lyricsSkippedLong");
    const err: ApiError = {
      ok: false,
      code: "NO_LYRICS",
      message: "No lyrics found for this track.",
    };
    return NextResponse.json(err, { status: 404, headers: { "X-Cache": "SKIP" } });
  }

  const query = buildLyricsQuery(rawTitle, rawArtist, rawAlbum, rawDuration);
  if (!query.title) {
    const err: ApiError = {
      ok: false,
      code: "NO_LYRICS",
      message: "No lyrics found for this track.",
    };
    return NextResponse.json(err, { status: 404 });
  }

  const missCache = getMissCache();

  // Check negative miss cache BEFORE entering queryCache (clean 404 misses are cached 30m).
  if (missCache.get(query.cacheKey)) {
    bumpCounter("queryCacheHit");
    bumpCounter("lyricsCacheHit");
    const err: ApiError = {
      ok: false,
      code: "NO_LYRICS",
      message: "No lyrics found for this track.",
    };
    return NextResponse.json(err, { status: 404, headers: { "X-Cache": "HIT" } });
  }

  const { value: outcome, status } = await cachedQuery<LyricsOutcome>({
    namespace: "lyrics-hit",
    key: query.cacheKey,
    ttlMs: LYRICS_HIT_TTL_MS,
    staleMs: LYRICS_HIT_STALE_MS,
    isCacheable: (res) => res.kind === "hit",
    load: async () => {
      // Re-check missCache inside the coalesced loader so concurrent requests share cleanly.
      if (missCache.get(query.cacheKey)) {
        return { kind: "miss" };
      }
      bumpCounter("lyricsCacheMiss");
      const resolved = await resolveFromLrcLib(query);
      if (resolved.kind === "miss") {
        missCache.set(query.cacheKey, true);
      }
      return resolved;
    },
  });

  if (status === "HIT" || status === "STALE") {
    bumpCounter("lyricsCacheHit");
  }

  if (outcome.kind === "hit") {
    return NextResponse.json(outcome.payload, { headers: { "X-Cache": status } });
  }

  if (outcome.kind === "error") {
    const err: ApiError = {
      ok: false,
      code: "LYRICS_UNAVAILABLE",
      message: "Lyrics service is temporarily unavailable.",
    };
    return NextResponse.json(err, { status: 502, headers: { "X-Cache": "MISS" } });
  }

  const err: ApiError = {
    ok: false,
    code: "NO_LYRICS",
    message: "No lyrics found for this track.",
  };
  return NextResponse.json(err, { status: 404, headers: { "X-Cache": status } });
}
