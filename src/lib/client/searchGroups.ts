/**
 * searchGroups — turns the FLAT track list `/api/search` returns into the
 * sections the search page shows: Songs, Artists, Albums (and, downstream, the
 * user's own Playlists).
 *
 * WHY client-side: the backend contract (`SearchResponse = { ok, results: Track[] }`)
 * only ever answers with playable tracks — there is no artist/album/playlist
 * endpoint and `SearchOpts.filter` is advisory. Grouping here means the API, the
 * resolver and every source stay exactly as they are while the UI can still
 * offer the sections the design asks for. Nothing is invented: an artist row is
 * real only because N real tracks carry that artist string.
 *
 * Pure functions over the response, so a section can never disagree with the
 * rows on screen.
 */
import type { Track } from "@/lib/types";

/** A named artist plus every returned track that carries it. */
export interface ArtistGroup {
  name: string;
  tracks: Track[];
  /** Representative track — its artwork is the tile, its title the caption. */
  sample: Track;
}

/** A named album plus the tracks that carry it, scoped to one artist string. */
export interface AlbumGroup extends ArtistGroup {
  artist: string;
}

/** Most matches first, ties alphabetical: the same response always renders in
 *  the same order, so a re-render never reshuffles the page under the reader. */
function byMatchesThenName(
  a: { tracks: Track[]; name: string },
  b: { tracks: Track[]; name: string },
) {
  return b.tracks.length - a.tracks.length || a.name.localeCompare(b.name);
}

/** Blank/whitespace strings would render an empty, untappable row: skip them. */
function clean(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "";
}

/**
 * Group the response by artist name, best-matching first.
 *
 * Keyed case-insensitively, like `groupByAlbum`, and for the same reason: the
 * artist string comes from whichever backend answered, so one response can carry
 * "Tame Impala" from YouTube and "tame impala" from Saavn for the same person.
 * A case-sensitive key rendered TWO artist rows for one artist, and split their
 * track counts in half — which also halved the dominance ratio `kindOfQuery`
 * reads. The DISPLAY name is the first-seen casing, so the row still looks like
 * the API wrote it rather than lowercased.
 */
export function groupByArtist(tracks: Track[]): ArtistGroup[] {
  const buckets = new Map<string, { name: string; tracks: Track[] }>();
  for (const track of tracks) {
    const name = clean(track.artist);
    if (!name) continue;
    const key = name.toLowerCase();
    const bucket = buckets.get(key);
    if (bucket) bucket.tracks.push(track);
    else buckets.set(key, { name, tracks: [track] });
  }
  return [...buckets.values()]
    .map((group) => ({ name: group.name, tracks: group.tracks, sample: group.tracks[0] }))
    .sort(byMatchesThenName);
}

/**
 * Group the response by album. Keyed on artist + album, because two artists can
 * release something with the same title and merging them would be wrong. Tracks
 * with no `album` (the field is optional) are simply not grouped, which is why
 * the Albums section can legitimately be absent for a given search.
 */
export function groupByAlbum(tracks: Track[]): AlbumGroup[] {
  const buckets = new Map<string, AlbumGroup>();
  for (const track of tracks) {
    const name = clean(track.album);
    if (!name) continue;
    const artist = clean(track.artist) || "Unknown artist";
    const key = `${artist.toLowerCase()}::${name.toLowerCase()}`;
    const existing = buckets.get(key);
    if (existing) existing.tracks.push(track);
    else buckets.set(key, { name, artist, tracks: [track], sample: track });
  }
  return [...buckets.values()]
    .map((group) => ({ ...group, sample: group.tracks[0] }))
    .sort(byMatchesThenName);
}

/**
 * The artist names a response mentions most often, for the "Popular searches"
 * panel fed by /api/trending. A name only qualifies when at least `minMentions`
 * tracks carry it, so one stray cover version can never become a suggestion.
 */
export function topArtistNames(
  tracks: Track[],
  limit = 5,
  minMentions = 2,
): string[] {
  return groupByArtist(tracks)
    .filter((group) => group.tracks.length >= minMentions)
    .slice(0, limit)
    .map((group) => group.name);
}

/**
 * What a finished search actually looked like, as one honest word — used to
 * caption a recent-search row (the design shows a type under each term).
 *
 * Derived from the response that produced it, never from the text: an exact
 * artist match reads "Artist", an exact album match "Album", a majority of
 * tracks by one artist named inside the query still reads "Artist", and
 * anything else is a song. Returns "Song" rather than guessing a type we have
 * no data for (there is no podcast or audiobook source).
 */
export function kindOfQuery(
  query: string,
  tracks: Track[],
): "Artist" | "Album" | "Song" {
  const q = clean(query).toLowerCase();
  if (!q || tracks.length === 0) return "Song";
  const artists = new Set<string>();
  const albums = new Set<string>();
  for (const track of tracks) {
    if (track.artist) artists.add(track.artist.trim().toLowerCase());
    if (track.album) albums.add(track.album.trim().toLowerCase());
  }  if (artists.has(q)) return "Artist";
  if (albums.has(q)) return "Album";
  // A dominant artist whose name appears in the query: the user was looking for
  // that artist, even if they typed it differently ("arijit singh best").
  const top = groupByArtist(tracks)[0];
  if (
    top &&
    top.tracks.length / tracks.length >= 0.6 &&
    q.includes(top.name.toLowerCase())
  ) {
    return "Artist";
  }
  return "Song";
}
