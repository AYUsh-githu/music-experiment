"use client";

/**
 * Route-scoped 3D landing transition.
 *
 * App Router templates remount on each route navigation (including history
 * traversal), while the root layout and its fixed shell/player surfaces remain
 * mounted. The template therefore animates only incoming route content.
 */
import { useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";

const MAX_STAGGER_INDEX = 8;

export default function Template({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const items = Array.from(root.querySelectorAll<HTMLElement>(".z-in"));
    const handleAnimationEnd = (event: AnimationEvent) => {
      if (event.animationName !== "sonic-z-arrive") return;
      const item = event.target;
      if (!(item instanceof HTMLElement) || !item.classList.contains("z-in")) return;
      item.classList.remove("z-in");
      item.style.removeProperty("--i");
      item.style.removeProperty("animation");
    };

    // Listen on the route root so content that appears after hydration (for
    // example a data-backed hero) gets cleaned up by the same one-shot handler.
    root.addEventListener("animationend", handleAnimationEnd);
    items.forEach((item, index) => {
      item.style.setProperty("--i", String(Math.min(index, MAX_STAGGER_INDEX)));
      // Hold setup until all cascade indices have been assigned.
      item.style.animation = "none";
    });
    void root.offsetWidth;
    items.forEach((item) => item.style.removeProperty("animation"));
    root.dataset.zReady = "true";

    return () => root.removeEventListener("animationend", handleAnimationEnd);
  }, [pathname]);

  return (
    <div key={pathname} ref={rootRef} className="page-3d">
      {children}
    </div>
  );
}
