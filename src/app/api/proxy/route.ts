/**
 * GET /api/proxy — Range-aware streaming proxy for public iTunes 30s previews.
 *
 * SECURITY: only allows `audio-ssl.itunes.apple.com` and `*.mzstatic.com`
 * (plus non-production `SONIC_PROXY_TEST_ORIGINS` for QA). Re-validates the
 * reconstructed URL and every redirect hop against `proxyPolicy`.
 */
import { NextRequest, NextResponse } from "next/server";
import type { ApiError } from "@/lib/types";
import { invalidateStreamByTag } from "@/lib/server/sources/resolver";
import { loadProxyPolicy, validateProxyUrl } from "@/lib/server/proxyPolicy";
import {
  configureProxyNetworkDefaults,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  fetchWithValidatedRedirects,
  type ValidatedRedirectResult,
} from "@/lib/server/proxyFetch";

const PROXY_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_HEADER_TIMEOUT_MS = 20_000;
const PROXY_CHUNK_BYTES = Math.floor(1.5 * 1024 * 1024);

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

function parseContentRange(
  header: string | null,
): { start: number; end: number; total: number } | null {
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

function getHeaderTimeoutMs(): number {
  const raw = process.env.PROXY_HEADER_TIMEOUT_MS;
  if (!raw) return DEFAULT_HEADER_TIMEOUT_MS;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 100 ? Math.floor(parsed) : DEFAULT_HEADER_TIMEOUT_MS;
}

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

export async function GET(request: NextRequest): Promise<Response> {
  configureProxyNetworkDefaults();

  const sp = request.nextUrl.searchParams;
  const host = sp.get("host") ?? "";
  const path = sp.get("path") ?? "";
  const params = sp.get("params") ?? "";
  const mime = sp.get("mime") ?? "";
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

  const toFailedResponse = (
    res: Extract<ValidatedRedirectResult, { ok: false }>,
    reason: string,
  ): NextResponse<ApiError> => {
    if (res.kind === "forbidden") return forbid();
    evictCacheTag(reason);
    return proxyFailed();
  };

  const policy = loadProxyPolicy();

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
  if (hasForbiddenUrlChars(path) || hasForbiddenUrlChars(params)) return forbid();

  const originUrl = params ? `${host}${path}?${params}` : `${host}${path}`;
  const url = validateProxyUrl(originUrl, policy);
  if (!url) return forbid();

  const incomingRange = request.headers.get("range");
  const parsedRange = parseByteRange(incomingRange);
  const needsChunkedRange =
    parsedRange !== null &&
    (parsedRange.end === undefined ||
      parsedRange.end - parsedRange.start + 1 > PROXY_CHUNK_BYTES);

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
    const originFetch = await fetchWithValidatedRedirects(
      url,
      {
        headers: {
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
    clearTimeout(headerTimer);
    if (!originFetch.ok) {
      cleanupListeners();
      return toFailedResponse(originFetch, "upstream 502");
    }
    const origin = originFetch.response;

    if (!origin.body) {
      cleanupListeners();
      evictCacheTag("empty origin body");
      return proxyFailed();
    }

    if (
      origin.status === 403 ||
      origin.status === 410 ||
      origin.status === 404 ||
      origin.status >= 500
    ) {
      evictCacheTag(`origin ${origin.status}`);
    }

    const firstRangeMeta = parseContentRange(origin.headers.get("content-range"));
    const returnBounded206 =
      needsChunkedRange &&
      origin.status === 206 &&
      firstRangeMeta !== null &&
      firstRangeMeta.total > 0;

    const headers = new Headers();
    headers.set("Content-Type", origin.headers.get("content-type") ?? mime);
    let responseStatus = origin.status;
    if (returnBounded206 && firstRangeMeta) {
      const clampedStart = firstRangeMeta.start;
      const clampedEnd = Math.min(firstRangeMeta.end, firstRangeMeta.total - 1);
      if (clampedEnd >= clampedStart) {
        responseStatus = 206;
        headers.set(
          "Content-Range",
          `bytes ${clampedStart}-${clampedEnd}/${firstRangeMeta.total}`,
        );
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
    headers.set("Cache-Control", "no-store");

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

function forbid(): NextResponse<ApiError> {
  const err: ApiError = {
    ok: false,
    code: "FORBIDDEN_HOST",
    message: "Host not allowed",
  };
  return NextResponse.json(err, { status: 400 });
}
