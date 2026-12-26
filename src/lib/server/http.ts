/**
 * Resilient HTTP + URL helpers shared by server music sources.
 */
import type { ServiceError } from "@/lib/server/sources/types";

/**
 * Fetches a URL and decodes the JSON body, or rejects with a typed
 * ServiceError on any network-level failure (DNS, timeout, non-2xx HTTP).
 */
export async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = 10_000,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw makeServiceError(err, url);
  }

  if (!res.ok) {
    throw makeServiceError(
      new Error(`HTTP ${res.status} ${res.statusText}`),
      url,
    );
  }

  try {
    return (await res.json()) as T;
  } catch (err) {
    throw makeServiceError(err, url);
  }
}

function makeServiceError(err: unknown, url: string): ServiceError {
  const source = errLabelFromUrl(url);
  const message = err instanceof Error ? err.message : "Unknown network error";
  return { ok: false, code: "NETWORK_FAILURE", message, source };
}

function errLabelFromUrl(url: string): "youtube" | "itunes" | undefined {
  if (url.includes("youtube")) return "youtube";
  if (url.includes("itunes") || url.includes("mzstatic")) return "itunes";
  return undefined;
}

/**
 * Rewrites an absolute public preview URL into the same-origin `/api/proxy`
 * form so browsers can fetch and seek without CORS issues.
 */
export function buildProxyUrl(originUrl: string, mime: string, cacheKeyTag?: string): string {
  const u = new URL(originUrl);
  const host = `${u.protocol}//${u.hostname}`;
  const path = u.pathname;
  const params = u.search ? u.search.slice(1) : "";
  return (
    `/api/proxy` +
    `?host=${encodeURIComponent(host)}` +
    `&path=${encodeURIComponent(path)}` +
    `&params=${encodeURIComponent(params)}` +
    `&mime=${encodeURIComponent(mime)}` +
    (cacheKeyTag ? `&ck=${encodeURIComponent(cacheKeyTag)}` : "")
  );
}
