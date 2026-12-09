"use client";

/**
 * FirstRunHero — the cold-start landing band.
 *
 * Shown only when the user has never played anything (history is empty). On that
 * first visit Home has no personal data, so a "trending" shelf alone is a weak
 * opening: it asks the user to browse before it has given them a reason to.
 * This block answers the two questions a new user actually has — "where do I
 * start?" and "just give me something" — and both answers use paths that already
 * exist:
 *
 *   Find music  → a plain `<Link href="/search">`. No routing change, no new
 *                 data path; /search already owns its own fetch + abort guard.
 *   Surprise me → picks from the `trending` array HomeView has ALREADY fetched
 *                 and hands it to the same `onPlaySingle` (→ `requestPlay`) the
 *                 hero and the shelves use. Zero network, zero new contract.
 *
 * WHY no DiscoveryWheel here: that wheel lives further down the same page and
 * is the full-page tool for the same job. Offering two dials would be noise, so
 * this is the single, decisive one-tap version for the first visit only.
 *
 * WHY the artwork card is a stack of three static tiles rather than a real
 * carousel: there is nothing to advance through yet. The stack is a poster — it
 * says "there is music in here" without pretending to be interactive.
 *
 * Motion: CSS keyframes on transform/opacity only, each gated by an inline
 * animation name that is omitted under reduced motion. Nothing loops, so nothing
 * needs an intersection/visibility gate.
 */

import { useCallback, useMemo } from "react";
import Link from "next/link";
import type { Track } from "@/lib/types";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useHaptics } from "@/hooks/useHaptics";
import { useMagnetic, MAGNETIC_TRANSFORM } from "@/hooks/useMagnetic";
import { cn } from "@/components/track/cn";
import { Search as SearchIcon, Sparkle, ArrowRight } from "@/components/ui/icons";

interface FirstRunHeroProps {
  /** The already-fetched trending shelf — the only pool this block draws from. */
  trending: Track[];
  /** Single-track play path, identical to the one HomeView's shelves use. */
  onPlaySingle: (track: Track) => void;
  /** True while the trending request is still in flight (disables the CTA). */
  loading: boolean;
}

/** Decorative poster tiles taken from the front of the trending shelf. */
const POSTER_TILES = 3;

export default function FirstRunHero({ trending, onPlaySingle, loading }: FirstRunHeroProps) {
  const reduced = usePrefersReducedMotion();
  const haptics = useHaptics();
  // Magnetic pull on the primary CTA (desktop, pointer-fine, motion-allowed).
  // Destructured at the top for the same reason TrackCard does it: the refs
  // lint rule cannot tell a chained `magnetic.active` (a plain boolean) from a
  // render-time read of the hook's ref, so the bindings are pulled out first.
  const { ref: magneticRef, handlers: magneticHandlers, active: magneticActive } =
    useMagnetic();

  const poster = useMemo(() => trending.slice(0, POSTER_TILES), [trending]);
  const canSurprise = trending.length > 0;

  const handleSurprise = useCallback(() => {
    if (!canSurprise) return;
    haptics("select");
    // The dice roll happens here, once, from a pool that is already in memory.
    const picked = trending[Math.floor(Math.random() * trending.length)];
    if (picked) onPlaySingle(picked);
  }, [canSurprise, trending, haptics, onPlaySingle]);

  return (
    <section
      aria-labelledby="first-run-heading"
      className="z-in sonic-hero relative isolate overflow-hidden rounded-3xl border border-border"
    >
      {/* Same aurora language as the main hero, with no per-slide tint: there is
          no "current" track yet, so it keeps the brand accent rather than
          borrowing colour from a song the user has not chosen. */}
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
        <div className="sonic-hero-aurora absolute inset-0" />
      </div>

      <div className="relative grid gap-6 p-5 sm:p-7 lg:grid-cols-[1.15fr_1fr] lg:items-center lg:gap-10 lg:p-9">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-accent-2">
            Welcome to Sonic
          </p>

          {/* Plain heading, not SplitText: this renders on the very first paint
              of a brand-new install, and the one thing that must never animate
              itself into a delay is the first sentence a user reads. */}
          <h1
            id="first-run-heading"
            className="sonic-type-hero mt-2 font-bold text-text"
            style={
              reduced
                ? undefined
                : { animation: "sonic-route-example-in 520ms cubic-bezier(0.22,1,0.36,1) both" }
            }
          >
            Your first listen is one tap away.
          </h1>
          <p className="mt-3 max-w-md text-sm text-muted sm:text-base">
            Search for anything by song or artist, or let Sonic pick something from
            today&apos;s trending chart. No account, no library required.
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            {/* Primary: "Find music" is a link, not a scripted navigate — it keeps
                middle-click / open-in-new-tab working like every other in-app
                link. The magnetic hook only writes custom properties, so this
                anchor's own classes still own the transform composition. */}
            <Link
              href="/search"
              ref={magneticRef as React.Ref<HTMLAnchorElement>}
              {...magneticHandlers}
              onClick={() => haptics("tap")}
              className={cn(
                "inline-flex h-12 items-center gap-2 rounded-full bg-accent px-6 text-sm font-semibold text-on-accent",
                "shadow-lg shadow-accent/30 transition-[transform,opacity,background-color] duration-[var(--dur-micro)]",
                "hover:bg-accent-2 active:scale-[0.97]",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2 focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
              )}
              style={{
                // Shared composition helper from the hook, so this CTA and the
                // card FABs can never drift on the fallback values.
                transform: magneticActive ? MAGNETIC_TRANSFORM : undefined,
              }}
            >
              <SearchIcon className="h-5 w-5" aria-hidden />
              Find music
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>

            {/* Secondary: plays a real chart track through the existing bridge. */}
            <button
              type="button"
              onClick={handleSurprise}
              disabled={!canSurprise}
              aria-label="Play a random trending track"
              className={cn(
                "inline-flex h-12 items-center gap-2 rounded-full border border-border bg-surface-2 px-5 text-sm font-semibold text-text",
                "transition-[transform,opacity,background-color] duration-[var(--dur-micro)]",
                "hover:bg-border active:scale-[0.97]",
                "disabled:cursor-not-allowed disabled:opacity-50",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2 focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
              )}
            >
              <Sparkle className="h-4 w-4 text-accent-2" aria-hidden />
              {loading && !canSurprise ? "Loading…" : "Surprise me"}
            </button>
          </div>

          {/* Live region: the chart pool's size is the one number that tells a
              new user the app is actually stocked. aria-live is polite because
              it changes once, when the fetch lands. */}
          <p className="mt-3 min-h-[1.25rem] text-xs text-muted" aria-live="polite">
            {canSurprise
              ? `${trending.length} tracks trending right now`
              : loading
                ? "Fetching today's chart…"
                : "The chart is unavailable — search works regardless."}
          </p>
        </div>

        {/* -------------------------- poster stack -------------------------- */}
        <div aria-hidden className="relative order-first mx-auto w-full max-w-[320px] lg:order-none lg:mx-0 lg:max-w-none">
          <div className="relative aspect-square w-full">
            {/* Three offset tiles: each is a fixed rotation/translate (no loop),
                so the stack costs three compositor layers that never change. */}
            {[
              "left-[10%] top-[6%] w-[62%] -rotate-6 opacity-40",
              "left-[22%] top-[10%] w-[62%] rotate-3 opacity-65",
              "left-[16%] top-[16%] w-[66%] rotate-0 opacity-100",
            ].map((cls, i) => {
              const art = poster[i]?.artwork ?? poster[0]?.artwork;
              return (
                <div
                  key={cls}
                  className={cn(
                    "absolute aspect-square overflow-hidden rounded-2xl border border-border bg-surface-2 sonic-art-shadow",
                    cls,
                  )}
                  style={
                    reduced
                      ? undefined
                      : {
                          animation: `sonic-route-example-in ${480 + i * 90}ms cubic-bezier(0.22,1,0.36,1) both`,
                        }
                  }
                >
                  {art && (
                    // eslint-disable-next-line @next/next/no-img-element -- poster art; a plain img keeps this dependency-free and matches the hero
                    <img
                      src={art}
                      alt=""
                      loading={i === 2 ? "eager" : "lazy"}
                      className="h-full w-full object-cover"
                    />
                  )}
                </div>
              );
            })}
            {/* Empty slots until the chart arrives: keeps the poster's silhouette
                stable so the copy beside it never jumps when the fetch lands. */}
            {poster.length === 0 && (
              <div className="absolute inset-0 rounded-2xl border border-dashed border-border" />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
