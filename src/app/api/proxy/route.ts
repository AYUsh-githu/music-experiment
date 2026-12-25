/**
 * GET /api/proxy — Range-aware streaming proxy (plan §3.2, Phase 1 MVP core).
 *
 * WHY this route is mandatory: browsers cannot fetch googlevideo.com or
 * audio-ssl.itunes.apple.com directly (no CORS headers, Range restrictions), so
 * ALL audio bytes must flow through this same-origin proxy. A client's <audio>
 * element requests /api/proxy?host=...&path=...&params=... with a `Range`
 * header; we forward that range to the origin and pipe the origin's body back
 * as a streaming (non-buffered) 206 — enabling seeking without restarting.
 *
 * SECURITY: we never accept an arbitrary full URL. The route only receives the
 * (already URL-encoded) host/path/params parts and validates `host` against a
 * strict allowlist to prevent SSRF. Only known audio providers are reachable.
 */
import { NextRequest, NextResponse } from "next/server";
import type { ApiError } from "@/lib/types";
import { TTLCache } from "@/lib/server/cache";
import { invalidateStreamByTag } from "@/lib/server/sources/resolver";
import {
  loadProxyPolicy,
  validateProxyUrl,
} from "@/lib/server/proxyPolicy";
import {
  configureProxyNetworkDefaults,
  createHlsSegmentPrefetcher,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  fetchWithValidatedRedirects,
  type ValidatedRedirectResult,
} from "@/lib/server/proxyFetch";

/** Clean browser UA so upstream CDNs treat requests as standard audio playback. */
const PROXY_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Default timeout waiting for origin response headers (overridable via
 *  PROXY_HEADER_TIMEOUT_MS for tests). Cleared as soon as headers arrive so
 *  long-running streams are never cut mid-playback. */
const DEFAULT_HEADER_TIMEOUT_MS = 20_000;

/** Max per-request byte range for chunked audio streaming (1.5 MiB).
 *  WHY: googlevideo returns HTTP 403 or throttles open-ended (`bytes=0-`),
 *  missing-Range, and long-lived full-file requests. Returning bounded 1.5 MiB
 *  `206 Partial Content` slices eliminates 1-2s stuttering and lets HTML5
 *  <audio> seek and pipeline requests natively. */
const PROXY_CHUNK_BYTES = Math.floor(1.5 * 1024 * 1024);
const HLS_SEGMENT_BODY_TIMEOUT_MS = 20_000;

interface ParsedByteRange {
  start: number;
  end?: number;
}

function parseByteRange(header: string | null): ParsedByteRange | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (m[2] === "") return { start };
  const end = Number(m[2]);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

function parseContentRange(header: string | null): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
    return null;
  }
  return { start, end, total };
}

interface HlsPlaylistEntry {
  segments: string[];
  approxTotalBytes: number;
}

const HLS_CACHE_KEY = "__sonic_hls_playlist_cache_v1__";
const HLS_CACHE_TTL_MS = 20 * 60 * 1000;

function getHlsPlaylistCache(): TTLCache<HlsPlaylistEntry> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[HLS_CACHE_KEY] as TTLCache<HlsPlaylistEntry> | undefined;
  if (existing instanceof TTLCache) return existing;
  const fresh = new TTLCache<HlsPlaylistEntry>(HLS_CACHE_TTL_MS, 64);
  g[HLS_CACHE_KEY] = fresh;
  return fresh;
}

/** Strips a leading ID3v2 header (e.g. HLS packed-ADTS timestamp tag) so segments
 *  concatenate into one clean ADTS AAC byte stream. */
function stripId3Prefix(buf: Uint8Array): Uint8Array {
  if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const tagSize =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    const total = 10 + tagSize;
    if (total <= buf.length) return buf.subarray(total);
  }
  return buf;
}

function estimateTotalFromPlaylistUrl(playlistUrl: URL, segCount: number): number {
  const clenMatch = /clen(?:=|%3D)(\d+)/i.exec(playlistUrl.pathname + playlistUrl.search);
  if (clenMatch) {
    const clen = Number(clenMatch[1]);
    if (Number.isSafeInteger(clen) && clen > 0) return clen;
  }
  return Math.max(1, segCount) * 90_000;
}

function getHeaderTimeoutMs(): number {
  const raw = process.env.PROXY_HEADER_TIMEOUT_MS;
  if (!raw) return DEFAULT_HEADER_TIMEOUT_MS;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 100 ? Math.floor(parsed) : DEFAULT_HEADER_TIMEOUT_MS;
}

/**
 * Defense-in-depth rejects for attacker-controlled URL parts. `path` and
 * `params` are spliced into the origin URL verbatim, so they could smuggle a
 * userinfo (`@host`) or arbitrary port onto an allowlisted hostname. We forbid
 * the characters that enable URL-authority smuggling outright; the final URL is
 * also re-parsed and checked through `validateProxyUrl`.
 */
function hasForbiddenUrlChars(s: string): boolean {
  return /[@\s\u0000-\u001f\u007f]/.test(s);
}

function proxyFailed(): NextResponse<ApiError> {
  return NextResponse.json(
    {
      ok: false,
      code: "PROXY_FAILED",
      message: "Stream proxy failed",
    } satisfies ApiError,
    { status: 502 },
  );
}

/**
 * Handles `GET /api/proxy?host=&path=&params=&mime=`.
 *
 * Steps: validate host → rebuild origin URL → RE-VALIDATE the full URL (true
 * hostname + port + no userinfo, closing the path/params authority-smuggling
 * hole) → forward `Range` verbatim → fetch origin (streaming) → copy status +
 * key headers → pipe body back. Any fetch failure → 502 PROXY_FAILED.
 */
export async function GET(request: NextRequest): Promise<Response> {
  configureProxyNetworkDefaults();

  const sp = request.nextUrl.searchParams;
  const host = sp.get("host") ?? "";
  const path = sp.get("path") ?? "";
  const params = sp.get("params") ?? ""; // raw query string, no leading '?'
  const mime = sp.get("mime") ?? "";
  // Opaque stream-cache key echoed back by the resolver (see buildProxyUrl).
  // Purely a cache tag, never trusted for anything but eviction.
  const cacheTag = sp.get("ck") ?? "";

  const evictCacheTag = (reason: string): boolean => {
    if (!cacheTag) return false;
    const evicted = invalidateStreamByTag(cacheTag);
    console.warn(
      `[api/proxy] ${reason} for ${host}${path} — ` +
        (evicted ? `evicted stale cache entry "${cacheTag}"` : "no cache entry to evict"),
    );
    return evicted;
  };

  const toFailedResponse = (res: Extract<ValidatedRedirectResult, { ok: false }>, reason: string): NextResponse<ApiError> => {
    if (res.kind === "forbidden") return forbid();
    evictCacheTag(reason);
    return proxyFailed();
  };

  const policy = loadProxyPolicy();

  // No arbitrary full URLs: assemble only from host/path/params, and verify
  // `host` itself passes `isProxyTargetAllowed` (bare origin, no path/query).
  if (!host || hasForbiddenUrlChars(host)) return forbid();
  const validatedHost = validateProxyUrl(host, policy);
  if (
    !validatedHost ||
    validatedHost.pathname !== "/" ||
    validatedHost.search !== "" ||
    validatedHost.hash !== ""
  ) {
    return forbid();
  }
  // path/params are attacker-controlled: strip whitespace/controls/userinfo so
  // they cannot smuggle URL-authority characters.
  if (hasForbiddenUrlChars(path) || hasForbiddenUrlChars(params)) return forbid();

  // Reconstruct the absolute origin URL exactly as the source built it. The '?'
  // separator is added only when there is an actual query string so a bare path
  // (common for googlevideo URLs) doesn't gain a trailing '?'.
  const originUrl = params ? `${host}${path}?${params}` : `${host}${path}`;

  // The true SSRF gate: re-parse the WHOLE URL — not just `host` — through
  // the same `isProxyTargetAllowed` decision function.
  const url = validateProxyUrl(originUrl, policy);
  if (!url) return forbid();

  const incomingRange = request.headers.get("range");
  const isGoogleVideo = url.hostname.endsWith(".googlevideo.com");
  const parsedRange = parseByteRange(incomingRange);
  const needsChunkedRange =
    (isGoogleVideo && incomingRange === null) ||
    (parsedRange !== null &&
      (parsedRange.end === undefined ||
        parsedRange.end - parsedRange.start + 1 > PROXY_CHUNK_BYTES));

  const reqStart = parsedRange ? parsedRange.start : 0;
  const reqEndMax = parsedRange?.end;
  const firstUpstreamRange = needsChunkedRange
    ? `bytes=${reqStart}-${
        reqEndMax !== undefined
          ? Math.min(reqEndMax, reqStart + PROXY_CHUNK_BYTES - 1)
          : reqStart + PROXY_CHUNK_BYTES - 1
      }`
    : incomingRange;

  if (request.signal.aborted) {
    return new Response(null, { status: 499 });
  }

  const controller = new AbortController();
  let headerTimedOut = false;
  let clientAborted = false;

  const onClientAbort = () => {
    clientAborted = true;
    controller.abort();
  };
  request.signal.addEventListener("abort", onClientAbort, { once: true });

  const headerTimeoutMs = getHeaderTimeoutMs();
  // Cap connect/header wait per attempt at 5s when overall header timeout allows
  // so stalled handshakes fail fast & retry; when QA sets headerTimeoutMs <= 5s,
  // let headerTimer own the deadline directly to preserve 504 PROXY_TIMEOUT.
  const initialAttemptTimeoutMs =
    headerTimeoutMs > DEFAULT_ATTEMPT_TIMEOUT_MS
      ? DEFAULT_ATTEMPT_TIMEOUT_MS
      : undefined;
  const headerTimer = setTimeout(() => {
    headerTimedOut = true;
    controller.abort();
  }, headerTimeoutMs);

  const cleanupListeners = () => {
    clearTimeout(headerTimer);
    request.signal.removeEventListener("abort", onClientAbort);
  };

  try {
    if (
      url.hostname === "manifest.googlevideo.com" &&
      url.pathname.includes("/api/manifest/hls_playlist/")
    ) {
      const playlistCache = getHlsPlaylistCache();
      const cacheKey = url.toString();
      let entry = playlistCache.get(cacheKey);
      if (!entry) {
        const plFetch = await fetchWithValidatedRedirects(
          url,
          { headers: { "User-Agent": PROXY_UA } },
          policy,
          {
            outerSignal: controller.signal,
            attemptTimeoutMs: initialAttemptTimeoutMs,
          },
        );
        if (!plFetch.ok) {
          clearTimeout(headerTimer);
          cleanupListeners();
          return toFailedResponse(plFetch, "hls playlist 502");
        }
        const plRes = plFetch.response;
        if (plRes.status === 403 || plRes.status === 410 || plRes.status === 404 || plRes.status >= 500) {
          clearTimeout(headerTimer);
          cleanupListeners();
          evictCacheTag(`origin ${plRes.status}`);
          return new Response(null, { status: plRes.status });
        }
        if (!plRes.ok) {
          clearTimeout(headerTimer);
          cleanupListeners();
          return new Response(null, { status: plRes.status });
        }
        const text = await plRes.text();
        const segments: string[] = [];
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          const segUrl = validateProxyUrl(line, policy);
          if (!segUrl) continue;
          segments.push(segUrl.toString());
        }
        if (segments.length === 0) {
          clearTimeout(headerTimer);
          cleanupListeners();
          evictCacheTag("empty hls playlist");
          return proxyFailed();
        }
        entry = {
          segments,
          approxTotalBytes: estimateTotalFromPlaylistUrl(url, segments.length),
        };
        playlistCache.set(cacheKey, entry);
      }

      // Fetch the initial segment before dis-arming headerTimer so dead/expired
      // manifests fail fast or evict stale stream cache entries.
      const firstSegUrl = validateProxyUrl(entry.segments[0], policy);
      if (!firstSegUrl) {
        clearTimeout(headerTimer);
        cleanupListeners();
        return forbid();
      }
      const firstSegFetch = await fetchWithValidatedRedirects(
        firstSegUrl,
        { headers: { "User-Agent": PROXY_UA } },
        policy,
        {
          outerSignal: controller.signal,
          attemptTimeoutMs: initialAttemptTimeoutMs,
        },
      );
      clearTimeout(headerTimer);
      if (!firstSegFetch.ok) {
        cleanupListeners();
        playlistCache.delete(cacheKey);
        return toFailedResponse(firstSegFetch, "first hls segment 502");
      }
      const firstSegRes = firstSegFetch.response;

      if (firstSegRes.status === 403 || firstSegRes.status === 410 || firstSegRes.status === 404) {
        cleanupListeners();
        playlistCache.delete(cacheKey);
        evictCacheTag(`hls segment ${firstSegRes.status}`);
        return new Response(null, { status: firstSegRes.status });
      }
      if (!firstSegRes.ok) {
        cleanupListeners();
        playlistCache.delete(cacheKey);
        evictCacheTag(`hls segment ${firstSegRes.status}`);
        return proxyFailed();
      }

      const firstChunk = stripId3Prefix(new Uint8Array(await firstSegRes.arrayBuffer()));

      // Bounded range probe (e.g. Range: bytes=0-1023 in verify-rebuild.mjs or
      // bytes=0-65535 in bench-sources.ts): return a crisp 206 Partial Content.
      if (parsedRange !== null && parsedRange.end !== undefined) {
        const wantEnd = parsedRange.end;
        const chunks: Uint8Array[] = [firstChunk];
        let collected = firstChunk.byteLength;
        let segIdx = 1;
        while (collected <= wantEnd && segIdx < entry.segments.length) {
          const nextSegUrl = validateProxyUrl(entry.segments[segIdx++], policy);
          if (!nextSegUrl) break;
          const rFetch = await fetchWithValidatedRedirects(
            nextSegUrl,
            { headers: { "User-Agent": PROXY_UA } },
            policy,
            {
              outerSignal: controller.signal,
              attemptTimeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
            },
          );
          if (!rFetch.ok || !rFetch.response.ok) break;
          const part = stripId3Prefix(new Uint8Array(await rFetch.response.arrayBuffer()));
          chunks.push(part);
          collected += part.byteLength;
        }
        cleanupListeners();
        const combined = new Uint8Array(collected);
        let offset = 0;
        for (const c of chunks) {
          combined.set(c, offset);
          offset += c.byteLength;
        }
        const safeStart = Math.min(parsedRange.start, Math.max(0, combined.byteLength - 1));
        const safeEnd = Math.min(wantEnd, combined.byteLength - 1);
        const slice = safeStart <= safeEnd ? combined.subarray(safeStart, safeEnd + 1) : new Uint8Array(0);
        const totalEst = Math.max(entry.approxTotalBytes, safeEnd + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Type": "audio/aac",
            "Content-Range": `bytes ${safeStart}-${safeStart + Math.max(0, slice.byteLength - 1)}/${totalEst}`,
            "Content-Length": String(slice.byteLength),
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
          },
        });
      }

      // Open-ended / no-Range request (Chrome <audio> playback): stream all
      // segments cleanly as continuous ADTS AAC audio (`audio/aac`) with a
      // 1-segment lookahead prefetch and per-attempt connect timeout + retries.
      const segments = entry.segments;
      let nextSeg = 1;
      let sentFirst = false;

      const loadHlsSegment = async (
        idx: number,
        segSignal: AbortSignal,
      ): Promise<Uint8Array> => {
        const segUrl = validateProxyUrl(segments[idx], policy);
        if (!segUrl) {
          throw new Error("HLS segment disallowed by proxy policy");
        }
        const bodyAbort = new AbortController();
        const bodyTimeoutMs = Math.max(headerTimeoutMs, HLS_SEGMENT_BODY_TIMEOUT_MS);
        const combinedSignal = AbortSignal.any([segSignal, bodyAbort.signal]);
        const bodyTimer = setTimeout(() => {
          bodyAbort.abort(new DOMException("HLS segment body timeout", "TimeoutError"));
        }, bodyTimeoutMs);

        try {
          const segFetch = await fetchWithValidatedRedirects(
            segUrl,
            { headers: { "User-Agent": PROXY_UA } },
            policy,
            {
              outerSignal: combinedSignal,
              attemptTimeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
            },
          );
          if (!segFetch.ok) {
            throw new Error(`HLS segment failed (${segFetch.status})`);
          }
          if (!segFetch.response.ok) {
            throw new Error(`HLS segment failed with status ${segFetch.response.status}`);
          }
          return stripId3Prefix(new Uint8Array(await segFetch.response.arrayBuffer()));
        } finally {
          clearTimeout(bodyTimer);
        }
      };

      const prefetcher = createHlsSegmentPrefetcher(
        segments.length,
        loadHlsSegment,
        controller.signal,
      );

      const stream = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          try {
            if (!sentFirst) {
              sentFirst = true;
              if (nextSeg < segments.length) {
                prefetcher.prefetch(nextSeg);
              }
              if (firstChunk.byteLength > 0) {
                ctrl.enqueue(firstChunk);
                return;
              }
            }
            while (nextSeg < segments.length) {
              const bytes = await prefetcher.pullSegment(nextSeg++);
              if (bytes.byteLength > 0) {
                ctrl.enqueue(bytes);
                return;
              }
            }
            prefetcher.cancel();
            cleanupListeners();
            ctrl.close();
          } catch (err) {
            prefetcher.cancel();
            cleanupListeners();
            if (clientAborted) {
              try {
                ctrl.close();
              } catch {
                // stream already closed
              }
            } else {
              playlistCache.delete(cacheKey);
              evictCacheTag("hls mid-stream error");
              ctrl.error(err);
            }
          }
        },
        cancel() {
          clientAborted = true;
          prefetcher.cancel();
          cleanupListeners();
          controller.abort();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "audio/aac",
          "Accept-Ranges": "none",
          "Cache-Control": "no-store",
        },
      });
    }

    const originFetch = await fetchWithValidatedRedirects(
      url,
      {
        headers: {
          // Translate open-ended/unbounded googlevideo ranges into bounded slices
          // so browser <audio> requests (`Range: bytes=0-`) do not trigger 403.
          ...(firstUpstreamRange ? { Range: firstUpstreamRange } : {}),
          "User-Agent": PROXY_UA,
        },
      },
      policy,
      {
        outerSignal: controller.signal,
        attemptTimeoutMs: initialAttemptTimeoutMs,
      },
    );
    // Headers arrived — disarm the header timeout so the body can stream for
    // the full duration of the track without being cut at 20s.
    clearTimeout(headerTimer);
    if (!originFetch.ok) {
      cleanupListeners();
      return toFailedResponse(originFetch, "upstream 502");
    }
    const origin = originFetch.response;

    // A 204/HEAD-style empty body can't stream audio — treat as failure rather
    // than piping an empty stream to a confused player.
    if (!origin.body) {
      cleanupListeners();
      evictCacheTag("empty origin body");
      return proxyFailed();
    }

    // Dead-URL eviction (ROOT CAUSE FIX): googlevideo invalidates an extracted
    // URL well before its advertised `expire=`, so a cache entry can still be
    // "fresh" by the clock while the CDN rejects the link outright. 403/410 from
    // the origin means the URL itself is dead — NOT that the proxy failed — so
    // drop the cache entry that produced it. The very next play then re-resolves
    // a live URL instead of being handed the same corpse for the rest of the TTL.
    // Note we still forward the origin's status below; this only ensures the
    // failure cannot repeat.
    if (origin.status === 403 || origin.status === 410 || origin.status === 404 || origin.status >= 500) {
      evictCacheTag(`origin ${origin.status}`);
    }

    const firstRangeMeta = parseContentRange(origin.headers.get("content-range"));
    const returnBounded206 =
      needsChunkedRange &&
      origin.status === 206 &&
      firstRangeMeta !== null &&
      firstRangeMeta.total > 0;

    // Copy the origin's key headers so the <audio> element can seek. For
    // clamped open-ended / missing-Range requests that got a 206 back, emit a
    // single bounded 206 chunk capped at totalSize - 1 so YouTube's CDN never
    // throttles a long-lived single request and seeking cancels cleanly.
    const headers = new Headers();
    headers.set("Content-Type", origin.headers.get("content-type") ?? mime);
    let responseStatus = origin.status;
    if (returnBounded206 && firstRangeMeta) {
      const clampedStart = firstRangeMeta.start;
      const clampedEnd = Math.min(firstRangeMeta.end, firstRangeMeta.total - 1);
      if (clampedEnd >= clampedStart) {
        responseStatus = 206;
        headers.set("Content-Range", `bytes ${clampedStart}-${clampedEnd}/${firstRangeMeta.total}`);
        headers.set("Accept-Ranges", "bytes");
        headers.set("Content-Length", String(clampedEnd - clampedStart + 1));
      } else {
        headers.set("Accept-Ranges", "bytes");
      }
    } else {
      if (origin.headers.has("content-range")) {
        headers.set("Content-Range", origin.headers.get("content-range") as string);
      }
      if (origin.headers.has("accept-ranges")) {
        headers.set("Accept-Ranges", origin.headers.get("accept-ranges") as string);
      }
      const clHeader = origin.headers.get("content-length");
      if (clHeader && /^\d+$/.test(clHeader.trim())) {
        headers.set("Content-Length", clHeader.trim());
      }
    }
    // Tell the browser not to cache proxied audio — stream URLs are short-lived
    // and re-resolved each play, so a stale cached 206 would corrupt playback.
    headers.set("Cache-Control", "no-store");

    // Pipe chunks without buffering and forward client cancellation to the
    // origin fetch controller so disconnects/seeks release the upstream socket.
    const reader = origin.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanupListeners();
            ctrl.close();
            return;
          }
          ctrl.enqueue(value);
        } catch (err) {
          cleanupListeners();
          if (clientAborted) {
            try {
              ctrl.close();
            } catch {
              // stream already closed
            }
          } else {
            ctrl.error(err);
          }
        }
      },
      cancel(reason) {
        clientAborted = true;
        cleanupListeners();
        controller.abort();
        return reader.cancel(reason).catch(() => undefined);
      },
    });

    // Pass the status through (bounded 206 Partial Content for chunked audio)
    // and stream the body directly — never buffer it into memory (plan §3.2).
    return new Response(stream, { status: responseStatus, headers });
  } catch (err) {
    cleanupListeners();
    if (clientAborted || request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    if (headerTimedOut) {
      evictCacheTag("timeout 504");
      const apiErr: ApiError = {
        ok: false,
        code: "PROXY_TIMEOUT",
        message: "Stream proxy timed out",
      };
      return NextResponse.json(apiErr, { status: 504 });
    }
    evictCacheTag("proxy failed 502");
    console.error(`[api/proxy] failed for ${host}${path}`, err);
    return proxyFailed();
  }
}

/** Shared 400 reject envelope for every SSRF/bad-input path above. */
function forbid(): NextResponse<ApiError> {
  const err: ApiError = {
    ok: false,
    code: "FORBIDDEN_HOST",
    message: "Host not allowed",
  };
  return NextResponse.json(err, { status: 400 });
}
