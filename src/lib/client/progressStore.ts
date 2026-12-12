"use client";

import { useSyncExternalStore } from "react";

/**
 * progressStore — external store holding the active track's playback position
 * in seconds.
 *
 * WHY outside React context: <audio> emits `timeupdate` ~4 times per second.
 * Keeping progress in `useSyncExternalStore` ensures only actual time/progress
 * consumers (progress bar, time labels, synced lyrics) re-render per tick while
 * track rows, hearts, queue controls, and layout chrome stay idle.
 */

let currentProgress = 0;
const listeners = new Set<() => void>();

export function setProgress(seconds: number): void {
  const next = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  if (next === currentProgress) return;
  currentProgress = next;
  for (const fn of listeners) fn();
}

export function getProgress(): number {
  return currentProgress;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => currentProgress;
const getServerSnapshot = () => 0;

/** Subscribe to live playback progress in seconds. SSR snapshot is always 0. */
export function usePlayerProgress(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
