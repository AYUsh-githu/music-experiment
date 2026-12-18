/**
 * Pure SSRF & loopback policy for `/api/proxy`.
 *
 * WHY a pure module:
 *  - Every proxy check (GET host pre-check, reconstructed origin URL, redirect
 *    Location hops, and HLS segment validation) calls the exact same
 *    `isProxyTargetAllowed()` predicate, so IPv6, trailing dots, and ports can
 *    never drift out of sync.
 *  - Loopback origins are deny-by-default unless explicitly opted in by
 *    `SAAVN_API_BASE` (when it targets loopback) or non-production
 *    `SONIC_PROXY_TEST_ORIGINS` (for `qa-proxy.mjs`).
 */

export interface ProxyPolicy {
  readonly allowedLoopbackOrigins: ReadonlySet<string>;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Returns true for the three canonical loopback hostnames produced by Node's WHATWG URL parser. */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** Remote audio CDN hosts permitted over HTTPS (:443) only. */
export function isRemoteHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    (host.endsWith(".googlevideo.com") && host.length > ".googlevideo.com".length) ||
    host === "audio-ssl.itunes.apple.com" ||
    (host.endsWith(".mzstatic.com") && host.length > ".mzstatic.com".length) ||
    (host.endsWith(".saavncdn.com") && host.length > ".saavncdn.com".length) ||
    (host.endsWith(".cdn.jio.com") && host.length > ".cdn.jio.com".length) ||
    (host.endsWith(".cdnsrv.jio.com") && host.length > ".cdnsrv.jio.com".length) ||
    (host.endsWith(".jiosaavn.com") && host.length > ".jiosaavn.com".length) ||
    host === "saavn.dev"
  );
}

function effectivePort(url: URL): string {
  if (url.port !== "") return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

function parseLoopbackHostPort(rawEntry: string): string | null {
  const trimmed = rawEntry.trim();
  if (!trimmed) return null;
  // Require bare host:port without scheme, userinfo, paths, or whitespace.
  if (/[/?#\s@]/.test(trimmed) || trimmed.includes("://")) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!isLoopbackHostname(host)) return null;
  if (!parsed.port) return null;
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  return `${host}:${parsed.port}`;
}

/**
 * Builds an immutable proxy allowlist policy from environment variables.
 *
 *  - `SAAVN_API_BASE`: if present and targeting loopback, permits that exact
 *    `hostname:port` (defaulting port to 80 for http / 443 for https). Remote
 *    `SAAVN_API_BASE` grants zero loopback access.
 *  - `SONIC_PROXY_TEST_ORIGINS`: comma-separated exact loopback `host:port`
 *    pairs (e.g. `127.0.0.1:4101,127.0.0.1:4102`), honoured ONLY when
 *    `NODE_ENV !== "production"`.
 */
export function loadProxyPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProxyPolicy {
  const allowedLoopbackOrigins = new Set<string>();

  const saavnBase = env.SAAVN_API_BASE?.trim();
  if (saavnBase) {
    try {
      const parsed = new URL(saavnBase);
      const host = parsed.hostname.toLowerCase();
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.username === "" &&
        parsed.password === "" &&
        isLoopbackHostname(host)
      ) {
        const port = effectivePort(parsed);
        if (port) {
          allowedLoopbackOrigins.add(`${host}:${port}`);
        }
      }
    } catch {
      // Malformed SAAVN_API_BASE grants zero loopback access.
    }
  }

  if (env.NODE_ENV !== "production" && env.SONIC_PROXY_TEST_ORIGINS) {
    for (const part of env.SONIC_PROXY_TEST_ORIGINS.split(",")) {
      const normalized = parseLoopbackHostPort(part);
      if (normalized) {
        allowedLoopbackOrigins.add(normalized);
      }
    }
  }

  return { allowedLoopbackOrigins };
}

/**
 * Single authoritative decision predicate for `/api/proxy` origin targets,
 * pre-checks, redirect Locations, and HLS segment URLs.
 */
export function isProxyTargetAllowed(target: URL | string, policy: ProxyPolicy): boolean {
  let url: URL;
  if (typeof target === "string") {
    try {
      url = new URL(target);
    } catch {
      return false;
    }
  } else {
    url = target;
  }

  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;

  const host = url.hostname.toLowerCase();
  if (!host) return false;

  if (isLoopbackHostname(host)) {
    const port = effectivePort(url);
    return port !== "" && policy.allowedLoopbackOrigins.has(`${host}:${port}`);
  }

  if (url.protocol !== "https:") return false;
  if (url.port !== "" && url.port !== "443") return false;
  return isRemoteHostAllowed(host);
}

/** Parses `raw` as a URL and returns it only when `isProxyTargetAllowed` accepts it. */
export function validateProxyUrl(raw: string, policy: ProxyPolicy): URL | null {
  try {
    const url = new URL(raw);
    return isProxyTargetAllowed(url, policy) ? url : null;
  } catch {
    return null;
  }
}
