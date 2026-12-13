/**
 * Pure reducer, state/action types, and index helpers for the global player.
 *
 * Extracted from PlayerContext.tsx so test scripts (`tsx`) can exercise queue,
 * shuffle, repeat, and failure transitions directly without React or DOM imports.
 */

import type { RepeatMode, Track } from "@/lib/types";

export interface PlayerState {
  queue: Track[];
  currentIndex: number; // -1 when nothing loaded
  repeat: RepeatMode;
  shuffle: boolean;
  /** Remaining queue indices to play in the current shuffle pass (front = next). Transient (never persisted). */
  shuffleOrder: number[];
  /** Indices already played during shuffle (tail = most recent; capped at 200). Transient (never persisted). */
  shuffleHistory: number[];
  ready: boolean; // true once audio has started playing
  playing: boolean;
  duration: number; // seconds
  error: string | null;
  loadedTrack: Track | null; // the track currently bound to <audio> src
  /** Retry nonce: bumping it re-fires the stream-resolution effect after an
   *  error, so a failed stream can be retried by the user (see togglePlay). */
  streamAttempt: number;
  /** Whether the FullPlayer view is open. Session-only (never persisted). */
  nowPlayingOpen: boolean;
  /** true when the CURRENTLY-bound stream is a ~30s preview (iTunes fallback),
   *  not the full song. Derived from the LAST /api/stream response so it stays
   *  honest as tracks change — see SET_PREVIEW. Transient, never persisted. */
  isPreview: boolean;
  /** Output gain 0..1 for the shared <audio> element. Persisted so a user's
   *  preferred loudness survives reloads (see VOLUME_STORAGE_KEY). */
  volume: number;
  /** Mute flag for the shared <audio> element. Persisted alongside volume. */
  muted: boolean;
}

export type PlayerAction =
  | { type: "PLAY_TRACK"; track: Track }
  | { type: "PLAY_QUEUE"; tracks: Track[]; index: number; seed?: number }
  | {
      type: "SET_QUEUE";
      queue: Track[];
      currentIndex: number;
      repeat?: RepeatMode;
      shuffle?: boolean;
      seed?: number;
    }
  | { type: "ADD_TO_QUEUE"; track: Track; seed?: number }
  | { type: "PLAY_NEXT"; track: Track }
  | { type: "REMOVE_FROM_QUEUE"; index: number }
  | { type: "MOVE_IN_QUEUE"; from: number; to: number }
  | { type: "SET_REPEAT"; repeat: RepeatMode }
  | { type: "CYCLE_REPEAT" }
  | { type: "TOGGLE_SHUFFLE"; seed?: number }
  | { type: "TOGGLE_PLAY" }
  | { type: "NEXT"; seed?: number }
  | { type: "PREV" }
  | { type: "RADIO_SEEDS"; seeds: Track[]; seed?: number }
  | { type: "SET_DURATION"; duration: number }
  | { type: "SET_READY" }
  | { type: "SET_ERROR"; message: string }
  | { type: "AUTO_RETRY" }
  | { type: "RETRY_STREAM" }
  | { type: "OPEN_PLAYER" }
  | { type: "CLOSE_PLAYER" }
  | { type: "SET_PREVIEW"; isPreview: boolean }
  | { type: "SET_VOLUME"; volume: number }
  | { type: "TOGGLE_MUTE" }
  | { type: "RESTORE_VOLUME"; volume: number; muted: boolean };

/** Initial state — nothing loaded until the persisted snapshot is restored. */
export const initialState: PlayerState = {
  queue: [],
  currentIndex: -1,
  repeat: "off",
  shuffle: false,
  shuffleOrder: [],
  shuffleHistory: [],
  ready: false,
  playing: false,
  duration: 0,
  error: null,
  loadedTrack: null,
  streamAttempt: 0,
  nowPlayingOpen: false,
  isPreview: false,
  volume: 1,
  muted: false,
};

export const REPEAT_CYCLE: RepeatMode[] = ["off", "all", "one"];
export const SHUFFLE_HISTORY_MAX = 200;

/** Deterministic PRNG (mulberry32) so all shuffle randomness comes from action seeds. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle returning a new array for a fixed seed. */
export function shuffleIndices(indices: readonly number[], seed: number): number[] {
  const arr = [...indices];
  const rand = mulberry32(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/** Build a shuffled pass of all queue indices other than `excludeIndex`. */
export function buildShuffleOrder(
  length: number,
  excludeIndex: number,
  seed: number
): number[] {
  if (length <= 1) return [];
  const rest: number[] = [];
  for (let i = 0; i < length; i++) {
    if (i !== excludeIndex) rest.push(i);
  }
  return shuffleIndices(rest, seed);
}

/** Drop `removedIndex` and shift larger indices down by one. */
export function remapAfterRemove(
  indices: readonly number[],
  removedIndex: number
): number[] {
  const out: number[] = [];
  for (const i of indices) {
    if (i === removedIndex) continue;
    out.push(i > removedIndex ? i - 1 : i);
  }
  return out;
}

/** Shift stored indices at or above `insertIndex` up by one to keep them aligned after insertion. */
export function remapAfterInsert(
  indices: readonly number[],
  insertIndex: number
): number[] {
  return indices.map((i) => (i >= insertIndex ? i + 1 : i));
}

/** Remap stored indices after moving one queue element from `from` to `to`. */
export function remapAfterMove(
  indices: readonly number[],
  from: number,
  to: number
): number[] {
  if (from === to) return [...indices];
  return indices.map((i) => {
    if (i === from) return to;
    if (from < to && i > from && i <= to) return i - 1;
    if (from > to && i >= to && i < from) return i + 1;
    return i;
  });
}

function pushShuffleHistory(history: readonly number[], index: number): number[] {
  if (index < 0) return [...history];
  const next = [...history, index];
  return next.length > SHUFFLE_HISTORY_MAX
    ? next.slice(next.length - SHUFFLE_HISTORY_MAX)
    : next;
}

/**
 * Legacy helper preserved for backwards compatibility; now deterministic from `seed`.
 */
export function pickRandomIndex(current: number, length: number, seed = 0): number {
  if (length <= 0) return -1;
  if (length === 1) return 0;
  const candidates: number[] = [];
  for (let i = 0; i < length; i++) {
    if (i !== current) candidates.push(i);
  }
  const idx = Math.floor(mulberry32(seed)() * candidates.length);
  return candidates[idx] ?? 0;
}

/**
 * Resolve where a deterministic forward preview / advance lands.
 * Returns the target index, or -1 when nothing is known next (end of queue/pass
 * with repeat off, or repeat all before the next shuffle pass is seeded).
 */
export function computeForwardIndex(
  current: number,
  length: number,
  repeat: RepeatMode,
  shuffle: boolean,
  shuffleOrder: readonly number[] = []
): number {
  if (length === 0) return -1;
  if (shuffle) {
    if (shuffleOrder.length > 0) return shuffleOrder[0];
    if (repeat === "one" && current >= 0 && current < length) return current;
    if (repeat === "all" && length === 1) return 0;
    return -1;
  }
  const next = current + 1;
  if (next < length) return next;
  // Wrapped past the end.
  if (repeat === "all") return 0;
  if (repeat === "one") return current; // replay same track
  return -1; // repeat "off" → stop
}

export function reducer(state: PlayerState, action: PlayerAction): PlayerState {
  switch (action.type) {
    case "PLAY_TRACK": {
      // Replace the queue with a single-track queue on a fresh manual play.
      // WHY: a search-result click is a brand-new listening session.
      return {
        ...state,
        queue: [action.track],
        currentIndex: 0,
        shuffleOrder: [],
        shuffleHistory: [],
        loadedTrack: action.track,
        duration: action.track.duration || 0,
        playing: true,
        ready: false,
        error: null,
      };
    }

    case "PLAY_QUEUE": {
      // Adopt a whole queue and start at `index`. We set loadedTrack explicitly
      // so the existing stream-resolution effect re-fires for the new track.
      const inRange =
        action.index >= 0 && action.index < action.tracks.length;
      const track = inRange ? action.tracks[action.index] : null;
      const shuffleOrder =
        state.shuffle && inRange
          ? buildShuffleOrder(action.tracks.length, action.index, action.seed ?? 0)
          : [];
      return {
        ...state,
        queue: action.tracks,
        currentIndex: inRange ? action.index : -1,
        shuffleOrder,
        shuffleHistory: [],
        loadedTrack: track,
        duration: track ? track.duration || 0 : 0,
        playing: !!track,
        ready: false,
        error: null,
      };
    }

    case "SET_QUEUE": {
      // Adopt an externally-provided queue (e.g. restored from storage).
      // playing:false — a reload happens outside a user gesture, so the browser
      // blocks autoplay here. We leave the mini-player paused with duration
      // populated and defer /api/stream resolution until the user's first play tap.
      const inRange =
        action.currentIndex >= 0 && action.currentIndex < action.queue.length;
      const restored = inRange ? action.queue[action.currentIndex] : null;
      const repeat = action.repeat ?? state.repeat;
      const shuffle = action.shuffle ?? state.shuffle;
      const shuffleOrder =
        shuffle && inRange
          ? buildShuffleOrder(action.queue.length, action.currentIndex, action.seed ?? 0)
          : [];
      return {
        ...state,
        queue: action.queue,
        currentIndex: inRange ? action.currentIndex : -1,
        repeat,
        shuffle,
        shuffleOrder,
        shuffleHistory: [],
        loadedTrack: restored,
        duration: restored ? restored.duration || 0 : 0,
        playing: false,
        ready: false,
        error: null,
      };
    }

    case "ADD_TO_QUEUE": {
      // Append to the end. Duplicates are allowed (a user may want the same
      // song twice in a playlist); dedupe is intentionally not required.
      const newIdx = state.queue.length;
      const q = [...state.queue, action.track];
      if (!state.shuffle) return { ...state, queue: q };
      const pos = Math.floor(
        mulberry32(action.seed ?? 0)() * (state.shuffleOrder.length + 1)
      );
      const nextOrder = [...state.shuffleOrder];
      nextOrder.splice(pos, 0, newIdx);
      return { ...state, queue: q, shuffleOrder: nextOrder };
    }

    case "PLAY_NEXT": {
      // Insert the track right after the current one so it plays next.
      // With nothing loaded (currentIndex -1), it lands at the front.
      const insertAt = state.currentIndex < 0 ? 0 : state.currentIndex + 1;
      const q = [...state.queue];
      q.splice(insertAt, 0, action.track);
      if (!state.shuffle) return { ...state, queue: q };
      return {
        ...state,
        queue: q,
        shuffleOrder: [insertAt, ...remapAfterInsert(state.shuffleOrder, insertAt)],
        shuffleHistory: remapAfterInsert(state.shuffleHistory, insertAt),
      };
    }

    case "REMOVE_FROM_QUEUE": {
      const idx = action.index;
      if (idx < 0 || idx >= state.queue.length) return state;
      const q = state.queue.filter((_, i) => i !== idx);
      const remappedOrder = state.shuffle
        ? remapAfterRemove(state.shuffleOrder, idx)
        : [];
      const remappedHistory = state.shuffle
        ? remapAfterRemove(state.shuffleHistory, idx)
        : [];
      if (idx < state.currentIndex) {
        // Removing a track before the current one shifts the current index left.
        return {
          ...state,
          queue: q,
          currentIndex: state.currentIndex - 1,
          shuffleOrder: remappedOrder,
          shuffleHistory: remappedHistory,
        };
      }
      if (idx > state.currentIndex) {
        // Removing a track after the current one leaves the index untouched.
        return {
          ...state,
          queue: q,
          shuffleOrder: remappedOrder,
          shuffleHistory: remappedHistory,
        };
      }
      // Removed the track that is currently playing: empty queue → stop cleanly;
      // otherwise advance to the front of shuffleOrder (when shuffling) or the
      // track now sitting at this index.
      if (q.length === 0) {
        return {
          ...state,
          queue: q,
          currentIndex: -1,
          shuffleOrder: [],
          shuffleHistory: [],
          loadedTrack: null,
          duration: 0,
          playing: false,
          ready: false,
        };
      }
      if (state.shuffle) {
        if (remappedOrder.length > 0) {
          const ci = remappedOrder[0];
          const nextLoaded = q[ci];
          return {
            ...state,
            queue: q,
            currentIndex: ci,
            shuffleOrder: remappedOrder.slice(1),
            shuffleHistory: remappedHistory,
            loadedTrack: nextLoaded,
            duration: nextLoaded ? nextLoaded.duration || 0 : 0,
            ready: false,
            playing: state.playing,
          };
        }
        const ci = Math.min(state.currentIndex, q.length - 1);
        const nextLoaded = q[ci];
        return {
          ...state,
          queue: q,
          currentIndex: ci,
          shuffleOrder: [],
          shuffleHistory: remappedHistory.filter((i) => i !== ci),
          loadedTrack: nextLoaded,
          duration: nextLoaded ? nextLoaded.duration || 0 : 0,
          ready: false,
          playing: state.playing,
        };
      }
      const ci = Math.min(state.currentIndex, q.length - 1);
      const nextLoaded = q[ci];
      return {
        ...state,
        queue: q,
        currentIndex: ci,
        loadedTrack: nextLoaded,
        duration: nextLoaded ? nextLoaded.duration || 0 : 0,
        ready: false,
        playing: state.playing, // preserve play intent — removing the current track
        // must not force playback while paused (Bug #12).
      };
    }

    case "MOVE_IN_QUEUE": {
      const from = action.from;
      const to = action.to;
      const q = [...state.queue];
      if (from < 0 || from >= q.length || to < 0 || to >= q.length || from === to) {
        return state;
      }
      const [item] = q.splice(from, 1);
      q.splice(to, 0, item);
      // Re-point currentIndex, shuffleOrder, and shuffleHistory so each keeps
      // tracking the SAME track entries after reorder.
      const ci = state.currentIndex < 0
        ? state.currentIndex
        : remapAfterMove([state.currentIndex], from, to)[0];
      return {
        ...state,
        queue: q,
        currentIndex: ci,
        shuffleOrder: state.shuffle ? remapAfterMove(state.shuffleOrder, from, to) : [],
        shuffleHistory: state.shuffle ? remapAfterMove(state.shuffleHistory, from, to) : [],
      };
    }

    case "SET_REPEAT":
      return { ...state, repeat: action.repeat };

    case "CYCLE_REPEAT": {
      // off → all → one → off. Next mode is index of current + 1, wrapped.
      const cur = REPEAT_CYCLE.indexOf(state.repeat);
      const nextMode = REPEAT_CYCLE[(cur + 1) % REPEAT_CYCLE.length];
      return { ...state, repeat: nextMode };
    }

    case "TOGGLE_SHUFFLE": {
      const nextShuffle = !state.shuffle;
      if (!nextShuffle) {
        return { ...state, shuffle: false, shuffleOrder: [], shuffleHistory: [] };
      }
      const shuffleOrder =
        state.currentIndex >= 0 && state.currentIndex < state.queue.length
          ? buildShuffleOrder(state.queue.length, state.currentIndex, action.seed ?? 0)
          : buildShuffleOrder(state.queue.length, -1, action.seed ?? 0);
      return {
        ...state,
        shuffle: true,
        shuffleOrder,
        shuffleHistory: [],
      };
    }

    case "TOGGLE_PLAY": {
      return { ...state, playing: !state.playing };
    }

    case "NEXT": {
      if (state.queue.length === 0) return { ...state, playing: false };
      if (!state.shuffle) {
        const nextIndex = computeForwardIndex(
          state.currentIndex,
          state.queue.length,
          state.repeat,
          false
        );
        if (nextIndex === -1) {
          // Nothing after the end → stop, but keep the current track so the
          // MiniPlayer still has something to show.
          return { ...state, playing: false };
        }
        const nextTrack = state.queue[nextIndex];
        return {
          ...state,
          currentIndex: nextIndex,
          loadedTrack: nextTrack,
          duration: nextTrack.duration || 0,
          ready: false,
          playing: true,
          error: null,
        };
      }

      if (state.shuffleOrder.length > 0) {
        const nextIndex = state.shuffleOrder[0];
        const nextTrack = state.queue[nextIndex];
        return {
          ...state,
          currentIndex: nextIndex,
          shuffleOrder: state.shuffleOrder.slice(1),
          shuffleHistory: pushShuffleHistory(state.shuffleHistory, state.currentIndex),
          loadedTrack: nextTrack,
          duration: nextTrack.duration || 0,
          ready: false,
          playing: true,
          error: null,
        };
      }

      // End of shuffle pass (shuffleOrder is empty).
      if (state.repeat === "off") {
        return { ...state, playing: false };
      }
      if (state.repeat === "one") {
        const cur = state.currentIndex >= 0 ? state.queue[state.currentIndex] : null;
        if (!cur) return { ...state, playing: false };
        return {
          ...state,
          loadedTrack: cur,
          duration: cur.duration || 0,
          ready: false,
          playing: true,
          error: null,
        };
      }
      // repeat === "all": start a fresh pass over all indices whose first track
      // never repeats `state.currentIndex` when queue.length > 1.
      const n = state.queue.length;
      const seed = action.seed ?? 0;
      let nextIndex = 0;
      if (n > 1) {
        const firstChoices: number[] = [];
        for (let i = 0; i < n; i++) {
          if (i !== state.currentIndex) firstChoices.push(i);
        }
        const rand = mulberry32(seed);
        nextIndex = firstChoices[Math.floor(rand() * firstChoices.length)] ?? 0;
      }
      const nextOrder = buildShuffleOrder(n, nextIndex, (seed ^ 0x9e3779b9) >>> 0);
      const nextHistory = pushShuffleHistory(state.shuffleHistory, state.currentIndex);
      const nextTrack = state.queue[nextIndex];
      return {
        ...state,
        currentIndex: nextIndex,
        shuffleOrder: nextOrder,
        shuffleHistory: nextHistory,
        loadedTrack: nextTrack,
        duration: nextTrack.duration || 0,
        ready: false,
        playing: true,
        error: null,
      };
    }

    case "PREV": {
      if (state.queue.length === 0 || state.currentIndex < 0) return state;
      if (state.shuffle) {
        if (state.shuffleHistory.length === 0) return state;
        const targetIdx = state.shuffleHistory[state.shuffleHistory.length - 1];
        if (targetIdx < 0 || targetIdx >= state.queue.length) return state;
        const track = state.queue[targetIdx];
        const nextOrder =
          targetIdx === state.currentIndex
            ? state.shuffleOrder.filter((i) => i !== targetIdx)
            : [
                state.currentIndex,
                ...state.shuffleOrder.filter(
                  (i) => i !== targetIdx && i !== state.currentIndex
                ),
              ];
        return {
          ...state,
          currentIndex: targetIdx,
          shuffleOrder: nextOrder,
          shuffleHistory: state.shuffleHistory.slice(0, -1),
          loadedTrack: track,
          duration: track.duration || 0,
          ready: false,
          playing: true,
          error: null,
        };
      }
      // Sequential: one step back. Wrap to the last track ONLY when repeat is
      // on ('all'/'one'); with repeat 'off' at the start of the queue, clamp to
      // index 0 instead so the current track reloads (restarts) rather than
      // jumping to the queue's end (Bug #13).
      let targetIdx = state.currentIndex - 1;
      if (targetIdx < 0) targetIdx = state.repeat !== "off" ? state.queue.length - 1 : 0;
      const track = state.queue[targetIdx];
      return {
        ...state,
        currentIndex: targetIdx,
        loadedTrack: track,
        duration: track.duration || 0,
        ready: false,
        playing: true,
        error: null,
      };
    }

    case "RADIO_SEEDS": {
      // Radio autoplay (plan §4.1): append fetched seeds to the queue and start
      // playing the first new one. Seeding is already deduped client-side before
      // dispatch; the reducer RE-dedupes against the current queue too so a stale
      // or near-concurrent dispatch (the 'ended' listener + a manual NEXT both
      // triggering radio) can never append the same track twice.
      if (action.seeds.length === 0) return state;
      const known = new Set(state.queue.map((t) => t.id));
      const freshSeeds = action.seeds.filter((t) => t && t.id && !known.has(t.id));
      if (freshSeeds.length === 0) return state; // everything already queued
      const q = [...state.queue, ...freshSeeds];
      const firstSeedIndex = state.queue.length; // index of the first appended seed
      const firstSeed = q[firstSeedIndex];
      if (!firstSeed) return state;
      if (!state.shuffle) {
        return {
          ...state,
          queue: q,
          currentIndex: firstSeedIndex,
          loadedTrack: firstSeed,
          duration: firstSeed.duration || 0,
          ready: false,
          playing: true,
          error: null,
        };
      }
      const rand = mulberry32(action.seed ?? 0);
      const nextOrder = [...state.shuffleOrder];
      for (let i = firstSeedIndex + 1; i < q.length; i++) {
        const pos = Math.floor(rand() * (nextOrder.length + 1));
        nextOrder.splice(pos, 0, i);
      }
      const nextHistory = pushShuffleHistory(state.shuffleHistory, state.currentIndex);
      return {
        ...state,
        queue: q,
        currentIndex: firstSeedIndex,
        shuffleOrder: nextOrder,
        shuffleHistory: nextHistory,
        loadedTrack: firstSeed,
        duration: firstSeed.duration || 0,
        ready: false,
        playing: true,
        error: null,
      };
    }

    case "SET_DURATION":
      return { ...state, duration: action.duration };

    case "SET_READY":
      return { ...state, ready: true, error: null };

    case "SET_ERROR":
      return { ...state, error: action.message, playing: false, ready: false };

    case "RETRY_STREAM":
      // Bump the retry nonce so the stream-resolution effect re-fires for the
      // SAME loadedTrack after it failed. WITHOUT this, a SET_ERROR track would
      // be stuck forever: the effect only depends on loadedTrack, which hasn't
      // changed. Clearing `error` + `playing:true` makes the tap that triggers
      // it (a user gesture) also request playback of the re-resolved URL.
      return { ...state, streamAttempt: state.streamAttempt + 1, error: null, playing: true };

    case "AUTO_RETRY":
      // Silent automatic retry for a mid-track or transient stream failure:
      // keeps playing:true and error:null so no error chrome or toast flashes.
      return { ...state, streamAttempt: state.streamAttempt + 1, error: null, playing: true };

    case "OPEN_PLAYER":
      // Open the FullPlayer view. Deliberately session-only: never persisted,
      // so a reload restores the compact mini-player rather than a modal.
      return { ...state, nowPlayingOpen: true };

    case "CLOSE_PLAYER":
      return { ...state, nowPlayingOpen: false };

    case "SET_PREVIEW":
      // Record whether the last-resolved /api/stream for the CURRENT track is a
      // ~30s preview. Derived from the stream response (not per-reducer) so it
      // stays in sync with whichever stream is actually bound to <audio>.
      return { ...state, isPreview: action.isPreview };

    case "SET_VOLUME":
      // Clamp 0..1 and allow muted->unmuted when the user raises volume above
      // zero (a natural expectation: dragging the slider up audibly unmutes).
      return {
        ...state,
        volume: Math.min(1, Math.max(0, action.volume)),
        muted: action.volume > 0 ? false : state.muted,
      };

    case "TOGGLE_MUTE":
      return { ...state, muted: !state.muted };

    case "RESTORE_VOLUME":
      // Rehydrate the persisted loudness on mount (SET_VOLUME and TOGGLE_MUTE
      // are separate because the slider and mute toggle are independent user
      // actions; this one restores BOTH at once from storage). Clamped to keep
      // a corrupt stored value from ever escaping 0..1.
      return {
        ...state,
        volume: Math.min(1, Math.max(0, action.volume)),
        muted: action.muted,
      };

    default:
      return state;
  }
}
