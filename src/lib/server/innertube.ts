/**
 * Shared Innertube client singleton (youtubei.js).
 *
 * WHY a singleton: `Innertube.create()` is moderately expensive (it resolves
 * the YouTube player/config endpoints once). Creating it on every request
 * would add latency and load. We create it lazily on first use and reuse it
 * across requests in the dev/prod server process.
 *
 * CLIENT STRATEGY (verified Wave 4 / refactor, youtubei.js 18.3.0):
 *   - The SESSION stays on the WEB client because search, trending, related and
 *     health probes only parse correctly under WEB (the ANDROID_VR / IOS mobile
 *     search responses carry a SearchMobileHeader the library can't cast).
 *   - Streaming URL extraction OVERRIDES the client PER-REQUEST via a CLIENT
 *     MATRIX: `getBasicInfo(id, { client })` is called once per inner client in
 *     order until one returns a usable (non-empty, deciphered, https) audio URL.
 *     The plain WEB client returns formats with EMPTY `url` (PO-Token wall);
 *     the mobile-inner clients (IOS / ANDROID_VR) return non-empty, streamable
 *     audio URLs (verified: GET Range -> HTTP 206).
 *
 * SERVER-ONLY — never import this module from a client component.
 */
import { Innertube, ClientType, Log, ProtoUtils, Utils } from "youtubei.js";
import type { Innertube as InnertubeType } from "youtubei.js";

export type YtJsLogLevelName = "none" | "error" | "warning" | "info" | "debug";

export const DEFAULT_YTJS_LOG_LEVEL: YtJsLogLevelName = "error";

const LOG_LEVEL_MAP: Record<YtJsLogLevelName, number> = {
  none: Log.Level.NONE,
  error: Log.Level.ERROR,
  warning: Log.Level.WARNING,
  info: Log.Level.INFO,
  debug: Log.Level.DEBUG,
};

/** Maps `YTJS_LOG_LEVEL` (case-insensitive) to youtubei.js `Log.Level` value. */
export function resolveYoutubeLogLevel(raw?: string | null): {
  name: YtJsLogLevelName;
  level: number;
} {
  const clean = (raw ?? "").trim().toLowerCase();
  if (
    clean === "none" ||
    clean === "error" ||
    clean === "warning" ||
    clean === "info" ||
    clean === "debug"
  ) {
    return { name: clean, level: LOG_LEVEL_MAP[clean] };
  }
  return { name: DEFAULT_YTJS_LOG_LEVEL, level: LOG_LEVEL_MAP[DEFAULT_YTJS_LOG_LEVEL] };
}

/** Sets youtubei.js library verbosity once per route bundle load / session init. */
export function configureYoutubeLogLevel(
  env: Readonly<Record<string, string | undefined>> = process.env,
): YtJsLogLevelName {
  const resolved = resolveYoutubeLogLevel(env.YTJS_LOG_LEVEL);
  Log.setLevel(resolved.level);
  return resolved.name;
}

configureYoutubeLogLevel();

/**
 * InnerTube client used for the session-wide WEB browsing (search, related,
 * health). Kept on WEB: switching the whole session to a mobile client breaks
 * search parsing.
 */
const SESSION_CLIENT = ClientType.WEB;

/**
 * Ordered CLIENT MATRIX used for STREAMING lookups (getBasicInfo with
 * `{ client }`). We try each inner client in order until one hands back a
 * usable audio URL, falling through to the next on failure.
 *
 * ORDER & WHY (verified against youtubei.js 18.3.0's CLIENTS map):
 *   'ANDROID_VR' → NAME 'ANDROID_VR'; currently the strongest client against
 *                  PO-token / bot detection (mp4 139/140 + opus/webm 249/251).
 *   'ANDROID'    → NAME 'ANDROID'; strong mobile fallback.
 *   'IOS'        → NAME 'iOS'; secondary mobile fallback.
 *   'MWEB', 'TV', 'WEB' follow as further fallbacks.
 *
 * IMPORTANT: these strings are the CLIENTS KEYS accepted by `getBasicInfo`'s
 * `client` option, not the client NAMEs. The `'TV'` key resolves to the
 * TVHTML5 client (NAME 'TVHTML5'); `'IOS'` resolves to NAME 'iOS'. Passing
 * `'TVHTML5'` literally would fail youtubei.js's `SUPPORTED_CLIENTS` check and
 * throw ("Invalid client") — never use the NAME here.
 */
export type StreamClient =
  | "ANDROID_VR"
  | "TV"
  | "TV_SIMPLY"
  | "WEB_EMBEDDED"
  | "VISIONOS"
  | "ANDROID"
  | "IOS"
  | "MWEB"
  | "WEB";

export const streamClients: readonly StreamClient[] = [
  "ANDROID_VR",
  "TV",
  "TV_SIMPLY",
  "WEB_EMBEDDED",
  "VISIONOS",
  "ANDROID",
  "IOS",
  "MWEB",
  "WEB",
];

/** Major attempt groups preserving strict 1→9 order; each group gets fresh visitorData. */
export const STREAM_CLIENT_GROUPS: readonly (readonly StreamClient[])[] = [
  ["ANDROID_VR", "TV", "TV_SIMPLY"],
  ["WEB_EMBEDDED", "VISIONOS"],
  ["ANDROID", "IOS", "MWEB", "WEB"],
];

/** Default primary fallback client list used for optional safe proxy attempts. */
export const RETRY_STREAM_CLIENTS: readonly StreamClient[] = [
  "ANDROID_VR",
  "TV",
  "WEB_EMBEDDED",
];

/**
 * Default / proven-good streaming client (ANDROID_VR). Kept exported so callers
 * that just want "the client that works" (e.g. getTrackInfo metadata lookups)
 * don't have to iterate the whole matrix.
 */
export const STREAM_CLIENT = "ANDROID_VR";

export type YoutubeFailureKind =
  | "bot_check"
  | "po_token"
  | "http_403"
  | "empty_formats"
  | "timeout"
  | "video_unavailable"
  | "STREAM_UNAVAILABLE";

/** Classifies a youtubei.js error / playability message into a structured failure kind. */
export function classifyYoutubeError(raw: string): YoutubeFailureKind {
  const s = (raw ?? "").toLowerCase();
  if (/sign in to confirm|not a bot|login_required|bot detection|consent/.test(s)) {
    return "bot_check";
  }
  if (/po[_ -]?token|integrity/.test(s)) {
    return "po_token";
  }
  if (/\b403\b|forbidden/.test(s)) {
    return "http_403";
  }
  if (/timed out|timeout|aborted|aborterror/.test(s)) {
    return "timeout";
  }
  if (/video unavailable|private video|removed|age[- ]restricted|members[- ]only|unplayable/.test(s)) {
    return "video_unavailable";
  }
  if (/empty|no[_ ]usable|no[_ ]audio|no[_ ]formats|no[_ ]streaming|no[_ ]hls/.test(s)) {
    return "empty_formats";
  }
  return "STREAM_UNAVAILABLE";
}

function generateFreshVisitorData(): string {
  return ProtoUtils.encodeVisitorData(
    Utils.generateRandomString(11),
    Math.floor(Date.now() / 1000),
  );
}

/**
 * Builds `Innertube.create(...)` options from env vars, trimming whitespace so
 * blank values keep keyless operation (`session.logged_in = false`) while real
 * `YTM_COOKIE` / `YTM_VISITOR_DATA` flow into `Session` -> `HTTPClient` for
 * every `getBasicInfo(id, { client })` stream lookup (`VISIONOS` + matrix).
 * When `YTM_VISITOR_DATA` is absent or `forceFreshVisitorData` is true, mints
 * a fresh `visitor_data` token locally via `youtubei.js`.
 */
export function buildInnertubeCreateOptions(
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts?: { forceFreshVisitorData?: boolean; fetch?: typeof fetch },
): {
  client_type: ClientType;
  cookie?: string;
  visitor_data?: string;
  fetch?: typeof fetch;
} {
  const cookie = env.YTM_COOKIE?.trim();
  const envVisitorData = env.YTM_VISITOR_DATA?.trim();
  const visitorData = opts?.forceFreshVisitorData
    ? generateFreshVisitorData()
    : envVisitorData || undefined;
  return {
    // Keep the session on WEB so search/related/health parse correctly.
    client_type: SESSION_CLIENT,
    // Optional PO-Token / auth helpers; strictly optional for keyless use.
    ...(cookie ? { cookie } : {}),
    ...(visitorData ? { visitor_data: visitorData } : {}),
    ...(opts?.fetch ? { fetch: opts.fetch } : {}),
  };
}

const INNERTUBE_CACHE_KEY = "__sonic_innertube_session_v1__";

interface InnertubeGlobalSlot {
  cached: Promise<InnertubeType> | null;
}

function getInnertubeSlot(): InnertubeGlobalSlot {
  const g = globalThis as Record<string, unknown>;
  const existing = g[INNERTUBE_CACHE_KEY] as InnertubeGlobalSlot | undefined;
  if (existing && "cached" in existing) return existing;
  const fresh: InnertubeGlobalSlot = { cached: null };
  g[INNERTUBE_CACHE_KEY] = fresh;
  return fresh;
}

/** Clears the cached Innertube session (used when rotating visitorData). */
export function resetInnertubeSession(): void {
  getInnertubeSlot().cached = null;
}

/**
 * Returns the shared Innertube instance, creating it on first call.
 *
 * SINGLETON GUARANTEE: the `Innertube.create(...)` promise itself is memoized on
 * `globalThis`, so every route bundle reuses the same in-flight/resolved session
 * rather than paying the (expensive) player/config round-trips each time. On
 * failure the `.catch` clears the slot so a transient startup error does NOT
 * poison the process forever.
 */
export function getInnertube(): Promise<InnertubeType> {
  configureYoutubeLogLevel();
  const slot = getInnertubeSlot();
  if (!slot.cached) {
    slot.cached = Innertube.create(buildInnertubeCreateOptions()).catch((err: unknown) => {
      slot.cached = null;
      throw err;
    });
  }
  return slot.cached;
}

/**
 * Creates a one-off Innertube session with a freshly generated `visitor_data`
 * token (leaving the shared session intact unless the retry succeeds, or
 * promoting it on caller request). Useful when YouTube bot-checks a stale
 * visitor token on serverless IPs.
 */
export async function createFreshVisitorInnertube(opts?: {
  fetch?: typeof fetch;
}): Promise<InnertubeType> {
  configureYoutubeLogLevel();
  return Innertube.create(
    buildInnertubeCreateOptions(process.env, {
      forceFreshVisitorData: true,
      ...(opts?.fetch ? { fetch: opts.fetch } : {}),
    }),
  );
}

/** Promotes a fresh working Innertube session to the shared `globalThis` singleton. */
export function promoteInnertubeSession(instance: InnertubeType): void {
  getInnertubeSlot().cached = Promise.resolve(instance);
}

/**
 * Minimal structural shape we read off a returned VideoInfo when deciding
 * whether a client produced a usable stream, and when selecting a final audio
 * format. We deliberately avoid importing youtubei.js's `VideoInfo` type (it is
 * nested under `YT.*` and not a stable named export) — we only ever inspect
 * `streaming_data` format URLs and call `chooseFormat`, which the existing
 * getStream code already consumes loosely.
 */
export interface StreamingInfo {
  playability_status?: {
    status?: string;
    reason?: string;
  };
  streaming_data?: {
    hls_manifest_url?: string;
    formats?: Array<{ has_audio?: boolean; url?: string; signature_cipher?: string; signatureCipher?: string }>;
    adaptive_formats?: Array<{ has_audio?: boolean; url?: string; signature_cipher?: string; signatureCipher?: string }>;
  };
  /**
   * Format selector (youtubei.js `chooseFormat`). Typed to the subset of
   * FormatOptions getStream uses; the returned shape matches how getStream
   * reads `.url` and `mimeOf` reads `.mime_type`.
   */
  chooseFormat(options: {
    quality?: string;
    type?: "video" | "audio" | "video+audio";
  }): { url?: string; mime_type?: string };
}

/**
 * True when at least one audio format carries a non-empty, already-decoded
 * HTTPS URL. This is THE test that distinguishes a working client from the
 * PO-Token wall: the WEB client returns formats whose `url` is an empty string,
 * while the mobile-inner clients return deciphered, streamable URLs.
 */
function hasUsableAudioUrl(info: StreamingInfo): boolean {
  const all = info.streaming_data
    ? [
        ...(info.streaming_data.formats ?? []),
        ...(info.streaming_data.adaptive_formats ?? []),
      ]
    : [];
  return all.some(
    (f) =>
      f.has_audio &&
      typeof f.url === "string" &&
      f.url.startsWith("https://")
  );
}

export interface StreamingFormatAttempt {
  info: StreamingInfo | null;
  hls: { playlistUrl: string; format: string } | null;
  client: StreamClient | null;
  clientErrors: string[];
  primaryKind: YoutubeFailureKind;
}

function hasOnlySignatureCipher(info: StreamingInfo): boolean {
  const all = info.streaming_data
    ? [
        ...(info.streaming_data.formats ?? []),
        ...(info.streaming_data.adaptive_formats ?? []),
      ]
    : [];
  const audioFormats = all.filter((f) => f.has_audio);
  if (audioFormats.length === 0) return false;
  return audioFormats.every(
    (f) =>
      !(typeof f.url === "string" && f.url.startsWith("https://")) &&
      Boolean(f.signature_cipher || f.signatureCipher),
  );
}

function summarizePlayabilityFailure(info: StreamingInfo): {
  kind: YoutubeFailureKind;
  detail: string;
} {
  const status = info.playability_status?.status ?? "";
  const reason = info.playability_status?.reason ?? "";
  const combined = [status, reason].filter(Boolean).join(": ");
  if (combined && status !== "OK") {
    return { kind: classifyYoutubeError(combined), detail: combined.slice(0, 80) };
  }
  if (hasOnlySignatureCipher(info)) {
    return { kind: "empty_formats", detail: "signature_cipher_only" };
  }
  return { kind: "empty_formats", detail: "no_usable_audio_url" };
}

async function extractHlsFromManifestUrl(
  hlsUrl: string,
  quality: "best" | "low",
  fetchFn: typeof fetch = fetch,
): Promise<HlsAudioAttempt> {
  const res = await fetchFn(hlsUrl, { signal: AbortSignal.timeout(6_000) });
  if (!res.ok) {
    const kind = res.status === 403 ? "http_403" : classifyYoutubeError(`HTTP ${res.status}`);
    return {
      hit: null,
      kind,
      detail: `VISIONOS:http_${res.status}`,
    };
  }
  const master = await res.text();

  let uri234: string | null = null;
  let uri233: string | null = null;
  let fallbackUri: string | null = null;

  for (const line of master.split(/\r?\n/)) {
    if (!line.startsWith("#EXT-X-MEDIA:") || !line.includes("TYPE=AUDIO")) continue;
    const uriMatch = /URI="([^"]+)"/.exec(line);
    if (!uriMatch?.[1]?.startsWith("https://")) continue;
    const uri = uriMatch[1];
    if (!fallbackUri) fallbackUri = uri;
    if (line.includes('GROUP-ID="234"')) uri234 = uri;
    else if (line.includes('GROUP-ID="233"')) uri233 = uri;
  }

  const chosen =
    quality === "low"
      ? (uri233 ?? uri234 ?? fallbackUri)
      : (uri234 ?? uri233 ?? fallbackUri);

  if (!chosen) {
    return { hit: null, kind: "empty_formats", detail: "VISIONOS:no_hls_audio" };
  }
  return { hit: { playlistUrl: chosen, format: "audio/aac" } };
}

/**
 * Iterates the CLIENT MATRIX in strict caller-provided order (defaulting to
 * `ANDROID_VR` → `TV` → `TV_SIMPLY` → `WEB_EMBEDDED` → `VISIONOS` → `ANDROID` →
 * `IOS` → `MWEB` → `WEB`). Prefers direct HTTPS audio `url` formats over
 * signatureCipher-only responses; supports HLS audio playlists when `VISIONOS`
 * is reached in its slot.
 */
export async function tryGetStreamingFormats(
  videoId: string,
  opts?: {
    clients?: readonly StreamClient[];
    innertube?: InnertubeType;
    perClientTimeoutMs?: number;
    quality?: "best" | "low";
    fetchFn?: typeof fetch;
  },
): Promise<StreamingFormatAttempt> {
  const yt = opts?.innertube ?? (await getInnertube());
  const clients = opts?.clients ?? streamClients;
  const perClientTimeoutMs = opts?.perClientTimeoutMs ?? 5_000;
  const quality = opts?.quality ?? "best";
  const clientErrors: string[] = [];
  const kindCounts = new Map<YoutubeFailureKind, number>();

  const bumpKind = (kind: YoutubeFailureKind) => {
    kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  };

  for (const client of clients) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const info = (await Promise.race([
        yt.getBasicInfo(videoId, { client }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${client} getBasicInfo timed out`)),
            perClientTimeoutMs,
          );
        }),
      ])) as unknown as StreamingInfo;

      // Prefer direct HTTPS audio URLs whenever available.
      if (hasUsableAudioUrl(info)) {
        return {
          info,
          hls: null,
          client,
          clientErrors,
          primaryKind: "STREAM_UNAVAILABLE",
        };
      }

      // VISIONOS exposes full-length HLS audio playlists when direct URLs are absent.
      if (client === "VISIONOS") {
        const hlsUrl = info.streaming_data?.hls_manifest_url;
        if (typeof hlsUrl === "string" && hlsUrl.startsWith("https://")) {
          const hlsAttempt = await extractHlsFromManifestUrl(hlsUrl, quality, opts?.fetchFn);
          if (hlsAttempt.hit) {
            return {
              info: null,
              hls: hlsAttempt.hit,
              client,
              clientErrors,
              primaryKind: "STREAM_UNAVAILABLE",
            };
          }
          const hKind = hlsAttempt.kind ?? "empty_formats";
          bumpKind(hKind);
          clientErrors.push(hlsAttempt.detail ?? `VISIONOS:${hKind}`);
          continue;
        }
      }

      const fail = summarizePlayabilityFailure(info);
      bumpKind(fail.kind);
      clientErrors.push(`${client}:${fail.kind}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      const kind = classifyYoutubeError(msg);
      bumpKind(kind);
      clientErrors.push(`${client}:${kind}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const priorityOrder: YoutubeFailureKind[] = [
    "bot_check",
    "po_token",
    "http_403",
    "timeout",
    "video_unavailable",
    "empty_formats",
    "STREAM_UNAVAILABLE",
  ];
  const primaryKind =
    priorityOrder.find((k) => (kindCounts.get(k) ?? 0) > 0) ?? "STREAM_UNAVAILABLE";

  return { info: null, hls: null, client: null, clientErrors, primaryKind };
}

export interface HlsAudioAttempt {
  hit: { playlistUrl: string; format: string } | null;
  kind?: YoutubeFailureKind;
  detail?: string;
}

/**
 * Extracts a playable HLS audio media playlist URL using the VISIONOS client.
 * Returns structured failure diagnostics when extraction fails instead of
 * swallowing the underlying error.
 */
export async function tryGetHlsAudioUrl(
  videoId: string,
  quality: "best" | "low" = "best",
  opts?: { innertube?: InnertubeType },
): Promise<HlsAudioAttempt> {
  try {
    const yt = opts?.innertube ?? (await getInnertube());
    const info = (await yt.getBasicInfo(videoId, {
      client: "VISIONOS" as unknown as StreamClient,
    })) as unknown as StreamingInfo;
    const hlsUrl = info.streaming_data?.hls_manifest_url;
    if (typeof hlsUrl !== "string" || !hlsUrl.startsWith("https://")) {
      const fail = summarizePlayabilityFailure(info);
      return {
        hit: null,
        kind: fail.kind,
        detail: `VISIONOS:${fail.kind}`,
      };
    }

    const res = await fetch(hlsUrl, { signal: AbortSignal.timeout(6_000) });
    if (!res.ok) {
      const kind = res.status === 403 ? "http_403" : classifyYoutubeError(`HTTP ${res.status}`);
      return {
        hit: null,
        kind,
        detail: `VISIONOS:http_${res.status}`,
      };
    }
    const master = await res.text();

    let uri234: string | null = null;
    let uri233: string | null = null;
    let fallbackUri: string | null = null;

    for (const line of master.split(/\r?\n/)) {
      if (!line.startsWith("#EXT-X-MEDIA:") || !line.includes("TYPE=AUDIO")) continue;
      const uriMatch = /URI="([^"]+)"/.exec(line);
      if (!uriMatch?.[1]?.startsWith("https://")) continue;
      const uri = uriMatch[1];
      if (!fallbackUri) fallbackUri = uri;
      if (line.includes('GROUP-ID="234"')) uri234 = uri;
      else if (line.includes('GROUP-ID="233"')) uri233 = uri;
    }

    const chosen =
      quality === "low"
        ? (uri233 ?? uri234 ?? fallbackUri)
        : (uri234 ?? uri233 ?? fallbackUri);

    if (!chosen) {
      return { hit: null, kind: "empty_formats", detail: "VISIONOS:no_hls_audio" };
    }
    return { hit: { playlistUrl: chosen, format: "audio/aac" } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    const kind = classifyYoutubeError(msg);
    return { hit: null, kind, detail: `VISIONOS:${kind}` };
  }
}

/** Type re-export so route handlers don't import the heavy lib directly. */
export type { InnertubeType };
