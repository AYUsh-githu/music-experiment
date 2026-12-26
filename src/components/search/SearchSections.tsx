"use client";

/**
 * SearchSections — the result browser: the tab row and the four cards
 * (Songs / Artists / Albums / Playlists), or one expanded list.
 *
 * WHY THE GROUPS ARE DERIVED, NOT FETCHED: `/api/search` answers with a flat
 * `Track[]` only. Artists and albums are grouped from those same rows by
 * `searchGroups`, and playlists are the user's own library. So every card is a
 * different view of data the page already has — no second request, no invented
 * entity, and the backend is untouched. A card with nothing behind it is not
 * rendered at all rather than shown empty.
 *
 * The tabs and the category chips above them are ONE piece of state (`scope`)
 * held by the page, so the two controls can never disagree about what is on
 * screen. "All" is the four-card overview; picking any other tab expands that
 * one group into a full-width list, and Songs keeps the real `TrackList` (play,
 * favourite, context menu, equalizer, highlighting) instead of a look-alike.
 *
 * MOTION: only the underline morphs (shared `layoutId`, so it is a transform),
 * and `MotionConfig reducedMotion="user"` collapses it when asked.
 */
import { motion, MotionConfig } from "framer-motion";
import TrackList from "@/components/track/TrackList";
import Artwork from "@/components/track/Artwork";
import { Text } from "@/components/ui/Highlight";
import { ArrowRight } from "@/components/ui/icons";
import { cn } from "@/components/track/cn";
import type { Track } from "@/lib/types";
import type { AlbumGroup, ArtistGroup } from "@/lib/client/searchGroups";

/** The one selector shared by the category chips and the tabs. */
export type SearchScope = "all" | "songs" | "artists" | "albums" | "playlists";

/** A library playlist, shaped like the other groups so one row renders all four. */
export interface PlaylistGroup {
  id: string;
  name: string;
  tracks: Track[];
}

export interface SearchGroups {
  songs: Track[];
  artists: ArtistGroup[];
  albums: AlbumGroup[];
  playlists: PlaylistGroup[];
}

/** Rows a card shows before "View all" is needed. */
const PREVIEW_ROWS = 5;

/** Tab order and labels. "all" is the overview, the rest are single groups. */
const TABS: readonly [SearchScope, string][] = [
  ["all", "All Results"],
  ["songs", "Songs"],
  ["artists", "Artists"],
  ["albums", "Albums"],
  ["playlists", "Playlists"],
];

/** 214 -> "3:34". Same rule as TrackRow, kept local so that file stays untouched. */
function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** How many rows a group has — drives tab availability and the card counts. */
function groupCount(groups: SearchGroups, scope: Exclude<SearchScope, "all">): number {
  if (scope === "songs") return groups.songs.length;
  if (scope === "artists") return groups.artists.length;
  if (scope === "albums") return groups.albums.length;
  return groups.playlists.length;
}

/**
 * One row: artwork, primary/secondary label, right-aligned meta, whole row
 * tappable. The accessible name is spelled out because the visible text is
 * truncated — a screen reader must never read a clipped title as the real one.
 */
function MediaRow({
  art,
  primary,
  secondary,
  meta,
  label,
  onClick,
}: {
  art: Pick<Track, "artwork" | "title" | "artist">;
  primary: string;
  secondary?: string;
  meta?: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        "flex h-11 w-full min-w-0 items-center gap-3 rounded-xl px-1.5 text-left",
        "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.99]",
      )}
    >
      <Artwork track={art} size="w-9 h-9" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-text">
          <Text text={primary} />
        </span>
        {secondary && (
          <span className="block truncate text-xs text-muted">
            <Text text={secondary} />
          </span>
        )}
      </span>
      {meta && <span className="shrink-0 text-xs tabular-nums text-muted">{meta}</span>}
    </button>
  );
}
/** One card of the overview: heading with its count, "View all", then its rows. */
function SectionCard({
  title,
  count,
  onExpand,
  children,
}: {
  title: string;
  count: number;
  onExpand: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-2xl border border-border bg-surface/60 p-3">
      <header className="flex h-11 items-center justify-between gap-2 px-1.5">
        <h3 className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold tracking-tight text-text">
          <span className="truncate">{title}</span>
          <span className="shrink-0 text-xs font-normal tabular-nums text-muted">{count}</span>
        </h3>
        <button
          type="button"
          onClick={onExpand}
          className={cn(
            "flex h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted",
            "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2 hover:text-text",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.97]",
          )}
        >
          View all
          <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </button>
      </header>
      <div className="mt-1 flex flex-col gap-0.5">{children}</div>
    </section>
  );
}

/**
 * The tab row. A group with no rows is not offered: a tab that would open an
 * empty list is a dead control, and the reference's five tabs are only five
 * because that mock has data behind all five.
 */
function TabRow({
  groups,
  scope,
  onScope,
  caption,
}: {
  groups: SearchGroups;
  scope: SearchScope;
  onScope: (next: SearchScope) => void;
  caption?: string;
}) {
  return (
    <div
      className="sonic-edge-fade relative flex flex-nowrap items-end gap-1 overflow-x-auto border-b border-border pr-4"
      role="group"
      aria-label="Result sections"
    >
      {TABS.map(([id, label]) => {
        const active = id === scope;
        const count = id === "all" ? null : groupCount(groups, id);
        return (
          <button
            key={id}
            type="button"
            onClick={() => onScope(id)}
            aria-current={active ? "true" : undefined}
            className={cn(
              "relative flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap px-3 text-sm",
              "transition-colors duration-[var(--dur-micro)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
              active ? "font-semibold text-text" : "font-medium text-muted hover:text-text",
            )}
          >
            <span>{label}</span>
            {count !== null && (
              <span className="text-[11px] font-normal tabular-nums text-muted">
                {count}
              </span>
            )}
            {active && (
              <motion.span
                layoutId="search-tab-line"
                className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent"
                transition={{ type: "spring", stiffness: 420, damping: 34, mass: 0.7 }}
              />
            )}
          </button>
        );
      })}
      {caption && (
        <span
          title={caption}
          className="ml-auto hidden min-w-0 shrink truncate pb-3 pr-1 text-right text-xs text-muted sm:block"
        >
          {caption}
        </span>
      )}
    </div>
  );
}
/** What a row does when it is tapped. Three kinds, one per data shape. */
interface RowHandlers {
  /** Songs: seed the queue from this row. */
  onPlayTrack: (track: Track, index: number) => void;
  /** Playlists: queue that playlist's own tracks. */
  onPlayQueue: (tracks: Track[], index: number) => void;
  /** Artists/Albums: search the name through the page's real pipeline. */
  onSearch: (term: string) => void;
}

/**
 * The rows of one group. Shared by the overview card (capped at `PREVIEW_ROWS`)
 * and the expanded list (uncapped), so a row can never look or behave
 * differently between the two views of the same data.
 *
 * Artists and albums SEARCH rather than play: a group is not a track, so there
 * is nothing honest to hand the player, and running the name as a query is the
 * same request path the user could have typed.
 */
function GroupRows({
  groups,
  scope,
  limit,
  onPlayTrack,
  onPlayQueue,
  onSearch,
}: {
  groups: SearchGroups;
  scope: Exclude<SearchScope, "all">;
  limit?: number;
} & RowHandlers) {
  if (scope === "songs") {
    return groups.songs.slice(0, limit).map((track, index) => (
      <MediaRow
        key={track.id}
        art={track}
        primary={track.title}
        secondary={track.artist}
        meta={formatDuration(track.duration)}
        label={`Play ${track.title} by ${track.artist}`}
        onClick={() => onPlayTrack(track, index)}
      />
    ));
  }
  if (scope === "artists") {
    return groups.artists.slice(0, limit).map((group) => (
      <MediaRow
        key={group.name}
        art={group.sample}
        primary={group.name}
        secondary={`${group.tracks.length} song${group.tracks.length === 1 ? "" : "s"} in these results`}
        label={`Search for ${group.name}`}
        onClick={() => onSearch(group.name)}
      />
    ));
  }
  if (scope === "albums") {
    return groups.albums.slice(0, limit).map((group) => (
      <MediaRow
        key={`${group.artist}::${group.name}`}
        art={group.sample}
        primary={group.name}
        secondary={group.artist}
        meta={`${group.tracks.length} song${group.tracks.length === 1 ? "" : "s"}`}
        label={`Search for the album ${group.name} by ${group.artist}`}
        onClick={() => onSearch(group.name)}
      />
    ));
  }
  return groups.playlists.slice(0, limit).map((group, index) => (
    <MediaRow
      key={group.id}
      // An empty playlist has no cover to borrow, so Artwork falls back to the
      // gradient initials of its own name.
      art={group.tracks[0] ?? { artwork: "", title: group.name, artist: group.name }}
      primary={group.name}
      secondary={`${group.tracks.length} song${group.tracks.length === 1 ? "" : "s"}`}
      label={group.tracks.length ? `Play your playlist ${group.name}` : `Open playlist ${group.name}`}
      onClick={() => onPlayQueue(group.tracks, index)}
    />
  ));
}
export default function SearchSections({
  groups,
  scope,
  onScope,
  caption,
  handlers,
}: {
  groups: SearchGroups;
  scope: SearchScope;
  onScope: (next: SearchScope) => void;
  /** Right-aligned note beside the tabs: what the current data actually is. */
  caption?: string;
  handlers: RowHandlers;
}) {
  const hasSongs = groups.songs.length > 0;
  const activeScope: SearchScope = scope;
  const cards: Exclude<SearchScope, "all">[] = ["songs", "artists", "albums", "playlists"];

  return (
    <MotionConfig reducedMotion="user">
      <TabRow groups={groups} scope={activeScope} onScope={onScope} caption={caption} />

      {activeScope === "all" && (
        <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {cards
            .filter((id) => groupCount(groups, id) > 0)
            .map((id) => {
              const label = TABS.find(([value]) => value === id)?.[1] ?? id;
              return (
                <SectionCard
                  key={id}
                  title={label}
                  count={groupCount(groups, id)}
                  onExpand={() => onScope(id)}
                >
                  <GroupRows groups={groups} scope={id} limit={PREVIEW_ROWS} {...handlers} />
                </SectionCard>
              );
            })}
        </div>
      )}

      {activeScope === "songs" &&
        (hasSongs ? (
          <div className="mt-3">
            <TrackList
              tracks={groups.songs}
              onPlay={handlers.onPlayTrack}
              layoutPrefix="search-songs"
            />
          </div>
        ) : (
          <p className="mt-3 rounded-xl border border-border bg-surface/50 px-4 py-6 text-center text-sm text-muted">
            No songs matched this search.
          </p>
        ))}

      {activeScope === "artists" &&
        (groups.artists.length > 0 ? (
          <div className="mt-3 grid gap-1 md:grid-cols-2">
            <GroupRows groups={groups} scope="artists" {...handlers} />
          </div>
        ) : (
          <p className="mt-3 rounded-xl border border-border bg-surface/50 px-4 py-6 text-center text-sm text-muted">
            No artists found in these results.
          </p>
        ))}

      {activeScope === "albums" &&
        (groups.albums.length > 0 ? (
          <div className="mt-3 grid gap-1 md:grid-cols-2">
            <GroupRows groups={groups} scope="albums" {...handlers} />
          </div>
        ) : (
          <p className="mt-3 rounded-xl border border-border bg-surface/50 px-4 py-6 text-center text-sm text-muted">
            No album metadata matched these results yet.
          </p>
        ))}

      {activeScope === "playlists" && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-muted">
            Showing matching playlists from your own library only.
          </p>
          {groups.playlists.length > 0 ? (
            <div className="grid gap-1 md:grid-cols-2">
              <GroupRows groups={groups} scope="playlists" {...handlers} />
            </div>
          ) : (
            <p className="rounded-xl border border-border bg-surface/50 px-4 py-6 text-center text-sm text-muted">
              None of your playlists match this search.
            </p>
          )}
        </div>
      )}
    </MotionConfig>
  );
}