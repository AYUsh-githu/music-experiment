/**
 * Resilient upstream fetch, transient network retry, redirect validation,
 * and network defaults for `/api/proxy`.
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

/** Configures IPv4-first DNS / Happy Eyeballs once per process. */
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
 * failure eligible for retry. Rejects `AbortError` and non-network exceptions.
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
 * timeout and transient network retry, while enforcing `proxyPolicy` on the
 * initial URL and every redirect `Location`.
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
