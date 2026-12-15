"use client";

/**
 * Route-scoped 3D landing transition.
 *
 * App Router templates remount on each route navigation (including history
 * traversal), while the root layout and its fixed shell/player surfaces remain
 * mounted.
 *
 * WHY Web Animations API (and not mutating `style="--i:..."` / `classList` in
 * `useLayoutEffect`): `Template` wraps Next's route `<Suspense>` boundary, so
 * on streamed / split SSR pages such as `/search`, `Template` can commit and
 * run its layout effect BEFORE inner route children finish hydrating. Mutating
 * `style` or `class` on `.z-in` descendants causes React 19 hydration
 * mismatches (`style={{--i:"0"}}` vs SSR). Compositor `element.animate()` runs
 * the exact same entrance without modifying any DOM attributes.
 */
import { useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";

const MAX_STAGGER_INDEX = 8;
const DEFAULT_DURATION_MS = 620;
const DEFAULT_STAGGER_MS = 36;
const DEFAULT_DEPTH = "-320px";
const DEFAULT_PERSPECTIVE = "1200px";

function parseCssTimeMs(raw: string, fallback: number): number {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed.endsWith("ms")) {
    const n = Number(trimmed.slice(0, -2));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }
  if (trimmed.endsWith("s")) {
    const n = Number(trimmed.slice(0, -1));
    return Number.isFinite(n) && n >= 0 ? n * 1000 : fallback;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export default function Template({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }

    const items = Array.from(root.querySelectorAll<HTMLElement>(".z-in"));
    if (items.length === 0) return;

    const cs = getComputedStyle(document.documentElement);
    const durationMs = parseCssTimeMs(cs.getPropertyValue("--z-duration"), DEFAULT_DURATION_MS);
    const staggerMs = parseCssTimeMs(cs.getPropertyValue("--z-stagger"), DEFAULT_STAGGER_MS);
    const depth = cs.getPropertyValue("--z-depth").trim() || DEFAULT_DEPTH;
    const perspective = cs.getPropertyValue("--z-perspective").trim() || DEFAULT_PERSPECTIVE;

    const animations: Animation[] = [];
    items.forEach((item, index) => {
      if (typeof item.animate !== "function") return;
      const anim = item.animate(
        [
          {
            opacity: 0,
            transform: `perspective(${perspective}) translate3d(0, 22px, ${depth}) rotateX(4deg) scale(0.97)`,
          },
          {
            opacity: 1,
            transform: `perspective(${perspective}) translate3d(0, 0, 0) rotateX(0deg) scale(1)`,
          },
        ],
        {
          duration: durationMs,
          delay: Math.min(index, MAX_STAGGER_INDEX) * staggerMs,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "backwards",
        },
      );
      animations.push(anim);
    });

    return () => {
      for (const anim of animations) {
        try {
          anim.cancel();
        } catch {
          // ignore already-finished animations
        }
      }
    };
  }, [pathname]);

  return (
    <div key={pathname} ref={rootRef} className="page-3d">
      {children}
    </div>
  );
}
