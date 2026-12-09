"use client";

/**
 * LibrarySongsTable — the "All Songs" block: every track the library knows, in
 * the reference's column table, with a list/grid switch.
 *
 * WHAT THE POOL IS, HONESTLY: the union of the favourites list and the play
 * history, deduped by track id. Those are the only two sets of tracks this app
 * stores, so "All Songs" is literally "everything in your library" — not a
 * third list and not a server call. The order is the order the two stores
 * already return (favourites newest-first, history newest-first), with a
 * favourite beating a play when a track is both, because the deliberate save is
 * the stronger claim on the top of the list.
 *
 * THE COLUMNS AND WHAT BACKS THEM:
 *  - #        position in the current order (and the equalizer when playing)
 *  - Title    track.title
 *  - Artist   track.artist
 *  - Album    track.album — OPTIONAL in the shared Track type, so a track with
 *             no album string renders "—" rather than an invented album
 *  - Duration track.duration
 *  - Added    the play tick, when the library has one. Favourites are stored
 *             without a timestamp (db.ts keys them by track id), so a saved
 *             track that was never played shows "—" — the alternative is a
 *             column of dates that were never recorded.
 *  - ♥        the app's own FavoriteButton, which reads and writes real state
 *  - ⋯        the shared track menu
 *
 * NO GENRE FILTER: the reference shows an "All Genres" dropdown. `Track` has no
 * genre and no source supplies one (FullPlayer.tsx and SongStatusLine.tsx both
 * document the same absence), so the control is rendered disabled with the
 * reason in its tooltip instead of a select whose every option does nothing.
 */
import { useId } from "react";
import type { Track } from "@/lib/types";
import { usePlayer } from "@/lib/client/PlayerContext";
import { ActionRow, TABLE_COLS } from "@/components/library/ActionRow";
import Artwork from "@/components/track/Artwork";
import { cn } from "@/components/track/cn";

/** One row of the pool plus the two columns the track itself cannot supply. */
export interface LibrarySongRow {
  track: Track;
  album?: string | null;
  /** Pre-formatted ("2 days ago"), or null when the library has no tick. */
  added?: string | null;
}

export type LibrarySongSort = "recent" | "title" | "artist" | "duration";
export type LibrarySongView = "list" | "grid";

const SORT_LABELS: Record<LibrarySongSort, string> = {
  recent: "Recently added",
  title: "Title A–Z",
  artist: "Artist A–Z",
  duration: "Duration",
};

/** Small toolbar select — native, because a select is the right element here. */
function ToolbarSelect({
  label,
  value,
  onChange,
  options,
  disabled,
  title,
}: {
  label: string;
  value: string;
  onChange?: (next: string) => void;
  options: readonly [string, string][];
  disabled?: boolean;
  title?: string;
}) {
  const id = useId();
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        title={disabled ? title : undefined}
        aria-disabled={disabled || undefined}
        onChange={(e) => onChange?.(e.target.value)}
        className={cn(
          "h-11 max-w-full min-w-0 truncate rounded-lg border border-border bg-surface px-2.5 text-xs font-medium",
          "transition-colors duration-[var(--dur-micro)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
          disabled
            ? "cursor-not-allowed text-muted/60"
            : "text-text hover:border-accent/50",
        )}
      >
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </span>
  );
}

/** List / grid switch. One pressed state, so `aria-pressed` is the right role. */
function ViewToggle({
  view,
  onView,
}: {
  view: LibrarySongView;
  onView: (next: LibrarySongView) => void;
}) {
  const items: [LibrarySongView, string, React.ReactNode][] = [
    [
      "list",
      "List view",
      <svg
        key="l"
        viewBox="0 0 24 24"
        className="h-4 w-4"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        aria-hidden
      >
        <path d="M4 7h16M4 12h16M4 17h16" />
      </svg>,
    ],
    [
      "grid",
      "Grid view",
      <svg
        key="g"
        viewBox="0 0 24 24"
        className="h-4 w-4"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M4.5 4.5h6v6h-6zM13.5 4.5h6v6h-6zM4.5 13.5h6v6h-6zM13.5 13.5h6v6h-6z" />
      </svg>,
    ],
  ];
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-lg border border-border bg-surface p-0.5">
      {items.map(([id, label, icon]) => (
        <button
          key={id}
          type="button"
          aria-pressed={view === id}
          aria-label={label}
          title={label}
          onClick={() => onView(id)}
          className={cn(
            "grid h-10 w-10 place-items-center rounded-md transition-colors duration-[var(--dur-micro)]",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.97]",
            view === id
              ? "bg-accent/20 text-accent"
              : "text-muted hover:text-text",
          )}
        >
          {icon}
        </button>
      ))}
    </span>
  );
}

/** Grid card: cover, title, artist, length, and a play affordance. */
function SongCard({
  track,
  index,
  isCurrent,
  canHover,
  onPlay,
}: {
  track: Track;
  index: number;
  isCurrent: boolean;
  canHover: boolean;
  onPlay: (track: Track, index: number) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onPlay(track, index)}
      aria-current={isCurrent ? "true" : undefined}
      aria-label={`Play ${track.title} by ${track.artist}`}
      className={cn(
        "group relative flex w-full min-w-0 flex-col rounded-xl border border-border bg-surface p-2.5 text-left",
        "transition-transform duration-[var(--dur-standard)] ease-out active:scale-[0.98]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
        canHover && "hover:-translate-y-0.5",
      )}
    >
      <span className="relative block w-full overflow-hidden rounded-lg">
        <Artwork track={track} size="w-full aspect-square" />
        {canHover && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute bottom-1.5 right-1.5 grid h-9 w-9 place-items-center rounded-full bg-accent text-on-accent shadow-lg",
              "scale-75 opacity-0 transition-[opacity,transform] duration-[var(--dur-standard)] ease-out",
              "group-hover:scale-100 group-hover:opacity-100",
            )}
          >
            <svg
              viewBox="0 0 24 24"
              className="ml-0.5 h-3.5 w-3.5 fill-current"
              aria-hidden
            >
              <path d="M8 5.5v13l11-6.5z" />
            </svg>
          </span>
        )}
      </span>
      <span
        className={cn(
          "mt-2 block truncate text-sm font-medium",
          isCurrent ? "text-accent" : "text-text",
        )}
        title={track.title}
      >
        {track.title}
      </span>
      <span className="block truncate text-xs text-muted" title={track.artist}>
        {track.artist}
      </span>
    </button>
  );
}
/**
 * The All Songs block: heading, toolbar, and either the column table or the
 * card grid. Renders nothing but its header when the pool is empty, and the
 * page decides the empty message — an empty library is a different state from
 * "nothing matches this filter", and only the page knows which one happened.
 */
export default function LibrarySongsTable({
  rows,
  totalCount,
  query,
  sort,
  onSort,
  view,
  onView,
  canHover,
  onPlay,
  onFavoriteToggled,
}: {
  rows: LibrarySongRow[];
  /** Pool size before filtering, so the heading can say "12 of 40". */
  totalCount: number;
  query: string;
  sort: LibrarySongSort;
  onSort: (next: LibrarySongSort) => void;
  view: LibrarySongView;
  onView: (next: LibrarySongView) => void;
  canHover: boolean;
  onPlay: (track: Track, index: number) => void;
  onFavoriteToggled?: () => void;
}) {
  const { currentTrack } = usePlayer();
  const filtering = query.trim().length > 0;

  return (
    <section className="min-w-0 rounded-2xl border border-border bg-surface/60 p-3 sm:p-4">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold tracking-tight text-text">
          All Songs
          <span className="ml-2 text-xs font-normal tabular-nums text-muted">
            {filtering ? `${rows.length} of ${totalCount}` : totalCount}
          </span>
        </h2>
        <ToolbarSelect
          label="Sort songs"
          value={sort}
          onChange={(next) => onSort(next as LibrarySongSort)}
          options={(Object.keys(SORT_LABELS) as LibrarySongSort[]).map(
            (key) => [key, SORT_LABELS[key]],
          )}
        />
        {/* Present but inert: `Track` carries no genre and no source supplies
            one, so every option of a real select would be a lie. */}
        <ToolbarSelect
          label="Filter by genre"
          value="none"
          disabled
          title="No genre data in this app yet"
          options={[["none", "All Genres"]]}
        />
        <ViewToggle view={view} onView={onView} />
      </header>

      {view === "list" ? (
        <>
          {/* Column header. Decorative for AT (each cell's own accessible name
              spells out what it holds); hidden below `sm`, where those columns
              are not drawn. */}
          <div
            aria-hidden
            className={cn(
              "mt-2 hidden h-9 items-center gap-x-3 border-b border-border px-2 text-[11px] font-semibold uppercase tracking-wide text-muted sm:grid",
              TABLE_COLS,
            )}
          >
            <span>#</span>
            {/* Same width as the row's artwork cell, or every column after it
                shifts by 40px and the header stops naming the data under it. */}
            <span className="w-10" aria-hidden />
            <span>Title</span>
            <span>Artist</span>
            <span>Album</span>
            <span>Duration</span>
            <span>Added</span>
            <span />
            <span />
          </div>
          <ul
            className="mt-1 flex flex-col gap-0.5"
            aria-label="All songs in your library"
          >
            {rows.map((row, index) => (
              <li key={row.track.id}>
                <ActionRow
                  track={row.track}
                  index={index}
                  variant="table"
                  album={row.album}
                  added={row.added}
                  icon="favorite"
                  actionLabel={`Change the saved state of ${row.track.title}`}
                  onFavoriteToggled={
                    onFavoriteToggled ? () => onFavoriteToggled() : undefined
                  }
                  onPlay={onPlay}
                />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div
          className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-3"
          role="list"
          aria-label="All songs in your library"
        >
          {rows.map((row, index) => (
            <div key={row.track.id} role="listitem" className="min-w-0">
              <SongCard
                track={row.track}
                index={index}
                isCurrent={currentTrack?.id === row.track.id}
                canHover={canHover}
                onPlay={onPlay}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
