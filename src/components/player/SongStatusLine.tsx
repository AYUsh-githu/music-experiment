"use client";

/**
 * SongStatusLine — the line under the title that says what KIND of record this
 * is: who made it, which album it came from, and roughly how long it is.
 *
 * WHY: the now-playing view had a large cover, a title, a decode read-out and a
 * lyrics pane, and nothing that placed the track as an artefact. The data was
 * already in the Track object the player holds (`album`, `duration`) — fields
 * the big surface ignored entirely.
 *
 * HONESTY RULE: every value here comes from `Track` as delivered. There is no
 * genre, no label, no chart position, no play count and NO YEAR — `Track` has no
 * year field, and inventing one (or scraping a plausible-looking 4-digit number
 * out of the album string) would make this component a liar. The same rule keeps
 * the decode strip from claiming a preview is lossless.
 *
 * WHY the label/artist pair reads album-first on the wide layout: at the size
 * this row renders, the album is the fact a listener is least likely to already
 * know from the cover.
 *
 * MOTION: the row cross-fades with a 4px offset on track change
 * (`AnimatePresence mode="wait"`, instant token). Nothing animates at rest, so a
 * paused player is a completely still surface.
 */

import { AnimatePresence, motion } from "framer-motion";
import { DUR, EASE } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";

interface SongStatusLineProps {
  /** Track identity, so the cross-fade replays per song. */
  trackId: string;
  artist: string;
  album?: string;
  /** Seconds; the same value the decode strip's clock is derived from. */
  duration: number;
  className?: string;
}

/** One atom of the row. `whitespace-nowrap` so a hyphenated album name cannot
 *  break mid-token inside the single line. */
function Detail({ children }: { children: React.ReactNode }) {
  return <span className="whitespace-nowrap">{children}</span>;
}

/** The separator dot. Rendered as its own element so it never becomes part of a
 *  detail's text (which would affect the accessible string if this were exposed). */
function Dot() {
  return (
    <span className="shrink-0 text-border" aria-hidden>
      ·
    </span>
  );
}

export default function SongStatusLine({
  trackId,
  artist,
  album,
  duration,
  className,
}: SongStatusLineProps) {
  // Rounded minutes. The exact length is already on the scrubber's clock, so
  // repeating it to the second would be noise; "~4 min" is the shape fact.
  const minutes = Number.isFinite(duration) && duration > 0 ? Math.max(1, Math.round(duration / 60)) : 0;

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.p
        key={trackId}
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -4 }}
        transition={{ duration: DUR.instant, ease: EASE.out }}
        className={cn(
          // ONE line that degrades by clipping its tail, never by wrapping: a
          // second line here would push the transport row down on mobile.
          "flex w-full min-w-0 items-center justify-center gap-x-2 overflow-hidden",
          "text-[11px] leading-none text-muted",
          className,
        )}
        // The row restates the title/artist block the page already announces;
        // being decoration-grade metadata, it is not read a second time.
        aria-hidden
      >
        <Detail>{artist}</Detail>
        {album && (
          <>
            <Dot />
            <Detail>{album}</Detail>
          </>
        )}
        {minutes > 0 && (
          <>
            <Dot />
            <Detail>~{minutes} min</Detail>
          </>
        )}
      </motion.p>
    </AnimatePresence>
  );
}
