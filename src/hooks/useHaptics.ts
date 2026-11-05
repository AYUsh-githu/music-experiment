"use client";

import { useCallback, useRef } from "react";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

/** Vibration patterns, in ms. Kept tiny — haptics are punctuation, not feedback
 *  channels; anything longer than ~30 ms reads as a buzz on Android. */
const PATTERN = {
  tap: 8,
  select: 12,
  success: [10, 40, 18] as number[],
  warn: [24, 60, 24] as number[],
} as const;

export type HapticKind = keyof typeof PATTERN;

/**
 * Guarded `navigator.vibrate` wrapper.
 *
 * WHY guarded: `navigator.vibrate` does not exist on iOS Safari or desktop, and
 * calling it can throw in a cross-origin iframe. It is purely an enhancement, so
 * every call is capability-checked and try/caught — a missing vibrator must
 * never break a UI action.
 *
 * Reduced-motion is treated as "reduce stimulation" too, so haptics are silent
 * for users who ask the OS for calm.
 */
export function useHaptics() {
  const reduced = usePrefersReducedMotion();
  // Track the last pulse so a burst of taps (e.g. rapid next/prev) does not
  // machine-gun the motor.
  const last = useRef(0);

  return useCallback(
    (kind: HapticKind = "tap") => {
      if (reduced) return;
      try {
        if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
        const now = performance.now();
        if (now - last.current < 60) return;
        last.current = now;
        navigator.vibrate(PATTERN[kind]);
      } catch {
        /* Vibration is best-effort; never surface a failure to the user. */
      }
    },
    [reduced],
  );
}

/**
 * Same contract as `useHaptics` but returns a stable identity across renders so
 * it can be used inside event handlers without re-subscribing listeners.
 */
export { PATTERN as HAPTIC_PATTERNS };
