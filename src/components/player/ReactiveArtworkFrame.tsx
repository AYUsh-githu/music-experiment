"use client";

/**
 * ReactiveArtworkFrame — the full-player artwork gains two slow, counter-rotating
 * echoes *inside* it, so the cover reads as a live lens rather than a static
 * picture.
 *
 * HOW: two absolutely-positioned copies of the same image sit over the base
 * artwork. Each is clipped to a thin inset band (a rounded-rect window) and
 * slowly rotates, one clockwise and one anti-clockwise. Because each copy is
 * larger than its window, the band shows a slow parallax drift of the same
 * artwork — the "living surface" idea applied to the one image the player shows
 * largest.
 *
 * WHY ONLY transformed layers: the whole effect is `transform` + `opacity` on
 * two clipped elements, so it is compositor-only and never triggers layout.
 *
 * WHY IT IS GATED: a cover animating behind a song is delightful; the same
 * cover animating while paused is a bug. The layers only *animate* while
 * `playing` (animation-play-state), and the whole component is omitted under
 * reduced motion by the caller, where the base artwork alone is the correct
 * render.
 */

import { cn } from "@/components/track/cn";

interface ReactiveArtworkFrameProps {
  /** The artwork URL to echo — the SAME URL as the base cover, so this is a
   *  cache hit and never a second network request. */
  src: string;
  /** Drives pause/resume; the drift freezes in place rather than resetting. */
  playing: boolean;
  /** Seed so each track's drift starts somewhere different. */
  seed: string;
  className?: string;
}

export default function ReactiveArtworkFrame({
  src,
  playing,
  seed,
  className,
}: ReactiveArtworkFrameProps) {
  // Two incommensurate durations keep the layers from ever syncing into one
  // motion, which would read as a single spinning image.
  const durations = ["22s", "31s"];

  return (
    <div
      aria-hidden
      // `sonic-echo` carries the per-theme blend mode (Phase 9): `screen` adds
      // light on a dark cover, but on a bright one it washes the echo out, so the
      // light theme swaps in `soft-light`, which both lightens and darkens.
      className={cn("sonic-echo pointer-events-none absolute inset-0 overflow-hidden rounded-xl", className)}
    >
      {[0, 1].map((i) => (
        <span
          key={i}
          className="absolute inset-0 block"
          style={{
            // A thin inset window per layer, so each shows a different band of
            // the drifting copy underneath.
            clipPath: i === 0 ? "inset(2% 2% 2% 2% round 10px)" : "inset(9% 9% 9% 9% round 8px)",
            opacity: i === 0 ? 0.3 : 0.2,
            // Screen blending lets the echo read as light on the cover rather
            // than a visible duplicate pasted on top.
            mixBlendMode: "screen",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- decorative echo of the cover; a plain img reuses the already-cached artwork URL instead of a Next optimizer round-trip */}
          <img
            src={src}
            alt=""
            draggable={false}
            className="h-full w-full object-cover"
            style={{
              transform: "scale(1.22)",
              animationName: "sonic-echo-drift",
              animationDuration: durations[i],
              animationTimingFunction: "linear",
              animationIterationCount: "infinite",
              animationDirection: i === 0 ? "normal" : "reverse",
              // Seeded start offset so two tracks do not drift in lockstep.
              animationDelay: `-${(seed.length % 7) + i * 2}s`,
              // Paused ⇒ frozen mid-drift, not snapped back to 0 (which would
              // read as a visible "wake up" on resume).
              animationPlayState: playing ? "running" : "paused",
            }}
          />
        </span>
      ))}
    </div>
  );
}
