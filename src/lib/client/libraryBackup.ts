/**
 * Pure, framework-free library export/import engine (`sonic-library-YYYY-MM-DD.json`).
 *
 * Security & validation guarantees:
 *  - Zero IndexedDB, DOM, or React imports; timestamps are injected parameters
 *    so tests are deterministic.
 *  - Refuses payloads over 25 MB BEFORE `JSON.parse`; warns above 10 MB.
 *  - Strips leading UTF-8 BOM if present.
 *  - Allowlist-copies every property into fresh object literals (never spreads
 *    untrusted objects, leaving `__proto__` / `constructor` payloads inert).
 *  - Rejects `javascript:`, `data:`, and non-http(s) artwork URLs, drops
 *    transient `streamUrl` / `isPreview` / `matched` flags, and skips invalid
 *    rows with capped human-readable reasons.
 */

import type { SourceId, Track, TrackId } from "@/lib/types";
import type { AppSettings } from "@/lib/client/settings";
import { isTheme } from "@/lib/client/theme";

export const BACKUP_APP = "sonic" as const;
export const BACKUP_KIND = "library-backup" as const;
export const BACKUP_FORMAT_VERSION = 1 as const;

export const BACKUP_MAX_BYTES = 25 * 1024 * 1024;
export const BACKUP_WARN_BYTES = 10 * 1024 * 1024;
export const BACKUP_MAX_FAVORITES = 20_000;
export const BACKUP_MAX_PLAYLISTS = 500;
export const BACKUP_MAX_TRACKS_PER_PLAYLIST = 10_000;
export const BACKUP_MAX_HISTORY = 100;
export const BACKUP_MAX_TEXT_LEN = 300;
export const BACKUP_MAX_ID_LEN = 200;
export const BACKUP_MAX_DURATION_SEC = 86_400;
export const BACKUP_MAX_REASONS = 20;

export interface FavoriteTrackRecord extends Track {
  favoritedAt?: number;
}

export interface BackupHistoryEntry {
  at: number;
  track: Track;
}

export interface BackupPlaylist {
  id: string;
  name: string;
  createdAt: number;
  tracks: Track[];
}

export interface LibrarySnapshot {
  favorites: FavoriteTrackRecord[];
  history: BackupHistoryEntry[];
  playlists: BackupPlaylist[];
}

export interface BackupCounts {
  favorites: number;
  history: number;
  playlists: number;
}

export interface SonicLibraryBackup {
  app: typeof BACKUP_APP;
  kind: typeof BACKUP_KIND;
  formatVersion: number;
  exportedAt: string;
  counts: BackupCounts;
  data: {
    favorites: FavoriteTrackRecord[];
    history: BackupHistoryEntry[];
    playlists: BackupPlaylist[];
    settings?: AppSettings;
  };
}

export interface BackupLimits {
  maxBytes?: number;
  warnBytes?: number;
  maxFavorites?: number;
  maxPlaylists?: number;
  maxTracksPerPlaylist?: number;
  maxHistory?: number;
}

export interface BackupParseReport {
  byteLength: number;
  counts: BackupCounts;
  skippedCount: number;
  skippedReasons: string[];
  warnings: string[];
  hasSettings: boolean;
}

export type ParseBackupResult =
  | { ok: true; backup: SonicLibraryBackup; report: BackupParseReport }
  | { ok: false; error: string };

export type ImportMode = "merge" | "replace";

export interface ImportPlanSummary {
  mode: ImportMode;
  addedFavorites: number;
  addedHistory: number;
  updatedHistory: number;
  addedPlaylists: number;
  mergedPlaylists: number;
  addedPlaylistTracks: number;
  totalFavorites: number;
  totalHistory: number;
  totalPlaylists: number;
}

export interface ImportPlan {
  mode: ImportMode;
  changed: boolean;
  nextSnapshot: LibrarySnapshot;
  settings?: AppSettings;
  summary: ImportPlanSummary;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipText(raw: string, maxLen: number = BACKUP_MAX_TEXT_LEN): string {
  const clean = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function isValidArtwork(raw: string): boolean {
  if (raw === "") return true;
  if (raw.length > 2048) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function readOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(obj, key) ? (obj[key] as T) : undefined;
}

function sanitizeTrack(
  raw: unknown,
  options: { allowFavoritedAt: boolean },
): { ok: true; track: FavoriteTrackRecord } | { ok: false; reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "track entry is not an object" };
  }

  const rawId = readOwn(raw, "id");
  if (typeof rawId !== "string") {
    return { ok: false, reason: "track id is missing or not a string" };
  }
  const id = rawId.trim();
  if (
    !id ||
    id.length > BACKUP_MAX_ID_LEN ||
    /[\s\u0000-\u001f\u007f]/.test(id) ||
    (!id.startsWith("yt:") && !id.startsWith("saavn:"))
  ) {
    return { ok: false, reason: "track id must match yt: or saavn: scheme (<= 200 chars)" };
  }

  const rawSource = readOwn(raw, "source");
  if (rawSource !== "youtube" && rawSource !== "saavn") {
    return { ok: false, reason: `invalid track source for ${id}` };
  }
  const source: SourceId = rawSource;
  if ((id.startsWith("yt:") && source !== "youtube") || (id.startsWith("saavn:") && source !== "saavn")) {
    return { ok: false, reason: `track id/source mismatch for ${id}` };
  }

  const rawVideoId = readOwn(raw, "videoId");
  if (typeof rawVideoId !== "string") {
    return { ok: false, reason: `videoId missing for ${id}` };
  }
  const videoId = rawVideoId.trim();
  if (!videoId || videoId.length > BACKUP_MAX_ID_LEN || /[\s\u0000-\u001f\u007f]/.test(videoId)) {
    return { ok: false, reason: `invalid videoId for ${id}` };
  }

  const rawTitle = readOwn(raw, "title");
  if (typeof rawTitle !== "string" || rawTitle.trim().length === 0) {
    return { ok: false, reason: `title missing for ${id}` };
  }
  const title = clipText(rawTitle.trim());

  const rawArtist = readOwn(raw, "artist");
  if (typeof rawArtist !== "string") {
    return { ok: false, reason: `artist missing for ${id}` };
  }
  const artist = clipText(rawArtist.trim() || "Unknown");

  const rawAlbum = readOwn(raw, "album");
  const album =
    typeof rawAlbum === "string" && rawAlbum.trim().length > 0
      ? clipText(rawAlbum.trim())
      : undefined;

  const rawDuration = readOwn(raw, "duration");
  if (
    typeof rawDuration !== "number" ||
    !Number.isFinite(rawDuration) ||
    rawDuration < 0 ||
    rawDuration > BACKUP_MAX_DURATION_SEC
  ) {
    return { ok: false, reason: `invalid duration for ${id}` };
  }
  const duration = Math.round(rawDuration);

  const rawArtwork = readOwn(raw, "artwork");
  if (typeof rawArtwork !== "string") {
    return { ok: false, reason: `artwork must be a string for ${id}` };
  }
  const artwork = rawArtwork.trim();
  if (!isValidArtwork(artwork)) {
    return { ok: false, reason: `disallowed artwork URL for ${id}` };
  }

  const track: FavoriteTrackRecord = {
    id: id as TrackId,
    source,
    videoId,
    title,
    artist,
    ...(album !== undefined ? { album } : {}),
    duration,
    artwork,
  };

  if (options.allowFavoritedAt) {
    const rawFavAt = readOwn(raw, "favoritedAt");
    if (typeof rawFavAt === "number" && Number.isFinite(rawFavAt) && rawFavAt >= 0) {
      track.favoritedAt = Math.floor(rawFavAt);
    }
  }

  return { ok: true, track };
}

function sanitizeSettings(raw: unknown): AppSettings | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const quality = readOwn(raw, "quality");
  const artworkSize = readOwn(raw, "artworkSize");
  const radio = readOwn(raw, "radio");
  const theme = readOwn(raw, "theme");

  if (
    (quality !== "best" && quality !== "low") ||
    (artworkSize !== "small" && artworkSize !== "large") ||
    typeof radio !== "boolean" ||
    !isTheme(theme)
  ) {
    return undefined;
  }

  return { quality, artworkSize, radio, theme };
}

/** Canonical backup filename (`sonic-library-YYYY-MM-DD.json`) for an injected timestamp. */
export function formatBackupFilename(nowMs: number = Date.now()): string {
  const safeMs = Number.isFinite(nowMs) ? nowMs : 0;
  const isoDay = new Date(safeMs).toISOString().slice(0, 10);
  return `sonic-library-${isoDay}.json`;
}

/**
 * Serializes a library snapshot + optional settings into a clean v1 backup object
 * with transient flags (`streamUrl`, `isPreview`, `matched`) stripped.
 */
export function buildBackup(
  snapshot: LibrarySnapshot,
  options?: { settings?: AppSettings; nowMs?: number },
): SonicLibraryBackup {
  const nowMs = options?.nowMs ?? Date.now();
  const safeMs = Number.isFinite(nowMs) ? nowMs : 0;

  const favorites: FavoriteTrackRecord[] = [];
  for (const item of snapshot.favorites) {
    const clean = sanitizeTrack(item, { allowFavoritedAt: true });
    if (clean.ok) favorites.push(clean.track);
  }

  const history: BackupHistoryEntry[] = [];
  for (const row of snapshot.history) {
    if (!row || typeof row.at !== "number" || !Number.isFinite(row.at) || row.at < 0) continue;
    const clean = sanitizeTrack(row.track, { allowFavoritedAt: false });
    if (clean.ok) {
      history.push({ at: Math.floor(row.at), track: clean.track });
    }
  }
  history.sort((a, b) => b.at - a.at || (a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0));
  const cappedHistory = history.slice(0, BACKUP_MAX_HISTORY);

  const playlists: BackupPlaylist[] = [];
  for (const pl of snapshot.playlists) {
    if (!pl || typeof pl.id !== "string" || !pl.id.trim() || typeof pl.name !== "string" || !pl.name.trim()) {
      continue;
    }
    const createdAt =
      typeof pl.createdAt === "number" && Number.isFinite(pl.createdAt) && pl.createdAt >= 0
        ? Math.floor(pl.createdAt)
        : Math.floor(safeMs);
    const tracks: Track[] = [];
    const seen = new Set<string>();
    for (const t of pl.tracks) {
      const clean = sanitizeTrack(t, { allowFavoritedAt: false });
      if (!clean.ok || seen.has(clean.track.id)) continue;
      seen.add(clean.track.id);
      tracks.push(clean.track);
    }
    playlists.push({
      id: clipText(pl.id.trim(), BACKUP_MAX_ID_LEN),
      name: clipText(pl.name.trim(), BACKUP_MAX_TEXT_LEN),
      createdAt,
      tracks,
    });
  }

  const cleanSettings = options?.settings ? sanitizeSettings(options.settings) : undefined;

  return {
    app: BACKUP_APP,
    kind: BACKUP_KIND,
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: new Date(safeMs).toISOString(),
    counts: {
      favorites: favorites.length,
      history: cappedHistory.length,
      playlists: playlists.length,
    },
    data: {
      favorites,
      history: cappedHistory,
      playlists,
      ...(cleanSettings ? { settings: cleanSettings } : {}),
    },
  };
}

/**
 * Validates and sanitizes raw JSON backup text against strict size, schema,
 * and field allowlists. Never mutates or spreads untrusted objects.
 */
export function parseBackup(text: string, limits?: BackupLimits): ParseBackupResult {
  if (typeof text !== "string") {
    return { ok: false, error: "Backup file must be readable UTF-8 text." };
  }

  const maxBytes = limits?.maxBytes ?? BACKUP_MAX_BYTES;
  const warnBytes = limits?.warnBytes ?? BACKUP_WARN_BYTES;
  const maxFavorites = limits?.maxFavorites ?? BACKUP_MAX_FAVORITES;
  const maxPlaylists = limits?.maxPlaylists ?? BACKUP_MAX_PLAYLISTS;
  const maxTracksPerPlaylist = limits?.maxTracksPerPlaylist ?? BACKUP_MAX_TRACKS_PER_PLAYLIST;
  const maxHistory = limits?.maxHistory ?? BACKUP_MAX_HISTORY;

  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > maxBytes) {
    return {
      ok: false,
      error: `Backup file is too large (${Math.ceil(byteLength / (1024 * 1024))} MB). Maximum supported size is ${Math.floor(maxBytes / (1024 * 1024))} MB.`,
    };
  }

  const warnings: string[] = [];
  if (byteLength > warnBytes) {
    warnings.push(
      `Large backup file (${(byteLength / (1024 * 1024)).toFixed(1)} MB); importing may take a moment.`,
    );
  }

  const normalizedText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!normalizedText.trim()) {
    return { ok: false, error: "Backup file is empty." };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(normalizedText);
  } catch {
    return { ok: false, error: "Invalid JSON — the backup file appears corrupted or truncated." };
  }

  if (!isPlainRecord(parsedRaw)) {
    return { ok: false, error: "Invalid backup root — expected a JSON object." };
  }

  const app = readOwn(parsedRaw, "app");
  const kind = readOwn(parsedRaw, "kind");
  if (app !== BACKUP_APP || kind !== BACKUP_KIND) {
    return { ok: false, error: "Not a Sonic library backup file." };
  }

  const formatVersion = readOwn(parsedRaw, "formatVersion");
  if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion) || formatVersion < 1) {
    return { ok: false, error: "Invalid backup format version." };
  }
  if (formatVersion > BACKUP_FORMAT_VERSION) {
    return {
      ok: false,
      error: `This backup uses newer format version ${formatVersion}. Please update Sonic to import it.`,
    };
  }

  const rawData = readOwn(parsedRaw, "data");
  if (!isPlainRecord(rawData)) {
    return { ok: false, error: "Backup file is missing library data." };
  }

  const rawFavorites = readOwn(rawData, "favorites");
  const rawHistory = readOwn(rawData, "history");
  const rawPlaylists = readOwn(rawData, "playlists");
  if (!Array.isArray(rawFavorites) || !Array.isArray(rawHistory) || !Array.isArray(rawPlaylists)) {
    return { ok: false, error: "Backup data sections (favorites, history, playlists) must be arrays." };
  }

  let skippedCount = 0;
  const skippedReasons: string[] = [];
  const recordSkip = (reason: string) => {
    skippedCount += 1;
    if (skippedReasons.length < BACKUP_MAX_REASONS) {
      skippedReasons.push(reason);
    }
  };

  // 1. Favorites
  const favorites: FavoriteTrackRecord[] = [];
  const favSeen = new Set<string>();
  for (const item of rawFavorites) {
    if (favorites.length >= maxFavorites) {
      recordSkip(`favorites limit (${maxFavorites}) exceeded`);
      continue;
    }
    const res = sanitizeTrack(item, { allowFavoritedAt: true });
    if (!res.ok) {
      recordSkip(`favorite skipped: ${res.reason}`);
      continue;
    }
    if (favSeen.has(res.track.id)) {
      recordSkip(`duplicate favorite skipped: ${res.track.id}`);
      continue;
    }
    favSeen.add(res.track.id);
    favorites.push(res.track);
  }

  // 2. History (dedupe keeping newest `at`, sorted desc, trimmed to maxHistory)
  const historyMap = new Map<string, BackupHistoryEntry>();
  for (const entry of rawHistory) {
    if (!isPlainRecord(entry)) {
      recordSkip("history entry is not an object");
      continue;
    }
    const at = readOwn(entry, "at");
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
      recordSkip("history entry skipped: invalid timestamp");
      continue;
    }
    const res = sanitizeTrack(readOwn(entry, "track"), { allowFavoritedAt: false });
    if (!res.ok) {
      recordSkip(`history skipped: ${res.reason}`);
      continue;
    }
    const flooredAt = Math.floor(at);
    const existing = historyMap.get(res.track.id);
    if (!existing || flooredAt > existing.at) {
      historyMap.set(res.track.id, { at: flooredAt, track: res.track });
    }
  }
  const allHistory = [...historyMap.values()].sort(
    (a, b) => b.at - a.at || (a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0),
  );
  if (allHistory.length > maxHistory) {
    warnings.push(`History truncated from ${allHistory.length} to newest ${maxHistory} entries.`);
  }
  const history = allHistory.slice(0, maxHistory);

  // 3. Playlists
  const playlists: BackupPlaylist[] = [];
  const plSeen = new Set<string>();
  for (const rawPl of rawPlaylists) {
    if (playlists.length >= maxPlaylists) {
      recordSkip(`playlists limit (${maxPlaylists}) exceeded`);
      continue;
    }
    if (!isPlainRecord(rawPl)) {
      recordSkip("playlist entry is not an object");
      continue;
    }
    const rawPlId = readOwn(rawPl, "id");
    const rawPlName = readOwn(rawPl, "name");
    const rawPlCreatedAt = readOwn(rawPl, "createdAt");
    const rawPlTracks = readOwn(rawPl, "tracks");
    if (typeof rawPlId !== "string" || !rawPlId.trim() || rawPlId.trim().length > BACKUP_MAX_ID_LEN) {
      recordSkip("playlist skipped: invalid id");
      continue;
    }
    if (typeof rawPlName !== "string" || !rawPlName.trim()) {
      recordSkip(`playlist ${rawPlId.trim()} skipped: missing name`);
      continue;
    }
    if (typeof rawPlCreatedAt !== "number" || !Number.isFinite(rawPlCreatedAt) || rawPlCreatedAt < 0) {
      recordSkip(`playlist ${rawPlId.trim()} skipped: invalid createdAt`);
      continue;
    }
    if (!Array.isArray(rawPlTracks)) {
      recordSkip(`playlist ${rawPlId.trim()} skipped: tracks is not an array`);
      continue;
    }

    const plId = rawPlId.trim();
    if (plSeen.has(plId)) {
      recordSkip(`duplicate playlist id skipped: ${plId}`);
      continue;
    }
    plSeen.add(plId);

    const tracks: Track[] = [];
    const trkSeen = new Set<string>();
    for (const rawTrk of rawPlTracks) {
      if (tracks.length >= maxTracksPerPlaylist) {
        recordSkip(`playlist ${plId} exceeded ${maxTracksPerPlaylist} tracks`);
        continue;
      }
      const res = sanitizeTrack(rawTrk, { allowFavoritedAt: false });
      if (!res.ok) {
        recordSkip(`playlist ${plId} track skipped: ${res.reason}`);
        continue;
      }
      if (trkSeen.has(res.track.id)) continue;
      trkSeen.add(res.track.id);
      tracks.push(res.track);
    }

    playlists.push({
      id: plId,
      name: clipText(rawPlName.trim(), BACKUP_MAX_TEXT_LEN),
      createdAt: Math.floor(rawPlCreatedAt),
      tracks,
    });
  }

  // 4. Optional settings
  const rawSettings = readOwn(rawData, "settings");
  let settings: AppSettings | undefined;
  if (rawSettings !== undefined) {
    settings = sanitizeSettings(rawSettings);
    if (!settings) {
      warnings.push("Embedded settings in backup were unrecognized and skipped.");
    }
  }

  // 5. ExportedAt & counts reconciliation
  const rawExportedAt = readOwn(parsedRaw, "exportedAt");
  const exportedAt =
    typeof rawExportedAt === "string" && rawExportedAt.trim()
      ? rawExportedAt.trim()
      : new Date(0).toISOString();

  const rawCounts = readOwn(parsedRaw, "counts");
  if (isPlainRecord(rawCounts)) {
    const cf = readOwn(rawCounts, "favorites");
    const ch = readOwn(rawCounts, "history");
    const cp = readOwn(rawCounts, "playlists");
    if (cf !== favorites.length || ch !== history.length || cp !== playlists.length) {
      warnings.push("Backup header counts did not match the parsed items after validation.");
    }
  }

  const parsedCounts: BackupCounts = {
    favorites: favorites.length,
    history: history.length,
    playlists: playlists.length,
  };

  return {
    ok: true,
    backup: {
      app: BACKUP_APP,
      kind: BACKUP_KIND,
      formatVersion: BACKUP_FORMAT_VERSION,
      exportedAt,
      counts: parsedCounts,
      data: {
        favorites,
        history,
        playlists,
        ...(settings ? { settings } : {}),
      },
    },
    report: {
      byteLength,
      counts: parsedCounts,
      skippedCount,
      skippedReasons,
      warnings,
      hasSettings: settings !== undefined,
    },
  };
}

function trackListsEqual(a: readonly Track[], b: readonly Track[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].title !== b[i].title ||
      a[i].artist !== b[i].artist ||
      a[i].duration !== b[i].duration ||
      a[i].artwork !== b[i].artwork ||
      a[i].album !== b[i].album
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Computes the exact resulting snapshot and human-readable summary for Merge
 * or Replace without touching IndexedDB. Merge is strictly idempotent.
 */
export function planImport(
  current: LibrarySnapshot,
  backup: SonicLibraryBackup,
  mode: ImportMode,
  options?: { restoreSettings?: boolean },
): ImportPlan {
  const settings = options?.restoreSettings ? backup.data.settings : undefined;

  if (mode === "replace") {
    const favorites = backup.data.favorites.map((t) => ({ ...t }));
    const history = backup.data.history
      .slice()
      .sort((a, b) => b.at - a.at || (a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0))
      .slice(0, BACKUP_MAX_HISTORY)
      .map((h) => ({ at: h.at, track: { ...h.track } }));
    const playlists = backup.data.playlists.map((pl) => ({
      ...pl,
      tracks: pl.tracks.map((t) => ({ ...t })),
    }));

    return {
      mode: "replace",
      changed: true,
      nextSnapshot: { favorites, history, playlists },
      ...(settings ? { settings } : {}),
      summary: {
        mode: "replace",
        addedFavorites: favorites.length,
        addedHistory: history.length,
        updatedHistory: 0,
        addedPlaylists: playlists.length,
        mergedPlaylists: 0,
        addedPlaylistTracks: playlists.reduce((acc, p) => acc + p.tracks.length, 0),
        totalFavorites: favorites.length,
        totalHistory: history.length,
        totalPlaylists: playlists.length,
      },
    };
  }

  // Merge mode:
  // 1. Favorites: union by id (keep existing entry intact for strict idempotency).
  const favById = new Map<string, FavoriteTrackRecord>();
  for (const fav of current.favorites) {
    favById.set(fav.id, fav);
  }
  let addedFavorites = 0;
  for (const incoming of backup.data.favorites) {
    if (!favById.has(incoming.id)) {
      favById.set(incoming.id, incoming);
      addedFavorites += 1;
    }
  }
  const mergedFavorites = [...favById.values()];

  // 2. History: union by track.id keeping newer `at`, sorted newest-first, trimmed to 100.
  const histById = new Map<string, BackupHistoryEntry>();
  for (const entry of current.history) {
    histById.set(entry.track.id, entry);
  }
  let addedHistory = 0;
  let updatedHistory = 0;
  for (const incoming of backup.data.history) {
    const existing = histById.get(incoming.track.id);
    if (!existing) {
      histById.set(incoming.track.id, incoming);
      addedHistory += 1;
    } else if (incoming.at > existing.at) {
      histById.set(incoming.track.id, incoming);
      updatedHistory += 1;
    }
  }
  const mergedHistory = [...histById.values()]
    .sort((a, b) => b.at - a.at || (a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0))
    .slice(0, BACKUP_MAX_HISTORY);

  // 3. Playlists: merge tracks by id into matching playlist id (existing order first,
  //    keep existing name and earlier createdAt); new ids added even if names match.
  const playlistOrder: BackupPlaylist[] = [];
  const playlistMap = new Map<string, BackupPlaylist>();
  for (const pl of current.playlists) {
    const copy: BackupPlaylist = {
      id: pl.id,
      name: pl.name,
      createdAt: pl.createdAt,
      tracks: [...pl.tracks],
    };
    playlistMap.set(pl.id, copy);
    playlistOrder.push(copy);
  }

  let addedPlaylists = 0;
  let mergedPlaylists = 0;
  let addedPlaylistTracks = 0;

  for (const incoming of backup.data.playlists) {
    const existing = playlistMap.get(incoming.id);
    if (!existing) {
      const added: BackupPlaylist = {
        id: incoming.id,
        name: incoming.name,
        createdAt: incoming.createdAt,
        tracks: [...incoming.tracks],
      };
      playlistMap.set(incoming.id, added);
      playlistOrder.push(added);
      addedPlaylists += 1;
      addedPlaylistTracks += added.tracks.length;
      continue;
    }

    const earlierCreated = Math.min(existing.createdAt, incoming.createdAt);
    const seenIds = new Set(existing.tracks.map((t) => t.id));
    const appended: Track[] = [];
    for (const t of incoming.tracks) {
      if (existing.tracks.length + appended.length >= BACKUP_MAX_TRACKS_PER_PLAYLIST) break;
      if (!seenIds.has(t.id)) {
        seenIds.add(t.id);
        appended.push(t);
      }
    }

    if (earlierCreated !== existing.createdAt || appended.length > 0) {
      existing.createdAt = earlierCreated;
      if (appended.length > 0) {
        existing.tracks.push(...appended);
        addedPlaylistTracks += appended.length;
      }
      mergedPlaylists += 1;
    }
  }

  const historyChanged =
    mergedHistory.length !== current.history.length ||
    mergedHistory.some(
      (h, idx) => h.at !== current.history[idx]?.at || h.track.id !== current.history[idx]?.track.id,
    );
  const playlistsChanged =
    playlistOrder.length !== current.playlists.length ||
    playlistOrder.some(
      (p, idx) =>
        p.id !== current.playlists[idx]?.id ||
        p.createdAt !== current.playlists[idx]?.createdAt ||
        !trackListsEqual(p.tracks, current.playlists[idx]?.tracks ?? []),
    );
  const changed = addedFavorites > 0 || historyChanged || playlistsChanged;

  return {
    mode: "merge",
    changed,
    nextSnapshot: {
      favorites: mergedFavorites,
      history: mergedHistory,
      playlists: playlistOrder,
    },
    ...(settings ? { settings } : {}),
    summary: {
      mode: "merge",
      addedFavorites,
      addedHistory,
      updatedHistory,
      addedPlaylists,
      mergedPlaylists,
      addedPlaylistTracks,
      totalFavorites: mergedFavorites.length,
      totalHistory: mergedHistory.length,
      totalPlaylists: playlistOrder.length,
    },
  };
}
