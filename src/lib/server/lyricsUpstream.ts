/**
 * Pure upstream LRCLIB HTTP classification, log-throttled step fetching,
 * and duration guard helpers for `/api/lyrics`.
 */
import {
  aggregateUpstreamResults,
  evaluateLyricsCandidate,
  pickBestLyricsCandidate,
  pickClosestDurationLyricsCandidate,
  type AcceptedLyricsMatch,
  type CleanedLyricsQuery,
  type LrcLibCandidate,
  type UpstreamResult,
} from "@/lib/server/lyricsMatch";
import { isYouTubeLabelChannel, splitArtists } from "@/lib/server/text";

/** Tracks longer than 25 minutes are compilations/mixes without single-song lyrics. */
export const LYRICS_MAX_TRACK_SEC = 1500;

/**
 * LRCLIB `/api/get` enforces `1 <= duration <= 3600` (verified via live probe
 * on 2026-12-17: 3830s returned HTTP 400 ValidationError).
 */
export const LRCLIB_GET_MAX_DURATION_SEC = 3600;

export type LrcLibStepLabel = "get+duration" | "get" | "search" | "search-broad";

export type LrcLibStatusClass = "ok" | "miss" | "retry" | "error";

/**
 * Classifies an LRCLIB HTTP status code into how the resolver treats it:
 *  - 2xx -> `ok`
 *  - 400, 404, 410, 422 -> `miss` (lookup as phrased has no match / invalid
 *    field range such as >3600s duration; NOT an upstream outage)
 *  - 429 -> `retry` (one backoff retry, then `error`)
 *  - 401, 403, 408, 5xx, other -> `error` (keep auth/rejection/outage visible
 *    as 502 LYRICS_UNAVAILABLE rather than hiding it as a cached 404 miss)
 */
export function classifyLrcLibStatus(status: number): LrcLibStatusClass {
  if (status >= 200 && status < 300) return "ok";
  if (status === 400 || status === 404 || status === 410 || status === 422) {
    return "miss";
  }
  if (status === 429) return "retry";
  return "error";
}

interface ThrottleWindow {
  windowStartMs: number;
  count: number;
  suppressed: number;
}

export type LyricsLogThrottleStore = Map<string, ThrottleWindow>;

const LOG_THROTTLE_KEY = "__sonic_lyrics_log_throttle_v1__";
const LOG_THROTTLE_WINDOW_MS = 60_000;
const LOG_THROTTLE_LIMIT = 5;

function getGlobalLogThrottleStore(): LyricsLogThrottleStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[LOG_THROTTLE_KEY];
  if (existing instanceof Map) return existing as LyricsLogThrottleStore;
  const fresh: LyricsLogThrottleStore = new Map();
  g[LOG_THROTTLE_KEY] = fresh;
  return fresh;
}

/**
 * Emits `[api/lyrics] lrclib step=<label> status=<n> outcome=<miss|error>` with
 * zero query strings or track metadata. If the same `(step, status)` repeats
 * more than 5 times within 60 seconds, suppresses noisy duplicates and prints
 * a summary count when the threshold hits or the window rolls over.
 */
export function logLrcLibOutcome(
  step: LrcLibStepLabel,
  status: number | string,
  outcome: "miss" | "error",
  options?: {
    store?: LyricsLogThrottleStore;
    now?: number;
    warn?: (line: string) => void;
    debug?: (line: string) => void;
    debugEnabled?: boolean;
  },
): void {
  // Expected 404/4xx lookup misses are downgraded to debug (suppressed unless
  // LYRICS_DEBUG=1 or an explicit debug logger is supplied by tests).
  if (outcome === "miss") {
    const enabled = options?.debugEnabled ?? process.env.LYRICS_DEBUG === "1";
    if (!enabled) return;
    const debug = options?.debug ?? console.debug;
    debug(`[api/lyrics] lrclib step=${step} status=${status} outcome=miss`);
    return;
  }

  const store = options?.store ?? getGlobalLogThrottleStore();
  const now = options?.now ?? Date.now();
  const warn = options?.warn ?? console.warn;
  const key = `${step}:${String(status)}`;
  const existing = store.get(key);

  if (!existing || now - existing.windowStartMs >= LOG_THROTTLE_WINDOW_MS) {
    if (existing && existing.suppressed > 0) {
      warn(
        `[api/lyrics] lrclib step=${step} status=${status} suppressed=${existing.suppressed}`,
      );
    }
    store.set(key, { windowStartMs: now, count: 1, suppressed: 0 });
    warn(`[api/lyrics] lrclib step=${step} status=${status} outcome=${outcome}`);
    return;
  }

  existing.count += 1;
  if (existing.count <= LOG_THROTTLE_LIMIT) {
    warn(`[api/lyrics] lrclib step=${step} status=${status} outcome=${outcome}`);
    return;
  }

  if (existing.count === LOG_THROTTLE_LIMIT + 1) {
    warn(
      `[api/lyrics] lrclib step=${step} status=${status} outcome=${outcome} count=${existing.count} (throttling duplicates for 60s)`,
    );
  } else {
    existing.suppressed += 1;
  }
}

export function buildLrcLibGetUrl(
  base: string,
  title: string,
  artist: string,
  album: string,
  duration?: number,
): string {
  const url = new URL(`${base}/get`);
  url.searchParams.set("track_name", title);
  url.searchParams.set("artist_name", artist);
  if (album) url.searchParams.set("album_name", album);
  if (duration !== undefined) url.searchParams.set("duration", String(duration));
  return url.toString();
}

export function buildLrcLibSearchUrl(
  base: string,
  title: string,
  artist: string,
): string {
  const url = new URL(`${base}/search`);
  url.searchParams.set("track_name", title);
  if (artist) url.searchParams.set("artist_name", artist);
  return url.toString();
}

export function buildLrcLibBroaderSearchUrl(
  base: string,
  q: string,
): string {
  const url = new URL(`${base}/search`);
  url.searchParams.set("q", q);
  return url.toString();
}

export interface FetchLrcLibDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  clientHeader?: string;
  onMiss4xx?: (status: number) => void;
  warn?: (line: string) => void;
  throttleStore?: LyricsLogThrottleStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_CLIENT_HEADER = "Sonic v1.0 (personal-project)";
const DEFAULT_TIMEOUT_MS = 8_000;

export async function fetchLrcLibJson<T>(
  step: LrcLibStepLabel,
  url: string,
  deps?: FetchLrcLibDeps,
): Promise<UpstreamResult<T>> {
  const fetchFn = deps?.fetchFn ?? fetch;
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clientHeader = deps?.clientHeader ?? DEFAULT_CLIENT_HEADER;
  const warn = deps?.warn ?? console.warn;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const headers = {
    "Lrclib-Client": clientHeader,
    "X-User-Agent": clientHeader,
    Accept: "application/json",
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      logLrcLibOutcome(step, "network", "error", {
        store: deps?.throttleStore,
        now: deps?.now?.(),
        warn,
      });
      return { kind: "error", detail: "network" };
    }

    const kind = classifyLrcLibStatus(res.status);

    if (kind === "miss") {
      deps?.onMiss4xx?.(res.status);
      logLrcLibOutcome(step, res.status, "miss", {
        store: deps?.throttleStore,
        now: deps?.now?.(),
        warn,
      });
      return { kind: "miss" };
    }

    if (kind === "retry") {
      if (attempt === 0) {
        const ra = Number(res.headers.get("retry-after"));
        const waitSec = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3) : 1;
        logLrcLibOutcome(step, 429, "error", {
          store: deps?.throttleStore,
          now: deps?.now?.(),
          warn,
        });
        await sleep(waitSec * 1000);
        continue;
      }
      logLrcLibOutcome(step, 429, "error", {
        store: deps?.throttleStore,
        now: deps?.now?.(),
        warn,
      });
      return { kind: "error", detail: "rate_limited" };
    }

    if (kind === "error") {
      logLrcLibOutcome(step, res.status, "error", {
        store: deps?.throttleStore,
        now: deps?.now?.(),
        warn,
      });
      return { kind: "error", detail: `http_${res.status}` };
    }

    try {
      const body = (await res.json()) as T;
      return { kind: "hit", value: body };
    } catch {
      logLrcLibOutcome(step, "invalid_json", "error", {
        store: deps?.throttleStore,
        now: deps?.now?.(),
        warn,
      });
      return { kind: "error", detail: "invalid_json" };
    }
  }

  return { kind: "error", detail: "exhausted" };
}

/**
 * Queries LRCLIB across up to three steps (contract verified live 2026-12-17:
 * `/api/get` accepts `track_name` + `artist_name` with optional `album_name`
 * and optional `duration` in `1..3600`).
 */
export async function lookupLrcLibSteps(
  base: string,
  query: CleanedLyricsQuery,
  deps?: FetchLrcLibDeps,
): Promise<UpstreamResult<AcceptedLyricsMatch>> {
  const outcomes: UpstreamResult<AcceptedLyricsMatch>[] = [];

  // 1. /api/get with cleaned params + duration when within LRCLIB's 1..3600s bounds.
  if (
    query.duration !== undefined &&
    query.duration >= 1 &&
    query.duration <= LRCLIB_GET_MAX_DURATION_SEC
  ) {
    const r1 = await fetchLrcLibJson<LrcLibCandidate>(
      "get+duration",
      buildLrcLibGetUrl(base, query.title, query.artist, query.album, query.duration),
      deps,
    );
    if (r1.kind === "hit") {
      const evaluated = evaluateLyricsCandidate(query, r1.value);
      if (evaluated) {
        return { kind: "hit", value: evaluated };
      }
      outcomes.push({ kind: "miss" });
    } else {
      outcomes.push(r1);
    }
  }

  // 2. /api/get without duration (optional per live contract; catches studio master deltas).
  const r2 = await fetchLrcLibJson<LrcLibCandidate>(
    "get",
    buildLrcLibGetUrl(base, query.title, query.artist, query.album),
    deps,
  );
  if (r2.kind === "hit") {
    const evaluated = evaluateLyricsCandidate(query, r2.value);
    if (evaluated) {
      return { kind: "hit", value: evaluated };
    }
    outcomes.push({ kind: "miss" });
  } else {
    outcomes.push(r2);
  }

  // 3. Structured /api/search?track_name=&artist_name= scored with match.ts.
  const r3 = await fetchLrcLibJson<LrcLibCandidate[]>(
    "search",
    buildLrcLibSearchUrl(base, query.title, query.artist),
    deps,
  );
  if (r3.kind === "hit") {
    const list = Array.isArray(r3.value) ? r3.value : [];
    const picked = pickBestLyricsCandidate(query, list);
    if (picked) {
      return { kind: "hit", value: picked };
    }
    outcomes.push({ kind: "miss" });
  } else {
    outcomes.push(r3);
  }

  // 4. Broader retry: cleaned title + primary artist, then title alone
  //    (picks the closest duration match while guarding against wrong songs).
  const primaryArtist = splitArtists(query.artist)[0] ?? "";
  const broadQuery =
    primaryArtist && !isYouTubeLabelChannel(primaryArtist)
      ? `${query.title} ${primaryArtist}`.trim()
      : query.title;

  if (broadQuery && broadQuery.toLowerCase() !== `${query.title} ${query.artist}`.trim().toLowerCase()) {
    const r4 = await fetchLrcLibJson<LrcLibCandidate[]>(
      "search-broad",
      buildLrcLibBroaderSearchUrl(base, broadQuery),
      deps,
    );
    if (r4.kind === "hit") {
      const list = Array.isArray(r4.value) ? r4.value : [];
      const picked =
        pickBestLyricsCandidate(query, list) ??
        pickClosestDurationLyricsCandidate(query, list);
      if (picked) {
        return { kind: "hit", value: picked };
      }
      outcomes.push({ kind: "miss" });
    } else {
      outcomes.push(r4);
    }
  }

  // Final title-alone search when artist was present (handles label uploaders
  // like "Sony Music India" or "T-Series Telugu" that never appear in LRCLIB).
  if (query.artist && query.title) {
    const r5 = await fetchLrcLibJson<LrcLibCandidate[]>(
      "search-broad",
      buildLrcLibSearchUrl(base, query.title, ""),
      deps,
    );
    if (r5.kind === "hit") {
      const list = Array.isArray(r5.value) ? r5.value : [];
      const picked = pickClosestDurationLyricsCandidate(query, list);
      if (picked) {
        return { kind: "hit", value: picked };
      }
      outcomes.push({ kind: "miss" });
    } else {
      outcomes.push(r5);
    }
  }

  return aggregateUpstreamResults(outcomes);
}
