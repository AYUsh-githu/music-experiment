import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createHistoryRecordState,
  markPlayEventRecorded,
  shouldRecordPlayEvent,
} from "@/lib/client/historyGuard";

describe("historyGuard", () => {
  it("records first play for a session and ignores duplicate pause/resume events", () => {
    let state = createHistoryRecordState();
    assert.equal(shouldRecordPlayEvent(state, "yt:abc", 1), true);
    state = markPlayEventRecorded(state, "yt:abc", 1);

    // Same track, same session (e.g. pause/resume or duplicate playing event)
    assert.equal(shouldRecordPlayEvent(state, "yt:abc", 1), false);
  });

  it("records again for a new play session or a different track", () => {
    let state = createHistoryRecordState();
    state = markPlayEventRecorded(state, "yt:abc", 1);

    // Same track replayed in a new session
    assert.equal(shouldRecordPlayEvent(state, "yt:abc", 2), true);

    // Different track in same/next session
    assert.equal(shouldRecordPlayEvent(state, "yt:xyz", 1), true);
    assert.equal(shouldRecordPlayEvent(state, null, 2), false);
  });
});
