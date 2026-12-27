import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cleanArtist,
  cleanTitle,
  cleanTrackQuery,
  parseTrackQuery,
  parseYouTubeMetadata,
} from "@/lib/server/text";
import {
  buildLyricsQuery,
  pickClosestDurationLyricsCandidate,
} from "@/lib/server/lyricsMatch";
import {
  durationToleranceSec,
  normalizeMatchArtist,
  normalizeMatchTitle,
  scoreCandidate,
} from "@/lib/server/match";

describe("text cleaners & match normalizers", () => {
  it("cleanTitle strips benign YouTube clutter while preserving real version qualifiers", () => {
    const cases: Array<[string, string]> = [
      ["Blinding Lights (Official Video)", "Blinding Lights"],
      ["Shape of You (Official Music Video)", "Shape of You"],
      ["Hello (OFFICIAL AUDIO)", "Hello"],
      ["Golden Hour (Official Visualizer)", "Golden Hour"],
      ["Midnight City (Lyrics)", "Midnight City"],
      ["Instant Crush (Remix)", "Instant Crush (Remix)"],
      ["Hotel California [Live]", "Hotel California [Live]"],
      ["Song Name (Official Video) [Live]", "Song Name [Live]"],
      ["Alakaa Lona (Tamil) Video Song | Dhanush | Sai Pallavi", "Alakaa Lona"],
      ["Queen - Bohemian Rhapsody (Official Video Remastered)", "Queen - Bohemian Rhapsody"],
      ["Naatu Naatu Full Video Song (Telugu) | RRR", "Naatu Naatu"],
      ["Full Video: Naatu Naatu Song (Telugu) | RRR Songs | NTR,Ram Charan", "Naatu Naatu"],
      ["Training Season (Live from the Royal Albert Hall) [Official Performance Video]", "Training Season"],
      ["Die For You (Remix / Lyric Video)", "Die For You"],
      ["Kesariya (From \"Brahmastra\")", "Kesariya"],
      ['Kesariya - From "Brahmastra"', "Kesariya"],
      ["Kesariya 8K/4K", "Kesariya"],
      ["Kesariya Full Song", "Kesariya"],
      ["Naacho Naacho (Full Video) RRR", "Naacho Naacho"],
      ["RRR: Naatu Naatu Song", "Naatu Naatu"],
      ["The Weeknd - Starboy (Extended)", "The Weeknd - Starboy"],
      ["Track (Part 2) Radio Mix", "Track (Part 2) Radio Mix"],
      ["   Plain Song   ", "Plain Song"],
      ["", ""],
    ];
    for (const [input, expected] of cases) {
      assert.equal(cleanTitle(input), expected, `cleanTitle(${JSON.stringify(input)})`);
    }
  });

  it("parseYouTubeMetadata never overwrites the song title with the channel/label name", () => {
    assert.deepEqual(
      parseYouTubeMetadata(
        "Queen - Bohemian Rhapsody (Official Video Remastered)",
        "Queen Official",
      ),
      { title: "Bohemian Rhapsody", artist: "Queen" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "Kesariya - Brahmāstra | Ranbir Kapoor | Alia Bhatt | Pritam | Arijit Singh",
        "Sony Music India",
      ),
      { title: "Kesariya", artist: "Sony Music India" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "Naatu Naatu Full Video Song (Telugu) | RRR",
        "T-Series Telugu",
      ),
      { title: "Naatu Naatu", artist: "T-Series Telugu" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "Full Video: Naatu Naatu Song (Telugu) | RRR Songs | NTR,Ram Charan | MM Keeravaani | SS Rajamouli",
        "T-Series Telugu",
      ),
      { title: "Naatu Naatu", artist: "T-Series Telugu" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "Arijit Singh - Kesariya (Official Video)",
        "Sony Music India",
      ),
      { title: "Kesariya", artist: "Arijit Singh" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "Hans Zimmer - Cornfield Chase (Audio)",
        "WaterTower Music",
      ),
      { title: "Cornfield Chase", artist: "Hans Zimmer" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "The Weeknd - Starboy ft. Daft Punk",
        "7clouds",
      ),
      { title: "Starboy", artist: "The Weeknd" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "The Weeknd - Starboy (Extended)",
        "7clouds",
      ),
      { title: "Starboy", artist: "The Weeknd" },
    );

    assert.deepEqual(
      parseYouTubeMetadata(
        "RRR: Naatu Naatu Song",
        "T-Series Telugu",
      ),
      { title: "Naatu Naatu", artist: "T-Series Telugu" },
    );

    // Hans Zimmer - Time (Official Audio) produces clean query for Saavn/iTunes
    const timeParsed = parseTrackQuery({
      title: "Hans Zimmer - Time (Official Audio)",
      artist: "Hans Zimmer",
    });
    assert.equal(timeParsed.coreTitle, "Time");
    assert.equal(timeParsed.query, "Time Hans Zimmer");

    // Lyrics query keeps Kesariya as title (never flips to artist="Kesariya", title="Brahmāstra")
    const kesariyaLyrics = buildLyricsQuery(
      "Kesariya - Brahmāstra | Ranbir Kapoor | Alia Bhatt | Pritam | Arijit Singh",
      "Sony Music India",
      undefined,
      173,
    );
    assert.equal(kesariyaLyrics.title, "Kesariya");

    // Title-only fallback picks closest duration match and ignores unrelated/remix hits
    const picked = pickClosestDurationLyricsCandidate(kesariyaLyrics, [
      { trackName: "Kesariya (Club Remix)", artistName: "DJ", duration: 174, plainLyrics: "r" },
      { trackName: "Kesariya", artistName: "Pritam, Arijit Singh", duration: 268, plainLyrics: "long" },
      { trackName: "Kesariya", artistName: "Pritam, Arijit Singh", duration: 175, plainLyrics: "short" },
    ]);
    assert.ok(picked);
    assert.equal(picked.duration, 175);
  });

  it("parseTrackQuery and scoreCandidate handle real-world Vercel log cases", () => {
    const ethereal = parseTrackQuery({
      title: "TXMY x Freya Ridings - 'Ethereal' (Official Lyric Video)",
      artist: "Freya Ridings",
    });
    assert.equal(ethereal.coreTitle, "Ethereal");
    assert.equal(ethereal.hasVersionQualifier, false);
    assert.ok(ethereal.artists.includes("TXMY"));
    assert.ok(ethereal.artists.includes("Freya Ridings"));

    // Original Ethereal by TXMY matches collaboration query
    const etherealMatch = scoreCandidate(
      { title: "TXMY x Freya Ridings - 'Ethereal' (Official Lyric Video)", artist: "Freya Ridings" },
      { title: "Ethereal", artist: "TXMY" },
    );
    assert.equal(etherealMatch.accepted, true);

    // Cover / unrelated tracks remain rejected
    const coverMatch = scoreCandidate(
      { title: "TXMY x Freya Ridings - 'Ethereal' (Official Lyric Video)", artist: "Freya Ridings" },
      { title: "Ethereal (cover) | TXMY x Freya Ridings", artist: "Some Cover Artist" },
    );
    assert.equal(coverMatch.accepted, false);

    const coverByRin = scoreCandidate(
      { title: "TXMY x Freya Ridings - 'Ethereal' (Official Lyric Video)", artist: "Freya Ridings" },
      { title: "Freya Ridings/Txmy - Ethereal | Cover by Rin", artist: "Rin" },
    );
    assert.equal(coverByRin.accepted, false);

    // Derivative track does NOT generate a studio-original fallback query
    const coverTrack = parseTrackQuery({
      title: "Ethereal (Cover)",
      artist: "Freya Ridings",
    });
    assert.equal(coverTrack.hasVersionQualifier, true);
    assert.equal(coverTrack.fallbackQuery, null);

    // Timeless collaboration matches primary artist cleanly
    const timelessMatch = scoreCandidate(
      { title: "The Weeknd, Playboi Carti - Timeless", artist: "The Weeknd" },
      { title: "Timeless", artist: "The Weeknd, Playboi Carti" },
    );
    assert.equal(timelessMatch.accepted, true);
  });

  it("cleanArtist removes featuring clauses", () => {
    const cases: Array<[string, string]> = [
      ["The Weeknd ft. Daft Punk", "The Weeknd"],
      ["Mark Ronson feat. Bruno Mars", "Mark Ronson"],
      ["Artist Featuring Guest", "Artist"],
      ["  Daft Punk  ", "Daft Punk"],
      // Without whitespace before ft./feat., unchanged today.
      ["NoSpaceft.Guest", "NoSpaceft.Guest"],
      ["", ""],
    ];
    for (const [input, expected] of cases) {
      assert.equal(cleanArtist(input), expected, `cleanArtist(${JSON.stringify(input)})`);
    }
  });

  it("cleanTrackQuery joins cleaned title and artist cleanly", () => {
    assert.equal(
      cleanTrackQuery({
        title: "Starboy (Official Video)",
        artist: "The Weeknd ft. Daft Punk",
      }),
      "Starboy The Weeknd"
    );
    assert.equal(cleanTrackQuery({ title: "  ", artist: "  " }), "");
  });

  it("normalizeMatchTitle & normalizeMatchArtist handle accents, punctuation, channel words, long & non-Latin strings", () => {
    assert.equal(
      normalizeMatchTitle("Pokémon — Déjà Vu! (Official Video) feat. Guest"),
      "pokemon deja vu"
    );
    assert.equal(
      normalizeMatchTitle("Song Title (Slowed + Reverb)"),
      "song title"
    );
    assert.equal(normalizeMatchArtist("Adele - Topic"), "adele");
    assert.equal(normalizeMatchArtist("Taylor Swift VEVO"), "taylor swift");
    assert.equal(normalizeMatchArtist("Coldplay Official ft. BTS"), "coldplay");
    assert.equal(normalizeMatchTitle("日本語 テスト (Official Video)"), "日本語 テスト");
    assert.equal(normalizeMatchTitle("Привет Мир"), "привет мир");

    const veryLong = "word ".repeat(150);
    assert.equal(normalizeMatchTitle(veryLong), veryLong.trim());
    assert.equal(normalizeMatchTitle(""), "");
    assert.equal(normalizeMatchArtist("   "), "");
  });

  it("durationToleranceSec computes max(8s, 6% of duration)", () => {
    assert.equal(durationToleranceSec(60), 8);
    assert.equal(durationToleranceSec(200), 12);
    assert.equal(durationToleranceSec(500), 30);
  });

  // Documented text.ts limitations (handled downstream in lyricsMatch.buildLyricsQuery instead):
  it.todo("text.ts cleanTitle does not split leading 'Artist - Title' prefixes");
  it.todo("text.ts cleanArtist does not strip '- Topic' or 'VEVO' channel suffixes");
  it.todo("text.ts cleanTitle strips () before [], so stacked '(Official Video) [Live]' leaves '(Official Video)'");
});
