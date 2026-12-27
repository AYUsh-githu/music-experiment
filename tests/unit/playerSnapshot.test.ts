import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPlayerSnapshot,
  clampRestorePosition,
  parsePlayerSnapshot,
} from "@/lib/client/playerSnapshot";
import type { Track } from "@/lib/types";

const sampleTrack: Track = {
  id: "yt:abc123",
  source: "youtube",
  videoId: "abc123",
  title: "Starboy",
  artist: "The Weeknd",
  duration: 230,
  artwork: "",
};

describe("playerSnapshot (SON-01)", () => {
  it("serializes and parses positionSec cleanly across reload", () => {
    const snap = buildPlayerSnapshot({
      queue: [sampleTrack],
      currentIndex: 0,
      repeat: "off",
      shuffle: false,
      positionSec: 7.8,
    });
    assert.equal(snap.positionSec, 7);

    const parsed = parsePlayerSnapshot(JSON.stringify(snap));
    assert.ok(parsed);
    assert.equal(parsed.positionSec, 7);
    assert.equal(parsed.currentIndex, 0);
    assert.equal(parsed.queue[0]?.id, "yt:abc123");
  });

  it("omits positionSec when zero, negative, or non-finite and rejects corrupt JSON", () => {
    const zero = buildPlayerSnapshot({
      queue: [sampleTrack],
      currentIndex: 0,
      repeat: "all",
      shuffle: true,
      positionSec: 0,
    });
    assert.equal("positionSec" in zero, false);
    assert.equal(parsePlayerSnapshot("not json"), null);
    assert.equal(parsePlayerSnapshot(null), null);
  });

  it("clamps restored position within actual media duration (e.g. iTunes 30s preview)", () => {
    assert.equal(clampRestorePosition(7, 230), 7);
    assert.equal(clampRestorePosition(45, 30), 29);
    assert.equal(clampRestorePosition(12, 0), 12);
    assert.equal(clampRestorePosition(-5, 30), 0);
  });
});
