"use client";

/**
 * DecodeStrip — shows only truthful playback info: the active source and the
 * real elapsed/total clock (`m:ss / m:ss`). No invented codec/rate/bitrate.
 */
import { useEffect, useRef } from "react";
import { usePageVisible } from "@/hooks/usePageVisible";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useActivePlaybackEngine } from "@/lib/client/playState";
import { readPosition } from "@/lib/client/useTrackPosition";
import { formatClock } from "@/lib/client/waveform";
import { cn } from "@/components/track/cn";

interface DecodeStripProps {
  /** Whether playback is an iTunes 30-second preview fallback. */
  isPreview: boolean;
  /** Track duration in seconds (for first paint). */
  duration: number;
  /** Current elapsed position in seconds (for first paint). */
  progress: number;
  playing: boolean;
  className?: string;
}

/** Formats real elapsed seconds and total duration as `m:ss / m:ss`. */
export function formatClockPair(elapsedSec: number, durationSec: number): string {
  const safeElapsed = Number.isFinite(elapsedSec) && elapsedSec > 0 ? elapsedSec : 0;
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const clampedElapsed = safeDuration > 0 ? Math.min(safeElapsed, safeDuration) : safeElapsed;
  return `${formatClock(clampedElapsed)} / ${safeDuration > 0 ? formatClock(safeDuration) : "--:--"}`;
}

export default function DecodeStrip({
  isPreview,
  duration,
  progress,
  playing,
  className,
}: DecodeStripProps) {
  const clockRef = useRef<HTMLSpanElement | null>(null);
  const pageVisible = usePageVisible();
  const reduced = usePrefersReducedMotion();
  const activeEngine = useActivePlaybackEngine();

  const sourceLabel = isPreview
    ? "iTunes 30s preview"
    : activeEngine === "youtube-iframe"
      ? "YouTube"
      : "Audio";

  useEffect(() => {
    const clock = clockRef.current;
    if (!clock) return;
    if (!playing || !pageVisible || reduced) return;

    let frame = 0;
    let lastText = "";
    const tick = () => {
      const pos = readPosition();
      const nextText = formatClockPair(pos.time, pos.duration > 0 ? pos.duration : duration);
      if (nextText !== lastText) {
        lastText = nextText;
        clock.textContent = nextText;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, pageVisible, reduced, duration]);

  return (
    <p
      aria-hidden
      className={cn(
        "mt-1.5 flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5",
        "font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted/80",
        className,
      )}
    >
      <span className="text-accent-2/90">{sourceLabel}</span>
      <span className="text-muted/40">·</span>
      <span ref={clockRef} className="tabular-nums text-text/70">
        {formatClockPair(progress, duration)}
      </span>
    </p>
  );
}
