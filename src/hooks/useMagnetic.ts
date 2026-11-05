"use client";

/**
 * useMagnetic — makes an element lean toward the cursor.
 *
 * WHY this reads as "alive": a button that only reacts when the cursor is
 * already on it feels inert. One that nudges toward the pointer as it
 * approaches rewards the approach itself, which is the difference between a
 * control and an object. The displacement is small (≤6px) and eased on release
 * so it reads as weight, not as the button dodging.
 *
 * WHY transform-only: the offsets are a single `translate3d` on the element, so
 * the effect rides the compositor. Callers that ALSO scale on press (the FABs
 * do) must not receive two competing transform writes: the hook therefore
 * stores its pull in CSS custom properties rather than writing `transform`
 * outright, leaving the element free to compose it into whatever transform its
 * own CSS already declares. `composeMagnetic()` below is that composition.
 *
 * WHY pointer capability is gated: on a touch screen there is no "approach"
 * phase (the finger lands directly), so the effect would attach listeners for
 * nothing. `active` is false there and the handlers do no work.
 *
 * WHY the pull is normalised by the element's own size: the same hook then
 * feels proportionally identical on a 40px FAB and a 200px hero card, with no
 * per-callsite tuning.
 *
 * Reduced motion: disabled entirely — an element that tracks the cursor is
 * precisely the kind of incidental motion the preference targets.
 */

import { useCallback, useRef } from "react";
import { useCanHover } from "@/hooks/useCanHover";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

/** Maximum displacement in px. Small on purpose — weight, not magnetism. */
const MAX_PULL = 6;

export interface MagneticHandlers {
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
}

export function useMagnetic(enabled = true): {
  /** Callback ref — NOT a RefObject. Passing a RefObject straight to `ref`
   *  reads its identity during render, which react-hooks/refs flags as accessing
   *  a ref while rendering. A stable callback ref sidesteps that entirely and
   *  works identically for the consumer. */
  ref: (node: HTMLElement | null) => void;
  handlers: MagneticHandlers;
  active: boolean;
} {
  const canHover = useCanHover();
  const reducedMotion = usePrefersReducedMotion();
  const ref = useRef<HTMLElement | null>(null);

  const active = enabled && canHover && !reducedMotion;

  // Stable across renders (useCallback with no deps) so React never detaches and
  // re-attaches the ref, which would drop the inline --mag-* vars mid-hover.
  const setRef = useCallback((node: HTMLElement | null) => {
    ref.current = node;
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const node = ref.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    // -1..1 from the centre, then scaled to the pull budget.
    const nx = (e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    const ny = (e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    // Clamp so a pointer sliding past the edge cannot fling the element; the
    // normalised value only means anything inside the box.
    const x = Math.max(-1, Math.min(1, nx)) * MAX_PULL;
    const y = Math.max(-1, Math.min(1, ny)) * MAX_PULL;
    // Custom properties, not `transform`: the element's CSS composes these in,
    // so press-scale and any other transform still work independently.
    node.style.setProperty("--mag-x", `${x.toFixed(2)}px`);
    node.style.setProperty("--mag-y", `${y.toFixed(2)}px`);
  }, []);

  const onPointerLeave = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    // Return to rest; the caller's transform transition eases this home.
    node.style.setProperty("--mag-x", "0px");
    node.style.setProperty("--mag-y", "0px");
  }, []);

  return { ref: setRef, handlers: { onPointerMove, onPointerLeave }, active };
}

/**
 * The transform string a magnetic element should declare so its pull composes
 * with its own scale. Used by the call sites instead of repeating the var
 * plumbing (and getting the fallback wrong in one of them).
 *
 * `--mag-*` are unset until the first pointermove, so the fallbacks keep the
 * element at rest for SSR, for touch, and for reduced-motion users.
 */
export const MAGNETIC_TRANSFORM =
  "translate3d(var(--mag-x, 0px), var(--mag-y, 0px), 0)";
