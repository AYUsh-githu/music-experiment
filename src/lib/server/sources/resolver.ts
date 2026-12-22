/**
 * Source orchestrator / failover resolver.
 *
 * WHY this file is the single choreography point: every route handler asks the
 * resolver "give me tracks" or "resolve a stream" and never needs to know which
 * backend answered. Failover (yt-dlp primary → YouTube → Saavn (health-gated) →
 * iTunes preview → typed error) lives here so it happens exactly once, in one place.
 *
 * IMPORTANT (verified 2026-10-26, BACKEND REBUILD): yt-dlp (bin/yt-dlp.exe) is
 * the NEW PRIMARY stream source. It produces a real, proxied googlevideo audio
 * URL keylessly, so full-track playback works. YouTube (youtubei.js, IOS/ANDROID_VR
 * client matrix) is secondary. Saavn (self-hosted :3001 or saavn.dev) and the
 * iTunes 30s preview are the final fallbacks.
 */
import { YouTubeSource } from "@/lib/server/sources/YouTubeSource";
import { iTunesSource, enrichFromItunes } from "@/lib/server/sources/iTunesSource";
import { SaavnSource } from "@/lib/server/sources/SaavnSource";
import { YtDlpSource } from "@/lib/server/sources/YtDlpSource";
import { streamCache } from "@/lib/server/cache";
import { shareInflight } from "@/lib/server/inflight";
import { isYtDlpBinaryAvailable, sanitizeLogText } from "@/lib/server/spawn";
import { filterSongCandidates, loadSearchFilterConfig } from "@/lib/server/searchFilter";
import { bumpCounter, recordResolution } from "@/lib/server/telemetry";
import type { StreamAttempt, StreamSourceId, Track } from "@/lib/types";
import type { ServiceError } from "@/lib/server/sources/types";

/** Ordered failover strategy for resolving YouTube-backed audio streams. */
export type StreamStrategy = "ytdlp-first" | "youtube-first" | "hedged" | "saavn-first";

/**
 * Default strategy chosen from Task 4 benchmark (`scripts/bench-sources.ts`, 15 tracks):
 *   - youtube: 15/15 (100.0%), median 450ms, p90 876ms (< 2000ms)
 *   - ytdlp:   6/15  (40.0% < 80% threshold -> fallback-only), median 12013ms, p90 13209ms
 * By the decision rule, youtubei.js is primary with yt-dlp behind it (`youtube-first`).
 * When `STREAM_STRATEGY=hedged`, hedging fires at max(800ms, 1.2 * 450ms) = 800ms.
 * When `STREAM_STRATEGY=saavn-first` (recommended on serverless/Vercel), JioSaavn
 * is tried first to avoid blocked datacenter YouTube latency.
 */
const DEFAULT_STREAM_STRATEGY: StreamStrategy = "youtube-first";
const HEDGE_DELAY_MS = 800;

export const YT_BREAKER_THRESHOLD = 6;
export const YT_BREAKER_COOLDOWN_MS = 45 * 1000;
const YT_BREAKER_KEY = "__sonic_yt_circuit_breaker_v1__";

const YT_BREAKER_IGNORED_KINDS = new Set(["video_unavailable"]);

type YoutubeCircuitPhase = "closed" | "open" | "half_open";

interface YoutubeCircuitState {
  phase: YoutubeCircuitPhase;
  consecutiveFailures: number;
  openUntilMs: number;
}

function getYoutubeCircuitState(): YoutubeCircuitState {
  const g = globalThis as Record<string, unknown>;
  const existing = g[YT_BREAKER_KEY] as YoutubeCircuitState | undefined;
  if (
    existing &&
    typeof existing.consecutiveFailures === "number" &&
    typeof existing.openUntilMs === "number"
  ) {
    if (!existing.phase) {
      existing.phase = existing.openUntilMs > Date.now() ? "open" : "closed";
    }
    return existing;
  }
  const fresh: YoutubeCircuitState = {
    phase: "closed",
    consecutiveFailures: 0,
    openUntilMs: 0,
  };
  g[YT_BREAKER_KEY] = fresh;
  return fresh;
}

export function getYoutubeCircuitRemainingMs(nowMs: number = Date.now()): number {
  const state = getYoutubeCircuitState();
  if (state.phase !== "open") return 0;
  return Math.max(0, state.openUntilMs - nowMs);
}

export function isYoutubeCircuitOpen(nowMs: number = Date.now()): boolean {
  const state = getYoutubeCircuitState();
  if (state.phase === "open" || state.openUntilMs > 0) {
    if (nowMs >= state.openUntilMs) {
      // Transition OPEN -> HALF_OPEN so one real request probes recovery.
      state.phase = "half_open";
      state.openUntilMs = 0;
      console.info(
        `[youtube-breaker] half-open after ${Math.round(YT_BREAKER_COOLDOWN_MS / 1000)}s cooldown — retrying YouTube`,
      );
      return false;
    }
    return true;
  }
  return false;
}

export function recordYoutubeResult(
  ok: boolean,
  kind?: string,
  nowMs: number = Date.now(),
): void {
  const state = getYoutubeCircuitState();
  if (ok) {
    if (state.phase !== "closed" || state.consecutiveFailures > 0) {
      console.info(
        `[youtube-breaker] closed (recovered after ${state.consecutiveFailures} failures)`,
      );
    }
    state.phase = "closed";
    state.consecutiveFailures = 0;
    state.openUntilMs = 0;
    return;
  }

  // Per-video restrictions (deleted, private, age-gated) do not mean YouTube
  // itself is blocked globally.
  if (kind && YT_BREAKER_IGNORED_KINDS.has(kind)) {
    return;
  }

  state.consecutiveFailures += 1;
  if (state.phase === "half_open" || state.consecutiveFailures >= YT_BREAKER_THRESHOLD) {
    state.phase = "open";
    state.openUntilMs = nowMs + YT_BREAKER_COOLDOWN_MS;
    console.warn(
      `[youtube-breaker] opened (failures=${state.consecutiveFailures}, kind=${kind ?? "unknown"}, cooldown=${Math.round(YT_BREAKER_COOLDOWN_MS / 1000)}s)`,
    );
  }
}

export function resetYoutubeCircuitBreaker(reason = "manual"): void {
  const state = getYoutubeCircuitState();
  if (state.phase !== "closed" || state.consecutiveFailures > 0 || state.openUntilMs > 0) {
    console.info(`[youtube-breaker] reset (${reason})`);
  }
  state.phase = "closed";
  state.consecutiveFailures = 0;
  state.openUntilMs = 0;
}

export function getStreamStrategy(): StreamStrategy {
  const raw = (process.env.STREAM_STRATEGY ?? "").trim().toLowerCase();
  if (
    raw === "ytdlp-first" ||
    raw === "youtube-first" ||
    raw === "hedged" ||
    raw === "saavn-first"
  ) {
    return raw;
  }
  return DEFAULT_STREAM_STRATEGY;
}

/** Single shared instances — never recreate per request (reuse caches + Innertube). */
export const sources: {
  youtube: YouTubeSource;
  itunes: iTunesSource;
  saavn: SaavnSource;
  ytdlp: YtDlpSource;
} = {
  youtube: new YouTubeSource(),
  itunes: new iTunesSource(),
  saavn: new SaavnSource(),
  ytdlp: new YtDlpSource(),
};

/** Backends that can actually answer a stream resolution. */
export type StreamSource = StreamSourceId;

/** Result of resolving a playable stream, with which backend answered. */
export interface ResolvedStream {
  url: string;
  format: string;
  source: StreamSource;
  expiresSec: number;
  resolveMs?: number;
  cached?: boolean;
}

/** Default time budget for iTunes artwork enrichment on `/api/search` (ms). */
export const SEARCH_ENRICH_BUDGET_MS = 700;
/** Larger enrichment budget used for `/api/trending` hourly builds (ms). */
export const TRENDING_ENRICH_BUDGET_MS = 2_500;

export function getSearchEnrichBudgetMs(): number {
  const raw = process.env.SEARCH_ENRICH_BUDGET_MS;
  if (!raw) return SEARCH_ENRICH_BUDGET_MS;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : SEARCH_ENRICH_BUDGET_MS;
}

export interface SearchTracksOptions {
  enrichBudgetMs?: number;
  /** Called in the background once all straggler iTunes enrichments settle. */
  onEnriched?: (tracks: Track[]) => void;
}

/**
 * Searches YouTube and time-boxes iTunes artwork enrichment.
 *
 * WHY time-boxed: iTunes lookups are throttled to 2 concurrent requests, so a
 * 20-track cold search otherwise waits ~5-11s for artwork before responding.
 * Waiting at most `enrichBudgetMs` returns valid YouTube tracks promptly; any
 * stragglers finish in the background and trigger `onEnriched(full)` so the
 * cache upgrades for the next identical request without mutating sent objects.
 */
export async function searchTracks(
  q: string,
  limit?: number,
  opts?: SearchTracksOptions,
): Promise<Track[]> {
  const tracks = await sources.youtube.search(q, { limit });
  if (tracks.length === 0) return [];

  const budgetMs = opts?.enrichBudgetMs ?? getSearchEnrichBudgetMs();
  const snapshot: Track[] = new Array(tracks.length);
  for (let i = 0; i < tracks.length; i++) snapshot[i] = tracks[i];

  let timedOut = false;
  const enrichPromises = tracks.map((t, i) =>
    enrichFromItunes(t).then((enriched) => {
      if (!timedOut) snapshot[i] = enriched;
      return enriched;
    }),
  );

  const allDone = Promise.allSettled(enrichPromises);

  if (budgetMs <= 0) {
    timedOut = true;
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settledInTime = await Promise.race([
      allDone.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), budgetMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    timedOut = !settledInTime;
  }

  if (!timedOut) {
    return snapshot;
  }

  // Budget elapsed: attach background continuation to populate cache once
  // stragglers settle, swallowing all errors and never mutating `snapshot`.
  if (opts?.onEnriched) {
    const onEnriched = opts.onEnriched;
    void allDone
      .then((results) => {
        const full = results.map((r, i) =>
          r.status === "fulfilled" ? r.value : tracks[i],
        );
        onEnriched(full);
      })
      .catch(() => {
        // Background enrichment errors are non-fatal.
      });
  } else {
    void allDone.catch(() => undefined);
  }

  return snapshot;
}

/**
 * Resolves a playable stream for a track with automatic failover:
 *   yt-dlp (PRIMARY, keyless) → YouTube (youtubei.js matrix) → Saavn (only if
 *   healthy) → iTunes preview → on total failure → typed NO_SOURCE error.
 *
 * WHY yt-dlp is primary (BACKEND REBUILD): it can extract a real, proxied
 * googlevideo audio URL with zero API keys — the thing youtubei.js couldn't do
 * reliably (PO-Token). When the track already has a YouTube videoId we extract
 * directly (`getStream`); otherwise (Saavn/library tracks) we meta-search
 * (`resolveStreamFor`). An empty `url` from yt-dlp is a typed FAILURE that
 * triggers failover — never faked success.
 *
 * `quality` (plan §4.3) threads through to YouTube's format selection. Saavn sits
 * between as a true fallback but is gated behind its cheap `isAvailable()` probe
 * (cached 60s) — when the host is down (ENOTFOUND) we skip it without paying a
 * per-track network timeout, and the moment it flips healthy the four-source
 * failover re-activates with zero code changes. Failovers are console.warn'd so
 * fallback is visible in logs (§5.3).
 *
 * Streams are cached server-side (plan §4.4): a resolved URL is valid ~6h, so
 * re-resolving the same track+quality within the 4h TTL reuses the cached
 * /api/proxy URL instead of paying a full extraction + chooseFormat. Only genuinely
 * playable resolutions are cached — a failed/empty resolution is never stored
 * (would poison the window).
 */
function extractFailureInfo(
  err: unknown,
  fallbackKind: string,
): { kind: string; detail: string } {
  if (err && typeof err === "object") {
    const obj = err as { code?: unknown; message?: unknown };
    const kind = typeof obj.code === "string" && obj.code ? obj.code : fallbackKind;
    const rawMsg = typeof obj.message === "string" ? obj.message : "";
    return { kind, detail: sanitizeLogText(rawMsg, 200) };
  }
  return { kind: fallbackKind, detail: sanitizeLogText(String(err ?? ""), 200) };
}

function formatTrail(attempts: StreamAttempt[]): string {
  return attempts
    .map((a) => (a.kind ? `${a.source}:${a.outcome}(${a.kind})` : `${a.source}:${a.outcome}`))
    .join(" ");
}

interface EngineAttemptResult {
  resolved?: ResolvedStream;
  attempt: StreamAttempt;
}

async function tryYtDlp(
  track: Track,
  quality: "best" | "low",
  signal?: AbortSignal,
): Promise<EngineAttemptResult> {
  if (!isYtDlpBinaryAvailable()) {
    return {
      attempt: {
        source: "ytdlp",
        outcome: "skipped",
        ms: 0,
        kind: "binary_missing",
      },
    };
  }
  const t0 = Date.now();
  try {
    const yd =
      track.videoId && /^[A-Za-z0-9_-]{6,32}$/.test(track.videoId)
        ? await sources.ytdlp.getStream(track.videoId, { signal, quality })
        : await sources.ytdlp.resolveStreamFor(track, quality);
    const ms = Date.now() - t0;
    if (yd.url) {
      return {
        resolved: { ...yd, source: "ytdlp" },
        attempt: { source: "ytdlp", outcome: "ok", ms },
      };
    }
    return {
      attempt: {
        source: "ytdlp",
        outcome: "fail",
        ms,
        kind: yd.failure?.kind ?? "unknown",
        ...(yd.failure?.detail ? { detail: yd.failure.detail } : {}),
      },
    };
  } catch (err) {
    const ms = Date.now() - t0;
    const info = extractFailureInfo(err, "unknown");
    return { attempt: { source: "ytdlp", outcome: "fail", ms, ...info } };
  }
}

async function tryYoutube(track: Track, quality: "best" | "low"): Promise<EngineAttemptResult> {
  if (isYoutubeCircuitOpen()) {
    const remainingSec = Math.max(1, Math.ceil(getYoutubeCircuitRemainingMs() / 1000));
    return {
      attempt: {
        source: "youtube",
        outcome: "skipped",
        ms: 0,
        kind: "circuit_open",
        detail: `cooling down (${remainingSec}s left)`,
      },
    };
  }
  const t0 = Date.now();
  try {
    const yt = await sources.youtube.getStream(track.videoId || "", { quality });
    const ms = Date.now() - t0;
    // Defensive: only trust it if a real URL came back.
    if (yt.url) {
      recordYoutubeResult(true);
      return {
        resolved: { ...yt, source: "youtube" },
        attempt: { source: "youtube", outcome: "ok", ms },
      };
    }
    recordYoutubeResult(false, "STREAM_UNAVAILABLE");
    return {
      attempt: {
        source: "youtube",
        outcome: "fail",
        ms,
        kind: "STREAM_UNAVAILABLE",
        detail: "empty stream url",
      },
    };
  } catch (err) {
    const ms = Date.now() - t0;
    const info = extractFailureInfo(err, "STREAM_UNAVAILABLE");
    recordYoutubeResult(false, info.kind);
    return { attempt: { source: "youtube", outcome: "fail", ms, ...info } };
  }
}

async function trySaavn(track: Track, quality: "best" | "low"): Promise<EngineAttemptResult> {
  const t0 = Date.now();
  const available = await sources.saavn.isAvailable();
  if (!available) {
    return {
      attempt: {
        source: "saavn",
        outcome: "skipped",
        ms: Date.now() - t0,
      },
    };
  }
  try {
    // resolveStreamFor searches Saavn by the track's cleaned title/artist and
    // resolves the *Saavn* song id it finds — NOT the YouTube videoId (Bug #4).
    const sn = await sources.saavn.resolveStreamFor(track, quality);
    const ms = Date.now() - t0;
    if (sn.url) {
      return {
        resolved: { ...sn, source: "saavn" },
        attempt: { source: "saavn", outcome: "ok", ms },
      };
    }
    return {
      attempt: {
        source: "saavn",
        outcome: "fail",
        ms,
        kind: "STREAM_UNAVAILABLE",
        detail: "empty stream url",
      },
    };
  } catch (err) {
    const ms = Date.now() - t0;
    const info = extractFailureInfo(err, "STREAM_UNAVAILABLE");
    return { attempt: { source: "saavn", outcome: "fail", ms, ...info } };
  }
}

/**
 * Hedged race: start primary (`youtube`), wait `HEDGE_DELAY_MS`; if still pending,
 * start `ytdlp` in parallel. First real success wins, loser is cancelled/ignored
 * and recorded as `skipped(lost_race)`.
 */
async function resolveHedgedPrimary(
  track: Track,
  quality: "best" | "low",
  attempts: StreamAttempt[],
): Promise<ResolvedStream | undefined> {
  const priStart = Date.now();
  const pPrimary = tryYoutube(track, quality);

  const raceResult = await new Promise<
    { kind: "primary"; res: EngineAttemptResult } | { kind: "timeout" }
  >((resolve) => {
    const timer = setTimeout(() => resolve({ kind: "timeout" }), HEDGE_DELAY_MS);
    pPrimary.then((res) => {
      clearTimeout(timer);
      resolve({ kind: "primary", res });
    });
  });

  if (raceResult.kind === "primary") {
    attempts.push(raceResult.res.attempt);
    if (raceResult.res.resolved) return raceResult.res.resolved;
    const sec = await tryYtDlp(track, quality);
    attempts.push(sec.attempt);
    return sec.resolved;
  }

  // Primary did not finish within HEDGE_DELAY_MS; only hedge onto yt-dlp when present.
  if (!isYtDlpBinaryAvailable()) {
    const res = await pPrimary;
    attempts.push(res.attempt);
    attempts.push({
      source: "ytdlp",
      outcome: "skipped",
      ms: 0,
      kind: "binary_missing",
    });
    return res.resolved;
  }

  // Primary did not finish within HEDGE_DELAY_MS → start secondary in parallel.
  bumpCounter("hedgeStarted");
  const ac = new AbortController();
  const secStart = Date.now();
  const pSecondary = tryYtDlp(track, quality, ac.signal);

  return new Promise<ResolvedStream | undefined>((resolve) => {
    let winner: "youtube" | "ytdlp" | null = null;
    let priDone: EngineAttemptResult | null = null;
    let secDone: EngineAttemptResult | null = null;

    const finalizeFailIfBothDone = () => {
      if (winner || !priDone || !secDone) return;
      attempts.push(priDone.attempt, secDone.attempt);
      resolve(undefined);
    };

    pPrimary.then((res) => {
      priDone = res;
      if (winner) return;
      if (res.resolved) {
        winner = "youtube";
        ac.abort();
        attempts.push(res.attempt);
        if (secDone) {
          attempts.push(secDone.attempt);
        } else {
          attempts.push({
            source: "ytdlp",
            outcome: "skipped",
            ms: Date.now() - secStart,
            kind: "lost_race",
          });
        }
        resolve(res.resolved);
        return;
      }
      finalizeFailIfBothDone();
    });

    pSecondary.then((res) => {
      secDone = res;
      if (winner) return;
      if (res.resolved) {
        winner = "ytdlp";
        bumpCounter("hedgeWon");
        if (priDone) {
          attempts.push(priDone.attempt);
        } else {
          attempts.push({
            source: "youtube",
            outcome: "skipped",
            ms: Date.now() - priStart,
            kind: "lost_race",
          });
        }
        attempts.push(res.attempt);
        resolve(res.resolved);
        return;
      }
      finalizeFailIfBothDone();
    });
  });
}

export async function resolveStream(
  track: Track,
  opts?: { quality?: "best" | "low" },
): Promise<ResolvedStream> {
  const startMs = Date.now();
  const quality = opts?.quality ?? "best";
  const safeId = sanitizeLogText(track.videoId || track.id || "unknown", 64);

  // 4a) Cache hit → return the previously resolved /api/proxy URL immediately.
  // The cache key includes quality: 'best' and 'low' resolutions of the same
  // track are different payloads and must not collide (verifier finding).
  const cacheKey = streamCacheKey(track, quality);
  const cached = streamCache.get(cacheKey);
  if (cached) {
    const hit = parseCachedStream(cached);
    // Defensive: reuse only a well-formed entry — a corrupt/legacy JSON string
    // must not short-circuit failover (e.g. resolve again normally).
    if (hit && hit.url) {
      const totalMs = Date.now() - startMs;
      console.info(
        `[resolveStream] id=${safeId} served=${hit.source} cached=true ms=${totalMs} trail=${hit.source}:ok`,
      );
      recordResolution({
        served: hit.source,
        cached: true,
        ms: totalMs,
        attempts: [{ source: hit.source, outcome: "ok", ms: totalMs }],
      });
      return { ...hit, resolveMs: totalMs, cached: true };
    }
  }

  let isLeader = false;
  const resolved = await shareInflight(
    "resolveStream",
    cacheKey,
    async () => {
      isLeader = true;
      return resolveStreamLeader(track, quality, cacheKey, safeId, startMs);
    },
    { onJoin: () => bumpCounter("streamInflightJoins") },
  );

  if (!isLeader) {
    console.info(
      `[resolveStream] id=${safeId} served=${resolved.source} cached=false joined=true ms=${Date.now() - startMs}`,
    );
  }
  return resolved;
}

async function resolveStreamLeader(
  track: Track,
  quality: "best" | "low",
  cacheKey: string,
  safeId: string,
  startMs: number,
): Promise<ResolvedStream> {
  const attempts: StreamAttempt[] = [];
  let resolved: ResolvedStream | undefined;

  const strategy = getStreamStrategy();
  let saavnTried = false;

  if (strategy === "saavn-first") {
    saavnTried = true;
    const saavnRes = await trySaavn(track, quality);
    attempts.push(saavnRes.attempt);
    if (saavnRes.resolved) {
      resolved = saavnRes.resolved;
    } else {
      const ytRes = await tryYoutube(track, quality);
      attempts.push(ytRes.attempt);
      if (ytRes.resolved) {
        resolved = ytRes.resolved;
      } else if (isYtDlpBinaryAvailable()) {
        const ydRes = await tryYtDlp(track, quality);
        attempts.push(ydRes.attempt);
        if (ydRes.resolved) resolved = ydRes.resolved;
      } else {
        attempts.push({
          source: "ytdlp",
          outcome: "skipped",
          ms: 0,
          kind: "binary_missing",
        });
      }
    }
  } else if (strategy === "ytdlp-first") {
    const first = await tryYtDlp(track, quality);
    attempts.push(first.attempt);
    if (first.resolved) {
      resolved = first.resolved;
    } else {
      const second = await tryYoutube(track, quality);
      attempts.push(second.attempt);
      if (second.resolved) resolved = second.resolved;
    }
  } else if (strategy === "hedged") {
    resolved = await resolveHedgedPrimary(track, quality, attempts);
  } else {
    // Default (`youtube-first`, data-driven): youtubei.js primary → yt-dlp fallback.
    const first = await tryYoutube(track, quality);
    attempts.push(first.attempt);
    if (first.resolved) {
      resolved = first.resolved;
    } else {
      const second = await tryYtDlp(track, quality);
      attempts.push(second.attempt);
      if (second.resolved) resolved = second.resolved;
    }
  }

  // Saavn is a genuine middle fallback, but only attempted when its (cached 60s)
  // health probe says it is reachable — otherwise we'd block on a dead host for
  // every stream and make playback slower for zero benefit.
  if (!resolved && !saavnTried) {
    const saavnRes = await trySaavn(track, quality);
    attempts.push(saavnRes.attempt);
    if (saavnRes.resolved) resolved = saavnRes.resolved;
  }

  if (!resolved) {
    const t0 = Date.now();
    try {
      const it = await sources.itunes.resolvePreviewFor(track);
      const ms = Date.now() - t0;
      resolved = { ...it, source: "itunes" };
      attempts.push({ source: "itunes", outcome: "ok", ms });
    } catch (err) {
      const ms = Date.now() - t0;
      const info = extractFailureInfo(err, "NO_PREVIEW");
      attempts.push({ source: "itunes", outcome: "fail", ms, ...info });
    }
  }

  const totalMs = Date.now() - startMs;
  const trail = formatTrail(attempts);

  if (!resolved) {
    console.warn(
      `[resolveStream] id=${safeId} served=none cached=false ms=${totalMs} trail=${trail}`,
    );
    recordResolution({ served: "none", cached: false, ms: totalMs, attempts });
    const noSource: ServiceError = {
      ok: false,
      code: "NO_SOURCE",
      message: "Track unavailable — no stream source responded",
      source: "itunes",
      attempts,
    };
    throw noSource;
  }

  console.info(
    `[resolveStream] id=${safeId} served=${resolved.source} cached=false ms=${totalMs} trail=${trail}`,
  );
  recordResolution({ served: resolved.source, cached: false, ms: totalMs, attempts });

  // 4b) Cache the final playable /api/proxy URL (only when it's real + typed).
  // Guarded: a store/`set` failure must never discard a resolution that worked
  // (it would turn a playable URL into a spurious 503), per §4.4 "guard against
  // caching failures".
  //
  // The entry is bounded by the SOURCE'S OWN advertised life (`expiresSec`) as
  // well as the cache default — the advertised value is the more honest bound
  // for a single URL, and the cache clamps it so it can never extend an entry.
  //
  // The URL is tagged with `cacheKey` on the way out (and cached tagged, so a
  // hit returns the same shape) — that tag is what lets /api/proxy evict THIS
  // entry when the origin rejects the URL as stale. See buildProxyUrl.
  if (resolved.url && resolved.format) {
    resolved = {
      ...resolved,
      url: tagProxyUrl(resolved.url, cacheKey),
      resolveMs: totalMs,
      cached: false,
    };
    try {
      const advertisedMs = resolved.expiresSec > 0 ? resolved.expiresSec * 1000 : undefined;
      streamCache.set(cacheKey, serializeCachedStream(resolved), advertisedMs);
    } catch (err) {
      console.warn(`[resolveStream] cache write failed for id=${safeId} (${sanitizeLogText((err as Error)?.message ?? String(err), 120)}) — streaming uncached`);
    }
  }
  return { ...resolved, resolveMs: totalMs, cached: false };
}

/**
 * Appends the stream-cache key to an /api/proxy URL as `ck`, so a URL that dies
 * at the origin can be traced back to the exact cache entry that handed it out.
 *
 * WHY here and not in each source: the key is a resolver concept (it composes
 * the track id with the quality), so the resolver is the only layer that knows
 * it. Sources keep building plain proxy URLs; the tag is added once, centrally.
 * Idempotent — an already-tagged URL is returned unchanged, so re-caching a
 * cache hit cannot stack duplicate params.
 */
function tagProxyUrl(proxyUrl: string, cacheKey: string): string {
  if (!proxyUrl.startsWith("/api/proxy") || proxyUrl.includes("&ck=")) return proxyUrl;
  // The key is a plain `stream:<id>:<quality>` string, but it still gets encoded
  // so a track id containing '&' or '#' can never split the query string.
  return `${proxyUrl}&ck=${encodeURIComponent(cacheKey)}`;
}

/**
 * Drops a cached stream resolution by its proxy-URL tag.
 *
 * WHY this is exported: /api/proxy is the only place that observes an origin
 * rejecting a URL (403/410) for a link we previously handed out as playable.
 * When that happens the cached entry is known-dead, so evicting it here makes
 * the very next play re-resolve from scratch instead of replaying the corpse.
 * Unknown/absent keys are a no-op — eviction must never be able to throw into
 * the proxy's response path.
 */
export function invalidateStreamByTag(tag: string): boolean {
  if (!tag) return false;
  try {
    return streamCache.delete(tag);
  } catch {
    return false;
  }
}

/**
 * Cache key for a resolved stream. Namespaced by 'stream:' and the track's
 * stable id (`yt:<videoId>` etc.), PLUS the requested quality so a 'best' and a
 * 'low' resolution of the same track never collide in the shared cache (they
 * are different payloads — same track, different format choice).
 */
function streamCacheKey(track: Track, quality: "best" | "low"): string {
  return `stream:${track.id}:${quality}`;
}

/**
 * Serializes a resolved stream into the string value stored in streamCache.
 *
 * WHY JSON-as-string: the shared cache (src/lib/server/cache.ts) is typed
 * TTLCache<string> — we encode the full { url, format, source, expiresSec }
 * so a cache hit can reconstruct a *typed* ResolvedStream without re-resolving.
 */
function serializeCachedStream(r: ResolvedStream): string {
  return JSON.stringify({ ...r });
}

/** Safely parses a cached stream string; returns undefined when malformed. */
function parseCachedStream(raw: string): ResolvedStream | undefined {
  try {
    const o = JSON.parse(raw) as Partial<ResolvedStream>;
    if (typeof o.url === "string" && o.url && typeof o.format === "string") {
      return {
        url: o.url,
        format: o.format,
        source:
          o.source === "youtube" || o.source === "saavn" || o.source === "ytdlp"
            ? o.source
            : "itunes",
        expiresSec: typeof o.expiresSec === "number" ? o.expiresSec : 3600,
      };
    }
  } catch {
    // A corrupt entry is treated as a miss — fall through to a fresh resolve.
  }
  return undefined;
}

/**
 * Returns similar tracks for radio autoplay (plan §3.6 / §4.1), best-effort:
 *   1) YouTube's native "related" feed for the video; any real result wins.
 *   2) Fallback: a YouTube search for the artist (or title), minus the given
 *      video itself, so we always have *other* tracks to queue.
 *   3) Final fallback: [] when nothing resolves — never throw (cheap; no iTunes
 *      enrichment here, per plan).
 */
export async function getRelatedTracks(
  videoId: string,
  title?: string,
  artist?: string,
  limit?: number,
): Promise<Track[]> {
  const cap = clampPositive(limit);

  // 1) Native related feed. getRelated never throws (source returns [] on
  //    failure), but guard its result defensively and drop the seed video.
  try {
    const related = await sources.youtube.getRelated(videoId);
    const others = related.filter((t) => t.videoId !== videoId);
    if (others.length >= 1) return others.slice(0, cap);
  } catch {
    // Belts and braces: a non-conforming throw still means "use the fallback".
  }

  // 2) Search fallback keyed on the artist (preferred) then the title.
  const query = artist?.trim?.() || title?.trim?.();
  if (query) {
    try {
      const results = await sources.youtube.search(query, { limit: cap });
      const strictFiltered = filterSongCandidates(results, "", loadSearchFilterConfig()).kept;
      const others = strictFiltered.filter((t) => t.videoId !== videoId);
      if (others.length >= 1) return others.slice(0, cap);
    } catch {
      // Search failed too — fall through to the empty result.
    }
  }

  // 3) No radio material available.
  return [];
}

/** Coerces undefined/zero/garbage limits to a sane positive integer default. */
function clampPositive(limit?: number): number {
  const n = Math.floor(Number(limit ?? 15));
  return Number.isFinite(n) && n > 0 ? n : 15;
}

/**
 * Returns a map of source id → availability boolean, probed in parallel.
 *
 * WHY: the API /health or debugging surfaces want one snapshot of all backends
 * without a slow serial probe. allSettled keeps one dead backend (Saavn) from
 * failing the whole report.
 */
export async function sourceHealth(): Promise<Record<string, boolean>> {
  const [youtube, itunes, saavn, ytdlp] = await Promise.allSettled([
    sources.youtube.isAvailable(),
    sources.itunes.isAvailable(),
    sources.saavn.isAvailable(),
    sources.ytdlp.isAvailable(),
  ]);
  const ytUp = youtube.status === "fulfilled" ? youtube.value : false;
  if (ytUp && isYoutubeCircuitOpen()) {
    resetYoutubeCircuitBreaker("health_check");
  }
  return {
    youtube: ytUp,
    itunes: itunes.status === "fulfilled" ? itunes.value : false,
    saavn: saavn.status === "fulfilled" ? saavn.value : false,
    ytdlp: ytdlp.status === "fulfilled" ? ytdlp.value : false,
  };
}

export interface SourceProbeResult {
  status: "up" | "down";
  latencyMs: number;
  detail?: string;
}

const HEALTH_PROBE_TIMEOUT_MS = 8_000;

async function probeSource(
  fn: () => Promise<boolean>,
): Promise<SourceProbeResult> {
  const startMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const up = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("probe timed out")), HEALTH_PROBE_TIMEOUT_MS);
      }),
    ]);
    const latencyMs = Date.now() - startMs;
    return up
      ? { status: "up", latencyMs }
      : { status: "down", latencyMs, detail: "source unavailable" };
  } catch (err) {
    const latencyMs = Date.now() - startMs;
    const msg = err instanceof Error ? err.message : "probe failed";
    return { status: "down", latencyMs, detail: sanitizeLogText(msg, 120) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Probes all four stream sources in parallel with an ~8s per-probe timeout.
 * Never throws; intended for `/api/health?deep=1`.
 */
export async function sourceHealthDetailed(): Promise<
  Record<StreamSourceId, SourceProbeResult>
> {
  const [ytdlp, youtube, saavn, itunes] = await Promise.all([
    probeSource(() => sources.ytdlp.isAvailable()),
    probeSource(() => sources.youtube.isAvailable()),
    probeSource(() => sources.saavn.isAvailable()),
    probeSource(() => sources.itunes.isAvailable()),
  ]);
  if (youtube.status === "up" && isYoutubeCircuitOpen()) {
    resetYoutubeCircuitBreaker("health_check");
  }
  return { ytdlp, youtube, saavn, itunes };
}
