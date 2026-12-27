import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SEARCH_COMPILATION_SEC,
  DEFAULT_SEARCH_MAX_DURATION_SEC,
  DEFAULT_SEARCH_MIN_DURATION_SEC,
  filterSongCandidates,
  hasLongFormIntent,
  loadSearchFilterConfig,
  normalizeChannelArtist,
} from "@/lib/server/searchFilter";
import type { Track, TrackId } from "@/lib/types";

function makeTrack(
  idSuffix: string,
  title: string,
  duration: number,
  artist = "Fixture Artist",
): Track {
  return {
    id: `yt:${idSuffix}` as TrackId,
    source: "youtube",
    videoId: idSuffix,
    title,
    artist,
    duration,
    artwork: "",
  };
}

describe("searchFilter", () => {
  it("clamps env config cleanly and falls back to defaults on invalid inputs", () => {
    assert.deepEqual(loadSearchFilterConfig({}), {
      minDurationSec: DEFAULT_SEARCH_MIN_DURATION_SEC,
      maxDurationSec: DEFAULT_SEARCH_MAX_DURATION_SEC,
      compilationSec: DEFAULT_SEARCH_COMPILATION_SEC,
    });
    assert.deepEqual(
      loadSearchFilterConfig({
        SEARCH_MIN_DURATION_SEC: "abc",
        SEARCH_MAX_DURATION_SEC: "",
        SEARCH_COMPILATION_SEC: "nope",
      }),
      {
        minDurationSec: 30,
        maxDurationSec: 900,
        compilationSec: 480,
      },
    );
    assert.deepEqual(
      loadSearchFilterConfig({
        SEARCH_MIN_DURATION_SEC: "-10",
        SEARCH_MAX_DURATION_SEC: "99999",
        SEARCH_COMPILATION_SEC: "0",
      }),
      {
        minDurationSec: 1,
        maxDurationSec: 7200,
        compilationSec: 1,
      },
    );
    assert.deepEqual(
      loadSearchFilterConfig({
        SEARCH_MIN_DURATION_SEC: "45",
        SEARCH_MAX_DURATION_SEC: "400",
        SEARCH_COMPILATION_SEC: "600",
      }),
      {
        minDurationSec: 45,
        maxDurationSec: 400,
        compilationSec: 400,
      },
    );
  });

  it("matches long-form intent strictly on whole words", () => {
    for (const q of [
      "the weeknd full album",
      "lofi mix",
      "Lo-Fi beats",
      "2 hours study music",
      "non-stop dance",
      "podcast episode",
      "concert live",
    ]) {
      assert.equal(hasLongFormIntent(q), true, `Expected long-form intent for "${q}"`);
    }

    for (const q of [
      "",
      "The Weeknd",
      "hourglass",
      "Pearl Jam - Alive",
      "Sleepwalker",
      "Blinding Lights",
    ]) {
      assert.equal(hasLongFormIntent(q), false, `Did not expect long-form intent for "${q}"`);
    }
  });

  it("drops 3830s compilation in strict mode, keeps in relaxed mode, and protects short marker songs", () => {
    const comp = makeTrack(
      "comp1",
      "The Weeknd - 12 Songs Full Album | Best Songs & Greatest Hits",
      3830,
      "Alolofi Mohammed",
    );
    const bestOfYou = makeTrack("bestofyou", "Best of You", 255);
    const bestOfMe = makeTrack("bestofme", "The Best Of Me", 240);
    const greatestLove = makeTrack("greatest", "Greatest Love of All", 290);
    const mixTape = makeTrack("mixtape", "Mix Tape", 200);
    const shortBestMix = makeTrack("mix600", "Best Songs Mix", 600);
    const song8m = makeTrack("s480", "Long Epic Song Part I", 480);
    const song14m = makeTrack("s840", "Progressive Odyssey", 840);
    const song16m = makeTrack("s960", "Extended Ambient Piece", 960);
    const liveZero = makeTrack("live0", "Live Stream Radio", 0);
    const short15 = makeTrack("short15", "TikTok Intro", 15);

    const list = [
      comp,
      bestOfYou,
      bestOfMe,
      greatestLove,
      mixTape,
      shortBestMix,
      song8m,
      song14m,
      song16m,
      liveZero,
      short15,
    ];

    const strict = filterSongCandidates(list, "The Weeknd");
    assert.deepEqual(
      strict.kept.map((t) => t.videoId),
      ["bestofyou", "bestofme", "greatest", "mixtape", "s480", "s840"],
    );
    assert.deepEqual(strict.dropped, [
      { id: comp.id, reason: "long" },
      { id: shortBestMix.id, reason: "compilation" },
      { id: song16m.id, reason: "long" },
      { id: liveZero.id, reason: "live" },
      { id: short15.id, reason: "short" },
    ]);
    assert.equal(strict.backfilled, false);

    // Relaxed mode (`full album` intent): keeps 3830s compilation, 600s mix, 960s, STILL drops 0s live and 15s short.
    const relaxed = filterSongCandidates(list, "the weeknd full album");
    assert.ok(relaxed.kept.some((t) => t.videoId === "comp1"));
    assert.ok(relaxed.kept.some((t) => t.videoId === "mix600"));
    assert.ok(relaxed.kept.some((t) => t.videoId === "s960"));
    assert.equal(relaxed.kept.some((t) => t.videoId === "live0"), false);
    assert.equal(relaxed.kept.some((t) => t.videoId === "short15"), false);
  });

  it("demotes reaction/tutorial/karaoke titles unless query asks for them and preserves relative order", () => {
    const t1 = makeTrack("a", "Hit Song One", 210);
    const react = makeTrack("b", "First Time Reaction to Hit Song One", 240);
    const t2 = makeTrack("c", "Hit Song Two", 195);
    const tutorial = makeTrack("d", "Guitar Tutorial for Hit Song", 300);

    const normal = filterSongCandidates([t1, react, t2, tutorial], "hit song");
    assert.deepEqual(
      normal.kept.map((t) => t.videoId),
      ["a", "c", "b", "d"],
    );
    assert.equal(normal.demotedCount, 2);

    const askedReaction = filterSongCandidates([t1, react, t2], "hit song reaction");
    assert.deepEqual(
      askedReaction.kept.map((t) => t.videoId),
      ["a", "b", "c"],
    );
    assert.equal(askedReaction.demotedCount, 0);
  });

  it("triggers safety valve with up to 5 shortest non-live tracks when everything strict drops", () => {
    const tracks = [
      makeTrack("live", "Live 24/7", 0),
      makeTrack("d1200", "20 Min Video", 1200),
      makeTrack("d1800", "30 Min Video", 1800),
      makeTrack("d950", "16 Min Video", 950),
      makeTrack("d1100", "18 Min Video", 1100),
      makeTrack("d1500", "25 Min Video", 1500),
      makeTrack("d2400", "40 Min Video", 2400),
    ];

    const res = filterSongCandidates(tracks, "rare piece");
    assert.equal(res.backfilled, true);
    assert.deepEqual(
      res.kept.map((t) => t.videoId),
      ["d950", "d1100", "d1200", "d1500", "d1800"],
    );
    assert.deepEqual(filterSongCandidates([], "anything"), {
      kept: [],
      dropped: [],
      demotedCount: 0,
      backfilled: false,
    });
  });

  it("drops fan edits / gaming commentary and demotes covers for music queries (SON-05)", () => {
    const original = makeTrack("starboy", "Starboy", 230, "The Weeknd");
    const bruce = makeTrack(
      "bruce",
      "Bruce Wayne (Dark Knight Trilogy) • Starboy (V2Edit)",
      210,
      "Edit Channel",
    );
    const tony = makeTrack("tony", "Tony Stark • Starboy", 195, "Marvel Edits");
    const peter = makeTrack("peter", "Peter Parker • Starboy", 180, "Spider Edits");
    const gorilla = makeTrack(
      "gorilla",
      "Gorilla Tag Is Ran By Frauds (StarBoyVR, 9:54)",
      594,
      "Commentary Guy",
    );
    const slowed = makeTrack("slowed", "Starboy (Slowed + Reverb)", 260, "Vibe");

    const filtered = filterSongCandidates(
      [bruce, original, tony, peter, gorilla, slowed],
      "Starboy",
    );
    assert.deepEqual(
      filtered.kept.map((t) => t.videoId),
      ["starboy", "slowed"],
    );
    assert.equal(filtered.demotedCount, 1);
    assert.equal(filtered.dropped.length, 4);

    // Covers are demoted below original tracks when query doesn't request covers.
    const naatuOrig = makeTrack("orig", "Naatu Naatu", 214, "T-Series Telugu");
    const naatuCover = makeTrack("cov", "RRR: Naatu Naatu Song (Cover)", 210, "Marla Malvins");
    const naatuRes = filterSongCandidates([naatuCover, naatuOrig], "Naatu Naatu");
    assert.deepEqual(
      naatuRes.kept.map((t) => t.videoId),
      ["orig", "cov"],
    );
  });

  it("normalizes YouTube channel artist suffixes safely", () => {
    assert.equal(normalizeChannelArtist("Queen Official"), "Queen");
    assert.equal(normalizeChannelArtist("Ed Sheeran - Topic"), "Ed Sheeran");
    assert.equal(normalizeChannelArtist("TaylorSwiftVEVO"), "TaylorSwift");
    assert.equal(normalizeChannelArtist("The Weeknd VEVO"), "The Weeknd");
    assert.equal(normalizeChannelArtist("Official"), "Official");
    assert.equal(normalizeChannelArtist("The Official Secrets"), "The Official Secrets");
    assert.equal(normalizeChannelArtist("VEVO"), "VEVO");
    assert.equal(normalizeChannelArtist("윤하 (Younha) - Topic"), "윤하 (Younha)");
  });
});
