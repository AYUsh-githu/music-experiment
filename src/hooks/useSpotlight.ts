"use client";

import { useCallback, useRef } from "react";
import { useCanHover } from "./useCanHover";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

/**
 * Pointer-following spotlight for cards: writes `--spot-x` / `--spot-y`
 * (percentages) directly on the node so the `::before`/`::after` gradients in
 * `globals.css` track the cursor without any React re-render.
 *
 * Also toggles `data-spotlight="on"` for enter/focus and back off for leave/blur,
 * which is what makes the effect keyboard-visible too (focus lights the border
 * at its resting position). Disabled on touch and under reduced-motion.
 *
 * @param color optional CSS color for the ring; defaults to `--accent-2`
 */
export function useSpotlight<T extends HTMLElement>(color?: string) {
  const canHover = useCanHover();
  const reduced = usePrefersReducedMotion();
  const enabled = canHover && !reduced;
  const frame = useRef(0);

  return useCallback(
    (node: T | null) => {
      if (!node) return;
      if (color) node.style.setProperty("--spot-color", color);
      if (!enabled) return;

      const onMove = (e: PointerEvent) => {
        if (frame.current) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = 0;
          const r = node.getBoundingClientRect();
          node.style.setProperty("--spot-x", `${((e.clientX - r.left) / r.width) * 100}%`);
          node.style.setProperty("--spot-y", `${((e.clientY - r.top) / r.height) * 100}%`);
        });
      };
      const show = () => {
        node.dataset.spotlight = "on";
      };
      const hide = () => {
        node.dataset.spotlight = "off";
      };
      // Focus shows the ring centred so keyboard users get the same affordance.
      const onFocus = () => {
        node.style.setProperty("--spot-x", "50%");
        node.style.setProperty("--spot-y", "0%");
        show();
      };

      node.addEventListener("pointermove", onMove, { passive: true });
      node.addEventListener("pointerenter", show, { passive: true });
      node.addEventListener("pointerleave", hide, { passive: true });
      node.addEventListener("focus", onFocus);
      node.addEventListener("blur", hide);

      return () => {
        if (frame.current) cancelAnimationFrame(frame.current);
        node.removeEventListener("pointermove", onMove);
        node.removeEventListener("pointerenter", show);
        node.removeEventListener("pointerleave", hide);
        node.removeEventListener("focus", onFocus);
        node.removeEventListener("blur", hide);
      };
    },
    [enabled, color],
  );
}
