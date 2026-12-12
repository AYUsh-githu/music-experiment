"use client";

/**
 * ActionRow — one playable library row with an injected trailing action
 * (filled heart = "remove this favorite", minus = "take this out of the
 * playlist"). Moved out of src/app/library/page.tsx verbatim so the new
 * "All Songs" table can reuse the SAME row: one implementation of play
 * toggling, the now-playing indicator, the capability gate and the track menu,
 * instead of a second copy that can drift.
 *
 * Two layouts, one component (`variant`):
 *  - "stacked" (default) — artist under the title, exactly as the Favorites and
 *    playlist panels rendered it before. Byte-identical markup for those callers.
 *  - "table" — the reference's column row: # / Title / Artist / Album / Duration
 *    / Added / menu / action. Below `sm` the Artist, Album and Added cells
 *    collapse back into the second line under the title, so a phone still shows
 *    the artist it always did rather than losing a column.
 *
 * Everything else is the contract the page already had: whole row plays, the
 * explicit button is the focusable control, `icon` is a discriminator so the
 * glyph can never drift from the caller's intent, and `meta` renders only when
 * a real timestamp exists.
 */
import { useRef } from "react";
import type { Track } from "@/lib/types";
import { usePlayerActions } from "@/lib/client/PlayerContext";
import { useIsCurrentTrack, useIsTrackPlaying } from "@/lib/client/playState";
import { useCanHover } from "@/hooks/useCanHover";
import Artwork from "@/components/track/Artwork";
import FavoriteButton from "@/components/track/FavoriteButton";
import TrackContextMenu from "@/components/track/TrackContextMenu";
import EqualizerBars from "@/components/ui/EqualizerBars";
import { cn } from "@/components/track/cn";

/**
 * The column template the table row and the table header must agree on. Shared
 * from here so a header cell can never drift out of line with the data under it.
 * Narrow: # / art / title / menu / action. Wide: the reference's full column set.
 */
export const TABLE_COLS =
  "grid-cols-[1.5rem_auto_minmax(0,1fr)_2.75rem_2.75rem] sm:grid-cols-[1.5rem_auto_minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1.4fr)_4rem_5.5rem_2.75rem_2.75rem]";

/** Seconds -> "m:ss" (273 -> "4:33"). Tolerates missing data. Mirrors TrackRow. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * Filled heart for "remove this favorite". Drawn locally rather than reusing
 * ui/icons' Heart: that icon's outline geometry does not fill cleanly, and an
 * outline heart on a "remove" action reads as "not yet favorited".
 */
function FilledHeartIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current" aria-hidden>
      <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35Z" />
    </svg>
  );
}

/** Removal glyph for "take this track out of the playlist". */
function RemoveIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current" aria-hidden>
      <path d="M6 12h12v2H6z" />
    </svg>
  );
}

export function ActionRow({
  track,
  index,
  onPlay,
  actionLabel,
  icon,
  onAction,
  meta,
  variant = "stacked",
  album,
  added,
  onFavoriteToggled,
}: {
  track: Track;
  index: number;
  onPlay: (track: Track, index: number) => void;
  actionLabel: string;
  /** Which control fills the action slot: a filled heart (un-favourite), a
      minus (take it out of the playlist), or the app's own FavoriteButton, which
      reads and writes the real favourite state for a mixed list. */
  icon: "heart" | "remove" | "favorite";
  onAction?: (track: Track) => void;
  /** Optional relative recency label ("2 h ago"). Null/absent renders nothing. */
  meta?: string | null;
  /** "stacked" (default) is the pre-existing row; "table" is the column row. */
  variant?: "stacked" | "table";
  /** Table only: the album cell. `Track.album` is optional, so "—" is honest. */
  album?: string | null;
  /** Table only: when it entered the library. Only history carries a tick. */
  added?: string | null;
  /** Forwarded to FavoriteButton so a list with a favourite COUNT can re-read
      the store the moment a heart changes, instead of showing a stale figure. */
  onFavoriteToggled?: (isFavorite: boolean) => void;
}) {
  const { togglePlay } = usePlayerActions();
  const isCurrent = useIsCurrentTrack(track.id);
  const isPlayingCurrent = useIsTrackPlaying(track.id);
  const canHover = useCanHover();
  // Long-press / right-click surface for the shared track menu (F8).
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  function triggerPlay() {
    // Tapping the current row toggles play/pause; anything else starts it.
    if (isCurrent) togglePlay();
    else onPlay(track, index);
  }

  const indexCell = (
    /* Index / now-playing equalizer. Fixed width — no layout shift (F7). */
    <div className="w-6 shrink-0 text-center">
      {isCurrent ? (
        <EqualizerBars
          className="inline-flex h-4 w-4"
          playing={isPlayingCurrent}
        />
      ) : (
        <span className="text-xs tabular-nums text-muted">{index + 1}</span>
      )}
    </div>
  );

  const titleCell = (
    <p
      className={cn("truncate text-sm font-medium transition-colors", {
        "text-accent": isCurrent,
        "text-text": !isCurrent,
      })}
      title={track.title}
    >
      {track.title}
    </p>
  );

  /* "…" menu (F3/F8): gated on pointer capability, with the row itself as
     the long-press / right-click surface. */
  const menuCell = (
    <TrackContextMenu
      track={track}
      label={`More options for ${track.title}`}
      pressSurfaceRef={surfaceRef}
      triggerClassName={cn({
        "opacity-100": !canHover,
        "opacity-0 group-hover:opacity-100 focus-visible:opacity-100": canHover,
      })}
    />
  );

  const actionCell =
    icon === "favorite" ? (
      // The library's own button: it knows whether THIS track is a favourite,
      // which a mixed list (saved + played) cannot assume row by row.
      <FavoriteButton track={track} onToggled={onFavoriteToggled} />
    ) : (
      <button
        type="button"
        aria-label={actionLabel}
        onClick={(e) => {
          // Row click plays; the button must not double-play, so stop the bubble.
          e.stopPropagation();
          onAction?.(track);
        }}
        className={cn(
          // 44px hit area (rule 3) even though the glyph is 20px.
          "grid h-11 w-11 shrink-0 place-items-center rounded-full text-muted",
          "transition-[color,background-color,opacity] duration-[var(--dur-micro)]",
          "hover:bg-surface hover:text-accent focus-visible:text-accent",
          // Capability gate (F3): always reachable when hover is unavailable.
          {
            "opacity-100": !canHover,
            "opacity-0 group-hover:opacity-100 focus-visible:opacity-100":
              canHover,
          },
        )}
      >
        {icon === "heart" ? <FilledHeartIcon /> : <RemoveIcon />}
      </button>
    );

  const rowShell = cn(
    "group min-h-12 cursor-pointer items-center rounded-lg px-2 py-1.5",
    "transition-[background-color,transform] duration-[var(--dur-micro)] active:scale-[0.98]",
    // A white wash (not flat bg-surface-2) so the hover state reads over any
    // artwork-neutral surface — matches TrackRow exactly.
    "hover:bg-surface-2",
  );

  if (variant === "table") {
    return (
      <div
        ref={surfaceRef}
        onClick={triggerPlay}
        aria-current={isCurrent ? "true" : undefined}
        className={cn(rowShell, "grid gap-x-3", TABLE_COLS)}
      >
        {indexCell}
        <Artwork track={track} size="w-10 h-10" />
        <div className="min-w-0">
          {titleCell}
          {/* Below `sm` there is no Artist column, so the artist rides under the
              title exactly as it does in the stacked row: no data disappears. */}
          <p
            className="truncate text-xs text-muted sm:hidden"
            title={track.artist}
          >
            {track.artist}
          </p>
        </div>
        <span
          className="hidden min-w-0 truncate text-sm text-muted sm:block"
          title={track.artist}
        >
          {track.artist}
        </span>
        <span
          className="hidden min-w-0 truncate text-sm text-muted sm:block"
          title={album ?? undefined}
        >
          {album || "—"}
        </span>
        <span className="hidden text-xs tabular-nums text-muted sm:block">
          {formatDuration(track.duration)}
        </span>
        <span
          className="hidden truncate text-xs text-muted sm:block"
          title={added ?? undefined}
        >
          {added || "—"}
        </span>
        {menuCell}
        {actionCell}
      </div>
    );
  }

  return (
    <div
      ref={surfaceRef}
      onClick={triggerPlay}
      aria-current={isCurrent ? "true" : undefined}
      className={cn(rowShell, "flex gap-3")}
    >
      {indexCell}
      <Artwork track={track} />
      <div className="min-w-0 flex-1">
        {titleCell}
        <p className="truncate text-xs text-muted" title={track.artist}>
          {track.artist}
        </p>
      </div>
      <span className="shrink-0 text-xs tabular-nums text-muted">
        {formatDuration(track.duration)}
      </span>

      {/* Relative recency (F9 residual): a small static label between the
          duration and the actions, rendered only when a valid timestamp exists
          so a history row without one keeps its original layout exactly. */}
      {meta && (
        <span className="shrink-0 text-[11px] text-muted/80" title={meta}>
          {meta}
        </span>
      )}

      {menuCell}
      {actionCell}
    </div>
  );
}
