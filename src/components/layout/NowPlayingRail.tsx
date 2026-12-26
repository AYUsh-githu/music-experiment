"use client";

/**
 * NowPlayingRail — the desktop sidebar's album-art card, and the home of the
 * in-rail lyrics overlay (Phase 8).
 *
 * WHY THIS EXISTS: the sidebar had navigation and a disclaimer, and then a large
 * empty column. Meanwhile the app's one piece of album art lived in the mini
 * player at the bottom of the screen, disconnected from everything. A compact
 * cover here gives the rail a living anchor, and — the real point — gives the
 * lyrics somewhere to live that is NOT a modal: the YT-Music behaviour of the
 * words appearing where the art was, without covering the song list.
 *
 * LAYER RULE (from the repo's own audit): the Shell sits ABOVE PlayerProvider,
 * so this must never call usePlayer(). It reads the published now-playing
 * summary through the one-way external store instead — the same mechanism the
 * brand mark already uses for its play state.
 *
 * MOTION: the lyrics overlay is a transform+opacity rise (RailLyrics owns it).
 * The toggle is a plain icon swap. Nothing here animates on scroll, so the rail
 * costs nothing while the page moves.
 *
 * Never mounted on touch (the sidebar is `hidden md:flex`), so the hover-reveal
 * on the lyrics button needs no capability gate.
 */

import { useState } from "react";
import { useNowPlaying, usePlaybackMode } from "@/lib/client/playState";
import { useLyricsOptional } from "@/lib/client/LyricsProvider";
import RailLyrics from "@/components/layout/RailLyrics";
import { cn } from "@/components/track/cn";

export default function NowPlayingRail() {
  // Which track is loaded, if any. Null until the first play, which is why the
  // whole card is absent on a cold start rather than showing an empty frame.
  const nowPlaying = useNowPlaying();
  // The lyrics feed, read optionally: the rail must still render its cover if
  // it is ever mounted outside the provider (a story, a test). `synced` only
  // decides whether the toggle offers anything, never whether the cover draws.
  const lyrics = useLyricsOptional();
  // Repeat / shuffle, read from their own channel so flipping shuffle repaints
  // this caption and not the artwork beside it.
  const { repeat, shuffle } = usePlaybackMode();
  const [open, setOpen] = useState(false);

  if (!nowPlaying) return null;

  const hasLyrics = (lyrics?.synced?.length ?? 0) > 0;
  // "Shuffle · Repeat all" / "Shuffle" / "Repeat one" / null. Built from the
  // two flags so the wording lives in one place.
  const modeLabel = [
    shuffle ? "Shuffle" : null,
    repeat === "one" ? "Repeat one" : repeat === "all" ? "Repeat all" : null,
  ]
    .filter(Boolean)
    .join(" · ") || null;

  /** Ask the provider (inside AppProviders) to open the full player. A custom
   *  event keeps the dependency one-way: the Shell never imports the player,
   *  and the player never learns the Shell exists. */
  const openFull = () => {
    try {
      window.dispatchEvent(new CustomEvent("sonic:open-player"));
    } catch {
      /* a failed request degrades to "nothing happened", never to an error */
    }
  };

  return (
    <div className="px-3 pb-3">
      <div className="relative overflow-hidden rounded-xl border border-border bg-surface">
        {/* The cover. `aspect-square` keeps the card's height stable across
            every artwork, so the rail never reflows on a track change. */}
        <div className="relative aspect-square w-full">
          {nowPlaying.artwork ? (
            // eslint-disable-next-line @next/next/no-img-element -- rail cover; a plain img reuses the cached artwork URL
            <img
              src={nowPlaying.artwork}
              alt={`${nowPlaying.title} album art`}
              className="h-full w-full object-cover"
              draggable={false}
            />
          ) : (
            <div className="grid h-full w-full place-items-center bg-surface-2 text-2xl text-muted" aria-hidden>
              ♪
            </div>
          )}

          {/* Lyrics overlay. Only offered when the track actually HAS synced
              lines, so the button is never a dead end. */}
          {hasLyrics && (
            <RailLyrics
              open={open}
              onClose={() => setOpen(false)}
              onOpenFull={openFull}
            />
          )}
        </div>

        {/* Meta row: the toggle lives WITH the title so the two read as one
            unit, and the whole strip stays 44px tall for the target rule. */}
        <div className="flex items-center gap-1 px-2 py-1.5">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[11px] font-semibold text-text" title={nowPlaying.title}>
              {nowPlaying.title}
            </p>
            <p className="truncate text-[10px] text-muted" title={nowPlaying.artist}>
              {nowPlaying.artist}
            </p>
          </div>
          {hasLyrics && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-pressed={open}
              aria-label={open ? "Hide lyrics" : "Show lyrics"}
              title={open ? "Hide lyrics" : "Show lyrics"}
              className={cn(
                "grid h-8 w-8 shrink-0 place-items-center rounded-md transition-[background-color,color] duration-[var(--dur-micro)]",
                "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
                open ? "bg-accent/20 text-accent" : "text-muted hover:bg-surface-2 hover:text-text",
              )}
            >
              {/* A quotes glyph: the universal "words" mark, drawn inline so the
                  rail adds no icon-set entry for one button. */}
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden>
                <path d="M9.4 5.6c-3 1.5-4.9 4-4.9 7.5 0 3 1.7 5.3 4.1 5.3 2 0 3.5-1.5 3.5-3.4 0-1.9-1.3-3.3-3.1-3.3-.4 0-.9.1-1 .1.3-1.6 1.6-3.1 3.4-4.1l-2-2.1Zm9 0c-3 1.5-4.9 4-4.9 7.5 0 3 1.7 5.3 4.1 5.3 2 0 3.5-1.5 3.5-3.4 0-1.9-1.3-3.3-3.1-3.3-.4 0-.9.1-1 .1.3-1.6 1.6-3.1 3.4-4.1l-2-2.1Z" />
              </svg>
            </button>
          )}
        </div>

        {/* Mode caption (Phase 8.5). The rail is the one surface always on
            screen while browsing, so it is the cheapest place to answer "why
            did the album just change?" — a question the mini player cannot
            answer without opening its overflow menu. Rendered ONLY when a mode
            is actually on, so a default session keeps the card's original
            height; aria-hidden because the transport buttons already expose the
            same state as aria-pressed. */}
        {modeLabel && (
          <p aria-hidden className="px-2 pb-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-accent-2">
            {modeLabel}
          </p>
        )}
      </div>
    </div>
  );
}