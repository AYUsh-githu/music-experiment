"use client";

/**
 * TEMPORARY verification route (deleted after the screenshot). Renders the new
 * library pieces with mock props so the populated states — tiles over artwork,
 * the column table, the card grid, grouped albums/artists — can be inspected
 * without writing anything to the real IndexedDB library.
 */
import type { Track } from "@/lib/types";
import LibraryTiles from "@/components/library/LibraryTiles";
import LibraryShelves from "@/components/library/LibraryShelves";
import LibrarySongsTable from "@/components/library/LibrarySongsTable";
import LibraryGroups from "@/components/library/LibraryGroups";
import { useState } from "react";
import type { Playlist } from "@/lib/client/db";

const art = (i: number) => `https://picsum.photos/seed/sonic${i}/300/300`;

const mk = (i: number, album: string, artist: string): Track => ({
  id: `yt:mock${i}` as Track["id"],
  source: "youtube",
  videoId: `mock${i}`,
  title: ["Die With A Smile", "Shape of You", "Perfect", "Blinding Lights", "Loser"][i % 5],
  artist,
  album,
  duration: [191, 233, 263, 200, 224][i % 5],
  artwork: art(i),
});

const pool = Array.from({ length: 8 }, (_, i) =>
  mk(i, i % 3 === 0 ? "After Hours" : "Divide", i % 2 === 0 ? "Lady Gaga, Bruno Mars" : "Ed Sheeran"),
);

export default function Libcheck() {
  const [sort, setSort] = useState<"recent" | "title" | "artist" | "duration">("recent");
  const [view, setView] = useState<"list" | "grid">("list");
  const playlists: Playlist[] = Array.from({ length: 5 }, (_, i) => ({
    id: `p${i}`,
    name: ["Chill Vibes", "Workout Energy", "Focus Mode", "Party Hits", "Late Night"][i],
    createdAt: 1_700_000_000_000 - i * 86400000,
    tracks: pool.slice(0, 4),
  }));

  return (
    <div className="flex flex-col gap-6 p-4">
      <LibraryTiles
        stats={{
          liked: 1248,
          playlists: 24,
          history: 96,
          albums: 86,
          art: { liked: art(1), playlists: art(2), history: art(3), albums: art(4) },
        }}
        canHover
        onPick={() => {}}
      />
      <LibraryShelves
        playlists={playlists}
        historyTracks={pool.slice(0, 5)}
        canHover
        expandedId={null}
        onTogglePlaylist={() => {}}
        onPlayHistory={() => {}}
        onSeeAll={() => {}}
        createSlot={<button type="button">+ New playlist</button>}
      />
      <LibrarySongsTable
        rows={pool.map((track, i) => ({
          track,
          album: track.album,
          added: i < 4 ? `${i + 2} days ago` : null,
        }))}
        totalCount={pool.length}
        query=""
        sort={sort}
        onSort={setSort}
        view={view}
        onView={setView}
        canHover
        onPlay={() => {}}
      />
      <LibraryGroups
        title="Albums in your library"
        canHover
        groups={[
          {
            key: "a1",
            name: "Divide",
            subtitle: "Ed Sheeran",
            meta: "4 songs",
            art: pool[1],
            tracks: pool.slice(0, 4),
          },
          {
            key: "a2",
            name: "After Hours",
            subtitle: "The Weeknd",
            meta: "2 songs",
            art: pool[3],
            tracks: pool.slice(0, 2),
          },
        ]}
        onPlay={() => {}}
        emptyNote="none"
      />
    </div>
  );
}