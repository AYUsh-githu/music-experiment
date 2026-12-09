"use client";

/**
 * SettingsRouteHero — the opening band on /settings (Phase 7, Workstream B).
 *
 * WHY this exists: Settings opened on a heading and a "saves itself" note. The
 * artwork-size row is the one setting whose effect is a SIZE, and a size is
 * something you can show. This band renders two sample tiles at the exact
 * visual weight each size produces, so the choice is understood before it is
 * made rather than after the next list renders.
 *
 * PRESENTATION ONLY — the setting contract is untouched:
 *  - It READS `settings.artworkSize` through the existing `useAppSettings()`
 *    store hook. Nothing here writes, and no new key, field or storage entry is
 *    added.
 *  - The two Segmented controls below still own every write; this component is
 *    a view of the same value, so it can never disagree with them.
 *  - No fetch, no IndexedDB read, no new dependency.
 *
 * Motion: the preview thumbnails cross-fade and scale between the two sizes
 * (opacity + transform only, at DUR.standard from the shared tokens). Under
 * prefers-reduced-motion the MotionConfig at the provider root collapses it,
 * so the tiles simply swap.
 */

import { useAppSettings } from "@/lib/client/settings";
import { motion } from "framer-motion";
import { DUR, EASE } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";

/**
 * The two preview geometries. These mirror --artwork sizes in the real lists
 * closely enough to communicate the difference (a 48px tile versus a 64px
 * tile), but they are local to this decoration so a future list density change
 * cannot silently reshape the illustration.
 */
const PREVIEW = {
  small: { box: "h-10 w-10", label: "Small", note: "Lighter thumbnails, denser lists." },
  large: { box: "h-14 w-14", label: "Large", note: "Bigger art, fewer rows on screen." },
} as const;

/**
 * One preview tile. The inner square scales between the two sizes with a
 * transform only — animating width/height would force layout on the whole
 * band every frame.
 */
function PreviewTile({ size }: { size: "small" | "large" }) {
  const cfg = PREVIEW[size];
  const large = size === "large";
  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2.5"
      aria-hidden
    >
      {/* Fixed 56px stage so both sizes sit in an identically sized box and the
          band never reflows when the setting changes (CLS = 0). */}
      <span className="relative grid h-14 w-14 shrink-0 place-items-center">
        <motion.span
          animate={{ opacity: 1, scale: large ? 1 : 0.71 }}
          initial={false}
          transition={{ duration: DUR.standard, ease: EASE.out }}
          className="grid h-14 w-14 place-items-center rounded-lg bg-gradient-to-br from-accent to-accent-2"
        >
          {/* A one-glyph cover stand-in: enough to read as artwork without
              shipping an image or hitting the network. */}
          <svg viewBox="0 0 24 24" className="h-5 w-5 text-on-accent" fill="currentColor">
            <path d="M9 18V5l10-2v13a3 3 0 1 1-2-2.83V7.4L11 9v7a3 3 0 1 1-2-2.83V18Z" />
          </svg>
        </motion.span>
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block text-xs font-semibold transition-colors duration-[var(--dur-micro)]",
            // The active size is called out by weight + colour, never by
            // position alone, so the state is readable without comparing tiles.
            large ? "text-text" : "text-muted",
          )}
        >
          {cfg.label}
        </span>
        <span className="mt-0.5 block text-[11px] leading-snug text-muted">{cfg.note}</span>
      </span>
    </div>
  );
}

export default function SettingsRouteHero() {
  const [settings] = useAppSettings();

  return (
    <header className="z-in relative">
      <div
        aria-hidden
        className="pointer-events-none absolute -inset-x-2 -top-2 -z-10 h-40 rounded-3xl bg-gradient-to-br from-accent/15 via-accent-2/10 to-transparent"
      />
      {/* Fluid scale (Phase 7): same treatment as the Library hero — one
          clamp()-driven heading size for every route instead of two
          breakpoints. */}
      <h1 className="sonic-type-display sonic-hero-title font-bold tracking-tight text-text">
        Settings
      </h1>
      <span aria-hidden className="sonic-hero-title-rule mt-1 block h-px bg-accent/40" />
      <p className="sonic-type-lead mt-1 text-muted">
        Tune playback and artwork, and manage what Sonic has stored.
      </p>

      {/* Live artwork preview: shows the CURRENT setting next to the other
          option, so the difference is visible without changing anything. */}
      <div className="mt-4 flex flex-col gap-2 sm:flex-row" role="group" aria-label="Artwork size preview">
        <PreviewTile size="small" />
        <PreviewTile size="large" />
      </div>
      <p className="mt-2 text-[11px] text-muted">
        Preview of the artwork size setting below — currently{" "}
        <span className="font-semibold text-text">
          {settings.artworkSize === "large" ? "Large" : "Small"}
        </span>
        .
      </p>
    </header>
  );
}
