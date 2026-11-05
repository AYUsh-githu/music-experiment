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
import { PlayerProvider } from "@/lib/client/PlayerContext";
import { GlobalKeyboardShortcuts } from "@/lib/client/useGlobalKeyboardShortcuts";
import { ArtworkThemeProvider } from "@/lib/client/ArtworkTheme";
import ArtworkColorSync, { PlayStateSync } from "@/lib/client/ArtworkColorSync";
import PageAmbience from "@/lib/client/PageAmbience";
import AuroraBackdrop from "@/lib/client/AuroraBackdrop";
import { OfflineAlerter } from "@/hooks/useOnlineStatus";
import MiniPlayer from "./MiniPlayer";
import QueueDrawer from "./QueueDrawer";
import FullPlayer from "./FullPlayer";
import Toaster from "@/components/ui/Toaster";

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
          {/* Global toast notifications (now-playing, stream/error, source-failover).
              Self-contains its own portal, so mounting it here makes toasts available
              app-wide without any per-page wiring. */}
          <Toaster />
        </PlayerProvider>
      </ArtworkThemeProvider>
    </MotionConfig>
  );
}
