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
  | { type: "PLAY_QUEUE"; tracks: Track[]; index: number }
  | { type: "SET_QUEUE"; queue: Track[]; currentIndex: number }
  | { type: "ADD_TO_QUEUE"; track: Track }
  | { type: "PLAY_NEXT"; track: Track }
  | { type: "REMOVE_FROM_QUEUE"; index: number }
  | { type: "MOVE_IN_QUEUE"; from: number; to: number }
  | { type: "SET_REPEAT"; repeat: RepeatMode }
  | { type: "CYCLE_REPEAT" }
  | { type: "TOGGLE_SHUFFLE" }
  | { type: "TOGGLE_PLAY" }
  | { type: "NEXT" }
  | { type: "PREV" }
  | { type: "RADIO_SEEDS"; seeds: Track[] }
  | { type: "SET_DURATION"; duration: number }
  | { type: "SET_READY" }
  | { type: "SET_ERROR"; message: string }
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

/**
 * Pick a random queue index that is not `current`, if one is available.
 *
 * WHY this helper exists apart from sequential advance: shuffle's contract is
 * "never immediately repeat the same track", so it needs its own draw. A queue
 * of length 1 has no alternative, so it falls back to `current` (replay).
 */
export function pickRandomIndex(current: number, length: number): number {
  if (length <= 0) return -1;
  if (length === 1) return 0;
  let idx = current;
  while (idx === current) idx = Math.floor(Math.random() * length);
  return idx;
}

/**
 * Resolve where a forward advance (user NEXT or auto-advance) should land.
 * Returns the target index, or -1 to signal "stop" (repeat off, past the end).
 *
 * - shuffle ON: random index != current (no immediate repeat), looping forever.
 * - shuffle OFF: sequential; wrap to 0 when repeat is 'all', stay put for 'one',
 *   and stop (-1) when repeat is 'off' and we've passed the end.
 */
export function computeForwardIndex(
  current: number,
  length: number,
  repeat: RepeatMode,
  shuffle: boolean
): number {
  if (length === 0) return -1;
  if (shuffle) return pickRandomIndex(current, length);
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
      return {
        ...state,
        queue: action.tracks,
        currentIndex: action.index,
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
      const restored =
        action.currentIndex >= 0 && action.currentIndex < action.queue.length
          ? action.queue[action.currentIndex]
          : null;
      return {
        ...state,
        queue: action.queue,
        currentIndex: action.currentIndex,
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
      return { ...state, queue: [...state.queue, action.track] };
    }

    case "PLAY_NEXT": {
      // Insert the track right after the current one so it plays next.
      // With nothing loaded (currentIndex -1), it lands at the front.
      const insertAt = state.currentIndex < 0 ? 0 : state.currentIndex + 1;
      const q = [...state.queue];
      q.splice(insertAt, 0, action.track);
      return { ...state, queue: q };
    }

    case "REMOVE_FROM_QUEUE": {
      const idx = action.index;
      if (idx < 0 || idx >= state.queue.length) return state;
      const q = state.queue.filter((_, i) => i !== idx);
      if (idx < state.currentIndex) {
        // Removing a track before the current one shifts the current index left.
        return { ...state, queue: q, currentIndex: state.currentIndex - 1 };
      }
      if (idx > state.currentIndex) {
        // Removing a track after the current one leaves the index untouched.
        return { ...state, queue: q };
      }
      // Removed the track that is currently playing: empty queue → stop cleanly;
      // otherwise auto-advance to the track now sitting at this index.
      if (q.length === 0) {
        return {
          ...state,
          queue: q,
          currentIndex: -1,
          loadedTrack: null,
          duration: 0,
          playing: false,
          ready: false,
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
      // Re-point currentIndex so it keeps tracking the SAME track after reorder.
      let ci = state.currentIndex;
      if (ci === from) ci = to;
      else if (from < ci && to >= ci) ci = ci - 1;
      else if (from > ci && to <= ci) ci = ci + 1;
      return { ...state, queue: q, currentIndex: ci };
    }

    case "SET_REPEAT":
      return { ...state, repeat: action.repeat };

    case "CYCLE_REPEAT": {
      // off → all → one → off. Next mode is index of current + 1, wrapped.
      const cur = REPEAT_CYCLE.indexOf(state.repeat);
      const nextMode = REPEAT_CYCLE[(cur + 1) % REPEAT_CYCLE.length];
      return { ...state, repeat: nextMode };
    }

    case "TOGGLE_SHUFFLE":
      return { ...state, shuffle: !state.shuffle };

    case "TOGGLE_PLAY": {
      return { ...state, playing: !state.playing };
    }

    case "NEXT": {
      const nextIndex = computeForwardIndex(
        state.currentIndex,
        state.queue.length,
        state.repeat,
        state.shuffle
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

    case "PREV": {
      if (state.queue.length === 0 || state.currentIndex < 0) return state;
      let targetIdx: number;
      if (state.shuffle) {
        targetIdx = pickRandomIndex(state.currentIndex, state.queue.length);
      } else {
        // Sequential: one step back. Wrap to the last track ONLY when repeat is
        // on ('all'/'one'); with repeat 'off' at the start of the queue, clamp to
        // index 0 instead so the current track reloads (restarts) rather than
        // jumping to the queue's end (Bug #13).
        targetIdx = state.currentIndex - 1;
        if (targetIdx < 0) targetIdx = state.repeat !== "off" ? state.queue.length - 1 : 0;
      }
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
