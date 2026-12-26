import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  matchTracksWithItunesBatch,
  matchUnmatchedWithDeezerBatch,
} from "@/lib/server/sources/iTunesSource";
import { SEARCH_FILTER_VERSION } from "@/lib/server/searchFilter";
import type { Track } from "@/lib/types";

function yt(id: string, title: string, artist: string, duration: number): Track {
  return {
    id: `yt:${id}`,
    source: "youtube",
    videoId: id,
    title,
    artist,
    duration,
    artwork: "https://i.ytimg.com/old.jpg",
    matched: false,
  };
}

describe("batched metadata enrichment", () => {
  it("bumps SEARCH_FILTER_VERSION so stale cached searches roll cleanly", () => {
    assert.ok(SEARCH_FILTER_VERSION >= 2);
  });

  it("matches label-channel tracks on title and duration and sets artist, album, artwork, matched", () => {
    const tracks = [
      yt("vid1", "Kesariya", "Sony Music India", 268),
      yt("vid2", "Completely Unmatched", "Unknown Channel", 190),
    ];

    const out = matchTracksWithItunesBatch(tracks, [
      {
        trackName: "Kesariya",
        artistName: "Pritam & Arijit Singh",
        collectionName: "Brahmastra (Original Motion Picture Soundtrack)",
        trackTimeMillis: 268_000,
        artworkUrl100: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
      },
      {
        trackName: "Different Song",
        artistName: "Other Artist",
        collectionName: "Other Album",
        trackTimeMillis: 190_000,
        artworkUrl100: "https://is1-ssl.mzstatic.com/image/other/100x100bb.jpg",
      },
    ]);

    assert.equal(out[0].artist, "Pritam & Arijit Singh");
    assert.equal(out[0].album, "Brahmastra (Original Motion Picture Soundtrack)");
    assert.equal(out[0].artwork, "https://is1-ssl.mzstatic.com/image/600x600bb.jpg");
    assert.equal(out[0].matched, true);

    assert.equal(out[1].artist, "Unknown Channel");
    assert.equal(out[1].album, undefined);
    assert.equal(out[1].matched, false);
  });

  it("fills unmatched rows from Deezer without overwriting already-matched rows", () => {
    const alreadyMatched: Track = {
      ...yt("vid1", "Track One", "Real Artist", 200),
      album: "iTunes Album",
      matched: true,
    };
    const unmatched = yt("vid2", "Night Drive", "T-Series", 215);

    const out = matchUnmatchedWithDeezerBatch([alreadyMatched, unmatched], [
      {
        title: "Track One",
        duration: 200,
        artist: { name: "Wrong Deezer Artist" },
        album: { title: "Deezer Album" },
      },
      {
        title: "Night Drive",
        duration: 215,
        artist: { name: "Synth Artist" },
        album: { title: "Neon Nights", cover_big: "https://cdn.deezer.example/cover.jpg" },
      },
    ]);

    assert.equal(out[0].artist, "Real Artist");
    assert.equal(out[0].album, "iTunes Album");

    assert.equal(out[1].artist, "Synth Artist");
    assert.equal(out[1].album, "Neon Nights");
    assert.equal(out[1].artwork, "https://cdn.deezer.example/cover.jpg");
    assert.equal(out[1].matched, true);
  });
});
