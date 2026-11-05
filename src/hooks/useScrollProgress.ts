"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Scroll progress (0 → 1) of a scroll container, exposed for progress hairlines.
 *
 * IMPORTANT: Sonic's real scroller is `<main id="main">` in `Shell`, not the
 * window (the document itself never scrolls). Passing that element is therefore
 * mandatory — reading `window.scrollY` would always report 0.
 *
 * WHY the throttled listener + state: the consumer is a 2px hairline whose scale
 * is already a transform, so a state update at rAF rate is cheap. The listener
 * is passive and rAF-coalesced so it never blocks scrolling.
 *
 * @param containerRef ref to the scrollable element; `null` disables
 */
export function useScrollProgress(containerRef: React.RefObject<HTMLElement | null>) {
  const [progress, setProgress] = useState(0);
  const frame = useRef(0);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const read = () => {
      frame.current = 0;
      const max = el.scrollHeight - el.clientHeight;
      // A non-scrollable container (short page) reports 0, not NaN.
      setProgress(max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 0);
    };

    const onScroll = () => {
      if (frame.current) return;
      frame.current = requestAnimationFrame(read);
    };

    read();
    el.addEventListener("scroll", onScroll, { passive: true });
    // ResizeObserver keeps the value honest when a shelf loads and the page
    // grows while the user is already scrolled down.
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);

    return () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [containerRef]);

  return progress;
}
