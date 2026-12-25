"use client";

/**
 * Client provider boundary + mini player mount.
 *
 * WHY this wrapper exists: the root layout is a server component, so it cannot
 * reach into React context that lives down the client tree. AppProviders is the
 * single place the layout pulls in: it provides the global player context to
 * `children`, then renders the mini-player bar beneath them so every route gets
 * a persistent now-playing strip sharing one <audio> element.
 */

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MotionConfig } from "framer-motion";
import { PlayerProvider, usePlayer } from "@/lib/client/PlayerContext";
import { GlobalKeyboardShortcuts } from "@/lib/client/useGlobalKeyboardShortcuts";
import { ArtworkThemeProvider } from "@/lib/client/ArtworkTheme";
import ArtworkColorSync, { PlayStateSync } from "@/lib/client/ArtworkColorSync";
import PageAmbience from "@/lib/client/PageAmbience";
import AuroraBackdrop from "@/lib/client/AuroraBackdrop";
import ScrollReactivity from "@/lib/client/ScrollReactivity";
import { LyricsProvider } from "@/lib/client/LyricsProvider";
import { OfflineAlerter } from "@/hooks/useOnlineStatus";
import { getApiUrl } from "@/lib/api";
import MiniPlayer from "./MiniPlayer";
import QueueDrawer from "./QueueDrawer";
import FullPlayer from "./FullPlayer";
import Toaster from "@/components/ui/Toaster";
import CommandPalette from "@/components/player/CommandPalette";
import YouTubeIframeHost from "@/components/player/YouTubeIframeHost";

/**
 * Portal target for the shell-level player surfaces, or `document.body` when the
 * host is not on screen yet.
 *
 * WHY a lookup instead of a ref: the host is rendered by Shell, which sits ABOVE
 * this provider and therefore cannot hand down a ref without a new prop contract.
 * Both DOM nodes exist before any effect runs (they are rendered in the same
 * commit), and body keeps the surfaces functional even if the host is missing.
 */
function playerPortalHost(): HTMLElement {
  return document.getElementById("sonic-player-root") ?? document.body;
}

export default function AppProviders({ children }: { children: ReactNode }) {
  // Whether the queue drawer is open. Owned here so both the MiniPlayer toggle
  // (opens) and the drawer itself (closes) can drive the same piece of state
  // without either component reaching into the other's lifecycle.
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Resolve the portal host ONCE, after mount. It does not exist during SSR, so
  // the surfaces simply render nothing on the server — they are client-only and
  // self-hiding anyway, and this keeps hydration identical to the server HTML.
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    // One-shot adoption of an external DOM node (React's documented portal
    // pattern). setState-in-effect is deliberate here, not a render sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHost(playerPortalHost());
  }, []);

  // Lightweight, non-blocking wake-up ping so a sleeping Render backend begins
  // cold-starting as soon as a user opens the site.
  useEffect(() => {
    void fetch(getApiUrl("/api/health"), { cache: "no-store" }).catch(() => undefined);
  }, []);

  /**
   * MEASURE THE PLAYER, don't guess its height (A7).
   *
   * WHY: `#main` reserved a hard-coded 8rem, but the mini player's real height
   * depends on the viewport (the mobile bar stacks above the tab bar + safe
   * area) and on state (an error banner adds a row). A wrong constant either
   * hides the last shelf under the bar or leaves dead space. The bar publishes
   * its own measured height into `--player-h` on the root element, and `#main`
   * consumes it in CSS. A ResizeObserver (not a window listener) catches every
   * cause of a change — breakpoint, banner, track with a taller label.
   *
   * Written straight to the documentElement's style: no React state, so this
   * never re-renders the provider tree on a resize.
   */
  useEffect(() => {
    if (!host) return;
    if (typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const sync = () => {
      // The mini player hides (display:none) while Now Playing is open, so its
      // box measures 0 — correct: the overlay owns the screen and `#main` needs
      // no clearance beneath it.
      //
      // WHY NOT `offsetParent !== null` as the visibility test: the bar is
      // `position: fixed`, and a fixed element's offsetParent is ALWAYS null, so
      // that check reported every live bar as hidden and `--player-h` stayed
      // 0px — the exact "content hidden under the player" bug this is meant to
      // fix. `getClientRects().length` asks the question we actually mean: does
      // the element still generate a box?
      const bar = host.querySelector<HTMLElement>("[data-sonic-mini]");
      const h = bar && bar.getClientRects().length > 0 ? bar.getBoundingClientRect().height : 0;
      root.style.setProperty("--player-h", `${Math.round(h)}px`);
    };
    const ro = new ResizeObserver(sync);
    // Observe the host itself: it is stable, and we re-query the bar inside
    // `sync` so a late-mounted bar (no track yet) is still picked up by the
    // MutationObserver below rather than needing a new observer.
    ro.observe(host);
    const mo = new MutationObserver(sync);
    mo.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    sync();
    return () => {
      ro.disconnect();
      mo.disconnect();
      root.style.removeProperty("--player-h");
    };
  }, [host]);

  return (
    // MotionConfig at the provider root (WS0): makes reduced-motion a single
    // global opt-in for every framer-motion surface, so any OS-level
    // "prefer reduced motion" collapses all spring/entrance animation app-wide
    // even where a surface omits its own MotionConfig. Nested per-surface
    // MotionConfigs inherit this value.
    <MotionConfig reducedMotion="user">
      <ArtworkThemeProvider>
        <PlayerProvider>
          {/* Artwork color extraction producer (Phase 2): pulls the now-playing
              artwork color once per track into ArtworkTheme context. Renders
              nothing; playback machinery is untouched. */}
          <ArtworkColorSync />
          {/* Mirrors `playing` outward to the Shell's tiny external store. The
              Shell wraps this provider, so it cannot call usePlayer() directly. */}
          <PlayStateSync />
          {/* Global page ambience wash (Phase 2 §2.4): fixed decorative layer
              reflecting the now-playing color at ~7% opacity. */}
          <PageAmbience />
          {/* Scroll reactivity (Phase 8): renders nothing, publishes the app's
              scroll progress as two custom properties on :root once per frame.
              The hero title collapse and the aurora's hue drift both read them
              in CSS, so neither costs a React render per scroll frame. Mounted
              at the root for the same reason as the aurora — a route change must
              not re-attach the listener. */}
          <ScrollReactivity />
          {/* Living aurora backdrop (Phase 6): three slow-drifting blurred
              blobs plus a cursor spotlight, fixed at -z-20. Mounted here (not
              in Shell) so route changes never remount it and the light never
              flickers on navigation. Decorative only — aria-hidden and
              pointer-events-none throughout. */}
          <AuroraBackdrop />
          {/* Static film grain (Phase 7): one fixed SVG-noise layer at 3.5%
              opacity sitting between the aurora (-z-20) and content. It gives
              the flat dark surfaces a physical texture without a single frame
              of animation cost. Mounted here for the same reason as the
              aurora — a route change must not restart it. */}
          <div aria-hidden="true" className="sonic-grain" />
          {/* Offline affordance (Phase 4 §4.5): one toast per online/offline
              flip. No fetch/playback logic involved. */}
          <OfflineAlerter />
          {/* Keyboard shortcuts must live INSIDE the provider: it calls usePlayer().
              Renders nothing but keeps Space/←/→ operable app-wide, including while
              the FullPlayer overlay or queue drawer is open. */}
          <GlobalKeyboardShortcuts />
          {/* Ctrl/Cmd+K palette. Mounted here so it is available on every route. */}
          <CommandPalette />
          {/* Bridges the Shell's "open the player" request (Phase 8). The rail
              overlay's footer is inside the Shell, which is ABOVE this provider
              and so cannot call openPlayer() — it dispatches a custom event
              instead, and this listener (inside the provider) honours it. One
              direction only: the Shell never imports the player. */}
          <OpenPlayerBridge />
          {/* Lyrics feed (Phase 8): ONE owner of the /api/lyrics request, its
              cache and its loading flag, shared by the FullPlayer's pane and the
              in-rail overlay mounted in Shell. It wraps `children` as well as
              the portaled surfaces on purpose — the rail overlay renders inside
              a route layout, so it must sit inside this same provider. */}
          <LyricsProvider>
            {children}
          {/* Player surfaces are PORTALED into Shell's always-mounted
              #sonic-player-root, which is a SIBLING of the route subtree rather
              than a child of it. WHY: these components must outlive a page swap
              — otherwise a navigation can unmount the mini player and the full
              player (and, before this, the shared <audio>) mid-song. A portal
              host that the Shell renders is stable across every navigation, so
              these surfaces and every ref inside them survive.
              Rendered only once `host` resolves (post-mount), never during SSR. */}
          {host &&
            createPortal(
              <MiniPlayer onOpenQueue={() => setDrawerOpen(true)} drawerOpen={drawerOpen} />,
              host
            )}
          {host &&
            createPortal(
              <QueueDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />,
              host
            )}
          {/* Full now-playing view. Self-hides when closed, so it is safe to always
              mount alongside the mini-player and queue drawer. */}
          {host && createPortal(<FullPlayer />, host)}
          {/* Persistent, compliant YouTube IFrame host (min 200x200px) powering
              Tier 1 & Tier 2 keyless client-side playback. */}
          <YouTubeIframeHost />
          {/* Global toast notifications (now-playing, stream/error, source-failover).
              Self-contains its own portal, so mounting it here makes toasts available
              app-wide without any per-page wiring. */}
          <Toaster />
          </LyricsProvider>
        </PlayerProvider>
      </ArtworkThemeProvider>
    </MotionConfig>
  );
}

/**
 * OpenPlayerBridge — honours the Shell's "open the player" request (Phase 8).
 *
 * WHY an event and not a prop or context: the request is dispatched from the
 * album-art rail, which lives in Shell — ABOVE PlayerProvider — so it cannot
 * call `usePlayer()` (that throws by design, and doing so broke the static
 * /_not-found prerender). Subscribing here, inside the provider, keeps the
 * dependency pointing one way and the Shell player-agnostic.
 *
 * The listener only ever calls `openPlayer()`, which is an existing, idempotent
 * player action — no playback state is read or written by this file.
 */
const OPEN_PLAYER_EVENT = "sonic:open-player";

function OpenPlayerBridge(): null {
  const { openPlayer } = usePlayer();
  useEffect(() => {
    const onOpen = () => openPlayer();
    window.addEventListener(OPEN_PLAYER_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PLAYER_EVENT, onOpen);
  }, [openPlayer]);
  return null;
}
