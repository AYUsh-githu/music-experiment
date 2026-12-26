"use client";

/**
 * Search page — browse + results (reference layout; request pipeline unchanged).
 *
 * Structure, top to bottom: route title and one-line promise; the field (with
 * its ⌘K hint and an inline "searching" cue); the category chips; before you
 * search, three discovery panels (Suggested / Recently Searched / Popular) over
 * the result sections fed by /api/trending; then the sections themselves — a tab
 * row over Songs / Artists / Albums / Playlists cards, each expanding to a full
 * list. The backend answers with a flat `Track[]`, so the extra sections are
 * DERIVED from those same rows (`searchGroups`) and from the user's own
 * IndexedDB playlists — never invented. The tab caption always names which
 * dataset is on screen, so trending rows can never read as search results.
 *
 * Debounces the query (350ms, plan §5.2), aborts any in-flight request when a
 * newer query or an empty query arrives (so stale results can never overwrite
 * fresh ones), and renders the right state for every async phase:
 *   idle (prompt) -> loading (skeleton rows) -> error (friendly + retry)
 *                                             -> results (TrackList)
 *
 * WS6 polish (kept):
 *  - The deferred-loading gate means a cached/fast response never flashes a
 *    skeleton; the skeleton only appears once loading clearly outlives 120ms.
 *  - A clear (✕) button is revealed whenever the query is non-empty. It is a
 *    real 44px button (no hover-only affordance) and returns focus to the input.
 *  - An inline "Searching…" status is announced politely while the request is
 *    in flight, so screen-reader users get the same feedback sighted ones do.
 *  - Matches are highlighted by SPLITTING the string and wrapping the hits in
 *    <mark> spans — never dangerouslySetInnerHTML (§4).
 *
 * §4.2 upgrades (presentation only — request/play wiring untouched):
 *  - Hero-style pill field (56px, glass, accent border + pre-blurred static
 *    glow layer whose OPACITY animates on focus — no filter animation).
 *  - Recent-search chips persisted in localStorage "sonic.recent-searches"
 *    (SSR-safe: read in an effect after mount, capped at 8, deduped, most
 *    recent first; click re-runs the search; "Clear" removes all). NOT the
 *    IndexedDB db.ts — that store is frozen by contract (§4.2 note).
 *
 * What changed here is MARKUP and DERIVED DATA, nothing else: the debounce, the
 * abort/generation guards, the fetch, recent-search persistence and the play
 * wiring below are the ones that were already working, and `/api/search` is
 * untouched. Two contracts from the previous version are kept deliberately:
 *  - The category chips and the result tabs are ONE piece of state (`scope`), so
 *    the two controls can never disagree about what is on screen. Chips with no
 *    source behind them (podcasts, audiobooks) are rendered inert with the reason
 *    in their tooltip rather than opening an empty list.
 *  - The one filter `/api/search` can honestly answer is `isPreview` (a ~30s
 *    iTunes preview rather than the full song), so that is the only filter, and
 *    it only appears when the current results actually contain a preview.
 *
 * Playback is delegated to the playerBridge so this page stays decoupled from
 * the PlayerProvider. requestPlayQueue(tracks, index) seeds the whole result
 * list as a queue (falling back to requestPlay for a lone result); a playlist row
 * queues that playlist's own tracks; an artist or album row runs a real SEARCH
 * for the name, because a group is not a track and has nothing honest to play.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { SearchResponse, Track } from "@/lib/types";
import { getApiUrl } from "@/lib/api";
import EmptyState, { AlertIcon } from "@/components/ui/EmptyState";
import { TrackRowSkeleton } from "@/components/ui/Skeleton";
import { useDeferredLoading } from "@/hooks/useDeferredLoading";
import { useMounted } from "@/hooks/useMounted";
import useTrending from "@/hooks/useTrending";
import { requestPlay, requestPlayQueue } from "@/lib/client/playerBridge";
import Highlight from "@/components/ui/Highlight";
import Chip, { ChipRow } from "@/components/ui/Chip";
import { Search as SearchIcon, X } from "@/components/ui/icons";
import EqualizerBars from "@/components/ui/EqualizerBars";
import SearchDiscovery, {
  type PopularSearch,
  type RecentSearch,
} from "@/components/search/SearchDiscovery";
import SearchSections, {
  type SearchGroups,
  type SearchScope,
} from "@/components/search/SearchSections";
import {
  groupByAlbum,
  groupByArtist,
  kindOfQuery,
  topArtistNames,
} from "@/lib/client/searchGroups";
import { getPlaylists, type Playlist } from "@/lib/client/db";
import { STAGGER } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";

/**
 * Recent-search persistence. One helper instead of three inline reads so the
 * page has a single reason for the post-mount effect below: localStorage is
 * unavailable during SSR/BFCache-restore, and reading it during render is a
 * hydration hazard (server markup and first client render must match).
 */
function readRecentSearches(): string[] {
  try {
    return parseRecent(window.localStorage.getItem(RECENT_KEY));
  } catch {
    // Blocked storage (private mode, disabled cookies): no rows, never a throw.
    return [];
  }
}

/**
 * Locally-owned debounce hook: returns the input only after it has been quiet
 * for `delay`ms. Trailing-edge so a fast typist triggers one search per pause.
 *
 * The returned value is a COMMIT: it only ever moves to a non-empty string the
 * user actually typed, and it is parked at `""` while the field is empty. That
 * distinction matters downstream — a raw debounce lags the field by `delay`ms,
 * so right after the user clears the box the stale query is still "current" and
 * a naive search effect would immediately re-run it and repopulate the results
 * the user just cleared.
 */
function useDebouncedValue(value: string, delay: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const trimmed = value.trim();
    // Clearing the field commits instantly: there is no request to batch, and
    // waiting `delay`ms would leave the stale query eligible for one more run.
    if (!trimmed) {
      const id = window.setTimeout(() => setDebounced(""), 0);
      return () => window.clearTimeout(id);
    }
    // Reset the timer on every keystroke; only commit once typing stops.
    const id = window.setTimeout(() => setDebounced(trimmed), delay);
    return () => window.clearTimeout(id);
  }, [value, delay]);
  return debounced;
}

/** Discriminated union so invalid phase/message combinations can't compile. */
type Status =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "results" };

/** localStorage key for the recent searches (§4.2 — localStorage, NOT db.ts). */
const RECENT_KEY = "sonic.recent-searches";
/** Companion key: what each remembered query returned (cover + result kind). */
const RECENT_META_KEY = "sonic.recent-search-meta";
const RECENT_CAP = 8;

/** What a remembered query learned from the response it produced. */
interface RecentMeta {
  art?: string;
  kind?: string;
}

/**
 * Read the artwork/kind map. A SEPARATE key from the term list on purpose: the
 * existing `sonic.recent-searches` array keeps its exact string shape, so an
 * older build still reads it and nothing has to be migrated.
 */
function readRecentMeta(): Record<string, RecentMeta> {
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(RECENT_META_KEY) ?? "{}",
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, RecentMeta>)
      : {};
  } catch {
    return {};
  }
}

/** Valid, deduped, capped chip list from stored JSON; any garbage yields []. */
function parseRecent(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= RECENT_CAP) break;
    }
    return out;
  } catch {
    return [];
  }
}

export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <section className="mx-auto max-w-5xl space-y-6 pb-8 pt-2">
          <div className="h-14 rounded-full bg-surface-2 animate-pulse" />
        </section>
      }
    >
      <SearchPageContent />
    </Suspense>
  );
}

function SearchPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlQuery = (searchParams.get("q") ?? "").trim();
  const [query, setQuery] = useState(urlQuery);
  const debouncedQuery = useDebouncedValue(query, 350);
  const lastSyncedUrlRef = useRef<string>(urlQuery);
  const lastAppliedUrlRef = useRef<string>(urlQuery);
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const [tracks, setTracks] = useState<Track[]>([]);
  // Recent searches (§4.2): empty during SSR/first render, filled after mount.
  const [recent, setRecent] = useState<string[]>([]);
  // Cover + kind captured from each remembered query's own response.
  const [recentMeta, setRecentMeta] = useState<Record<string, RecentMeta>>({});
  // Which section the page shows. ONE selector for the category chips and the
  // result tabs, so the two controls can never disagree about the screen.
  const [scope, setScope] = useState<SearchScope>("all");
  // Hides the ~30s iTunes preview rows when the results contain any (see
  // `hasPreviewRows`). The only real distinction `/api/search` expresses.
  const [hidePreviews, setHidePreviews] = useState(false);
  // True once the user has (visually) engaged the field, so the glow layer can
  // fade in even before focus-dependent CSS could transition (opacity animates).
  const [fieldFocused, setFieldFocused] = useState(false);
  // Ref to the live AbortController so cleanup and the empty-query path can
  // cancel a request that is still in flight.
  const abortRef = useRef<AbortController | null>(null);
  // Monotonic id for the newest search attempt. Every trigger (typing, submit,
  // retry, clearing the box) bumps it, and a response may only be written while
  // its own id is still the newest — the structural guarantee that a slow older
  // response can never overwrite a newer one, independent of abort timing.
  const requestGeneration = useRef(0);
  // What the current run is doing, so an effect re-run caused by a benign
  // dependency change (the debounce settling on the query we just submitted)
  // can recognize it as the same request instead of aborting and refetching.
  const lastRunRef = useRef<{ query: string; submitKey: number } | null>(null);
  // Explicit "run this query now" trigger (Enter, or a recent-search chip).
  // The effect keys on it so a submit re-runs the SAME query immediately instead
  // of waiting for the debounce, which a trailing-edge debounce never fires for
  // a value that did not change — submitting your own current text did nothing.
  const [submitKey, setSubmitKey] = useState(0);
  // The query the explicit submit/retry applies to. Always paired with a
  // submitKey bump, so re-submitting the identical text still re-runs.
  const [submitted, setSubmitted] = useState("");
  // The query that produced the CURRENT `tracks`. Kept as state (not derived
  // from the debounce) because the debounce keeps moving: by the time an empty
  // result lands the field may already hold different text, and echoing that
  // would name a query the user never searched for.
  const [resultQuery, setResultQuery] = useState("");
  // Focus target for the clear button (we hand focus back to the input).
  const inputRef = useRef<HTMLInputElement | null>(null);
  /**
   * The modifier printed inside the field's shortcut hint. Computed once on the
   * client and only ever RENDERED behind `mounted` (the hint is absent from the
   * server markup and from the hydration render), so a Windows/Linux first paint
   * can never disagree with the server — and no effect has to write state.
   */
  const modKey = useMemo(() => {
    if (typeof navigator === "undefined") return "⌘";
    return /Mac|iPhone|iPad|iPod/.test(
      navigator.platform || navigator.userAgent,
    )
      ? "⌘"
      : "Ctrl";
  }, []);

  // SSR-safe recent-search read: hydration renders zero chips (matching the
  // server), then this effect fills the real list. Writing back happens only
  // on a successful search, so storage is never touched during render.
  const mounted = useMounted();
  // Mount-once latch. `useMounted()` flips to true on the CLIENT's first render
  // (useSyncExternalStore), which can run BEFORE this effect on the very same
  // commit — so a bare `if (!mounted) return; setRecent(...)` would be a
  // synchronous setState in the effect body. The ref latch states the actual
  // intent ("read storage exactly once after the first commit") and keeps the
  // effect body free of an unconditional setState.
  const recentLoadStarted = useRef(false);
  useEffect(() => {
    if (recentLoadStarted.current) return;
    recentLoadStarted.current = true;
    // Sync browser storage -> state. This is the sanctioned external-store
    // pattern (AmbientBackdrop.tsx): the read must happen after mount, and only
    // an effect can promise that, so the resulting setState is intended.
    setRecent(readRecentSearches());
    setRecentMeta(readRecentMeta());
  }, []);

  // The user's own playlists, for the Playlists section. IndexedDB, read once
  // per mount — this page is not the library, so it does not subscribe to
  // library mutations; /library stays the place that shows live state.
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  useEffect(() => {
    let alive = true;
    void getPlaylists().then((rows) => {
      // Never write after unmount (a fast navigation away from /search).
      if (alive) setPlaylists(rows);
    });
    return () => {
      alive = false;
    };
  }, []);

  const loading = status.phase === "loading";
  // Deferred gate (WS6): hides the skeleton on fast/cached loads and holds it
  // for a minimum window once shown, so nothing blinks.
  const showSkeleton = useDeferredLoading(loading, {
    delay: 120,
    minDisplay: 350,
  });

  /**
   * Record a trimmed query as the newest recent search (dedupe + cap 8) and
   * persist what its own response said about it, so the panel can show a cover
   * and a kind instead of a bare string.
   */
  const rememberSearch = useCallback((q: string, results: Track[] = []) => {
    // WHY dedupe the COMBINED list: the new query is prepended to the stored
    // terms, so if it is already stored, a naive prepend duplicates it. That
    // duplicate key is what React warned about. Running the joined list back
    // through parseRecent (which dedupes and trims) guarantees unique rows.
    const trimmed = q.trim();
    if (!trimmed) return;
    try {
      const next = parseRecent(
        JSON.stringify([
          trimmed,
          ...parseRecent(window.localStorage.getItem(RECENT_KEY)),
        ]),
      );
      const storedMeta = readRecentMeta();
      const meta: Record<string, RecentMeta> = {};
      for (const term of next) {
        // Only the newest query gets a fresh capture; older rows keep theirs.
        const entry =
          term === trimmed && results.length > 0
            ? { art: results[0].artwork, kind: kindOfQuery(term, results) }
            : storedMeta[term];
        if (entry) meta[term] = entry;
      }
      window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      window.localStorage.setItem(RECENT_META_KEY, JSON.stringify(meta));
      setRecent(next);
      setRecentMeta(meta);
    } catch {
      // Quota/privacy failure: the list still works for this session via state.
    }
  }, []);

  /** Forget one recent search (the row's ✕) from both keys. */
  const removeRecent = useCallback((term: string) => {
    try {
      const next = parseRecent(window.localStorage.getItem(RECENT_KEY)).filter(
        (item) => item !== term,
      );
      const meta = readRecentMeta();
      delete meta[term];
      window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      window.localStorage.setItem(RECENT_META_KEY, JSON.stringify(meta));
      setRecent(next);
      setRecentMeta(meta);
    } catch {
      setRecent((prev) => prev.filter((item) => item !== term));
    }
  }, []);

  const clearRecent = useCallback(() => {
    try {
      window.localStorage.removeItem(RECENT_KEY);
      window.localStorage.removeItem(RECENT_META_KEY);
    } catch {
      // Nothing to recover — the state below is the source of truth for UI.
    }
    setRecent([]);
    setRecentMeta({});
  }, []);

  /** Programmatic search used by recent-search chips (click re-runs, §4.2). */
  const runSearch = useCallback((q: string) => {
    setQuery(q);
    // An empty chip can't exist (parseRecent trims), but guard anyway so the
    // "run now" path can never fetch for a blank query.
    if (!q.trim()) {
      abortRef.current?.abort();
      setTracks([]);
      setStatus({ phase: "idle" });
      return;
    }
    // Explicit run: cancel the in-flight request NOW rather than waiting for
    // the effect's cleanup, so the old response can't land in between.
    abortRef.current?.abort();
    setStatus({ phase: "loading" });
    // Re-run the effect for this exact query without the typing debounce.
    setSubmitted(q);
    setSubmitKey((k) => k + 1);
    // A chip click must move focus into the field it just filled: the pointer
    // path would otherwise leave focus on a chip the results replaced, and a
    // keyboard user's next keystroke would go nowhere. Deferred a tick so the
    // focus lands after the click's default focus handling.
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, []);

  useEffect(() => {
    // The debounce commits a trimmed query only once typing settles, and parks
    // at "" the moment the field is cleared — so an empty box can never re-run a
    // stale search here, and no comparison against the live field is needed.
    //
    // Two independent triggers feed this effect:
    //   - `submitted`, bumped with `submitKey`, is an explicit "run it now"
    //     (Enter, a recent-search chip, Retry) that skips the debounce;
    //   - `debouncedQuery` is the settled typing path.
    // `submitted` wins while it is set, so an explicit run is never shadowed.
    const q = submitted.trim() || debouncedQuery;

    // Every pass invalidates whatever was in flight, including the pass that
    // just emptied the box: "the newest trigger is the only one allowed to
    // write" is what guarantees an older response can never overwrite a newer
    // one. The invalidation lives in the body rather than in a cleanup function
    // because cleanup also runs for a benign dependency change (the debounce
    // settling on the query that was just submitted), and aborting there would
    // kill a request that is still the right one.
    // WHY the bump is deferred past the duplicate check below: bumping on a
    // duplicate pass orphaned the in-flight request, which then discarded its
    // own result and left the page stuck on the skeleton.
    if (!q) {
      ++requestGeneration.current;
      abortRef.current?.abort();
      // Forget the last run so re-typing the same text searches again.
      lastRunRef.current = null;
      return;
    }

    // The same query for the same explicit action is already the current run —
    // e.g. Enter was pressed before the debounce settled, and the debounce then
    // committed the identical text. Re-running would abort a perfectly good
    // request and flash the skeleton over results for the same query.
    const last = lastRunRef.current;
    if (last && last.query === q && last.submitKey === submitKey) return;
    lastRunRef.current = { query: q, submitKey };
    const generation = ++requestGeneration.current;

    // Supersede the previous request and take ownership of the in-flight slot.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    void (async () => {
      try {
        // Typing reaches this effect only through the debounce, so the skeleton
        // is flipped on here — asynchronously, in the continuation, once the
        // debounce has actually fired. (A synchronous setState in the effect
        // body would be flagged and cascade; an explicit submit already set the
        // loading phase in its own event handler.)
        await Promise.resolve();
        if (requestGeneration.current !== generation) return;
        setStatus((prev) =>
          prev.phase === "loading" ? prev : { phase: "loading" },
        );

        const res = await fetch(
          getApiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=20`),
          {
            signal: controller.signal,
          },
        );
        if (requestGeneration.current !== generation) return;
        // A non-2xx server response still carries the ApiError envelope, but a
        // gateway error page does not — handle both without trusting `res.ok`.
        const data = (await res
          .json()
          .catch(() => null)) as SearchResponse | null;
        if (requestGeneration.current !== generation) return;
        if (data?.ok) {
          setTracks(data.results);
          setResultQuery(q);
          setStatus({ phase: "results" });
          // Only a real, successful search earns a row (§4.2 "persisted").
          rememberSearch(q, data.results);
        } else {
          // Server sent a typed ApiError envelope — surface its friendly message.
          setTracks([]);
          setResultQuery(q);
          setStatus({
            phase: "error",
            message:
              data && !data.ok
                ? data.message
                : "Search is unavailable right now. Please try again.",
          });
        }
      } catch (err) {
        // A superseded request (aborted by the trigger that replaced it, or by
        // an emptied box) must not write anything at all.
        if (requestGeneration.current !== generation) return;
        // An abort can also arrive with the generation still current on some
        // browsers; it is never an error the user should see either way.
        if (err instanceof DOMException && err.name === "AbortError") return;
        setTracks([]);
        setStatus({
          phase: "error",
          message: "Something went wrong while searching. Please try again.",
        });
      }
    })();
  }, [submitted, submitKey, debouncedQuery, rememberSearch]);

  // Unmount-only cleanup: abort a request that is still running when the route
  // is left. Deliberately separate from the search effect (whose cleanup would
  // fire on benign dependency changes too — see the note in its body).
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const handleRetry = useCallback(() => {
    // Retry what the user is looking at: the LIVE field text wins over both the
    // debounced value (which may not have settled yet) and the last submit.
    const q = query.trim() || submitted.trim();
    if (!q) return;
    setStatus({ phase: "loading" });
    setSubmitted(q);
    setSubmitKey((k) => k + 1);
  }, [query, submitted]);

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
    // Typing invalidates the explicit submit: from here on the debounced value
    // is the source of truth, so a later keystroke can never be shadowed by a
    // stale `submitted` query.
    setSubmitted("");
    // Clearing the box cancels any in-flight search and returns to the prompt
    // immediately (event-driven reset, so it needs no effect).
    if (!value.trim()) {
      abortRef.current?.abort();
      setTracks([]);
      setStatus({ phase: "idle" });
    }
  }, []);

  /** Enter / the form's submit: run the typed query now, skipping the debounce. */
  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const q = query.trim();
      if (!q) return;
      abortRef.current?.abort();
      setStatus({ phase: "loading" });
      setSubmitted(q);
      setSubmitKey((k) => k + 1);
    },
    [query],
  );

  const handleClear = useCallback(() => {
    abortRef.current?.abort();
    setQuery("");
    setSubmitted("");
    setTracks([]);
    setStatus({ phase: "idle" });
    // Keep the caret where the user was working.
    inputRef.current?.focus();
  }, []);

  // Apply external URL `?q=` changes (e.g. navigating from a mood card link).
  useEffect(() => {
    if (urlQuery === lastAppliedUrlRef.current) return;
    lastAppliedUrlRef.current = urlQuery;
    lastSyncedUrlRef.current = urlQuery;
    queueMicrotask(() => {
      setQuery(urlQuery);
      if (urlQuery) {
        setSubmitted(urlQuery);
        setSubmitKey((k) => k + 1);
      } else {
        abortRef.current?.abort();
        setSubmitted("");
        setTracks([]);
        setStatus({ phase: "idle" });
      }
    });
  }, [urlQuery]);

  // Sync the active query back to `/search?q=` without adding noisy history entries.
  useEffect(() => {
    const trimmed = (submitted || debouncedQuery).trim();
    if (trimmed === lastSyncedUrlRef.current) return;
    lastSyncedUrlRef.current = trimmed;
    lastAppliedUrlRef.current = trimmed;
    router.replace(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search", {
      scroll: false,
    });
  }, [debouncedQuery, submitted, router]);

  // Result rows after the only filter `/api/search` can honestly answer: the
  // ~30s iTunes preview rows (`isPreview`). Track has no result `type`, so
  // there is no "podcast" or "audiobook" to filter — those categories are
  // rendered inert in the chip row instead of pretending to work. The toggle is
  // offered only when the current results actually contain a preview.
  const hasPreviewRows = useMemo(
    () => tracks.some((track) => track.isPreview),
    [tracks],
  );
  const visibleTracks = useMemo(
    () =>
      hidePreviews && hasPreviewRows
        ? tracks.filter((track) => !track.isPreview)
        : tracks,
    [tracks, hidePreviews, hasPreviewRows],
  );

  // Playback handlers live BELOW, next to `sectionTracks`, because the queue a
  // row seeds depends on which dataset that row came from.

  // Stagger for the recent rows (max-8 cap from the shared token).
  const chipStagger = useMemo(() => STAGGER.maxItems, []);

  // ---------- the four sections, all derived from data the page already has ----------

  /** Trending feed for the browse state and the Popular panel. One request. */
  const trending = useTrending(14);

  /**
   * "Browse" is the page before anything has been searched. It is NOT an empty
   * screen: the same four sections render, fed by /api/trending, and the tab
   * caption says so out loud instead of letting the rows look like results.
   */
  const browsing = status.phase === "idle";
  const sectionTracks = browsing ? trending : visibleTracks;

  const groups = useMemo<SearchGroups>(() => {
    const term = browsing ? "" : resultQuery.trim().toLowerCase();
    // Playlists come from IndexedDB, never from the API (which has none). While
    // browsing, every non-empty playlist is fair game; after a search, only the
    // ones whose name matches the query, so the section can never contradict the
    // query that produced it. Empty playlists are skipped: they cannot play.
    const playlistRows = playlists
      .filter((playlist) => playlist.tracks.length > 0)
      .filter((playlist) => !term || playlist.name.toLowerCase().includes(term))
      .map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        tracks: playlist.tracks,
      }));
    return {
      songs: sectionTracks,
      artists: groupByArtist(sectionTracks),
      albums: groupByAlbum(sectionTracks),
      playlists: playlistRows,
    };
  }, [browsing, playlists, resultQuery, sectionTracks]);

  const popular = useMemo<PopularSearch[]>(
    () =>
      topArtistNames(trending).map((name) => ({
        term: name,
        art: trending.find((track) => track.artist === name)?.artwork,
      })),
    [trending],
  );

  const recentRows = useMemo<RecentSearch[]>(
    () =>
      recent.slice(0, chipStagger).map((term) => ({
        term,
        art: recentMeta[term]?.art,
        kind: recentMeta[term]?.kind,
      })),
    [recent, recentMeta, chipStagger],
  );

  /** ⌘K / Ctrl+K focuses the field, which is what the hint inside it claims. */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    // CAPTURE on purpose. CommandPalette binds the same chord on window in the
    // bubble phase; whichever listener runs first owns the key. Register order
    // would decide that by accident (and it differs between a cold load and a
    // client-side navigation), so this handler claims the chord structurally and
    // the palette stands down when it sees defaultPrevented.
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  /**
   * Play a Songs row. The queue is seeded from the dataset the row actually came
   * from — the search response, or the trending feed while browsing — so NEXT
   * flows through what is on screen. A lone row is a plain single play.
   */
  const handlePlay = useCallback(
    (track: Track, index: number) => {
      if (sectionTracks.length > 1) requestPlayQueue(sectionTracks, index);
      else requestPlay(track);
    },
    [sectionTracks],
  );

  /** Play a playlist from the Playlists section: its own tracks, in its order. */
  const handlePlayPlaylist = useCallback((tracks: Track[], index: number) => {
    if (tracks.length === 0) return;
    if (tracks.length > 1) requestPlayQueue(tracks, 0);
    else requestPlay(tracks[index] ?? tracks[0]);
  }, []);

  /** Is there anything at all to section? Drives whether the tabs render. */
  const hasSections =
    groups.songs.length +
      groups.artists.length +
      groups.albums.length +
      groups.playlists.length >
    0;

  /**
   * The line beside the tabs. It names what the rows ARE, because the same four
   * sections are used twice: for a live search, and for the trending feed before
   * you type. Without it, trending rows would read as results for a query that
   * was never made. Short on purpose — it sits on the same line as the tabs and
   * truncates rather than pushing them off-screen.
   */
  const sectionCaption = browsing
    ? "Trending now"
    : `${visibleTracks.length} result${visibleTracks.length === 1 ? "" : "s"} for “${resultQuery}”`;

  return (
    <section className="mx-auto max-w-6xl">
      {/* ---------- page header ----------
          The reference opens with the route name at display size and one line of
          promise under it. Same fluid type tokens the library hero uses
          (sonic-type-display / sonic-hero-title / sonic-type-lead), so the two
          routes collapse and reflow on scroll as one system instead of two. */}
      <header className="z-in relative">
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-x-2 -top-2 -z-10 h-40 rounded-3xl bg-gradient-to-br from-accent/15 via-accent-2/10 to-transparent"
        />
        <h1 className="sonic-type-display sonic-hero-title font-bold tracking-tight text-text">
          Search
        </h1>
        <span
          aria-hidden
          className="sonic-hero-title-rule mt-1 block h-px bg-accent/40"
        />
        <p className="sonic-type-lead mt-1 text-muted">
          Find songs, artists, albums and playlists.
        </p>
      </header>

      {/* ---------- the field ---------- */}
      <form
        className="z-in relative mt-5"
        onSubmit={handleSubmit}
        role="search"
        aria-label="Search songs, artists, albums and playlists"
      >
        {/* Pre-blurred static glow layer behind the pill. Its OPACITY animates
            on focus (§1.5 pattern) — the blur itself is baked in statically and
            never animates, so no filter is ever transitioned. */}
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute -inset-1 rounded-2xl bg-accent/30 blur-lg",
            "transition-opacity duration-[var(--dur-standard)] ease-out",
            {
              "opacity-100": fieldFocused && !loading,
              "opacity-0": !(fieldFocused && !loading),
            },
          )}
        />
        <div className="relative flex h-14 items-center rounded-2xl border border-border bg-surface/90 pl-4 pr-2 transition-colors duration-[var(--dur-standard)] focus-within:border-accent">
          <SearchIcon className="h-5 w-5 shrink-0 text-muted" aria-hidden />
          <input
            ref={inputRef}
            type="search"
            autoComplete="off"
            placeholder="What do you want to listen to?"
            value={query}
            onChange={(e) => handleQueryChange(e.target.value)}
            onFocus={() => setFieldFocused(true)}
            onBlur={() => setFieldFocused(false)}
            aria-label="Search songs, artists, albums and playlists"
            className={cn(
              "h-full min-w-0 flex-1 bg-transparent px-3 text-base text-text",
              "placeholder:text-muted focus:outline-none",
              "[&::-webkit-search-cancel-button]:hidden",
            )}
          />
          {/* Inline "searching" state (§4.2): equalizer bars while in flight —
              distinct from the cleared field and always visible, not hover-gated. */}
          {loading && (
            <EqualizerBars className="mr-1 h-4 w-5 shrink-0" playing />
          )}
          {/* The shortcut the page actually binds (focus + select). Decorative:
              the field's own aria-label is the accessible name, and the glyph is
              read after mount only, because the modifier is platform-dependent. */}
          {mounted && !query && (
            <kbd
              aria-hidden
              className="mr-1 hidden h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-2 px-2 text-[11px] font-medium text-muted sm:flex"
            >
              {modKey} K
            </kbd>
          )}
          {/* Clear button: revealed only when there is something to clear, a real
              44px target, never hover-gated (unchanged WS6 contract). */}
          {query.length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              aria-label="Clear search"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-muted transition-colors hover:text-text active:scale-[0.97]"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </form>

      {/* ---------- category chips ----------
          One row of content types, and the SAME `scope` the result tabs below
          read and write, so the two controls can never disagree. Podcasts and
          audiobooks are rendered inert with the reason in their tooltip: this
          app has no source for them, and a chip that opens an empty list is a
          control that lies. */}
      <ChipRow group="search-scope">
        <div
          className="z-in sonic-edge-fade mt-4 flex items-center gap-2 snap-x snap-proximity overflow-x-auto pb-1"
          role="group"
          aria-label="Content type"
        >
          <Chip
            label="All"
            active={scope === "all"}
            onClick={() => setScope("all")}
          />
          <Chip
            label="Music"
            active={scope === "songs"}
            onClick={() => setScope("songs")}
          />
          <Chip
            label="Playlists"
            active={scope === "playlists"}
            onClick={() => setScope("playlists")}
          />
          <Chip
            label="Albums"
            active={scope === "albums"}
            onClick={() => setScope("albums")}
          />
          <Chip
            label="Artists"
            active={scope === "artists"}
            onClick={() => setScope("artists")}
          />
          <Chip
            label="Podcasts"
            active={false}
            unavailable="No podcast source in this app yet"
          />
          <Chip
            label="Audiobooks"
            active={false}
            unavailable="No audiobook source in this app yet"
          />
        </div>
      </ChipRow>

      {/* ---------- discovery panels, before you search ----------
          Suggested (editorial), Recently Searched (this page's own localStorage,
          with a per-row ✕ and Clear all) and Popular (the artists a real
          /api/trending response mentions most). They stand down the moment a
          query is live, because that is when the screen belongs to results. */}
      {browsing && (
        <div className="z-in mt-4">
          <SearchDiscovery
            recent={recentRows}
            popular={popular}
            onPick={runSearch}
            onRemoveRecent={removeRecent}
            onClearRecent={clearRecent}
          />
        </div>
      )}

      {/* ---------- the one filter the API can honestly answer ---------- */}
      {!browsing && hasPreviewRows && (
        <div className="z-in mt-4 flex items-center gap-2">
          <button
            type="button"
            aria-pressed={hidePreviews}
            onClick={() => setHidePreviews((prev) => !prev)}
            className={cn(
              "flex h-11 items-center rounded-full border px-3.5 text-xs font-semibold",
              "transition-colors duration-[var(--dur-micro)] active:scale-[0.97] focus-visible:outline-none",
              hidePreviews
                ? "border-accent bg-accent/15 text-text"
                : "border-border bg-surface text-muted hover:border-accent/50 hover:text-text",
            )}
          >
            {hidePreviews
              ? "Showing full songs only"
              : "Hide 30-second previews"}
          </button>
          <span className="text-xs text-muted">
            {tracks.length - visibleTracks.length} of {tracks.length} matches
            are previews
          </span>
        </div>
      )}

      {/* Polite live status — announces the outcome, not just the in-flight
          state, so "0 results" and "search failed" are never silent. */}
      <p className="sr-only" role="status" aria-live="polite">
        {status.phase === "loading"
          ? "Searching…"
          : status.phase === "results"
            ? tracks.length === 0
              ? "No results found"
              : `${visibleTracks.length} result${visibleTracks.length === 1 ? "" : "s"} found`
            : status.phase === "error"
              ? "Search failed"
              : ""}
      </p>

      <div className="z-in mt-5">
        {/* Loading — the deferred skeleton, so a fast or cached response never
            flashes it (unchanged WS6 gate). */}
        {showSkeleton && (
          <div
            className="flex flex-col gap-1"
            aria-busy="true"
            aria-label="Loading results"
          >
            {Array.from({ length: 6 }, (_, i) => (
              <TrackRowSkeleton key={i} />
            ))}
          </div>
        )}

        {status.phase === "error" && (
          <EmptyState
            headingLevel={2}
            icon={<AlertIcon />}
            title="Search failed"
            description={status.message}
            action={
              <button
                type="button"
                onClick={handleRetry}
                className="h-11 rounded-lg bg-accent px-6 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-2"
              >
                Try again
              </button>
            }
          />
        )}

        {/* The sections. Same component for a live search and for the browse
            state; `Highlight` is given the query that produced the rows (empty
            while browsing, so trending titles are never marked up as matches). */}
        {!showSkeleton && status.phase !== "error" && hasSections && (
          <Highlight query={browsing ? "" : resultQuery}>
            <SearchSections
              groups={groups}
              scope={scope}
              onScope={setScope}
              caption={sectionCaption}
              handlers={{
                onPlayTrack: handlePlay,
                onPlayQueue: handlePlayPlaylist,
                onSearch: runSearch,
              }}
            />
          </Highlight>
        )}

        {/* Every match was a 30-second preview and the toggle hid them all: the
            result set is non-empty but nothing is visible, so say so instead of
            leaving a blank gap under the tabs. */}
        {!showSkeleton &&
          status.phase === "results" &&
          tracks.length > 0 &&
          visibleTracks.length === 0 && (
            <EmptyState
              headingLevel={2}
              icon={<SearchIcon className="h-20 w-20" />}
              title="No full songs here"
              description="Every match for this search is a 30-second preview. Show them again to play one."
              action={
                <button
                  type="button"
                  onClick={() => setHidePreviews(false)}
                  className="h-11 rounded-lg bg-accent px-6 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-2"
                >
                  Show all results
                </button>
              }
            />
          )}

        {/* A search that returned nothing is a distinct state from "never
            searched", so it gets its own empty message. The query echoed here is
            the one that actually produced the response — `debouncedQuery` can
            already have moved on (or been emptied) by the time the empty result
            lands, which would otherwise name the wrong query or nothing at all. */}
        {!showSkeleton && status.phase === "results" && tracks.length === 0 && (
          <EmptyState
            headingLevel={2}
            icon={<SearchIcon className="h-20 w-20" />}
            title="No results"
            description={
              resultQuery
                ? `Nothing matched “${resultQuery}”. Try a different song or artist.`
                : "Nothing matched that search. Try a different song or artist."
            }
            action={
              <button
                type="button"
                onClick={handleClear}
                className="h-11 rounded-lg border border-border px-6 text-sm font-semibold text-text transition-colors hover:bg-surface-2"
              >
                Clear search
              </button>
            }
          />
        )}

        {/* Nothing typed yet AND the trending feed is unavailable: the panels
            above already explain what to do, so this only fills the gap under
            them rather than repeating the same sentence twice. */}
        {!showSkeleton && browsing && !hasSections && (
          <p className="py-6 text-center text-sm text-muted">
            Trending is unavailable right now — the search box above still
            works.
          </p>
        )}
      </div>
    </section>
  );
}
