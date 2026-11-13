"use client";

/**
 * ScrollReactivity — one rAF read of the app's scroll container, published as
 * CSS custom properties instead of React state.
 *
 * WHY THIS EXISTS: two effects want different views of the same scroll number —
 * the route hero's big title collapses as you scroll, and the aurora drifts its
 * hue with position. Reaching for `useScrollProgress` twice would install TWO
 * passive listeners and TWO setStates per frame, and the hero would re-render
 * the whole page header 60×/s just to change a font-size.
 *
 * So this component renders NOTHING. It reads `<main id="main">` (the app's real
 * scroller, never `window`), writes two custom properties onto the document root
 * once per frame, and lets CSS decide who consumes them:
 *
 *   --sonic-scroll         0..1 progress through the page
 *   --sonic-scroll-collapse 0..1 progress through the first 88px of travel
 *
 * WHY THE ROOT AND NOT A LOCAL NODE: the aurora and the ambience live in
 * different subtrees (fixed, behind everything), and the hero lives inside the
 * route outlet. Publishing on `:root` is the only place all three can see it,
 * and custom-property writes do not trigger React, layout, or a repaint of
 * anything that does not read them.
 *
 * Gating: reduced motion freezes both properties at their resting values (0),
 * so nothing moves and the title simply never collapses. The listener is
 * rAF-coalesced and passive.
 */

import { useEffect } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

/** Distance (px) over which the hero title finishes its collapse. */
const COLLAPSE_PX = 88;

export default function ScrollReactivity(): null {
  const reduced = usePrefersReducedMotion();

  useEffect(() => {
    const root = typeof document !== "undefined" ? document.documentElement : null;
    if (!root) return;
    const el = document.getElementById("main");
    if (!el) return;

    // Reduced motion: pin the properties at rest and never listen. The CSS then
    // renders the resting title/aurora on every engine, with no fallback branch.
    if (reduced) {
      root.style.setProperty("--sonic-scroll", "0");
      root.style.setProperty("--sonic-scroll-collapse", "0");
      return;
    }

    let frame = 0;
    const write = () => {
      frame = 0;
      const y = el.scrollTop;
      const max = el.scrollHeight - el.clientHeight;
      // A page shorter than its viewport reads as fully scrolled (max = 0 must
      // not divide by zero).
      const progress = max > 0 ? Math.min(1, Math.max(0, y / max)) : 0;
      const collapse = Math.min(1, Math.max(0, y / COLLAPSE_PX));
      root.style.setProperty("--sonic-scroll", progress.toFixed(4));
      root.style.setProperty("--sonic-scroll-collapse", collapse.toFixed(4));
    };
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(write);
    };

    // Sync once on attach so a restored scroll position paints correctly before
    // the first user scroll.
    write();
    el.addEventListener("scroll", onScroll, { passive: true });
    // Content height changes without a scroll event (a shelf resolving, fonts
    // arriving) would otherwise leave the fraction stale.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onScroll);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [reduced]);

  return null;
}
