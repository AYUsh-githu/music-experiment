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

const EMPTY_SET: ReadonlySet<string> = new Set();

export interface FavoritesStoreDeps {
  load: () => Promise<readonly string[]>;
  subscribeBus?: (
    onEvent: (detail?: FavoritesUpdatedDetail) => void
  ) => () => void;
}

export interface FavoritesStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: (trackId: string) => boolean;
  getIdsSnapshot: () => ReadonlySet<string>;
  getServerSnapshot: () => boolean;
  refresh: () => Promise<void>;
  destroy: () => void;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function applyPatchToSet(
  target: Set<string>,
  detail: FavoritesUpdatedDetail
): Set<string> {
  if ("cleared" in detail && detail.cleared) {
    return new Set();
  }
  if ("trackId" in detail && typeof detail.trackId === "string") {
    if (detail.favorited) {
      target.add(detail.trackId);
    } else {
      target.delete(detail.trackId);
    }
  }
  return target;
}

export function createFavoritesStore(deps: FavoritesStoreDeps): FavoritesStore {
  let favoriteIds: ReadonlySet<string> = EMPTY_SET;
  let loadedOnce = false;
  let loadPromise: Promise<void> | null = null;
  let busUnsub: (() => void) | null = null;
  let inFlightLoad = false;
  let pendingPatches: (FavoritesUpdatedDetail | undefined)[] = [];
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const fn of [...listeners]) fn();
  };

  const applyDetail = (detail: FavoritesUpdatedDetail | undefined) => {
    if (!detail || ("reloaded" in detail && detail.reloaded)) {
      if (inFlightLoad) pendingPatches.push(undefined);
      void refresh();
      return;
    }
    if (inFlightLoad) {
      pendingPatches.push(detail);
    }
    if ("cleared" in detail && detail.cleared) {
      if (favoriteIds.size === 0) return;
      favoriteIds = EMPTY_SET;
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
  };

  const onBusEvent = (detail?: FavoritesUpdatedDetail) => {
    if (!detail) {
      if (inFlightLoad) pendingPatches.push(undefined);
      void refresh();
      return;
    }
    applyDetail(detail);
  };

  const ensureBus = () => {
    if (busUnsub || !deps.subscribeBus) return;
    busUnsub = deps.subscribeBus(onBusEvent);
  };

  const refresh = async (): Promise<void> => {
    if (loadPromise) return loadPromise;
    inFlightLoad = true;
    pendingPatches = [];
    loadPromise = (async () => {
      try {
        const ids = await deps.load();
        let merged = new Set<string>(ids);
        let sawGenericEvent = false;
        for (const patch of pendingPatches) {
          if (!patch) {
            sawGenericEvent = true;
            continue;
          }
          merged = applyPatchToSet(merged, patch);
        }
        if (!setsEqual(favoriteIds, merged)) {
          favoriteIds = merged.size === 0 ? EMPTY_SET : merged;
          emit();
        }
        if (sawGenericEvent) {
          // A detail-less invalidation arrived while the read was in flight;
          // run one follow-up read after settling so nothing is missed.
          loadPromise = null;
          inFlightLoad = false;
          await refresh();
        }
      } finally {
        inFlightLoad = false;
        pendingPatches = [];
        loadPromise = null;
      }
    })();
    return loadPromise;
  };

  const ensureInit = () => {
    ensureBus();
    if (!loadedOnce) {
      loadedOnce = true;
      void refresh();
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    ensureInit();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && busUnsub) {
        busUnsub();
        busUnsub = null;
        loadedOnce = false;
      }
    };
  };

  const getSnapshot = (trackId: string): boolean =>
    trackId ? favoriteIds.has(trackId) : false;

  const getIdsSnapshot = (): ReadonlySet<string> => favoriteIds;

  const getServerSnapshot = (): boolean => false;

  const destroy = (): void => {
    listeners.clear();
    if (busUnsub) {
      busUnsub();
      busUnsub = null;
    }
    loadedOnce = false;
    inFlightLoad = false;
    pendingPatches = [];
  };

  return {
    subscribe,
    getSnapshot,
    getIdsSnapshot,
    getServerSnapshot,
    refresh,
    destroy,
  };
}

/**
 * Subscribe to both same-tab (`FAVORITES_UPDATED_EVENT`) and cross-tab
 * (`BroadcastChannel("sonic:favorites")`) favorite mutation events.
 */
export function subscribeFavoritesBus(
  onEvent: (detail?: FavoritesUpdatedDetail) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const cleanups: (() => void)[] = [];
  try {
    const onWindowEvent = (ev: Event) => {
      const custom = ev as CustomEvent<FavoritesUpdatedDetail | undefined>;
      onEvent(custom.detail);
    };
    window.addEventListener(FAVORITES_UPDATED_EVENT, onWindowEvent);
    cleanups.push(() =>
      window.removeEventListener(FAVORITES_UPDATED_EVENT, onWindowEvent)
    );
  } catch {
    // CustomEvent listener failed — fall back cleanly.
  }
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel("sonic:favorites");
      const onMessage = (ev: MessageEvent<FavoritesUpdatedDetail>) => {
        onEvent(ev.data);
      };
      ch.addEventListener("message", onMessage);
      cleanups.push(() => {
        ch.removeEventListener("message", onMessage);
        ch.close();
      });
    }
  } catch {
    // Cross-tab BroadcastChannel is optional.
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

const defaultStore = createFavoritesStore({
  load: getFavoriteIds,
  subscribeBus: subscribeFavoritesBus,
});

export async function refreshFavorites(): Promise<void> {
  return defaultStore.refresh();
}

/** Subscribe to whether `trackId` is currently favorited. SSR snapshot is `false`. */
export function useIsFavorite(trackId: string): boolean {
  return useSyncExternalStore(
    defaultStore.subscribe,
    () => defaultStore.getSnapshot(trackId),
    defaultStore.getServerSnapshot
  );
}

/** Toggle favorite status in IndexedDB; the DB event updates all subscribers. */
export async function toggleFavoriteInStore(track: Track): Promise<boolean> {
  return toggleFavorite(track);
}
