"use client";

/**
 * LibraryGroups — Albums and Artists, the two sections that do not exist as
 * stores. They are GROUPED from the same saved-plus-played pool the All Songs
 * table lists (see `searchGroups`), so a card here is only as real as the tracks
 * behind it, and its count is a count of those tracks.
 *
 * A card plays its whole group: tapping an album queues the saved tracks that
 * carry that album, tapping an artist queues the saved tracks by that artist.
 * That is the honest action for a group — there is no album or artist endpoint to
 * ask for "everything", so the card promises exactly what it can deliver, and it
 * is disabled with the reason when the group is empty.
 *
 * Covers are the group's representative track artwork through `Artwork`, which
 * already owns the "no cover / broken cover" fallback (gradient + initials), so
 * a card can never show a broken image.
 */
import { motion } from "framer-motion";
import type { Track } from "@/lib/types";
import Artwork from "@/components/track/Artwork";
import { Play } from "@/components/ui/icons";
import { revealTransition } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";

export interface LibraryGroup {
  key: string;
  name: string;
  /** Who or what the group is seconded to — artist for an album, count for an artist. */
  subtitle: string;
  /** Right-aligned figure, e.g. "7 songs". */
  meta: string;
  art: Pick<Track, "artwork" | "title" | "artist">;
  tracks: Track[];
}

export default function LibraryGroups({
  title,
  groups,
  canHover,
  onPlay,
  emptyNote,
}: {
  title: string;
  groups: LibraryGroup[];
  canHover: boolean;
  onPlay: (group: LibraryGroup) => void;
  /** Shown instead of the grid, when grouping produced nothing. */
  emptyNote: string;
}) {
  if (groups.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
        {emptyNote}
      </p>
    );
  }

  return (
    <section aria-label={title} className="min-w-0">
      <h2 className="text-base font-semibold tracking-tight text-text">
        {title}
      </h2>
      <div
        className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3"
        role="list"
      >
        {groups.map((group, index) => (
          <motion.div
            key={group.key}
            role="listitem"
            className="min-w-0"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={revealTransition(index)}
          >
            <button
              type="button"
              onClick={() => onPlay(group)}
              disabled={group.tracks.length === 0}
              aria-label={`Play ${group.name} — ${group.meta}`}
              title={
                group.tracks.length === 0
                  ? "Nothing in your library carries this yet"
                  : `Play these ${group.meta}`
              }
              className={cn(
                "group block w-full rounded-xl border border-border bg-surface p-2.5 text-left",
                "transition-transform duration-[var(--dur-standard)] ease-out active:scale-[0.98]",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
                canHover && group.tracks.length > 0 && "hover:-translate-y-0.5",
                "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0",
              )}
            >
              <span className="relative block w-full overflow-hidden rounded-lg">
                <Artwork track={group.art} size="w-full aspect-square" />
                {canHover && group.tracks.length > 0 && (
                  <span
                    aria-hidden
                    className={cn(
                      "pointer-events-none absolute bottom-1.5 right-1.5 grid h-9 w-9 place-items-center rounded-full bg-accent text-on-accent shadow-lg",
                      "scale-75 opacity-0 transition-[opacity,transform] duration-[var(--dur-standard)] ease-out",
                      "group-hover:scale-100 group-hover:opacity-100",
                    )}
                  >
                    <Play className="ml-0.5 h-3.5 w-3.5" aria-hidden />
                  </span>
                )}
              </span>
              <span
                className="mt-2 block truncate text-sm font-medium text-text"
                title={group.name}
              >
                {group.name}
              </span>
              <span className="flex items-baseline justify-between gap-2">
                <span
                  className="min-w-0 truncate text-xs text-muted"
                  title={group.subtitle}
                >
                  {group.subtitle}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-muted">
                  {group.meta}
                </span>
              </span>
            </button>
          </motion.div>
        ))}
      </div>
    </section>
  );
}
