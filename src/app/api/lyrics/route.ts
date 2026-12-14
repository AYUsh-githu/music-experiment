/**
 * GET /api/lyrics — Keyless lyrics lookup via LRCLIB with matching, sync
 * tolerance, tri-state error honesty, and bounded globalThis caching.
 *
 * Lookup order:
 *   1. Cleaned /api/get with track_name, artist_name, optional album_name & duration.
 *   2. Cleaned /api/get without duration (if step 1 missed or had duration).
 *   3. Structured /api/search?track_name=...&artist_name=... scored with match.ts.
 *
 * Tri-state upstream semantics:
 *   - Any valid accepted match wins (`ok: true`, synced dropped if > +/-3s delta).
 *   - If nothing matched and ANY step failed (timeout, 5xx, 429 after retry, network):
 *     502 LYRICS_UNAVAILABLE (never cached).
 *   - Only when every attempted step returned a clean miss:
 *     404 NO_LYRICS (cached 30 min in missCache).
 */
import { NextRequest, NextResponse } from "next/server";
import { parseLRC, type LyricLine } from "@/lib/client/lyricsParser";
import {
  clampNumericParam,
  parseBoundedOptionalText,
  parseRequiredTextParam,
} from "@/lib/server/apiGuard";
import { TTLCache } from "@/lib/server/cache";
import { cachedQuery } from "@/lib/server/queryCache";
import { bumpCounter } from "@/lib/server/telemetry";
import {
  aggregateUpstreamResults,
  buildLyricsQuery,
  evaluateLyricsCandidate,
  pickBestLyricsCandidate,
  type AcceptedLyricsMatch,
  type LrcLibCandidate,
  type LyricsMatchDiagnostic,
  type UpstreamResult,
} from "@/lib/server/lyricsMatch";
import type { ApiError } from "@/lib/types";

const LRCLIB_CLIENT_HEADER = "Sonic v1.0 (personal-project)";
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

function getLrcLibBase(): string {
  const custom = process.env.LRCLIB_API_BASE?.trim();
  return custom ? custom.replace(/\/+$/, "") : "https://lrclib.net/api";
}

function getMissCache(): TTLCache<true> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[LYRICS_MISS_CACHE_KEY] as TTLCache<true> | undefined;
  if (existing instanceof TTLCache) return existing;
  const fresh = new TTLCache<true>(LYRICS_MISS_TTL_MS, LYRICS_MISS_MAX_ENTRIES);
  g[LYRICS_MISS_CACHE_KEY] = fresh;
  return fresh;
}

function buildGetUrl(
  base: string,
  title: string,
  artist: string,
  album: string,
  duration?: number
): string {
  const url = new URL(`${base}/get`);
  url.searchParams.set("track_name", title);
  url.searchParams.set("artist_name", artist);
  if (album) url.searchParams.set("album_name", album);
  if (duration !== undefined) url.searchParams.set("duration", String(duration));
  return url.toString();
}

function buildSearchUrl(base: string, title: string, artist: string): string {
  const url = new URL(`${base}/search`);
  url.searchParams.set("track_name", title);
  if (artist) url.searchParams.set("artist_name", artist);
  return url.toString();
}

async function fetchLrcLibJson<T>(url: string): Promise<UpstreamResult<T>> {
  const headers = {
    "Lrclib-Client": LRCLIB_CLIENT_HEADER,
    "X-User-Agent": LRCLIB_CLIENT_HEADER,
    Accept: "application/json",
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "network error";
      console.warn(`[api/lyrics] LRCLIB request error: ${msg.slice(0, 120)}`);
      return { kind: "error", detail: "network" };
    }

    if (res.status === 404) {
      return { kind: "miss" };
    }

    if (res.status === 429) {
      if (attempt === 0) {
        const ra = Number(res.headers.get("retry-after"));
        const waitSec = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3) : 1;
        console.warn(`[api/lyrics] 429 from LRCLIB, retrying after ${waitSec}s`);
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        continue;
      }
      console.warn("[api/lyrics] LRCLIB still 429 after retry");
      return { kind: "error", detail: "rate_limited" };
    }

    if (!res.ok) {
      console.warn(`[api/lyrics] LRCLIB returned HTTP ${res.status}`);
      return { kind: "error", detail: `http_${res.status}` };
    }

    try {
      const body = (await res.json()) as T;
      return { kind: "hit", value: body };
    } catch {
      console.warn("[api/lyrics] LRCLIB returned invalid JSON");
      return { kind: "error", detail: "invalid_json" };
    }
  }

  return { kind: "error", detail: "exhausted" };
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
  const base = getLrcLibBase();
  const outcomes: UpstreamResult<AcceptedLyricsMatch>[] = [];

  // 1. Exact /api/get with cleaned params + duration (when known > 0).
  if (query.duration !== undefined) {
    const r1 = await fetchLrcLibJson<LrcLibCandidate>(
      buildGetUrl(base, query.title, query.artist, query.album, query.duration)
    );
    if (r1.kind === "hit") {
      const evaluated = evaluateLyricsCandidate(query, r1.value);
      if (evaluated) {
        return { kind: "hit", payload: buildSuccessPayload(evaluated) };
      }
      outcomes.push({ kind: "miss" });
    } else {
      outcomes.push(r1);
    }
  }

  // 2. Exact /api/get without duration (catches studio masters differing slightly).
  const r2 = await fetchLrcLibJson<LrcLibCandidate>(
    buildGetUrl(base, query.title, query.artist, query.album)
  );
  if (r2.kind === "hit") {
    const evaluated = evaluateLyricsCandidate(query, r2.value);
    if (evaluated) {
      return { kind: "hit", payload: buildSuccessPayload(evaluated) };
    }
    outcomes.push({ kind: "miss" });
  } else {
    outcomes.push(r2);
  }

  // 3. Structured /api/search?track_name=&artist_name= scored with match.ts.
  const r3 = await fetchLrcLibJson<LrcLibCandidate[]>(
    buildSearchUrl(base, query.title, query.artist)
  );
  if (r3.kind === "hit") {
    const list = Array.isArray(r3.value) ? r3.value : [];
    const picked = pickBestLyricsCandidate(query, list);
    if (picked) {
      return { kind: "hit", payload: buildSuccessPayload(picked) };
    }
    outcomes.push({ kind: "miss" });
  } else {
    outcomes.push(r3);
  }

  const final = aggregateUpstreamResults(outcomes);
  if (final.kind === "error") {
    return { kind: "error" };
  }
  return { kind: "miss" };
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
