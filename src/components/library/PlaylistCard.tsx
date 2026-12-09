"use client";

/**
 * PlaylistCard + PlaylistMosaic — the collapsed playlist cover card.
 *
 * Moved out of src/app/library/page.tsx unchanged, because the redesigned page
 * renders the same card in two places (the "Your Playlists" shelf on the All
 * view and the Playlists section) and a second copy of the mosaic would be a
 * second thing to fix. Expansion, per-playlist actions and the track rows stay
 * in the page: this file owns only the collapsed cover surface.
 */
import { useState } from "react";
import { motion } from "framer-motion";
import type { Track } from "@/lib/types";
import type { Playlist } from "@/lib/client/db";
import { revealTransition } from "@/lib/client/motion";
import { Play } from "@/components/ui/icons";
import { cn } from "@/components/track/cn";

/**
 * One cell of the collage. A raw <img> here (the Artwork component is sized for
 * a square tile, not a grid cell), so the failure path is owned locally: an
 * artwork URL that 404s would otherwise draw the browser's broken-image glyph
 * inside the cover. On error the cell degrades to the track's initial on the
 * surface tile — the collage keeps its grid and never shows a broken icon.
 */
function MosaicCell({
  track,
  className,
}: {
  track: Track;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const initial = (track.title.trim().charAt(0) || "♪").toUpperCase();

  return (
    <span
      className={cn("relative block overflow-hidden bg-surface-2", className)}
    >
      {failed || !track.artwork ? (
        <span className="grid h-full w-full place-items-center text-xs font-bold text-muted">
          {initial}
        </span>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- tiny collage thumbs; plain img matches the Artwork component's plain-img policy.
        <img
          src={track.artwork}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      )}
    </span>
  );
}

/**
 * §4.1 playlist cover mosaic: a 2×2 collage of the first 4 track artworks,
 * built client-side purely from data already loaded from IndexedDB (no API).
 * Fewer than 2 artworks falls back to a two-color gradient cover with the
 * playlist's initial (Deezer-style), because a 1-up crop of a single artwork
 * would read as a broken grid while 2 can form a real (asymmetric) collage.
 * Fixed aspect square via `aspect-square` — never animated dimensions.
 */
export function PlaylistMosaic({
  tracks,
  name,
}: {
  tracks: Track[];
  name: string;
}) {
  const shown = tracks.slice(0, 4);
  if (shown.length < 2) {
    const initial = (name.trim().charAt(0) || "♪").toUpperCase();
    return (
      <div
        aria-hidden
        className="grid aspect-square w-full place-items-center rounded-lg bg-gradient-to-br from-accent to-accent-2 text-2xl font-bold text-on-accent"
      >
        {initial}
      </div>
    );
  }
  return (
    <div
      aria-hidden
      className="grid aspect-square w-full grid-cols-2 grid-rows-2 gap-[2px] overflow-hidden rounded-lg bg-surface-2"
    >
      {shown.map((track, i) => (
        // 2 covers: first spans the left column. 3 covers: prescribed cells —
        // (0) left-top 1x1, (1) right-top 1x1, (2) spans the full bottom row
        // via col-span-2. 4 covers: plain 2×2.
        <MosaicCell
          key={track.id}
          track={track}
          className={cn(
            shown.length === 2 && i === 0 && "row-span-2",
            shown.length === 3 && i === 2 && "col-span-2",
          )}
        />
      ))}
    </div>
  );
}

/**
 * §4.1 playlist card — B's TrackCard primitives pattern re-hosted HERE (this
 * file owns it; TrackCard itself is untouched). Card: mosaic cover, name +
 * track count, lift -4px + shadow grow on hover (opacity-animated shadow
 * LAYER — never animating box-shadow), a hover-revealed play FAB
 * (capability-gated via useCanHover, whole-card tap as the touch path), and a
 * 0.97 press scale. Whole card toggles expansion (same as the old header
 * button); keyboard users get a real <button>. The appear/expanded chevron is
 * replaced by rotate-90 on the ChevronRight-style glyph — rotation is a
 * transform, so it stays inside the motion rules.
 *
 * Expansion behavior, row rendering and per-playlist actions all stay in the
 * existing code below — this card is only the collapsed header surface.
 */
export function PlaylistCard({
  playlist,
  open,
  onToggle,
  index,
  canHover,
}: {
  playlist: Playlist;
  open: boolean;
  onToggle: () => void;
  index: number;
  canHover: boolean;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={revealTransition(index)}
      className="group relative min-w-0"
      // The grid is a list (see the caller); this is its item. The expanded
      // state itself belongs to the inner <button>, which is the interactive
      // element — aria-expanded on a non-interactive wrapper is not exposed.
      role="listitem"
    >
      {/* Lift shadow: pre-rendered layer, opacity-only on hover (§4). */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute -inset-0.5 -z-10 rounded-xl opacity-0 shadow-xl shadow-[var(--shadow-elev-3)]",
          "transition-opacity duration-[var(--dur-standard)] ease-out",
          canHover && "group-hover:opacity-100",
        )}
      />
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`${open ? "Collapse" : "Expand"} playlist ${playlist.name} (${playlist.tracks.length} tracks)`}
        className={cn(
          "block w-full rounded-xl border border-border bg-surface p-3 text-left",
          "transition-transform duration-[var(--dur-standard)] ease-out",
          "active:scale-[0.97] focus-visible:outline-none",
          canHover && "group-hover:-translate-y-1",
        )}
      >
        <div className="relative">
          <PlaylistMosaic tracks={playlist.tracks} name={playlist.name} />
          {/* Hover play FAB: scales in (§1.5 primitive); on touch (no hover)
              it is hidden — whole-card tap still expands, and the Play button
              inside the expanded panel is always visible, so play remains
              reachable without hover. */}
          {canHover && (
            <span
              aria-hidden
              className={cn(
                "pointer-events-none absolute bottom-2 right-2 grid h-10 w-10 place-items-center rounded-full bg-accent text-on-accent shadow-lg",
                "scale-75 opacity-0 transition-[opacity,transform] duration-[var(--dur-standard)] ease-out",
                "group-hover:scale-100 group-hover:opacity-100",
              )}
            >
              <Play className="ml-0.5 h-4 w-4" />
            </span>
          )}
        </div>
        <span
          className="mt-2 block truncate text-sm font-semibold text-text"
          title={playlist.name}
        >
          {playlist.name}
        </span>
        <span className="block text-xs text-muted">
          {playlist.tracks.length} track
          {playlist.tracks.length === 1 ? "" : "s"}
        </span>
      </button>
    </motion.div>
  );
}
