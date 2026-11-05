"use client";

/**
 * SpotlightCard — a surface whose 1px border and inner wash follow the pointer.
 *
 * Built on `useSpotlight`, which writes CSS custom properties straight to the
 * node (no React state), and the `.sonic-spotlight` rules in globals.css. The
 * border is a masked radial gradient rather than a blurred shadow, so nothing
 * animates outside the compositor and the card never triggers a repaint of its
 * children.
 *
 * Capability handling lives in the hook and in a `@media (hover: none)` guard, so
 * on touch the card renders as a perfectly ordinary surface. Keyboard focus
 * lights the ring at its resting position for parity.
 *
 * WHY no `as` prop / no forwarded ref: a polymorphic element type forces the ref
 * callback union to be intersected across every tag, which TypeScript cannot
 * satisfy without a cast. Callers who need a different element put the card
 * inside it; that keeps this component's ref contract honest.
 */

import { cn } from "@/components/track/cn";
import { useSpotlight } from "@/hooks/useSpotlight";

interface SpotlightCardProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  /** Ring colour; defaults to the accent so it matches the existing identity. */
  color?: string;
}

export default function SpotlightCard({ children, color, className, ...rest }: SpotlightCardProps) {
  const spotlightRef = useSpotlight<HTMLDivElement>(color);

  return (
    <div {...rest} ref={spotlightRef} className={cn("sonic-spotlight", className)}>
      {children}
    </div>
  );
}
