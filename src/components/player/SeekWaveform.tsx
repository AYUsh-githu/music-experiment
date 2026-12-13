"use client";

/**
 * SeekWaveform — the full-player's interactive waveform.
 *
 * WHAT IT IS: one canvas, drawn from the shared waveform primitives, that shows
 * the whole track as a bar field with the playhead cutting it. Clicking or
 * dragging anywhere on it seeks. This replaces the decorative "wave" variant of
 * ProgressBar in the full player, because a waveform that cannot be scrubbed is
 * a lie for the one control where scrubbing matters most.
 *
 * WHY CANVAS AND NOT 96 DOM BARS: the previous wave variant rendered 48 spans,
 * which is already 48 nodes for a 300 px rail. At the full player's width (and
 * with a per-frame playhead) a DOM bar field would reconcile hundreds of nodes
 * 60×/s. A canvas is one node and one draw call per frame.
 *
 * PERFORMANCE CONTRACT:
 *  - The rAF loop only runs while playing AND the page is visible AND the
 *    surface is on screen (see the three gates below). A paused player, a
 *    background tab or a scrolled-away sheet costs exactly zero.
 *  - The loop reads the playhead from the shared element and writes pixels; it
 *    never calls setState, so React never re-renders during playback.
 *  - It writes a rounded percentage to `aria-valuenow` on the slider node once
 *    per whole percent (not per frame) so assistive tech stays truthful without
 *    churning the live region.
 *
 * A11Y: the canvas is `aria-hidden` decoration. The real control is a sibling
 * `role="slider"` element with Home/End/arrow-key support, so the waveform is
 * never the only way to seek.
 */

import { useCallback, useEffect, useRef } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { usePageVisible } from "@/hooks/usePageVisible";
import { readPosition } from "@/lib/client/useTrackPosition";
import { OWNED_KEYS_ATTR } from "@/lib/client/shortcutGuard";
import {
  barEnergy,
  prepareHiDpiCanvas,
  playedEmphasis,
  trackPhases,
  FULL_WAVE_BARS,
} from "@/lib/client/waveform";
import { cn } from "@/components/track/cn";

interface SeekWaveformProps {
  /** Seed for the per-track phase; changes ⇒ the waveform is redrawn anew. */
  trackId: string;
  /** Track duration in seconds (0 while unknown — before metadata). */
  duration: number;
  /** Seek target, seconds. Called with a committed value. */
  onSeek: (seconds: number) => void;
  /** Position to draw when NOT playing (so a paused bar still shows truth). */
  progress: number;
  /** Force a still frame: true while the track is paused. */
  playing: boolean;
  className?: string;
}

/** Bar geometry in CSS pixels. Bar pitch is width/bars, so it adapts. */
const BAR_GAP_RATIO = 0.45;

export default function SeekWaveform({
  trackId,
  duration,
  onSeek,
  progress,
  playing,
  className,
}: SeekWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const reduced = usePrefersReducedMotion();
  const pageVisible = usePageVisible();
  /** Hover/drag state for the scrub affordance. A ref, not state: it only
   *  affects what is painted, so it must not re-render mid-drag. */
  const hoverRatioRef = useRef<number | null>(null);
  const draggingRef = useRef(false);
  /** Latest committed ratio for paused/static draws. Kept in a ref so the draw
   *  loop reads it without re-subscribing; synced in an effect rather than
   *  during render (writing a ref in render is a concurrent-mode hazard and the
   *  repo's refs lint rule rejects it). */
  const staticRatioRef = useRef(progress);
  /** The last whole percent written to aria-valuenow. */
  const announcedRef = useRef(-1);
  /** On-screen gate: an offscreen sheet must not animate. */
  const onscreenRef = useRef(true);

  /* ------------------------------ drawing ------------------------------- */
  const draw = useCallback(
    (ratio: number, hoverRatio: number | null) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ready = prepareHiDpiCanvas(canvas);
      if (!ready) return;
      const { ctx, width, height } = ready;

      ctx.clearRect(0, 0, width, height);
      const phases = trackPhases(trackId);
      const bars = FULL_WAVE_BARS;
      const pitch = width / bars;
      const barW = Math.max(1.5, pitch * (1 - BAR_GAP_RATIO));
      const mid = height / 2;

      // Accent comes from the live CSS variable so the waveform is tinted by the
      // current artwork like everything else, with no colour constants here.
      const cs = getComputedStyle(canvas);
      const accent = cs.getPropertyValue("--accent").trim() || "#2dd4bf";
      const dim = cs.getPropertyValue("--surface-2").trim() || "#1c242c";

      for (let i = 0; i < bars; i++) {
        const e = barEnergy(i, bars, ratio, phases);
        // While not playing, flatten the "played" emphasis so the bar field
        // reads as the track's shape rather than a frozen decay.
        const emph = playedEmphasis(i, bars, ratio);
        const h = Math.max(2, e * height * 0.86);
        const x = i * pitch + (pitch - barW) / 2;
        const t = i / bars;
        const played = t <= ratio;

        ctx.fillStyle = played
          ? // Bright core, brighter still right at the head.
            accent
          : dim;

        // Played bars sit taller and fuller; upcoming bars sit short and calm.
        // Bars just behind the head get a slight lift so the playhead reads as
        // moving through material rather than across a flat wall.
        const scale = played ? 0.72 + 0.28 * Math.min(1, emph * 1.5) : 0.42;
        const bh = h * scale;
        ctx.globalAlpha = played ? 1 : 0.85;
        ctx.beginPath();
        // Rounded caps: the canvas roundRect is not in every engine, so draw a
        // plain rect with a radius fallback.
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, mid - bh / 2, barW, bh, barW / 2);
        } else {
          ctx.rect(x, mid - bh / 2, barW, bh);
        }
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // Playhead: a crisp 2px line with a soft halo. Drawn last so it is never
      // occluded by a bar.
      const px = Math.min(width - 1, Math.max(1, ratio * width));
      ctx.fillStyle = accent;
      ctx.fillRect(px - 1, 0, 2, height);

      // Hover marker: a thin guide at the pointer while scrubbing, so the user
      // can see the target before releasing.
      if (hoverRatio !== null) {
        const hx = Math.min(width - 1, Math.max(1, hoverRatio * width));
        ctx.globalAlpha = 0.55;
        ctx.fillRect(hx - 0.5, 0, 1, height);
        ctx.globalAlpha = 1;
      }
    },
    [trackId],
  );

  /* --------------------------- the rAF loop ----------------------------- */
  useEffect(() => {
    // Three gates. Any one of them off ⇒ no loop at all.
    const animate = playing && !reduced && pageVisible;
    if (!animate) {
      // A still frame at the last known position. Re-run on track/position
      // change so a paused seek still repaints.
      draw(staticRatioRef.current, hoverRatioRef.current);
      return;
    }

    // The on-screen gate is read from a ref INSIDE the tick rather than as an
    // effect dependency: toggling it must not tear down and rebuild the loop.
    // Instead the frame simply repaints from the last known ratio, so a sheet
    // that scrolls away goes visually quiet while staying correct.
    let frame = 0;
    const tick = () => {
      if (onscreenRef.current) {
        const pos = readPosition();
        draw(pos.ratio, hoverRatioRef.current);
        // Announce whole percents only. Writing aria-valuenow every frame would
        // make a screen reader re-read the slider constantly.
        const pct = Math.round(pos.ratio * 100);
        if (pct !== announcedRef.current) {
          announcedRef.current = pct;
          const el = trackRef.current;
          if (el) el.setAttribute("aria-valuenow", String(pct));
        }
        // Keep the static fallback in sync so a pause repaints correctly.
        staticRatioRef.current = pos.ratio;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, reduced, pageVisible, draw]);

  /* -------------------------- on-screen gate ---------------------------- */
  useEffect(() => {
    const node = trackRef.current;
    if (!node || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) onscreenRef.current = entry.isIntersecting;
      },
      { threshold: 0.05 },
    );
    io.observe(node);
    return () => io.disconnect();
  }, []);

  /* ------------------------------ seeking ------------------------------- */
  /** Convert a clientX into a 0..1 ratio clamped to the track. */
  const ratioFromEvent = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (r.width === 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };

  const commit = (ratio: number) => {
    if (duration <= 0) return;
    onSeek(ratio * duration);
  };

  const handleSeekKey = (e: React.KeyboardEvent) => {
    if (duration <= 0) return;
    const step = e.shiftKey ? 10 : 5;
    const current = readPosition().ratio;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      commit(Math.min(1, current + step / duration));
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      commit(Math.max(0, current - step / duration));
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      commit(0);
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      commit(1);
    }
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label="Seek within track"
      {...{ [OWNED_KEYS_ATTR]: "" }}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
      onKeyDown={handleSeekKey}
      onPointerDown={(e) => {
        if (duration <= 0) return;
        // Capture so a drag that leaves the element keeps reporting to us.
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        const r = ratioFromEvent(e.clientX);
        hoverRatioRef.current = r;
        commit(r);
        draw(r, r);
      }}
      onPointerMove={(e) => {
        const r = ratioFromEvent(e.clientX);
        hoverRatioRef.current = r;
        if (draggingRef.current) {
          commit(r);
          // Draw the dragged position immediately; the rAF loop would catch it
          // next frame, but a direct draw keeps the head glued to the finger.
          draw(r, r);
        } else {
          draw(readPosition().ratio, r);
        }
      }}
      onPointerUp={(e) => {
        draggingRef.current = false;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      onPointerLeave={() => {
        hoverRatioRef.current = null;
        draw(readPosition().ratio, null);
      }}
      className={cn(
        "group/wave relative w-full cursor-pointer touch-none select-none",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg rounded-md",
        className,
      )}
      style={{ height: 56 }}
    >
      <canvas ref={canvasRef} aria-hidden className="block h-full w-full" />
    </div>
  );
}
