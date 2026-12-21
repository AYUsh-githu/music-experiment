import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import {
  classifyLrcLibStatus,
  logLrcLibOutcome,
  lookupLrcLibSteps,
  LYRICS_MAX_TRACK_SEC,
} from "@/lib/server/lyricsUpstream";
import {
  aggregateUpstreamResults,
  buildLyricsQuery,
  type UpstreamResult,
} from "@/lib/server/lyricsMatch";
import { getCounters } from "@/lib/server/telemetry";
import { GET as lyricsRouteGet } from "@/app/api/lyrics/route";

describe("lyricsUpstream status classifier & aggregation", () => {
  it("classifies HTTP status codes accurately (400/404/410/422 -> miss, 401/403/5xx -> error)", () => {
    const table: Array<[number, string]> = [
      [200, "ok"],
      [400, "miss"],
      [401, "error"],
      [403, "error"],
      [404, "miss"],
      [408, "error"],
      [410, "miss"],
      [422, "miss"],
      [429, "retry"],
      [500, "error"],
      [502, "error"],
      [503, "error"],
      [504, "error"],
    ];
    for (const [status, expected] of table) {
      assert.equal(classifyLrcLibStatus(status), expected, `HTTP ${status}`);
    }
  });

  it("aggregates [miss(400), miss(404), miss(404)] -> miss and 403/500 -> error", async () => {
    const query = buildLyricsQuery("Synthetic Song", "Fixture Artist", "", 200);
    const logs: string[] = [];
    let miss4xxCount = 0;

    // 400 on step 1, 404 on step 2, empty [] on step 3 -> miss
    const seqStatuses = [400, 404, 200];
    let idx = 0;
    const resMiss = await lookupLrcLibSteps("https://lrclib.net/api", query, {
      warn: (l) => logs.push(l),
      throttleStore: new Map(),
      onMiss4xx: () => {
        miss4xxCount += 1;
      },
      fetchFn: (async () => {
        const s = seqStatuses[idx++] ?? 404;
        if (s === 200) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "nope" }), { status: s });
      }) as typeof fetch,
    });
    assert.equal(resMiss.kind, "miss");
    assert.equal(miss4xxCount, 2);
    // Expected 400/404 lookup misses are suppressed from warn logs by default.
    assert.equal(logs.length, 0);
    assert.equal(
      logs.some((l) => l.includes("Synthetic Song") || l.includes("Fixture Artist")),
      false
    );

    // 403 on step 1 -> error (even if later steps miss)
    let idx403 = 0;
    const seq403 = [403, 404, 200];
    const res403 = await lookupLrcLibSteps("https://lrclib.net/api", query, {
      warn: () => {},
      throttleStore: new Map(),
      fetchFn: (async () => {
        const s = seq403[idx403++] ?? 200;
        return new Response(JSON.stringify(s === 200 ? [] : {}), { status: s });
      }) as typeof fetch,
    });
    assert.equal(res403.kind, "error");

    const aggHitAfterErr = aggregateUpstreamResults<string>([
      { kind: "error", detail: "http_500" },
      { kind: "hit", value: "ok" },
    ] as UpstreamResult<string>[]);
    assert.equal(aggHitAfterErr.kind, "hit");

    const aggErrAndMiss = aggregateUpstreamResults<string>([
      { kind: "error", detail: "http_500" },
      { kind: "miss" },
    ]);
    assert.equal(aggErrAndMiss.kind, "error");
  });

  it("throttles duplicate (step, status) error log lines past 5 per minute and suppresses miss logs unless debugEnabled", () => {
    const store = new Map();
    const lines: string[] = [];
    const debugLines: string[] = [];
    let t = 1_000_000;

    // 404 misses are silent from warn and only go to debug when enabled.
    logLrcLibOutcome("get+duration", 404, "miss", {
      store,
      now: t,
      warn: (l) => lines.push(l),
      debug: (l) => debugLines.push(l),
      debugEnabled: false,
    });
    assert.equal(lines.length, 0);
    assert.equal(debugLines.length, 0);

    logLrcLibOutcome("get+duration", 404, "miss", {
      store,
      now: t,
      warn: (l) => lines.push(l),
      debug: (l) => debugLines.push(l),
      debugEnabled: true,
    });
    assert.equal(lines.length, 0);
    assert.equal(debugLines.length, 1);
    assert.match(debugLines[0], /step=get\+duration status=404 outcome=miss/);

    // Real upstream errors still warn and throttle past 5 per minute.
    for (let i = 0; i < 8; i += 1) {
      logLrcLibOutcome("get+duration", 500, "error", {
        store,
        now: t + i * 1000,
        warn: (l) => lines.push(l),
      });
    }
    // 5 individual lines + 1 throttle notice at #6
    assert.equal(lines.length, 6);
    assert.match(lines[5], /count=6/);

    // Window rolls over after 60s -> emits suppressed summary + new line
    t += 61_000;
    logLrcLibOutcome("get+duration", 500, "error", {
      store,
      now: t,
      warn: (l) => lines.push(l),
    });
    assert.match(lines[6], /suppressed=2/);
    assert.match(lines[7], /step=get\+duration status=500 outcome=error/);
  });

  it("skips upstream entirely when duration > LYRICS_MAX_TRACK_SEC (1500s) and calls upstream at 1499s", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify([]), { status: 404 });
    }) as typeof fetch;

    try {
      const beforeSkip = getCounters().lyricsSkippedLong ?? 0;
      const longReq = new NextRequest(
        "http://127.0.0.1:3000/api/lyrics?title=Long%20Compilation&artist=DJ%20Mix&duration=3830"
      );
      const longRes = await lyricsRouteGet(longReq);
      const longBody = await longRes.json();
      assert.equal(longRes.status, 404);
      assert.equal(longBody.code, "NO_LYRICS");
      assert.equal(fetchCalls, 0);
      assert.equal((getCounters().lyricsSkippedLong ?? 0) - beforeSkip, 1);

      const borderReq = new NextRequest(
        `http://127.0.0.1:3000/api/lyrics?title=Long%20Track%20Unique99&artist=FixtureArtist99&duration=${LYRICS_MAX_TRACK_SEC - 1}`
      );
      const borderRes = await lyricsRouteGet(borderReq);
      const borderBody = await borderRes.json();
      assert.equal(borderRes.status, 404);
      assert.equal(borderBody.code, "NO_LYRICS");
      assert.ok(fetchCalls >= 1, "expected upstream LRCLIB call when duration <= 1500s");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
