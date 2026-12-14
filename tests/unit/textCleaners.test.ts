import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanArtist, cleanTitle, cleanTrackQuery } from "@/lib/server/text";
import {
  durationToleranceSec,
  normalizeMatchArtist,
  normalizeMatchTitle,
} from "@/lib/server/match";

describe("text cleaners & match normalizers", () => {
  it("cleanTitle strips trailing official-video / audio / lyrics / remix / live bracket clutter", () => {
    const cases: Array<[string, string]> = [
      ["Blinding Lights (Official Video)", "Blinding Lights"],
      ["Shape of You (Official Music Video)", "Shape of You"],
      ["Hello (OFFICIAL AUDIO)", "Hello"],
      ["Golden Hour (Official Visualizer)", "Golden Hour"],
      ["Midnight City (Lyrics)", "Midnight City"],
      ["Instant Crush (Remix)", "Instant Crush"],
      ["Hotel California [Live]", "Hotel California"],
      // Single-pass order strips trailing () first, then []; stacked trailing () + [] leaves ().
      ["Song Name (Official Video) [Live]", "Song Name (Official Video)"],
      // Mid-title parenthesized text stays intact.
      ["Track (Part 2) Radio Mix", "Track (Part 2) Radio Mix"],
      ["   Plain Song   ", "Plain Song"],
      ["", ""],
    ];
    for (const [input, expected] of cases) {
      assert.equal(cleanTitle(input), expected, `cleanTitle(${JSON.stringify(input)})`);
    }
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
