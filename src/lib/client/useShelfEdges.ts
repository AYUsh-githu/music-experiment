"use client";

/**
 * useShelfEdges — scroll activity for a horizontal shelf, without a render.
 *
 * THE PROBLEM IT SOLVES: a shelf needs to know three things about itself — is
 * there content hidden to the left, to the right, and is it being scrolled RIGHT
 * NOW — and it needs the first two to update as the user drags. Answering that
 * with React state means a `setState` per scroll event, i.e. a re-render of the
 * whole shelf (and every card inside it) on every frame of a drag. Answering it
 * with per-frame `element.style.maskImage` writes is not better: it invalidates
 * paint on the scroller itself while the compositor is trying to move it, which
 * is exactly the kind of main-thread work that turns a smooth trackpad swipe into
 * a stutter on a mid-range phone.
 *
 * THE SHAPE HERE: the hook returns a stable `ref` for the scroller and keeps
 * every answer in refs; nothing it tracks ever causes a render. Two data
 * attributes (`data-edge-left`, `data-edge-right`) are toggled only when they
 * actually FLIP — a handful of writes per shelf traversal, not per frame — and
 * one boolean attribute (`data-scrolling`) is asserted while a gesture is live.
 * CSS owns the rest: the edge fades are static masks selected by the attributes,
 * so a fade costs nothing and every shelf in the app shares one implementation.
 *
 * WHY `data-scrolling` EXISTS: the fade is drawn only while the shelf is moving.
 * A shelf sitting still at scroll 0 looks unbroken (nothing is clipped), and while
 * the user drags, the "more this way" cue appears exactly where their attention
 * is. It also means the mask is removed for a shelf that is not being touched —
 * so `mask-image` never sits over a card's hover lift when nobody is scrolling.
 */

import { useCallback, useEffect, useRef } from "react";

/** How long the "scrolling" state lingers after the last scroll event (ms).
 *  Long enough to cover the gap between two wheel ticks, short enough that the
 *  fade has cleared by the time the user looks back at the shelf. */
const SCROLL_LINGER_MS = 700;

interface ShelfEdges {
  /** Attach to the horizontal scroll container. */
  ref: React.RefObject<HTMLDivElement | null>;
  /** Re-measure now (call after content mounts or a layout change). Safe before
   *  the node exists — it simply does nothing. */
  refresh: () => void;
}

export function useShelfEdges(): ShelfEdges {
  const ref = useRef<HTMLDivElement | null>(null);
  // Pending "stop scrolling" timeout. A ref, because it is bookkeeping rather
  // than an input to render.
  const lingerRef = useRef(0);

  /** Read the scroller and flip the edge attributes if they changed. */
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    // 1px tolerance: sub-pixel rounding must never leave a permanent fade on an
    // edge that is actually flush.
    const left = el.scrollLeft > 1;
    const right = max > 1 && el.scrollLeft < max - 1;
    // Only touch the DOM when the answer flips — a scroll event at a steady
    // position would otherwise rewrite the same two attributes every frame.
    const prevLeft = el.dataset.edgeLeft === "true";
    const prevRight = el.dataset.edgeRight === "true";
    if (left !== prevLeft) el.dataset.edgeLeft = String(left);
    if (right !== prevRight) el.dataset.edgeRight = String(right);
  }, []);

  const refresh = useCallback(() => {
    // Defer one frame: content that just mounted (a skeleton becoming cards) has
    // not been laid out at the moment the effect runs, so scrollWidth would be
    // read too early and the right edge would stay unset.
    requestAnimationFrame(measure);
  }, [measure]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    // Assert "moving" without a layout read; the browser coalesces the attribute
    // write with the style recalc it is already doing for the scroll position.
    if (el.dataset.scrolling !== "true") el.dataset.scrolling = "true";
    measure();
    window.clearTimeout(lingerRef.current);
    lingerRef.current = window.setTimeout(() => {
      const node = ref.current;
      if (node) node.dataset.scrolling = "false";
    }, SCROLL_LINGER_MS);
  }, [measure]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    // A resize changes how many cards fit, which changes whether either edge is
    // hidden — with no scroll event to notice. Deferred a frame for the same
    // reason as `refresh`.
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => requestAnimationFrame(measure));
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      window.clearTimeout(lingerRef.current);
    };
  }, [measure, onScroll]);

  return { ref, refresh };
}
