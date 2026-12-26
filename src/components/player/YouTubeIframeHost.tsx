"use client";

/**
 * Single-instance persistent YouTube IFrame Player host (frameless fixed overlay).
 *
 * Audio-continuity & Chromium/YouTube visibility invariants:
 *  - Portaled ONCE onto `document.body` (outside `<Shell>`'s opaque `z-[1]`
 *    stacking context), so it is NEVER unmounted, remounted, or re-parented
 *    when toggling Video ON/OFF, opening/closing Now Playing, or navigating.
 *  - Hidden / audio-only state (default): stays rendered inside the viewport at
 *    `position: fixed; bottom: 0; right: 0; width: 200px; height: 200px;
 *    opacity: 1; pointer-events: none; z-index: 0; overflow: hidden;` —
 *    completely covered by `<Shell>`'s opaque `z-[1]` background while
 *    remaining 100% visible to Chromium and YouTube's playback checks.
 *  - Docked / video-active state (only when Now Playing is open AND
 *    `isVideoVisible` is true AND `activeEngine === "youtube-iframe"`):
 *    elevates this exact same container to `z-index: 45` (above FullPlayer
 *    `z-40`, strictly below QueueDrawer `z-50` and Modal `z-[70]`) and aligns
 *    its rect straight to the registered artwork slot via DOM writes.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { usePlayer } from "@/lib/client/PlayerContext";
import {
  setVideoVisible,
  useIsVideoVisible,
  useVideoSlotElement,
} from "@/lib/client/videoDockStore";
import {
  ensureYouTubePlayerReady,
  YOUTUBE_IFRAME_HOST_ID,
} from "@/lib/client/youtubeIframe";

function applyHiddenStyle(el: HTMLElement): void {
  el.style.top = "auto";
  el.style.left = "auto";
  el.style.bottom = "0px";
  el.style.right = "0px";
  el.style.width = "200px";
  el.style.height = "200px";
  el.style.borderRadius = "0px";
  el.style.opacity = "1";
  el.style.pointerEvents = "none";
  el.style.zIndex = "0";
}

export default function YouTubeIframeHost() {
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const pathname = usePathname();
  const { activeEngine, currentTrack, nowPlayingOpen } = usePlayer();
  const isVideoVisible = useIsVideoVisible();
  const slotEl = useVideoSlotElement();

  const shouldDock =
    nowPlayingOpen &&
    isVideoVisible &&
    activeEngine === "youtube-iframe" &&
    Boolean(currentTrack) &&
    Boolean(slotEl);

  // Adopt document.body once after mount so the persistent container lives as a
  // sibling outside <Shell>'s opaque z-[1] stacking context.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPortalTarget(document.body);
  }, []);

  // Pre-warm the single persistent YT.Player once its portal node mounts.
  useEffect(() => {
    if (!portalTarget) return;
    const el = hostRef.current;
    if (!el) return;
    void ensureYouTubePlayerReady(el);
  }, [portalTarget]);

  // Safety resets: closing Now Playing, switching away from YouTube engine, or
  // navigating to another route returns immediately to hidden background audio.
  useEffect(() => {
    if (!nowPlayingOpen || activeEngine !== "youtube-iframe") {
      setVideoVisible(false);
    }
  }, [nowPlayingOpen, activeEngine]);

  const prevPathRef = useRef<string>(pathname);
  useEffect(() => {
    if (prevPathRef.current !== pathname) {
      prevPathRef.current = pathname;
      setVideoVisible(false);
    }
  }, [pathname]);

  // Synchronize fixed overlay rect straight to DOM styles (no state churn).
  useEffect(() => {
    if (!portalTarget) return;
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    if (!shouldDock || !slotEl) {
      applyHiddenStyle(wrapper);
      return;
    }

    const syncRect = () => {
      const rect = slotEl.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) {
        applyHiddenStyle(wrapper);
        return;
      }
      const radius = window.getComputedStyle(slotEl).borderRadius || "12px";
      wrapper.style.bottom = "auto";
      wrapper.style.right = "auto";
      wrapper.style.top = `${rect.top}px`;
      wrapper.style.left = `${rect.left}px`;
      wrapper.style.width = `${rect.width}px`;
      wrapper.style.height = `${rect.height}px`;
      wrapper.style.borderRadius = radius;
      wrapper.style.opacity = "1";
      wrapper.style.pointerEvents = "auto";
      wrapper.style.zIndex = "45";
    };

    syncRect();

    // Follow Now Playing entrance scale animation briefly so docking never lags.
    let rafId = 0;
    const settleUntil = performance.now() + 750;
    const settleLoop = () => {
      syncRect();
      if (performance.now() < settleUntil) {
        rafId = requestAnimationFrame(settleLoop);
      }
    };
    rafId = requestAnimationFrame(settleLoop);

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncRect) : null;
    ro?.observe(slotEl);

    window.addEventListener("resize", syncRect, { passive: true });
    window.addEventListener("scroll", syncRect, { passive: true, capture: true });

    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", syncRect);
      window.removeEventListener("scroll", syncRect, { capture: true });
      applyHiddenStyle(wrapper);
    };
  }, [portalTarget, shouldDock, slotEl]);

  if (!portalTarget) return null;

  return createPortal(
    <div
      ref={wrapperRef}
      aria-label="YouTube video player"
      aria-hidden={!shouldDock}
      className="fixed overflow-hidden bg-black"
      style={{
        bottom: "0px",
        right: "0px",
        width: "200px",
        height: "200px",
        borderRadius: "0px",
        opacity: 1,
        pointerEvents: "none",
        zIndex: 0,
      }}
    >
      <div
        id={YOUTUBE_IFRAME_HOST_ID}
        ref={hostRef}
        className="h-full w-full bg-black"
      />
    </div>,
    portalTarget,
  );
}
