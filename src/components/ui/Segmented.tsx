"use client";

/**
 * Segmented — a two-or-more option selector with one sliding thumb (Phase 9).
 *
 * WHY EXTRACTED FROM THE SETTINGS PAGE: this control was written inline in
 * src/app/settings/page.tsx, and the new theme switch is a third instance of
 * exactly the same interaction. Copying it a third time would mean three places
 * to fix the next time the tap target or the focus ring changes; extracting it
 * is the smaller diff and the honest one.
 *
 * A11y contract (unchanged from the original): radio-GROUP semantics, not
 * aria-pressed — this is one choice out of N, and only role=radio + aria-checked
 * conveys "2 of 3 selected" to assistive tech. The optional `id` names the group
 * by the visible <label> of the row it sits in.
 *
 * MOTION: the thumb morphs with a shared `layoutId` rather than a translateX
 * percentage, because the options are sized by their own text and no single
 * percentage is correct for all of them. The morph is a transform (compositor
 * only) and the root MotionConfig collapses it for reduced-motion users.
 */

import { motion } from "framer-motion";
import { DUR, EASE } from "@/lib/client/motion";
import { cn } from "@/components/track/cn";

interface SegmentedProps<T extends string> {
  /** Accessible name, used when `id` is absent. */
  label: string;
  value: T;
  /** [value, visible text] pairs, in display order. */
  options: readonly [T, string][];
  onChange: (next: T) => void;
  /** id of the row's <label>, so the group is named by its visible text. */
  id?: string;
}

export default function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  id,
}: SegmentedProps<T>) {
  // Scoped per group so two segmented controls on one page can never try to
  // morph into each other.
  const thumbId = `seg-thumb-${id ?? label}`;
  return (
    <div
      role="radiogroup"
      aria-labelledby={id}
      aria-label={id ? undefined : label}
      className="relative flex shrink-0 overflow-hidden rounded-lg border border-border"
    >
      {options.map(([opt, text]) => {
        const active = opt === value;
        return (
          <button
            key={opt}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(opt)}
            className={cn(
              // The thumb carries `-z-10` and the buttons are `relative`, so the
              // labels always paint above their own fill — no per-button
              // stacking context needed.
              "relative h-11 px-4 text-sm font-semibold transition-colors duration-[var(--dur-micro)]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-2",
              {
                // Foreground ON the accent fill: dark ink on a mint bar in the
                // dark theme, white on teal in the light one. Never hardcoded.
                "text-on-accent": active,
                "text-muted hover:text-text": !active,
              },
            )}
          >
            {/* The fill lives INSIDE the active button, so framer measures the
                button's own padding box — no manual offset arithmetic. */}
            {active && (
              <motion.span
                aria-hidden
                layoutId={thumbId}
                className="absolute inset-0 -z-10 rounded-[5px] bg-accent"
                transition={{ duration: DUR.standard, ease: EASE.out }}
              />
            )}
            <span className="relative">{text}</span>
          </button>
        );
      })}
    </div>
  );
}
