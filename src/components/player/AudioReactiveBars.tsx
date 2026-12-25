"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import { useArtworkThemeColor } from "@/lib/client/ArtworkTheme";
import { usePageVisible } from "@/hooks/usePageVisible";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import {
  resetAudioVisualProperties,
  setAudioVisualsContextActive,
  updateAudioVisualProperties,
  updateProceduralAudioVisualProperties,
} from "@/lib/client/audioVisuals";
import { useActivePlaybackEngine } from "@/lib/client/playState";

const BAR_COUNT = 24;

/** Opt-in live spectrum. Its frame loop writes CSS only and stops off-screen. */
export default function AudioReactiveBars({
  enabled,
  playing,
}: {
  enabled: boolean;
  playing: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const visible = usePageVisible();
  const reducedMotion = usePrefersReducedMotion();
  const artworkColor = useArtworkThemeColor();
  const activeEngine = useActivePlaybackEngine();
  const useProcedural = activeEngine === "youtube-iframe";

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    void setAudioVisualsContextActive(!useProcedural && enabled && visible && playing);
    if (!enabled || !visible) {
      resetAudioVisualProperties(root);
      return;
    }

    const paint = () => {
      if (useProcedural) {
        updateProceduralAudioVisualProperties(root, performance.now() / 1000);
      } else {
        updateAudioVisualProperties(root);
      }
    };
    paint();
    // A static spectrum is useful for reduced-motion users. Otherwise, animate
    // only while audio is playing and the tab is visible.
    if (reducedMotion || !playing) {
      root.style.setProperty("--sonic-beat", "0");
      return;
    }

    let frame = 0;
    const loop = () => {
      paint();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [enabled, playing, reducedMotion, visible, useProcedural]);

  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      className="sonic-audio-spectrum flex h-16 w-full items-end justify-center gap-1"
      style={{ "--aw": artworkColor ?? "var(--accent)" } as CSSProperties}
    >
      {Array.from({ length: BAR_COUNT }, (_, index) => (
        <span
          key={index}
          className="sonic-audio-spectrum-bar w-1.5 origin-bottom rounded-full bg-accent/80"
          style={{
            height: "100%",
            "--sonic-level": `var(--sonic-spectrum-${index}, 0.08)`,
            backgroundColor: "color-mix(in srgb, var(--aw) 80%, transparent)",
            transition: reducedMotion ? "none" : undefined,
          } as CSSProperties}
        />
      ))}
    </div>
  );
}
