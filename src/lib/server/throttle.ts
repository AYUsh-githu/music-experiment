/**
 * Shared throttle + cache for the iTunes Search API.
 *
 * WHY this exists: `searchTracks` fans out up to ~15 iTunes enrichment calls in
 * parallel, and `/api/trending` invokes it 4x — so a single request can fire
 * dozens of near-simultaneous `itunes.apple.com/search` requests. Akamai (iTunes'
 * edge) rate-limits that as abusive, returning HTTP 429 then hardening to 403
 * and IP-banning. This module funnels every iTunes lookup through three guards:
 *
 *   1) A promise-semaphore that caps concurrent in-flight requests (avoid the
 *      parallel blast Akamai flags).
 *   2) A 1-hour TTL cache keyed by the request URL, so re-resolving the same
 *      song within the hour makes zero outgoing requests.
 *   3) A 429-aware retry that honors `Retry-After`, bounded so a rejected call
 *      can never stall the queue, retrying at most once before failing soft.
 *
 * Calls here are best-effort in the SAME way iTunesSource treats them: on any
 * failure we throw a normal ServiceError and the source's existing try/catch
 * preserves the already-valid track. Never a hard throw that breaks failover.
 */
import { TTLCache } from "@/lib/server/cache";
import { shareInflight } from "@/lib/server/inflight";
import type { ServiceError } from "@/lib/server/sources/types";

/** Max concurrent in-flight iTunes requests — keeps us under Akamai's blast radius. */
const CONCURRENCY = 2;
/**
 * Cache identical iTunes search responses for 1 hour. iTunes metadata is
 * immutable-ish in practice, and the search term encodes the same song+artist,
 * so an identical URL within an hour is a safe cache hit.
 */
const TTL_MS = 60 * 60 * 1000;
/** Upper bound on how long we'll wait out a Retry-After — never stall a slow path. */
const MAX_RETRY_WAIT_MS = 2_000;
/** Timeout tuned to 9s so cloud/Akamai latency doesn't trip premature network errors. */
const TIMEOUT_MS = 9_000;
const ITUNES_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json",
};

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A tiny promise-semaphore: grants a single slot to at most `CONCURRENCY`
 * callers at once; everyone else queues and runs as a slot frees. This is what
 * turns the "alright, fire all 15 at once" fan-out into a gentle 2-at-a-time
 * stream Akamai won't flag.
 */
class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  /** Claims a slot, waiting in the FIFO queue when all slots are busy. */
  async acquire(): Promise<void> {
    if (this.active < CONCURRENCY) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  /** Releases a slot or hands it directly to the longest-waiting caller. */
  release(): void {
    const next = this.queue.shift();
    if (next) {
      // Hand the counted slot straight to the waiter without decrementing
      // `active`, preventing a new arrival from sneaking past the cap.
      next();
      return;
    }
    this.active--;
  }
}

const THROTTLE_STATE_KEY = "__sonic_itunes_throttle_v1__";

interface ThrottleState {
  slot: Semaphore;
  cache: TTLCache<unknown>;
}

function getThrottleState(): ThrottleState {
  const g = globalThis as Record<string, unknown>;
  const existing = g[THROTTLE_STATE_KEY] as ThrottleState | undefined;
  if (existing?.slot && existing?.cache) return existing;
  const fresh: ThrottleState = {
    slot: new Semaphore(),
    cache: new TTLCache<unknown>(TTL_MS, 256),
  };
  g[THROTTLE_STATE_KEY] = fresh;
  return fresh;
}

/**
 * The one entry point every iTunes Search lookup should use. It serializes
 * identical in-flight lookups (semaphore + post-acquire cache re-check), memoizes
 * the decoded JSON for an hour, and retries a single 429 before failing soft.
 *
 * Returns the decoded JSON body. On any failure it throws a normal ServiceError
 * (NETWORK_FAILURE) so the caller's existing error handling owns the fallout —
 * enrichment swallows it, resolvePreviewFor surfaces it as before.
 */
function formatItunesDiagnostic(details: {
  status?: number;
  code?: string;
  name?: string;
  message: string;
  ms: number;
}): string {
  const parts: string[] = [];
  if (details.status !== undefined) parts.push(`status=${details.status}`);
  if (details.code) parts.push(`code=${details.code}`);
  if (details.name) parts.push(`name=${details.name}`);
  const msg = details.message.replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  if (msg) parts.push(`msg="${msg}"`);
  parts.push(`ms=${details.ms}`);
  return parts.join(" ");
}

export async function itunesFetchJson<T = unknown>(url: string): Promise<T> {
  const { slot, cache } = getThrottleState();
  // Cache hit → no semaphore wait, no outgoing request at all.
  const cached = cache.get(url);
  if (cached !== undefined) return cached as T;

  return shareInflight("itunes", url, async () => {
    await slot.acquire();
    try {
      // Now that we hold a slot, re-check the cache: a queued duplicate request may
      // have completed and populated it while we waited — avoid a duplicate fetch.
      const recheck = cache.get(url);
      if (recheck !== undefined) return recheck as T;

      const data = await fetchWithRetry(url);
      cache.set(url, data);
      return data as T;
    } finally {
      slot.release();
    }
  });
}

/**
 * Fetches + JSON-decodes one iTunes URL with a 429-aware single retry.
 *
 * Attempt 0: on HTTP 429, honor Retry-After (bounded) then retry once.
 * Attempt 1 (or any non-429 non-ok status): fail soft via a normal ServiceError,
 * logging structured diagnostics (`status`, `code`, `name`, `msg`, `ms`).
 */
async function fetchWithRetry(url: string): Promise<unknown> {
  for (let attempt = 0; attempt <= 1; attempt++) {
    const t0 = Date.now();
    const res = await rawFetch(url, t0);

    // Only the FIRST attempt gets a 429 retry; a second 429 falls through to the
    // generic non-ok path below and fails soft (bounded by the max-1 retry rule).
    if (res.status === 429 && attempt === 0) {
      await delay(retryAfterMs(res.headers.get("retry-after")));
      continue;
    }

    if (!res.ok) {
      const diag = formatItunesDiagnostic({
        status: res.status,
        code: res.status === 429 ? "RATE_LIMITED" : `HTTP_${res.status}`,
        message: res.statusText || "upstream non-ok response",
        ms: Date.now() - t0,
      });
      console.warn(`[itunes] fetch failed ${diag}`);
      throw makeServiceError(`iTunes HTTP ${res.status} (${diag})`);
    }

    // JSON.parse can throw on a non-JSON body; surface that as a typed error too.
    try {
      return await res.json();
    } catch (err) {
      const e = err instanceof Error ? err : new Error("Invalid JSON from iTunes");
      const diag = formatItunesDiagnostic({
        status: res.status,
        code: "INVALID_JSON",
        name: e.name,
        message: e.message,
        ms: Date.now() - t0,
      });
      console.warn(`[itunes] parse failed ${diag}`);
      throw makeServiceError(`iTunes JSON parse error (${diag})`);
    }
  }
  throw makeServiceError("iTunes HTTP 429 rate limited");
}

/**
 * Performs the raw fetch with timeout semantics: abort after TIMEOUT_MS and
 * translate network/timeout/abort failures into a typed ServiceError with
 * structured diagnostic logging.
 */
async function rawFetch(url: string, startMs: number): Promise<Response> {
  try {
    return await fetch(url, {
      headers: ITUNES_HEADERS,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const e = err as { name?: unknown; code?: unknown; message?: unknown; cause?: { code?: unknown } };
    const name = typeof e?.name === "string" ? e.name : "Error";
    const code =
      typeof e?.code === "string"
        ? e.code
        : typeof e?.cause?.code === "string"
          ? e.cause.code
          : name === "TimeoutError"
            ? "TIMEOUT"
            : name === "AbortError"
              ? "ABORTED"
              : "FETCH_ERROR";
    const message = typeof e?.message === "string" ? e.message : "iTunes unreachable";
    const diag = formatItunesDiagnostic({
      code,
      name,
      message,
      ms: Date.now() - startMs,
    });
    console.warn(`[itunes] network failed ${diag}`);
    throw makeServiceError(`iTunes ${code} (${diag})`);
  }
}

/**
 * Parses a Retry-After header into a bounded wait in ms. Retry-After is either
 * a number of seconds or an HTTP-date; we honor the numeric form and cap the
 * wait so a hostile/large value can't stall a request. When absent/invalid we
 * fall back to a small exponential-backoff base.
 */
function retryAfterMs(header: string | null): number {
  if (header) {
    const asSeconds = Number(header);
    if (Number.isFinite(asSeconds) && asSeconds > 0) {
      return Math.min(asSeconds * 1000, MAX_RETRY_WAIT_MS);
    }
    // HTTP-date form is rare here and fiddly to parse; treat as "not usable".
  }
  // Exponential-backoff base for attempt 0 (2^0 * 250ms), already under the cap.
  return Math.min(250, MAX_RETRY_WAIT_MS);
}

/**
 * Builds a typed ServiceError labeled as the iTunes source. Local to this module
 * (http.ts's helper is private and this is iTunes-only), kept consistent with
 * the rest of the codebase's error contract.
 */
function makeServiceError(message: string): ServiceError {
  return { ok: false, code: "NETWORK_FAILURE", message, source: "itunes" };
}
