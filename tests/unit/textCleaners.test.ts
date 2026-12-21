import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanArtist, cleanTitle, cleanTrackQuery, parseTrackQuery } from "@/lib/server/text";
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
      ["Track (Part 2) Radio Mix", "Track (Part 2) Radio Mix"],
      ["   Plain Song   ", "Plain Song"],
      ["", ""],
    ];
    for (const [input, expected] of cases) {
      assert.equal(cleanTitle(input), expected, `cleanTitle(${JSON.stringify(input)})`);
    }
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
