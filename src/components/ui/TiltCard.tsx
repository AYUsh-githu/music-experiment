"use client";

/**
 * TiltCard — a 3D tilt + glare wrapper for featured artwork and playlist cards.
 *
 * The movement is delegated to `useTilt`, which writes `--tilt-rx/--tilt-ry` and
 * glare coordinates onto the node inside a rAF, so the card never re-renders
 * while the pointer moves. `.sonic-tilt` in globals.css turns those vars into a
 * single composited `transform`.
 *
 * WHY the wrapper and the inner child are separate elements: the tilt must be on
 * a transformed ancestor, but the card's own content may want its own transform
 * (e.g. a hover scale). Keeping the perspective on the wrapper means the child's
 * scale is unaffected by the tilt and vice versa.
 *
 * Disabled on touch and under reduced motion (both handled inside useTilt), so
 * the markup degrades to a plain div with the same layout.
 */

import { cn } from "@/components/track/cn";
import { useTilt } from "@/hooks/useTilt";

interface TiltCardProps {
  children: React.ReactNode;
  className?: string;
  /** Maximum rotation in degrees. Smaller for wide cards. */
  intensity?: number;
  /** Show the moving highlight. Turn off for artwork tiles with their own glare. */
  glare?: boolean;
}

export default function TiltCard({
  children,
  className,
  intensity = 7,
  glare = true,
}: TiltCardProps) {
  const tiltRef = useTilt<HTMLDivElement>(intensity);

  return (
    <div ref={tiltRef} className={cn("sonic-tilt", className)}>
      {children}
      {glare ? <span aria-hidden="true" className="sonic-tilt-glare" /> : null}
    </div>
  );
}
