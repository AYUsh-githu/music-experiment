"use client";

/**
 * LibraryRouteHero — the opening band on /library (Phase 7, Workstream B).
 *
 * WHY this exists: /library opened on a bare h1 and a subtitle, while Home and
 * Search had cinematic openings. The Library is the one route where the user
 * owns real data, so its hero shows that data: three live stat tiles plus the
 * milestone chip row it already had, promoted from a small block above the tabs
 * into a proper headline band.
 *
 * DATA CONTRACT — nothing new is fetched and nothing new is stored:
 *  - The counts come from the SAME three reads (getFavorites / getHistory /
 *    getPlaylists) the tabs below and LibraryBadges already perform, deduped by
 *    track id with the same helper rule the History tab applies, so a "N plays"
 *    tile can never disagree with the History list on screen.
 *  - Mutation signals are the SAME ones the page already listens to
 *    (LIBRARY_UPDATED_EVENT + the cross-tab `storage` event), so no additional
 *    subscription surface is introduced.
 *
 * WHY the skeleton is only shown when the read is genuinely slow: the reads hit
 * IndexedDB and usually resolve inside a frame; flashing skeletons for that
 * would be worse than showing nothing. useDeferredLoading's delay gate is the
 * same one every other section of the app uses.
 *
 * Decorative motion is transform/opacity only: the tiles fade+rise once on
 * mount (via revealTransition, so they can never drift from the global rhythm)
 * and the figures count up through AnimatedNumber. Under prefers-reduced-motion
 * the count finishes immediately and MotionConfig collapses the rise.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { getFavorites, getHistory, getPlaylists } from "@/lib/client/db";
import { subscribeFavoritesBus } from "@/lib/client/favoritesStore";
import { LIBRARY_UPDATED_EVENT } from "@/lib/client/PlayerContext";
import { useDeferredLoading } from "@/hooks/useDeferredLoading";
import { motion } from "framer-motion";
import { revealTransition } from "@/lib/client/motion";
import AnimatedNumber from "@/components/ui/AnimatedNumber";
import { Clock, Heart, Library, Search } from "@/components/ui/icons";
import { cn } from "@/components/track/cn";

/** The three figures the hero reports; every field is a plain length. */
interface LibraryStats {
  favorites: number;
  plays: number;
  playlists: number;
}

const ZERO_STATS: LibraryStats = { favorites: 0, plays: 0, playlists: 0 };

/**
 * One stat tile: icon, big animated figure, label. The figure is the only
 * number on screen for that metric, so the icon is decorative and the label is
 * the accessible name's tail — together they read as "12 favorites".
 */
function StatTile({
  icon,
  value,
  label,
  index,
}: {
  icon: "heart" | "clock" | "library";
  value: number;
  label: string;
  /** Stagger slot — keeps the tiles' entrance inside the shared STAGGER budget. */
  index: number;
}) {
  const Icon = icon === "heart" ? Heart : icon === "clock" ? Clock : Library;
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={revealTransition(index)}
      className="sonic-glass-card flex min-w-0 flex-col gap-1 rounded-xl px-4 py-3"
    >
      <span className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-muted">
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {label}
      </span>
      <span className="text-2xl font-bold tabular-nums tracking-tight text-text">
        {/* AnimatedNumber renders BOTH the visible figure (aria-hidden) and an
            sr-only settled twin, so a screen reader hears one final number. */}
        <AnimatedNumber value={value} />
      </span>
    </motion.div>
  );
}

interface LibraryRouteHeroProps {
  /**
   * Changes whenever the library was mutated (the page bumps it on the same
   * events that revalidate the tabs), so the counters re-read in step with the
   * lists instead of only on mount.
   */
  refreshKey?: number;
}

export default function LibraryRouteHero({
  refreshKey = 0,
}: LibraryRouteHeroProps) {
  const [stats, setStats] = useState<LibraryStats | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      // The db layer is non-throwing by contract, but one surprising rejection
      // must not blank the hero: fall back to zeros rather than an error.
      try {
        const [favorites, history, playlists] = await Promise.all([
          getFavorites(),
          getHistory(),
          getPlaylists(),
        ]);
        if (cancelled) return;
        // Count DISTINCT tracks in history: recordPlay only skips a write when
        // the LAST row matches, so A → B → A legitimately stores A twice. The
        // History tab dedupes by id; counting raw rows here would show "N plays"
        // higher than the list the user can actually see.
        const distinctPlays = new Set(history.map((t) => t.id)).size;
        setStats({
          favorites: favorites.length,
          plays: distinctPlays,
          playlists: playlists.length,
        });
      } catch {
        if (!cancelled) setStats(ZERO_STATS);
      }
    };

    void load();
    // Same signals the library tabs revalidate on. Both are cheap and already
    // consumed elsewhere on the page; this adds no new event type.
    window.addEventListener(LIBRARY_UPDATED_EVENT, load);
    const unsubFavorites = subscribeFavoritesBus(() => {
      void load();
    });
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && !e.key.startsWith("sonic.")) return;
      void load();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener(LIBRARY_UPDATED_EVENT, load);
      unsubFavorites();
      window.removeEventListener("storage", onStorage);
    };
  }, [refreshKey]);

  // Deferred gate: only show placeholders when the IndexedDB read clearly
  // outlives a fast response, and hold them briefly so a slow read does not
  // flash its placeholders in and straight out.
  const showSkeleton = useDeferredLoading(stats === null, {
    delay: 120,
    minDisplay: 350,
  });

  const total = useMemo(() => {
    if (!stats) return 0;
    return stats.favorites + stats.plays + stats.playlists;
  }, [stats]);

  return (
    <header className="z-in relative">
      {/* Decorative wash behind the band. A static gradient (no filter, no
          animation) so it costs nothing and cannot affect the scroll container. */}
      <div
        aria-hidden
        className="pointer-events-none absolute -inset-x-2 -top-2 -z-10 h-40 rounded-3xl bg-gradient-to-br from-accent/15 via-accent-2/10 to-transparent"
      />
      {/* sonic-type-display (fluid 28→44px) replaces the fixed text-3xl/4xl
          pair so the page heading rides the shared fluid scale — one system
          for every route's hero instead of two hard breakpoints.
          `sonic-hero-title` additionally collapses it as the page scrolls
          (Phase 8), driven by the :root scroll property — see globals.css. */}
      <h1 className="sonic-type-display sonic-hero-title font-bold tracking-tight text-text">
        Library
      </h1>
      <span
        aria-hidden
        className="sonic-hero-title-rule mt-1 block h-px bg-accent/40"
      />
      <p className="sonic-type-lead mt-1 text-muted">
        Your favorites, playlists and play history.
      </p>
      {/* Empty-library call to action: the tiles below would all read 0, so
          point somewhere useful instead of leaving a wall of zeroes. */}
      {stats !== null && total === 0 && (
        <Link
          href="/search"
          className={cn(
            "mt-3 inline-flex h-11 items-center gap-2 rounded-lg bg-accent px-4 text-sm font-semibold text-on-accent",
            "transition-colors duration-[var(--dur-micro)] hover:bg-accent-2 active:scale-[0.98]",
          )}
        >
          <Search className="h-4 w-4" aria-hidden />
          Find your first song
        </Link>
      )}

      {/* Stat band. Fixed three-column grid at sm+ and a 3-up grid on phones
          too (each tile is narrow enough at 360px); the tiles never reflow on
          load because the grid is defined before any data arrives. */}
      <div
        className="mt-4 grid grid-cols-3 gap-2 sm:gap-3"
        aria-label="Library totals"
        role="group"
      >
        {showSkeleton || stats === null ? (
          // Placeholders mirror the tile geometry exactly (same padding, same
          // two-line rhythm) so the real figures drop in with zero layout shift.
          <>
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="sonic-glass-card flex flex-col gap-2 rounded-xl px-4 py-3"
                aria-hidden
              >
                <span className="h-2.5 w-12 rounded bg-surface-2" />
                <span className="h-6 w-8 rounded bg-surface-2" />
              </div>
            ))}
          </>
        ) : (
          <>
            <StatTile
              icon="heart"
              value={stats.favorites}
              label="Favorites"
              index={0}
            />
            <StatTile
              icon="clock"
              value={stats.plays}
              label="Played"
              index={1}
            />
            <StatTile
              icon="library"
              value={stats.playlists}
              label="Playlists"
              index={2}
            />
          </>
        )}
      </div>
    </header>
  );
}
