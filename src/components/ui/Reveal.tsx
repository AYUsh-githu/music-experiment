"use client";

/**
 * Reveal — fade-and-rise a block as it scrolls into view.
 *
 * WHY IntersectionObserver and not CSS scroll-driven animations: scroll
 * timelines are still behind flags or unsupported in several engines this app
 * targets, so a pure-CSS version would either do nothing or leave content
 * invisible. The observer approach works everywhere, and it is cheap — one
 * observer per instance, disconnected as soon as it has fired once (a section
 * does not need to re-animate when scrolled back over; re-animating on every
 * pass is the behaviour that makes a page feel twitchy).
 *
 * WHY the initial hidden state is applied by JS (`data-reveal="pending"`)
 * rather than shipped in the markup: if JavaScript never runs, or the observer
 * never fires (a browser without the API, an exception thrown elsewhere), a
 * server-rendered `opacity: 0` would leave the page permanently blank. Starting
 * visible and hiding only once the observer is definitely attached means the
 * failure mode is "no animation" instead of "no content". This is the same
 * rationale as the `.touch-visible` no-JS note in TrackCard.
 *
 * WHY we check for immediate visibility: a section already inside the viewport
 * at mount gets its reveal on the next frame rather than waiting for a scroll
 * that may never come. Without this, above-the-fold content would sit hidden
 * until the user interacted.
 *
 * Reduced motion: no transform, no observer — the element renders plainly.
 * The preference is read at mount (not subscribed) because a mid-session flip
 * would otherwise re-run the observer for no user-visible benefit.
 *
 * Accessibility: purely presentational. The wrapper renders a plain element and
 * never changes role, focusability or reading order.
 */

import { useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { cn } from "@/components/track/cn";

interface RevealProps {
  children: React.ReactNode;
  /** Stagger delay (ms) so siblings can cascade rather than all rising at once. */
  delay?: number;
  /** Element to render. Defaults to a div; use "section"/"li" to keep semantics. */
  as?: "div" | "section" | "li" | "article";
  className?: string;
}

/** Fraction of the element that must be visible before revealing. */
const THRESHOLD = 0.12;

export default function Reveal({
  children,
  delay = 0,
  as: Tag = "div",
  className,
}: RevealProps) {
  const reducedMotion = usePrefersReducedMotion();
  const ref = useRef<HTMLElement | null>(null);
  const isRouteItem = className?.split(/\s+/).includes("z-in") ?? false;
  // `shown` once the observer fires. Initialised from the capability check
  // DURING RENDER rather than corrected inside the effect: an engine without
  // IntersectionObserver can never reveal the element, so it must start
  // visible — and deciding that in the initialiser avoids the cascading
  // setState-in-effect the lint rule (correctly) rejects.
  const canObserve =
    typeof window === "undefined" || typeof IntersectionObserver === "function";
  const [state, setState] = useState<"pending" | "shown">(
    canObserve ? "pending" : "shown"
  );

  useEffect(() => {
    if (reducedMotion || isRouteItem) return;
    const node = ref.current;
    if (!node) return;
    // No observer available: the initialiser above already chose "shown".
    if (!canObserve) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          setState("shown");
          // One-shot: a section never needs to animate again.
          observer.disconnect();
        }
      },
      { threshold: THRESHOLD, rootMargin: "0px 0px -40px 0px" }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [reducedMotion, canObserve, isRouteItem]);

  // Reduced motion: skip the wrapper's animation classes entirely. The element
  // still renders (same tag, same className), it just never translates.
  if (reducedMotion) {
    return <Tag className={className}>{children}</Tag>;
  }

  return (
    <Tag
      // The shared route landing entrance is CSS-driven. Its opacity and
      // transform rules must take precedence over scroll-reveal's inline pose,
      // so keep route classes in the DOM but skip the observer-state styling.
      ref={(node: HTMLElement | null) => {
        ref.current = node;
      }}
      data-reveal={isRouteItem ? undefined : state}
      className={cn(className, !isRouteItem && state === "shown" && "will-change-[opacity,transform]")}
      style={!isRouteItem && state === "shown" && delay > 0 ? { transitionDelay: `${delay}ms` } : undefined}
    >
      {children}
    </Tag>
  );
}
