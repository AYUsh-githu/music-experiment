"use client";

/**
 * Bottom mini-player bar.
 *
 * WHY it renders only here (after children inside the provider): it always has
 * live access to the shared player context via usePlayer, and it mounts at the
 * bottom of the viewport regardless of the current route.
 *
 * Layout: fixed to the bottom, offset left 14rem on md+ to clear the desktop
 * sidebar (Shell's left rail is w-56). On mobile it sits above the bottom tab
 * bar, which Shell reserves space for via its pb-28 on <main>.
 *
 * Wave 1 additions:
 *  - Repeat/Shuffle live in an overflow "more" menu (per the audit placement).
 *  - Volume (mute + slider) lives on the desktop rail (md+) — a compact slider
 *    styled like the ProgressBar so the two controls feel like one system.
 */

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, MotionConfig } from "framer-motion";
import { usePlayer } from "@/lib/client/PlayerContext";
import { usePlayerProgress } from "@/lib/client/progressStore";
import Artwork from "@/components/track/Artwork";
import ProgressBar from "./ProgressBar";
import QueueFilmstrip from "./QueueFilmstrip";
import VolumeSlider from "./VolumeSlider";
import { DUR, EASE } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";
import { useArtworkThemeColor } from "@/lib/client/ArtworkTheme";
import {
  SkipBack,
  SkipForward,
  Play,
  Pause,
  Expand,
  Queue,
  MoreHorizontal,
  Shuffle,
  Repeat,
  RepeatOne,
  VolumeHigh,
  VolumeLow,
  VolumeMute,
} from "@/components/ui/icons";

interface MiniPlayerProps {
  /** Called by the queue button to lift the queue drawer open. */
  onOpenQueue: () => void;
  /** Whether the queue drawer is currently open — drives the button's aria-expanded. */
  drawerOpen: boolean;
}

/* ------------------------------ glyphs ------------------------------ */

/* All transport glyphs now come from the shared icon set (icons.tsx — the
   single source per frontend.md §1.1). Each wrapper just pins the size the
   mini bar expects; stroke geometry differs slightly from the old hand-written
   fill icons (visual change is accepted — that's the point of the swap). */
function RepeatIcon() {
  return <Repeat className="h-5 w-5" />;
}
function RepeatOneIcon() {
  return <RepeatOne className="h-5 w-5" />;
}
function ShuffleIcon() {
  return <Shuffle className="h-5 w-5" />;
}
function VolumeIcon({ muted, volume }: { muted: boolean; volume: number }) {
  if (muted || volume === 0) return <VolumeMute className="h-5 w-5" />;
  // Below the slider's audible low threshold the single-arc icon reads better.
  return volume < 0.5 ? <VolumeLow className="h-5 w-5" /> : <VolumeHigh className="h-5 w-5" />;
}

/** Label describing the current repeat mode, for aria + tooltips. */
function repeatLabel(mode: string): string {
  if (mode === "one") return "Repeat one";
  if (mode === "all") return "Repeat all";
  return "Repeat off";
}

export default function MiniPlayer({ onOpenQueue, drawerOpen }: MiniPlayerProps) {
  // The now-playing cover colour, for the track-change wash (Phase 6). Null
  // until extraction succeeds (and permanently null when the CDN refuses CORS),
  // which the wash handles by falling back to the brand accent.
  const artworkColor = useArtworkThemeColor();
  const {
    queue,
    currentIndex,
    playQueue,
    currentTrack,
    playing,
    duration,
    error,
    isPreview,
    repeat,
    shuffle,
    volume,
    muted,
    togglePlay,
    seek,
    prev,
    next,
    nowPlayingOpen,
    openPlayer,
    toggleRepeat,
    toggleShuffle,
    setVolume,
    toggleMute,
  } = usePlayer();
  const progress = usePlayerProgress();

  // Overflow "more" menu open state (repeat + shuffle live here).
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  // The ⋯ trigger — the element focus returns to when the menu closes.
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Close the overflow menu on outside click / Esc while open.
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: PointerEvent) => {
      if (moreRef.current && moreRef.current.contains(e.target as Node)) return;
      setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // Esc dismisses ONLY the menu: stop it here so it cannot also bubble to
      // the FullPlayer / queue focus trap and close the surface underneath.
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMoreOpen(false);
      // Return focus to the trigger: the menu's own controls just unmounted, so
      // focus would otherwise fall to <body> and the next Tab would restart the
      // page. Also keeps this menu parity with the shared track menu.
      moreTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    // Capture phase, so this runs before every window-level (bubble-phase)
    // Esc handler — the focus traps — and can stop the event reaching them.
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [moreOpen]);

  // Nothing loaded yet → render nothing.
  if (!currentTrack) return null;

  /** Jump to a queue slot (the strip's tiles). Named here so the JSX below stays
   *  a plain callback reference rather than a fresh closure per render. */
  const playQueueIndex = (index: number) => playQueue(queue, index);

  const isMuted = muted || volume === 0;

  return (
    <MotionConfig reducedMotion="user">
    {/* Mobile: 52px (Shell's tab bar) + the iOS home-indicator safe-area inset
        (frontend.md §1.4), so the player never sits in the gesture zone.
        Desktop has no tab bar, so bottom-0.

        HIDDEN WHILE NOW-PLAYING IS OPEN: the FullPlayer is a full-viewport
        overlay whose open/close morph starts from this bar's artwork, but the
        bar sat UNDER the overlay and stayed visible/clipped at its edge. It is
        driven by `nowPlayingOpen` (not a CSS-only rule) so it also leaves the
        a11y tree and the tab order while the overlay owns the screen.
        `pointer-events-auto` re-enables the pointer inside #sonic-player-root. */}
    <div
      className={cn(
        "sonic-glass sonic-glass-strong sonic-glass-edge pointer-events-auto fixed inset-x-0 z-30 md:bottom-0 md:left-56",
        // The bar's own height is published as --player-h by AppProviders, so
        // the offset to sit clear of the mobile tab bar is the only unknown here.
        "bottom-[calc(52px+env(safe-area-inset-bottom))]",
        // `hidden` (not opacity) so a clipped sliver can never show through.
        nowPlayingOpen && "hidden",
      )}
      // Reported height comes from this element's measured box; a fixed band
      // keeps track changes from resizing it (no layout shift).
      data-sonic-mini
    >
      {/* Track-change wash (Phase 6): a one-shot flash of the NEW artwork
          colour across the strip, keyed per track so it replays on every
          change. Absolutely positioned and pointer-events-none, so it sits
          under the content and blocks nothing; the keyframe is opacity-only and
          the class is `display: none` under reduced motion. Falls back to the
          accent when the cover colour could not be extracted. */}
      <span
        key={currentTrack.id}
        aria-hidden
        className="sonic-np-wash pointer-events-none absolute inset-0"
        style={{
          background: `linear-gradient(90deg, ${artworkColor ?? "var(--accent)"} 0%, transparent 70%)`,
        }}
      />
      {/* THREE ZONES in a FIXED 72px band (mobile) / 80px (md+).
          WHY a fixed height: the previous bar was a stack of flex rows whose
          height was the SUM of its tallest children, so it grew to ~460px and
          covered the page. A declared height makes the bar's footprint a
          constant the rest of the layout can rely on (`--player-h`), and makes
          "the art is 44px in a 44px slot" true by construction:
            - left:   44px art + title/artist (min-w-0 so it can actually shrink)
            - center: transport controls, vertically centred
            - right:  volume (md+), queue, expand
          The seek line is an absolutely positioned 1px rail on the TOP edge, so
          it adds zero height and cannot push the zone height around. */}
      <div className="mx-auto flex h-[72px] max-w-5xl items-center gap-2 px-2 md:h-20 md:gap-3 md:pl-6">
        {/* -------- left: artwork + metadata -------- */}
        {/* No shared `layoutId` here any more. The mini→full artwork morph was
            the cause of A2: framer's layout projection kept a stale, mis-scaled
            target box and rendered this 44px tile at 480×360. A morph that
            intermittently breaks the layout is worse than no morph, so the
            surfaces cross-fade independently (FullPlayer's entrance) instead. */}
        <div className="relative shrink-0">
          <Artwork track={currentTrack} size="h-11 w-11 rounded-md" eager />
        </div>

        {/* Title + artist. Always left-aligned and truncated cleanly so leading
            characters never clip across 390px–1440px+ viewports. */}
        <div className="min-w-0 flex-1 text-left sm:min-w-[150px]">
          <div className="flex min-w-0 items-center justify-start gap-1.5">
            <p
              className="min-w-0 flex-1 truncate text-left text-sm font-medium text-text"
              title={currentTrack.title}
            >
              {currentTrack.title}
            </p>
            {isPreview && (
              <span className="hidden shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-semibold lowercase leading-none text-muted sm:inline-block">
                Preview&nbsp;(30s)
              </span>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <p className="min-w-0 flex-1 truncate text-left text-xs text-muted" title={currentTrack.artist}>
              {currentTrack.artist}
            </p>
            {isPreview && (
              <span className="shrink-0 rounded bg-surface-2 px-1 py-0.5 text-[9px] font-semibold leading-none text-muted sm:hidden">
                30s
              </span>
            )}
          </div>
        </div>

        {/* -------- up next: real covers for the next few tracks -------- */}
        {/* Placed between the metadata and the transport so it reads as "here is
            what follows". Self-hides when nothing is queued; hidden below `sm`
            where the bar has no room and the queue badge already says how many
            are waiting. */}
        <QueueFilmstrip
          queue={queue}
          currentIndex={currentIndex}
          onPlayIndex={playQueueIndex}
          className="mr-1"
        />

        {/* -------- center: transport -------- */}
        {/* shrink-0 + a stable gap so the row never reflows on a glyph swap.
            Every target is h-11 (44px) or larger. */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={prev}
            aria-label="Previous track"
            className="hidden h-11 w-11 place-items-center rounded-full text-muted transition-[color,transform] active:scale-[0.96] hover:bg-surface-2 hover:text-text sm:grid"
          >
            <SkipBack className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={togglePlay}
            // See PLAY_PAUSE_ATTR: this is the player's play/pause control, so
            // the global Space shortcut stands down here only.
            data-sonic-playpause=""
            aria-label={playing ? "Pause" : "Play"}
            className="grid h-12 w-12 place-items-center rounded-full bg-accent text-on-accent transition-transform active:scale-[0.96] hover:scale-105"
          >
            {/* mode="wait" keeps the box identical while the glyphs cross-fade,
                so the row never shifts. */}
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={playing ? "pause" : "play"}
                initial={{ opacity: 0, scale: 0.75 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.75 }}
                transition={{ duration: DUR.instant, ease: EASE.out }}
                className="grid place-items-center"
              >
                {playing ? <Pause className="h-6 w-6" /> : <Play className="h-6 w-6" />}
              </motion.span>
            </AnimatePresence>
          </button>
          <button
            type="button"
            onClick={next}
            aria-label="Next track"
            className="grid h-11 w-11 place-items-center rounded-full text-muted transition-[color,transform] active:scale-[0.96] hover:bg-surface-2 hover:text-text"
          >
            <SkipForward className="h-5 w-5" />
          </button>
        </div>

        {/* -------- right: volume, queue, expand -------- */}
        <div className="flex shrink-0 items-center gap-0.5">
          {/* Desktop shuffle + repeat, directly in the bar on xl+ where there is
              room; narrower layouts reach them through the overflow menu. */}
          <div className="hidden items-center gap-0.5 xl:flex">
            <button
              type="button"
              onClick={toggleShuffle}
              aria-pressed={shuffle}
              aria-label={shuffle ? "Shuffle on" : "Shuffle off"}
              title={shuffle ? "Shuffle on" : "Shuffle off"}
              className={cn(
                "relative grid h-11 w-11 place-items-center rounded-full transition-[color,transform] active:scale-[0.96] hover:bg-surface-2",
                shuffle ? "text-accent" : "text-muted hover:text-text",
              )}
            >
              <ShuffleIcon />
              <AnimatePresence initial={false}>
                {shuffle && (
                  <motion.span
                    key="mini-shuffle-dot"
                    initial={{ opacity: 0, scale: 0.5 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.5 }}
                    transition={{ duration: DUR.instant, ease: EASE.out }}
                    className="absolute bottom-1 h-1 w-1 rounded-full bg-accent"
                    aria-hidden
                  />
                )}
              </AnimatePresence>
            </button>
            <button
              type="button"
              onClick={toggleRepeat}
              aria-pressed={repeat !== "off"}
              aria-label={repeatLabel(repeat)}
              title={repeatLabel(repeat)}
              className={cn(
                "relative grid h-11 w-11 place-items-center rounded-full transition-[color,transform] active:scale-[0.96] hover:bg-surface-2",
                repeat !== "off" ? "text-accent" : "text-muted hover:text-text",
              )}
            >
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={repeat === "one" ? "one" : "all"}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: DUR.instant, ease: EASE.out }}
                  className="grid place-items-center"
                >
                  {repeat === "one" ? <RepeatOneIcon /> : <RepeatIcon />}
                </motion.span>
              </AnimatePresence>
              {repeat === "all" && (
                <span className="absolute bottom-1 h-1 w-1 rounded-full bg-accent" aria-hidden />
              )}
              {repeat === "one" && (
                <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[9px] font-bold leading-none text-on-accent">
                  1
                </span>
              )}
            </button>
          </div>

          {/* Mute toggle: visible at ALL sizes (spec F10). The slider is md+. */}
          <button
            type="button"
            onClick={toggleMute}
            aria-label={isMuted ? "Unmute" : "Mute"}
            aria-pressed={isMuted}
            className={cn(
              "grid h-11 w-11 shrink-0 place-items-center rounded-full",
              "transition-[color,transform] active:scale-[0.96] hover:bg-surface-2",
              "hidden sm:grid",
              isMuted ? "text-accent" : "text-muted hover:text-text",
            )}
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={isMuted ? "muted" : "unmuted"}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: DUR.instant, ease: EASE.out }}
                className="grid place-items-center"
              >
                <VolumeIcon muted={isMuted} volume={volume} />
              </motion.span>
            </AnimatePresence>
          </button>
          <VolumeSlider
            volume={isMuted ? 0 : volume}
            onChange={setVolume}
            className="hidden w-24 xl:flex"
          />

          <button
            type="button"
            onClick={onOpenQueue}
            aria-label="Open queue"
            aria-expanded={drawerOpen}
            className="relative hidden h-11 w-11 place-items-center rounded-full text-muted transition-[color,transform] active:scale-[0.96] hover:bg-surface-2 hover:text-text sm:grid"
          >
            <Queue className="h-5 w-5" />
            {queue.length > 1 && (
              <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-none text-on-accent">
                {queue.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={openPlayer}
            aria-label="Open now playing"
            aria-expanded={nowPlayingOpen}
            className="grid h-11 w-11 place-items-center rounded-full text-muted transition-[color,transform] active:scale-[0.96] hover:bg-surface-2 hover:text-text"
          >
            <Expand className="h-5 w-5" />
          </button>

          {/* Overflow "more" menu — repeat + shuffle + mobile queue for widths where direct
              controls above are hidden. role=menuitemcheckbox semantics kept. */}
          <div ref={moreRef} className="relative xl:hidden">
            <button
              ref={moreTriggerRef}
              type="button"
              onClick={() => setMoreOpen((o) => !o)}
              aria-label="More playback options"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              className="grid h-11 w-11 place-items-center rounded-full text-muted transition-[color,transform] active:scale-[0.96] hover:bg-surface-2 hover:text-text"
            >
              <MoreHorizontal className="h-5 w-5" />
            </button>

            {moreOpen && (
              <div
                role="menu"
                aria-label="Playback options"
                className="absolute bottom-full right-0 z-40 mb-2 w-52 rounded-xl border border-border bg-surface py-1.5 shadow-[var(--shadow-elev-4)]"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    onOpenQueue();
                  }}
                  className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm text-text transition-colors hover:bg-surface-2 sm:hidden"
                >
                  <Queue className="h-5 w-5" /> Queue
                  {queue.length > 1 && (
                    <span className="ml-auto rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                      {queue.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={repeat !== "off"}
                  // The name carries the CURRENT mode so a screen reader can tell
                  // repeat-one from repeat-all.
                  aria-label={repeatLabel(repeat)}
                  title={repeatLabel(repeat)}
                  onClick={toggleRepeat}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2",
                    repeat !== "off" ? "text-accent" : "text-text",
                  )}
                >
                  <span className="relative">
                    {repeat === "one" ? <RepeatOneIcon /> : <RepeatIcon />}
                    {repeat === "one" && (
                      <span
                        aria-hidden
                        className="absolute -right-1.5 -top-1.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-accent px-0.5 text-[8px] font-bold leading-none text-on-accent"
                      >
                        1
                      </span>
                    )}
                  </span>
                  Repeat
                  {repeat === "one" && (
                    <span className="ml-auto text-[10px] text-muted" aria-hidden>
                      one
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={shuffle}
                  aria-label={shuffle ? "Shuffle on" : "Shuffle off"}
                  title={shuffle ? "Shuffle on" : "Shuffle off"}
                  onClick={toggleShuffle}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2",
                    shuffle ? "text-accent" : "text-text",
                  )}
                >
                  <ShuffleIcon /> Shuffle
                  {shuffle && (
                    <span className="ml-auto text-accent-2" aria-hidden>
                      ●
                    </span>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Slim seek line: pinned to the bar's BOTTOM edge so the rail reads as the
          bar's baseline and costs no layout height.
          WHY bottom and not top, and WHY `h-11` is pulled up into an overhang:
          the compact slider is itself a 44px-tall interactive div (the WCAG
          touch target). Anchored at the top it covered the entire zone row — a
          hit-test at the transport buttons returned the "Seek" slider, so every
          click on the bar (including "Open now playing") was swallowed by a seek.
          Here the slider is moved down by half its height so only a 22px band
          overhangs into the bar, and the 44px target is fully preserved. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 px-2 md:px-6">
        <div className="pointer-events-auto relative top-[22px]">
          <ProgressBar progress={progress} duration={duration} onSeek={seek} variant="compact" />
        </div>
      </div>

      {/* Transient error banner (e.g. stream unavailable, retrying another source). */}
      {error && (
        <div
          role="status"
          className="border-t border-border bg-surface-2 px-4 py-1.5 text-center text-xs text-accent-2"
        >
          {error}
        </div>
      )}
    </div>
    </MotionConfig>
  );
}
