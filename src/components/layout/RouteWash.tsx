"use client";

/**
 * RouteWash — a one-shot light sweep across the incoming page (Phase 8.5).
 *
 * THE PROBLEM: a client-side navigation swaps a whole page in a single frame.
 * The framer template entrance fades the new page in, but at 200 ms over
 * already-painted content it often lands below the threshold of noticing —
 * especially on a fast machine where the data is instant. The result reads as
 * "the page blinked", which makes the app feel like it re-rendered rather than
 * moved.
 *
 * THE FIX: one composited gradient layer that drops from the top edge and fades
 * out over the page token (400 ms). A single element, a single keyframe,
 * `pointer-events: none`, keyed on the pathname so React remounts it per
 * navigation and the animation replays from zero.
 *
 * WHY IT CANNOT SPAM: the key is the PATHNAME, so a re-render within a route
 * never restarts it — only an actual route change does. It also runs once on the
 * first paint, which is correct: the landing page arriving IS a page arriving.
 *
 * WHY THIS IS NOT A LOADING INDICATOR: it does not wait for data, does not
 * block, and does not imply progress. Route content streams in on its own
 * schedule and shows its own skeletons when it is slow; this is the transition,
 * nothing more.
 *
 * Reduced motion: globals.css removes the element entirely (`display: none`),
 * because a collapsed 0.01 ms keyframe would leave a faint band parked on the
 * page, which is worse than no effect at all.
 *
 * WHY IT IS MOUNTED IN SHELL AND NOT IN THE TEMPLATE: the template's children are
 * the page, which is `position: relative`-free in places and would be a bad host
 * for a fixed layer; and the Shell already owns the app's stacking context. Being
 * `position: fixed; z-index: 1` it sits above the page background and below every
 * player surface (z-30+), so it can never paint over the transport controls.
 */

import { usePathname } from "next/navigation";

export default function RouteWash(): React.JSX.Element {
  const path = usePathname();
  // Keyed by pathname: React unmounts the old layer and mounts a new one, so the
  // CSS animation starts from `from` on every navigation.
  return <div key={path} aria-hidden className="sonic-route-wash" />;
}
