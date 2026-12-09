"use client";

/**
 * useActiveSection — which section is currently on screen.
 *
 * The settings chip row is a table of contents, not a filter: every section
 * stays on the page (nothing to configure should be one tap away from being
 * invisible), so the chips need to reflect scroll position rather than a click.
 * That makes this the one place where "which chip is lit" is a QUESTION about the
 * page, not a piece of state to keep in sync — reading it from an observer means
 * it cannot disagree with what the user is actually looking at, including after a
 * keyboard scroll or a restored scroll position on back-navigation.
 *
 * WHY IntersectionObserver and not a scroll listener: the app's scroll container
 * is Shell's `#main` (`overflow-y-auto`), not the window, so a window scroll
 * handler would need to know that detail and a passive listener would fire on
 * every frame. The observer's viewport root accounts for ancestor clipping on its
 * own, and it only wakes up when a section crosses the band.
 */

import { useEffect, useState } from "react";

/**
 * The nearest ancestor that actually scrolls. The app's scroll container is
 * Shell's `#main` (`overflow-y-auto`), NOT the window — but reaching in by id
 * would tie this hook to one component, so it asks the layout instead.
 */
function scrollParentOf(el: HTMLElement): HTMLElement | Window {
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
    node = node.parentElement;
  }
  return window;
}

/**
 * @param ids Section element ids in document order.
 * @param rootMargin Shrinks the viewport into the band a section must enter to
 *   count. Negative top clears the sticky top bar; the bottom inset keeps a
 *   section that is merely brushing the very bottom of the screen from winning.
 */
export function useActiveSection(
  ids: readonly string[],
  rootMargin = "-96px 0px -45% 0px",
): string {
  const [active, setActive] = useState(ids[0] ?? "");
  // A joined key so the effect does not re-subscribe on every render just because
  // the caller passed a fresh array literal.
  const key = ids.join(",");

  useEffect(() => {
    const list = key.split(",").filter(Boolean);
    if (!list.length) return;
    if (typeof IntersectionObserver === "undefined" || typeof document === "undefined") return;

    const onScreen = new Set<string>();
    const last = list[list.length - 1];
    const lastEl = document.getElementById(last);
    const scroller = lastEl ? scrollParentOf(lastEl) : window;

    /** True when the scroll has reached the end of the page — and only when the
     *  page can scroll at all, so a viewport tall enough to show everything does
     *  not read as being at the end and light the last chip on arrival. */
    const atBottom = () => {
      if (scroller === window) {
        return (
          document.body.scrollHeight - window.innerHeight > 4 &&
          window.scrollY + window.innerHeight >= document.body.scrollHeight - 4
        );
      }
      const el = scroller as HTMLElement;
      return (
        el.scrollHeight - el.clientHeight > 4 &&
        el.scrollTop + el.clientHeight >= el.scrollHeight - 4
      );
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) onScreen.add(entry.target.id);
          else onScreen.delete(entry.target.id);
        }
        // The LAST section gets an override, because a short final section can
        // never reach the reading band: the page bottoms out with it still below,
        // so band-only logic leaves the second-to-last chip lit while the user
        // looks at the end of the page. At the end, the end wins.
        if (atBottom()) {
          setActive(last);
          return;
        }
        // First in document order wins, so a short section above a tall one still
        // gets its turn. When nothing is in the band (a very tall panel
        // mid-scroll) the chips stay where they were rather than blanking out.
        const next = list.find((id) => onScreen.has(id));
        if (next) setActive(next);
      },
      { rootMargin, threshold: 0 },
    );

    for (const id of list) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [key, rootMargin]);

  return active;
}

export default useActiveSection;
