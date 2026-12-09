"use client";

/**
 * LibraryShelves — the two horizontal collections the reference puts under the
 * tile band: "Your Playlists" and "Recently Played".
 *
 * Both are slices of data the page already holds (IndexedDB playlists and play
 * history), shown as previews with a "See all" that switches the page's section
 * selector — the same pattern the search page's cards use, so "See all" is never
 * a link to somewhere else that might disagree with what is on screen.
 *
 * The playlist cards are the page's own `PlaylistCard` (mosaic cover, hover play
 * FAB, 44px button, expansion toggle) — reused, not re-drawn. The history rows
 * are compact on purpose: they show the cover, the title/artist, the length and
 * the shared ⋯ menu. Favouriting from here lives in the All Songs table below,
 * where every track in the library is listed with its real heart state, so this
 * shelf stays a "what did I just hear" rail rather than a second editor.
 */
import { useRef } from "react";
import { motion } from "framer-motion";
import type { Track } from "@/lib/types";
import type { Playlist } from "@/lib/client/db";
import { usePlayer } from "@/lib/client/PlayerContext";
import { PlaylistCard } from "@/components/library/PlaylistCard";
import { formatDuration } from "@/components/library/ActionRow";
import Artwork from "@/components/track/Artwork";
import TrackContextMenu from "@/components/track/TrackContextMenu";
import { ArrowRight } from "@/components/ui/icons";
import { revealTransition } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";

/** How many cards/rows a shelf previews before "See all". */
const PREVIEW = 5;

/** Shelf heading + the action that replaces a bare "see more" link. */
function ShelfHeader({
  title,
  onSeeAll,
  seeAllLabel,
  action,
}: {
  title: string;
  onSeeAll?: () => void;
  seeAllLabel: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="flex min-w-0 items-center gap-2">
      <h2 className="min-w-0 flex-1 truncate text-base font-semibold tracking-tight text-text">
        {title}
      </h2>
      {action}
      {onSeeAll && (
        <button
          type="button"
          onClick={onSeeAll}
          className={cn(
            "flex h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-semibold text-accent",
            "transition-colors duration-[var(--dur-micro)] hover:text-accent-2 hover:bg-surface-2",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.97]",
          )}
        >
          <span className="hidden sm:inline">See all</span>
          <span className="sr-only">{seeAllLabel}</span>
          <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </button>
      )}
    </header>
  );
}

/**
 * One "Recently Played" row. Whole row plays (and toggles when it is the current
 * track, which the page's own row contract does everywhere); the ⋯ menu is the
 * shared track menu with the row as its long-press surface.
 */
function HistoryMiniRow({
  track,
  isCurrent,
  onPlay,
}: {
  track: Track;
  isCurrent: boolean;
  onPlay: () => void;
}) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  return (
    <div
      ref={surfaceRef}
      onClick={onPlay}
      aria-current={isCurrent ? "true" : undefined}
      className={cn(
        "group flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-1.5",
        "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2 active:scale-[0.99]",
      )}
    >
      <Artwork track={track} size="w-9 h-9" />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate text-sm",
            isCurrent ? "font-medium text-accent" : "text-text",
          )}
          title={track.title}
        >
          {track.title}
        </span>
        <span
          className="block truncate text-xs text-muted"
          title={track.artist}
        >
          {track.artist}
        </span>
      </span>
      <span className="shrink-0 text-xs tabular-nums text-muted">
        {formatDuration(track.duration)}
      </span>
      <TrackContextMenu
        track={track}
        label={`More options for ${track.title}`}
        pressSurfaceRef={surfaceRef}
      />
    </div>
  );
}
export default function LibraryShelves({
  playlists,
  historyTracks,
  canHover,
  expandedId,
  onTogglePlaylist,
  onPlayHistory,
  onSeeAll,
  createSlot,
}: {
  playlists: Playlist[];
  /** Visible play history, newest first, already deduped by the page. */
  historyTracks: Track[];
  canHover: boolean;
  /** Which playlist is open in the full section below; its card leaves the grid. */
  expandedId: string | null;
  onTogglePlaylist: (id: string) => void;
  onPlayHistory: (index: number) => void;
  onSeeAll: (scope: "playlists" | "history") => void;
  /** The page's "+ New playlist" button, passed in so its handlers, mutation
      latch and one-shot celebration stay where they already are. */
  createSlot?: React.ReactNode;
}) {
  const { currentTrack } = usePlayer();
  const shownPlaylists = playlists.slice(0, PREVIEW);
  const shownHistory = historyTracks.slice(0, PREVIEW);

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      {/* ---------- Your Playlists ---------- */}
      <section className="min-w-0">
        <ShelfHeader
          title="Your Playlists"
          seeAllLabel="Show all playlists"
          onSeeAll={
            playlists.length > 0 ? () => onSeeAll("playlists") : undefined
          }
          action={createSlot}
        />
        {shownPlaylists.length === 0 ? (
          <p className="mt-3 rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted">
            No playlists yet. Create one and it appears here.
          </p>
        ) : (
          <div
            className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-3"
            role="list"
            aria-label="Your playlists"
          >
            {shownPlaylists.map((playlist, index) => (
              <PlaylistCard
                key={playlist.id}
                playlist={playlist}
                open={playlist.id === expandedId}
                index={index}
                canHover={canHover}
                onToggle={() => onTogglePlaylist(playlist.id)}
              />
            ))}
          </div>
        )}
      </section>

      {/* ---------- Recently Played ---------- */}
      <section className="min-w-0">
        <ShelfHeader
          title="Recently Played"
          seeAllLabel="Show all listening history"
          onSeeAll={
            shownHistory.length > 0 ? () => onSeeAll("history") : undefined
          }
        />
        {shownHistory.length === 0 ? (
          <p className="mt-3 rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted">
            Nothing played yet. Songs you play show up here.
          </p>
        ) : (
          <motion.ul
            className="mt-3 flex flex-col gap-0.5"
            aria-label="Recently played"
            initial="hidden"
            animate="shown"
            variants={{ shown: { transition: { staggerChildren: 0.04 } } }}
          >
            {shownHistory.map((track, index) => (
              <motion.li
                key={track.id}
                variants={{
                  hidden: { opacity: 0, y: 8 },
                  shown: {
                    opacity: 1,
                    y: 0,
                    transition: revealTransition(index),
                  },
                }}
              >
                <HistoryMiniRow
                  track={track}
                  isCurrent={currentTrack?.id === track.id}
                  onPlay={() => onPlayHistory(index)}
                />
              </motion.li>
            ))}
          </motion.ul>
        )}
      </section>
    </div>
  );
}
