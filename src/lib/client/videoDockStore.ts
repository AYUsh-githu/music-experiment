"use client";

/**
 * External store for YouTube video docking state inside Now Playing.
 *
 * Follows the `playState.ts` pattern (`useSyncExternalStore` + stable server
 * snapshots) so toggling `Video` or registering the artwork slot never forces
 * unrelated `usePlayer()` consumers to re-render.
 */
import { useSyncExternalStore } from "react";

let videoVisible = false;
const visibilityListeners = new Set<() => void>();

function emitVisibility(): void {
  for (const listener of visibilityListeners) listener();
}

export function setVideoVisible(next: boolean): void {
  if (videoVisible === next) return;
  videoVisible = next;
  emitVisibility();
}

export function toggleVideo(): void {
  setVideoVisible(!videoVisible);
}

export function getVideoVisible(): boolean {
  return videoVisible;
}

function subscribeVisibility(listener: () => void): () => void {
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
  };
}

const getVisibilityServerSnapshot = (): boolean => false;

export function useIsVideoVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    getVideoVisible,
    getVisibilityServerSnapshot,
  );
}

/* ------------------------------------------------------------------------- *
 * Dock target DOM element (the expanded Now Playing artwork slot)           *
 * ------------------------------------------------------------------------- */

let slotElement: HTMLElement | null = null;
const slotListeners = new Set<() => void>();

export function registerVideoSlot(el: HTMLElement | null): void {
  if (slotElement === el) return;
  slotElement = el;
  for (const listener of slotListeners) listener();
}

export function getVideoSlotElement(): HTMLElement | null {
  return slotElement;
}

function subscribeSlot(listener: () => void): () => void {
  slotListeners.add(listener);
  return () => {
    slotListeners.delete(listener);
  };
}

const getSlotServerSnapshot = (): HTMLElement | null => null;

export function useVideoSlotElement(): HTMLElement | null {
  return useSyncExternalStore(
    subscribeSlot,
    getVideoSlotElement,
    getSlotServerSnapshot,
  );
}

