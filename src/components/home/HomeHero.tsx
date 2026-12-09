"use client";

/**
 * HomeHero — the cinematic landing banner.
 *
 * Three responsibilities, all presentation:
 *   1. A post-mount, time-aware greeting + kinetic headline (SplitText).
 *   2. A spotlight carousel of the strongest tracks already in memory
 *      (recent history, then trending) — auto-advances, pauses on hover, on
 *      offscreen, on tab-hide and under reduced motion; swipe + arrow-key
 *      operable; progress segments double as jump targets.
 *   3. An artwork-tinted aurora that morphs per slide by writing ONE custom
 *      property on a ref (no React state, no re-render per frame).
 *
 * Data contract: this component fetches NOTHING. HomeView already holds
 * `trending` and `history`; the hero only decides which of those to feature.
 * Playback goes through the same `onPlay` callbacks HomeView already passes to
 * its shelves, so `requestPlay` / `requestPlayQueue` semantics are unchanged.
 *
 * WHY no audio analysis anywhere: the aurora tint comes from the artwork URL it
 * already renders, never from the shared <audio> element. Creating an
 * AudioContext/MediaElementSource on a cross-origin stream can silence playback,
 * so nothing here touches audio data.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Track } from "@/lib/types";
import type { TrackWithMeta } from "@/components/home/TrackCardRow";
import { usePlayer } from "@/lib/client/PlayerContext";
import { usePageVisible } from "@/hooks/usePageVisible";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useCanHover } from "@/hooks/useCanHover";
import { useHaptics } from "@/hooks/useHaptics";
import { useLocalArtworkColor } from "@/hooks/useLocalArtworkColor";
import { DUR, EASE } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";
import SplitText from "@/components/ui/SplitText";
import EqualizerBars from "@/components/ui/EqualizerBars";
import SpecularGlare from "@/components/player/SpecularGlare";
import { Pause, Play, ChevronLeft, ChevronRight } from "@/components/ui/icons";

/** How long each slide dwells before advancing. Long enough to read a title. */
const SLIDE_MS = 6500;
/** Featured count cap — more than this and the hero is just a shelf. */
const MAX_SLIDES = 5;

interface HomeHeroProps {
  /** Newest-first history, already deduped by HomeView. */
  history: TrackWithMeta[];
  /** Trending shelf, in server order. */
  trending: Track[];
  /** Seeds the whole trending shelf as the queue, starting at the slide. */
  onPlayQueue: (index: number) => void;
  /** Plays one track (history slides use the single-track bridge path). */
  onPlaySingle: (track: Track) => void;
}

/** One featured slide plus where it came from, because the play path differs. */
interface Slide {
  track: TrackWithMeta;
  /** Index into the trending array, or -1 for a history-derived slide. */
  trendingIndex: number;
}

/**
 * Time-aware greeting. Computed in an effect (not during render) so the
 * server-rendered markup and the first client paint agree — reading the clock
 * during render is a hydration mismatch waiting to happen under PPR.
 */
function greetingFor(hour: number): string {
  if (hour < 5) return "Still up?";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/* Nothing to subscribe to: the greeting is a per-mount read of the clock. */
const noSubscribe = () => () => {};
/* Server + hydration snapshot is the neutral fallback, so SSR HTML and the
   first client render match. The next client snapshot reads the real hour. */
const greetingServer = () => null;
const greetingClient = () => greetingFor(new Date().getHours());

export default function HomeHero({
  history,
  trending,
  onPlayQueue,
  onPlaySingle,
}: HomeHeroProps) {
  const reduced = usePrefersReducedMotion();
  const canHover = useCanHover();
  const pageVisible = usePageVisible();
  const haptics = useHaptics();
  const { currentTrack, playing, togglePlay } = usePlayer();

  // Mount-only clock read via the same SSR-safe external-store pattern the
  // capability hooks use: React renders the server snapshot (null) for SSR and
  // hydration, then the real hour — no setState-in-effect, no cascading render,
  // no hydration mismatch.
  const greeting = useSyncExternalStore(noSubscribe, greetingClient, greetingServer);

  /* ------------------------------ slides ------------------------------- */
  const slides = useMemo<Slide[]>(() => {
    const out: Slide[] = [];
    const seen = new Set<string>();
    // History first: something the user already chose beats a generic chart.
    for (const track of history) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      out.push({ track, trendingIndex: trending.findIndex((t) => t.id === track.id) });
      if (out.length >= MAX_SLIDES) return out;
    }
    for (let i = 0; i < trending.length && out.length < MAX_SLIDES; i++) {
      const track = trending[i];
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      out.push({ track, trendingIndex: i });
    }
    return out;
  }, [history, trending]);

  const [index, setIndex] = useState(0);
  // Clamp during render instead of resetting in an effect: when the shelf
  // shrinks (history clears, fetch retries) an out-of-range index would crash
  // on slides[index]; deriving a safe index keeps state and view consistent
  // with no setState-in-effect.
  const active = slides.length > 0 ? Math.min(index, slides.length - 1) : 0;
  const slide = slides[active] ?? null;

  /* --------------------------- auto-advance ---------------------------- */
  // Paused by: reduced motion, a hidden tab, the pointer resting on the hero,
  // keyboard focus inside it, or the hero being scrolled out of view. Each of
  // those is a reason the user is not reading a slide that is about to vanish.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [onscreen, setOnscreen] = useState(true);
  const liveness = useRef<HTMLDivElement | null>(null);

  // IntersectionObserver on the hero; a banner scrolled away must not keep a
  // timer running (spec: pause looping animations when offscreen).
  useEffect(() => {
    const node = liveness.current;
    if (!node || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setOnscreen(entry.isIntersecting);
      },
      { threshold: 0.25 },
    );
    io.observe(node);
    return () => io.disconnect();
  }, []);

  const autoplay = !reduced && pageVisible && onscreen && !hovered && !focused && slides.length > 1;

  useEffect(() => {
    if (!autoplay) return;
    const id = window.setInterval(() => {
      setIndex((i) => (i + 1) % slides.length);
    }, SLIDE_MS);
    return () => window.clearInterval(id);
  }, [autoplay, slides.length]);

  const goTo = useCallback((next: number) => {
    setIndex(next);
  }, []);

  const step = useCallback(
    (delta: number) => {
      setIndex((i) => (i + delta + slides.length) % slides.length);
      haptics("select");
    },
    [slides.length, haptics],
  );

  /* ------------------------- aurora tint morph ------------------------- */
  // The artwork's own dominant colour, extracted once per slide from a hidden
  // CORS image (never from the shared <audio>). While the scan is pending the
  // hero keeps the brand accent, so it never flashes an unrelated hue.
  const tint = useLocalArtworkColor(slide?.track.artwork);
  const auroraRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = auroraRef.current;
    if (!node) return;
    // One custom property on a ref — the two aurora layers in globals.css read
    // it, so no per-frame JS and no re-render. Cleared when the scan fails so
    // the layers fall back to their accent gradients.
    if (tint) node.style.setProperty("--hero-tint", tint);
    else node.style.removeProperty("--hero-tint");
  }, [tint]);

  /* ------------------------------- play -------------------------------- */
  const isCurrent = !!slide && currentTrack?.id === slide.track.id;
  const isPlayingCurrent = isCurrent && playing;

  const handlePrimary = () => {
    if (!slide) return;
    haptics("tap");
    if (isCurrent) {
      togglePlay();
      return;
    }
    // Preserve the existing bridge semantics: a trending-derived slide seeds
    // the trending shelf as a queue so NEXT walks the chart; a history-derived
    // slide is a single track. Same calls HomeView already makes.
    if (slide.trendingIndex >= 0) onPlayQueue(slide.trendingIndex);
    else onPlaySingle(slide.track);
  };

  /* ------------------------------ render -------------------------------- */
  if (!slide) return null;

  return (
    <div
      ref={liveness}
      onPointerEnter={canHover ? () => setHovered(true) : undefined}
      onPointerLeave={canHover ? () => setHovered(false) : undefined}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={() => setFocused(false)}
      // Arrow keys move between slides; the tablist below is the ARIA surface.
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          step(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          step(-1);
        }
      }}
      className="z-in sonic-hero relative isolate overflow-hidden rounded-3xl border border-border"
    >
      {/* Tinted aurora: two stacked layers crossfading between slides. Both are
          pre-blurred static gradients (filter is never animated). */}
      <div ref={auroraRef} aria-hidden className="pointer-events-none absolute inset-0 -z-10">
        <div className="sonic-hero-aurora absolute inset-0" />
      </div>

      <div className="relative grid gap-6 p-5 sm:p-7 lg:grid-cols-[1.15fr_1fr] lg:items-center lg:gap-10 lg:p-9">
        {/* ---------------------------- copy ---------------------------- */}
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-accent-2">
            {greeting ?? "Welcome"}
          </p>

          <SplitText
            key={`${slide.track.id}-headline`}
            text={slide.track.title}
            as="h1"
            className="sonic-type-hero mt-2 font-bold text-text"
          />
          <p className="mt-2 truncate text-sm text-muted sm:text-base">{slide.track.artist}</p>

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handlePrimary}
              aria-label={
                isPlayingCurrent
                  ? `Pause ${slide.track.title}`
                  : `Play ${slide.track.title} by ${slide.track.artist}`
              }
              aria-current={isCurrent ? "true" : undefined}
              className={cn(
                "inline-flex h-12 items-center gap-2 rounded-full bg-accent px-6 text-sm font-semibold text-on-accent",
                "shadow-lg shadow-accent/30 transition-[transform,opacity,background-color] active:scale-[0.97] hover:bg-accent-2",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2 focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
                { "hover:-translate-y-0.5": canHover },
              )}
              style={{
                transitionDuration: `${DUR.instant * 1000}ms`,
                transitionTimingFunction: `cubic-bezier(${EASE.out.join(",")})`,
              }}
            >
              {isPlayingCurrent ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
              {isPlayingCurrent ? "Pause" : "Play"}
            </button>

            {isPlayingCurrent && (
              <span className="inline-flex items-center gap-2 text-xs font-medium text-text/80">
                <EqualizerBars playing={playing} bars={3} />
                Now playing
              </span>
            )}
          </div>

          {/* Progress segments double as jump buttons and the carousel's
              accessible control surface. */}
          {slides.length > 1 && (
            <div
              role="tablist"
              aria-label="Featured tracks"
              className="mt-6 flex items-center gap-2"
            >
              {slides.map((s, i) => (
                <button
                  key={s.track.id}
                  type="button"
                  role="tab"
                  aria-selected={i === active}
                  aria-label={`${s.track.title} by ${s.track.artist}`}
                  onClick={() => goTo(i)}
                  // 44px targets without 44px visual weight: the bar is 4px,
                  // the padded hit area is not.
                  className="group relative flex h-11 flex-1 items-center focus-visible:outline-none"
                >
                  <span className="relative h-1 w-full overflow-hidden rounded-full bg-[var(--hero-seg-track)]">
                    <span
                      className="absolute inset-0 origin-left rounded-full bg-[var(--hero-seg-fill)]"
                      style={{
                        transform: `scaleX(${i < active ? 1 : i > active ? 0 : 1})`,
                        // Only the ACTIVE segment carries the fill timer; the
                        // others are solid (past) or empty (future).
                        animation:
                          i === active && autoplay
                            ? `sonic-hero-seg ${SLIDE_MS}ms linear forwards`
                            : undefined,
                        opacity: i === active ? 1 : i < active ? 0.55 : 0.25,
                        transition: reduced ? undefined : `opacity ${DUR.quick}s`,
                      }}
                    />
                  </span>
                  <span className="absolute inset-0 rounded-full ring-0 ring-accent-2 group-focus-visible:ring-2" />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* --------------------------- artwork --------------------------- */}
        {/* A5: the art is capped, not merely max-width'd. With only `max-w`
            the square grew with the column — 617px at 1920 — which made the
            whole hero 64% of the viewport and pushed every shelf to the fold
            edge. `clamp(220px, 34vmin, 420px)` keeps a confident square on a
            phone (220px floor) while refusing to scale past 420px on a large
            display, so the hero reads as a banner rather than a splash screen.
            `justify-self` centres it in its grid cell once capped. */}
        <div className="sonic-glare-host relative order-first mx-auto w-full max-w-[clamp(220px,34vmin,420px)] lg:order-none lg:mx-0 lg:max-w-[clamp(220px,34vmin,420px)] lg:justify-self-end">
          <div className="relative aspect-square w-full overflow-hidden rounded-2xl bg-surface-2 sonic-art-shadow">
            {/* Specular glare (Phase 8.5): the same pointer-linked highlight the
                shelf cards use, on the largest image in the app — where a glass
                reflection is most convincing. Rendered LAST so it sits over the
                slide images rather than under them; inert on touch, removed
                under reduced motion, and it writes only two custom properties
                once per animation frame. */}
            {/* Every slide is rendered and cross-faded by opacity: swapping
                `src` would blank the tile mid-transition and cost a repaint. */}
            {slides.map((s, i) => (
              // eslint-disable-next-line @next/next/no-img-element -- hero art; plain img keeps one element per slide for the crossfade
              <img
                key={s.track.id}
                src={s.track.artwork}
                alt={i === active ? `${s.track.title} album art` : ""}
                aria-hidden={i === active ? undefined : true}
                loading={i === 0 ? "eager" : "lazy"}
                className="absolute inset-0 h-full w-full object-cover transition-opacity duration-[var(--dur-page)] ease-[var(--ease-standard)]"
                style={{ opacity: i === active ? 1 : 0 }}
              />
            ))}
            <SpecularGlare className="rounded-2xl" />
          </div>

          {slides.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => step(-1)}
                aria-label="Previous featured track"
                className="absolute left-2 top-1/2 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--art-scrim)] text-[var(--art-scrim-text)] backdrop-blur-sm transition-opacity hover:bg-[var(--art-scrim-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2 sm:flex"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
              <button
                type="button"
                onClick={() => step(1)}
                aria-label="Next featured track"
                className="absolute right-2 top-1/2 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--art-scrim)] text-[var(--art-scrim-text)] backdrop-blur-sm transition-opacity hover:bg-[var(--art-scrim-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2 sm:flex"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
