"use client";

/**
 * Topbar — the WS7 glass-on-scroll header.
 *
 * WHY it listens to an element and not `window`: this app's scroll container is
 * Shell's <main> (`overflow-y-auto`), NOT the document. A window scroll
 * listener would never fire. The parent owns the container ref and passes it in.
 *
 * Glass with HYSTERESIS: a single threshold makes an 8px-scrolled header
 * flicker on/off when the user jitters around the boundary. Two thresholds fix
 * it — the glass turns on once you are past `enterAt` and only turns back off
 * below `exitAt` (exitAt < enterAt). The state machine therefore needs two
 * distinct crossings to toggle.
 *
 * Animated property: a dedicated absolutely-positioned opacity LAYER behind the
 * content. Toasting `backdrop-filter` itself (or `bg-*`) would animate a
 * paint-heavy property every frame; animating only the layer's opacity keeps
 * the work on the compositor. `backdrop-filter` on the layer is static.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { motion, useMotionValue, useTransform } from "framer-motion";
import { usePathname } from "next/navigation";
import { DUR } from "@/lib/client/motion";
// Phase 1.1: the settings entry gets a real SVG icon instead of an emoji.
import { Settings as SettingsIcon } from "@/components/ui/icons";
import { cn } from "@/components/track/cn";

const TITLES: Record<string, string> = {
  "/": "Home",
  "/search": "Search",
  "/library": "Library",
  "/settings": "Settings",
};

/** Route-level document titles, mirroring RouteTitle (one source per concern). */
const DOC_TITLES = TITLES;

interface TopbarProps {
  /** The real scroll container (Shell's <main>), or null before mount. */
  scrollRef: React.RefObject<HTMLElement | null>;
  /** Scroll offset (px) at which the glass turns ON. */
  enterAt?: number;
  /** Scroll offset (px) below which the glass turns OFF again (hysteresis). */
  exitAt?: number;
}

export default function Topbar({ scrollRef, enterAt = 8, exitAt = 2 }: TopbarProps) {
  const path = usePathname();
  const [glassy, setGlassy] = useState(false);

  /* ------------------------- scroll progress hairline ------------------------
   * WHY a plain MotionValue (no spring) driving `scaleX`: the hairline must
   * report `scrollTop / (scrollHeight - clientHeight)` EXACTLY. It was previously
   * wrapped in `useSpring`, which lags behind on a scroll, overshoots on a flick
   * and — worst — interpolates from its initial 0, so a page restored mid-scroll
   * showed a nearly-empty bar while the position was already past halfway. A
   * linear MotionValue transformed straight to scaleX is the honest read-out and
   * still costs nothing: it writes `transform` from the scroll handler, never
   * through React state, so the header never re-renders on scroll.
   */
  const progress = useMotionValue(0);
  const progressScale = useTransform(progress, (v) =>
    // Clamp: a bounce/overscroll can briefly report >1 or <0.
    Math.min(1, Math.max(0, v)),
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    // rAF-throttled: many scroll events can fire per frame (trackpad), and each
    // one would otherwise recompute + write a layout read. One read per frame.
    let frame = 0;
    const write = () => {
      frame = 0;
      const y = el.scrollTop;
      // Hysteresis: only flip when the opposite threshold is crossed.
      setGlassy((prev) => (prev ? y > exitAt : y >= enterAt));

      // Fraction of the *scrollable* distance, not the total height: a page
      // shorter than its viewport has max = 0 and therefore reads as complete
      // rather than dividing by zero.
      const max = el.scrollHeight - el.clientHeight;
      progress.set(max > 0 ? Math.min(1, Math.max(0, y / max)) : 0);
    };
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(write);
    };

    // Sync once on attach so a restored scroll position paints both the glass
    // and the hairline before the first user scroll.
    write();
    el.addEventListener("scroll", onScroll, { passive: true });
    // Content height changes without a scroll event (images/fonts arriving,
    // a shelf resolving) would otherwise leave the fraction stale.
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => onScroll());
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scrollRef, enterAt, exitAt, progress]);

  // Reset the hairline when the route changes: the new page starts at (or near)
  // the top, and a leftover 100% bar would be a lie. Reading scrollTop here is
  // fine — the effect runs after commit, when the new route is in the DOM.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    progress.set(max > 0 ? el.scrollTop / max : 0);
  }, [path, scrollRef, progress]);

  // Longest-prefix match (same rule as RouteTitle) so a nested route still shows
  // its section name rather than the bare brand.
  const key = Object.keys(TITLES)
    .filter((k) => (k === "/" ? path === "/" : path.startsWith(k)))
    .sort((a, b) => b.length - a.length)[0];
  const title = key ? DOC_TITLES[key] : "Sonic";

  // Names that get a matching large title inside the page body. Those pages own
  // the <h1>, so the bar announces its title only once it is glassy (i.e. the
  // page's own title has scrolled under it). Any other route has no in-page
  // title, so the bar is the only place it appears.
  const collidesWithPageTitle = key === "/" || key === "/search";
  const showTitleText = !collidesWithPageTitle || glassy;

  return (
    <header className="sticky top-0 z-20 h-12 shrink-0">
      {/* Glass background layer — opacity-only animation. backdrop-blur and the
          wash live on this STATIC layer so the filter is never animated; §3.3
          era polish adds a hairline gradient that resolves the bar against
          artwork-tinted pages. */}
      <motion.div
        aria-hidden
        initial={false}
        animate={{ opacity: glassy ? 1 : 0 }}
        transition={{ duration: DUR.quick }}
        className="sonic-glass sonic-glass-edge pointer-events-none absolute inset-0 rounded-none"
      />
      {/* Hairline gradient that only exists once the bar is over content: it
          resolves the glass against the artwork-tinted pages. Static paint on a
          static layer (the glass layer above carries the animation), and it is
          inert to the pointer. */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-accent/40 to-transparent",
          "transition-opacity duration-[var(--dur-standard)] ease-out",
          { "opacity-100": glassy, "opacity-0": !glassy },
        )}
      />
      {/* Scroll-progress hairline (Phase 7). Sits on the bar's bottom edge and
          reports how far through the *real* scroll container you are. Only
          `transform: scaleX` is animated, so this costs one compositor layer.
          It fades in with the glass so it never floats over a transparent bar. */}
      <motion.span
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 h-px origin-left bg-gradient-to-r from-accent to-accent-2"
        // The hairline is a read-out, not chrome: it is visible as soon as the
        // bar is over content, independent of the glass layer's own fade.
        style={{ scaleX: progressScale }}
        animate={{ opacity: glassy ? 1 : 0 }}
        transition={{ duration: DUR.quick }}
      />
      <div className="relative flex h-full items-center gap-3 px-4">
        {/* Title hand-off: on Home the in-page hero <h1> carries the name, so
            fading the bar's copy in exactly when the glass arrives reads as one
            title collapsing into the header. The span is always present (width
            does not jump) and only its opacity animates. */}
        <motion.span
          initial={false}
          animate={{ opacity: showTitleText ? 1 : 0 }}
          transition={{ duration: DUR.quick, ease: "linear" }}
          aria-hidden={collidesWithPageTitle ? true : undefined}
          className="truncate text-sm font-semibold tracking-tight text-text"
        >
          {title}
        </motion.span>
        {/* Settings icon-button, pushed to the trailing edge. Same route as the
            sidebar/tab nav entry; hidden on md+ where the sidebar already shows
            a labeled Settings link (avoids duplicate affordances on desktop).
            44px hit area (rule 3) even though the glyph is 20px. */}
        <Link
          href="/settings"
          aria-label="Settings"
          className="ml-auto grid h-11 w-11 shrink-0 place-items-center rounded-full text-muted transition-colors duration-[var(--dur-micro)] hover:bg-surface-2 hover:text-text md:hidden"
        >
          <SettingsIcon className="h-5 w-5" aria-hidden />
        </Link>
      </div>
    </header>
  );
}
