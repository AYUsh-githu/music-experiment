/**
 * Pure candidate-matching & scoring module for fallback stream resolution.
 *
 * WHY: When primary videoId extraction fails (or a track lacks a videoId),
 * fallback sources (iTunes, JioSaavn, yt-dlp search) query by title/artist and
 * return multiple hits. Trusting the first hit blindly can silently play a
 * remix, live version, cover, or a completely different song with a similar
 * title. This module scores and gates candidates deterministically with zero I/O.
 */
import {
  cleanArtist,
  cleanTitle,
  isYouTubeLabelChannel,
  parseTrackQuery,
  splitArtists,
} from "@/lib/shared/text";

/**
 * Minimum title token similarity [0..1] required to accept a candidate.
 * 0.60 rejects unrelated songs while tolerating small subtitle/edition variance.
 */
export const MIN_TITLE_SIMILARITY = 0.6;

/**
 * Minimum artist similarity [0..1] when both track and candidate name a real
 * artist. 0.30 rejects same-title songs by a different artist (e.g. Adele vs
 * Lionel Richie) while tolerating YouTube channel variations ("Artist - Topic").
 */
export const MIN_ARTIST_SIMILARITY = 0.3;

/**
 * Minimum absolute duration tolerance (seconds). Handles short intros/outros
 * or slight rounding differences across catalogues (8 seconds).
 */
export const MAX_DURATION_ABS_SEC = 8;

/**
 * Relative duration tolerance (6% of track duration). Combined with
 * MAX_DURATION_ABS_SEC via `max(8s, 6%)` so long tracks scale proportionally.
 */
export const MAX_DURATION_REL = 0.06;

/** Relative weights used to compute composite match score [0..1]. */
export const TITLE_WEIGHT = 0.6;
export const ARTIST_WEIGHT = 0.25;
export const DURATION_WEIGHT = 0.15;

/** Version qualifiers that fundamentally change the recording if asymmetric. */
const VERSION_MARKERS = [
  "remix",
  "karaoke",
  "instrumental",
  "cover",
  "nightcore",
  "sped up",
  "slowed",
  "8d",
  "mashup",
] as const;

/** Generic channel/label suffixes stripped from YouTube artist names. */
const ARTIST_CHANNEL_NOISE = /\b(topic|vevo|official)\b/gi;

/** Bracketed/parenthesized tag noise stripped during comparison. */
const EXTRA_BRACKET_TAGS = /\s*[\(\[][^\)\]]*[\)\]]\s*$/g;

/** Feats inside titles (e.g. "Song (feat. Artist)" or "Song ft. Artist"). */
const TITLE_FEAT_CLAUSE = /\s*[\(\[]?\s*(ft\.?|feat\.?|featuring)\s+[^\)\]]+[\)\]]?/gi;

export interface MatchTrackInput {
  title: string;
  artist: string;
  duration?: number;
}

export interface MatchCandidateInput {
  title: string;
  artist: string;
  duration?: number;
}

export interface MatchDecision {
  score: number;
  accepted: boolean;
  reasons: string[];
  titleScore: number;
  artistScore: number;
  durationDeltaSec?: number;
}

/** Strips Latin combining diacritics while preserving non-Latin scripts. */
function stripLatinDiacritics(input: string): string {
  return input.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
}

/** Normalizes text to lowercase alphanumeric/Unicode letters with spaces. */
function normalizeWords(raw: string): string {
  const stripped = stripLatinDiacritics(raw).toLowerCase();
  return stripped
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalizes a song title for matching:
 * reuses `cleanTitle` from text.ts, strips featuring clauses and trailing tags,
 * removes Latin diacritics, lowercases, and strips punctuation.
 */
export function normalizeMatchTitle(rawTitle: string): string {
  let s = cleanTitle(rawTitle ?? "");
  s = s.replace(TITLE_FEAT_CLAUSE, " ").trim();
  // Strip remaining trailing (...) or [...] tags (e.g. "[Remastered]", "(Audio)").
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(EXTRA_BRACKET_TAGS, "").trim();
  }
  return normalizeWords(s);
}

/**
 * Normalizes an artist name for matching:
 * reuses `cleanArtist` from text.ts, strips channel suffixes ("Topic", "VEVO"),
 * removes Latin diacritics, lowercases, and strips punctuation.
 */
export function normalizeMatchArtist(rawArtist: string): string {
  const cleaned = cleanArtist(rawArtist ?? "").replace(ARTIST_CHANNEL_NOISE, " ");
  return normalizeWords(cleaned);
}

/**
 * Tokenizes normalized text. For space-less CJK/Hangul strings, emits
 * overlapping character bigrams (or single chars if length === 1) so
 * non-Latin titles match accurately without spaces.
 */
function tokenize(normalized: string): string[] {
  if (!normalized) return [];
  const words = normalized.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const w of words) {
    const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(w);
    if (hasCjk && w.length >= 2) {
      for (let i = 0; i < w.length - 1; i++) {
        out.push(w.slice(i, i + 2));
      }
    } else {
      out.push(w);
    }
  }
  return out;
}

/**
 * Token-based Dice similarity [0..1] between two pre-normalized strings.
 * Empty strings never match (returns 0).
 */
export function tokenSimilarity(aNorm: string, bNorm: string): number {
  const aTokens = tokenize(aNorm);
  const bTokens = tokenize(bNorm);
  if (aTokens.length === 0 || bTokens.length === 0) return 0;

  // Use multiset counts so repeated words cannot inflate similarity past 1.
  const bCounts = new Map<string, number>();
  for (const tok of bTokens) {
    bCounts.set(tok, (bCounts.get(tok) ?? 0) + 1);
  }
  let matches = 0;
  for (const tok of aTokens) {
    const c = bCounts.get(tok) ?? 0;
    if (c > 0) {
      matches += 1;
      bCounts.set(tok, c - 1);
    }
  }
  return (2 * matches) / (aTokens.length + bTokens.length);
}

/** Detects version keywords in raw (un-cleaned) titles. */
function detectVersionMarkers(rawTitle: string): Set<string> {
  const norm = normalizeWords(rawTitle);
  const found = new Set<string>();
  for (const marker of VERSION_MARKERS) {
    const re = new RegExp(`(?:^|\\s)${marker}(?:$|\\s)`, "i");
    if (re.test(norm)) found.add(marker);
  }
  return found;
}

/** Strips a leading/trailing "artist - " or " - artist" from a normalized title. */
function stripArtistFromTitle(normTitle: string, normArtist: string): string {
  if (!normTitle || !normArtist) return normTitle;
  if (normTitle.startsWith(`${normArtist} `) && normTitle.length > normArtist.length + 1) {
    return normTitle.slice(normArtist.length + 1).trim();
  }
  if (normTitle.endsWith(` ${normArtist}`) && normTitle.length > normArtist.length + 1) {
    return normTitle.slice(0, normTitle.length - normArtist.length - 1).trim();
  }
  return normTitle;
}

function isMeaningfulArtist(normArtist: string): boolean {
  return (
    normArtist.length > 0 &&
    normArtist !== "unknown" &&
    normArtist !== "unknown artist" &&
    normArtist !== "various artists"
  );
}

/** Returns allowed duration discrepancy in seconds: max(8s, 6% of track duration). */
export function durationToleranceSec(trackDurationSec: number): number {
  return Math.max(MAX_DURATION_ABS_SEC, MAX_DURATION_REL * trackDurationSec);
}

/**
 * Scores and accepts/rejects a candidate against the requested track.
 * Pure, deterministic, no I/O.
 */
export function scoreCandidate(
  track: MatchTrackInput,
  candidate: MatchCandidateInput,
): MatchDecision {
  const reasons: string[] = [];

  const parsedTrack = parseTrackQuery(track);
  const trackArtistNorm = normalizeMatchArtist(track.artist);
  const candArtistNorm = normalizeMatchArtist(candidate.artist);

  let trackTitleNorm = normalizeMatchTitle(parsedTrack.coreTitle || track.title);
  let candTitleNorm = normalizeMatchTitle(candidate.title);
  trackTitleNorm = stripArtistFromTitle(trackTitleNorm, candArtistNorm || trackArtistNorm);
  candTitleNorm = stripArtistFromTitle(candTitleNorm, trackArtistNorm || candArtistNorm);

  const titleScore = tokenSimilarity(trackTitleNorm, candTitleNorm);
  if (!trackTitleNorm || !candTitleNorm) {
    reasons.push("empty_title");
  } else if (titleScore < MIN_TITLE_SIMILARITY) {
    reasons.push("title");
  }

  // Asymmetric remix/cover/karaoke/instrumental check on raw titles (before
  // cleanTitle strips "(Remix)").
  const trackMarkers = detectVersionMarkers(track.title);
  const candMarkers = detectVersionMarkers(candidate.title);
  for (const m of VERSION_MARKERS) {
    if (trackMarkers.has(m) !== candMarkers.has(m)) {
      reasons.push(`version:${m}`);
      break;
    }
  }

  // Artist similarity: also check spaceless match (e.g. "edsheeran" vs "ed sheeran")
  // and whether candidate artist appears inside the raw track title (YouTube
  // uploaders are sometimes record labels while the artist is in the video title).
  let artistScore = 1;
  // Label/aggregator channels (e.g. "Sony Music India", "T-Series") are not the
  // recording artist, so match on title + duration instead of rejecting the real artist.
  const bothArtistsKnown =
    isMeaningfulArtist(trackArtistNorm) &&
    isMeaningfulArtist(candArtistNorm) &&
    !isYouTubeLabelChannel(track.artist) &&
    !isYouTubeLabelChannel(candidate.artist);
  if (bothArtistsKnown) {
    const tokenSim = tokenSimilarity(trackArtistNorm, candArtistNorm);
    const trackNoSpace = trackArtistNorm.replace(/\s+/g, "");
    const candNoSpace = candArtistNorm.replace(/\s+/g, "");
    const spacelessMatch =
      trackNoSpace.length > 0 &&
      candNoSpace.length > 0 &&
      (trackNoSpace === candNoSpace ||
        trackNoSpace.includes(candNoSpace) ||
        candNoSpace.includes(trackNoSpace))
        ? 0.85
        : 0;
    const rawTitleNorm = normalizeWords(track.title);
    const artistInTitle =
      rawTitleNorm && candArtistNorm && rawTitleNorm.includes(candArtistNorm)
        ? 0.8
        : 0;

    // Multi-artist collaboration overlap: split on x, ×, &, ,, /, feat., ft.
    // so collaborating tracks match when any credited artist matches cleanly.
    const trackArtists = splitArtists(parsedTrack.artists.join(", ") || track.artist)
      .map(normalizeMatchArtist)
      .filter(isMeaningfulArtist);
    const candArtists = splitArtists(candidate.artist)
      .map(normalizeMatchArtist)
      .filter(isMeaningfulArtist);
    let collabScore = 0;
    if (trackArtists.length > 0 && candArtists.length > 0) {
      for (const ta of trackArtists) {
        const taCompact = ta.replace(/\s+/g, "");
        for (const ca of candArtists) {
          const caCompact = ca.replace(/\s+/g, "");
          if (ta === ca || (taCompact.length >= 3 && taCompact === caCompact)) {
            collabScore = Math.max(collabScore, 0.85);
          } else {
            const sim = tokenSimilarity(ta, ca);
            if (sim >= MIN_ARTIST_SIMILARITY) {
              collabScore = Math.max(collabScore, sim * 0.9);
            }
          }
        }
      }
    }

    artistScore = Math.max(tokenSim, spacelessMatch, artistInTitle, collabScore);
    if (artistScore < MIN_ARTIST_SIMILARITY) {
      reasons.push("artist");
    }
  }

  // Duration closeness: unknown on either side incurs NO penalty.
  const trackDur =
    typeof track.duration === "number" && Number.isFinite(track.duration) && track.duration > 0
      ? Math.round(track.duration)
      : 0;
  const candDur =
    typeof candidate.duration === "number" &&
    Number.isFinite(candidate.duration) &&
    candidate.duration > 0
      ? Math.round(candidate.duration)
      : 0;

  let durationScore = 1;
  let durationDeltaSec: number | undefined;
  if (trackDur > 0 && candDur > 0) {
    durationDeltaSec = Math.abs(candDur - trackDur);
    const tol = durationToleranceSec(trackDur);
    if (durationDeltaSec > tol) {
      reasons.push("duration");
      durationScore = 0;
    } else {
      durationScore = Math.max(0, 1 - durationDeltaSec / Math.max(tol * 2, 1));
    }
  }

  const score = Number(
    (
      TITLE_WEIGHT * titleScore +
      ARTIST_WEIGHT * artistScore +
      DURATION_WEIGHT * durationScore
    ).toFixed(4),
  );

  return {
    score,
    accepted: reasons.length === 0,
    reasons,
    titleScore: Number(titleScore.toFixed(4)),
    artistScore: Number(artistScore.toFixed(4)),
    ...(durationDeltaSec !== undefined ? { durationDeltaSec } : {}),
  };
}

/** Sanitizes and caps a track title to 60 characters for `[match]` logs. */
export function formatMatchLogTitle(title: string): string {
  return (title ?? "")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/**
 * Evaluates all candidates via `scoreCandidate`, logs one `[match]` line,
 * and returns the highest-scoring accepted item (or null if none qualify).
 */
export function pickBestScoredCandidate<T>(
  source: "itunes" | "youtube",
  track: MatchTrackInput,
  items: readonly T[],
  toCandidate: (item: T) => MatchCandidateInput | null,
): { item: T; decision: MatchDecision } | null {
  let bestAccepted: { item: T; decision: MatchDecision } | null = null;
  let bestOverall: { item: T; decision: MatchDecision } | null = null;

  for (const item of items) {
    const cand = toCandidate(item);
    if (!cand) continue;
    const decision = scoreCandidate(track, cand);
    if (!bestOverall || decision.score > bestOverall.decision.score) {
      bestOverall = { item, decision };
    }
    if (decision.accepted) {
      if (!bestAccepted || decision.score > bestAccepted.decision.score) {
        bestAccepted = { item, decision };
      }
    }
  }

  const safeTitle = formatMatchLogTitle(track.title);
  if (bestAccepted) {
    const durPart =
      bestAccepted.decision.durationDeltaSec !== undefined
        ? ` dur_delta=${bestAccepted.decision.durationDeltaSec}s`
        : "";
    console.info(
      `[match] source=${source} accepted=true score=${bestAccepted.decision.score.toFixed(2)}${durPart} title="${safeTitle}"`,
    );
    return bestAccepted;
  }

  const bestScore = bestOverall ? bestOverall.decision.score.toFixed(2) : "0.00";
  const reason = bestOverall?.decision.reasons[0] ?? "no_candidates";
  console.warn(
    `[match] source=${source} accepted=false best=${bestScore} reason=${reason} title="${safeTitle}"`,
  );
  return null;
}
