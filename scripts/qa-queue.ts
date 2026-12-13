/**
 * qa-queue.ts — offline unit + fuzz tests for seeded shuffle, history, and queue mutations.
 * Run: npx tsx scripts/qa-queue.ts
 */
import assert from "node:assert/strict";
import {
  SHUFFLE_HISTORY_MAX,
  computeForwardIndex,
  initialState,
  mulberry32,
  reducer,
  remapAfterInsert,
  remapAfterMove,
  remapAfterRemove,
  type PlayerAction,
  type PlayerState,
} from "../src/lib/client/playerReducer";
import type { RepeatMode, Track } from "../src/lib/types";

function makeTrack(id: string, idx: number): Track {
  return {
    id,
    videoId: `vid-${id}`,
    title: `Track ${id} (#${idx})`,
    artist: `Artist ${idx}`,
    duration: 180 + idx,
    artwork: "",
    source: "youtube",
  };
}

function makeQueueWithDupes(length: number, seed: number): Track[] {
  const rand = mulberry32(seed);
  const out: Track[] = [];
  for (let i = 0; i < length; i++) {
    // Deliberately produce duplicate track IDs ~40% of the time so index identity is stressed.
    const idNum = i > 0 && rand() < 0.4 ? Math.floor(rand() * i) : i;
    out.push(makeTrack(`t${idNum}`, i));
  }
  return out;
}

function assertInvariants(state: PlayerState, stepLabel: string): void {
  const n = state.queue.length;
  if (n === 0) {
    assert.equal(state.currentIndex, -1, `${stepLabel}: empty queue currentIndex`);
    assert.equal(state.shuffleOrder.length, 0, `${stepLabel}: empty queue order`);
  } else if (state.currentIndex !== -1) {
    assert.ok(
      state.currentIndex >= 0 && state.currentIndex < n,
      `${stepLabel}: currentIndex ${state.currentIndex} out of [0,${n})`
    );
  }

  for (const idx of state.shuffleOrder) {
    assert.ok(
      Number.isInteger(idx) && idx >= 0 && idx < n,
      `${stepLabel}: order idx ${idx} out of [0,${n})`
    );
  }
  for (const idx of state.shuffleHistory) {
    assert.ok(
      Number.isInteger(idx) && idx >= 0 && idx < n,
      `${stepLabel}: history idx ${idx} out of [0,${n})`
    );
  }
  assert.ok(
    state.shuffleHistory.length <= SHUFFLE_HISTORY_MAX,
    `${stepLabel}: history exceeded cap`
  );

  const seen = new Set(state.shuffleOrder);
  assert.equal(
    seen.size,
    state.shuffleOrder.length,
    `${stepLabel}: duplicate index inside shuffleOrder: ${JSON.stringify(state.shuffleOrder)}`
  );
  if (state.currentIndex >= 0) {
    assert.ok(
      !seen.has(state.currentIndex),
      `${stepLabel}: shuffleOrder ${JSON.stringify(state.shuffleOrder)} contains currentIndex ${state.currentIndex}`
    );
  }

  if (!state.shuffle) {
    assert.equal(state.shuffleOrder.length, 0, `${stepLabel}: non-shuffle has order`);
    assert.equal(state.shuffleHistory.length, 0, `${stepLabel}: non-shuffle has history`);
  }
}

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
}

console.log("Sonic QA — queue shuffle, history, and remapping");
console.log("=================================================\n");

check("remap helpers: remove, insert, move", () => {
  assert.deepEqual(remapAfterRemove([0, 2, 3, 4], 2), [0, 2, 3]);
  assert.deepEqual(remapAfterRemove([1, 0, 4], 5), [1, 0, 4]);
  assert.deepEqual(remapAfterInsert([0, 2, 4], 2), [0, 3, 5]);
  assert.deepEqual(remapAfterMove([0, 1, 2, 3], 1, 3), [0, 3, 1, 2]);
  assert.deepEqual(remapAfterMove([0, 1, 2, 3], 3, 1), [0, 2, 3, 1]);
  assert.deepEqual(remapAfterMove([0, 1, 2], 1, 1), [0, 1, 2]);
});

check("deterministic fixed-seed replay produces identical state", () => {
  const queue = makeQueueWithDupes(6, 42);
  const seq: PlayerAction[] = [
    { type: "PLAY_QUEUE", tracks: queue, index: 1 },
    { type: "TOGGLE_SHUFFLE", seed: 12345 },
    { type: "ADD_TO_QUEUE", track: makeTrack("added", 99), seed: 555 },
    { type: "NEXT", seed: 777 },
    { type: "NEXT", seed: 888 },
    { type: "PREV" },
    { type: "PLAY_NEXT", track: makeTrack("nexted", 100) },
    { type: "NEXT", seed: 999 },
  ];
  const run = () => seq.reduce((s, a) => reducer(s, a), initialState);
  assert.deepEqual(run(), run());
});

check("full pass with repeat off visits each index once (even with duplicate track ids) then stops", () => {
  const queue = [
    makeTrack("same", 0),
    makeTrack("same", 1),
    makeTrack("other", 2),
    makeTrack("same", 3),
    makeTrack("unique", 4),
    makeTrack("mid", 5),
  ];
  let s = reducer(initialState, { type: "PLAY_QUEUE", tracks: queue, index: 2, seed: 10 });
  s = reducer(s, { type: "TOGGLE_SHUFFLE", seed: 2026 });
  assertInvariants(s, "pass-start");
  assert.equal(s.shuffleOrder.length + s.shuffleHistory.length + 1, queue.length);

  const visited = [s.currentIndex];
  for (let i = 0; i < queue.length - 1; i++) {
    assert.equal(
      computeForwardIndex(s.currentIndex, s.queue.length, s.repeat, s.shuffle, s.shuffleOrder),
      s.shuffleOrder[0]
    );
    s = reducer(s, { type: "NEXT", seed: 100 + i });
    assertInvariants(s, `pass-step-${i}`);
    visited.push(s.currentIndex);
  }
  assert.equal(visited.length, queue.length);
  assert.deepEqual([...visited].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
  assert.equal(s.shuffleOrder.length, 0);
  assert.equal(
    computeForwardIndex(s.currentIndex, s.queue.length, s.repeat, s.shuffle, s.shuffleOrder),
    -1
  );

  const stopped = reducer(s, { type: "NEXT", seed: 999 });
  assert.equal(stopped.playing, false);
  assert.equal(stopped.currentIndex, s.currentIndex);
  assertInvariants(stopped, "pass-stopped");
});

check("PREV walks back through shuffle history and re-queues current at front; empty history is a no-op", () => {
  const queue = makeQueueWithDupes(5, 77);
  let s = reducer(initialState, { type: "PLAY_QUEUE", tracks: queue, index: 0, seed: 1 });
  s = reducer(s, { type: "TOGGLE_SHUFFLE", seed: 42 });

  const unchanged = reducer(s, { type: "PREV" });
  assert.deepEqual(unchanged, s);

  const played: number[] = [s.currentIndex];
  for (let i = 0; i < 4; i++) {
    s = reducer(s, { type: "NEXT", seed: i });
    played.push(s.currentIndex);
    assertInvariants(s, `prev-forward-${i}`);
  }
  for (let i = played.length - 2; i >= 0; i--) {
    const beforePrev = s.currentIndex;
    s = reducer(s, { type: "PREV" });
    assert.equal(s.currentIndex, played[i]);
    assert.equal(s.shuffleOrder[0], beforePrev);
    assertInvariants(s, `prev-back-${i}`);
  }
  // Stepping forward again reproduces the exact same trail.
  for (let i = 1; i < played.length; i++) {
    s = reducer(s, { type: "NEXT", seed: i });
    assert.equal(s.currentIndex, played[i]);
    assertInvariants(s, `replay-forward-${i}`);
  }
});

check("repeat all ends pass cleanly and never repeats last track first on new pass", () => {
  const queue = makeQueueWithDupes(4, 9);
  for (let trial = 0; trial < 30; trial++) {
    let s = reducer(initialState, { type: "PLAY_QUEUE", tracks: queue, index: 1 });
    s = reducer(s, { type: "SET_REPEAT", repeat: "all" });
    s = reducer(s, { type: "TOGGLE_SHUFFLE", seed: trial });
    for (let i = 0; i < 3; i++) {
      s = reducer(s, { type: "NEXT", seed: trial * 10 + i });
    }
    const lastPass1 = s.currentIndex;
    assert.equal(s.shuffleOrder.length, 0);
    s = reducer(s, { type: "NEXT", seed: trial * 100 + 7 });
    assert.notEqual(s.currentIndex, lastPass1, "new pass started on the track just played");
    assert.equal(s.shuffleOrder.length, queue.length - 1);
    assertInvariants(s, `repeat-all-wrap-${trial}`);

    // Immediate PREV across pass boundary must still return to lastPass1 cleanly.
    const back = reducer(s, { type: "PREV" });
    assert.equal(back.currentIndex, lastPass1);
    assertInvariants(back, `repeat-all-prev-wrap-${trial}`);
  }
});

check("edge cases: queue length 0 and 1 never throw or loop across mutations", () => {
  const one = [makeTrack("only", 0)];
  for (const startQueue of [[], one]) {
    let s = reducer(initialState, {
      type: "SET_QUEUE",
      queue: startQueue,
      currentIndex: startQueue.length ? 0 : -1,
      repeat: "all",
      shuffle: true,
      seed: 11,
    });
    assertInvariants(s, `edge-init-${startQueue.length}`);
    s = reducer(s, { type: "NEXT", seed: 22 });
    assertInvariants(s, `edge-next-${startQueue.length}`);
    s = reducer(s, { type: "PREV" });
    assertInvariants(s, `edge-prev-${startQueue.length}`);
    s = reducer(s, { type: "TOGGLE_SHUFFLE", seed: 33 });
    assertInvariants(s, `edge-off-${startQueue.length}`);
    s = reducer(s, { type: "TOGGLE_SHUFFLE", seed: 44 });
    assertInvariants(s, `edge-on-${startQueue.length}`);
    s = reducer(s, { type: "PLAY_NEXT", track: makeTrack("pn", 1) });
    assertInvariants(s, `edge-pn-${startQueue.length}`);
    s = reducer(s, { type: "REMOVE_FROM_QUEUE", index: 0 });
    assertInvariants(s, `edge-rm-${startQueue.length}`);
  }
});

check("SET_QUEUE restore with shuffle=true and RADIO_SEEDS shuffle placement", () => {
  const q = makeQueueWithDupes(5, 505);
  let s = reducer(initialState, {
    type: "SET_QUEUE",
    queue: q,
    currentIndex: 2,
    repeat: "off",
    shuffle: true,
    seed: 777,
  });
  assert.equal(s.playing, false);
  assert.equal(s.shuffle, true);
  assert.equal(s.currentIndex, 2);
  assert.equal(s.shuffleOrder.length, 4);
  assertInvariants(s, "set-queue-shuffle");

  const seeds = [makeTrack("r1", 10), makeTrack("r2", 11), makeTrack("r3", 12)];
  s = reducer(s, { type: "RADIO_SEEDS", seeds, seed: 888 });
  assert.equal(s.currentIndex, 5);
  assert.equal(s.queue.length, 8);
  assert.ok(s.shuffleOrder.includes(6) && s.shuffleOrder.includes(7));
  assert.ok(!s.shuffleOrder.includes(5));
  assertInvariants(s, "radio-seeds-shuffle");
});

check("2500-step seeded fuzz across queue sizes 0..8 and all queue/shuffle mutations", () => {
  const rng = mulberry32(0x5eed2026);
  const repeats: RepeatMode[] = ["off", "all", "one"];
  let s = initialState;
  let seqId = 1;

  for (let step = 0; step < 2500; step++) {
    const seed = Math.floor(rng() * 0x1_0000_0000);
    const op = Math.floor(rng() * 12);
    const n = s.queue.length;
    const prevIdx = s.currentIndex;
    const wasShuffle = s.shuffle;

    if (op === 0) {
      // Fresh PLAY_QUEUE of length 0..8
      const len = Math.floor(rng() * 9);
      const q = makeQueueWithDupes(len, seed);
      const startIdx = len > 0 ? Math.floor(rng() * len) : -1;
      s = reducer(s, { type: "PLAY_QUEUE", tracks: q, index: startIdx, seed });
      assertInvariants(s, `fuzz-${step}-PLAY_QUEUE`);
    } else if (op === 1) {
      s = reducer(s, { type: "SET_REPEAT", repeat: repeats[Math.floor(rng() * 3)] });
      assertInvariants(s, `fuzz-${step}-SET_REPEAT`);
    } else if (op === 2) {
      s = reducer(s, { type: "TOGGLE_SHUFFLE", seed });
      assertInvariants(s, `fuzz-${step}-TOGGLE_SHUFFLE`);
      // Verify within-pass single-cover invariant immediately after enabling shuffle.
      if (s.shuffle && s.queue.length > 0 && s.currentIndex >= 0) {
        const cover = new Set([s.currentIndex, ...s.shuffleOrder, ...s.shuffleHistory]);
        assert.equal(cover.size, s.queue.length, `fuzz-${step}: initial cover size`);
      }
    } else if (op === 3 || op === 4) {
      const hasKnownNext =
        wasShuffle && s.shuffleOrder.length > 0;
      const expectedNext = hasKnownNext ? s.shuffleOrder[0] : -1;
      s = reducer(s, { type: "NEXT", seed });
      assertInvariants(s, `fuzz-${step}-NEXT`);
      if (hasKnownNext) {
        assert.equal(s.currentIndex, expectedNext, `fuzz-${step}: NEXT did not pick order[0]`);
        // PREV immediately after a NEXT transition under shuffle must return to prevIdx.
        if (prevIdx >= 0 && prevIdx < s.queue.length) {
          const prevBack = reducer(s, { type: "PREV" });
          assert.equal(prevBack.currentIndex, prevIdx, `fuzz-${step}: PREV-after-NEXT`);
          assertInvariants(prevBack, `fuzz-${step}-PREV-after-NEXT`);
        }
      }
    } else if (op === 5) {
      s = reducer(s, { type: "PREV" });
      assertInvariants(s, `fuzz-${step}-PREV`);
    } else if (op === 6 && n < 10) {
      const t = makeTrack(`fuzz${seqId++}`, step);
      s = reducer(s, { type: "ADD_TO_QUEUE", track: t, seed });
      assertInvariants(s, `fuzz-${step}-ADD_TO_QUEUE`);
    } else if (op === 7 && n < 10) {
      const t = makeTrack(`pn${seqId++}`, step);
      s = reducer(s, { type: "PLAY_NEXT", track: t });
      assertInvariants(s, `fuzz-${step}-PLAY_NEXT`);
      if (s.shuffle) {
        const expectedFront = prevIdx < 0 ? 0 : prevIdx + 1;
        assert.equal(s.shuffleOrder[0], expectedFront);
      }
    } else if (op === 8 && n > 0) {
      const idx = Math.floor(rng() * n);
      s = reducer(s, { type: "REMOVE_FROM_QUEUE", index: idx });
      assertInvariants(s, `fuzz-${step}-REMOVE_FROM_QUEUE`);
    } else if (op === 9 && n >= 2) {
      const from = Math.floor(rng() * n);
      const to = Math.floor(rng() * n);
      s = reducer(s, { type: "MOVE_IN_QUEUE", from, to });
      assertInvariants(s, `fuzz-${step}-MOVE_IN_QUEUE`);
    } else if (op === 10 && n < 10) {
      const k = 1 + Math.floor(rng() * 3);
      const seeds = Array.from({ length: k }, (_, i) =>
        makeTrack(`rad${seqId++}_${i}`, step + i)
      );
      s = reducer(s, { type: "RADIO_SEEDS", seeds, seed });
      assertInvariants(s, `fuzz-${step}-RADIO_SEEDS`);
    } else {
      const len = Math.floor(rng() * 6);
      const q = makeQueueWithDupes(len, seed);
      const idx = len > 0 ? Math.floor(rng() * len) : -1;
      s = reducer(s, {
        type: "SET_QUEUE",
        queue: q,
        currentIndex: idx,
        repeat: repeats[Math.floor(rng() * 3)],
        shuffle: rng() < 0.7,
        seed,
      });
      assertInvariants(s, `fuzz-${step}-SET_QUEUE`);
    }
  }
});

console.log(`All ${passed} assertions passed.`);
