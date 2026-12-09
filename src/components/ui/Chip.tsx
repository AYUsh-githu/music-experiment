"use client";

/**
 * Chip — one pill of a category row (search's content types, library's sections).
 *
 * Extracted from the search page's private `CategoryChip` rather than copied, so
 * the two routes cannot drift into two different-looking chip rows that are the
 * same control. The markup is byte-for-byte what search rendered before.
 *
 * WHY the pill is an inner element: the chip reads best at 32px, but rule 3
 * requires a 44px hit area — so the BUTTON is h-11 (an invisible, full-size tap
 * target) and the visible pill is the span inside it.
 *
 * `unavailable` renders the chip genuinely disabled (not a click handler that
 * does nothing) with the reason in its tooltip. Both pages have categories the
 * data cannot back — podcasts and audiobooks on search, albums and artists in an
 * empty library — and a chip that opens an empty list is worse than one that
 * says why it cannot work yet.
 *
 * `icon` is optional for the same reason the pill is a span: search and library
 * run their chip rows without glyphs, settings labels each section with one, and
 * all three must stay ONE component or they drift into three look-alikes.
 *
 * MOTION. Two things, both from the taxonomy's "segmented controls" family:
 *
 *  1. Press feedback. The chip used to change colour only on release, so a tap
 *     produced no acknowledgement until the data came back. `active:` scale is
 *     the transform-only equivalent of "I got your press" and costs no layout.
 *  2. A travelling active pill. Selection used to teleport: one pill lost its
 *     fill and a neighbour gained one, which reads as two objects swapping
 *     rather than one choice moving. `layoutId` makes the fill a single element
 *     that slides between chips, so the row answers "which one did I pick" with
 *     motion instead of colour. This is the same device the sidebar nav already
 *     uses, so the app has one grammar for "the selection moved".
 *
 * The group id comes from `ChipRow` via context rather than a literal, because
 * two chip rows on one screen must not fight over the same `layoutId` —
 * framer-motion would morph the fill between unrelated rows. A Chip rendered
 * outside a ChipRow simply keeps the old static fill; it degrades, it does not
 * break.
 *
 * Reduced motion drops the travel (a slide across the row is the part that
 * simulates movement) and keeps the press scale, which is a 2-3px displacement
 * rather than a journey.
 */
import {
  createContext,
  useContext,
  type ComponentType,
  type SVGProps,
} from "react";
import { motion } from "framer-motion";
import { DUR, EASE } from "@/lib/client/motion";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { cn } from "@/components/track/cn";

/** Supplies the row-scoped `layoutId` namespace to the chips inside it. */
const ChipGroupContext = createContext<string | null>(null);

/**
 * Wraps a row of Chips. Renders NO element of its own — the pages keep their
 * existing `<nav>` / `role="group"` containers, their scroll-spy ids and their
 * edge-fade classes exactly as they were. Its only job is to give a row a
 * private motion identity.
 */
export function ChipRow({
  group,
  children,
}: {
  /** Stable, unique-per-row namespace, e.g. "search-scope". */
  group: string;
  children: React.ReactNode;
}) {
  return (
    <ChipGroupContext.Provider value={group}>
      {children}
    </ChipGroupContext.Provider>
  );
}

export default function Chip({
  label,
  active,
  onClick,
  unavailable,
  icon: Icon,
}: {
  label: string;
  active: boolean;
  onClick?: () => void;
  /** Why this category cannot work yet, e.g. "No podcast source in this app yet". */
  unavailable?: string;
  /** Leading glyph from ui/icons. Decorative — `label` is the accessible name. */
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
}) {
  const disabled = Boolean(unavailable);
  const groupId = useContext(ChipGroupContext);
  const reducedMotion = usePrefersReducedMotion();
  // Only the ACTIVE chip renders the travelling fill, so exactly one node in
  // the row owns the layoutId — which is what lets it morph between siblings.
  const travels = active && !disabled && !!groupId && !reducedMotion;
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      title={unavailable}
      onClick={onClick}
      // `snap-start` pairs with `snap-x` on the row: on a phone the row
      // overflows, and without a snap point a flick stops with two half-visible
      // chips and no way to tell which is which.
      className="group flex h-11 shrink-0 snap-start items-center rounded-full focus-visible:outline-none"
    >
      <span
        className={cn(
          "relative flex h-8 items-center rounded-full px-4 text-xs font-semibold",
          // transform is listed alongside colour so the press scale animates
          // too; it was colour-only, which made the chip feel inert under a
          // finger and invisible on touch devices where hover never fires.
          "transition-[color,background-color,border-color,transform] duration-[var(--dur-micro)]",
          "group-active:scale-[0.97]",
          {
            // When the fill travels, the pill must not paint its own — two
            // accent rects would double up and the old one would flash before
            // the slide finishes. Text still needs the on-accent colour.
            "text-on-accent": active && travels,
            "bg-accent text-on-accent": active && !travels,
            "border border-border bg-surface text-muted group-hover:border-accent/50 group-hover:text-text":
              !active && !disabled,
            "cursor-not-allowed border border-dashed border-border text-muted/60 group-active:scale-100":
              disabled,
          },
        )}
      >
        {travels && (
          <motion.span
            layoutId={`${groupId}-chip-pill`}
            aria-hidden
            // The travelling fill is decoration; the chip's own text carries the
            // label, so nothing here is announced twice by a screen reader.
            className="absolute inset-0 rounded-full bg-accent"
            transition={{ duration: DUR.quick, ease: EASE.out }}
          />
        )}
        {Icon && (
          <Icon className="relative mr-2 h-3.5 w-3.5 shrink-0" aria-hidden />
        )}
        <span className="relative">{label}</span>
      </span>
    </button>
  );
}
