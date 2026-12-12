"use client";

import { useSyncExternalStore } from "react";
import type { Track } from "@/lib/types";
import {
  FAVORITES_UPDATED_EVENT,
  getFavoriteIds,
  toggleFavorite,
  type FavoritesUpdatedDetail,
} from "./db";

/**
 * favoritesStore — shared external store for favorite track IDs.
 *
 * WHY outside components: previously each FavoriteButton triggered its own
 * IndexedDB read on mount (N reads per list) and stored private local state,
 * causing the FullPlayer heart, ContextMenu, Library, and TrackRows to fall
 * out of sync. A single `getFavoriteIds()` read populates this Set once and
 * every surface listens via `FAVORITES_UPDATED_EVENT` (+ BroadcastChannel).
 */

let favoriteIds: Set<string> = new Set();
let loadedOnce = false;
let loadPromise: Promise<void> | null = null;
let listenersBound = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function applyDetail(detail: FavoritesUpdatedDetail | undefined): void {
  if (!detail) return;
  if ("cleared" in detail && detail.cleared) {
    if (favoriteIds.size === 0) return;
    favoriteIds = new Set();
    emit();
    return;
  }
  if ("trackId" in detail && typeof detail.trackId === "string") {
    const currentlyHas = favoriteIds.has(detail.trackId);
    if (detail.favorited === currentlyHas) return;
    const next = new Set(favoriteIds);
    if (detail.favorited) {
      next.add(detail.trackId);
    } else {
      next.delete(detail.trackId);
    }
    favoriteIds = next;
    emit();
  }
}

export async function refreshFavorites(): Promise<void> {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const ids = await getFavoriteIds();
      const next = new Set<string>(ids);
      if (!setsEqual(favoriteIds, next)) {
        favoriteIds = next;
        emit();
      }
    } finally {
      loadPromise = null;
    }
  })();
  return loadPromise;
}

function ensureInit(): void {
  if (typeof window === "undefined") return;
  if (!listenersBound) {
    listenersBound = true;
    try {
      window.addEventListener(FAVORITES_UPDATED_EVENT, (ev: Event) => {
        const custom = ev as CustomEvent<FavoritesUpdatedDetail | undefined>;
        if (custom.detail) {
          applyDetail(custom.detail);
        } else {
          void refreshFavorites();
        }
      });
    } catch {
      // CustomEvent listener failed — fall back to direct toggle paths.
    }
    try {
      if (typeof BroadcastChannel !== "undefined") {
        const ch = new BroadcastChannel("sonic:favorites");
        ch.addEventListener("message", (ev: MessageEvent<FavoritesUpdatedDetail>) => {
          applyDetail(ev.data);
        });
      }
    } catch {
      // Cross-tab BroadcastChannel is optional.
    }
  }
  if (!loadedOnce) {
    loadedOnce = true;
    void refreshFavorites();
  }
}

function subscribe(listener: () => void): () => void {
  ensureInit();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getServerSnapshot = () => false;

/** Subscribe to whether `trackId` is currently favorited. SSR snapshot is `false`. */
export function useIsFavorite(trackId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (trackId ? favoriteIds.has(trackId) : false),
    getServerSnapshot,
  );
}

/** Toggle favorite status in IndexedDB; the DB event updates all subscribers. */
export async function toggleFavoriteInStore(track: Track): Promise<boolean> {
  return toggleFavorite(track);
}
