import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Log } from "youtubei.js";
import {
  DEFAULT_YTJS_LOG_LEVEL,
  resolveYoutubeLogLevel,
} from "@/lib/server/innertube";

describe("youtubei.js log level mapper", () => {
  it("defaults to error on missing, empty, or invalid YTJS_LOG_LEVEL", () => {
    assert.equal(DEFAULT_YTJS_LOG_LEVEL, "error");
    assert.deepEqual(resolveYoutubeLogLevel(undefined), { name: "error", level: Log.Level.ERROR });
    assert.deepEqual(resolveYoutubeLogLevel(null), { name: "error", level: Log.Level.ERROR });
    assert.deepEqual(resolveYoutubeLogLevel(""), { name: "error", level: Log.Level.ERROR });
    assert.deepEqual(resolveYoutubeLogLevel("   "), { name: "error", level: Log.Level.ERROR });
    assert.deepEqual(resolveYoutubeLogLevel("verbose"), { name: "error", level: Log.Level.ERROR });
  });

  it("maps valid level names case-insensitively with trimming", () => {
    const cases: Array<[string, string, number]> = [
      ["none", "none", Log.Level.NONE],
      ["NONE", "none", Log.Level.NONE],
      [" error ", "error", Log.Level.ERROR],
      ["Warning", "warning", Log.Level.WARNING],
      ["INFO", "info", Log.Level.INFO],
      ["DeBuG", "debug", Log.Level.DEBUG],
    ];
    for (const [input, name, level] of cases) {
      assert.deepEqual(resolveYoutubeLogLevel(input), { name, level });
    }
  });
});
