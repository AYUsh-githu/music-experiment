"use client";

/**
 * FrequencyBars — an audio-reactive visualizer driven by the PLAYHEAD.
 *
 * HONESTY NOTE, carried into the code on purpose: this does NOT analyse the
 * sound. Attaching an AnalyserNode to the shared, CORS-proxied <audio> can
 * silence playback in this app (documented on HomeHero, LyricsPanel and
 * useTrackPosition), so the bars are a deterministic, time-based depiction of
 * playback. They rise and fall with the playhead, seeded per track so each song
 * has its own rhythm, and they freeze when paused.
 *
 * WHY no per-frame React state: heights are written as CSS custom properties on
 * the bar elements from a single rAF loop, the same DOM-write pattern the
 * waveform and kinetic title use. Routing 60 updates/s through React would
 * re-render the whole now-playing subtree.
 *
 * Reduced motion: the bars render as a static, evenly-low row (no animation).
 */

import { useEffect, useRef } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

interface FrequencyBarsProps {
  /** Track id, used to seed each song's distinct pattern. */
  seed: string;
  /** Live playhead in seconds. Read from the clock, not from an audio tap. */
  currentTime: number;
  /** Whether playback is running. Frozen (not reset) when paused. */
  playing: boolean;
  /** Number of bars. */
  count?: number;
}

/** Stable 32-bit hash so the same track always gets the same pattern. */
function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Height in [0.12, 1] for bar `i` at playhead `t`. Two sine components at
 * different rates per bar give organic movement without a true spectrum.
 */
export function barHeight(i: number, t: number, phase: number): number {
  const a = Math.sin(t * (2.1 + (i % 5) * 0.37) + i * 0.9 + phase);
  const b = Math.sin(t * (4.3 + (i % 3) * 0.61) - i * 0.5 + phase * 1.7);
  const v = (a * 0.6 + b * 0.4 + 1) / 2; // map [-1,1] -> [0,1]
  return 0.12 + v * 0.88;
}

export default function FrequencyBars({ seed, currentTime, playing, count = 24 }: FrequencyBarsProps) {
  const reducedMotion = usePrefersReducedMotion();
  const barsRef = useRef<HTMLDivElement | null>(null);
  // Phase derived from the track id so two songs never move identically.
  const phase = (hash(seed) % 1000) / 1000 * Math.PI * 2;

  // Keep the latest playhead in a ref so the rAF loop reads it without
  // re-subscribing every time the clock ticks. Written in an effect, not during
  // render, so React's render purity is preserved.
  const timeRef = useRef(currentTime);
  useEffect(() => {
    timeRef.current = currentTime;
  }, [currentTime]);

  useEffect(() => {
    const root = barsRef.current;
    if (!root) return;
    const bars = Array.from(root.children) as HTMLElement[];

    const paint = () => {
      for (let i = 0; i < bars.length; i++) {
        bars[i].style.setProperty("--h", String(barHeight(i, timeRef.current, phase)));
      }
    };

    // Reduced motion or paused: paint once and stop. Paused keeps the last
    // frame so the visual reads as "held", not "animating".
    paint();
    if (reducedMotion || !playing) return;

    let frame = 0;
    const loop = () => {
      paint();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [playing, reducedMotion, phase, count]);

  return (
    <div
      ref={barsRef}
      aria-hidden
      className="flex h-16 w-full items-end justify-center gap-1"
    >
      {Array.from({ length: count }, (_, i) => (
        <span
          key={i}
          className="w-1.5 origin-bottom rounded-full bg-accent/80"
          style={{
            height: "calc(var(--h, 0.2) * 100%)",
            transition: reducedMotion ? "none" : "height 90ms linear",
          }}
        />
      ))}
    </div>
  );
}
