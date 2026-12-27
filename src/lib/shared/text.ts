/**
 * Shared title/artist cleaning helpers used by the streaming-fallback chain,
 * YouTube metadata normalization, and lyrics lookup.
 *
 * Strips benign YouTube marketing clutter (pipe suffixes, "(Official Lyric Video)",
 * "(Official Video Remastered)", "Full Video:", "Video Song", trailing language
 * tags, quotes) while PRESERVING real version qualifiers (Live, Acoustic, Strings,
 * Remix, Slowed, Reverb, Instrumental, Cover).
 */

/** Pipe-delimited YouTube channel/movie/label suffixes (e.g. "| Dhanush | Sai Pallavi"). */
const PIPE_TAIL_RE = /\s+\|.*$/;

/** Leading YouTube wrapper prefixes (e.g. "Full Video:", "Lyrical Video:", "Official Video:", "RRR:"). */
const LEADING_WRAPPER_PREFIX_RE =
  /^\s*(?:full\s+(?:video|audio)\s*(?:song)?|full\s+song|lyrical(?:\s+(?:video|audio))?|video\s+song|audio\s+song|official\s+(?:music\s+|lyric(?:s)?\s+)?(?:video|audio|visualizer)|music\s+video|lyric(?:s)?\s+video|rrr)\s*[:\-–—]\s*/i;

/** Benign parenthesized/bracketed YouTube wrapper tags (never strips standalone Remix/Live/Acoustic/etc.). */
const WRAPPER_TAG_RE =
  /\s*[\(\[](?:\s*(?:official\s*(?:music\s*|lyric(?:s)?\s*|performance\s*)?(?:video|audio|visualizer|mv)(?:\s*(?:remaster(?:ed)?|hd|4k|8k|uhd|hq))*|performance\s+video|full\s+video|full\s+song|extended(?:\s+(?:version|mix|cut))?|lyric(?:s)?\s*video|lyrical(?:\s*video)?|music\s*video|remix\s*\/\s*lyric(?:s)?\s*video|live\s+from\s+[^)\]]+|from\s+["'“”][^"'“”]+["'“”]|lyrics?|visualizer|audio|video\s*song|full\s*(?:video\s*)?song|remaster(?:ed)?|8k\s*\/\s*4k|4k\s*\/\s*8k|hd|4k|8k|uhd|hq|mv|m\/v|explicit|clean(?:\s*version)?|color\s*coded)\s*)[\)\]]\s*/gi;

/** Trailing bare `From "Movie"` clause outside parentheses. */
const TRAILING_FROM_QUOTE_RE = /\s+[-–—]?\s*from\s+["'“”][^"'“”]+["'“”]\s*$/i;

/** Trailing bare YouTube wrapper phrases (e.g. "Video Song", "Full Video Song", "Official Video", "8K/4K", "Full Song"). */
const BARE_WRAPPER_TAIL_RE =
  /\s+(?:official\s+(?:music\s+|lyric(?:s)?\s+|performance\s+)?(?:video|audio|visualizer)|performance\s+video|full\s+(?:video\s+|audio\s+)?song|full\s+video|video\s+song|lyric(?:s)?\s+video|music\s+video|audio\s+song|lyrical\s+video|extended(?:\s+(?:version|mix|cut))?|8k\s*\/\s*4k|4k\s*\/\s*8k|4k|hd|uhd|8k|rrr)\s*$/i;

/** Trailing language tags in parens (e.g. "(Tamil)", "(Hindi)", "(Telugu)"). */
const TRAILING_LANG_TAG_RE =
  /\s*\(\s*(?:tamil|hindi|telugu|malayalam|kannada|punjabi|bengali|marathi|english|spanish|korean|japanese|french|german|arabic)\s*\)\s*$/i;

/** Trailing bare "Song" only safe to remove when a wrapper prefix or language tag was stripped. */
const TRAILING_BARE_SONG_RE = /\s+song\s*$/i;

/** Generic channel/label suffixes stripped when comparing a title prefix to a channel name. */
const CHANNEL_TOPIC_RE = /\s*-\s*topic$/i;
const CHANNEL_VEVO_RE = /(?:\s+|(?<=[a-z0-9]))vevo$/i;
const CHANNEL_SUFFIX_RE = /\s+(?:official|uploads|channel)$/i;
const CHANNEL_LABEL_RE =
  /\b(?:sony\s*music(?:\s+(?:india|south|entertainment|telugu|tamil))?|t-?series(?:\s+(?:telugu|apna\s+punjab|tamil|hindi|bhakti\s+sagar))?|zee\s*music(?:\s+company)?|yrf|yash\s*raj(?:\s+films)?|tips\s*(?:official|music)?|saregama(?:\s+(?:music|telugu|tamil|hindi))?|aditya\s*music|lahari\s*music|think\s*music(?:\s+india)?|junglee\s*music|dharma\s*productions|watertower\s*music|times\s*music|speed\s*records|universal\s*music|warner\s*music|atlantic\s*records|republic\s*records|columbia\s*records|interscope|7clouds|vibe\s*music|taj\s*tracks|latinhype|royal\s*music|syrebralvibes|mrsuicidesheep|trap\s*nation|nocopyrightsounds|ncs|vevo|topic|records|recordings|uploads|channel|music\s+india|music\s+telugu|music\s+tamil)\b/i;

/** Version qualifiers that fundamentally distinguish a non-studio/derivative recording. */
const NON_ORIGINAL_VERSION_RE =
  /\b(?:cover|slowed|reverb|slowverb|edit\s+audio|nightcore|sped\s+up|karaoke|instrumental|remix|live|acoustic|strings)\b/i;

/** Multi-artist delimiter pattern for splitting collaboration strings. */
const ARTIST_SPLIT_RE = /\s*(?:,|&|\/|\bx\b|\b×\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i;

/** Benign single-token pipe tails that are NOT film/actor credits (e.g. "| 4K"). */
const BENIGN_PIPE_SEGMENT_RE =
  /^(?:4k|8k|hd|uhd|hq|full\s*song|official\s*(?:video|audio|music\s*video)|lyric(?:s|al)?|audio|video|remastered|clean|explicit)$/i;

/** Surrounding straight or curly quotes around a core title (e.g. `'Ethereal'`). */
function stripSurroundingQuotes(s: string): string {
  const trimmed = s.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (
      (first === "'" && last === "'") ||
      (first === '"' && last === '"') ||
      (first === "‘" && last === "’") ||
      (first === "“" && last === "”")
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/** True when a YouTube title contains meaningful pipe-delimited film/credit tails. */
export function hasMeaningfulPipeCredits(rawTitle: string): boolean {
  const parts = (rawTitle ?? "").split("|").slice(1);
  let meaningful = 0;
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!BENIGN_PIPE_SEGMENT_RE.test(trimmed)) meaningful += 1;
  }
  return meaningful >= 2;
}

/** Normalizes a YouTube channel display name for display/comparison (never empties it). */
export function stripYouTubeChannelNoise(rawChannel: string): string {
  const original = (rawChannel ?? "").replace(/\s+/g, " ").trim();
  if (!original) return "";
  let cleaned = original.replace(CHANNEL_TOPIC_RE, "").trim();
  cleaned = cleaned.replace(CHANNEL_VEVO_RE, "").trim();
  cleaned = cleaned.replace(CHANNEL_SUFFIX_RE, "").trim();
  cleaned = cleaned.replace(/(?<=[a-z0-9])(?:Official|Channel|Uploads)$/, "").trim();
  return cleaned || original;
}

/** True when a channel name looks like a record label / aggregator rather than an artist. */
export function isYouTubeLabelChannel(rawChannel: string): boolean {
  return CHANNEL_LABEL_RE.test((rawChannel ?? "").trim());
}

function artistComparable(s: string): string {
  return stripYouTubeChannelNoise(cleanArtist(s))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function namesMatchChannel(candidate: string, channel: string): boolean {
  const ca = artistComparable(candidate);
  const ch = artistComparable(channel);
  if (!ca || !ch) return false;
  if (ca === ch) return true;
  if (ca.length >= 4 && ch.length >= 4 && (ch.includes(ca) || ca.includes(ch))) {
    // Guard against matching a huge label string to an unrelated tiny token.
    return Math.min(ca.length, ch.length) / Math.max(ca.length, ch.length) >= 0.6;
  }
  return false;
}

/**
 * Splits a collaboration string into individual trimmed artist names.
 * E.g. `"TXMY x Freya Ridings"` -> `["TXMY", "Freya Ridings"]`.
 */
export function splitArtists(raw: string): string[] {
  const s = (raw ?? "").trim();
  if (!s) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of s.split(ARTIST_SPLIT_RE)) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/** True if the raw title contains a real version qualifier (not just YouTube wrapper noise). */
export function hasVersionQualifier(rawTitle: string): boolean {
  return NON_ORIGINAL_VERSION_RE.test(rawTitle ?? "");
}

/**
 * Strips benign YouTube tag clutter from a song title while preserving real
 * version qualifiers such as `(Remix)`, `(Live)`, `(Acoustic)`, `(Cover)`.
 */
export function cleanTitle(title: string): string {
  let t = (title ?? "").trim();
  t = t.replace(PIPE_TAIL_RE, "").trim();
  const hadLeadingPrefix = LEADING_WRAPPER_PREFIX_RE.test(t);
  if (hadLeadingPrefix) {
    t = t.replace(LEADING_WRAPPER_PREFIX_RE, "").trim();
  }
  let strippedLangOrWrapper = hadLeadingPrefix;
  for (let i = 0; i < 4; i++) {
    const prev = t;
    const afterTags = t.replace(WRAPPER_TAG_RE, " ");
    const afterFrom = afterTags.replace(TRAILING_FROM_QUOTE_RE, "");
    const afterBare = afterFrom.replace(BARE_WRAPPER_TAIL_RE, "");
    const afterLang = afterBare.replace(TRAILING_LANG_TAG_RE, "");
    if (afterLang !== afterBare) strippedLangOrWrapper = true;
    t = afterLang.replace(/\s+/g, " ").trim();
    if (t === prev) break;
  }
  if (strippedLangOrWrapper && hadLeadingPrefix) {
    t = t.replace(TRAILING_BARE_SONG_RE, "").trim();
  }
  return stripSurroundingQuotes(t);
}

/** Pattern for a featuring-artist clause and its leading separator. */
const FEAT_PATTERN = /\s+(?:ft\.?|feat\.?|featuring)\s+.+$/i;

/**
 * Strips a " ft. X" / " feat. X" clause from an artist string.
 */
export function cleanArtist(artist: string): string {
  return (artist ?? "").trim().replace(FEAT_PATTERN, "").trim();
}

export interface ParsedYouTubeMetadata {
  title: string;
  artist: string;
}

/**
 * Normalizes a raw YouTube video title + channel/uploader name into display
 * `{ title, artist }` pairs.
 *
 * Guarantees:
 *  - Channel/label names (Sony Music India, T-Series, Queen Official, VEVO,
 *    Topic) NEVER overwrite the song title.
 *  - If `"A - B"` has `A` matching the channel/artist, `B` is the song title.
 *  - If `"A - B"` appears with film/credit pipe tails (`| Ranbir | Pritam | Arijit`)
 *    and neither matches the channel, `A` is kept as the song title.
 *  - Whenever uncertain, returns the cleaned original title unchanged rather
 *    than substituting the channel name.
 */
export function parseYouTubeMetadata(
  rawTitle: string,
  rawChannel: string,
): ParsedYouTubeMetadata {
  const safeRawTitle = (rawTitle ?? "").replace(/\s+/g, " ").trim();
  const cleanChannel = stripYouTubeChannelNoise(rawChannel);
  let artist = cleanChannel || "Unknown";

  if (!safeRawTitle) {
    return { title: "", artist };
  }

  let title = cleanTitle(safeRawTitle);
  const hasCreditPipes = hasMeaningfulPipeCredits(safeRawTitle);
  const isLabel = isYouTubeLabelChannel(rawChannel);

  const dashMatch = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const left = stripSurroundingQuotes(dashMatch[1].trim());
    const right = stripSurroundingQuotes(dashMatch[2].trim());
    if (left && right) {
      const leftMatchesChannel = namesMatchChannel(left, artist);
      const rightMatchesChannel = namesMatchChannel(right, artist);
      const leftIsCollab = splitArtists(left).length > 1;

      if (leftMatchesChannel && !rightMatchesChannel) {
        title = right;
      } else if (rightMatchesChannel && !leftMatchesChannel) {
        title = left;
      } else if (leftIsCollab) {
        title = right;
        if (isLabel && !isYouTubeLabelChannel(left)) {
          artist = left;
        }
      } else if (hasCreditPipes && !isYouTubeLabelChannel(left)) {
        // Indian cinema pattern: "Kesariya - Brahmāstra | Actor | Composer | Singer"
        title = left;
      } else if (isLabel && !isYouTubeLabelChannel(left)) {
        // Label channel upload with "Artist - Song Title": extract real artist.
        artist = left;
        title = right;
      }
    }
  }

  title = stripSurroundingQuotes(title).trim();

  // Strip trailing featuring clauses from normalized title when the artist was
  // extracted separately from an "Artist - Title ft. X" upload.
  if (dashMatch && FEAT_PATTERN.test(title)) {
    const withoutFeat = title.replace(FEAT_PATTERN, "").trim();
    if (withoutFeat) title = withoutFeat;
  }

  // Safety net: never allow the channel/uploader name to overwrite the song title
  // when the raw title had more substance than just the channel name.
  if (!title || (namesMatchChannel(title, rawChannel) && !namesMatchChannel(safeRawTitle, rawChannel))) {
    const fallbackCleaned = cleanTitle(safeRawTitle);
    title =
      fallbackCleaned && !namesMatchChannel(fallbackCleaned, rawChannel)
        ? fallbackCleaned
        : safeRawTitle;
  }

  return { title, artist };
}

export interface ParsedTrackQuery {
  coreTitle: string;
  artists: string[];
  primaryArtist: string;
  query: string;
  fallbackQuery: string | null;
  hasVersionQualifier: boolean;
}

/**
 * Parses a noisy YouTube title + artist pair into structured lookup fields.
 * Handles embedded `Artist - 'Title' (Official Lyric Video)` patterns, strips
 * benign YouTube wrappers, preserves real version qualifiers, and produces a
 * clean fallback query only when safe (no derivative version qualifier).
 */
export function parseTrackQuery(track: {
  title: string;
  artist: string;
}): ParsedTrackQuery {
  const rawTitle = track.title ?? "";
  const rawArtist = track.artist ?? "";
  const versionQualified = hasVersionQualifier(rawTitle);
  const hasCreditPipes = hasMeaningfulPipeCredits(rawTitle);

  let title = cleanTitle(rawTitle);
  const artistFromField = stripYouTubeChannelNoise(cleanArtist(rawArtist));
  let artists = splitArtists(artistFromField);

  // Detect embedded "Artist - Title" or "Title - Movie" pattern inside the cleaned title.
  const dashMatch = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const left = stripSurroundingQuotes(dashMatch[1].trim());
    const right = stripSurroundingQuotes(dashMatch[2].trim());
    if (left && right) {
      const leftArtists = splitArtists(left);
      const rightArtists = splitArtists(right);
      const leftMatchesField = leftArtists.some((a) => namesMatchChannel(a, artistFromField));
      const rightMatchesField = rightArtists.some((a) => namesMatchChannel(a, artistFromField));

      if (leftMatchesField && !rightMatchesField) {
        title = right;
        artists = splitArtists(`${left}, ${artistFromField}`);
      } else if (rightMatchesField && !leftMatchesField) {
        title = left;
        artists = splitArtists(`${right}, ${artistFromField}`);
      } else if (!artistFromField || leftArtists.length > 1) {
        title = right;
        artists = splitArtists(`${left}, ${artistFromField}`);
      } else if (hasCreditPipes) {
        // Film/credit title pattern (e.g. "Kesariya - Brahmāstra | ..."): keep left as song title.
        title = left;
      }
    }
  }

  title = stripSurroundingQuotes(title);
  const primaryArtist = artists[0] ?? artistFromField;
  const queryArtist = artists.length > 0 ? artists[0] : artistFromField;
  const query = `${title} ${queryArtist}`.trim();

  // Only offer a simplified fallback query when the raw title does not carry
  // a derivative/version qualifier (Cover, Slowed, Reverb, Live, Remix, etc.).
  const rawFallbackArtist =
    artistFromField && artistFromField.toLowerCase() !== queryArtist.toLowerCase()
      ? artistFromField
      : artists[1] ?? "";
  const candidateFallback =
    rawFallbackArtist && !isYouTubeLabelChannel(rawFallbackArtist)
      ? `${title} ${rawFallbackArtist}`.trim()
      : title.trim();
  const fallbackQuery =
    !versionQualified && candidateFallback && candidateFallback.toLowerCase() !== query.toLowerCase()
      ? candidateFallback
      : null;

  return {
    coreTitle: title,
    artists,
    primaryArtist,
    query,
    fallbackQuery,
    hasVersionQualifier: versionQualified,
  };
}

/**
 * Builds the canonical `<title> <artist>` search query for a track, cleaned.
 */
export function cleanTrackQuery(track: {
  title: string;
  artist: string;
}): string {
  return parseTrackQuery(track).query;
}