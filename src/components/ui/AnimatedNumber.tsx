"use client";

/**
 * AnimatedNumber — counts a value up (or down) instead of snapping to it.
 *
 * WHY: numbers that simply swap read as data; numbers that tick read as
 * information arriving. It is a one-line upgrade to every stat in the app —
 * track counts, result counts, durations, the milestone tally — and it uses the
 * same real value the server rendered, so it can never show something the data
 * does not say.
 *
 * WHY the animation is driven by rAF and not a CSS transition: there is no CSS
 * property for "an integer between A and B". The number has to be interpolated
 * in JS. To keep that cheap we write to a ref'd <span>'s `textContent` directly
 * rather than through React state — at 60fps a state write would re-render the
 * component (and any parent that isn't memoised) every frame.
 *
 * WHY the starting value is the REAL server value and not 0: the count-up is a
 * flourish on a value that is already correct. Starting at 0 would make the
 * first paint disagree with the SSR HTML (a hydration mismatch, and a lie to a
 * screen reader that reads the number before the animation starts).
 *
 * Reduced motion: the final value is rendered immediately, no rAF loop.
 *
 * Accessibility: the element is `aria-hidden` and a single `sr-only` sibling
 * carries the real, final figure — so a screen reader announces one correct
 * number and never hears intermediate frames.
 */

import { useEffect, useRef } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

interface AnimatedNumberProps {
  /** Target value. Must be a finite number. */
  value: number;
  /** Optional suffix appended to both the visible and the announced figure. */
  suffix?: string;
  /** Seconds-ish duration of the count. Kept short; this is a flourish. */
  durationMs?: number;
  className?: string;
}

/**
 * Ease-out cubic. A linear count reads as a progress bar; easing out makes the
 * number "settle" into its final value, which is what makes it feel deliberate
 * rather than mechanical.
 */
function easeOut(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

export default function AnimatedNumber({
  value,
  suffix = "",
  durationMs = 700,
  className,
}: AnimatedNumberProps) {
  const reducedMotion = usePrefersReducedMotion();
  const spanRef = useRef<HTMLSpanElement | null>(null);
  // The last rendered figure, so a re-render mid-count continues from where the
  // eye already is instead of restarting from the original value.
  const fromRef = useRef(value);

  useEffect(() => {
    const node = spanRef.current;
    if (!node) return;

    const target = Number.isFinite(value) ? value : 0;
    const from = fromRef.current;

    // Reduced motion, no change, or no rAF: write the final value and stop.
    if (reducedMotion || from === target || typeof requestAnimationFrame !== "function") {
      node.textContent = `${target}${suffix}`;
      fromRef.current = target;
      return;
    }

    let frame = 0;
    const startedAt = performance.now();

    const tick = (now: number) => {
      const t = Math.min(1, (now - startedAt) / durationMs);
      // Round into the final integer space: fractional counts distract.
      const current = Math.round(from + (target - from) * easeOut(t));
      node.textContent = `${current}${suffix}`;
      if (t < 1) {
        frame = requestAnimationFrame(tick);
      } else {
        // Guarantee the exact target even if rounding landed one short.
        node.textContent = `${target}${suffix}`;
        fromRef.current = target;
      }
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, suffix, durationMs, reducedMotion]);

  return (
    <>
      {/* The visible, animated figure. aria-hidden because the sr-only twin
          below carries the same final value — without this a screen reader
          would hear a changing number on every frame it re-reads. */}
      <span ref={spanRef} aria-hidden className={className}>
        {value}
        {suffix}
      </span>
      <span className="sr-only">
        {value}
        {suffix}
      </span>
    </>
  );
}
