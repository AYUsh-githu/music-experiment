"use client";

/**
 * CommandPalette — Ctrl/Cmd + K to search songs and run actions instantly.
 *
 * WHY a palette and not a page: it must work from anywhere in the app, so it is
 * mounted once in AppProviders and owns its own global shortcut. It deliberately
 * reuses the existing /api/search endpoint and the player's public actions
 * (usePlayer) instead of adding any server code or new player state.
 *
 * Accessibility: it is a modal dialog (Modal handles focus trap and Esc), the
 * result list is a listbox driven by aria-activedescendant so focus stays in the
 * input, and arrow keys move the highlight while Enter runs the selected item.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Modal from "@/components/ui/Modal";
import { usePlayer } from "@/lib/client/PlayerContext";
import type { Track } from "@/lib/types";
import { getApiUrl } from "@/lib/api";

/** A single palette row: either a search result or a built-in action. */
type PaletteItem =
  | { kind: "track"; id: string; label: string; detail: string; track: Track }
  | { kind: "action"; id: string; label: string; detail: string; run: () => void };

interface SearchResponse {
  ok: boolean;
  results?: Track[];
}

/** Debounce window: long enough to avoid one request per keystroke. */
const SEARCH_DEBOUNCE_MS = 250;

export default function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Track[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const player = usePlayer();

  // Global Ctrl/Cmd+K. Listening on window (not per page) keeps it available
  // everywhere. preventDefault stops the browser's own address-bar/search shortcut.
  //
  // `defaultPrevented` is the handover: /search binds the SAME chord to focus its
  // own field (and its hint promises exactly that), and it listens in the CAPTURE
  // phase so it claims the key before this bubble-phase listener can. Without this
  // check one press did two things at once — focused the visible input AND opened
  // this modal over the top of it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A held key auto-repeats; toggling on every repeat makes the palette flap.
      if (e.defaultPrevented || e.repeat) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Reset happens in the close path, not in an effect: state derived from a
  // user action should be set by that action, which also avoids a cascade render.
  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setResults([]);
    setActive(0);
    setLoading(false);
    setSearchError(false);
  }, []);

  // Debounced, cancellable search. The AbortController stops a slow earlier
  // request from overwriting the results of a newer query. Clearing results for
  // short queries is done in the change handler below, so this effect only
  // performs the async fetch and never calls setState synchronously.
  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(
          getApiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=8`),
          {
            signal: controller.signal,
          },
        );
        const data = (await res.json().catch(() => null)) as SearchResponse | null;
        if (controller.signal.aborted) return;
        if (res.ok && data?.ok && Array.isArray(data.results)) {
          setResults(data.results);
          setSearchError(false);
        } else {
          setResults([]);
          setSearchError(true);
        }
      } catch (err) {
        // An aborted request is expected when the query changes; anything else
        // just leaves the list empty rather than crashing the palette.
        if ((err as Error).name !== "AbortError") {
          setResults([]);
          setSearchError(true);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, open]);

  const onQueryChange = (value: string) => {
    const shouldSearch = value.trim().length >= 2;
    setQuery(value);
    setActive(0);
    setSearchError(false);
    setLoading(shouldSearch);
    if (!shouldSearch) setResults([]);
  };

  // Built-in actions are filtered by the query so "shuffle" or "mute" surface
  // without a search request. They reuse the same player actions the UI uses.
  const actions = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      {
        kind: "action",
        id: "toggle-play",
        label: player.playing ? "Pause" : "Play",
        detail: "Play or pause the current track",
        run: () => player.togglePlay(),
      },
      {
        kind: "action",
        id: "toggle-shuffle",
        label: "Toggle shuffle",
        detail: "Shuffle the queue on or off",
        run: () => player.toggleShuffle(),
      },
    ];
    const q = query.trim().toLowerCase();
    return q ? list.filter((a) => a.label.toLowerCase().includes(q) || a.detail.toLowerCase().includes(q)) : list;
  }, [player, query]);

  const items = useMemo<PaletteItem[]>(
    () => [
      ...actions,
      ...results.map<PaletteItem>((t) => ({
        kind: "track",
        id: `track-${t.id}`,
        label: t.title,
        detail: t.artist,
        track: t,
      })),
    ],
    [actions, results],
  );

  // Keep the highlight inside the list. Derived at render (not synced in an
  // effect): if the list shrank past the highlight, clamp it here.
  const safeActive = items.length === 0 ? 0 : Math.min(active, items.length - 1);

  const runItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    if (item.kind === "track") player.playTrack(item.track);
    else item.run();
    close();
  };

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(items.length ? (safeActive + 1) % items.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(items.length ? (safeActive - 1 + items.length) % items.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      runItem(items[safeActive]);
    }
  };

  const listId = "command-palette-list";
  const optionId = (i: number) => `command-palette-option-${i}`;

  return (
    <Modal
      open={open}
      onClose={close}
      aria-label="Command palette"
      initialFocus={inputRef}
    >
      <div className="flex w-[min(92vw,560px)] flex-col gap-3">
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded="true"
          aria-busy={loading}
          aria-controls={listId}
          aria-activedescendant={items.length ? optionId(safeActive) : undefined}
          aria-autocomplete="list"
          placeholder="Search songs or type an action…"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={onInputKey}
          className="h-12 w-full rounded-xl border border-border bg-surface px-4 text-base text-text placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
        <ul
          id={listId}
          role="listbox"
          aria-label="Results"
          className="max-h-[50vh] overflow-y-auto rounded-xl"
        >
          {items.map((item, i) => (
            <li
              key={item.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === safeActive}
              onMouseEnter={() => setActive(i)}
              onClick={() => runItem(item)}
              className={
                "flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2.5 transition-colors " +
                (i === safeActive ? "bg-surface-2 text-text" : "text-text/85")
              }
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{item.label}</span>
                <span className="block truncate text-xs text-muted">{item.detail}</span>
              </span>
              <span className="shrink-0 text-[11px] uppercase tracking-wider text-muted">
                {item.kind === "action" ? "Action" : "Song"}
              </span>
            </li>
          ))}
          {loading && items.length === 0 && (
            <li className="px-3 py-2.5 text-sm text-muted">Searching…</li>
          )}
          {!loading && searchError && query.trim().length >= 2 && (
            <li className="px-3 py-2.5 text-sm text-muted" role="status">
              Search is unavailable right now. Try again in a moment.
            </li>
          )}
          {!loading && !searchError && query.trim().length >= 2 && results.length === 0 && (
            <li className="px-3 py-2.5 text-sm text-muted" role="status">
              No songs match “{query.trim()}”.
            </li>
          )}
        </ul>
      </div>
    </Modal>
  );
}
