"use client";

/**
 * RailLyrics — the in-rail, YT-Music-style lyrics overlay (Phase 8).
 *
 * THE IDEA: the album artwork lives in the Shell's left rail. When a track is
 * playing, the lyrics slide UP over that artwork, so the one surface that was
 * purely decorative becomes the place the words appear — without covering the
 * queue, without opening a sheet, and without the reader leaving the page.
 *
 * WHY IT IS AN OVERLAY AND NOT TABS: the rail keeps ONE box. The artwork is the
 * resting state and the lyrics are the raised state, so a transform + opacity
 * cross-fade reads as the cover being replaced by its own words rather than as
 * a panel swapping in. It is dismissible for the same reason — press the same
 * button and the cover comes back.
 *
 * WHAT IT SHOWS: the current line, the line around it, and the rest of the list
 * faintly scrollable. WHY a glance surface rather than a full karaoke scroller:
 * a 224px-wide rail cannot present a reading column. Full reading, seek-per-line
 * and follow mode stay in the FullPlayer pane, one tap away (the overlay's
 * footer is that tap).
 *
 * MOTION: only `transform` and `opacity`. The active line cross-fades on change
 * (keyed), the list scrolls with a transform on a `scrollIntoView` instead of an
 * animated scrollTop, and the overlay itself rises on open.
 *
 * REUSE, NOT DUPLICATION: lines come from the shared LyricsProvider — the same
 * request, cache and generation guard the FullPlayer pane uses — so the two
 * surfaces can never disagree, and opening this costs zero extra requests.
 */

import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { usePlayer } from "@/lib/client/PlayerContext";
import { usePlayerProgress } from "@/lib/client/progressStore";
import { useLyrics } from "@/lib/client/LyricsProvider";
import { activeIndexFor } from "@/components/lyrics/LyricsPanel";
import { DUR, EASE } from "@/lib/client/motion";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { cn } from "@/components/track/cn";

interface RailLyricsProps {
  /** Whether the overlay is raised (the artwork is covered). */
  open: boolean;
  /** Brings the cover back. Bound to the toggle and to the overlay's close. */
  onClose: () => void;
  /** Opens the full player, where the reading surface actually lives. */
  onOpenFull: () => void;
}

export default function RailLyrics({ open, onClose, onOpenFull }: RailLyricsProps) {
  // `next` is an EXISTING player action, reused verbatim: the footer below
  // offers "next track" rather than jumping back to seek 0, because the rail
  // shows the words, not the progress — there is nothing to restart.
  const { currentTrack, playing, nowPlayingOpen, next } = usePlayer();
  const progress = usePlayerProgress();
  const { synced, loading } = useLyrics();
  const reduced = usePrefersReducedMotion();
  // The list scroller, so the active line can be kept in view.
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  // The active row, for scrollIntoView. A ref, not a query, so the lookup never
  // races with a re-render.
  const activeRef = useRef<HTMLLIElement | null>(null);

  const lines = synced ?? [];
  const activeIndex = activeIndexFor(lines, progress);

  // Keep the sung line in view. `block:"center"` on a rail-height list swings
  // at most a couple of lines, so this reads as the text tracking the song
  // rather than as a scrollbar jumping. Skipped under reduced motion, where the
  // overlay shows a static window around the current line instead.
  useEffect(() => {
    if (!open || reduced || !playing) return;
    activeRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeIndex, open, reduced, playing]);

  // Nothing to draw without a track. The overlay is mounted only while a track
  // is loaded (Shell gates it), so this is a defensive guard, not a branch.
  if (!currentTrack) return null;

  // Already inside the full-screen player: its own lyrics pane owns the words,
  // so offering to "open" it again is noise. `md:` evidence: the rail itself
  // only exists on md+, so this branch can never fire on a phone where the
  // full player IS the only way to read lyrics.
  const embedded = nowPlayingOpen;

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 12 }}
          transition={{ duration: DUR.standard, ease: EASE.out }}
          className="absolute inset-0 z-10 flex flex-col overflow-hidden rounded-xl border border-border bg-surface/95 backdrop-blur-md"
        >
          {/* Header: what is playing, and the way back to the cover. */}
          <div className="flex shrink-0 items-start gap-1 border-b border-border/60 px-2 py-1.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[11px] font-semibold text-text" title={currentTrack.title}>
                {currentTrack.title}
              </p>
              <p className="truncate text-[10px] text-muted" title={currentTrack.artist}>
                {currentTrack.artist}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Hide lyrics"
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
            >
              <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>

          {/* The lines. ONE scroller; the active row is scrolled into view
              rather than the list being re-windowed, so the reader can scroll
              away and back without losing their place in the song. */}
          <div ref={scrollerRef} className="sonic-no-scrollbar min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {loading && lines.length === 0 ? (
              // Skeleton: three short bars whose width varies so the block
              // reads as text, not as a loading spinner in a lyrics costume.
              <div className="space-y-2" aria-busy="true" aria-label="Loading lyrics">
                <div className="sonic-shimmer h-2.5 w-full rounded-full bg-surface-2" />
                <div className="sonic-shimmer h-2.5 w-4/5 rounded-full bg-surface-2" />
                <div className="sonic-shimmer h-2.5 w-2/3 rounded-full bg-surface-2" />
              </div>
            ) : lines.length === 0 ? (
              <p className="px-1 py-2 text-[11px] leading-relaxed text-muted">
                No synced lyrics for this track.
              </p>
            ) : (
              <ol className="space-y-1">
                {lines.map((line, i) => {
                  const isActive = i === activeIndex;
                  const isPast = i < activeIndex;
                  return (
                    <li
                      key={`${line.timeMs}-${i}`}
                      ref={isActive ? activeRef : undefined}
                      // Past lines recede, future lines stay legible; the active
                      // line is the only one at full contrast and weight.
                      className={cn(
                        "rounded-md px-1.5 py-1 text-[12px] leading-snug transition-[color,opacity] duration-[var(--dur-micro)]",
                        {
                          "sonic-lyric-sung font-semibold text-accent": isActive,
                          "text-muted/50": isPast && !isActive,
                          "text-muted": !isActive && !isPast,
                        },
                      )}
                    >
                      {line.text || " "}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          {/* Footer: two honest exits instead of one that lies. While the full
              player is closed, "open the player" is true; when it is already
              open the label promised a no-op, so the row becomes the one useful
              transport action this rail can offer — next track. Both are real
              44px buttons (the row is `py-2` on `text-[10px]`, so the height
              comes from an explicit min-h-11). */}
          <div className="flex shrink-0 items-stretch border-t border-border/60">
            {!embedded && (
              <button
                type="button"
                onClick={onOpenFull}
                className="min-h-11 flex-1 px-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
              >
                Open player ↗
              </button>
            )}
            <button
              type="button"
              onClick={() => next()}
              aria-label="Next track"
              className={cn(
                "min-h-11 px-2 text-[10px] font-semibold uppercase tracking-[0.14em]",
                "transition-colors hover:bg-surface-2 hover:text-text",
                "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
                embedded ? "flex-1 text-center text-accent" : "text-muted",
              )}
            >
              Next →
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
