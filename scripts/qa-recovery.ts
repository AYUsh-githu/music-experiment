/**
 * qa-recovery.ts — offline decision-table unit tests for playbackRecovery.ts.
 * Run: npx tsx scripts/qa-recovery.ts
 */
import assert from "node:assert/strict";
import {
  MAX_CONSECUTIVE_SKIPS,
  decideOnFailure,
} from "../src/lib/client/playbackRecovery";

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
}

console.log("Sonic QA — playback failure recovery policy");
console.log("==========================================\n");

check("first audio or transient resolve failure retries once", () => {
  assert.equal(
    decideOnFailure({
      source: "audio",
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: true,
      offline: false,
    }),
    "retry"
  );
  assert.equal(
    decideOnFailure({
      source: "audio",
      attempt: 1,
      consecutiveSkips: 3,
      hasNext: false,
      offline: false,
    }),
    "retry"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 502,
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: true,
      offline: false,
    }),
    "retry"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: true,
      offline: false,
    }),
    "retry"
  );
});

check("definitive 503 NO_SOURCE skips immediately when next exists, or stops at end/limit", () => {
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 503,
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: true,
      offline: false,
    }),
    "skip"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 503,
      attempt: 1,
      consecutiveSkips: 2,
      hasNext: true,
      offline: false,
    }),
    "skip"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 503,
      attempt: 1,
      consecutiveSkips: MAX_CONSECUTIVE_SKIPS,
      hasNext: true,
      offline: false,
    }),
    "stop"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 503,
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: false,
      offline: false,
    }),
    "stop"
  );
});

check("second failure skips up to MAX_CONSECUTIVE_SKIPS then stops", () => {
  assert.equal(MAX_CONSECUTIVE_SKIPS, 3);
  for (let skips = 0; skips < MAX_CONSECUTIVE_SKIPS; skips++) {
    assert.equal(
      decideOnFailure({
        source: "audio",
        attempt: 2,
        consecutiveSkips: skips,
        hasNext: true,
        offline: false,
      }),
      "skip",
      `expected skip at consecutiveSkips=${skips}`
    );
  }
  assert.equal(
    decideOnFailure({
      source: "audio",
      attempt: 2,
      consecutiveSkips: MAX_CONSECUTIVE_SKIPS,
      hasNext: true,
      offline: false,
    }),
    "stop"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 500,
      attempt: 2,
      consecutiveSkips: MAX_CONSECUTIVE_SKIPS,
      hasNext: true,
      offline: false,
    }),
    "stop"
  );
});

check("no next track stops cleanly on second failure", () => {
  assert.equal(
    decideOnFailure({
      source: "audio",
      attempt: 2,
      consecutiveSkips: 0,
      hasNext: false,
      offline: false,
    }),
    "stop"
  );
});

check("offline always stops without retrying or skipping", () => {
  assert.equal(
    decideOnFailure({
      source: "audio",
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: true,
      offline: true,
    }),
    "stop"
  );
  assert.equal(
    decideOnFailure({
      source: "resolve",
      status: 503,
      attempt: 1,
      consecutiveSkips: 0,
      hasNext: true,
      offline: true,
    }),
    "stop"
  );
});

console.log(`All ${passed} assertions passed.`);
