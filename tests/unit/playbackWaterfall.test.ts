import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAltEmbedSearchQuery,
  decideNextWaterfallStep,
  extractYouTubeVideoId,
  initialEngineForTrack,
  pickAlternateEmbeddableTrack,
  planMutualExclusion,
} from "@/lib/client/playbackWaterfall";
import type { Track } from "@/lib/types";

function makeYtTrack(videoId: string, title = "Song", artist = "Artist"): Track {
  return {
    id: `yt:${videoId}`,
    source: "youtube",
    videoId,
    title,
    artist,
    duration: 200,
    artwork: "",
  };
}

function makeSaavnTrack(id: string): Track {
  return {
    id: `saavn:${id}`,
    source: "saavn",
    videoId: id,
    title: "Saavn Song",
    artist: "Saavn Artist",
    duration: 200,
    artwork: "",
  };
}

describe("playbackWaterfall (3-tier YouTube IFrame -> alt retry -> HTML5 audio)", () => {
  it("extracts valid YouTube videoIds and rejects Saavn or malformed IDs", () => {
    assert.equal(extractYouTubeVideoId(makeYtTrack("dQw4w9WgXcQ")), "dQw4w9WgXcQ");
    assert.equal(
      extractYouTubeVideoId({ id: "yt:fJ9rUzIMcZQ", videoId: "", source: "youtube" }),
      "fJ9rUzIMcZQ",
    );
    assert.equal(extractYouTubeVideoId(makeSaavnTrack("abc12345")), null);
    assert.equal(
      extractYouTubeVideoId({ id: "yt:bad id", videoId: "bad id", source: "youtube" }),
      null,
    );
    assert.equal(extractYouTubeVideoId(null), null);
  });

  it("selects Tier 1 youtube-iframe when videoId and API are available, else Tier 3 html-audio", () => {
    assert.deepEqual(initialEngineForTrack(makeYtTrack("4NRXx6U8ABQ"), true), {
      engine: "youtube-iframe",
      tier: "tier1_iframe",
      videoId: "4NRXx6U8ABQ",
    });
    assert.deepEqual(initialEngineForTrack(makeYtTrack("4NRXx6U8ABQ"), false), {
      engine: "html-audio",
      tier: "tier3_html_audio",
      videoId: "4NRXx6U8ABQ",
    });
    assert.deepEqual(initialEngineForTrack(makeSaavnTrack("saavn123"), true), {
      engine: "html-audio",
      tier: "tier3_html_audio",
      videoId: null,
    });
  });

  it("cascades Tier 1 (errors 101/150/100/2/5 & timeout) -> Tier 2 alt retry -> Tier 3 /api/stream -> skip/stop", () => {
    for (const code of [2, 5, 100, 101, 150]) {
      const step = decideNextWaterfallStep(
        { currentTier: "tier1_iframe", altRetryUsed: false, sessionMatches: true },
        { kind: "iframe_error", code },
      );
      assert.deepEqual(step, {
        action: "retry_alt_iframe",
        nextEngine: "youtube-iframe",
        nextTier: "tier2_alt_iframe",
      });
    }

    // Timeout on Tier 1 triggers Tier 2 retry once.
    assert.deepEqual(
      decideNextWaterfallStep(
        { currentTier: "tier1_iframe", altRetryUsed: false, sessionMatches: true },
        { kind: "iframe_timeout" },
      ),
      {
        action: "retry_alt_iframe",
        nextEngine: "youtube-iframe",
        nextTier: "tier2_alt_iframe",
      },
    );

    // Tier 1 with alt retry already spent goes straight to Tier 3 HTML5 audio.
    assert.deepEqual(
      decideNextWaterfallStep(
        { currentTier: "tier1_iframe", altRetryUsed: true, sessionMatches: true },
        { kind: "iframe_error", code: 150 },
      ),
      {
        action: "fallback_html_audio",
        nextEngine: "html-audio",
        nextTier: "tier3_html_audio",
      },
    );

    // Tier 2 failure (or empty alt search) falls through to Tier 3 HTML5 audio.
    assert.deepEqual(
      decideNextWaterfallStep(
        { currentTier: "tier2_alt_iframe", altRetryUsed: true, sessionMatches: true },
        { kind: "iframe_error", code: 101 },
      ),
      {
        action: "fallback_html_audio",
        nextEngine: "html-audio",
        nextTier: "tier3_html_audio",
      },
    );
    assert.deepEqual(
      decideNextWaterfallStep(
        { currentTier: "tier1_iframe", altRetryUsed: false, sessionMatches: true },
        { kind: "alt_search_empty" },
      ),
      {
        action: "fallback_html_audio",
        nextEngine: "html-audio",
        nextTier: "tier3_html_audio",
      },
    );

    // API unavailable jumps directly to Tier 3.
    assert.deepEqual(
      decideNextWaterfallStep(
        { currentTier: "tier1_iframe", altRetryUsed: false, sessionMatches: true },
        { kind: "iframe_api_unavailable" },
      ),
      {
        action: "fallback_html_audio",
        nextEngine: "html-audio",
        nextTier: "tier3_html_audio",
      },
    );

    // Tier 3 exhausted allows skip/stop.
    assert.deepEqual(
      decideNextWaterfallStep(
        { currentTier: "tier3_html_audio", altRetryUsed: true, sessionMatches: true },
        { kind: "html_audio_exhausted" },
      ),
      {
        action: "skip_or_stop",
        nextEngine: "html-audio",
        nextTier: "exhausted",
      },
    );

    // Stale session callbacks are ignored completely (prevents double audio / resets).
    assert.equal(
      decideNextWaterfallStep(
        { currentTier: "tier1_iframe", altRetryUsed: false, sessionMatches: false },
        { kind: "iframe_error", code: 101 },
      ).action,
      "ignore",
    );
  });

  it("picks the first unseen alternate YouTube videoId and builds clean alt queries", () => {
    const candidates = [
      makeYtTrack("origId123"),
      makeSaavnTrack("saavn9999"),
      makeYtTrack("altEmbed45"),
      makeYtTrack("altEmbed99"),
    ];
    const picked = pickAlternateEmbeddableTrack(candidates, new Set(["origId123"]));
    assert.equal(picked?.videoId, "altEmbed45");
    assert.equal(
      pickAlternateEmbeddableTrack(
        [makeYtTrack("origId123"), makeSaavnTrack("saavn9999")],
        new Set(["origId123"]),
      ),
      null,
    );

    assert.equal(
      buildAltEmbedSearchQuery({
        title: "Blinding Lights (Official Video) | 4K",
        artist: "The Weeknd VEVO",
      }),
      "Blinding Lights The Weeknd topic audio",
    );
  });

  it("rejects mismatched songs and allows label-channel uploads via scoreCandidate", () => {
    const sourceTrack = makeYtTrack("origId123", "Blinding Lights", "The Weeknd");
    const wrongSong = makeYtTrack("wrongId123", "Completely Different Song", "Someone Else");
    const rightSong = makeYtTrack("rightId456", "Blinding Lights (Audio)", "The Weeknd - Topic");

    assert.equal(
      pickAlternateEmbeddableTrack([wrongSong], new Set(["origId123"]), sourceTrack),
      null,
    );
    assert.equal(
      pickAlternateEmbeddableTrack([wrongSong, rightSong], new Set(["origId123"]), sourceTrack)
        ?.videoId,
      "rightId456",
    );

    // Label channel upload matches on title + duration.
    const labelSource = makeYtTrack("labelOrig1", "Kesariya", "Sony Music India");
    const realArtistUpload = makeYtTrack("arijitAlt1", "Kesariya", "Arijit Singh");
    assert.equal(
      pickAlternateEmbeddableTrack([realArtistUpload], new Set(["labelOrig1"]), labelSource)
        ?.videoId,
      "arijitAlt1",
    );
  });

  it("enforces mutual exclusion between YouTube IFrame and HTML5 audio", () => {
    assert.deepEqual(planMutualExclusion("youtube-iframe"), {
      pauseHtmlAudio: true,
      stopYouTubeIframe: false,
      activeEngine: "youtube-iframe",
    });
    assert.deepEqual(planMutualExclusion("html-audio"), {
      pauseHtmlAudio: false,
      stopYouTubeIframe: true,
      activeEngine: "html-audio",
    });
  });
});
