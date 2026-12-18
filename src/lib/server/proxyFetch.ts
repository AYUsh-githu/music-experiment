/**
 * Resilient upstream fetch, transient network retry, redirect validation,
 * network defaults, and HLS 1-segment lookahead prefetching for `/api/proxy`.
 *
 * WHY a separate pure-ish module:
 *  - Next.js 16 Route Handlers (`route.ts`) may only export HTTP methods and
 *    segment config constants. Keeping helpers here lets unit tests exercise
 *    retry classification, backoff, abort short-circuiting, and HLS lookahead
 *    prefetch directly without spawning HTTP servers.
 */
import * as dns from "node:dns";
import * as net from "node:net";
import type { ProxyPolicy } from "@/lib/server/proxyPolicy";
import { validateProxyUrl } from "@/lib/server/proxyPolicy";

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 5_000;
export const MAX_TRANSIENT_RETRIES = 2;
export const TRANSIENT_BACKOFF_MS: readonly number[] = [200, 500];
export const MAX_REDIRECT_HOPS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const RETRYABLE_NETWORK_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "UND_ERR_SOCKET",
  "EAI_AGAIN",
]);

const NET_DEFAULTS_KEY = "__sonic_proxy_net_configured_v1__";

/**
 * Configures Node DNS / Happy Eyeballs defaults once per process so dual-stack
 * Windows hosts do not spend 10s stalling on broken IPv6 routes to
 * `*.googlevideo.com`. Safe no-op on runtimes without these setters.
 */
export function configureProxyNetworkDefaults(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[NET_DEFAULTS_KEY]) return;
  g[NET_DEFAULTS_KEY] = true;

  try {
    if (typeof dns.setDefaultResultOrder === "function") {
      dns.setDefaultResultOrder("ipv4first");
    }
  } catch {
    // Ignore on runtimes that lock DNS resolution order.
  }
  try {
    if (typeof net.setDefaultAutoSelectFamily === "function") {
      net.setDefaultAutoSelectFamily(true);
    }
    if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
      net.setDefaultAutoSelectFamilyAttemptTimeout(250);
    }
  } catch {
    // Ignore on unsupported runtimes.
  }
}

function readErrorStringProp(obj: object, key: string): string | undefined {
  const val = (obj as Record<string, unknown>)[key];
  return typeof val === "string" ? val : undefined;
}

/**
 * Classifies whether a thrown error represents a transient TCP/DNS/socket
 * failure eligible for retry. Explicitly rejects `AbortError` (client cancels /
 * outer deadline aborts) and non-network exceptions.
 */
export function isRetryableNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (readErrorStringProp(err, "name") === "AbortError") return false;

  const queue: unknown[] = [err];
  const seen = new WeakSet<object>();
  let depth = 0;

  while (queue.length > 0 && depth < 12) {
    const cur = queue.shift();
    depth += 1;
    if (!cur || typeof cur !== "object") continue;
    if (seen.has(cur)) continue;
    seen.add(cur);

    const name = readErrorStringProp(cur, "name");
    if (name === "AbortError") return false;

    const code = readErrorStringProp(cur, "code");
    if (code && RETRYABLE_NETWORK_CODES.has(code)) {
      return true;
    }
    if (name === "ConnectTimeoutError") {
      return true;
    }

    const cause = (cur as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      queue.push(cause);
    }

    const errors = (cur as { errors?: unknown }).errors;
    if (Array.isArray(errors)) {
      for (const inner of errors) {
        if (inner && typeof inner === "object") queue.push(inner);
      }
    }
  }

  return false;
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Aborted");
  err.name = "AbortError";
  return err;
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  if (ms <= 0) return;

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ProxyFetchOptions {
  outerSignal?: AbortSignal;
  attemptTimeoutMs?: number;
  maxRetries?: number;
  backoffMs?: readonly number[];
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type ValidatedRedirectResult =
  | { ok: true; response: Response; finalUrl: URL }
  | {
      ok: false;
      kind: "forbidden" | "proxy_failed";
      status: 400 | 502;
      retryExhausted?: boolean;
    };

/**
 * Performs a `fetch(..., { redirect: "manual" })` with bounded per-attempt
 * connect/header timeout and transient network retry, while preserving strict
 * `proxyPolicy` validation on the initial URL and every redirect `Location`.
 *
 * - Never retries policy rejections (`400`), client aborts (`outerSignal`),
 *   or non-retryable errors.
 * - Throws immediately if `outerSignal` aborts before, during, or between attempts.
 */
export async function fetchWithValidatedRedirects(
  initialUrl: URL,
  init: Omit<RequestInit, "redirect" | "signal">,
  policy: ProxyPolicy,
  options: ProxyFetchOptions = {},
): Promise<ValidatedRedirectResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? sleepWithAbort;
  const outerSignal = options.outerSignal;
  const maxRetries = options.maxRetries ?? MAX_TRANSIENT_RETRIES;
  const backoffMs = options.backoffMs ?? TRANSIENT_BACKOFF_MS;
  const attemptTimeoutMs = options.attemptTimeoutMs;

  let currentUrl = validateProxyUrl(initialUrl.toString(), policy);
  if (!currentUrl) {
    return { ok: false, kind: "forbidden", status: 400 };
  }

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let res: Response | undefined;
    let lastRetryableFailure = false;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (outerSignal?.aborted) {
        throw makeAbortError(outerSignal);
      }

      const attemptController =
        typeof attemptTimeoutMs === "number" && attemptTimeoutMs > 0
          ? new AbortController()
          : null;
      let attemptTimedOut = false;
      let attemptTimer: ReturnType<typeof setTimeout> | undefined;

      if (attemptController && typeof attemptTimeoutMs === "number") {
        attemptTimer = setTimeout(() => {
          attemptTimedOut = true;
          attemptController.abort(
            new DOMException("Upstream connect timeout", "TimeoutError"),
          );
        }, attemptTimeoutMs);
      }

      const signal =
        outerSignal && attemptController
          ? AbortSignal.any([outerSignal, attemptController.signal])
          : (outerSignal ?? attemptController?.signal);

      try {
        res = await fetchFn(currentUrl, {
          ...init,
          redirect: "manual",
          ...(signal ? { signal } : {}),
        });
        break;
      } catch (err) {
        if (outerSignal?.aborted) {
          throw makeAbortError(outerSignal);
        }

        const retryable = attemptTimedOut || isRetryableNetworkError(err);
        if (!retryable) {
          throw err;
        }
        lastRetryableFailure = true;

        if (attempt >= maxRetries) {
          return {
            ok: false,
            kind: "proxy_failed",
            status: 502,
            retryExhausted: true,
          };
        }

        const delayMs = backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 200;
        await sleepFn(delayMs, outerSignal);
      } finally {
        if (attemptTimer !== undefined) {
          clearTimeout(attemptTimer);
        }
      }
    }

    if (!res) {
      return {
        ok: false,
        kind: "proxy_failed",
        status: 502,
        retryExhausted: lastRetryableFailure,
      };
    }

    if (!REDIRECT_STATUSES.has(res.status)) {
      return { ok: true, response: res, finalUrl: currentUrl };
    }

    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => undefined);

    if (!location || hop === MAX_REDIRECT_HOPS) {
      return { ok: false, kind: "proxy_failed", status: 502 };
    }

    let nextRaw: string;
    try {
      nextRaw = new URL(location, currentUrl).toString();
    } catch {
      return { ok: false, kind: "forbidden", status: 400 };
    }

    const nextAllowed = validateProxyUrl(nextRaw, policy);
    if (!nextAllowed) {
      return { ok: false, kind: "forbidden", status: 400 };
    }
    currentUrl = nextAllowed;
  }

  return { ok: false, kind: "proxy_failed", status: 502 };
}

export interface HlsSegmentPrefetcher {
  pullSegment: (index: number) => Promise<Uint8Array>;
  prefetch: (index: number) => void;
  cancel: () => void;
}

/**
 * Coordinates 1-segment lookahead prefetching for HLS ADTS streaming while
 * tracking active segment AbortControllers so stream cancellation leaves zero
 * leaked upstream requests or unhandled promise rejections.
 */
export function createHlsSegmentPrefetcher(
  totalSegments: number,
  loadSegment: (index: number, signal: AbortSignal) => Promise<Uint8Array>,
  outerSignal?: AbortSignal,
): HlsSegmentPrefetcher {
  let cancelled = false;
  let activeAbort: AbortController | null = null;
  let prefetched: {
    index: number;
    promise: Promise<Uint8Array>;
    abort: () => void;
  } | null = null;

  const linkSignal = (local: AbortController): AbortSignal =>
    outerSignal ? AbortSignal.any([outerSignal, local.signal]) : local.signal;

  const startLoad = (index: number) => {
    const local = new AbortController();
    const signal = linkSignal(local);
    let promise: Promise<Uint8Array>;
    try {
      promise = loadSegment(index, signal);
    } catch (err) {
      promise = Promise.reject(err);
    }
    // Prevent Node UnhandledPromiseRejection if a speculative prefetch fails or
    // is aborted before `pullSegment(index)` awaits it.
    void promise.catch(() => undefined);
    return {
      promise,
      local,
      abort: () => local.abort(),
    };
  };

  const prefetch = (index: number): void => {
    if (cancelled || outerSignal?.aborted) return;
    if (index < 0 || index >= totalSegments) return;
    if (prefetched) return;
    const entry = startLoad(index);
    prefetched = {
      index,
      promise: entry.promise,
      abort: entry.abort,
    };
  };

  const pullSegment = async (index: number): Promise<Uint8Array> => {
    if (cancelled || outerSignal?.aborted) {
      throw makeAbortError(outerSignal);
    }

    let promise: Promise<Uint8Array>;
    if (prefetched && prefetched.index === index) {
      const hit = prefetched;
      prefetched = null;
      const local = new AbortController();
      local.signal.addEventListener("abort", () => hit.abort(), { once: true });
      activeAbort = local;
      promise = hit.promise;
    } else {
      if (prefetched) {
        prefetched.abort();
        prefetched = null;
      }
      const started = startLoad(index);
      activeAbort = started.local;
      promise = started.promise;
    }

    try {
      const bytes = await promise;
      if (!cancelled && !outerSignal?.aborted && index + 1 < totalSegments) {
        prefetch(index + 1);
      }
      return bytes;
    } finally {
      activeAbort = null;
    }
  };

  const cancel = (): void => {
    cancelled = true;
    activeAbort?.abort();
    activeAbort = null;
    prefetched?.abort();
    prefetched = null;
  };

  return { pullSegment, prefetch, cancel };
}
