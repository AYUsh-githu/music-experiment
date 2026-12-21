/**
 * Shared HTTP origin guard, rate limiter, security headers, and input
 * bounds for all `/api/*` endpoints.
 *
 * WHY a pure core + globalThis bucket store:
 *  - Pure `evaluateApiRequest`, `consumeRateLimit`, and input helpers accept
 *    config/clocks/stores explicitly so `tests/unit/apiGuard.test.ts` can
 *    exercise Host/Origin/Sec-Fetch-Site edge cases and token-bucket math
 *    deterministically without sockets or timers.
 *  - Rate-limit buckets live on `globalThis` under a namespaced key so dev/prod
 *    reloads keep consistent bucket accounting across requests.
 */
import type { ApiError } from "@/lib/types";

export const MAX_TEXT_PARAM_LEN = 200;
export const MAX_ALBUM_PARAM_LEN = 200;
export const SAFE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export interface ParsedAuthority {
  readonly host: string;
  readonly port?: string;
}

export interface ApiGuardConfig {
  readonly allowedHosts: readonly ParsedAuthority[];
}

const BUILTIN_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Parses an HTTP `Host` header value (or `URL.host` / config entry) into a
 * normalized `{ host, port }` pair, rejecting whitespace, userinfo, paths,
 * wildcards, empty colons, or invalid port numbers.
 */
export function parseAuthority(
  raw: string | null | undefined,
  options?: { allowBareIpv6?: boolean },
): ParsedAuthority | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/[\s/?#\\@*]/.test(trimmed) || trimmed.includes("://")) return null;

  let candidate = trimmed;
  if (options?.allowBareIpv6 && !candidate.startsWith("[")) {
    const firstColon = candidate.indexOf(":");
    const lastColon = candidate.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) {
      candidate = `[${candidate}]`;
    }
  }

  let match: RegExpExecArray | null;
  if (candidate.startsWith("[")) {
    match = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/.exec(candidate);
  } else {
    match = /^([^:\[\]]+)(?::(\d{1,5}))?$/.exec(candidate);
  }
  if (!match) return null;

  const host = match[1];
  const port = match[2];
  if (!host || host === "." || host.endsWith(":")) return null;
  if (port !== undefined) {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return port !== undefined ? { host, port } : { host };
}

function normalizeVercelHost(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  s = s.replace(/^https?:\/\//i, "");
  const slashIdx = s.search(/[/?#]/);
  if (slashIdx !== -1) s = s.slice(0, slashIdx);
  return s.trim() || undefined;
}

/** Builds guard configuration from `SONIC_ALLOWED_HOSTS` (comma-separated),
 *  plus Vercel's system hostnames automatically when running on Vercel. */
export function loadApiGuardConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ApiGuardConfig {
  const allowedHosts: ParsedAuthority[] = [];
  const seen = new Set<string>();
  const addEntry = (rawEntry: string | undefined, allowBareIpv6 = false) => {
    const parsed = parseAuthority(rawEntry, { allowBareIpv6 });
    if (!parsed) return;
    const key = parsed.port !== undefined ? `${parsed.host}:${parsed.port}` : parsed.host;
    if (seen.has(key)) return;
    seen.add(key);
    allowedHosts.push(parsed);
  };

  const raw = env.SONIC_ALLOWED_HOSTS ?? "";
  for (const part of raw.split(",")) {
    addEntry(part, true);
  }

  const isVercel = Boolean(
    env.VERCEL && env.VERCEL.trim() !== "" && env.VERCEL.trim() !== "0" && env.VERCEL.trim().toLowerCase() !== "false",
  );
  if (isVercel) {
    addEntry(normalizeVercelHost(env.VERCEL_PROJECT_PRODUCTION_URL));
    addEntry(normalizeVercelHost(env.VERCEL_URL));
    addEntry(normalizeVercelHost(env.VERCEL_BRANCH_URL));
  }

  return { allowedHosts };
}

/** Extracts bare hostnames (no port, no brackets) for Next `allowedDevOrigins`. */
export function extractAllowedDevOriginHosts(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const config = loadApiGuardConfig(env);
  const hosts = new Set<string>();
  for (const entry of config.allowedHosts) {
    hosts.add(entry.host.replace(/^\[|\]$/g, ""));
  }
  return [...hosts];
}

export function isAllowedAuthority(
  authority: string | null | undefined,
  config: ApiGuardConfig,
): boolean {
  const parsed = parseAuthority(authority);
  if (!parsed) return false;
  if (BUILTIN_LOCAL_HOSTS.has(parsed.host)) return true;

  return config.allowedHosts.some(
    (allowed) =>
      allowed.host === parsed.host &&
      (allowed.port === undefined || allowed.port === parsed.port),
  );
}

export interface ApiRequestMeta {
  readonly method?: string;
  readonly path: string;
  readonly host?: string | null;
  readonly origin?: string | null;
  readonly secFetchSite?: string | null;
}

export type ApiRequestDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly status: 403; readonly code: "FORBIDDEN_ORIGIN" };

/**
 * Evaluates Host, Origin, and Sec-Fetch-Site headers for browser / DNS-rebinding
 * defense on `/api/*`. Non-browser clients omitting Origin and Sec-Fetch-Site
 * still must send an allowed Host.
 */
export function evaluateApiRequest(
  meta: ApiRequestMeta,
  config: ApiGuardConfig,
): ApiRequestDecision {
  if (!isAllowedAuthority(meta.host, config)) {
    return { allow: false, status: 403, code: "FORBIDDEN_ORIGIN" };
  }

  if (meta.origin !== undefined && meta.origin !== null) {
    const rawOrigin = meta.origin.trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === "null") {
      return { allow: false, status: 403, code: "FORBIDDEN_ORIGIN" };
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawOrigin);
    } catch {
      return { allow: false, status: 403, code: "FORBIDDEN_ORIGIN" };
    }
    if (
      (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
      parsedOrigin.username !== "" ||
      parsedOrigin.password !== "" ||
      parsedOrigin.pathname !== "/" ||
      parsedOrigin.search !== "" ||
      parsedOrigin.hash !== "" ||
      !isAllowedAuthority(parsedOrigin.host, config)
    ) {
      return { allow: false, status: 403, code: "FORBIDDEN_ORIGIN" };
    }
  }

  if (meta.secFetchSite !== undefined && meta.secFetchSite !== null) {
    const sfs = meta.secFetchSite.trim().toLowerCase();
    if (sfs !== "" && sfs !== "same-origin" && sfs !== "none") {
      return { allow: false, status: 403, code: "FORBIDDEN_ORIGIN" };
    }
  }

  return { allow: true };
}

/* -------------------------------------------------------------------------- */
/* Per-route-class token-bucket rate limiter                                  */
/* -------------------------------------------------------------------------- */

export type RateLimitBucketKey = "stream" | "browse" | "healthDeep";

export interface RateLimitRule {
  readonly capacity: number;
  readonly refillPerMs: number;
}

export const RATE_LIMIT_RULES: Readonly<Record<RateLimitBucketKey, RateLimitRule>> = {
  stream: { capacity: 20, refillPerMs: 1 / 1_000 }, // 1 token per second
  browse: { capacity: 30, refillPerMs: 2 / 1_000 }, // 2 tokens per second
  healthDeep: { capacity: 3, refillPerMs: 1 / 20_000 }, // 1 token per 20 seconds
};

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export type RateLimiterStore = Map<RateLimitBucketKey, BucketState>;

const RATE_STORE_KEY = "__sonic_api_rate_buckets_v1__";

export function getGlobalRateLimiterStore(): RateLimiterStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[RATE_STORE_KEY];
  if (existing instanceof Map) {
    return existing as RateLimiterStore;
  }
  const fresh: RateLimiterStore = new Map();
  g[RATE_STORE_KEY] = fresh;
  return fresh;
}

export function createRateLimiterStore(): RateLimiterStore {
  return new Map();
}

export function classifyApiRateBucket(
  pathname: string,
  searchParams?: URLSearchParams | string | null,
): RateLimitBucketKey | null {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;

  if (cleanPath === "/api/proxy") return null;
  if (cleanPath === "/api/health") {
    const deep =
      typeof searchParams === "string"
        ? new URLSearchParams(searchParams).get("deep")
        : searchParams?.get("deep");
    return deep === "1" ? "healthDeep" : null;
  }
  if (cleanPath === "/api/stream") return "stream";
  if (
    cleanPath === "/api/search" ||
    cleanPath === "/api/related" ||
    cleanPath === "/api/lyrics" ||
    cleanPath === "/api/trending"
  ) {
    return "browse";
  }
  return null;
}

export type RateLimitDecision =
  | { readonly limited: false; readonly remaining: number }
  | { readonly limited: true; readonly status: 429; readonly code: "RATE_LIMITED"; readonly retryAfterSec: number };

export function consumeRateLimit(
  bucketKey: RateLimitBucketKey | null,
  options?: { store?: RateLimiterStore; now?: number },
): RateLimitDecision {
  if (!bucketKey) {
    return { limited: false, remaining: Infinity };
  }

  const rule = RATE_LIMIT_RULES[bucketKey];
  const store = options?.store ?? getGlobalRateLimiterStore();
  const now = options?.now ?? Date.now();

  const existing = store.get(bucketKey);
  const prevTokens = existing ? existing.tokens : rule.capacity;
  const elapsedMs = existing ? Math.max(0, now - existing.lastRefillMs) : 0;
  const currentTokens = Math.min(rule.capacity, prevTokens + elapsedMs * rule.refillPerMs);

  if (currentTokens >= 1) {
    const nextTokens = currentTokens - 1;
    store.set(bucketKey, { tokens: nextTokens, lastRefillMs: now });
    return { limited: false, remaining: Math.floor(nextTokens) };
  }

  store.set(bucketKey, { tokens: currentTokens, lastRefillMs: now });
  const needed = 1 - currentTokens;
  const retryAfterSec = Math.max(1, Math.ceil(needed / rule.refillPerMs / 1000));
  return {
    limited: true,
    status: 429,
    code: "RATE_LIMITED",
    retryAfterSec,
  };
}

export function applyApiSecurityHeaders(headers: Headers): Headers {
  for (const [key, value] of Object.entries(API_SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return headers;
}

/* -------------------------------------------------------------------------- */
/* Shared R3 query-parameter validators                                       */
/* -------------------------------------------------------------------------- */

export type ParamResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ApiError };

function badRequest(message: string): ApiError {
  return { ok: false, code: "BAD_REQUEST", message };
}

export function parseRequiredTextParam(
  raw: string | null,
  field: string,
  maxLen: number = MAX_TEXT_PARAM_LEN,
): ParamResult<string> {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { ok: false, error: badRequest(`Missing ${field}`) };
  }
  if (trimmed.length > maxLen) {
    return { ok: false, error: badRequest(`${field} exceeds ${maxLen} characters`) };
  }
  return { ok: true, value: trimmed };
}

export function parseOptionalTextParam(
  raw: string | null,
  field: string,
  maxLen: number = MAX_TEXT_PARAM_LEN,
): ParamResult<string> {
  if (raw === null) return { ok: true, value: "" };
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    return { ok: false, error: badRequest(`${field} exceeds ${maxLen} characters`) };
  }
  return { ok: true, value: trimmed };
}

export function parseBoundedOptionalText(
  raw: string | null,
  maxLen: number = MAX_ALBUM_PARAM_LEN,
): string {
  const trimmed = (raw ?? "").trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function parseVideoIdParam(
  raw: string | null,
  options: { required: boolean },
): ParamResult<string> {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return options.required
      ? { ok: false, error: badRequest("Missing videoId") }
      : { ok: true, value: "" };
  }
  if (!SAFE_VIDEO_ID_RE.test(trimmed)) {
    return { ok: false, error: badRequest("Invalid videoId") };
  }
  return { ok: true, value: trimmed };
}

export function clampNumericParam(
  raw: string | null,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw.trim() === "") return defaultValue;
  const parsed = Math.floor(Number(raw.trim()));
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(max, Math.max(min, parsed));
}
