"use client";

/**
 * SpecularGlare — the "glass over a photograph" highlight (Phase 8.5).
 *
 * THE EFFECT: a soft, wide specular sheen sits over the artwork and slides a
 * few percent in the opposite direction to the pointer, as if you were holding a
 * glossy print and tilting it. It is the cue that makes a tile read as a
 * physical, glazed object rather than a flat image — the same idea as the
 * existing sheen sweep, but CONTINUOUS and pointer-linked instead of a one-shot
 * hover pulse, so it rewards a slow drag across a shelf.
 *
 * WHY A SEPARATE LAYER AND CUSTOM PROPERTIES: the tile already animates
 * `transform` (hover lift + the 1.05 cover scale) and the cover echo owns
 * `clipPath`. A third transform source on either node would fight them — framer
 * and CSS keyframes both rebuild `transform` wholesale. So this is an
 * absolutely-positioned, decoration-only child that only ever sets two custom
 * properties on ITSELF (`--glare-x`, `--glare-y`), and the gradient is placed by
 * `background-position`. That is a paint-only change and it cannot refight any
 * ancestor's compositing.
 *
 * COST CONTROL:
 *   - pointer events are coalesced to one write per animation frame,
 *   - the layer is created only for hover-capable pointers (a phone can never
 *     move it, so a phone must not pay for it),
 *   - it is omitted entirely under reduced motion (pure decoration),
 *   - on leave the properties return to their neutral centre, so a tile never
 *     keeps a glare stuck where the cursor last was.
 */

import { useCallback, useEffect, useRef } from "react";
import { useCanHover } from "@/hooks/useCanHover";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { cn } from "@/components/track/cn";

/** How far (in %) the highlight travels. Small on purpose: the glare should feel
 *  like a fixed light source moving over a surface, not a roaming spotlight. */
const TRAVEL = 18;

interface SpecularGlareProps {
  /** Extra classes for the layer. Rounding comes from the parent (`rounded-[inherit]`). */
  className?: string;
  /** Set false where the surface already carries its own cover treatment (the
   *  full player's reactive frame sits over the same artwork). */
  enabled?: boolean;
}

export default function SpecularGlare({ className, enabled = true }: SpecularGlareProps) {
  const canHover = useCanHover();
  const reduced = usePrefersReducedMotion();
  const ref = useRef<HTMLDivElement | null>(null);
  // Coalesces every pointermove in a frame into one style write. Held in a ref
  // so the handler identity never changes and no listener is re-bound.
  const frameRef = useRef(0);
  const pointRef = useRef({ x: 0.5, y: 0.5 });

  const flush = useCallback(() => {
    frameRef.current = 0;
    const node = ref.current;
    if (!node) return;
    const { x, y } = pointRef.current;
    // Centre-origin travel: the gradient starts centred and shifts by at most
    // ±TRAVEL/2, which keeps the brightest band on the tile at every angle.
    node.style.setProperty("--glare-x", `${((x - 0.5) * TRAVEL).toFixed(2)}%`);
    node.style.setProperty("--glare-y", `${((y - 0.5) * TRAVEL).toFixed(2)}%`);
  }, []);

  // Cancel a queued frame if the layer unmounts (track change, reduced motion
  // flipped on) — otherwise the callback fires against a detached node.
  useEffect(() => {
    return () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
    };
  }, []);

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const node = ref.current;
      if (!node) return;
      const r = node.getBoundingClientRect();
      // A zero-sized box (hidden card, display:none ancestor) would divide by
      // zero and paint the glare at NaN%, silently blanking the layer.
      if (r.width === 0 || r.height === 0) return;
      pointRef.current = {
        x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
        y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
      };
      if (frameRef.current) return;
      frameRef.current = requestAnimationFrame(flush);
    },
    [flush],
  );

  const onPointerLeave = useCallback(() => {
    // Neutral centre on leave: the light returns to "straight on" instead of
    // freezing wherever the cursor last was.
    pointRef.current = { x: 0.5, y: 0.5 };
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(flush);
  }, [flush]);

  // No layer at all when it could never move, or when motion is unwelcome.
  if (!enabled || !canHover || reduced) return null;

  return (
    <div
      ref={ref}
      aria-hidden
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      // It must RECEIVE pointermove, which rules out pointer-events-none on
      // itself; it is a non-interactive element inside a <button>, so it cannot
      // become a stray click target — the button underneath still receives the
      // click through bubbling.
      className={cn("sonic-glare pointer-events-auto absolute inset-0 z-[1] rounded-[inherit]", className)}
    />
  );
}
