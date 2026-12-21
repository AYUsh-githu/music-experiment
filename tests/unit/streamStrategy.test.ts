import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  YT_BREAKER_COOLDOWN_MS,
  YT_BREAKER_THRESHOLD,
  getStreamStrategy,
  isYoutubeCircuitOpen,
  recordYoutubeResult,
  resetYoutubeCircuitBreaker,
} from "@/lib/server/sources/resolver";
import { loadApiGuardConfig, isAllowedAuthority } from "@/lib/server/apiGuard";

describe("stream strategy & YouTube circuit breaker", () => {
  const prevStrategy = process.env.STREAM_STRATEGY;

  afterEach(() => {
    resetYoutubeCircuitBreaker();
    if (prevStrategy === undefined) {
      delete process.env.STREAM_STRATEGY;
    } else {
      process.env.STREAM_STRATEGY = prevStrategy;
    }
  });

  it("supports saavn-first and preserves youtube-first default", () => {
    delete process.env.STREAM_STRATEGY;
    assert.equal(getStreamStrategy(), "youtube-first");

    process.env.STREAM_STRATEGY = "saavn-first";
    assert.equal(getStreamStrategy(), "saavn-first");

    process.env.STREAM_STRATEGY = "SAAVN-FIRST";
    assert.equal(getStreamStrategy(), "saavn-first");
  });

  it("opens YouTube breaker after consecutive STREAM_UNAVAILABLE failures and recovers after cooldown", () => {
    const t0 = 10_000;
    assert.equal(isYoutubeCircuitOpen(t0), false);

    for (let i = 0; i < YT_BREAKER_THRESHOLD - 1; i += 1) {
      recordYoutubeResult(false, "STREAM_UNAVAILABLE", t0);
      assert.equal(isYoutubeCircuitOpen(t0), false);
    }

    recordYoutubeResult(false, "STREAM_UNAVAILABLE", t0);
    assert.equal(isYoutubeCircuitOpen(t0 + 1_000), true);
    assert.equal(isYoutubeCircuitOpen(t0 + YT_BREAKER_COOLDOWN_MS + 1), false);

    // Success resets the breaker immediately.
    recordYoutubeResult(true, undefined, t0 + 2_000);
    assert.equal(isYoutubeCircuitOpen(t0 + 2_000), false);
  });

  it("normalizes Vercel URLs with protocol and path in apiGuard", () => {
    const cfg = loadApiGuardConfig({
      VERCEL: "1",
      VERCEL_PROJECT_PRODUCTION_URL: "https://music-experiment.vercel.app/",
      VERCEL_URL: "https://preview-abc.vercel.app/some/path",
    });
    assert.equal(isAllowedAuthority("music-experiment.vercel.app", cfg), true);
    assert.equal(isAllowedAuthority("preview-abc.vercel.app", cfg), true);
    assert.equal(isAllowedAuthority("evil.example.com", cfg), false);
  });
});
