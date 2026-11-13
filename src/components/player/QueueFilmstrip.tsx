"use client";

/**
 * QueueFilmstrip — real cover art for the next few tracks, in the mini bar.
 *
 * WHY: the mini player showed ONE cover (what is playing) and a number badge on
 * the queue button. The "what comes next" half of a queue is invisible until you
 * open the drawer, so a listener had no way to see that a favourite was six
 * seconds away, or that the queue was about to end. A strip of the next few
 * covers answers that at a glance, in the one fixed surface that is always on
 * screen.
 *
 * WHY ARROW KEYS: each tile is a real "play this one next" control, but a row of
 * 20px squares is not a reasonable pointer target on a 1280px screen. The row is
 * therefore a small roving tab stop — one slot in the tab order, arrows between
 * tiles — so it is a single, deliberate keyboard stop rather than five or eight.
 *
 * NOTHING HERE FETCHES: the artwork is the URL already present on each Track in
 * the queue, and the covers are 20px, so the browser reuses the same cached
 * images the shelf above has already loaded.
 *
 * HIDDEN WHEN IT WOULD LIE: with no track after the current one (end of the
 * queue, nothing queued) the strip renders nothing at all rather than an empty
 * frame. It is also hidden below `sm`, where the bar has no horizontal room to
 * spare and the queue button's badge already carries the count.
 */

import { useRef } from "react";
import type { Track } from "@/lib/types";
import { cn } from "@/components/track/cn";

/** How many upcoming covers to show. Four is what fits between the title and the
 *  transport row at the smallest width the strip is visible at. */
const MAX_TILES = 4;

interface QueueFilmstripProps {
  /** The queue, in order. */
  queue: Track[];
  /** Index of the currently playing track (-1 when nothing is loaded). */
  currentIndex: number;
  /** Jump the playback position to a queue index (the same action the drawer's
   *  rows use, so there is one implementation of "play this queued track"). */
  onPlayIndex: (index: number) => void;
  className?: string;
}

export default function QueueFilmstrip({
  queue,
  currentIndex,
  onPlayIndex,
  className,
}: QueueFilmstripProps) {
  // One roving tab stop for the whole strip: the tiles are cells inside a
  // toolbar-like group rather than independent stops.
  const rowRef = useRef<HTMLDivElement | null>(null);

  // Slice from AFTER the current index, wrapping is NOT done: the strip is a
  // look-ahead, and showing the tracks that will repeat later (repeat-all) would
  // misrepresent what happens next.
  const upcoming = queue.slice(currentIndex + 1, currentIndex + 1 + MAX_TILES);
  if (upcoming.length === 0) return null;

  /** Arrow keys move focus between tiles; Home/End jump to the ends. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
    const tiles = Array.from(
      rowRef.current?.querySelectorAll<HTMLElement>("[data-strip-tile]") ?? [],
    );
    if (tiles.length === 0) return;
    e.preventDefault();
    const at = tiles.indexOf(document.activeElement as HTMLElement);
    let next = at;
    if (e.key === "ArrowRight") next = at < 0 ? 0 : (at + 1) % tiles.length;
    else if (e.key === "ArrowLeft") next = at < 0 ? tiles.length - 1 : (at - 1 + tiles.length) % tiles.length;
    else if (e.key === "Home") next = 0;
    else next = tiles.length - 1;
    tiles[next]?.focus();
  };

  return (
    <div
      ref={rowRef}
      role="group"
      aria-label={`Up next: ${upcoming.length} of ${queue.length - currentIndex - 1} track${
        queue.length - currentIndex - 1 === 1 ? "" : "s"
      }`}
      onKeyDown={onKeyDown}
      className={cn("hidden shrink-0 items-center gap-1 sm:flex", className)}
    >
      {upcoming.map((track, i) => {
        // Queue positions are stable only for this render; the key pairs the
        // track id with its slot so a reorder animates as a move, not a swap.
        const index = currentIndex + 1 + i;
        return (
          <button
            key={`${track.id}:${index}`}
            type="button"
            data-strip-tile={index}
            // One stop for the group; the first tile is the entry point.
            tabIndex={i === 0 ? 0 : -1}
            onClick={() => onPlayIndex(index)}
            aria-label={`Play ${track.title} by ${track.artist} next in queue`}
            title={`${track.title} — ${track.artist}`}
            className={cn(
              // 20px of art inside a 24px hover ring: the visual is small on
              // purpose, the RING is what the pointer gets hold of.
              "sonic-strip-tile grid h-6 w-6 shrink-0 place-items-center rounded-[5px]",
              "ring-1 ring-transparent transition-[transform,box-shadow] duration-[var(--dur-micro)]",
              "hover:z-10 hover:scale-110 hover:ring-accent/70",
              "focus-visible:z-10 focus-visible:scale-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-2",
            )}
            // The next-up tile is the one that will actually play, so it leads.
            style={{ animationDelay: `${i * 40}ms` }}
          >
            {track.artwork ? (
              // eslint-disable-next-line @next/next/no-img-element -- 20px queue tile; a plain img reuses the cached artwork URL and avoids the optimizer
              <img
                src={track.artwork}
                alt=""
                aria-hidden
                draggable={false}
                loading="lazy"
                decoding="async"
                className="h-full w-full rounded-[4px] object-cover"
              />
            ) : (
              <span
                aria-hidden
                className="grid h-full w-full place-items-center rounded-[4px] bg-surface-2 text-[9px] text-muted"
              >
                ♪
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
