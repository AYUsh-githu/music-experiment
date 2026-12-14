import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  REPEAT_CYCLE,
  computeForwardIndex,
  initialState,
  mulberry32,
  reducer,
  type PlayerAction,
  type PlayerState,
} from "@/lib/client/playerReducer";
import type { RepeatMode, Track } from "@/lib/types";

function makeTrack(idNum: number, overrides: Partial<Track> = {}): Track {
  return {
    id: `yt:vid_${idNum}`,
    source: "youtube",
    videoId: `vid_${idNum}_00`,
    title: `Song ${idNum}`,
    artist: `Artist ${idNum}`,
    duration: 180 + idNum * 10,
    artwork: "https://example.com/art.jpg",
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) {
      deepFreeze(v);
    }
  }
  return value;
}

describe("playerReducer", () => {
  const t0 = makeTrack(0);
  const t1 = makeTrack(1);
  const t2 = makeTrack(2);
  const t3 = makeTrack(3);

  it("PLAY_TRACK starts a fresh 1-track queue immediately", () => {
    const seeded = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1], index: 1 });
    const next = reducer(seeded, { type: "PLAY_TRACK", track: t2 });
    assert.deepEqual(next.queue, [t2]);
    assert.equal(next.currentIndex, 0);
    assert.equal(next.loadedTrack, t2);
    assert.equal(next.duration, t2.duration);
    assert.equal(next.playing, true);
    assert.equal(next.ready, false);
    assert.equal(next.error, null);
    assert.deepEqual(next.shuffleOrder, []);
    assert.deepEqual(next.shuffleHistory, []);
  });

  it("PLAY_QUEUE adopts tracks for valid start indices and resets to -1 when out of range", () => {
    const ok = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1, t2], index: 1 });
    assert.equal(ok.currentIndex, 1);
    assert.equal(ok.loadedTrack, t1);
    assert.equal(ok.playing, true);

    // Characterizes current out-of-range behavior (unclamped → -1, paused, nothing loaded).
    const oobHigh = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1], index: 99 });
    assert.equal(oobHigh.currentIndex, -1);
    assert.equal(oobHigh.loadedTrack, null);
    assert.equal(oobHigh.playing, false);

    const oobNeg = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1], index: -1 });
    assert.equal(oobNeg.currentIndex, -1);
    assert.equal(oobNeg.loadedTrack, null);
    assert.equal(oobNeg.playing, false);
  });

  it("SET_QUEUE restores tracks & duration without play intent", () => {
    const restored = reducer(initialState, {
      type: "SET_QUEUE",
      queue: [t0, t1, t2],
      currentIndex: 2,
      repeat: "all",
      shuffle: false,
    });
    assert.equal(restored.currentIndex, 2);
    assert.equal(restored.loadedTrack, t2);
    assert.equal(restored.duration, t2.duration);
    assert.equal(restored.playing, false);
    assert.equal(restored.repeat, "all");
  });

  it("NEXT & PREV sequential transitions across repeat off / all / one", () => {
    const base = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1, t2], index: 0 });

    // repeat: off
    let s = reducer(base, { type: "NEXT" });
    assert.equal(s.currentIndex, 1);
    s = reducer(s, { type: "NEXT" });
    assert.equal(s.currentIndex, 2);
    // Past end with repeat off stops playback while keeping current track shown.
    const stopped = reducer(s, { type: "NEXT" });
    assert.equal(stopped.currentIndex, 2);
    assert.equal(stopped.playing, false);

    // PREV at index 0 with repeat off clamps to 0.
    const prevAt0 = reducer(base, { type: "PREV" });
    assert.equal(prevAt0.currentIndex, 0);
    assert.equal(prevAt0.playing, true);

    // repeat: all wraps both ways
    const allBase = reducer(base, { type: "SET_REPEAT", repeat: "all" });
    const prevWrap = reducer(allBase, { type: "PREV" });
    assert.equal(prevWrap.currentIndex, 2);
    const nextWrap = reducer(prevWrap, { type: "NEXT" });
    assert.equal(nextWrap.currentIndex, 0);

    // repeat: one advances sequentially mid-queue and replays on queue end
    const oneAtEnd = reducer(
      reducer(allBase, { type: "PLAY_QUEUE", tracks: [t0, t1], index: 1 }),
      { type: "SET_REPEAT", repeat: "one" }
    );
    assert.equal(computeForwardIndex(1, 2, "one", false), 1);
    const replayed = reducer(oneAtEnd, { type: "NEXT" });
    assert.equal(replayed.currentIndex, 1);
    assert.equal(replayed.playing, true);
  });

  it("TOGGLE_PLAY, TOGGLE_SHUFFLE, SET_REPEAT, CYCLE_REPEAT", () => {
    const start = reducer(initialState, { type: "PLAY_TRACK", track: t0 });
    const paused = reducer(start, { type: "TOGGLE_PLAY" });
    assert.equal(paused.playing, false);
    assert.equal(reducer(paused, { type: "TOGGLE_PLAY" }).playing, true);

    let modeState = start;
    const seen: RepeatMode[] = [];
    for (let i = 0; i < REPEAT_CYCLE.length; i++) {
      modeState = reducer(modeState, { type: "CYCLE_REPEAT" });
      seen.push(modeState.repeat);
    }
    assert.deepEqual(seen, ["all", "one", "off"]);

    const shufOn = reducer(start, { type: "TOGGLE_SHUFFLE", seed: 1 });
    assert.equal(shufOn.shuffle, true);
    const shufOff = reducer(shufOn, { type: "TOGGLE_SHUFFLE", seed: 1 });
    assert.equal(shufOff.shuffle, false);
  });

  it("ADD_TO_QUEUE allows duplicates and PLAY_NEXT inserts right after current (or 0)", () => {
    const emptyNext = reducer(initialState, { type: "PLAY_NEXT", track: t0 });
    assert.deepEqual(emptyNext.queue, [t0]);

    let s = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1], index: 0 });
    s = reducer(s, { type: "ADD_TO_QUEUE", track: t0 }); // duplicate allowed
    assert.equal(s.queue.length, 3);
    s = reducer(s, { type: "PLAY_NEXT", track: t2 });
    assert.deepEqual(
      s.queue.map((t) => t.id),
      [t0.id, t2.id, t1.id, t0.id]
    );
  });

  it("REMOVE_FROM_QUEUE updates index cleanly before, at, after current, and on last track", () => {
    const s = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1, t2, t3], index: 2 });

    // Remove before current → index shifts left
    const rmBefore = reducer(s, { type: "REMOVE_FROM_QUEUE", index: 0 });
    assert.equal(rmBefore.currentIndex, 1);
    assert.equal(rmBefore.loadedTrack, t2);

    // Remove after current → index untouched
    const rmAfter = reducer(s, { type: "REMOVE_FROM_QUEUE", index: 3 });
    assert.equal(rmAfter.currentIndex, 2);
    assert.equal(rmAfter.loadedTrack, t2);

    // Remove at current (last index in 4-track queue at idx 3) → clamps to new last index
    const atLast = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1], index: 1 });
    const pausedAtLast = reducer(atLast, { type: "TOGGLE_PLAY" });
    const rmLastWhilePaused = reducer(pausedAtLast, { type: "REMOVE_FROM_QUEUE", index: 1 });
    assert.equal(rmLastWhilePaused.currentIndex, 0);
    assert.equal(rmLastWhilePaused.loadedTrack, t0);
    assert.equal(rmLastWhilePaused.playing, false);

    // Remove sole remaining track → empty stopped queue
    const sole = reducer(initialState, { type: "PLAY_TRACK", track: t0 });
    const empty = reducer(sole, { type: "REMOVE_FROM_QUEUE", index: 0 });
    assert.deepEqual(empty.queue, []);
    assert.equal(empty.currentIndex, -1);
    assert.equal(empty.loadedTrack, null);
    assert.equal(empty.playing, false);
  });

  it("MOVE_IN_QUEUE preserves currentIndex identity and ignores invalid moves", () => {
    const s = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1, t2, t3], index: 1 });
    const movedCurrent = reducer(s, { type: "MOVE_IN_QUEUE", from: 1, to: 3 });
    assert.equal(movedCurrent.currentIndex, 3);
    assert.equal(movedCurrent.queue[3], t1);

    const movedAround = reducer(s, { type: "MOVE_IN_QUEUE", from: 3, to: 0 });
    assert.equal(movedAround.currentIndex, 2);
    assert.equal(movedAround.queue[2], t1);

    assert.equal(reducer(s, { type: "MOVE_IN_QUEUE", from: -1, to: 1 }), s);
    assert.equal(reducer(s, { type: "MOVE_IN_QUEUE", from: 1, to: 1 }), s);
  });

  it("RADIO_SEEDS deduplicates against existing queue and starts first fresh seed", () => {
    const s = reducer(initialState, { type: "PLAY_QUEUE", tracks: [t0, t1], index: 1 });
    const next = reducer(s, { type: "RADIO_SEEDS", seeds: [t1, t2, t2, t3] });
    // Note: filter checks existing queue; duplicate within `seeds` itself would repeat unless deduped in PlayerContext,
    // wait: check how today's reducer behaves on [t1, t2, t3]:
    assert.equal(next.queue[0], t0);
    assert.equal(next.queue[1], t1);
    assert.equal(next.currentIndex, 2);
    assert.equal(next.loadedTrack, t2);
    assert.equal(next.playing, true);

    const allKnown = reducer(s, { type: "RADIO_SEEDS", seeds: [t0, t1] });
    assert.equal(allKnown, s);
  });

  it("error, retry, auto-retry, UI modal, preview, duration, and volume/mute transitions", () => {
    const s = reducer(initialState, { type: "PLAY_TRACK", track: t0 });
    const ready = reducer(s, { type: "SET_READY" });
    assert.equal(ready.ready, true);

    const errored = reducer(ready, { type: "SET_ERROR", message: "boom" });
    assert.equal(errored.error, "boom");
    assert.equal(errored.playing, false);
    assert.equal(errored.ready, false);

    const retried = reducer(errored, { type: "RETRY_STREAM" });
    assert.equal(retried.streamAttempt, 1);
    assert.equal(retried.error, null);
    assert.equal(retried.playing, true);

    const autoRetried = reducer(retried, { type: "AUTO_RETRY" });
    assert.equal(autoRetried.streamAttempt, 2);
    assert.equal(autoRetried.playing, true);

    const opened = reducer(s, { type: "OPEN_PLAYER" });
    assert.equal(opened.nowPlayingOpen, true);
    assert.equal(reducer(opened, { type: "CLOSE_PLAYER" }).nowPlayingOpen, false);

    assert.equal(reducer(s, { type: "SET_PREVIEW", isPreview: true }).isPreview, true);
    assert.equal(reducer(s, { type: "SET_DURATION", duration: 245 }).duration, 245);

    const muted = reducer(s, { type: "TOGGLE_MUTE" });
    assert.equal(muted.muted, true);
    // Raising volume > 0 automatically unmutes; setting 0 keeps muted.
    assert.equal(reducer(muted, { type: "SET_VOLUME", volume: 0 }).muted, true);
    const raised = reducer(muted, { type: "SET_VOLUME", volume: 1.5 });
    assert.equal(raised.volume, 1);
    assert.equal(raised.muted, false);
    assert.equal(reducer(s, { type: "SET_VOLUME", volume: -0.3 }).volume, 0);

    const restoredVol = reducer(s, { type: "RESTORE_VOLUME", volume: 2, muted: true });
    assert.equal(restoredVol.volume, 1);
    assert.equal(restoredVol.muted, true);
  });

  it("seeded 2,500-step fuzz never throws, mutates frozen state, or breaks invariants", () => {
    const rng = mulberry32(0x4f0a2026);
    const pool = [t0, t1, t2, t3, makeTrack(4), makeTrack(5)];
    const repeats: RepeatMode[] = ["off", "all", "one"];
    let state: PlayerState = deepFreeze(structuredClone(initialState));

    const navigationActions = new Set<PlayerAction["type"]>([
      "PLAY_TRACK",
      "PLAY_QUEUE",
      "SET_QUEUE",
      "NEXT",
      "PREV",
      "RADIO_SEEDS",
      "REMOVE_FROM_QUEUE",
      "MOVE_IN_QUEUE",
    ]);

    for (let step = 0; step < 2500; step++) {
      const seed = Math.floor(rng() * 0x1_0000_0000);
      const op = Math.floor(rng() * 16);
      const n = state.queue.length;
      let action: PlayerAction;

      if (op === 0) {
        action = { type: "PLAY_TRACK", track: pool[Math.floor(rng() * pool.length)]! };
      } else if (op === 1) {
        const len = Math.floor(rng() * 7);
        const tracks = Array.from({ length: len }, () => pool[Math.floor(rng() * pool.length)]!);
        const idx = len > 0 ? Math.floor(rng() * len) : -1;
        action = { type: "PLAY_QUEUE", tracks, index: idx, seed };
      } else if (op === 2) {
        const len = Math.floor(rng() * 6);
        const queue = Array.from({ length: len }, () => pool[Math.floor(rng() * pool.length)]!);
        const currentIndex = len > 0 ? Math.floor(rng() * len) : -1;
        action = {
          type: "SET_QUEUE",
          queue,
          currentIndex,
          repeat: repeats[Math.floor(rng() * 3)],
          shuffle: rng() < 0.5,
          seed,
        };
      } else if (op === 3) {
        action = { type: "NEXT", seed };
      } else if (op === 4) {
        action = { type: "PREV" };
      } else if (op === 5) {
        action = { type: "TOGGLE_PLAY" };
      } else if (op === 6) {
        action = { type: "TOGGLE_SHUFFLE", seed };
      } else if (op === 7) {
        action = { type: "CYCLE_REPEAT" };
      } else if (op === 8 && n < 8) {
        action = { type: "ADD_TO_QUEUE", track: pool[Math.floor(rng() * pool.length)]!, seed };
      } else if (op === 9 && n < 8) {
        action = { type: "PLAY_NEXT", track: pool[Math.floor(rng() * pool.length)]! };
      } else if (op === 10 && n > 0) {
        action = { type: "REMOVE_FROM_QUEUE", index: Math.floor(rng() * n) };
      } else if (op === 11 && n >= 2) {
        action = {
          type: "MOVE_IN_QUEUE",
          from: Math.floor(rng() * n),
          to: Math.floor(rng() * n),
        };
      } else if (op === 12 && n < 8) {
        action = {
          type: "RADIO_SEEDS",
          seeds: [pool[Math.floor(rng() * pool.length)]!],
          seed,
        };
      } else if (op === 13) {
        action = { type: "SET_VOLUME", volume: rng() * 1.4 - 0.2 };
      } else if (op === 14) {
        action = { type: "TOGGLE_MUTE" };
      } else {
        action = { type: "RETRY_STREAM" };
      }

      deepFreeze(state);
      const next = reducer(state, action);
      assert.ok(
        next.currentIndex >= -1 && next.currentIndex <= next.queue.length - 1,
        `step ${step}: currentIndex=${next.currentIndex} out of bounds for length=${next.queue.length}`
      );
      if (navigationActions.has(action.type) && next.currentIndex >= 0) {
        assert.equal(
          next.loadedTrack,
          next.queue[next.currentIndex],
          `step ${step} (${action.type}): loadedTrack mismatch`
        );
      }

      // Persisted slice must survive JSON round trip cleanly.
      const slice = {
        queue: next.queue,
        currentIndex: next.currentIndex,
        repeat: next.repeat,
        shuffle: next.shuffle,
      };
      assert.deepEqual(JSON.parse(JSON.stringify(slice)), slice);

      state = next;
    }
  });
});
