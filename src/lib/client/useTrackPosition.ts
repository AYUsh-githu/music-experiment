"use client";

/**
 * useTrackPosition — the PLAYHEAD, on demand, without re-rendering anything.
 *
 * WHY a ref and not a hook-with-state: every consumer of this (a waveform, a
 * kinetic headline, a hue shift) needs a value that changes 60 times a second.
 * Round-tripping that through React state would re-render the player subtree on
 * every frame. Instead this returns a stable object whose `read()` returns the
 * current position in seconds, and the consumer drives its own rAF loop. The
 * player remains the single owner of playback; this file only OBSERVES.
 *
 * WHY it can never touch the shared <audio>: the element is reached through
 * `findSharedAudio()`, which only ever READS `currentTime`, `duration` and
 * `paused`. It is never assigned, never re-created, and no AudioContext is
 * built from it — creating a MediaElementSource on a cross-origin stream can
 * silence playback outright (the same hazard documented on HomeHero and
 * LyricsPanel). So every "audio-reactive" effect in this app is driven by the
 * real playhead clock, not by an analyser tap.
 */

import { getActivePlaybackEngine } from "@/lib/client/playState";
import {
  YT_STATE,
  ytGetCurrentTime,
  ytGetDuration,
  ytGetPlayerState,
} from "@/lib/client/youtubeIframe";

/** The track playhead, readable at any time. */
export interface TrackPosition {
  /** Current position in seconds. 0 when no player is active. */
  time: number;
  /** Media duration in seconds. 0 until metadata arrives. */
  duration: number;
  /** 0..1 (clamped). The single value most effects want. */
  ratio: number;
  /** True while the active engine is actually advancing. */
  playing: boolean;
}

/** Same selector PlayerContext uses to find the one shared element. */
const AUDIO_SELECTOR = "audio[data-sonic-audio]";

function findSharedAudio(): HTMLAudioElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLAudioElement>(AUDIO_SELECTOR);
}

/** Pure helper that computes clamped ratio for a playhead sample. */
export function computeTrackPosition(
  time: number,
  duration: number,
  playing: boolean,
): TrackPosition {
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const safeTime = Number.isFinite(time) && time > 0 ? time : 0;
  return {
    time: safeTime,
    duration: safeDur,
    ratio: safeDur > 0 ? Math.min(1, Math.max(0, safeTime / safeDur)) : 0,
    playing,
  };
}

/** Read the current position from the active engine (YouTube IFrame or <audio>). */
export function readPosition(): TrackPosition {
  if (getActivePlaybackEngine() === "youtube-iframe") {
    const time = ytGetCurrentTime();
    const duration = ytGetDuration();
    const playing = ytGetPlayerState() === YT_STATE.PLAYING;
    return computeTrackPosition(time, duration, playing);
  }
  const el = findSharedAudio();
  if (!el) return { time: 0, duration: 0, ratio: 0, playing: false };
  return computeTrackPosition(el.currentTime, el.duration, !el.paused && !el.ended);
}

/**
 * A stable accessor object. Deliberately NOT a hook that returns state: callers
 * put `position.read()` inside their own requestAnimationFrame tick.
 */
export function createPositionReader(): { read: () => TrackPosition } {
  return { read: readPosition };
}

/* ------------------------------------------------------------------------- *
 * Visibility gate (Phase 8.5)
 * ------------------------------------------------------------------------- */

/*
 * WHY a module-level subscriber set instead of `usePageVisible()` per consumer:
 * `usePageVisible` installs its own `visibilitychange` listener and its own
 * `useState` in EVERY component that calls it. The full player now runs three
 * independent rAF loops (scrub waveform, kinetic headline, decode strip) and a
 * page can render several kinetic headlines at once — each of those would add a
 * listener and a state update on every tab switch, for a boolean that is
 * identical for all of them. One hidden listener with a fan-out set keeps this
 * O(1) in listeners and lets a consumer read the CURRENT value synchronously
 * from inside its tick, with no render at all.
 */
const visibilityListeners = new Set<() => void>();
let visibilityBound = false;

function bindVisibility(): void {
  if (visibilityBound || typeof document === "undefined") return;
  visibilityBound = true;
  document.addEventListener(
    "visibilitychange",
    () => {
      for (const fn of visibilityListeners) fn();
    },
    { passive: true },
  );
}

/**
 * Subscribe to tab visibility without owning any state.
 *
 * `onChange` fires on every visibility flip; the consumer keeps its own boolean
 * in a ref. The underlying listener is attached the first time anyone
 * subscribes and is never torn down (the document outlives every component), so
 * repeated mount / unmount cycles cost nothing.
 *
 * @returns an unsubscribe function, for the effect cleanup.
 */
export function subscribeVisibility(onChange: () => void): () => void {
  bindVisibility();
  visibilityListeners.add(onChange);
  return () => {
    visibilityListeners.delete(onChange);
  };
}

/** Whether the tab is currently visible. Read it inside a tick, not during
 *  render — it is not reactive on its own. */
export function isPageVisible(): boolean {
  // SSR and pre-hydration: assume visible — the still frame that consumers
  // paint first is a single paint, not a loop, so "visible" is the safe answer.
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible";
}

