import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatTimestamp, parseLRC } from "@/lib/client/lyricsParser";

describe("lyricsParser", () => {
  it("parses basic LRC lines and handles 1, 2, 3 digit or omitted fractions", () => {
    const lrc = [
      "[00:01] no fraction line",
      "[00:02.5] one digit fraction",
      "[00:03.93] two digit fraction",
      "[00:04.123] three digit fraction",
    ].join("\n");
    const parsed = parseLRC(lrc);
    assert.deepEqual(parsed, [
      { timeMs: 1_000, text: "no fraction line" },
      { timeMs: 2_500, text: "one digit fraction" },
      { timeMs: 3_930, text: "two digit fraction" },
      { timeMs: 4_123, text: "three digit fraction" },
    ]);
  });

  it("supports multiple timestamps per line, sorts ascending, and keeps ties stable", () => {
    const lrc = [
      "[00:10.00] tie alpha",
      "[01:05.00][00:25.00] chorus",
      "[00:10.00] tie beta",
    ].join("\n");
    const parsed = parseLRC(lrc);
    assert.deepEqual(parsed, [
      { timeMs: 10_000, text: "tie alpha" },
      { timeMs: 10_000, text: "tie beta" },
      { timeMs: 25_000, text: "chorus" },
      { timeMs: 65_000, text: "chorus" },
    ]);
  });

  it("handles CRLF, leading UTF-8 BOM, metadata/offset tags, tag-only drops, and trimming", () => {
    const lrc = [
      "\uFEFF[ti:Sample Title]",
      "[ar:Sample Artist]",
      "[offset:+1500]",
      "[00:00.00]   ",
      "[00:01.00]   padded text   ",
      "[00:02.00]   after crlf",
    ].join("\r\n");
    const parsed = parseLRC(lrc);
    assert.deepEqual(parsed, [
      { timeMs: 1_000, text: "padded text" },
      { timeMs: 2_000, text: "after crlf" },
    ]);

    // Leading BOM directly before the first timestamp also parses.
    assert.deepEqual(parseLRC("\uFEFF[00:01.20] bom direct"), [
      { timeMs: 1_200, text: "bom direct" },
    ]);
  });

  it("returns null on empty, non-string, or untagged inputs", () => {
    assert.equal(parseLRC(""), null);
    assert.equal(parseLRC("plain text only\nsecond line"), null);
    assert.equal(parseLRC("[ti:Only Metadata]\n[00:05.00]"), null);
    assert.equal(parseLRC(undefined as unknown as string), null);
    assert.equal(parseLRC(123 as unknown as string), null);
  });

  it("accepts >59 minutes, 3-digit minutes, seconds >= 60, and Unicode", () => {
    const lrc = [
      "[75:00.00] long track alpha",
      "[120:05.5] very long beta",
      "[01:75.00] overflow seconds accepted as written",
      "[00:02.00] こんにちは Café 🎵",
    ].join("\n");
    const parsed = parseLRC(lrc);
    assert.deepEqual(parsed, [
      { timeMs: 2_000, text: "こんにちは Café 🎵" },
      { timeMs: 135_000, text: "overflow seconds accepted as written" },
      { timeMs: 4_500_000, text: "long track alpha" },
      { timeMs: 7_205_500, text: "very long beta" },
    ]);
  });

  it("resets shared global regex lastIndex cleanly across repeated calls", () => {
    assert.deepEqual(parseLRC("[00:05.00] first call"), [{ timeMs: 5_000, text: "first call" }]);
    assert.deepEqual(parseLRC("[00:01.00] second call"), [{ timeMs: 1_000, text: "second call" }]);
    assert.equal(parseLRC("no tags"), null);
    assert.deepEqual(parseLRC("[00:02.00] third call"), [{ timeMs: 2_000, text: "third call" }]);
  });

  it("characterizes mid-line timestamp quirk: consumes extra tag and keeps trailing text", () => {
    const parsed = parseLRC("[00:01.00] sing [00:05.00] again");
    assert.deepEqual(parsed, [
      { timeMs: 1_000, text: "again" },
      { timeMs: 5_000, text: "again" },
    ]);
  });

  it("formatTimestamp formats ms as zero-padded m:ss", () => {
    assert.equal(formatTimestamp(0), "0:00");
    assert.equal(formatTimestamp(-5000), "0:00");
    assert.equal(formatTimestamp(999), "0:00");
    assert.equal(formatTimestamp(65_432), "1:05");
    assert.equal(formatTimestamp(605_000), "10:05");
  });

  it.todo("apply [offset:...] shifting to parsed timestamps");
  it.todo("support enhanced word-level <mm:ss.xx> tags without truncating mid-line words");
});
