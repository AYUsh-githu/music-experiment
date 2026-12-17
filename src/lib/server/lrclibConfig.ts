/**
 * Pure configuration normalizer for the LRCLIB API base URL.
 *
 * Keeps LRCLIB URL validation and automatic `/api` suffixing isolated from
 * route handlers so both `/api/lyrics` and `.env.example` tests share the same
 * exact rules.
 */

export const LRCLIB_DEFAULT_BASE = "https://lrclib.net/api";

const WARNED_KEY = "__sonic_lrclib_base_warned_v1__";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function defaultWarnOnce(msg: string): void {
  const g = globalThis as Record<string, unknown>;
  if (g[WARNED_KEY]) return;
  g[WARNED_KEY] = true;
  console.warn(msg);
}

/**
 * Normalizes `LRCLIB_API_BASE`:
 *  - Undefined/empty/whitespace -> `LRCLIB_DEFAULT_BASE` (`https://lrclib.net/api`).
 *  - Accepts `https:`, or `http:` ONLY for exact loopback hosts (`localhost`,
 *    `127.0.0.1`, `[::1]`) for self-hosted instances.
 *  - Rejects malformed URLs, other schemes, and any userinfo (`user:pass@`),
 *    falling back to `LRCLIB_DEFAULT_BASE` with one warning that never echoes
 *    the configured value.
 *  - Strips trailing slashes and appends `/api` when not already present.
 */
export function normalizeLrclibBase(
  raw?: string | null,
  options?: { warn?: (message: string) => void },
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return LRCLIB_DEFAULT_BASE;

  const warn = options?.warn ?? defaultWarnOnce;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    warn("[api/lyrics] Invalid LRCLIB_API_BASE; falling back to default LRCLIB base.");
    return LRCLIB_DEFAULT_BASE;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    warn("[api/lyrics] LRCLIB_API_BASE must not contain credentials; using default base.");
    return LRCLIB_DEFAULT_BASE;
  }

  const host = parsed.hostname.toLowerCase();
  const isHttpLoopback = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(host);
  if (parsed.protocol !== "https:" && !isHttpLoopback) {
    warn("[api/lyrics] Disallowed LRCLIB_API_BASE scheme; falling back to default base.");
    return LRCLIB_DEFAULT_BASE;
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (!pathname.endsWith("/api")) {
    pathname = `${pathname}/api`;
  }

  return `${parsed.origin}${pathname}`;
}
