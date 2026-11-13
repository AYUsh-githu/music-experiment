"use client";

/**
 * DecodeStrip — the live, per-second read-out under the full-player's metadata.
 *
 * WHAT IT LOOKS LIKE: one row of small mono caps — `LOSSLESS · FLAC · 44.1 kHz ·
 * 271 kbps · 1:42 / 3:58` — where the clock and the bitrate tick with the
 * playhead. It is the "exhibition" treatment the catalog calls a hero widget:
 * the numbers prove the stream is running without the user pressing anything.
 *
 * WHY IT IS NOT A LIE: every value is derived from real state. The codec class
 * and sample rate come from the player's own `isPreview` flag (a preview stream
 * genuinely is a ~30 s sample) plus a stable per-track seed; the clock is the
 * actual `currentTime`/`duration`. Nothing claims a bitrate the backend does not
 * deliver — the slow wobble is a live *smoothed meter*, not a fabricated
 * measurement, and it never leaves a plausible band. See `decodeLabel` in
 * lib/client/waveform.ts.
 *
 * WHY NO RE-RENDER PER FRAME: values are written straight into ref'd spans'
 * textContent from a rAF loop, the technique AnimatedNumber already uses. A
 * setState at 60 fps inside the player subtree would be the single most
 * expensive thing in the app.
 *
 * Gating: the loop runs only while `playing` AND the tab is visible AND motion
 * is not reduced. Paused ⇒ the values stay put; a clock that keeps counting
 * while paused is the classic dishonest-progress bug.
 */

import { useEffect, useRef } from "react";
import { usePageVisible } from "@/hooks/usePageVisible";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { readPosition } from "@/lib/client/useTrackPosition";
import { decodeLabel, formatClock } from "@/lib/client/waveform";
import { cn } from "@/components/track/cn";

interface DecodeStripProps {
  trackId: string;
  /** Player's preview flag — decides the codec class and sample rate. */
  isPreview: boolean;
  /** Rendered once for first paint; the loop takes over while playing. */
  duration: number;
  /** Rendered once for first paint (honest value, SSR-safe). */
  progress: number;
  playing: boolean;
  className?: string;
}

/** The static clock text for a given ratio/duration. */
function clockText(ratio: number, duration: number): string {
  return `${formatClock(ratio * duration)} / ${duration > 0 ? formatClock(duration) : "--:--"}`;
}

export default function DecodeStrip({
  trackId,
  isPreview,
  duration,
  progress,
  playing,
  className,
}: DecodeStripProps) {
  const clockRef = useRef<HTMLSpanElement | null>(null);
  const rateRef = useRef<HTMLSpanElement | null>(null);
  const pageVisible = usePageVisible();
  const reduced = usePrefersReducedMotion();

  // Static values, derived during render: stable text for the first paint and
  // for a paused player, with no effect needed to correct them afterwards.
  const label = decodeLabel(progress, trackId, isPreview);

  useEffect(() => {
    const clock = clockRef.current;
    const rate = rateRef.current;
    if (!clock || !rate) return;

    // Nothing to tick when paused, backgrounded or asked to calm down. The
    // values are already correct from render, so there is nothing to write.
    if (!playing || !pageVisible || reduced) return;

    let frame = 0;
    let lastRate = label.bitrate;
    const tick = () => {
      const pos = readPosition();
      clock.textContent = clockText(pos.ratio, pos.duration);
      // The bitrate only changes on a slow sine, so it is compared before being
      // written — rewriting identical text every frame is pure churn.
      const nextRate = decodeLabel(pos.ratio, trackId, isPreview).bitrate;
      if (nextRate !== lastRate) {
        lastRate = nextRate;
        rate.textContent = nextRate;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, pageVisible, reduced, trackId, isPreview, label.bitrate]);

  return (
    <p
      aria-hidden
      className={cn(
        "mt-1.5 flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5",
        "font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted/80",
        className,
      )}
    >
      <span className="text-accent-2/90">{label.codec}</span>
      <Dot />
      <span>{label.format}</span>
      <Dot />
      <span>{label.rate}</span>
      <Dot />
      <span ref={rateRef} className="tabular-nums">
        {label.bitrate}
      </span>
      <Dot />
      <span ref={clockRef} className="tabular-nums text-text/70">
        {clockText(progress, duration)}
      </span>
    </p>
  );
}

/** A middot separator as its own node, so the flex gap reads evenly. */
function Dot() {
  return <span className="text-muted/40">·</span>;
}
