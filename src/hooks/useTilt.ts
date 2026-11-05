"use client";

import { useCallback, useRef } from "react";
import { useCanHover } from "./useCanHover";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

/** Default maximum rotation in degrees at the card corner. Above ~8° the
 *  content starts to look warped rather than lifted. Overridable per card. */
const MAX_DEG = 7;
/** Lift applied while tilting, in px (part of the same transform). */
const LIFT_PX = 6;

/**
 * 3D pointer tilt + glare, driven entirely by CSS custom properties written
 * straight onto the DOM node on a rAF tick.
 *
 * WHY not React state: `pointermove` fires ~120×/s on a trackpad. Round-tripping
 * that through `setState` would re-render the card subtree on every event and
 * fight the compositor. Writing `--tilt-rx` etc. straight on the ref keeps the
 * whole effect on the composited `transform` path with zero reconciliations.
 *
 * Bails out (returns a no-op ref) on touch and under reduced-motion, so the
 * markup stays identical and nothing hover-only is required to use the card.
 */
export function useTilt<T extends HTMLElement>(maxDeg = MAX_DEG) {
  const canHover = useCanHover();
  const reduced = usePrefersReducedMotion();
  const enabled = canHover && !reduced;
  const frame = useRef(0);

  return useCallback(
    (node: T | null) => {
      if (!node || !enabled) return;

      const write = (rx: number, ry: number, gx: number, gy: number) => {
        node.style.setProperty("--tilt-rx", `${rx}deg`);
        node.style.setProperty("--tilt-ry", `${ry}deg`);
        node.style.setProperty("--glare-x", `${gx}%`);
        node.style.setProperty("--glare-y", `${gy}%`);
      };

      const onMove = (e: PointerEvent) => {
        // Coalesce to one write per animation frame; pointermove can outpace paint.
        if (frame.current) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = 0;
          const r = node.getBoundingClientRect();
          const px = (e.clientX - r.left) / r.width;
          const py = (e.clientY - r.top) / r.height;
          // Invert Y so moving the cursor up tilts the top edge away from you.
          write(
            (0.5 - py) * 2 * maxDeg,
            (px - 0.5) * 2 * maxDeg,
            px * 100,
            py * 100,
          );
        });
      };

      const onEnter = () => {
        node.dataset.tilting = "true";
        node.style.setProperty("--tilt-lift", `${LIFT_PX}px`);
      };

      const onLeave = () => {
        if (frame.current) {
          cancelAnimationFrame(frame.current);
          frame.current = 0;
        }
        node.dataset.tilting = "false";
        // Returning to 0 with the eased transition in .sonic-tilt is the
        // settle-back; no spring needed and it stays interruptible.
        write(0, 0, 50, 50);
      };

      node.addEventListener("pointermove", onMove, { passive: true });
      node.addEventListener("pointerenter", onEnter, { passive: true });
      node.addEventListener("pointerleave", onLeave, { passive: true });

      return () => {
        if (frame.current) cancelAnimationFrame(frame.current);
        node.removeEventListener("pointermove", onMove);
        node.removeEventListener("pointerenter", onEnter);
        node.removeEventListener("pointerleave", onLeave);
      };
    },
    [enabled, maxDeg],
  );
}
