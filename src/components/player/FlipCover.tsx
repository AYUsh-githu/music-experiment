"use client";

/**
 * FlipCover — a tactile 3D flip that turns the album cover over to reveal the
 * track details on its reverse.
 *
 * WHY CSS 3D and not Three.js: a single card flip needs one rotateY transition
 * and backface-visibility. A WebGL scene would add a large dependency to show
 * one face swap. This is a genuine 3D transform, GPU-composited, and it keeps
 * the bundle small.
 *
 * Interaction: a click or Enter/Space toggles the flip. It is a real <button>, so
 * it is keyboard reachable and announces its state through aria-pressed.
 *
 * Reduced motion: the flip becomes an instant swap (no rotation), so the same
 * information is reachable without the movement.
 */

import { useState, type ReactNode } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

interface FlipCoverProps {
  /** The front face: the artwork (or vinyl disc). */
  front: ReactNode;
  /** The reverse face: track details. */
  back: ReactNode;
  /** Accessible name for the toggle. */
  label: string;
  /** Square edge length in CSS px. The box is fixed so layout never shifts. */
  size?: number;
}

export default function FlipCover({ front, back, label, size = 320 }: FlipCoverProps) {
  const [flipped, setFlipped] = useState(false);
  const reducedMotion = usePrefersReducedMotion();

  return (
    <button
      type="button"
      aria-pressed={flipped}
      aria-label={`${label}, ${flipped ? "showing details" : "showing cover"}. Activate to flip.`}
      onClick={() => setFlipped((v) => !v)}
      className="relative block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2 focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
      style={{ width: size, height: size, perspective: 1200 }}
    >
      <span
        className="absolute inset-0 block"
        style={{
          transformStyle: "preserve-3d",
          transform: flipped ? "rotateY(180deg)" : "rotateY(0deg)",
          // Reduced motion: no rotation, the face simply swaps.
          transition: reducedMotion ? "none" : "transform 600ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      >
        {/* Front face. backface-visibility hides it once rotated past 90deg. */}
        <span
          aria-hidden={flipped}
          className="absolute inset-0 block overflow-hidden rounded-xl"
          style={{ backfaceVisibility: "hidden", WebkitBackfaceVisibility: "hidden" }}
        >
          {front}
        </span>
        {/* Back face starts rotated 180deg so it faces the viewer after the flip. */}
        <span
          aria-hidden={!flipped}
          className="absolute inset-0 grid place-items-center overflow-hidden rounded-xl border border-border bg-surface p-6 text-center"
          style={{
            backfaceVisibility: "hidden",
            WebkitBackfaceVisibility: "hidden",
            transform: "rotateY(180deg)",
          }}
        >
          {back}
        </span>
      </span>
    </button>
  );
}
