"use client";

/**
 * Library page — Favorites / Playlists / History tabs (Phase 3).
 *
 * User-owned library state is persisted client-side in IndexedDB (the db-core
 * agent's layer); this page is a thin read/write view over it. Data is fetched
 * on mount and re-fetched on tab switch so the visible tab is always fresh
 * (and to honor "fetch on tab switch + on mount"). Each tab shows a light
 * Skeleton while its data is loading and an EmptyState when a tab is empty.
 *
 * Playback is delegated to the playerBridge (requestPlayQueue) so this page
 * stays decoupled from the PlayerProvider, matching the search page. Rows are
 * rendered manually (mirroring TrackRow) wherever an action slot is needed — a
 * heart for favorites, a remove button inside playlists — and TrackRow itself is
 * reused for History, which tags each row with a relative play age (F9 residual).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { SearchResponse, Track } from "@/lib/types";
import { getApiUrl } from "@/lib/api";
import {
  getFavorites,
  getHistoryWithTimestamps,
  getPlaylists,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  addToPlaylist,
  removeFromPlaylist,
} from "@/lib/client/db";
import type { Playlist } from "@/lib/client/db";
import {
  subscribeFavoritesBus,
  toggleFavoriteInStore,
} from "@/lib/client/favoritesStore";
import TrackRow from "@/components/track/TrackRow";
import { ActionRow } from "@/components/library/ActionRow";
import { PlaylistCard } from "@/components/library/PlaylistCard";
import Chip, { ChipRow } from "@/components/ui/Chip";
import LibraryTiles, {
  type LibraryTileScope,
} from "@/components/library/LibraryTiles";
import LibraryShelves from "@/components/library/LibraryShelves";
import LibraryGroups, {
  type LibraryGroup,
} from "@/components/library/LibraryGroups";
import LibrarySongsTable, {
  type LibrarySongRow,
  type LibrarySongSort,
  type LibrarySongView,
} from "@/components/library/LibrarySongsTable";
import { groupByAlbum, groupByArtist } from "@/lib/client/searchGroups";
import { HistoryShelfSkeleton, SkeletonBlock } from "@/components/ui/Skeleton";
import EmptyState, { AlertIcon } from "@/components/ui/EmptyState";
import Artwork from "@/components/track/Artwork";
import { requestPlayQueue } from "@/lib/client/playerBridge";
import { LIBRARY_UPDATED_EVENT } from "@/lib/client/PlayerContext";
import { useDialog } from "@/lib/client/useDialog";
import { toast } from "@/lib/client/toast";
import { useDeferredLoading } from "@/hooks/useDeferredLoading";
import { useCanHover } from "@/hooks/useCanHover";
import { usePageVisible } from "@/hooks/usePageVisible";
import {
  Play,
  Heart,
  Clock,
  Library,
  Search as SearchIcon,
  X as XIcon,
} from "@/components/ui/icons";
import { cn } from "@/components/track/cn";

/**
 * The three IndexedDB collections this page reads. The section selector above
 * them has six values, because the reference splits the same three stores into
 * more views (albums and artists are GROUPED from saved + played tracks, and
 * "All" is the overview) — but a refresh is still keyed on the store, never on
 * the view, so switching views cannot re-read anything unnecessarily.
 */
type Tab = "favorites" | "playlists" | "history";

/** Which section the page shows. "all" is the overview. */
type Scope = "all" | "playlists" | "albums" | "artists" | "liked" | "history";

/** Which store a scope is drawn from, and therefore which read refreshes it. */
const SCOPE_TAB: Record<Scope, Tab | null> = {
  all: null,
  playlists: "playlists",
  albums: null,
  artists: null,
  liked: "favorites",
  history: "history",
};

type LibrarySort = LibrarySongSort;

/**
 * Which tab's data failed to load. IndexedDB reads are non-throwing by contract,
 * but a surprise failure must not blank the whole page — the failing section
 * shows its own retry instead (WS6: "one section failing must not blank the
 * page; surface per-section retry").
 */
type SectionError = Partial<Record<Tab, true>>;

/** One history row plus the play time it was recorded at (F9 residual). */
interface HistoryEntry {
  track: Track;
  /** Epoch ms of the play, or null when the row carried no usable timestamp. */
  at: number | null;
}

/**
 * Collapse duplicate track ids in a history list, keeping the MOST RECENT
 * occurrence (F9) and preserving each kept row's play time so the History tab
 * can label how long ago a track was played (F9 residual).
 *
 * WHY at the consumer and not in db.ts: recordPlay only skips a write when the
 * LAST history row is the same track, so an A → B → A sequence legitimately
 * leaves two rows for A. The timestamp-preserving read returns them newest-first,
 * so the FIRST occurrence of each id is the most recent one — the first pass
 * through the list wins.
 *
 * The result can never exceed the length of the input list, i.e. the existing
 * shelf length, so deduping never grows the list.
 */
function dedupeHistoryWithTimestamps(
  rows: Array<{ track: Track; at: number }>,
): HistoryEntry[] {
  const seen = new Set<string>();
  const out: HistoryEntry[] = [];
  for (const row of rows) {
    if (seen.has(row.track.id)) continue;
    seen.add(row.track.id);
    // A malformed/absent tick degrades to null, which suppresses the label and
    // leaves the row rendering exactly as it did before this upgrade.
    const at =
      typeof row.at === "number" && Number.isFinite(row.at) ? row.at : null;
    out.push({ track: row.track, at });
  }
  return out;
}

/**
 * Short relative label for a play timestamp ("just now", "2 h ago", "3 d ago").
 *
 * WHY Intl.RelativeTimeFormat: it yields correctly localized compact strings
 * without hand-rolled pluralising. Returns null for a missing/invalid timestamp
 * (or an environment without the API), and callers then render the row with no
 * label — an unusable tick can only cost the label, never the row.
 */
function formatRelativeTime(at: number | null): string | null {
  if (at === null || !Number.isFinite(at)) return null;
  const diffMs = Date.now() - at;
  if (!Number.isFinite(diffMs)) return null;
  const seconds = Math.round(diffMs / 1000);
  // Anything under a minute (including small negative clock skew) reads as "now".
  if (seconds < 60) return "just now";
  try {
    const rtf = new Intl.RelativeTimeFormat(undefined, {
      numeric: "auto",
      style: "short",
    });
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return rtf.format(-minutes, "minute");
    const hours = Math.round(minutes / 60);
    if (hours < 24) return rtf.format(-hours, "hour");
    const days = Math.round(hours / 24);
    if (days < 7) return rtf.format(-days, "day");
    const weeks = Math.round(days / 7);
    if (days < 30) return rtf.format(-weeks, "week");
    const months = Math.round(days / 30);
    if (days < 365) return rtf.format(-months, "month");
    return rtf.format(-Math.round(days / 365), "year");
  } catch {
    // No RelativeTimeFormat -> degrade to no label rather than a raw timestamp.
    return null;
  }
}

/** Compact list of real-size skeleton rows shown while IndexedDB answers. */
function ListSkeleton() {
  return <HistoryShelfSkeleton rows={3} />;
}

/**
 * Per-section load failure: the section that failed shows its own message and
 * retry button while the rest of the page stays intact.
 *
 * The retry reports progress through `aria-busy` on the button (there is no
 * per-section skeleton once the section has data), so a slow re-read is not a
 * dead tap.
 */
function SectionErrorState({ onRetry }: { onRetry: () => void }) {
  return (
    <EmptyState
      headingLevel={2}
      icon={<AlertIcon />}
      title="Couldn’t load this section"
      description="Your library data is still safe — this read just failed."
      action={
        <button
          type="button"
          onClick={onRetry}
          className="h-11 rounded-lg bg-accent px-6 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-2 active:scale-[0.98]"
        >
          Try again
        </button>
      }
    />
  );
}

export default function LibraryPage() {
  const [scope, setScope] = useState<Scope>("all");
  const [libraryQuery, setLibraryQuery] = useState("");
  const [librarySort, setLibrarySort] = useState<LibrarySort>("recent");
  // The All Songs block's two layouts. Kept here (not inside the table) so the
  // choice survives switching sections and coming back.
  const [songsView, setSongsView] = useState<LibrarySongView>("list");
  // Capability gate (§4.1 hover primitives): hoisted once here so the playlist
  // grid consumes it without a hook per card.
  const canHover = useCanHover();

  // Accessible Promise-based dialogs replace the native prompt/confirm (defect 8).
  const dialog = useDialog();

  // Each tab's data. `null` = not yet loaded (show skeleton).
  const [favorites, setFavorites] = useState<Track[] | null>(null);
  const [playlists, setPlaylists] = useState<Playlist[] | null>(null);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);

  // Which playlist is expanded to show its tracks + "add song" mini-flow.
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // §3.4 one-shot celebration flag: true for ~400ms after a playlist is
  // created, driving the .sonic-fab-pop keyframe on the "+ New playlist"
  // button. Cleared by a timeout in the create handler; nothing persists.
  const [celebrate, setCelebrate] = useState(false);

  // Per-section failures (WS6). A failed read no longer blanks the page.
  const [errors, setErrors] = useState<SectionError>({});

  // "Add song" mini-flow: inline search + picked results for the expanded playlist.
  const [addQuery, setAddQuery] = useState("");
  const [addStatus, setAddStatus] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const [addResults, setAddResults] = useState<Track[]>([]);
  const [addError, setAddError] = useState("");
  // True once the user has run an add-search. Distinguishes "never searched"
  // (idle, nothing to show) from "searched and found nothing" (show an empty
  // message) — otherwise a zero-result search would render as if untouched.
  const [addTouched, setAddTouched] = useState(false);

  const [favReadGate] = useState(() => {
    let seq = 0;
    return {
      begin: () => ++seq,
      isCurrent: (id: number) => id === seq,
    };
  });
  const loadFavorites = useCallback(async () => {
    const seq = favReadGate.begin();
    try {
      const next = await getFavorites();
      if (!favReadGate.isCurrent(seq)) return;
      setFavorites(next);
      setErrors((e) => ({ ...e, favorites: undefined }));
    } catch {
      if (!favReadGate.isCurrent(seq)) return;
      // A failed read surfaces as a per-section retry, never a blank page.
      setFavorites([]);
      setErrors((e) => ({ ...e, favorites: true }));
    }
  }, [favReadGate]);
  const loadPlaylists = useCallback(async () => {
    try {
      setPlaylists(await getPlaylists());
      setErrors((e) => ({ ...e, playlists: undefined }));
    } catch {
      setPlaylists([]);
      setErrors((e) => ({ ...e, playlists: true }));
    }
  }, []);
  const loadHistory = useCallback(async () => {
    try {
      // Timestamp-preserving read (F9 residual): identical rows to getHistory(),
      // plus the stored play tick the relative label needs.
      setHistory(dedupeHistoryWithTimestamps(await getHistoryWithTimestamps()));
      setErrors((e) => ({ ...e, history: undefined }));
    } catch {
      setHistory([]);
      setErrors((e) => ({ ...e, history: true }));
    }
  }, []);

  // Fetch all three on mount so any tab switch resolves instantly. The reads are
  // independent — each resolves (or fails) on its own, so one failing section
  // never blocks the others. The cancelled flag drops results if the page
  // unmounts mid-read.
  useEffect(() => {
    let cancelled = false;
    getFavorites()
      .then((t) => {
        if (!cancelled) setFavorites(t);
      })
      .catch(() => {
        if (!cancelled) {
          setFavorites([]);
          setErrors((e) => ({ ...e, favorites: true }));
        }
      });
    getPlaylists()
      .then((p) => {
        if (!cancelled) setPlaylists(p);
      })
      .catch(() => {
        if (!cancelled) {
          setPlaylists([]);
          setErrors((e) => ({ ...e, playlists: true }));
        }
      });
    getHistoryWithTimestamps()
      .then((h) => {
        // Dedupe here too (F9): the mount path bypasses loadHistory. The
        // timestamps are kept so the History tab can show a relative age.
        if (!cancelled) setHistory(dedupeHistoryWithTimestamps(h));
      })
      .catch(() => {
        if (!cancelled) {
          setHistory([]);
          setErrors((e) => ({ ...e, history: true }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * History revalidation (F9). The shelf used to go stale: a play recorded on a
   * different route (or in another tab) did not refresh this one. Re-read on
   * (a) the tab becoming visible again, (b) the window regaining focus, and
   * (c) the player's LIBRARY_UPDATED_EVENT (fired right after a play is written
   * to history). Only the History tab's data is refreshed — the other tabs are
   * unaffected by a play.
   *
   * WHY a playing guard: re-reading while the History tab is open but the page
   * is hidden would be wasted work; the visibility signal covers the return.
   */
  const pageVisible = usePageVisible();
  const lastVisibleRef = useRef(pageVisible);
  useEffect(() => {
    const wasVisible = lastVisibleRef.current;
    lastVisibleRef.current = pageVisible;
    // Only revalidate on the hidden → visible transition.
    if (pageVisible && !wasVisible) void loadHistory();
  }, [pageVisible, loadHistory]);

  useEffect(() => {
    // Revalidate EVERY tab's data, not just history. All three stores live in
    // IndexedDB and can be changed from elsewhere: another route (favoriting a
    // row, creating a playlist), another browser tab, or the player writing a
    // play. Refreshing only history left the Favorites and Playlists tabs
    // silently stale until an explicit tab switch.
    const revalidate = () => {
      void loadFavorites();
      void loadPlaylists();
      void loadHistory();
    };
    // `storage` only fires for OTHER tabs (localStorage/IndexedDB-adjacent
    // mutations make it fire without a matching key), so this is the cross-tab
    // signal; `focus`/visibility handle the same-tab return; LIBRARY_UPDATED_EVENT
    // is the in-app publish from the player.
    const onStorage = (e: StorageEvent) => {
      // e.key === null means clear(), which also invalidates our view.
      if (e.key !== null && !e.key.startsWith("sonic.")) return;
      revalidate();
    };
    window.addEventListener("focus", revalidate);
    window.addEventListener(LIBRARY_UPDATED_EVENT, revalidate);
    window.addEventListener("storage", onStorage);
    const unsubFavorites = subscribeFavoritesBus(() => {
      void loadFavorites();
    });
    return () => {
      window.removeEventListener("focus", revalidate);
      window.removeEventListener(LIBRARY_UPDATED_EVENT, revalidate);
      window.removeEventListener("storage", onStorage);
      unsubFavorites();
    };
  }, [loadFavorites, loadPlaylists, loadHistory]);

  // On tab switch, re-fetch that tab's data so it reflects the latest state.
  const handleScopeChange = useCallback(
    (next: Scope) => {
      setScope(next);
      // Artist sorting has no meaning for playlist names; return to the
      // chronological playlist order when switching into that collection.
      if (next === "playlists" && librarySort === "artist")
        setLibrarySort("recent");
      // Refresh only the store the new view reads, exactly as the old tab bar
      // did — an albums/artists/all view is derived and needs no re-read.
      const store = SCOPE_TAB[next];
      if (store === "favorites") void loadFavorites();
      if (store === "playlists") void loadPlaylists();
      if (store === "history") void loadHistory();
    },
    [loadFavorites, loadPlaylists, loadHistory, librarySort],
  );

  /* ----------------------------- Favorites ----------------------------- */

  const handleToggleFavorite = useCallback(async (track: Track) => {
    try {
      // toggleFavoriteInStore triggers FAVORITES_UPDATED_EVENT (+ BroadcastChannel),
      // so subscribeFavoritesBus handles the single loadFavorites() refresh.
      await toggleFavoriteInStore(track);
    } catch (err) {
      // A failed write must say so: otherwise the heart looks like it worked
      // until the very next reload silently brings the track back.
      console.warn("[library] favorite toggle failed:", err);
      toast.error("Couldn't update favorites. Please try again.");
    }
  }, []);

  /* ----------------------------- Playlists ----------------------------- */

  /**
   * Synchronous in-flight latch for every playlist mutation.
   *
   * WHY a ref and not a state flag: `await dialog.prompt(...)` yields between
   * the click and the write, so a fast double-click (or Enter + click) can open
   * TWO dialogs for the same intent, and the second Enter fires the mutation a
   * second time — creating a duplicate playlist or double-deleting. A ref flips
   * synchronously on the first call, so every later call in that window is
   * dropped before it can open anything. The `mutating` state is the visible
   * half (disabled + aria-busy on the controls), updated a render later.
   */
  const mutatingRef = useRef(false);
  const [mutating, setMutating] = useState(false);

  /** Run `work` behind the latch; a call while busy is a no-op. */
  const exclusive = useCallback((work: () => Promise<void>) => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    setMutating(true);
    void (async () => {
      try {
        await work();
      } catch (err) {
        // The db layer is non-throwing by contract, but a surprise failure must
        // surface as a message rather than a silently dead button.
        console.warn("[library] mutation failed:", err);
        toast.error("That didn't work. Please try again.");
      } finally {
        mutatingRef.current = false;
        setMutating(false);
      }
    })();
  }, []);

  const handleCreatePlaylist = useCallback(() => {
    exclusive(async () => {
      const name = await dialog.prompt({
        title: "New playlist",
        label: "Playlist name",
        placeholder: "My playlist",
        confirmLabel: "Create",
      });
      const trimmed = name?.trim();
      if (!trimmed) return;
      await createPlaylist(trimmed);
      await loadPlaylists();
      // One-shot .sonic-fab-pop celebration on the "+ New playlist" button
      // (§3.4, built but never wired until Phase 7's effects pass). Fire-and-
      // forget: the state re-keys the button, the keyframe plays once, and the
      // timeout clears the flag so a SECOND creation can pop again too.
      setCelebrate(true);
      window.setTimeout(() => setCelebrate(false), 400);
      toast.success(`Playlist “${trimmed}” created`);
    });
  }, [exclusive, loadPlaylists, dialog]);

  const handleRenamePlaylist = useCallback(
    (playlist: Playlist) => {
      exclusive(async () => {
        const name = await dialog.prompt({
          title: "Rename playlist",
          label: `Name for “${playlist.name}”`,
          initialValue: playlist.name,
          confirmLabel: "Rename",
        });
        const trimmed = name?.trim();
        // Nothing to do when the dialog was cancelled, the submitted value was
        // blank (the dialog already blocks that), or the name is unchanged.
        if (!trimmed || trimmed === playlist.name) return;
        await renamePlaylist(playlist.id, trimmed);
        await loadPlaylists();
        toast.success("Playlist renamed");
      });
    },
    [exclusive, loadPlaylists, dialog],
  );

  const handleDeletePlaylist = useCallback(
    (playlist: Playlist) => {
      exclusive(async () => {
        const ok = await dialog.confirm({
          title: "Delete playlist",
          message: `Delete “${playlist.name}”? This cannot be undone.`,
          confirmLabel: "Delete",
          danger: true,
        });
        if (!ok) return;
        await deletePlaylist(playlist.id);
        // Collapse the panel the deleted playlist owned, so the page does not
        // keep rendering an expanded shell for an id that no longer exists.
        setExpandedId((prev) => (prev === playlist.id ? null : prev));
        await loadPlaylists();
        // Undo (Phase 8). The ONLY copies of this playlist are an id and its
        // name here plus the tracks array we already held, so a restore is a
        // plain create-then-add — no new storage path, no schema change, no
        // tombstone table to garbage-collect later. Undoing twice is harmless:
        // the second run creates a playlist in a list the user can see and
        // delete again.
        const { name, tracks } = playlist;
        toast.undo(`Playlist “${name}” deleted`, {
          label: "Undo",
          onAction: async () => {
            try {
              const restored = await createPlaylist(name);
              for (const track of tracks) {
                await addToPlaylist(restored.id, track);
              }
              await loadPlaylists();
              toast.success(`Playlist “${name}” restored`);
            } catch (err) {
              console.warn("[library] restore playlist failed:", err);
              // Say so plainly — a silent failure would leave the user believing
              // their playlist is back.
              toast.error("Couldn't restore that playlist.");
            }
          },
        });
      });
    },
    [exclusive, loadPlaylists, dialog],
  );

  const handleRemoveFromPlaylist = useCallback(
    async (playlistId: string, track: Track) => {
      try {
        await removeFromPlaylist(playlistId, track.id);
      } catch (err) {
        // Same reasoning as the favorite toggle: an un-announced failure leaves
        // a row that reappears on the next read.
        console.warn("[library] remove from playlist failed:", err);
        toast.error("Couldn't remove that song. Please try again.");
        return;
      }
      await loadPlaylists();
    },
    [loadPlaylists],
  );

  const handleAddToPlaylist = useCallback(
    async (playlistId: string, track: Track) => {
      try {
        await addToPlaylist(playlistId, track);
      } catch (err) {
        console.warn("[library] add to playlist failed:", err);
        toast.error("Couldn't add that song. Please try again.");
        return;
      }
      toast.success(`Added to playlist`);
      void loadPlaylists();
    },
    [loadPlaylists],
  );

  /* ------------------------- "Add song" search ------------------------- */

  // Abort any in-flight add-song request when we re-enter or change tab so stale
  // results never overwrite fresh ones (same guard as the search page).
  const addAbortRef = useRef<AbortController | null>(null);

  /**
   * Run the add-song search for the current field value. Kept separate from the
   * form handler so the inline Retry button can re-run the SAME query without
   * synthesising a submit event.
   */
  const runAddSearch = useCallback(async () => {
    const q = addQuery.trim();
    if (!q) return;
    addAbortRef.current?.abort();
    const controller = new AbortController();
    addAbortRef.current = controller;
    setAddStatus("loading");
    // Mark that a search was submitted so a zero-result response can render
    // its own "nothing found" empty message (see render below).
    setAddTouched(true);
    try {
      const res = await fetch(
        getApiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=6`),
        {
          signal: controller.signal,
        },
      );
      // A gateway error page has no JSON envelope — survive it like a failure.
      const data = (await res
        .json()
        .catch(() => null)) as SearchResponse | null;
      // A newer search may have superseded us while this one was parsing.
      if (controller.signal.aborted) return;
      if (data && data.ok) {
        setAddResults(data.results);
        setAddStatus("idle");
        setAddError("");
      } else {
        setAddResults([]);
        setAddStatus("error");
        setAddError(
          data && !data.ok
            ? data.message
            : "Couldn't search. Please try again.",
        );
      }
    } catch (err) {
      // Expected when a newer search supersedes us; ignore.
      if (err instanceof DOMException && err.name === "AbortError") return;
      setAddResults([]);
      setAddStatus("error");
      setAddError("Couldn't search. Please try again.");
    }
  }, [addQuery]);

  const handleAddSearch = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      void runAddSearch();
    },
    [runAddSearch],
  );

  const handleExpand = useCallback((id: string) => {
    // Re-expanding an already-open playlist collapses it; opening another resets
    // the mini-flow state so results are never shown against the wrong playlist.
    setExpandedId((prev) => (prev === id ? null : id));
    // Cancel any in-flight add-search too, so its results cannot land against a
    // playlist the user has since collapsed (the guard the search page uses).
    addAbortRef.current?.abort();
    setAddQuery("");
    setAddResults([]);
    setAddStatus("idle");
    setAddError("");
    setAddTouched(false);
  }, []);

  /* ----------------------------- Render ------------------------------- */

  // Deferred gates (WS6): each tab shows its skeleton only once loading clearly
  // outlives a fast/cached read, and holds it for a minimum window when shown.
  const showFavSkeleton = useDeferredLoading(favorites === null, {
    delay: 120,
    minDisplay: 350,
  });
  const showPlaylistSkeleton = useDeferredLoading(playlists === null, {
    delay: 120,
    minDisplay: 350,
  });
  const showHistorySkeleton = useDeferredLoading(history === null, {
    delay: 120,
    minDisplay: 350,
  });

  // History rows for the History tab (F9 residual): cleaned, offset-stable, and
  // carrying BOTH the track list (seeds the play queue) and the per-row relative
  // label. Memoized above the return (hooks cannot run after the early branches
  // below); the empty-array fallback is itself memoized so the two derived memos
  // keep a stable dependency across renders of an as-yet-unloaded tab.
  const noHistory = useMemo<HistoryEntry[]>(() => [], []);
  const historyRows = useMemo(() => history ?? noHistory, [history, noHistory]);
  const historyMetas = useMemo(
    () => historyRows.map((entry) => formatRelativeTime(entry.at)),
    [historyRows],
  );
  const normalizedLibraryQuery = libraryQuery.trim().toLocaleLowerCase();

  /** Does this track match the in-library field? Title, artist or album. */
  const matchesQuery = useCallback(
    (haystacks: string[]) =>
      !normalizedLibraryQuery ||
      haystacks.some((value) =>
        value.toLocaleLowerCase().includes(normalizedLibraryQuery),
      ),
    [normalizedLibraryQuery],
  );

  /** One comparator for every sortable list, so "Duration" cannot be silently
      ignored by whichever list forgot to grow a branch for it. */
  const compareTracks = useCallback(
    (a: Track, b: Track) => {
      switch (librarySort) {
        case "title":
          return a.title.localeCompare(b.title);
        case "artist":
          return a.artist.localeCompare(b.artist);
        case "duration":
          return b.duration - a.duration;
        default:
          return 0; // "recent" keeps the order the store already returns
      }
    },
    [librarySort],
  );

  const visibleFavorites = useMemo(() => {
    const filtered = (favorites ?? []).filter((track) =>
      matchesQuery([track.title, track.artist, track.album ?? ""]),
    );
    return librarySort === "recent"
      ? filtered
      : [...filtered].sort(compareTracks);
  }, [favorites, librarySort, compareTracks, matchesQuery]);
  const visibleHistory = useMemo(() => {
    const filtered = historyRows.filter(({ track }) =>
      matchesQuery([track.title, track.artist, track.album ?? ""]),
    );
    return librarySort === "recent"
      ? filtered
      : [...filtered].sort((a, b) => compareTracks(a.track, b.track));
  }, [historyRows, librarySort, compareTracks, matchesQuery]);
  const visiblePlaylists = useMemo(() => {
    const filtered = (playlists ?? []).filter((playlist) =>
      matchesQuery([playlist.name]),
    );
    if (librarySort === "title")
      return [...filtered].sort((a, b) => a.name.localeCompare(b.name));
    return [...filtered].sort((a, b) => b.createdAt - a.createdAt);
  }, [playlists, librarySort, matchesQuery]);
  const hasLibraryFilter = normalizedLibraryQuery.length > 0;

  /* ---------------- the derived collections the new sections show ----------------
     All four are computed from the three IndexedDB reads the page already
     performs. No request, no new store, no estimate. */

  /**
   * "All Songs": favourites ∪ play history, deduped by track id, each row
   * carrying the two columns the track itself cannot always supply.
   *
   * Favourites are listed first because `getFavorites` returns them
   * newest-inserted-first and a deliberate save is a stronger claim on the top
   * of the list than a play. "Added" comes from the play tick, which only the
   * history store records — a favourited track that was never played has no
   * recorded date, so its row says "—" rather than inventing one.
   */
  const songRows = useMemo<LibrarySongRow[]>(() => {
    const tickById = new Map<string, number | null>();
    for (const entry of historyRows) {
      if (!tickById.has(entry.track.id)) tickById.set(entry.track.id, entry.at);
    }
    const seen = new Set<string>();
    const rows: LibrarySongRow[] = [];
    for (const track of favorites ?? []) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      const favAt =
        "favoritedAt" in track && typeof track.favoritedAt === "number"
          ? track.favoritedAt
          : null;
      rows.push({
        track,
        album: track.album ?? null,
        added: formatRelativeTime(favAt ?? tickById.get(track.id) ?? null),
      });
    }
    for (const entry of historyRows) {
      if (seen.has(entry.track.id)) continue;
      seen.add(entry.track.id);
      rows.push({
        track: entry.track,
        album: entry.track.album ?? null,
        added: formatRelativeTime(entry.at),
      });
    }
    return rows;
  }, [favorites, historyRows]);

  const visibleSongRows = useMemo(() => {
    const filtered = songRows.filter(({ track, album }) =>
      matchesQuery([track.title, track.artist, album ?? ""]),
    );
    return librarySort === "recent"
      ? filtered
      : [...filtered].sort((a, b) => compareTracks(a.track, b.track));
  }, [songRows, matchesQuery, librarySort, compareTracks]);

  /** Albums and artists GROUPED out of that same pool (`Track.album` is
   *  optional, so an album only exists here when a saved or played track names
   *  it — which is why the section can legitimately be empty). */
  const albums = useMemo(
    () => groupByAlbum(songRows.map((row) => row.track)),
    [songRows],
  );
  const artists = useMemo(
    () => groupByArtist(songRows.map((row) => row.track)),
    [songRows],
  );

  const visibleAlbums = useMemo(
    () => albums.filter((album) => matchesQuery([album.name, album.artist])),
    [albums, matchesQuery],
  );
  const visibleArtists = useMemo(
    () => artists.filter((artist) => matchesQuery([artist.name])),
    [artists, matchesQuery],
  );

  /** One real cover per tile, taken from the collection the tile counts. */
  const tileStats = useMemo(
    () => ({
      liked: favorites?.length ?? 0,
      playlists: playlists?.length ?? 0,
      history: historyRows.length,
      albums: albums.length,
      art: {
        liked: favorites?.[0]?.artwork,
        playlists: playlists?.[0]?.tracks[0]?.artwork,
        history: historyRows[0]?.track.artwork,
        albums: albums[0]?.sample.artwork,
      },
    }),
    [albums, favorites, historyRows, playlists],
  );

  /** Play a grouped collection: an album's or an artist's own saved tracks. */
  const playGroup = useCallback((group: LibraryGroup) => {
    if (group.tracks.length === 0) return;
    requestPlayQueue(group.tracks, 0);
  }, []);

  /**
   * Tapping a playlist card in the overview opens it where its rows are actually
   * rendered — the Playlists section. Without this the card would flip to
   * `aria-expanded="true"` in a view that has no panel to show, which is a
   * control that lies about what happened.
   */
  const openPlaylist = useCallback(
    (id: string) => {
      if (expandedId !== id) handleExpand(id);
      handleScopeChange("playlists");
    },
    [expandedId, handleExpand, handleScopeChange],
  );

  /** The tiles are a subset of the chips, so one handler serves both. */
  const handleScopeFromTile = useCallback(
    (key: LibraryTileScope) => {
      handleScopeChange(key);
    },
    [handleScopeChange],
  );

  /**
   * "+ New playlist", hoisted because the overview's playlist shelf and the
   * Playlists section both show it. Same button, same mutation latch, same
   * one-shot `.sonic-fab-pop` celebration — not two copies that could diverge.
   */
  const createPlaylistButton = (
    <button
      type="button"
      onClick={handleCreatePlaylist}
      disabled={mutating}
      aria-busy={mutating}
      key={celebrate ? "pop" : "still"}
      className={cn(
        "h-11 shrink-0 rounded-lg bg-accent px-4 text-xs font-semibold text-on-accent transition-colors",
        "hover:bg-accent-2 active:scale-[0.98] disabled:opacity-40 disabled:hover:bg-accent",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
        celebrate && "sonic-fab-pop",
      )}
    >
      + New playlist
    </button>
  );

  /**
   * A failed read inside the overview. Each store keeps its own message and its
   * own retry (WS6: one section failing must not blank the page), and the rest
   * of the band still renders from whatever did load.
   */
  const sectionNotices = (
    [
      ["favorites", errors.favorites, loadFavorites, "saved songs"],
      ["playlists", errors.playlists, loadPlaylists, "playlists"],
      ["history", errors.history, loadHistory, "play history"],
    ] as const
  )
    .filter(([, failed]) => failed)
    .map(([store, , reload, label]) => (
      <div
        key={store}
        className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2"
      >
        <AlertIcon />
        <p className="min-w-0 flex-1 text-xs text-muted">
          Couldn’t load your {label}. Everything else on this page is still
          yours.
        </p>
        <button
          type="button"
          onClick={() => void reload()}
          className="h-11 shrink-0 rounded-lg border border-border px-3 text-xs font-semibold text-text transition-colors hover:bg-surface-2 active:scale-[0.97]"
        >
          Try again
        </button>
      </div>
    ));

  return (
    <section className="mx-auto max-w-5xl">
      {/* ---------- header: identity, promise, and the field that filters this page ----------
          The reference puts the in-library search in the headline row rather than
          in a bar above each list, so one field serves every section — and it is
          the same `libraryQuery` the lists already filter on, not a second one. */}
      <header className="z-in flex flex-wrap items-start gap-x-6 gap-y-4">
        <div className="flex min-w-0 flex-1 items-center gap-4">
          {/* Brand tile. Decorative: the h1 names the page, so the mark carries
              no label and no role. */}
          <span
            aria-hidden
            className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl border border-accent/35 bg-surface/80"
          >
            <svg
              viewBox="0 0 24 24"
              className="h-7 w-7 text-accent"
              fill="currentColor"
              aria-hidden
            >
              <path d="M3 10.5h2.2v3H3zM7 7.5h2.2v9H7zM11 4.5h2.2v15H11zM15 8h2.2v8H15zM19 11h2v2h-2z" />
            </svg>
          </span>
          <div className="min-w-0">
            <h1 className="sonic-type-display sonic-hero-title font-bold tracking-tight text-text">
              My Library
            </h1>
            <p className="sonic-type-lead mt-1 text-muted">
              Your personal music collection, all in one place.
            </p>
          </div>
        </div>

        <form
          role="search"
          aria-label="Search your library"
          onSubmit={(e) => e.preventDefault()}
          className="relative flex h-12 w-full max-w-md shrink-0 items-center rounded-full border border-border bg-surface/90 pl-4 pr-2 transition-colors duration-[var(--dur-standard)] focus-within:border-accent sm:w-72"
        >
          <SearchIcon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <input
            type="search"
            value={libraryQuery}
            onChange={(event) => setLibraryQuery(event.target.value)}
            placeholder="Search in your library…"
            aria-label="Search your library"
            className={cn(
              "h-full min-w-0 flex-1 bg-transparent px-2.5 text-sm text-text placeholder:text-muted",
              "focus:outline-none [&::-webkit-search-cancel-button]:hidden",
            )}
          />
          {hasLibraryFilter && (
            <button
              type="button"
              onClick={() => setLibraryQuery("")}
              aria-label="Clear library search"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-text active:scale-[0.97]"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </form>
      </header>

      {/* ---------- section chips ----------
          Six views over the THREE stores this page reads. Albums and artists are
          grouped from saved + played tracks, so when nothing carries an album
          string the chip is genuinely disabled with that reason rather than a
          button that opens a blank panel. */}
      <ChipRow group="library-scope">
        <div
          className="z-in sonic-edge-fade mt-5 flex items-center gap-2 snap-x snap-proximity overflow-x-auto pb-1"
          role="group"
          aria-label="Library sections"
        >
          <Chip
            label="All"
            active={scope === "all"}
            onClick={() => handleScopeChange("all")}
          />
          <Chip
            label="Playlists"
            active={scope === "playlists"}
            onClick={() => handleScopeChange("playlists")}
            unavailable={
              (playlists?.length ?? 0) > 0 || playlists === null
                ? undefined
                : "No playlists yet — create one below"
            }
          />
          <Chip
            label="Albums"
            active={scope === "albums"}
            onClick={() => handleScopeChange("albums")}
            unavailable={
              albums.length > 0 || favorites === null || history === null
                ? undefined
                : "No saved or played track carries an album yet"
            }
          />
          <Chip
            label="Artists"
            active={scope === "artists"}
            onClick={() => handleScopeChange("artists")}
            unavailable={
              artists.length > 0 || favorites === null || history === null
                ? undefined
                : "Nothing to group into artists yet"
            }
          />
          <Chip
            label="Liked Songs"
            active={scope === "liked"}
            onClick={() => handleScopeChange("liked")}
            unavailable={
              (favorites?.length ?? 0) > 0 || favorites === null
                ? undefined
                : "Nothing favorited yet — heart a song in search"
            }
          />
          <Chip
            label="History"
            active={scope === "history"}
            onClick={() => handleScopeChange("history")}
            unavailable={
              historyRows.length > 0 || history === null
                ? undefined
                : "Nothing played yet"
            }
          />
        </div>
      </ChipRow>

      <div className="z-in mt-6">
        {/* ---------- All: the tile band, the two shelves, and every song ---------- */}
        {scope === "all" && (
          <div className="flex flex-col gap-6">
            {sectionNotices}
            {showFavSkeleton || showPlaylistSkeleton || showHistorySkeleton ? (
              <div
                className="flex flex-col gap-4"
                aria-busy="true"
                aria-label="Loading your library"
              >
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  {Array.from({ length: 4 }, (_, i) => (
                    <SkeletonBlock key={i} className="h-28 rounded-2xl" />
                  ))}
                </div>
                <ListSkeleton />
              </div>
            ) : (
              <>
                <LibraryTiles
                  stats={tileStats}
                  canHover={canHover}
                  onPick={handleScopeFromTile}
                />
                <LibraryShelves
                  playlists={visiblePlaylists}
                  historyTracks={visibleHistory.map((entry) => entry.track)}
                  canHover={canHover}
                  expandedId={expandedId}
                  onTogglePlaylist={openPlaylist}
                  onPlayHistory={(index) =>
                    requestPlayQueue(
                      visibleHistory.map((entry) => entry.track),
                      index,
                    )
                  }
                  onSeeAll={handleScopeChange}
                  createSlot={createPlaylistButton}
                />
                {songRows.length > 0 ? (
                  <LibrarySongsTable
                    rows={visibleSongRows}
                    totalCount={songRows.length}
                    query={libraryQuery}
                    sort={librarySort}
                    onSort={setLibrarySort}
                    view={songsView}
                    onView={setSongsView}
                    canHover={canHover}
                    onPlay={(track, index) =>
                      requestPlayQueue(
                        visibleSongRows.map((row) => row.track),
                        index,
                      )
                    }
                  />
                ) : (
                  <EmptyState
                    headingLevel={2}
                    icon={<Heart />}
                    title="Your library is empty"
                    description="Search for a song, then heart it or play it — either one lands here."
                    action={
                      <Link
                        href="/search"
                        className="inline-flex h-11 items-center rounded-lg bg-accent px-6 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-2"
                      >
                        Find songs
                      </Link>
                    }
                  />
                )}
              </>
            )}
          </div>
        )}

        {/* Sort, but only for the sections whose rows it actually reorders. The
            overview carries its own sort inside the All Songs toolbar, so the
            control appears exactly once. Albums and artists are GROUPED, and
            their order is "most of your songs first" — a sort select there would
            be a control that changes nothing, so those two views state their
            real order in words instead. */}
        {scope !== "all" && scope !== "playlists" && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            {scope === "liked" || scope === "history" ? (
              <label className="flex shrink-0 items-center gap-2 text-xs font-medium text-muted">
                <span>Sort</span>
                <select
                  value={librarySort}
                  onChange={(event) =>
                    setLibrarySort(event.target.value as LibrarySort)
                  }
                  aria-label="Sort library items"
                  className="h-11 rounded-xl border border-border bg-surface px-3 text-sm text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2"
                >
                  <option value="recent">Recently added</option>
                  <option value="title">Title A–Z</option>
                  <option value="artist">Artist A–Z</option>
                  <option value="duration">Duration</option>
                </select>
              </label>
            ) : (
              <p className="text-xs text-muted">
                Ordered by how many of your songs each one has.
              </p>
            )}
            {hasLibraryFilter && (
              <span className="text-xs text-muted">
                Matching “{libraryQuery.trim()}”
              </span>
            )}
          </div>
        )}

        {/* ---------- Favorites ---------- */}
        {scope === "liked" &&
          (errors.favorites ? (
            <SectionErrorState onRetry={() => void loadFavorites()} />
          ) : showFavSkeleton ? (
            <ListSkeleton />
          ) : favorites !== null && favorites.length === 0 ? (
            <EmptyState
              headingLevel={2}
              icon={<Heart />}
              title="Nothing favorited yet"
              description="Heart a song from search to keep it here."
              action={
                <Link
                  href="/search"
                  className="inline-flex h-11 items-center rounded-lg bg-accent px-6 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-2"
                >
                  Find songs
                </Link>
              }
            />
          ) : visibleFavorites.length === 0 && hasLibraryFilter ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
              No saved tracks match “{libraryQuery.trim()}”.
            </p>
          ) : (
            <ul className="flex flex-col gap-1" aria-label="Favorite tracks">
              {visibleFavorites.map((track, index) => (
                <li key={track.id}>
                  <ActionRow
                    track={track}
                    index={index}
                    onPlay={(t, i) => requestPlayQueue(visibleFavorites, i)}
                    actionLabel={`Remove ${track.title} from favorites`}
                    icon="heart"
                    onAction={handleToggleFavorite}
                  />
                </li>
              ))}
            </ul>
          ))}

        {/* ---------- Playlists ---------- */}
        {scope === "playlists" &&
          (errors.playlists ? (
            <SectionErrorState onRetry={() => void loadPlaylists()} />
          ) : showPlaylistSkeleton ? (
            <ListSkeleton />
          ) : playlists !== null ? (
            <div className="space-y-3">
              {/* The overview's shelf shows the SAME element (hoisted above), so
                  the create action, its latch and its celebration live once. */}
              {createPlaylistButton}

              {playlists.length === 0 ? (
                <EmptyState
                  headingLevel={2}
                  icon={<Library />}
                  title="No playlists yet"
                  description="Create one to organize your songs."
                  action={
                    <button
                      type="button"
                      onClick={handleCreatePlaylist}
                      className="h-11 rounded-lg border border-border px-6 text-sm font-semibold text-text transition-colors hover:bg-surface-2"
                    >
                      New playlist
                    </button>
                  }
                />
              ) : (
                /* §4.1: responsive auto-fill card grid for the COLLAPSED
                   playlists; the expanded playlist's panel renders full-width
                   beneath the grid so long track lists keep the rows' width. */
                <>
                  {visiblePlaylists.length === 0 && hasLibraryFilter ? (
                    <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
                      No playlists match “{libraryQuery.trim()}”.
                    </p>
                  ) : (
                    visiblePlaylists.some((p) => p.id !== expandedId) && (
                      <div
                        className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-3"
                        // A grid of cards is a list: role="list" makes the
                        // accessible name meaningful and gives the items a grouping
                        // (a plain <div> with aria-label exposes neither).
                        role="list"
                        aria-label="Playlists"
                      >
                        {visiblePlaylists.map((playlist, index) => {
                          if (playlist.id === expandedId) return null;
                          return (
                            <PlaylistCard
                              key={playlist.id}
                              playlist={playlist}
                              open={false}
                              index={index}
                              onToggle={() => handleExpand(playlist.id)}
                              canHover={canHover}
                            />
                          );
                        })}
                      </div>
                    )
                  )}
                </>
              )}

              {/* Expanded playlist panel (unchanged behavior/styling aside from
                  the header row it replaces) — rendered outside the grid. */}
              {visiblePlaylists.map((playlist) => {
                if (playlist.id !== expandedId) return null;
                const open = true;
                return (
                  <div
                    key={playlist.id}
                    className="overflow-hidden rounded-xl border border-border bg-surface"
                  >
                    {/* Expanded header: name + collapse affordance. The old ▸
                          glyph rotated on open, which is lost here in favor of a
                          labeled "Collapse" button (clearer for a11y; rotation
                          was decorative only). Buttons stop propagation. */}
                    <div className="flex w-full items-center gap-3 px-4 py-3">
                      <span className="min-w-0 flex-1">
                        <span
                          className="block truncate text-sm font-semibold text-text"
                          title={playlist.name}
                        >
                          {playlist.name}
                        </span>
                        <span className="block text-xs text-muted">
                          {playlist.tracks.length} track
                          {playlist.tracks.length === 1 ? "" : "s"}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleExpand(playlist.id)}
                        aria-expanded="true"
                        aria-label={`Collapse playlist ${playlist.name}`}
                        className="h-11 shrink-0 rounded-lg border border-border px-3 text-xs font-semibold text-muted transition-colors hover:text-text active:scale-[0.97]"
                      >
                        Collapse
                      </button>
                    </div>

                    {open && (
                      <div className="border-t border-border px-4 py-3">
                        {/* Per-playlist actions — separate buttons so they don't toggle expansion.
                              Rename/Delete share the page's mutation latch, so a double-click can
                              never open two dialogs (and therefore never double-write). */}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => requestPlayQueue(playlist.tracks, 0)}
                            disabled={playlist.tracks.length === 0}
                            aria-label={`Play ${playlist.name}`}
                            className="inline-flex h-11 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-2 active:scale-[0.98] disabled:opacity-40 disabled:hover:bg-accent"
                          >
                            <Play className="h-3.5 w-3.5" aria-hidden />
                            Play
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRenamePlaylist(playlist)}
                            disabled={mutating}
                            className="h-11 rounded-lg border border-border px-3 text-xs font-semibold text-text transition-colors hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent"
                          >
                            Rename
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeletePlaylist(playlist)}
                            disabled={mutating}
                            className="h-11 rounded-lg border border-border px-3 text-xs font-semibold text-danger transition-colors hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent"
                          >
                            Delete
                          </button>
                        </div>

                        {/* "Add song" mini-flow */}
                        <form onSubmit={handleAddSearch} className="mt-4">
                          <label
                            htmlFor={`add-${playlist.id}`}
                            className="text-xs font-medium text-muted"
                          >
                            Add a song from search
                          </label>
                          <div className="mt-1 flex gap-2">
                            <input
                              id={`add-${playlist.id}`}
                              type="search"
                              autoComplete="off"
                              placeholder="Search a song…"
                              value={addQuery}
                              onChange={(e) => setAddQuery(e.target.value)}
                              className="h-11 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 text-sm text-text placeholder:text-muted focus:border-accent focus:outline-none"
                            />
                            <button
                              type="submit"
                              disabled={
                                !addQuery.trim() || addStatus === "loading"
                              }
                              aria-label="Search songs to add"
                              className="h-11 w-11 shrink-0 rounded-lg border border-border text-sm font-semibold text-text transition-colors hover:bg-surface-2 disabled:opacity-40 sm:w-auto sm:px-4"
                            >
                              {/* Narrow screens keep the 44px square and show the
                                    in-flight/undo state as a glyph; wide screens carry
                                    the word. Never a spinner-only dead end. */}
                              <span className="sm:hidden" aria-hidden>
                                {addStatus === "loading" ? "…" : "⌕"}
                              </span>
                              <span className="hidden sm:inline">
                                {addStatus === "loading"
                                  ? "Searching…"
                                  : "Search"}
                              </span>
                            </button>
                          </div>
                        </form>

                        {/* Add-search failure: an error is a distinct, actionable
                              state, so it gets a real retry path — the failed query
                              stays in the field, so one tap retries exactly it. */}
                        {addStatus === "error" && (
                          <div className="mt-2 flex items-center gap-2">
                            <p className="min-w-0 flex-1 text-xs text-danger">
                              {addError}
                            </p>
                            <button
                              type="button"
                              onClick={() => void runAddSearch()}
                              disabled={!addQuery.trim()}
                              className="h-11 shrink-0 rounded-lg border border-border px-3 text-xs font-semibold text-text transition-colors hover:bg-surface-2 disabled:opacity-40"
                            >
                              Retry
                            </button>
                          </div>
                        )}

                        {/* Zero-result add-search: without this, a search that
                              finds nothing would render as an untouched form (no
                              loading/error/results), leaving the user guessing. */}
                        {addTouched &&
                          addStatus === "idle" &&
                          addResults.length === 0 &&
                          addQuery.trim() !== "" && (
                            <p className="mt-2 text-xs text-muted">
                              No songs found for that search.
                            </p>
                          )}

                        {addStatus !== "loading" && addResults.length > 0 && (
                          <ul
                            className="mt-3 flex flex-col gap-1"
                            aria-label="Search results to add"
                          >
                            {addResults.map((track) => (
                              <li key={track.id}>
                                <div className="group flex min-h-12 items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-2">
                                  <Artwork track={track} size="w-10 h-10" />
                                  <div className="min-w-0 flex-1">
                                    <p
                                      className="truncate text-sm font-medium text-text"
                                      title={track.title}
                                    >
                                      {track.title}
                                    </p>
                                    <p
                                      className="truncate text-xs text-muted"
                                      title={track.artist}
                                    >
                                      {track.artist}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleAddToPlaylist(playlist.id, track)
                                    }
                                    className="h-11 shrink-0 rounded-lg bg-accent px-4 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-2"
                                  >
                                    Add
                                  </button>
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}

                        {/* Playlist's tracks (empty vs populated) */}
                        {playlist.tracks.length === 0 ? (
                          <p className="mt-3 rounded-lg border border-dashed border-border px-3 py-6 text-center text-sm text-muted">
                            This playlist is empty. Add a song above.
                          </p>
                        ) : (
                          <ul
                            className="mt-3 flex flex-col gap-1"
                            aria-label={`Tracks in ${playlist.name}`}
                          >
                            {playlist.tracks.map((track, index) => (
                              <li key={track.id}>
                                <ActionRow
                                  track={track}
                                  index={index}
                                  onPlay={(t, i) =>
                                    requestPlayQueue(playlist.tracks, i)
                                  }
                                  actionLabel={`Remove ${track.title} from playlist`}
                                  icon="remove"
                                  onAction={() =>
                                    handleRemoveFromPlaylist(playlist.id, track)
                                  }
                                />
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : null)}

        {/* ---------- History ---------- */}
        {scope === "history" &&
          (errors.history ? (
            <SectionErrorState onRetry={() => void loadHistory()} />
          ) : showHistorySkeleton ? (
            <ListSkeleton />
          ) : history !== null && history.length === 0 ? (
            <EmptyState
              headingLevel={2}
              icon={<Clock />}
              title="No play history"
              description="Songs you play will show up here."
              action={
                <Link
                  href="/search"
                  className="inline-flex h-11 items-center rounded-lg bg-accent px-6 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-2"
                >
                  Find songs
                </Link>
              }
            />
          ) : // Rows are rendered locally from the memoized track list + label
          // memo (F9 residual) instead of through TrackList's plain
          // onPlay(track, index) contract, which has no slot for a per-row
          // caption. The markup mirrors TrackList/TrackRow so the History tab
          // stays visually identical to Search.
          visibleHistory.length === 0 && hasLibraryFilter ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
              No listening history matches “{libraryQuery.trim()}”.
            </p>
          ) : (
            <ul className="flex flex-col gap-1" aria-label="Play history">
              {visibleHistory.map(({ track, at }, index) => {
                const originalIndex = historyRows.findIndex(
                  (entry) => entry.track.id === track.id,
                );
                const meta = formatRelativeTime(at);
                return (
                  <li key={`${track.id}-${index}`}>
                    <TrackRow
                      track={track}
                      index={index}
                      meta={meta ?? historyMetas[originalIndex] ?? null}
                      // Keep shared-element continuity only when the shelf and
                      // full list retain their natural recent-first ordering.
                      layoutId={
                        index === 0 &&
                        librarySort === "recent" &&
                        !hasLibraryFilter
                          ? `shelf-history-${track.id}`
                          : undefined
                      }
                      onPlay={(t, i) =>
                        requestPlayQueue(
                          visibleHistory.map((entry) => entry.track),
                          i,
                        )
                      }
                    />
                  </li>
                );
              })}
            </ul>
          ))}
        {/* ---------- Albums / Artists: grouped, not stored ---------- */}
        {(scope === "albums" || scope === "artists") &&
          (favorites === null || history === null || playlists === null ? (
            <ListSkeleton />
          ) : (
            <LibraryGroups
              title={
                scope === "albums"
                  ? "Albums in your library"
                  : "Artists in your library"
              }
              canHover={canHover}
              groups={
                (scope === "albums"
                  ? visibleAlbums.map((album): LibraryGroup => ({
                      key: `${album.artist}::${album.name}`,
                      name: album.name,
                      subtitle: album.artist,
                      meta: `${album.tracks.length} song${album.tracks.length === 1 ? "" : "s"}`,
                      art: album.sample,
                      tracks: album.tracks,
                    }))
                  : visibleArtists.map((artist): LibraryGroup => ({
                      key: artist.name,
                      name: artist.name,
                      subtitle: "In your library",
                      meta: `${artist.tracks.length} song${artist.tracks.length === 1 ? "" : "s"}`,
                      art: artist.sample,
                      tracks: artist.tracks,
                    }))) as LibraryGroup[]
              }
              onPlay={playGroup}
              emptyNote={
                scope === "albums"
                  ? hasLibraryFilter
                    ? `No album in your library matches “${libraryQuery.trim()}”.`
                    : "No saved or played track carries an album string, so there are no albums to group yet."
                  : hasLibraryFilter
                    ? `No artist in your library matches “${libraryQuery.trim()}”.`
                    : "Nothing to group into artists yet — save or play a song first."
              }
            />
          ))}
      </div>

      {/* Promise-based dialogs (new playlist / rename / delete) render here so
          they stay within the page but portaled to the top layer by Modal. */}
      {dialog.host}
    </section>
  );
}
