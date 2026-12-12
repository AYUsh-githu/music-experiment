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

/** Non-browser UA so origin servers don't block on anti-bot heuristics. */
const PROXY_UA = "Mozilla/5.0";

/** Default timeout waiting for origin response headers (overridable via
 *  PROXY_HEADER_TIMEOUT_MS for tests). Cleared as soon as headers arrive so
 *  long-running streams are never cut mid-playback. */
const DEFAULT_HEADER_TIMEOUT_MS = 20_000;

/** Max per-request upstream byte range for *.googlevideo.com.
 *  WHY: googlevideo returns HTTP 403 for open-ended (`bytes=0-`), missing-Range,
 *  and full-file ranges on mobile client URLs (IOS / ANDROID_VR), while bounded
 *  ranges <= ~1 MiB return 206 cleanly. */
const GOOG_CHUNK_BYTES = 512 * 1024;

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
 * Hosts the proxy may reach, by hostname suffix/equality. Only HTTPS — except
 * explicit loopback (see below).
 *
 * WHY: SSRF protection. A malicious or confused caller can only spoof hosts that
 * resolve to one of these trusted audio providers — never an internal IP or an
 * arbitrary public host. The allowlist is deny-by-default: anything not listed
 * here is rejected with 400 FORBIDDEN_HOST. Purpose of each allowed host:
 *   - *.googlevideo.com                     — YouTube CDN (audio stream URLs)
 *   - audio-ssl.itunes.apple.com, *.mzstatic.com — iTunes preview audio CDN
 *   - *.saavncdn.com, *.cdn.jio.com, *.jiosaavn.com — Saavn audio CDN hosts
 *   - saavn.dev                             — the saavn.dev API root (if ever
 *                                             proxied for API-backed metadata)
 *   - localhost / 127.0.0.1 (EXACT, not suffix) — the SELF-HOSTED Saavn clone
 *                                             (jiosaavn-api on :3001). WHY: the
 *                                             Saavn source can point at a local
 *                                             dev instance, and the proxy must be
 *                                             able to reach it. These exact
 *                                             loopback names (never a suffix like
 *                                             `.localhost`) keep this tight — an
 *                                             attacker can't slip in an internal
 *                                             LAN host, only the machine's own
 *                                             loopback.
 */
function isHostnameAllowed(hostname: string): boolean {
  return (
    hostname.endsWith(".googlevideo.com") ||
    hostname === "audio-ssl.itunes.apple.com" ||
    hostname.endsWith(".mzstatic.com") ||
    hostname.endsWith(".saavncdn.com") ||
    hostname.endsWith(".cdn.jio.com") ||
    hostname.endsWith(".jiosaavn.com") ||
    hostname === "saavn.dev" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

/** Whether a hostname targets this machine's own loopback interface. WHY: loopback
 *  is the only case where we relax the https+443-only rule (the local clone serves
 *  plain http on :3001), and it is safe to do so — loopback can't reach another
 *  LAN host, only this dev machine. */
function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Defense-in-depth rejects for attacker-controlled URL parts. `path` and
 * `params` are spliced into the origin URL verbatim, so they could smuggle a
 * userinfo (`@host`) or arbitrary port onto an allowlisted hostname. We forbid
 * the characters that enable URL-authority smuggling outright; the final URL is
 * also re-parsed and its true hostname/port re-checked below.
 */
function hasForbiddenUrlChars(s: string): boolean {
  return /[@\s\u0000-\u001f\u007f]/.test(s);
}

/**
 * Validates a reconstructed origin URL for SSRF by re-parsing it and enforcing
 * bounds on the components a hostile caller controls:
 *   - protocol must be https, EXCEPT loopback (localhost/127.0.0.1) which may be
 *     plain http because the self-hosted Saavn clone deviates on it
 *   - no userinfo: `https://host@127.0.0.1:8080/x` would otherwise make the
 *     effective target an internal address while the allowlisted name is merely
 *     a username
 *   - the parsed hostname must satisfy the allowlist
 *   - no custom port (only 443 / empty) so an evil caller can't hit an arbitrary
 *     port on an allowlisted domain — relaxed to permit any port ONLY for the
 *     exact loopback hosts (the local clone binds :3001)
 * Returns the validated URL (what callers should fetch), or null to reject.
 */
function validateOriginUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null; // malformed → reject
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return null;
  if (url.username !== "" || url.password !== "") return null; // no userinfo
  if (!isHostnameAllowed(url.hostname)) return null;
  // https:+remote hosts may only use the default 443; loopback may use any port
  // (the clone serves on :3001). This keeps the remote surface minimal while
  // allowing the local dev API through.
  if (!loopback && url.port !== "" && url.port !== "443") return null;
  return url;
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
  const sp = request.nextUrl.searchParams;
  const host = sp.get("host") ?? "";
  const path = sp.get("path") ?? "";
  const params = sp.get("params") ?? ""; // raw query string, no leading '?'
  const mime = sp.get("mime") ?? "";
  // Opaque stream-cache key echoed back by the resolver (see buildProxyUrl).
  // Purely a cache tag, never trusted for anything but eviction.
  const cacheTag = sp.get("ck") ?? "";

  // No arbitrary full URLs: we only assemble from host/path/params, and `host`
  // itself must still parse to an allowlisted origin on its own. Only the exact
  // loopback hosts (self-hosted Saavn clone) may be plain http; everything else
  // must be https.
  const hostIsLoopback = host.startsWith("http://localhost:") || host.startsWith("http://127.0.0.1:");
  if (!host.startsWith("https://") && !hostIsLoopback) {
    return forbid();
  }
  try {
    if (!isHostnameAllowed(new URL(host).hostname)) return forbid();
  } catch {
    return forbid(); // malformed host → reject
  }
  // path/params are attacker-controlled: strip whitespace/controls selectors so
  // they cannot smuggle URL-authority characters (`@`, whitespace, control).
  if (hasForbiddenUrlChars(path) || hasForbiddenUrlChars(params)) return forbid();

  // Reconstruct the absolute origin URL exactly as the source built it. The '?'
  // separator is added only when there is an actual query string so a bare path
  // (common for googlevideo URLs) doesn't gain a trailing '?'.
  const originUrl = params ? `${host}${path}?${params}` : `${host}${path}`;

  // The true SSRF gate: re-parse the WHOLE URL — not just `host` — and verify
  // hostname + port + no userinfo on what fetch will actually connect to.
  const url = validateOriginUrl(originUrl);
  if (!url) return forbid();

  // Forward the client's range verbatim (null → no range). Some proxies need an
  // explicit bytes-from-0 for the first chunk even when the client omitted a
  // range, but we respect the plan: pass exactly what the client sent.
  const incomingRange = request.headers.get("range");
  const isGoogleVideo = url.hostname.endsWith(".googlevideo.com");
  const parsedRange = parseByteRange(incomingRange);
  const needsChunkedGoogleVideo =
    isGoogleVideo &&
    (incomingRange === null ||
      (parsedRange !== null &&
        (parsedRange.end === undefined || parsedRange.end - parsedRange.start + 1 > GOOG_CHUNK_BYTES)));

  const reqStart = parsedRange ? parsedRange.start : 0;
  const reqEndMax = parsedRange?.end;
  const firstUpstreamRange = needsChunkedGoogleVideo
    ? `bytes=${reqStart}-${
        reqEndMax !== undefined
          ? Math.min(reqEndMax, reqStart + GOOG_CHUNK_BYTES - 1)
          : reqStart + GOOG_CHUNK_BYTES - 1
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
        const plRes = await fetch(url, {
          headers: { "User-Agent": PROXY_UA },
          signal: controller.signal,
        });
        if (plRes.status === 403 || plRes.status === 410 || plRes.status === 404) {
          clearTimeout(headerTimer);
          cleanupListeners();
          const evicted = cacheTag ? invalidateStreamByTag(cacheTag) : false;
          console.warn(
            `[api/proxy] origin ${plRes.status} for ${host}${path} — ` +
              (evicted ? `evicted stale cache entry "${cacheTag}"` : "no cache entry to evict"),
          );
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
          if (!line.startsWith("https://")) continue;
          if (!validateOriginUrl(line)) continue;
          segments.push(line);
        }
        if (segments.length === 0) {
          clearTimeout(headerTimer);
          cleanupListeners();
          const apiErr: ApiError = {
            ok: false,
            code: "PROXY_FAILED",
            message: "Stream proxy failed",
          };
          return NextResponse.json(apiErr, { status: 502 });
        }
        entry = {
          segments,
          approxTotalBytes: estimateTotalFromPlaylistUrl(url, segments.length),
        };
        playlistCache.set(cacheKey, entry);
      }

      // Fetch the initial segment before dis-arming headerTimer so dead/expired
      // manifests fail fast or evict stale stream cache entries.
      const firstSegRes = await fetch(entry.segments[0], {
        headers: { "User-Agent": PROXY_UA },
        signal: controller.signal,
      });
      clearTimeout(headerTimer);

      if (firstSegRes.status === 403 || firstSegRes.status === 410 || firstSegRes.status === 404) {
        cleanupListeners();
        playlistCache.delete(cacheKey);
        const evicted = cacheTag ? invalidateStreamByTag(cacheTag) : false;
        console.warn(
          `[api/proxy] hls segment ${firstSegRes.status} for ${host}${path} — ` +
            (evicted ? `evicted stale cache entry "${cacheTag}"` : "no cache entry to evict"),
        );
        return new Response(null, { status: firstSegRes.status });
      }
      if (!firstSegRes.ok) {
        cleanupListeners();
        const apiErr: ApiError = {
          ok: false,
          code: "PROXY_FAILED",
          message: "Stream proxy failed",
        };
        return NextResponse.json(apiErr, { status: 502 });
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
          const r = await fetch(entry.segments[segIdx++], {
            headers: { "User-Agent": PROXY_UA },
            signal: controller.signal,
          });
          if (!r.ok) break;
          const part = stripId3Prefix(new Uint8Array(await r.arrayBuffer()));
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
      // segments cleanly as continuous ADTS AAC audio (`audio/aac`).
      const segments = entry.segments;
      let nextSeg = 1;
      let sentFirst = false;

      const stream = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          try {
            if (!sentFirst) {
              sentFirst = true;
              if (firstChunk.byteLength > 0) {
                ctrl.enqueue(firstChunk);
                return;
              }
            }
            while (nextSeg < segments.length) {
              const segUrl = segments[nextSeg++];
              const segTimer = setTimeout(() => controller.abort(), headerTimeoutMs);
              let res: Response;
              try {
                res = await fetch(segUrl, {
                  headers: { "User-Agent": PROXY_UA },
                  signal: controller.signal,
                });
              } finally {
                clearTimeout(segTimer);
              }
              if (!res.ok) {
                throw new Error(`HLS segment failed with status ${res.status}`);
              }
              const bytes = stripId3Prefix(new Uint8Array(await res.arrayBuffer()));
              if (bytes.byteLength > 0) {
                ctrl.enqueue(bytes);
                return;
              }
            }
            cleanupListeners();
            ctrl.close();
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
        cancel() {
          clientAborted = true;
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

    const origin = await fetch(url, {
      headers: {
        // Translate open-ended/unbounded googlevideo ranges into bounded slices
        // so browser <audio> requests (`Range: bytes=0-`) do not trigger 403.
        ...(firstUpstreamRange ? { Range: firstUpstreamRange } : {}),
        "User-Agent": PROXY_UA,
      },
      signal: controller.signal,
    });
    // Headers arrived — disarm the header timeout so the body can stream for
    // the full duration of the track without being cut at 20s.
    clearTimeout(headerTimer);

    // A 204/HEAD-style empty body can't stream audio — treat as failure rather
    // than piping an empty stream to a confused player.
    if (!origin.body) {
      cleanupListeners();
      const err: ApiError = {
        ok: false,
        code: "PROXY_FAILED",
        message: "Stream proxy failed",
      };
      return NextResponse.json(err, { status: 502 });
    }

    // Dead-URL eviction (ROOT CAUSE FIX): googlevideo invalidates an extracted
    // URL well before its advertised `expire=`, so a cache entry can still be
    // "fresh" by the clock while the CDN rejects the link outright. 403/410 from
    // the origin means the URL itself is dead — NOT that the proxy failed — so
    // drop the cache entry that produced it. The very next play then re-resolves
    // a live URL instead of being handed the same corpse for the rest of the TTL.
    // Note we still forward the origin's status below; this only ensures the
    // failure cannot repeat.
    if (origin.status === 403 || origin.status === 410 || origin.status === 404) {
      const evicted = cacheTag ? invalidateStreamByTag(cacheTag) : false;
      console.warn(
        `[api/proxy] origin ${origin.status} for ${host}${path} — ` +
          (evicted ? `evicted stale cache entry "${cacheTag}"` : "no cache entry to evict"),
      );
    }

    const firstRangeMeta = parseContentRange(origin.headers.get("content-range"));
    const canChainGoogleChunks =
      needsChunkedGoogleVideo &&
      origin.status === 206 &&
      firstRangeMeta !== null &&
      firstRangeMeta.total > 0;

    if (canChainGoogleChunks && firstRangeMeta) {
      const totalSize = firstRangeMeta.total;
      const finalEnd =
        reqEndMax !== undefined ? Math.min(reqEndMax, totalSize - 1) : totalSize - 1;
      const responseStatus = incomingRange !== null ? 206 : 200;

      const headers = new Headers();
      headers.set("Content-Type", origin.headers.get("content-type") ?? mime);
      headers.set("Accept-Ranges", "bytes");
      if (responseStatus === 206) {
        headers.set("Content-Range", `bytes ${reqStart}-${finalEnd}/${totalSize}`);
        headers.set("Content-Length", String(Math.max(0, finalEnd - reqStart + 1)));
      } else {
        headers.set("Content-Length", String(totalSize));
      }
      headers.set("Cache-Control", "no-store");

      let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = origin.body.getReader();
      let nextOffset = firstRangeMeta.end + 1;

      const stream = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          try {
            while (true) {
              if (currentReader) {
                const { done, value } = await currentReader.read();
                if (!done) {
                  ctrl.enqueue(value);
                  return;
                }
                currentReader = null;
              }

              if (nextOffset > finalEnd) {
                cleanupListeners();
                ctrl.close();
                return;
              }

              const chunkEnd = Math.min(finalEnd, nextOffset + GOOG_CHUNK_BYTES - 1);
              const chunkTimer = setTimeout(() => controller.abort(), headerTimeoutMs);
              let nextRes: Response;
              try {
                nextRes = await fetch(url, {
                  headers: {
                    Range: `bytes=${nextOffset}-${chunkEnd}`,
                    "User-Agent": PROXY_UA,
                  },
                  signal: controller.signal,
                });
              } finally {
                clearTimeout(chunkTimer);
              }

              if (!nextRes.ok || !nextRes.body) {
                throw new Error(`Chunk fetch failed with status ${nextRes.status}`);
              }
              const chunkMeta = parseContentRange(nextRes.headers.get("content-range"));
              nextOffset = chunkMeta ? chunkMeta.end + 1 : chunkEnd + 1;
              currentReader = nextRes.body.getReader();
            }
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
          return currentReader ? currentReader.cancel(reason).catch(() => undefined) : Promise.resolve();
        },
      });

      return new Response(stream, { status: responseStatus, headers });
    }

    // Copy the origin's key headers so the <audio> element can seek. Prefer the
    // origin's Content-Type; fall back to the mime param the source supplied.
    const headers = new Headers();
    headers.set("Content-Type", origin.headers.get("content-type") ?? mime);
    if (origin.headers.has("content-range")) {
      headers.set("Content-Range", origin.headers.get("content-range") as string);
    }
    if (origin.headers.has("accept-ranges")) {
      headers.set("Accept-Ranges", origin.headers.get("accept-ranges") as string);
    }
    if (origin.headers.has("content-length")) {
      headers.set("Content-Length", origin.headers.get("content-length") as string);
    }
    // Tell the browser not to cache proxied audio — stream URLs are short-lived
    // and re-resolved each play, so a stale cached 206 would corrupt playback.
    headers.set("Cache-Control", "no-store");

    // Pipe chunks without buffering and forward client cancellation to the
    // origin fetch controller so disconnects release the upstream socket.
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

    // Pass the origin status through (usually 206 Partial Content) and stream
    // the body directly — never buffer it into memory (plan §3.2).
    return new Response(stream, { status: origin.status, headers });
  } catch (err) {
    cleanupListeners();
    if (clientAborted || request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    if (headerTimedOut) {
      const apiErr: ApiError = {
        ok: false,
        code: "PROXY_TIMEOUT",
        message: "Stream proxy timed out",
      };
      return NextResponse.json(apiErr, { status: 504 });
    }
    console.error(`[api/proxy] failed for ${host}${path}`, err);
    const apiErr: ApiError = {
      ok: false,
      code: "PROXY_FAILED",
      message: "Stream proxy failed",
    };
    return NextResponse.json(apiErr, { status: 502 });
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
