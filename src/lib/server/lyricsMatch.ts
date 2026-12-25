/**
 * Pure lyrics query normalization, candidate scoring, sync-tolerance filtering,
 * and tri-state upstream aggregation.
 *
 * Kept framework- and I/O-free so scripts/qa-lyrics.ts can test every path
 * offline with deterministic fixture candidates.
 */
import {
  cleanArtist,
  cleanTitle,
  hasMeaningfulPipeCredits,
  isYouTubeLabelChannel,
} from "@/lib/server/text";
import {
  MIN_TITLE_SIMILARITY,
  durationToleranceSec,
  normalizeMatchArtist,
  normalizeMatchTitle,
  scoreCandidate,
  tokenSimilarity,
  type MatchCandidateInput,
  type MatchDecision,
} from "@/lib/server/match";

/**
 * LRCLIB synced LRC lines stay aligned with the playing master when track
 * duration matches within +/-3s; larger deltas (e.g. radio edits, longer intros)
 * visibly desynchronize line highlights, so we drop synced lines and keep plain.
 */
export const SYNC_TOLERANCE_SEC = 3;

const LYRICS_PIPE_TAIL_RE = /\s+\|.*$/;
const LYRICS_NOISE_TAG_RE =
  /\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyrics?\s*video|lyrics?|audio|visualizer|hd|4k|hq|mv|m\/v|explicit|clean(?:\s*version)?|color\s*coded)[\)\]]/gi;
const LYRICS_TRAILING_FEAT_RE =
  /\s*(?:\(|\[)?\b(?:feat\.?|ft\.?|featuring)\b[^()\[\]]*[\)\]]?\s*$/i;
const TOPIC_SUFFIX_RE = /\s*-\s*topic$/i;
const VEVO_SUFFIX_RE = /(?:\s+|(?<=[a-z0-9]))vevo$/i;
const CHANNEL_WORD_RE =
  /\b(?:vevo|topic|official|records|recordings|music|channel|uploads|lyrics|tv)\b|-\s*topic$/i;

export interface CleanedLyricsQuery {
  title: string;
  artist: string;
  album: string;
  duration?: number;
  cacheKey: string;
}

export interface LrcLibCandidate {
  id?: number;
  trackName?: string;
  name?: string;
  artistName?: string;
  albumName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string;
  syncedLyrics?: string;
}

export interface LyricsMatchDiagnostic {
  score: number;
  durationDeltaSec?: number;
  syncDropped?: boolean;
}

export interface AcceptedLyricsMatch {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  plain: string | null;
  synced: string | null;
  match: LyricsMatchDiagnostic;
}

export type UpstreamResult<T> =
  | { kind: "hit"; value: T }
  | { kind: "miss" }
  | { kind: "error"; detail?: string };

function stripChannelSuffix(rawArtist: string): {
  cleaned: string;
  isChannel: boolean;
} {
  let s = (rawArtist || "").normalize("NFKC").trim();
  const hadChannelWord = CHANNEL_WORD_RE.test(s);
  s = s.replace(TOPIC_SUFFIX_RE, "").trim();
  s = s.replace(VEVO_SUFFIX_RE, "").trim();
  s = s.replace(/\s+(?:official|uploads|channel)$/i, "").trim();
  s = s.replace(/(?<=[a-z0-9])(?:Official|Channel|Uploads)$/, "").trim();
  s = cleanArtist(s);
  return { cleaned: s, isChannel: hadChannelWord };
}

function cleanLyricsTitleText(rawTitle: string): string {
  let s = (rawTitle || "").normalize("NFKC").trim();
  s = s.replace(LYRICS_PIPE_TAIL_RE, "").trim();
  // Iteratively strip trailing/embedded video/audio noise tags while preserving
  // musical version markers such as (Remix), (Acoustic), or (Live).
  for (let i = 0; i < 3; i++) {
    const next = s.replace(LYRICS_NOISE_TAG_RE, " ").trim();
    if (next === s) break;
    s = next;
  }
  s = cleanTitle(s);
  s = s.replace(LYRICS_TRAILING_FEAT_RE, "").trim();
  return s.replace(/\s+/g, " ").trim();
}

function artistsShareIdentity(a: string, b: string): boolean {
  const na = normalizeMatchArtist(a);
  const nb = normalizeMatchArtist(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const compactA = na.replace(/\s+/g, "");
  const compactB = nb.replace(/\s+/g, "");
  return (
    compactA.length > 0 &&
    compactB.length > 0 &&
    (compactA === compactB ||
      (compactA.length >= 4 && compactB.includes(compactA)) ||
      (compactB.length >= 4 && compactA.includes(compactB)))
  );
}

/**
 * Clean YouTube-noisy title/artist/album/duration into LRCLIB lookup inputs
 * and a stable normalized cache key. A duration <= 0 becomes `undefined`.
 */
export function buildLyricsQuery(
  rawTitle: string,
  rawArtist: string,
  rawAlbum?: string,
  rawDuration?: number
): CleanedLyricsQuery {
  const { cleaned: artistBase, isChannel } = stripChannelSuffix(rawArtist);
  let title = cleanLyricsTitleText(rawTitle);
  let artist = artistBase;
  const album = (rawAlbum || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  const hasCreditPipes = hasMeaningfulPipeCredits(rawTitle);
  const channelIsLabel = isYouTubeLabelChannel(rawArtist);

  // Handle "Artist - Title" or "Title - Movie/Artist" separators cleanly.
  const dashMatch = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const left = dashMatch[1].trim().replace(/^['"‘“]+|['"’”]+$/g, "").trim();
    const right = dashMatch[2].trim().replace(/^['"‘“]+|['"’”]+$/g, "").trim();
    if (left && right) {
      if (artistsShareIdentity(left, artist)) {
        title = right;
        // Prefer properly spaced display name from title over mangled channel slug (e.g. TheWeekndVEVO -> The Weeknd).
        if (left.includes(" ") && !artist.includes(" ")) {
          artist = left;
        }
      } else if (artistsShareIdentity(right, artist)) {
        title = left;
        if (right.includes(" ") && !artist.includes(" ")) {
          artist = right;
        }
      } else if (hasCreditPipes) {
        // Film/credit title pattern (e.g. "Kesariya - Brahmāstra | Ranbir Kapoor | Pritam | Arijit Singh"):
        // keep left as the song title rather than flipping it into the artist.
        title = left;
      } else if (isChannel && !channelIsLabel) {
        // Channel uploader disagrees with the title's artist prefix; adopt embedded artist.
        artist = left;
        title = right;
      }
    }
  }
  title = title.replace(/^['"‘“]+|['"’”]+$/g, "").trim();

  const duration =
    typeof rawDuration === "number" &&
    Number.isFinite(rawDuration) &&
    rawDuration > 0
      ? Math.round(rawDuration)
      : undefined;

  const normTitle = normalizeMatchTitle(title) || title.toLowerCase();
  const normArtist = normalizeMatchArtist(artist) || artist.toLowerCase();
  const normAlbum = normalizeMatchTitle(album);
  const cacheKey = `${normArtist}::${normTitle}::${normAlbum}::${duration ?? "unk"}`;

  return { title, artist, album, duration, cacheKey };
}

function stripLrcTimestamps(synced: string): string {
  return synced
    .split(/\r?\n/)
    .map((line) => line.replace(/\[[^\]]*\]/g, "").trim())
    .filter(Boolean)
    .join("\n");
}

function normalizeCandidatePayload(
  candidate: LrcLibCandidate,
  queryDuration: number | undefined,
  decision: MatchDecision
): AcceptedLyricsMatch | null {
  const rawPlain = typeof candidate.plainLyrics === "string" ? candidate.plainLyrics.trim() : "";
  const rawSynced = typeof candidate.syncedLyrics === "string" ? candidate.syncedLyrics.trim() : "";
  if (!rawPlain && !rawSynced) return null;

  const candDuration =
    typeof candidate.duration === "number" &&
    Number.isFinite(candidate.duration) &&
    candidate.duration > 0
      ? candidate.duration
      : undefined;

  const durationDeltaSec =
    queryDuration !== undefined && candDuration !== undefined
      ? Math.round(Math.abs(queryDuration - candDuration))
      : undefined;

  const syncDropped =
    Boolean(rawSynced) &&
    queryDuration !== undefined &&
    candDuration !== undefined &&
    Math.abs(queryDuration - candDuration) > SYNC_TOLERANCE_SEC;

  const synced = rawSynced && !syncDropped ? rawSynced : null;
  const plain = rawPlain || (rawSynced ? stripLrcTimestamps(rawSynced) : "") || null;
  if (!plain && !synced) return null;

  return {
    title: (candidate.trackName || candidate.name || "").trim(),
    artist: (candidate.artistName || "").trim(),
    album: candidate.albumName?.trim() || undefined,
    duration: candDuration,
    plain,
    synced,
    match: {
      score: Math.round(decision.score * 100) / 100,
      ...(durationDeltaSec !== undefined ? { durationDeltaSec } : {}),
      ...(syncDropped ? { syncDropped: true } : {}),
    },
  };
}

/**
 * Validate a single candidate returned from LRCLIB `/api/get` against our
 * title/artist/version/duration rules and sync tolerance.
 */
export function evaluateLyricsCandidate(
  query: CleanedLyricsQuery,
  candidate: LrcLibCandidate | null | undefined
): AcceptedLyricsMatch | null {
  if (!candidate || candidate.instrumental) return null;
  const candInput: MatchCandidateInput = {
    title: candidate.trackName || candidate.name || query.title,
    artist: candidate.artistName || query.artist,
    duration: candidate.duration,
  };
  const decision = scoreCandidate(
    { title: query.title, artist: query.artist, duration: query.duration },
    candInput
  );
  if (!decision.accepted) return null;
  return normalizeCandidatePayload(candidate, query.duration, decision);
}

/**
 * Pick the highest-scoring acceptable LRCLIB `/api/search` candidate, preferring
 * synced hits when tied closely, and dropping synced timestamps outside +/-3s.
 */
export function pickBestLyricsCandidate(
  query: CleanedLyricsQuery,
  candidates: readonly LrcLibCandidate[]
): AcceptedLyricsMatch | null {
  let best: { result: AcceptedLyricsMatch; rank: number } | null = null;

  for (const cand of candidates) {
    if (!cand || cand.instrumental) continue;
    const rawPlain = typeof cand.plainLyrics === "string" ? cand.plainLyrics.trim() : "";
    const rawSynced = typeof cand.syncedLyrics === "string" ? cand.syncedLyrics.trim() : "";
    if (!rawPlain && !rawSynced) continue;

    const candInput: MatchCandidateInput = {
      title: cand.trackName || cand.name || "",
      artist: cand.artistName || "",
      duration: cand.duration,
    };
    const decision = scoreCandidate(
      { title: query.title, artist: query.artist, duration: query.duration },
      candInput
    );
    if (!decision.accepted) continue;

    const normalized = normalizeCandidatePayload(cand, query.duration, decision);
    if (!normalized) continue;

    // Slight tie-breaker bonus (+0.03) when usable synced lyrics survive SYNC_TOLERANCE_SEC.
    const rank = decision.score + (normalized.synced ? 0.03 : 0);
    if (!best || rank > best.rank) {
      best = { result: normalized, rank };
    }
  }

  return best?.result ?? null;
}

/**
 * Broader title-only fallback scorer used when exact `track + artist` lookups
 * miss (common for Indian cinema uploads credited to labels like Sony Music
 * India / T-Series). Enforces strict title similarity and duration tolerance
 * so wrong songs or remixes are never selected.
 */
export function pickClosestDurationLyricsCandidate(
  query: CleanedLyricsQuery,
  candidates: readonly LrcLibCandidate[]
): AcceptedLyricsMatch | null {
  const queryTitleNorm = normalizeMatchTitle(query.title);
  if (!queryTitleNorm) return null;

  let best: { result: AcceptedLyricsMatch; rank: number } | null = null;
  for (const cand of candidates) {
    if (!cand || cand.instrumental) continue;
    const rawPlain = typeof cand.plainLyrics === "string" ? cand.plainLyrics.trim() : "";
    const rawSynced = typeof cand.syncedLyrics === "string" ? cand.syncedLyrics.trim() : "";
    if (!rawPlain && !rawSynced) continue;

    const candTitle = cand.trackName || cand.name || "";
    const candTitleNorm = normalizeMatchTitle(candTitle);
    const titleScore = tokenSimilarity(queryTitleNorm, candTitleNorm);
    if (titleScore < Math.max(MIN_TITLE_SIMILARITY, 0.75)) continue;

    // Delegate version-qualifier (remix/cover/karaoke/instrumental/etc.) and
    // duration-tolerance checks to scoreCandidate using blank artist.
    const candDur =
      typeof cand.duration === "number" && Number.isFinite(cand.duration) && cand.duration > 0
        ? Math.round(cand.duration)
        : undefined;
    const versionAndDurDecision = scoreCandidate(
      { title: query.title, artist: "", duration: query.duration },
      { title: candTitle, artist: "", duration: candDur },
    );
    if (!versionAndDurDecision.accepted) continue;

    let durationScore = 0.5;
    let durationDeltaSec: number | undefined;
    if (query.duration !== undefined && candDur !== undefined) {
      durationDeltaSec = Math.abs(candDur - query.duration);
      const tol = durationToleranceSec(query.duration);
      durationScore = Math.max(0, 1 - durationDeltaSec / Math.max(tol * 2, 1));
    }

    const score = Number((0.65 * titleScore + 0.35 * durationScore).toFixed(4));
    const decision: MatchDecision = {
      score,
      accepted: true,
      reasons: [],
      titleScore: Number(titleScore.toFixed(4)),
      artistScore: 0,
      ...(durationDeltaSec !== undefined ? { durationDeltaSec } : {}),
    };
    const normalized = normalizeCandidatePayload(cand, query.duration, decision);
    if (!normalized) continue;

    const rank = score + (normalized.synced ? 0.03 : 0);
    if (!best || rank > best.rank) {
      best = { result: normalized, rank };
    }
  }

  return best?.result ?? null;
}

/**
 * Combine multiple upstream lookup steps in priority order:
 *   - First step yielding a hit wins (even if an earlier step errored).
 *   - Otherwise, if ANY attempted step errored, return `"error"` (triggers 502).
 *   - Only when every step succeeded cleanly with nothing usable return `"miss"` (404).
 */
export function aggregateUpstreamResults<T>(
  results: readonly UpstreamResult<T>[]
): UpstreamResult<T> {
  let firstError: UpstreamResult<T> | null = null;
  for (const r of results) {
    if (r.kind === "hit") return r;
    if (r.kind === "error" && !firstError) firstError = r;
  }
  return firstError ?? { kind: "miss" };
}
