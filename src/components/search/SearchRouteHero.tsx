"use client";

/**
 * SearchRouteHero — the animated opening band on /search.
 *
 * Pure presentation. It owns NO search state and issues NO requests of its own:
 * a mood tile calls `onPick(term)`, which the page routes into its existing
 * `runSearch` path (the same function the recent-search chips already use). So
 * the debounce, abort and generation guards downstream are untouched — this
 * component only decides what a user might want to type.
 *
 * The rotating example is a `<p>` beside the field rather than a live
 * `placeholder` on the input: an attribute cannot be animated, and a real
 * placeholder has to stay put once the user starts typing. The input's own
 * placeholder text remains the truthful fallback for assistive tech, so the
 * rotating copy is aria-hidden decoration.
 */

import { useEffect, useState } from "react";
import { usePageVisible } from "@/hooks/usePageVisible";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useHaptics } from "@/hooks/useHaptics";
import { cn } from "@/components/track/cn";
import SpotlightCard from "@/components/ui/SpotlightCard";

/** Examples rotate through searches that the keyless API answers well. */
const EXAMPLES = [
  "lo-fi beats to study to",
  "Arijit Singh",
  "Daft Punk",
  "rain sounds",
  "Tame Impala",
  "90s Bollywood",
];

/** Mood tiles double as instant searches — every term is a plausible query. */
const MOODS = [
  { label: "Chill", term: "chill lofi", hue: "from-[#4b6cb7]/30 to-[#182848]/30" },
  { label: "Focus", term: "focus instrumental", hue: "from-[#11998e]/30 to-[#38ef7d]/20" },
  { label: "Workout", term: "workout motivation", hue: "from-[#ee0979]/30 to-[#ff6a00]/20" },
  { label: "Late night", term: "late night r&b", hue: "from-[#6441a5]/35 to-[#2a0845]/30" },
  { label: "Throwback", term: "2000s hits", hue: "from-[#f7971e]/30 to-[#ffd200]/20" },
  { label: "Acoustic", term: "acoustic covers", hue: "from-[#8e9eab]/30 to-[#eef2f3]/15" },
];

const ROTATE_MS = 3200;

interface SearchRouteHeroProps {
  /** True once the field has text — the rotating example hides. */
  hasQuery: boolean;
  /** Runs an instant search for `term` through the page's existing path. */
  onPick: (term: string) => void;
}

export default function SearchRouteHero({ hasQuery, onPick }: SearchRouteHeroProps) {
  const reduced = usePrefersReducedMotion();
  const pageVisible = usePageVisible();
  const haptics = useHaptics();
  const [example, setExample] = useState(0);

  // Rotate only while it can actually be seen: an empty field, a document that
  // is on screen, and no reduced-motion request. Otherwise the timer is dead.
  const rotating = !hasQuery && pageVisible && !reduced;

  useEffect(() => {
    if (!rotating) return;
    const id = window.setInterval(() => {
      setExample((i) => (i + 1) % EXAMPLES.length);
    }, ROTATE_MS);
    return () => window.clearInterval(id);
  }, [rotating]);

  return (
    <div className="relative">
      {/* The h1 stays a plain, static heading: the page's existing outline and
          the Topbar's title hand-off both key off it being the first-level
          heading. Motion lives on the decorative layer beneath. */}
      <h1 className="sonic-type-display sonic-hero-title font-bold tracking-tight text-text">
        Search
      </h1>
      {/* Collapse rule (Phase 8): a hairline that draws itself across as the
          title shrinks on scroll — the "this heading has been read" cue, driven
          by the same published scroll property as the size above. */}
      <span aria-hidden className="sonic-hero-title-rule mt-1 block h-px bg-accent/40" />
      <p className="sonic-type-lead mt-1 flex min-h-[1.25rem] items-center gap-1.5 text-muted">
        <span>Find a track by song, artist or album.</span>
        {/* Rotating example, revealed only on the idle state — it disappears the
            moment the user types, so it never competes with their own query.
            Reduced motion swaps the entry animation for a plain conditional
            render of the current example (still useful copy, never a fade).
            aria-hidden: it is a prompt, and the input already carries the real
            accessible label. */}
        {!hasQuery && (
          <span aria-hidden className="relative hidden overflow-hidden sm:inline-block">
            <span
              key={example}
              className="inline-block text-text/70"
              style={
                reduced
                  ? undefined
                  : { animation: "sonic-route-example-in 420ms cubic-bezier(0.22,1,0.36,1) both" }
              }
            >
              &ldquo;{EXAMPLES[example]}&rdquo;
            </span>
          </span>
        )}
      </p>

      {/* Mood tiles. Each is a real 44px+ button that runs one search, so the
          empty search page is a starting point rather than a dead end. */}
      <ul className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {MOODS.map((mood) => (
          <li key={mood.label}>
            <SpotlightCard className="h-full rounded-xl">
              <button
                type="button"
                onClick={() => {
                  haptics("select");
                  onPick(mood.term);
                }}
                aria-label={`Search ${mood.term}`}
                className={cn(
                  "group relative flex h-11 w-full items-center gap-2 overflow-hidden rounded-xl border border-border bg-surface px-3",
                  "text-left text-[13px] font-medium text-text transition-colors duration-[var(--dur-micro)]",
                  "hover:border-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2",
                )}
              >
                {/* Static gradient wash per mood: no filter, no animation, it
                    just differentiates the tiles so the row is scannable. */}
                <span
                  aria-hidden
                  className={cn(
                    "pointer-events-none absolute inset-0 bg-gradient-to-br opacity-80",
                    mood.hue,
                  )}
                />
                <span className="relative truncate">{mood.label}</span>
              </button>
            </SpotlightCard>
          </li>
        ))}
      </ul>
    </div>
  );
}
