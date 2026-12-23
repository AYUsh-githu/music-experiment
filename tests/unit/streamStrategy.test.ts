import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  YT_BREAKER_COOLDOWN_MS,
  YT_BREAKER_THRESHOLD,
  getStreamStrategy,
  getYoutubeCircuitRemainingMs,
  isYoutubeCircuitOpen,
  recordYoutubeResult,
  resetYoutubeCircuitBreaker,
} from "@/lib/server/sources/resolver";
import {
  buildInnertubeCreateOptions,
  classifyYoutubeError,
  RETRY_STREAM_CLIENTS,
  STREAM_CLIENT_GROUPS,
  streamClients,
} from "@/lib/server/innertube";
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

  it("opens YouTube breaker after threshold systemic failures, ignores video_unavailable, and uses half-open recovery", () => {
    const t0 = 10_000;
    assert.equal(YT_BREAKER_THRESHOLD, 6);
    assert.equal(YT_BREAKER_COOLDOWN_MS, 45_000);
    assert.equal(isYoutubeCircuitOpen(t0), false);

    // Per-video restrictions must never open the global breaker.
    for (let i = 0; i < 10; i += 1) {
      recordYoutubeResult(false, "video_unavailable", t0);
    }
    assert.equal(isYoutubeCircuitOpen(t0), false);

    for (let i = 0; i < YT_BREAKER_THRESHOLD - 1; i += 1) {
      recordYoutubeResult(false, "bot_check", t0);
      assert.equal(isYoutubeCircuitOpen(t0), false);
    }

    recordYoutubeResult(false, "po_token", t0);
    assert.equal(isYoutubeCircuitOpen(t0 + 1_000), true);
    assert.ok(getYoutubeCircuitRemainingMs(t0 + 1_000) > 40_000);

    // After cooldown expires, transitions to half-open (allows one probe).
    assert.equal(isYoutubeCircuitOpen(t0 + YT_BREAKER_COOLDOWN_MS + 1), false);

    // Failed half-open probe re-opens for another cooldown window.
    recordYoutubeResult(false, "http_403", t0 + YT_BREAKER_COOLDOWN_MS + 2);
    assert.equal(isYoutubeCircuitOpen(t0 + YT_BREAKER_COOLDOWN_MS + 100), true);

    // Success (or reset) closes immediately.
    recordYoutubeResult(true, undefined, t0 + YT_BREAKER_COOLDOWN_MS + 200);
    assert.equal(isYoutubeCircuitOpen(t0 + YT_BREAKER_COOLDOWN_MS + 200), false);
    assert.equal(getYoutubeCircuitRemainingMs(t0 + YT_BREAKER_COOLDOWN_MS + 200), 0);
  });

  it("enforces strict 9-client order across 3 major groups, classifies errors, and mints fresh visitorData", () => {
    assert.deepEqual(streamClients, [
      "ANDROID_VR",
      "TV",
      "TV_SIMPLY",
      "WEB_EMBEDDED",
      "VISIONOS",
      "ANDROID",
      "IOS",
      "MWEB",
      "WEB",
    ]);
    assert.deepEqual(
      STREAM_CLIENT_GROUPS.flat(),
      streamClients,
    );
    assert.deepEqual(RETRY_STREAM_CLIENTS, ["ANDROID_VR", "TV", "WEB_EMBEDDED"]);

    assert.equal(classifyYoutubeError("Sign in to confirm you're not a bot"), "bot_check");
    assert.equal(classifyYoutubeError("LOGIN_REQUIRED: Please sign in"), "bot_check");
    assert.equal(classifyYoutubeError("Missing PO token"), "po_token");
    assert.equal(classifyYoutubeError("HTTP 403 Forbidden"), "http_403");
    assert.equal(classifyYoutubeError("ANDROID_VR getBasicInfo timed out"), "timeout");
    assert.equal(classifyYoutubeError("Private video"), "video_unavailable");
    assert.equal(classifyYoutubeError("no_usable_audio_url"), "empty_formats");

    const freshOpts = buildInnertubeCreateOptions(
      { YTM_VISITOR_DATA: "pinned-old-token" },
      { forceFreshVisitorData: true },
    );
    assert.ok(typeof freshOpts.visitor_data === "string" && freshOpts.visitor_data.length > 0);
    assert.notEqual(freshOpts.visitor_data, "pinned-old-token");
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
