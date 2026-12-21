/**
 * JioSaavn music source — self-contained full-track fallback backend.
 *
 * Modes:
 *   1) Custom API mode (`SAAVN_API_BASE` set): talks to the configured
 *      `sumitkolhe/jiosaavn-api`-compatible REST server (`${base}/api/...`).
 *   2) Direct mode (`SAAVN_API_BASE` unset): calls JioSaavn's official web API
 *      (`https://www.jiosaavn.com/api.php`) directly and decrypts
 *      `encrypted_media_url` locally with Node's built-in `crypto` so full-track
 *      playback works on Vercel / serverless without relying on `saavn.dev`.
 *
 * Cipher note (OpenSSL 3 / Node 20–24):
 *   JioSaavn encrypts media URLs with single DES-ECB using the public 8-byte
 *   key `"38346591"`. OpenSSL 3 disables legacy `des-ecb` by default
 *   (`ERR_OSSL_EVP_UNSUPPORTED`), so we use `des-ede3-ecb` with the tripled
 *   24-byte key `K || K || K`, which is mathematically identical to single
 *   DES-ECB (`D_K(E_K(D_K(C))) = D_K(C)`) and works natively without
 *   `--openssl-legacy-provider`.
 */
import * as crypto from "node:crypto";
import { healthCache, TTLCache } from "@/lib/server/cache";
import { buildProxyUrl, fetchJson } from "@/lib/server/http";
import { pickBestScoredCandidate } from "@/lib/server/match";
import { cleanTrackQuery, parseTrackQuery } from "@/lib/server/text";
import type { Track, SearchOpts, StreamResult } from "@/lib/types";
import type { MusicSource, ServiceError } from "@/lib/server/sources/types";

const DIRECT_API_BASE = "https://www.jiosaavn.com/api.php";
const DIRECT_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json",
};

/** Public JioSaavn DES-ECB key (8 ASCII bytes), tripled for OpenSSL 3 `des-ede3-ecb`. */
const SAAVN_DES_KEY_8 = Buffer.from("38346591", "utf8");
const SAAVN_DES_KEY_24 = Buffer.concat([SAAVN_DES_KEY_8, SAAVN_DES_KEY_8, SAAVN_DES_KEY_8]);

/** Highest→lowest quality preference when picking a custom-API downloadUrl entry. */
const QUALITY_ORDER_BEST = ["320kbps", "160kbps", "96kbps", "48kbps", "12kbps"] as const;
const QUALITY_ORDER_LOW = ["96kbps", "160kbps", "48kbps", "320kbps", "12kbps"] as const;

/** Proxied stream URLs from JioSaavn CDNs are stable; 1h is plenty. */
const STREAM_EXPIRY_SEC = 3600;
const DEFAULT_LIMIT = 20;

const ID_CACHE_KEY = "__sonic_saavn_id_cache_v1__";

function getIdCache(): TTLCache<string> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[ID_CACHE_KEY];
  if (existing instanceof TTLCache) return existing as TTLCache<string>;
  const fresh = new TTLCache<string>(60 * 60 * 1000, 256);
  g[ID_CACHE_KEY] = fresh;
  return fresh;
}

function getCustomApiBase(): string | null {
  const configured = (process.env.SAAVN_API_BASE ?? "").trim();
  if (!configured) return null;
  return `${configured.replace(/\/+$/, "")}/api`;
}

function isDirectMode(): boolean {
  return getCustomApiBase() === null;
}

function buildDirectSearchUrl(query: string, limit: number): string {
  const params = new URLSearchParams({
    __call: "search.getResults",
    _format: "json",
    _marker: "0",
    api_version: "4",
    ctx: "web6dot0",
    q: query,
    p: "1",
    n: String(limit),
  });
  return `${DIRECT_API_BASE}?${params.toString()}`;
}

function buildDirectSongUrl(id: string): string {
  const params = new URLSearchParams({
    __call: "song.getDetails",
    _format: "json",
    _marker: "0",
    api_version: "4",
    ctx: "web6dot0",
    pids: id,
  });
  return `${DIRECT_API_BASE}?${params.toString()}`;
}

/* -------------------------------------------------------------------------- */
/* Public pure helpers (tested directly by tests/unit/saavnSource.test.ts)    */
/* -------------------------------------------------------------------------- */

/** Decodes common HTML entities returned inside JioSaavn JSON strings. */
export function decodeSaavnHtmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Decrypts a base64 `encrypted_media_url` from JioSaavn's web API using
 * OpenSSL 3-compatible `des-ede3-ecb` (`K || K || K` === single `des-ecb`).
 * Upgrades `http://` on JioSaavn CDN hosts to `https://` so `/api/proxy`'s
 * HTTPS-only remote policy accepts it. Returns `""` on any malformed input.
 */
export function decryptSaavnMediaUrl(encryptedMediaUrl: string): string {
  const trimmed = (encryptedMediaUrl ?? "").trim();
  if (!trimmed) return "";

  try {
    const decipher = crypto.createDecipheriv("des-ede3-ecb", SAAVN_DES_KEY_24, null);
    decipher.setAutoPadding(true);
    const decrypted = Buffer.concat([
      decipher.update(trimmed, "base64"),
      decipher.final(),
    ])
      .toString("utf8")
      .trim();

    if (!decrypted) return "";
    const parsed = new URL(decrypted);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === "http:" &&
      (host.endsWith(".saavncdn.com") || host.endsWith(".jiosaavn.com") || host.endsWith(".cdn.jio.com"))
    ) {
      parsed.protocol = "https:";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

/**
 * Rewrites a decrypted JioSaavn media URL to the preferred bitrate suffix:
 *   - `best`: `_320` when `has320kbps` is true, else `_160` (never fabricating `_320`).
 *   - `low`:  `_96` when a bitrate suffix is present.
 */
export function buildSaavnQualityUrl(
  baseUrl: string,
  has320kbps: boolean,
  quality: "best" | "low",
): string {
  const trimmed = (baseUrl ?? "").trim();
  if (!trimmed) return "";

  const suffixRe = /_(?:12|48|96|160|320)(\.(?:mp4|m4a|aac|mp3))(?=[?#]|$)/i;
  if (!suffixRe.test(trimmed)) return trimmed;

  if (quality === "low") {
    return trimmed.replace(suffixRe, "_96$1");
  }
  return trimmed.replace(suffixRe, has320kbps ? "_320$1" : "_160$1");
}

/** Derives the honest audio MIME type from a JioSaavn CDN URL path. */
export function mimeOfSaavnUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith(".mp3")) return "audio/mp3";
    if (pathname.endsWith(".aac")) return "audio/aac";
  } catch {
    // Fall back to MP4 (default for JioSaavn decrypted AAC streams).
  }
  return "audio/mp4";
}

/* -------------------------------------------------------------------------- */
/* Defensive payload shapes (custom API + direct api.php v4/v1)               */
/* -------------------------------------------------------------------------- */

interface SaavnSong {
  id?: string;
  name?: string;
  duration?: number;
  image?: { quality?: string; url?: string }[];
  artists?: { primary?: { name?: string }[] };
  downloadUrl?: { quality?: string; url?: string }[];
  encryptedMediaUrl?: string;
  has320kbps?: boolean;
}

interface SaavnSearchResponse {
  success?: boolean;
  data?: { results?: SaavnSong[] };
}

interface SaavnSongResponse {
  success?: boolean;
  data?: SaavnSong | SaavnSong[];
}

interface DirectSaavnRawSong {
  id?: unknown;
  title?: unknown;
  song?: unknown;
  image?: unknown;
  duration?: unknown;
  encrypted_media_url?: unknown;
  "320kbps"?: unknown;
  primary_artists?: unknown;
  singers?: unknown;
  more_info?: {
    duration?: unknown;
    encrypted_media_url?: unknown;
    "320kbps"?: unknown;
    artistMap?: {
      primary_artists?: Array<{ name?: unknown }>;
    };
    singers?: unknown;
    primary_artists?: unknown;
  };
}

interface DirectSaavnSearchResponse {
  results?: unknown;
}

interface DirectSaavnSongDetailsResponse {
  songs?: unknown;
  [id: string]: unknown;
}

function parseBoolFlag(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === "string") return raw.trim().toLowerCase() === "true";
  return false;
}

function parseDurationSec(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function upgradeSaavnArtwork(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/-(?:50x50|150x150)\./i, "-500x500.");
}

function extractDirectArtist(raw: DirectSaavnRawSong): string {
  const primaryList = raw.more_info?.artistMap?.primary_artists;
  if (Array.isArray(primaryList) && primaryList.length > 0) {
    const names = primaryList
      .map((a) => (typeof a?.name === "string" ? decodeSaavnHtmlEntities(a.name.trim()) : ""))
      .filter(Boolean);
    if (names.length > 0) return names[0];
  }
  const fallback =
    (typeof raw.more_info?.primary_artists === "string" && raw.more_info.primary_artists) ||
    (typeof raw.primary_artists === "string" && raw.primary_artists) ||
    (typeof raw.more_info?.singers === "string" && raw.more_info.singers) ||
    (typeof raw.singers === "string" && raw.singers) ||
    "";
  if (!fallback.trim()) return "Unknown";
  return decodeSaavnHtmlEntities(fallback.split(",")[0]?.trim() || "Unknown");
}

/** Normalizes one raw row from `www.jiosaavn.com/api.php` into `SaavnSong`. */
export function parseDirectSaavnSong(input: unknown): SaavnSong | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as DirectSaavnRawSong;

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const rawTitle =
    typeof raw.title === "string"
      ? raw.title
      : typeof raw.song === "string"
        ? raw.song
        : "";
  const name = decodeSaavnHtmlEntities(rawTitle.trim());
  if (!id || !name) return null;

  const duration = parseDurationSec(raw.more_info?.duration ?? raw.duration);
  const artist = extractDirectArtist(raw);
  const artwork = upgradeSaavnArtwork(raw.image);
  const encRaw =
    typeof raw.more_info?.encrypted_media_url === "string"
      ? raw.more_info.encrypted_media_url
      : typeof raw.encrypted_media_url === "string"
        ? raw.encrypted_media_url
        : "";
  const has320kbps = parseBoolFlag(raw.more_info?.["320kbps"] ?? raw["320kbps"]);

  const song: SaavnSong = {
    id,
    name,
    duration,
    image: artwork ? [{ quality: "500x500", url: artwork }] : [],
    artists: { primary: [{ name: artist }] },
    has320kbps,
  };
  if (encRaw.trim()) {
    song.encryptedMediaUrl = encRaw.trim();
  }
  return song;
}

/** Extracts normalized `SaavnSong[]` from a direct `search.getResults` payload. */
export function parseDirectSaavnSearchResponse(body: unknown): SaavnSong[] {
  if (!body || typeof body !== "object") return [];
  const results = (body as DirectSaavnSearchResponse).results;
  if (!Array.isArray(results)) return [];
  const out: SaavnSong[] = [];
  for (const row of results) {
    const parsed = parseDirectSaavnSong(row);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Extracts one normalized `SaavnSong` from a direct `song.getDetails` payload. */
export function parseDirectSaavnSongDetails(body: unknown, id: string): SaavnSong | null {
  if (!body || typeof body !== "object") return null;
  const obj = body as DirectSaavnSongDetailsResponse;
  if (Array.isArray(obj.songs) && obj.songs.length > 0) {
    return parseDirectSaavnSong(obj.songs[0]);
  }
  if (id && obj[id]) {
    return parseDirectSaavnSong(obj[id]);
  }
  return null;
}

/** Builds a typed ServiceError with the 'saavn' source label. */
function saavnError(code: string, message: string): ServiceError {
  return { ok: false, code, message, source: "saavn" };
}

function emptySongs(): SaavnSong[] {
  return [];
}

function buildDirectStreamResult(
  song: SaavnSong,
  quality: "best" | "low",
): StreamResult | null {
  if (!song.encryptedMediaUrl) return null;
  const decrypted = decryptSaavnMediaUrl(song.encryptedMediaUrl);
  if (!decrypted) return null;
  const finalUrl = buildSaavnQualityUrl(decrypted, Boolean(song.has320kbps), quality);
  if (!finalUrl) return null;
  const mime = mimeOfSaavnUrl(finalUrl);
  return {
    url: buildProxyUrl(finalUrl, mime),
    format: mime,
    expiresSec: STREAM_EXPIRY_SEC,
  };
}

export class SaavnSource implements MusicSource {
  readonly id = "saavn" as const;

  async search(q: string, opts?: SearchOpts): Promise<Track[]> {
    const limit = opts?.limit ?? DEFAULT_LIMIT;
    const songs = await this.searchSongs(q, limit);
    return normalizeResults(songs);
  }

  private async searchSongs(query: string, limit: number): Promise<SaavnSong[]> {
    const customBase = getCustomApiBase();
    if (customBase) {
      const url = `${customBase}/search/songs?query=${encodeURIComponent(query)}&limit=${limit}`;
      const body = await fetchJson<SaavnSearchResponse>(url);
      return body.data?.results ?? emptySongs();
    }

    const url = buildDirectSearchUrl(query, limit);
    const body = await fetchJson<DirectSaavnSearchResponse>(url, {
      headers: DIRECT_HEADERS,
    });
    return parseDirectSaavnSearchResponse(body);
  }

  /**
   * Resolves a playable stream for an arbitrary track via search-then-match.
   * Uses `match.ts` scoring/duration validation before caching or returning a
   * stream so wrong songs are never served.
   */
  async resolveStreamFor(
    track: Track,
    quality: "best" | "low" = "best",
  ): Promise<StreamResult> {
    const query = cleanTrackQuery(track);
    if (!query) {
      throw saavnError("STREAM_UNAVAILABLE", "No clean title/artist to search Saavn with");
    }

    const durKey =
      typeof track.duration === "number" && Number.isFinite(track.duration) && track.duration > 0
        ? Math.round(track.duration)
        : 0;
    const modePrefix = isDirectMode() ? "direct" : "api";
    const cacheKey = `${modePrefix}:${query}:${durKey}`;
    const idCache = getIdCache();

    const cachedId = idCache.get(cacheKey);
    if (cachedId) {
      return this.resolveById(cachedId, quality);
    }

    const parsed = parseTrackQuery({
      title: track.title ?? "",
      artist: track.artist ?? "",
    });
    const results = await this.searchSongs(query, DEFAULT_LIMIT);
    let chosen = pickBestMatch(results, track);

    // One clean fallback query ONLY for benign YouTube wrappers (never substitute
    // a studio original when the user clicked a Cover/Slowed/Reverb/Live/Remix).
    if (!chosen?.id && parsed.fallbackQuery && !parsed.hasVersionQualifier) {
      const fallbackResults = await this.searchSongs(parsed.fallbackQuery, DEFAULT_LIMIT);
      chosen = pickBestMatch(fallbackResults, track);
    }

    if (!chosen?.id) {
      throw saavnError("STREAM_UNAVAILABLE", `No Saavn match for "${query}"`);
    }

    // Cache query → id only AFTER passing scoreCandidate verification.
    idCache.set(cacheKey, chosen.id);

    // Direct mode: search row already contains encrypted_media_url (saves a round-trip).
    if (chosen.encryptedMediaUrl) {
      const directResult = buildDirectStreamResult(chosen, quality);
      if (directResult) return directResult;
    }

    // Custom API mode: reuse search row's downloadUrl when available.
    const directUrl = pickBestDownload(chosen.downloadUrl ?? [], quality);
    if (directUrl) {
      const mime = mimeOfSaavnUrl(directUrl);
      return {
        url: buildProxyUrl(directUrl, mime),
        format: mime,
        expiresSec: STREAM_EXPIRY_SEC,
      };
    }

    return this.resolveById(chosen.id, quality);
  }

  async getStream(id: string, opts?: { quality?: "best" | "low" }): Promise<StreamResult> {
    return this.resolveById(id, opts?.quality ?? "best");
  }

  private async resolveById(id: string, quality: "best" | "low"): Promise<StreamResult> {
    const customBase = getCustomApiBase();
    if (customBase) {
      const songId = encodeURIComponent(id);
      const url = `${customBase}/songs/${songId}`;
      const body = await fetchJson<SaavnSongResponse>(url);
      const song = Array.isArray(body.data) ? body.data[0] : body.data;
      const chosen = pickBestDownload(song?.downloadUrl ?? [], quality);
      if (!chosen) {
        throw saavnError(
          "STREAM_UNAVAILABLE",
          "No downloadable stream found for this Saavn song",
        );
      }
      const mime = mimeOfSaavnUrl(chosen);
      return {
        url: buildProxyUrl(chosen, mime),
        format: mime,
        expiresSec: STREAM_EXPIRY_SEC,
      };
    }

    const url = buildDirectSongUrl(id);
    const body = await fetchJson<DirectSaavnSongDetailsResponse>(url, {
      headers: DIRECT_HEADERS,
    });
    const song = parseDirectSaavnSongDetails(body, id);
    const directResult = song ? buildDirectStreamResult(song, quality) : null;
    if (!directResult) {
      throw saavnError(
        "STREAM_UNAVAILABLE",
        "No downloadable stream found for this JioSaavn song",
      );
    }
    return directResult;
  }

  async getRelated(_id: string): Promise<Track[]> {
    return [];
  }

  /**
   * Real liveness probe cached ~60s in `healthCache`.
   * Checks custom `SAAVN_API_BASE` if set, otherwise probes JioSaavn direct
   * web API and validates the JSON payload contains a `results` array.
   */
  async isAvailable(): Promise<boolean> {
    const cached = healthCache.get("saavn");
    if (cached !== undefined) return cached;

    const probe = async (): Promise<boolean> => {
      try {
        const customBase = getCustomApiBase();
        if (customBase) {
          await fetchJson<SaavnSearchResponse>(
            `${customBase}/search/songs?query=test&limit=1`,
          );
          return true;
        }
        const body = await fetchJson<DirectSaavnSearchResponse>(
          buildDirectSearchUrl("test", 1),
          { headers: DIRECT_HEADERS },
        );
        return Boolean(body && Array.isArray(body.results));
      } catch {
        return false;
      }
    };

    const result = await probe();
    healthCache.set("saavn", result);
    return result;
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function normalizeResults(results: SaavnSong[]): Track[] {
  const tracks: Track[] = [];
  for (const song of results) {
    if (!song.id || !song.name) continue;
    const artwork = largestArtwork(song);
    tracks.push({
      id: `saavn:${song.id}`,
      source: "saavn",
      videoId: song.id,
      title: song.name,
      artist: song.artists?.primary?.[0]?.name ?? "Unknown",
      duration: typeof song.duration === "number" ? song.duration : 0,
      artwork,
      matched: false,
    });
  }
  return tracks;
}

function largestArtwork(song: SaavnSong): string {
  const images = song.image ?? [];
  const last = images.length > 0 ? images[images.length - 1] : undefined;
  return last?.url ?? "";
}

function pickBestMatch(results: SaavnSong[], track: Track): SaavnSong | undefined {
  if (results.length === 0) return undefined;
  const picked = pickBestScoredCandidate("saavn", track, results, (song) => {
    if (!song.id || !song.name) return null;
    return {
      title: song.name,
      artist: song.artists?.primary?.[0]?.name ?? "",
      duration:
        typeof song.duration === "number" && Number.isFinite(song.duration)
          ? Math.round(song.duration)
          : 0,
    };
  });
  return picked?.item;
}

function pickBestDownload(
  entries: { quality?: string; url?: string }[],
  quality: "best" | "low",
): string {
  const order = quality === "low" ? QUALITY_ORDER_LOW : QUALITY_ORDER_BEST;
  for (const q of order) {
    const entry = entries.find(
      (d) => d?.quality === q && typeof d?.url === "string" && d.url.length > 0,
    );
    if (entry?.url) return entry.url;
  }
  return "";
}
