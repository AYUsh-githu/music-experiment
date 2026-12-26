"use client";

/**
 * Single-instance persistent YouTube IFrame Player host.
 *
 * Visibility & audio-continuity invariants:
 *  - Portaled ONCE onto `document.body`, so the underlying `YT.Player` DOM node
 *    is NEVER unmounted, remounted, or re-parented across route changes or
 *    Now Playing open/close.
 *  - Whenever `activeEngine === "youtube-iframe"` and a track is loaded, the
 *    player is kept FULLY VISIBLE and unobstructed (`>= 200x200px`):
 *      1. Now Playing artwork slot (`FullPlayer.tsx`) when Now Playing is open
 *      2. Desktop sidebar rail artwork slot (`NowPlayingRail.tsx`) when mounted
 *         and not covered by in-rail lyrics
 *      3. Visible `200x200` docked corner panel on mobile (or fallback when
 *         the rail slot is absent/covered)
 *  - When idle or playing via the HTML5 `<audio>` iTunes preview fallback, the
 *    container is parked cleanly off-interaction (`visibility: hidden`).
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePlayer } from "@/lib/client/PlayerContext";
import {
  useIsRailVideoSlotObstructed,
  useRailVideoSlotElement,
  useVideoSlotElement,
} from "@/lib/client/videoDockStore";
import {
  ensureYouTubePlayerReady,
  YOUTUBE_IFRAME_HOST_ID,
} from "@/lib/client/youtubeIframe";

function applyIdleStyle(el: HTMLElement): void {
  el.style.top = "auto";
  el.style.left = "auto";
  el.style.bottom = "0px";
  el.style.right = "0px";
  el.style.width = "200px";
  el.style.height = "200px";
  el.style.borderRadius = "0px";
  el.style.opacity = "0";
  el.style.visibility = "hidden";
  el.style.pointerEvents = "none";
  el.style.zIndex = "0";
  el.style.boxShadow = "none";
  el.style.border = "none";
}

function applyCornerPanelStyle(el: HTMLElement): void {
  el.style.top = "auto";
  el.style.left = "auto";
  el.style.bottom =
    "calc(56px + env(safe-area-inset-bottom) + var(--player-h, 64px) + 8px)";
  el.style.right = "8px";
  el.style.width = "200px";
  el.style.height = "200px";
  el.style.borderRadius = "12px";
  el.style.opacity = "1";
  el.style.visibility = "visible";
  el.style.pointerEvents = "auto";
  el.style.zIndex = "35";
  el.style.boxShadow = "0 12px 32px rgba(0, 0, 0, 0.45)";
  el.style.border = "1px solid var(--border)";
}

export default function YouTubeIframeHost() {
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const { activeEngine, currentTrack, nowPlayingOpen } = usePlayer();
  const fullSlotEl = useVideoSlotElement();
  const railSlotEl = useRailVideoSlotElement();
  const railObstructed = useIsRailVideoSlotObstructed();

  const isYouTubeActive =
    activeEngine === "youtube-iframe" && Boolean(currentTrack);

  // Adopt document.body once after mount so the persistent container lives in
  // one stable root slot across the entire session.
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

  // Synchronize fixed overlay rect straight to DOM styles (no state churn).
  useEffect(() => {
    if (!portalTarget) return;
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    if (!isYouTubeActive) {
      applyIdleStyle(wrapper);
      return;
    }

    const activeSlot = nowPlayingOpen
      ? fullSlotEl
      : !railObstructed
        ? railSlotEl
        : null;

    const zIndex = nowPlayingOpen ? "45" : "25";

    const syncRect = () => {
      if (!activeSlot) {
        applyCornerPanelStyle(wrapper);
        return;
      }
      const rect = activeSlot.getBoundingClientRect();
      // Fall back to visible 200x200 corner panel when the slot is hidden (e.g.
      // desktop rail on mobile viewport) or smaller than YouTube's 200x200 min.
      if (rect.width < 180 || rect.height < 180) {
        applyCornerPanelStyle(wrapper);
        return;
      }
      const radius = window.getComputedStyle(activeSlot).borderRadius || "12px";
      wrapper.style.bottom = "auto";
      wrapper.style.right = "auto";
      wrapper.style.top = `${rect.top}px`;
      wrapper.style.left = `${rect.left}px`;
      wrapper.style.width = `${rect.width}px`;
      wrapper.style.height = `${rect.height}px`;
      wrapper.style.borderRadius = radius;
      wrapper.style.opacity = "1";
      wrapper.style.visibility = "visible";
      wrapper.style.pointerEvents = "auto";
      wrapper.style.zIndex = zIndex;
      wrapper.style.boxShadow = "none";
      wrapper.style.border = "none";
    };

    syncRect();

    // Follow entrance animations briefly so docking tracks smoothly.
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
    if (activeSlot) ro?.observe(activeSlot);

    window.addEventListener("resize", syncRect, { passive: true });
    window.addEventListener("scroll", syncRect, { passive: true, capture: true });

    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", syncRect);
      window.removeEventListener("scroll", syncRect, { capture: true });
    };
  }, [portalTarget, isYouTubeActive, nowPlayingOpen, fullSlotEl, railSlotEl, railObstructed]);

  if (!portalTarget) return null;

  return createPortal(
    <div
      ref={wrapperRef}
      aria-label="YouTube video player"
      aria-hidden={!isYouTubeActive}
      className="fixed overflow-hidden bg-black"
      style={{
        bottom: "0px",
        right: "0px",
        width: "200px",
        height: "200px",
        borderRadius: "0px",
        opacity: 0,
        visibility: "hidden",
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
