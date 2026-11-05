"use client";

/**
 * AuroraBackdrop — the living light behind every page.
 *
 * WHY the app needed this: `--bg` is a flat #0b0b10 and the only thing layered
 * over it was PageAmbience's 7% artwork wash. Between tracks (or with no track
 * loaded at all) the entire app was a featureless dark rectangle. Three huge,
 * heavily-blurred colour blobs drifting on independent long cycles give every
 * page depth without competing with content, and they cost one fixed layer.
 *
 * WHY each blob drifts on a different cycle (34s / 41s / 47s): equal durations
 * would make the composite visibly repeat every cycle, which reads as a
 * mechanical loop. Co-prime-ish periods keep the combination from repeating on
 * any human timescale.
 *
 * WHY the cursor layer is separate and throttled: a pointer-following gradient
 * must not run during scroll or on a touch device. It is:
 *   - hover-capability gated (`(hover: hover)`) — a finger has no cursor;
 *   - updated via `requestAnimationFrame`, so a fast mouse coalesces to one
 *     style write per frame instead of one per `pointermove` event;
 *   - written as a CSS custom property on a ref'd node, NOT React state, so
 *     moving the mouse never re-renders a single component in the tree.
 *
 * WHY the colour is derived in CSS: the blobs use `color-mix()` against the
 * theme's accent tokens, so recolouring the app is still a one-variable change
 * in :root. No JS reads a colour value here.
 *
 * Everything is `aria-hidden` + `pointer-events-none` + fixed at -z-10, so it
 * can never intercept a click, be announced, or move any layout.
 */

import { useEffect, useRef } from "react";
import { useMounted } from "@/hooks/useMounted";
import { useCanHover } from "@/hooks/useCanHover";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

/** Falloff radius (px) of the cursor spotlight; large and soft on purpose. */
const SPOTLIGHT_RADIUS = 420;

export default function AuroraBackdrop() {
  // Hydration gate: the layer is pure decoration and is produced client-side
  // only, so the server never renders it and the markup can never mismatch.
  const mounted = useMounted();
  const canHover = useCanHover();
  const reducedMotion = usePrefersReducedMotion();

  // The spotlight node. We write --mx/--my on it directly, bypassing React so
  // pointer movement cannot trigger renders anywhere in the app.
  const spotRef = useRef<HTMLDivElement | null>(null);
  // Pending coordinates + the rAF handle, so bursts of pointermove collapse.
  const frameRef = useRef<number | null>(null);
  const posRef = useRef({ x: 0, y: 0 });
  const hasMovedRef = useRef(false);

  useEffect(() => {
    // No cursor to follow on a touch-only device, and no point animating light
    // for someone who asked for stillness.
    if (!canHover || reducedMotion) return;
    const node = spotRef.current;
    if (!node) return;

    const flush = () => {
      frameRef.current = null;
      const { x, y } = posRef.current;
      node.style.setProperty("--mx", `${x}px`);
      node.style.setProperty("--my", `${y}px`);
    };

    const onMove = (e: PointerEvent) => {
      posRef.current = { x: e.clientX, y: e.clientY };
      // First movement reveals the spotlight; before that it is fully faded so
      // a motionless page does not show a spotlight parked in the top-left.
      if (!hasMovedRef.current) {
        hasMovedRef.current = true;
        node.style.opacity = "1";
      }
      if (frameRef.current === null) {
        frameRef.current = requestAnimationFrame(flush);
      }
    };

    // The pointer leaving the window removes the light rather than leaving it
    // stranded at the last edge position.
    const onLeave = () => {
      hasMovedRef.current = false;
      node.style.opacity = "0";
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [canHover, reducedMotion]);

  if (!mounted) return null;

  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 -z-20 overflow-hidden">
      {/* Base wash so the aurora has something to sit on even before any blob
          drifts into view. */}
      <div
        className="absolute inset-0"
        style={{
          background:
            "radial-gradient(120% 80% at 50% -10%, color-mix(in srgb, var(--accent) 10%, transparent) 0%, transparent 60%)",
        }}
      />

      {/* The three drifting blobs. Positioned off-centre so their overlap is
          never symmetric (a symmetric overlap reads as a vignette, not light). */}
      <div
        className="sonic-aurora-blob sonic-aurora-a"
        style={{
          left: "-14%",
          top: "-22%",
          width: "62vw",
          height: "62vw",
          background: "color-mix(in srgb, var(--accent) 30%, transparent)",
          opacity: 0.5,
        }}
      />
      <div
        className="sonic-aurora-blob sonic-aurora-b"
        style={{
          right: "-18%",
          top: "12%",
          width: "54vw",
          height: "54vw",
          background: "color-mix(in srgb, var(--accent-2) 26%, transparent)",
          opacity: 0.42,
        }}
      />
      <div
        className="sonic-aurora-blob sonic-aurora-c"
        style={{
          left: "24%",
          bottom: "-28%",
          width: "58vw",
          height: "58vw",
          background: "color-mix(in srgb, var(--danger) 16%, transparent)",
          opacity: 0.3,
        }}
      />

      {/* Cursor spotlight. Starts invisible (opacity 0) and only fades in on the
          first pointermove, so it can never appear parked in a corner. The
          gradient's centre is driven by --mx/--my; moving those variables does
          not re-layout anything because they are only read by a background
          gradient on a fixed layer. */}
      {canHover && !reducedMotion && (
        <div
          ref={spotRef}
          className="absolute inset-0"
          style={{
            opacity: 0,
            transition: "opacity 400ms ease-out",
            background: `radial-gradient(${SPOTLIGHT_RADIUS}px circle at var(--mx, 50%) var(--my, 40%), color-mix(in srgb, var(--accent-2) 14%, transparent) 0%, transparent 65%)`,
          }}
        />
      )}
    </div>
  );
}
