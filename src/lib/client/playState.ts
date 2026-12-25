"use client";

import { useSyncExternalStore } from "react";

/**
 * playState — a tiny external store for "is audio currently playing?".
 *
 * WHY this exists: `Shell` is the server-side app frame that RENDERS
 * `AppProviders` as a child, so `Shell` sits ABOVE the PlayerProvider and
 * cannot call `usePlayer()` (that throws by design, and it made every route —
 * including the static `/_not-found` — fail to prerender). But the Shell's
 * brand mark still wants to animate its waveform while music plays.
 *
 * So the provider-side `PlayStateSync` publishes the flag here and the Shell
 * subscribes with `useSyncExternalStore` — a one-way, render-safe channel with
 * no context dependency and no server snapshot hazard (the server always sees
 * `false`, which is exactly what the SSR markup renders).
 *
 * This never touches playback logic; it only mirrors a boolean outward.
 */

let playing = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

/** Provider-side publish (called by PlayStateSync inside PlayerProvider). */
export function setPlayState(next: boolean): void {
  if (next === playing) return;
  playing = next;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => playing;
/** SSR + first client render: never animating (matches the static markup). */
const getServerSnapshot = () => false;

/** Shell-side read: true while audio is playing anywhere in the app. */
export function useIsPlaying(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/* ------------------------------------------------------------------------- *
 * Now-playing summary (Phase 8) — the second, wider outward channel.
 * ------------------------------------------------------------------------- */

/**
 * The minimal now-playing facts the Shell's album-art rail needs to render the
 * lyrics overlay without reaching into the player context (which it must not do
 * — it sits above the provider).
 *
 * WHY a plain nullable object rather than individual booleans: the rail has to
 * decide "is there a track at all", "what is it called" and "should the toggle
 * be operable" from ONE snapshot; three separate stores could be torn apart by
 * a track change landing between two of them.
 */
export interface NowPlayingSummary {
  id: string;
  title: string;
  artist: string;
  artwork: string;
}

let nowPlaying: NowPlayingSummary | null = null;
const nowPlayingListeners = new Set<() => void>();

/** Provider-side publish (called by PlayStateSync inside PlayerProvider). */
export function setNowPlaying(next: NowPlayingSummary | null): void {
  // Compare by identity on the id + title so a re-render with an equal summary
  // does not wake every subscriber for nothing.
  if (next === nowPlaying) return;
  if (
    next &&
    nowPlaying &&
    next.id === nowPlaying.id &&
    next.title === nowPlaying.title &&
    next.artist === nowPlaying.artist &&
    next.artwork === nowPlaying.artwork
  ) {
    return;
  }
  nowPlaying = next;
  for (const l of nowPlayingListeners) l();
}

function subscribeNowPlaying(listener: () => void): () => void {
  nowPlayingListeners.add(listener);
  return () => {
    nowPlayingListeners.delete(listener);
  };
}

const getNowPlayingSnapshot = () => nowPlaying;
/** SSR + first client render: nothing loaded, which is what the static markup
 *  (no track) renders. */
const getNowPlayingServerSnapshot = (): NowPlayingSummary | null => null;

/** Shell-side read: the current track summary, or null when nothing is loaded. */
export function useNowPlaying(): NowPlayingSummary | null {
  return useSyncExternalStore(
    subscribeNowPlaying,
    getNowPlayingSnapshot,
    getNowPlayingServerSnapshot,
  );
}

function subscribePlayAndTrack(listener: () => void): () => void {
  listeners.add(listener);
  nowPlayingListeners.add(listener);
  return () => {
    listeners.delete(listener);
    nowPlayingListeners.delete(listener);
  };
}

/**
 * Primitive row selector: true only when `trackId` matches the loaded track.
 * Components re-render ONLY when their own boolean flips (never on unrelated
 * track changes, progress ticks, or volume changes).
 */
export function useIsCurrentTrack(trackId: string): boolean {
  return useSyncExternalStore(
    subscribeNowPlaying,
    () => (trackId ? nowPlaying?.id === trackId : false),
    getServerSnapshot,
  );
}

/**
 * Primitive row selector: true only when `trackId` is current AND playing.
 * Re-renders ONLY when this row's own active-playing boolean flips.
 */
export function useIsTrackPlaying(trackId: string): boolean {
  return useSyncExternalStore(
    subscribePlayAndTrack,
    () => (trackId ? playing && nowPlaying?.id === trackId : false),
    getServerSnapshot,
  );
}

/* ------------------------------------------------------------------------- *
 * Playback mode summary (Phase 8.5) — repeat + shuffle, outward.
 * ------------------------------------------------------------------------- */

/**
 * The playback MODE the Shell's rail needs to show a caption such as
 * "Shuffle · Repeat all" under the cover.
 *
 * WHY this lives here and not in `NowPlayingSummary`: the rail must not redraw
 * its artwork when only the shuffle flag flips, and the now-playing summary is
 * compared field-by-field to avoid waking subscribers for nothing. Two channels
 * let a mode change repaint one line of caption instead of the cover.
 *
 * WHY not read from the player context: the rail is inside Shell, which sits
 * ABOVE PlayerProvider and may never call `usePlayer()` (see the module header).
 */
export interface PlaybackMode {
  repeat: "off" | "one" | "all";
  shuffle: boolean;
}

let mode: PlaybackMode = { repeat: "off", shuffle: false };
const modeListeners = new Set<() => void>();

/** Provider-side publish (called by PlayStateSync inside PlayerProvider). */
export function setPlaybackMode(next: PlaybackMode): void {
  if (next.repeat === mode.repeat && next.shuffle === mode.shuffle) return;
  mode = next;
  for (const l of modeListeners) l();
}

function subscribeMode(listener: () => void): () => void {
  modeListeners.add(listener);
  return () => {
    modeListeners.delete(listener);
  };
}

const getModeSnapshot = () => mode;
/** Referentially stable, so the server snapshot never forces a repair render.
 *  Defined AFTER the mutable `mode` above on purpose: a top-level `const` is
 *  not hoisted, so declaring it above would put it in the temporal dead zone
 *  and throw on the first module evaluation. */
const OFF_MODE: PlaybackMode = { repeat: "off", shuffle: false };
const getModeServerSnapshot = () => OFF_MODE;

/** Shell-side read: the current repeat mode and shuffle flag. */
export function usePlaybackMode(): PlaybackMode {
  return useSyncExternalStore(subscribeMode, getModeSnapshot, getModeServerSnapshot);
}

/* ------------------------------------------------------------------------- *
 * Active playback engine ("youtube-iframe" | "html-audio")                  *
 * ------------------------------------------------------------------------- */

export type ActivePlaybackEngine = "youtube-iframe" | "html-audio";

let activeEngine: ActivePlaybackEngine = "html-audio";
const engineListeners = new Set<() => void>();

export function setActivePlaybackEngine(next: ActivePlaybackEngine): void {
  if (next === activeEngine) return;
  activeEngine = next;
  for (const l of engineListeners) l();
}

export function getActivePlaybackEngine(): ActivePlaybackEngine {
  return activeEngine;
}

function subscribeEngine(listener: () => void): () => void {
  engineListeners.add(listener);
  return () => {
    engineListeners.delete(listener);
  };
}

const getEngineServerSnapshot = (): ActivePlaybackEngine => "html-audio";

export function useActivePlaybackEngine(): ActivePlaybackEngine {
  return useSyncExternalStore(subscribeEngine, getActivePlaybackEngine, getEngineServerSnapshot);
}
