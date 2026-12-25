"use client";

/**
 * Persistent YouTube IFrame Player mount host.
 *
 * YouTube embed compliance invariants:
 *  - Minimum rendered viewport of 200×200px (never `display: none` or
 *    `visibility: hidden`).
 *  - Mounted once inside `AppProviders` so route changes and Now Playing
 *    open/close toggles never tear down or reload the active `YT.Player`.
 *  - Visually integrated into Sonic's dark/glass card system with a compact
 *    header pill that jumps to Now Playing when tapped.
 */
import { useEffect, useRef } from "react";
import { usePlayer } from "@/lib/client/PlayerContext";
import {
  ensureYouTubePlayerReady,
  YOUTUBE_IFRAME_HOST_ID,
} from "@/lib/client/youtubeIframe";
import { cn } from "@/components/track/cn";

export default function YouTubeIframeHost() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const { activeEngine, currentTrack, nowPlayingOpen, openPlayer, playing } = usePlayer();

  const isActiveYouTube = activeEngine === "youtube-iframe" && Boolean(currentTrack);

  // Pre-warm the YouTube IFrame API once on client mount so first play is fast.
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    void ensureYouTubePlayerReady(el);
  }, []);

  return (
    <aside
      aria-label="YouTube video player"
      className={cn(
        "fixed z-40 overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl",
        "transition-transform duration-[var(--dur-standard)]",
        isActiveYouTube
          ? "right-3 sm:right-5 pointer-events-auto"
          : "right-3 sm:right-5 pointer-events-none",
      )}
      style={{
        bottom: nowPlayingOpen
          ? "1.25rem"
          : "calc(var(--player-h, 76px) + 0.75rem)",
        // Always keep >= 200x200px rendered in the DOM (never display:none or visibility:hidden).
        width: "224px",
        // Keep the YouTube iframe container visible when active; slide subtly off-edge when idle on html-audio.
        transform: isActiveYouTube ? "translateX(0)" : "translateX(calc(100% + 2rem))",
      }}
    >
      {isActiveYouTube && (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-2/80 px-2.5 py-1.5 backdrop-blur">
          <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted">
            <span
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                playing ? "bg-accent" : "bg-muted/60",
              )}
              aria-hidden
            />
            <span className="truncate">YouTube</span>
          </span>
          {!nowPlayingOpen && (
            <button
              type="button"
              onClick={openPlayer}
              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold text-accent hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            >
              Now Playing
            </button>
          )}
        </div>
      )}
      <div
        id={YOUTUBE_IFRAME_HOST_ID}
        ref={hostRef}
        style={{ width: "224px", height: "200px" }}
        className="bg-black"
      />
    </aside>
  );
}
