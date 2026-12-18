/**
 * yt-dlp-based extraction engine — an independent audio source.
 *
 * WHY it exists: the app's primary stream path (YouTube via youtubei.js) is
 * PO-Token blocked in this environment, and the Saavn fallback host is down.
 * yt-dlp is a keyless standalone binary (`bin/yt-dlp.exe`) that can both search
 * YouTube and, crucially, produce a real googlevideo.com audio URL (verified —
 * `--simulate -g` returns a live streaming URL the proxy can Range-serve).
 * This module wraps that binary as a first-class source so the app has a
 * third, demonstrably-working audio backend.
 *
 * SECURITY MODEL (the invariants that matter most):
 *   - yt-dlp NEVER receives free-form user text as a URL. We only ever build
 *     `https://www.youtube.com/watch?v={videoId}` where videoId is validated
 *     against a strict YouTube-id charset. The search QUERY is passed as a
 *     single argv element via execFile (no shell), and prefixed with `ytsearch1:` so
 *     it can only ever be interpreted as a search term, never as option text.
 *   - The extracted streaming URL is validated to be `https://` before it is
 *     trusted; anything else is dropped as a failure.
 *   - The browser never sees a googlevideo URL. getStream/resolveStreamFor
 *     route through buildProxyUrl → `/api/proxy` (same-origin, SSRF-safe,
 *     Range→206). The raw URL is transient and never persisted.
 *
 * NOTE on type unions: this source is intentionally NOT a `MusicSource` from
 * sources/types.ts, because that interface's `source`/`id` unions only accept
 * 'youtube' | 'saavn' | 'itunes'. Adding 'ytdlp' would require editing shared
 * files owned by other teammates. Instead this exposes the same SHAPE
 * (search/getStream/resolveStreamFor/health) with its own result types where
 * `source: 'ytdlp'`.
 */

import {
  isYtDlpBinaryAvailable,
  runYtDlp,
  sanitizeLogText,
  type SpawnResult,
} from "@/lib/server/spawn";
import { healthCache, TTLCache } from "@/lib/server/cache";
import { buildProxyUrl } from "@/lib/server/http";
import { shareInflight } from "@/lib/server/inflight";
import { pickBestScoredCandidate } from "@/lib/server/match";
import { bumpCounter } from "@/lib/server/telemetry";
import { cleanTitle, cleanArtist } from "@/lib/server/text";
import type { Track } from "@/lib/types";

/** Concurrency cap for yt-dlp spawns. yt-dlp is heavy (Python runtime); running
 *  more than two at once is wasteful and risks being rate-limited by YouTube. */
const CONCURRENCY = 2;

/** Extraction wall-clock cap; `-g` and search are quick when the network is up. */
const SPAWN_TIMEOUT_MS = 60_000;
/** Search runs are light; a shorter cap fails over faster on a bad network. */
const SEARCH_TIMEOUT_MS = 30_000;

/** How long a resolved raw googlevideo URL is cached before re-spawning. */
const URL_TTL_MS = 20 * 60 * 1000;

/** youtube URL the app constructs; watch?v={videoId}. */
const YT_WATCH_PREFIX = "https://www.youtube.com/watch?v=";

/** MIME chosen by default when neither query mime nor itag identifies MP4/AAC. */
const MIME_WEBM = "audio/webm";
/** MIME for AAC/m4a formats (itag 139/140/141). */
const MIME_MP4 = "audio/mp4";

const ITAG_MIME_MAP: Record<string, string> = {
  "139": MIME_MP4,
  "140": MIME_MP4,
  "141": MIME_MP4,
  "249": MIME_WEBM,
  "250": MIME_WEBM,
  "251": MIME_WEBM,
};

/** Best-tier format selector (unchanged default). */
export const YTDLP_FORMAT_BEST = "bestaudio/best";

/**
 * Low-tier ("Data saver") format selector: smallest direct HTTPS audio format,
 * falling back cleanly if no low progressive format is available.
 *
 * Empirical evidence (`bin\yt-dlp.exe -F` & `-g` across 5 varied videos:
 * jNQXAC9IVRw, dQw4w9WgXcQ, kJQP7kiw5Fk, fJ9rUzIMcZQ, 4NRXx6U8ABQ):
 *   - Every tested video lists progressive m3u8 audio (itags 233/234) alongside
 *     direct HTTPS audio streams (itags 139 m4a ~49k, 249/250 webm ~47-68k,
 *     140 m4a ~130k, 251 webm ~106-133k).
 *   - Restricting `[protocol=https]` skips m3u8/DASH manifest URLs (unplayable as
 *     direct byte-ranged audio in `<audio>`) and consistently selects direct HTTPS
 *     itag 139 (`mime=audio/mp4`) across all 5 test videos.
 */
export const YTDLP_FORMAT_LOW =
  "worstaudio[protocol=https]/bestaudio[protocol=https]/best[protocol=https]/bestaudio/best";

/**
 * Derives an audio/* MIME type from a resolved googlevideo URL:
 *   1. Explicit `mime` query parameter (accepts `audio/*` only, parameters stripped).
 *   2. YouTube `itag` query map (139/140/141 -> audio/mp4; 249/250/251 -> audio/webm).
 *   3. Fallback `audio/webm`.
 */
export function inferAudioMimeFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const qpMime = (parsed.searchParams.get("mime") ?? "").trim().toLowerCase();
    if (qpMime.startsWith("audio/")) {
      const baseMime = qpMime.split(";")[0]?.trim();
      if (baseMime) return baseMime;
    }
    const itag = parsed.searchParams.get("itag") ?? "";
    if (itag && ITAG_MIME_MAP[itag]) {
      return ITAG_MIME_MAP[itag];
    }
  } catch {
    // Unparseable URL — fall back safely to audio/webm.
  }
  return MIME_WEBM;
}

/** Approx validity of a googlevideo streaming URL (mirrors other sources). */
const EXPIRES_SEC = 6 * 3600;

/**
 * A minimal promise-semaphore. WHY: copying the pattern from throttle.ts (which
 * does not export its private Semaphore) lets us cap concurrent yt-dlp spawns
 * independently of the iTunes throttle.
 */
interface SemaphoreWaiter {
  wake: (acquired: boolean) => void;
  cancel?: () => void;
}

class Semaphore {
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.active < CONCURRENCY) {
      this.active++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: SemaphoreWaiter = { wake: resolve };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            resolve(false);
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cancel = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(waiter);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next.cancel?.();
      // Hand the counted slot directly to the next waiter without decrementing
      // `active`, preventing concurrent arrivals from exceeding CONCURRENCY.
      next.wake(true);
      return;
    }
    this.active--;
  }
}

const YTDLP_STATE_KEY = "__sonic_ytdlp_state_v1__";

interface YtDlpGlobalState {
  slot: Semaphore;
  urlCache: TTLCache<string>;
}

function getYtDlpState(): YtDlpGlobalState {
  const g = globalThis as Record<string, unknown>;
  const existing = g[YTDLP_STATE_KEY] as YtDlpGlobalState | undefined;
  if (existing?.slot && existing?.urlCache) return existing;
  const fresh: YtDlpGlobalState = {
    slot: new Semaphore(),
    urlCache: new TTLCache<string>(URL_TTL_MS, 512),
  };
  g[YTDLP_STATE_KEY] = fresh;
  return fresh;
}

/**
 * A strict YouTube video-id validator. YouTube ids are alphanumeric plus `-`
 * and `_`, 6–24 chars. Requiring only this charset guarantees any id we
 * interpolate into a watch URL can never smuggle in URL metacharacters or
 * option tokens — the core of the "only youtube URLs we construct" rule.
 */
function isSafeVideoId(videoId: string): boolean {
  return /^[A-Za-z0-9_-]{6,32}$/.test(videoId);
}

/** Validates that an extracted streaming URL is https (never http/data/js). */
function isHttpsUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

/** Builds a streaming URL string from a validated, https-extracted URL. */
function rawStreamUrl(videoId: string): string {
  return `${YT_WATCH_PREFIX}${videoId}`;
}

/** Classified failure categories for yt-dlp invocations. */
export type YtDlpFailureKind =
  | "binary_missing"
  | "binary_blocked"
  | "timeout"
  | "bot_check"
  | "js_runtime"
  | "format_unavailable"
  | "video_unavailable"
  | "network"
  | "unknown";

/** Structured failure detail attached to empty-url YtDlpSource results. */
export interface YtDlpFailure {
  kind: YtDlpFailureKind;
  exitCode: number | null;
  timedOut: boolean;
  detail: string;
}

/** YouTube anti-bot / sign-in challenge messages. */
const RE_BOT_CHECK =
  /Sign in to confirm you.?re not a bot|confirm you are not a bot|use --cookies|cookies-from-browser/i;
/** Missing JS runtime or unsolved player JS challenge warnings/errors. */
const RE_JS_RUNTIME =
  /No supported JavaScript runtime|JS challenge|signature solving failed|n challenge solving failed/i;
/** Requested format absent on the video. */
const RE_FORMAT_UNAVAILABLE =
  /Requested format is not available|No video formats found/i;
/** Video removed, private, age-gated, or region/member restricted. */
const RE_VIDEO_UNAVAILABLE =
  /Video unavailable|Private video|This video has been removed|age-restricted|members-only|Premieres in/i;
/** Transport, DNS, TLS, or upstream 5xx/429 failures. */
const RE_NETWORK =
  /Unable to download|NameResolutionError|getaddrinfo|timed out|ConnectionResetError|ConnectionError|RemoteDisconnected|Network is unreachable|SSL|HTTP Error 5\d\d|HTTP Error 429/i;

/** Picks the first informative stderr line, sanitized and capped at 200 chars. */
function firstMeaningfulStderrLine(stderr: string, fallback: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const picked =
    lines.find((line) => /^ERROR:/i.test(line)) ??
    lines.find((line) => /^WARNING:/i.test(line)) ??
    lines.find((line) => !line.startsWith("[debug]")) ??
    lines[0] ??
    fallback;
  return sanitizeLogText(picked, 200) || sanitizeLogText(fallback, 200);
}

/** Classifies a failed yt-dlp SpawnResult from spawnError, timeout, and stderr. */
export function classifyYtDlpFailure(
  spawn: SpawnResult,
  fallbackDetail?: string,
): YtDlpFailure {
  const fallback =
    fallbackDetail ??
    (spawn.spawnError ? `spawn error ${spawn.spawnError}` : `exit code ${spawn.code}`);
  const detail = firstMeaningfulStderrLine(spawn.stderr, fallback);

  let kind: YtDlpFailureKind = "unknown";
  if (spawn.timedOut) {
    kind = "timeout";
  } else if (spawn.spawnError === "ENOENT") {
    kind = "binary_missing";
  } else if (spawn.spawnError === "EACCES" || spawn.spawnError === "EPERM") {
    kind = "binary_blocked";
  } else if (RE_BOT_CHECK.test(spawn.stderr)) {
    kind = "bot_check";
  } else if (RE_JS_RUNTIME.test(spawn.stderr)) {
    kind = "js_runtime";
  } else if (RE_FORMAT_UNAVAILABLE.test(spawn.stderr)) {
    kind = "format_unavailable";
  } else if (RE_VIDEO_UNAVAILABLE.test(spawn.stderr)) {
    kind = "video_unavailable";
  } else if (RE_NETWORK.test(spawn.stderr)) {
    kind = "network";
  }

  return {
    kind,
    exitCode: spawn.code,
    timedOut: spawn.timedOut,
    detail,
  };
}

/** Result of a yt-dlp search (metadata only, no stream yet). */
export interface YtDlpSearchResult {
  videoId: string;
  title: string;
  artist: string;
  /** Duration in seconds, 0 when unknown. */
  duration: number;
}

/** A resolved stream from this engine. `url` empty ⇔ extraction FAILED. */
export interface YtDlpStreamResult {
  url: string;
  format: string;
  expiresSec: number;
  source: "ytdlp";
  failure?: YtDlpFailure;
}

/** The meta-search + stream resolution result (the full resolveStreamFor shape). */
export interface YtDlpResolved {
  url: string;
  format: string;
  expiresSec: number;
  source: "ytdlp";
  videoId: string;
  title?: string;
  artist?: string;
  durationSeconds?: number;
  failure?: YtDlpFailure;
}

/** Raw shape yt-dlp emits; only the fields we read are typed. */
interface YtDlpMeta {
  id?: string;
  title?: string;
  channel?: string;
  uploader?: string;
  duration?: number;
  entries?: YtDlpMeta[];
}

export class YtDlpSource {
  readonly source = "ytdlp" as const;

  /**
   * Runs one yt-dlp invocation under the concurrency semaphore.
   * WHY indirection: every spawn (search or extract) shares the same semaphore
   * + timeout handling, so concurrency stays at 2 across the whole engine.
   * Never throws for normal failures — returns the raw SpawnResult.
   */
  private async run(args: string[], timeoutMs: number, signal?: AbortSignal) {
    const { slot } = getYtDlpState();
    const acquired = await slot.acquire(signal);
    if (!acquired) {
      return {
        stdout: "",
        stderr: "yt-dlp aborted",
        code: null,
        timedOut: false,
        spawnError: "ABORT_ERR",
      };
    }
    try {
      if (signal?.aborted) {
        return {
          stdout: "",
          stderr: "yt-dlp aborted",
          code: null,
          timedOut: false,
          spawnError: "ABORT_ERR",
        };
      }
      bumpCounter("ytdlpSpawns");
      return await runYtDlp({ args, timeoutMs, signal });
    } finally {
      slot.release();
    }
  }

  /**
   * Best-effort search: resolves the top `ytsearch1` hit into video metadata.
   *
   * WHY `ytsearch1:` prefix + `--no-playlist` + `--dump-single-json`: this is
   * yt-dlp's canonical "give me the single best hit as JSON" idiom. We then
   * read the first playlist `entry` (ytsearch always wraps results in an
   * entries array, even with --dump-single-json). Any hard failure (network,
   * no hit, bot-wall) returns null so callers fail over — never throw.
   *
   * The search QUERY is user/music-controlled text, so it must be an argv
   * element (execFile, no shell) AND prefixed with `ytsearch1:` so it is only
   * ever interpreted as a search term — the injection-safe boundary lives in
   * spawn.ts and here.
   */
  async searchTrack(query: string): Promise<YtDlpSearchResult | null> {
    const res = await this.searchTrackDetailed(query, 1);
    return res.hits[0] ?? null;
  }

  private async searchTrackDetailed(
    query: string,
    limit = 1,
  ): Promise<{ hits: YtDlpSearchResult[]; failure?: YtDlpFailure }> {
    const safeQuery = String(query).trim();
    if (!safeQuery) {
      return {
        hits: [],
        failure: { kind: "unknown", exitCode: null, timedOut: false, detail: "empty search query" },
      };
    }

    if (!isYtDlpBinaryAvailable()) {
      return {
        hits: [],
        failure: {
          kind: "binary_missing",
          exitCode: null,
          timedOut: false,
          detail: "yt-dlp binary not found",
        },
      };
    }

    const startMs = Date.now();
    const spawn = await this.run(
      [
        `ytsearch${limit}:${safeQuery}`,
        "--dump-single-json",
        "--no-playlist",
        "--skip-download",
        "--no-cache-dir",
        "--no-warnings",
        "--simulate",
      ],
      SEARCH_TIMEOUT_MS,
    );
    const elapsed = Date.now() - startMs;

    if (spawn.code !== 0 || spawn.timedOut || !spawn.stdout.trim()) {
      const failure = classifyYtDlpFailure(spawn, "empty search output");
      console.warn(
        `[ytdlp] search failed kind=${failure.kind} exit=${failure.exitCode} ms=${elapsed} detail=${failure.detail}`,
      );
      return { hits: [], failure };
    }

    const hits = this.parseSearchJsonList(spawn.stdout);
    if (hits.length === 0) {
      const failure = classifyYtDlpFailure(spawn, "no usable search entries");
      console.warn(
        `[ytdlp] search failed kind=${failure.kind} exit=${failure.exitCode} ms=${elapsed} detail=${failure.detail}`,
      );
      return { hits: [], failure };
    }
    return { hits };
  }

  /** Parses `--dump-single-json` output into the first search hit, or null. */
  private parseSearchJson(stdout: string): YtDlpSearchResult | null {
    return this.parseSearchJsonList(stdout)[0] ?? null;
  }

  /** Parses `--dump-single-json` output into normalized search hits. */
  private parseSearchJsonList(stdout: string): YtDlpSearchResult[] {
    try {
      const root = JSON.parse(stdout) as YtDlpMeta;
      const rawEntries = Array.isArray(root.entries) ? root.entries : [root];
      const out: YtDlpSearchResult[] = [];
      for (const entry of rawEntries) {
        const videoId = entry?.id;
        if (!videoId || !isSafeVideoId(videoId)) continue;
        out.push({
          videoId,
          title: entry.title ?? "",
          artist: entry.uploader ?? entry.channel ?? "Unknown",
          duration:
            typeof entry.duration === "number" && Number.isFinite(entry.duration)
              ? Math.max(0, Math.round(entry.duration))
              : 0,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Resolves a playable (proxied) audio URL for a YouTube videoId.
   *
   * WHY `-f "bestaudio/best" -g --skip-download --simulate`: `-g` makes
   * yt-dlp print the direct streaming URL and exit, without downloading. This
   * returns a **raw googlevideo.com URL** which must NEVER reach the browser;
   * we immediately route it through buildProxyUrl → /api/proxy.
   *
   * EMPTY-URL = FAILURE: when yt-dlp extracted nothing (bot-wall, geo-block,
   * missing JS runtime), stdout is empty. We return a typed result with an
   * empty `url` and `source: 'ytdlp'` so the caller can distinguish "engine
   * answered but produced nothing" from "engine crashed", and fail over.
   */
  async getStream(
    videoId: string,
    opts?: { signal?: AbortSignal; quality?: "best" | "low" },
  ): Promise<YtDlpStreamResult> {
    const quality = opts?.quality ?? "best";
    // Reject anything that isn't a real youtube id BEFORE reaching yt-dlp.
    if (!isSafeVideoId(videoId)) {
      const failure: YtDlpFailure = {
        kind: "unknown",
        exitCode: null,
        timedOut: false,
        detail: "invalid videoId",
      };
      console.warn(
        `[ytdlp] extract failed id=invalid kind=${failure.kind} exit=null ms=0 detail=${failure.detail}`,
      );
      return { url: "", format: "", expiresSec: 0, source: "ytdlp", failure };
    }

    if (opts?.signal?.aborted) {
      return {
        url: "",
        format: "",
        expiresSec: 0,
        source: "ytdlp",
        failure: { kind: "unknown", exitCode: null, timedOut: false, detail: "aborted" },
      };
    }

    if (!isYtDlpBinaryAvailable()) {
      return {
        url: "",
        format: "",
        expiresSec: 0,
        source: "ytdlp",
        failure: {
          kind: "binary_missing",
          exitCode: null,
          timedOut: false,
          detail: "yt-dlp binary not found",
        },
      };
    }

    const { urlCache } = getYtDlpState();
    const cacheKey = `${videoId}:${quality}`;

    // Cache hit → reuse the previously extracted raw URL for this quality tier.
    const cached = urlCache.get(cacheKey);
    if (cached) return this.proxyResult(cached);

    return shareInflight(
      "ytdlp:getStream",
      cacheKey,
      async () => {
        const recheck = urlCache.get(cacheKey);
        if (recheck) return this.proxyResult(recheck);

        const formatSelector =
          quality === "low" ? YTDLP_FORMAT_LOW : YTDLP_FORMAT_BEST;
        const startMs = Date.now();
        const spawn = await this.run(
          [
            "-f",
            formatSelector,
            "-g",
            rawStreamUrl(videoId),
            "--skip-download",
            "--no-playlist",
            "--no-cache-dir",
            "--simulate",
          ],
          SPAWN_TIMEOUT_MS,
          opts?.signal,
        );
        const elapsed = Date.now() - startMs;

        if (spawn.spawnError === "ABORT_ERR") {
          return {
            url: "",
            format: "",
            expiresSec: 0,
            source: "ytdlp",
            failure: { kind: "unknown", exitCode: null, timedOut: false, detail: "aborted" },
          };
        }

        if (spawn.timedOut || spawn.code !== 0) {
          const failure = classifyYtDlpFailure(spawn);
          console.warn(
            `[ytdlp] extract failed id=${videoId} kind=${failure.kind} exit=${failure.exitCode} ms=${elapsed} detail=${failure.detail}`,
          );
          return { url: "", format: "", expiresSec: 0, source: "ytdlp", failure };
        }

        // `-g` prints exactly one line: the streaming URL. Take the first non-empty
        // https line and discard everything else (stderr noise is already separated).
        const rawUrl = this.firstHttpsLine(spawn.stdout);
        if (!rawUrl) {
          const failure = classifyYtDlpFailure(spawn, "no https stream URL in stdout");
          console.warn(
            `[ytdlp] extract failed id=${videoId} kind=${failure.kind} exit=${failure.exitCode} ms=${elapsed} detail=${failure.detail}`,
          );
          return { url: "", format: "", expiresSec: 0, source: "ytdlp", failure };
        }

        // Persist the raw URL keyed by videoId + quality so repeated requests
        // skip the spawn without mixing best and low tiers.
        urlCache.set(cacheKey, rawUrl);
        return this.proxyResult(rawUrl);
      },
      { onJoin: () => bumpCounter("streamInflightJoins") },
    );
  }

  /** Picks the first genuinely-https URL line from yt-dlp's stdout, or "". */
  private firstHttpsLine(stdout: string): string {
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && isHttpsUrl(trimmed)) return trimmed;
    }
    return "";
  }

  /** Wraps a raw streaming URL into a proxied, mime-typed result. */
  private proxyResult(rawUrl: string): YtDlpStreamResult {
    const format = inferAudioMimeFromUrl(rawUrl);
    return {
      url: buildProxyUrl(rawUrl, format),
      format,
      expiresSec: EXPIRES_SEC,
      source: "ytdlp",
    };
  }

  /**
   * Full resolve: clean the track, search yt-dlp, then extract the stream.
   *
   * WHY we re-use cleanTitle/cleanArtist (text.ts — imported, never edited):
   * the same cleaning that keeps Saavn/iTunes matching correct applies here,
   * so searching yt-dlp on "((official video))" clutter is avoided identically.
   *
   * Returns a resolved object; `url` empty ⇔ resolution failed (engine
   * produced nothing usable). Callers should treat an empty `url` as a typed
   * failure with `source: 'ytdlp'` and fail over.
   */
  async resolveStreamFor(
    track: Track,
    quality: "best" | "low" = "best",
  ): Promise<YtDlpResolved> {
    const title = cleanTitle(track.title || "");
    const artist = cleanArtist(track.artist || "");
    const query = `${title} ${artist}`.trim();
    if (!query) {
      return {
        url: "",
        format: "",
        expiresSec: 0,
        source: "ytdlp",
        videoId: "",
        failure: { kind: "unknown", exitCode: null, timedOut: false, detail: "empty track query" },
      };
    }

    const { hits, failure } = await this.searchTrackDetailed(query, 5);
    if (hits.length === 0) {
      return { url: "", format: "", expiresSec: 0, source: "ytdlp", videoId: "", failure };
    }

    const picked = pickBestScoredCandidate("ytdlp", track, hits, (h) => ({
      title: h.title,
      artist: h.artist,
      duration: h.duration,
    }));
    if (!picked) {
      return {
        url: "",
        format: "",
        expiresSec: 0,
        source: "ytdlp",
        videoId: "",
        failure: {
          kind: "unknown",
          exitCode: null,
          timedOut: false,
          detail: "no accepted ytdlp search match",
        },
      };
    }

    const hit = picked.item;
    const stream = await this.getStream(hit.videoId, { quality });
    return {
      url: stream.url,
      format: stream.format,
      expiresSec: stream.expiresSec,
      source: "ytdlp",
      videoId: hit.videoId,
      title: hit.title || undefined,
      artist: hit.artist || undefined,
      durationSeconds: hit.duration > 0 ? hit.duration : undefined,
      ...(stream.failure ? { failure: stream.failure } : {}),
    };
  }

  /**
   * Cheap liveness probe: a single flat-playlist 1-hit search, cached ~60s.
   * Mirrors the other sources' isAvailable pattern so deep health probes
   * complete well inside the 8s probe budget.
   */
  async isAvailable(): Promise<boolean> {
    if (!isYtDlpBinaryAvailable()) {
      healthCache.set("ytdlp", false);
      return false;
    }
    const cached = healthCache.get("ytdlp");
    if (cached !== undefined) return cached;

    const spawn = await this.run(
      [
        "ytsearch1:aa",
        "--flat-playlist",
        "--dump-single-json",
        "--no-playlist",
        "--skip-download",
        "--no-cache-dir",
        "--no-warnings",
        "--simulate",
      ],
      8_000,
    );
    const ok =
      spawn.code === 0 &&
      !spawn.timedOut &&
      spawn.stdout.trim().length > 0 &&
      this.parseSearchJson(spawn.stdout) !== null;
    healthCache.set("ytdlp", ok);
    return ok;
  }

  /**
   * Deep health check: runs one real yt-dlp stream extraction against the
   * stable public video jNQXAC9IVRw without using or populating urlCache.
   * Returns only `{ ok, kind?, ms }` — never the URL or video id.
   */
  async probeExtract(): Promise<{ ok: boolean; kind?: string; ms: number }> {
    if (!isYtDlpBinaryAvailable()) {
      return { ok: false, kind: "binary_missing", ms: 0 };
    }
    const startMs = Date.now();
    const spawn = await this.run(
      [
        "-f",
        "bestaudio/best",
        "-g",
        `${YT_WATCH_PREFIX}jNQXAC9IVRw`,
        "--skip-download",
        "--no-playlist",
        "--no-cache-dir",
        "--simulate",
      ],
      15_000,
    );
    const ms = Date.now() - startMs;
    if (spawn.timedOut || spawn.code !== 0) {
      const failure = classifyYtDlpFailure(spawn);
      return { ok: false, kind: failure.kind, ms };
    }
    const rawUrl = this.firstHttpsLine(spawn.stdout);
    if (!rawUrl) {
      const failure = classifyYtDlpFailure(spawn, "no https stream URL in stdout");
      return { ok: false, kind: failure.kind, ms };
    }
    return { ok: true, ms };
  }
}
