"use client";

/**
 * External store for YouTube video docking state across visible slots:
 *   1. Now Playing artwork slot (`FullPlayer.tsx`)
 *   2. Desktop sidebar rail artwork slot (`NowPlayingRail.tsx`)
 *
 * Follows the `playState.ts` pattern (`useSyncExternalStore` + stable server
 * snapshots) so slot registration never forces unrelated `usePlayer()`
 * consumers to re-render.
 */
import { useSyncExternalStore } from "react";

let videoVisible = true;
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

const getVisibilityServerSnapshot = (): boolean => true;

export function useIsVideoVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    getVideoVisible,
    getVisibilityServerSnapshot,
  );
}

/* ------------------------------------------------------------------------- *
 * Dock target DOM element: Now Playing artwork slot                         *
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

/* ------------------------------------------------------------------------- *
 * Dock target DOM element: Desktop sidebar rail artwork slot                *
 * ------------------------------------------------------------------------- */

let railSlotElement: HTMLElement | null = null;
let railSlotObstructed = false;
const railSlotListeners = new Set<() => void>();

function emitRailSlot(): void {
  for (const listener of railSlotListeners) listener();
}

export function registerRailVideoSlot(el: HTMLElement | null): void {
  if (railSlotElement === el) return;
  railSlotElement = el;
  emitRailSlot();
}

export function setRailVideoSlotObstructed(obstructed: boolean): void {
  if (railSlotObstructed === obstructed) return;
  railSlotObstructed = obstructed;
  emitRailSlot();
}

export function getRailVideoSlotElement(): HTMLElement | null {
  return railSlotElement;
}

export function isRailVideoSlotObstructed(): boolean {
  return railSlotObstructed;
}

function subscribeRailSlot(listener: () => void): () => void {
  railSlotListeners.add(listener);
  return () => {
    railSlotListeners.delete(listener);
  };
}

export function useRailVideoSlotElement(): HTMLElement | null {
  return useSyncExternalStore(
    subscribeRailSlot,
    getRailVideoSlotElement,
    getSlotServerSnapshot,
  );
}

const getObstructedServerSnapshot = (): boolean => false;

export function useIsRailVideoSlotObstructed(): boolean {
  return useSyncExternalStore(
    subscribeRailSlot,
    isRailVideoSlotObstructed,
    getObstructedServerSnapshot,
  );
}
