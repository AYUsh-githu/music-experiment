"use client";

/**
 * VinylDisc — the retro record-player presentation of the now-playing track.
 *
 * WHY a separate component: vinyl mode is a presentation swap, not new playback.
 * It reads the same player state (`playing`, `currentTrack`) that FullPlayer
 * already uses, so it cannot drift from the real transport, and FullPlayer's
 * carefully tuned tilt/morph/layout code is left untouched.
 *
 * WHY the spin is paused by the play state and not by an effect: the disc's
 * `animation-play-state` is driven by a single CSS class toggled from `playing`.
 * The rotation therefore freezes exactly where it is and resumes from the same
 * angle, instead of snapping back to 0 on every pause as a remount would.
 *
 * Reduced motion: the spin is disabled entirely (the disc is still shown, just
 * static), so the mode remains usable without any continuous rotation.
 */

import { usePlayer } from "@/lib/client/PlayerContext";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

interface VinylDiscProps {
  /** Artwork URL for the label. Falls back to the plain disc when absent. */
  artwork?: string;
  /** Diameter in CSS pixels, so the caller controls the layout box. */
  size?: number;
}

export default function VinylDisc({ artwork, size = 320 }: VinylDiscProps) {
  const { playing } = usePlayer();
  const reducedMotion = usePrefersReducedMotion();
  // Spin only while playing and only when motion is allowed. The class toggle
  // (not a conditional render) is what keeps the rotation angle across pauses.
  const spinning = playing && !reducedMotion;

  return (
    <div
      aria-hidden
      className="relative grid place-items-center"
      style={{ width: size, height: size }}
    >
      {/* Disc body: grooves are a repeating radial gradient, not an image, so it
          stays crisp at any size and costs nothing to repaint. */}
      <div
        className="absolute inset-0 rounded-full shadow-[var(--shadow-elev-3)]"
        style={{
          background:
            "repeating-radial-gradient(circle at center, #15151a 0 2px, #1f1f26 3px 4px)",
          animation: "vinyl-spin 6s linear infinite",
          animationPlayState: spinning ? "running" : "paused",
        }}
      >
        {/* Sheen: a static conic highlight that reads as light on vinyl. */}
        <div
          className="absolute inset-0 rounded-full opacity-60"
          style={{
            background:
              "conic-gradient(from 30deg, transparent 0deg, rgb(255 255 255 / 0.12) 40deg, transparent 90deg, transparent 200deg, rgb(255 255 255 / 0.08) 260deg, transparent 320deg)",
          }}
        />
      </div>

      {/* Label: the artwork sits in the centre, so the record still reads as the
          album. Without artwork it shows the accent so the disc is never blank. */}
      <div
        className="absolute rounded-full bg-accent"
        style={{
          width: size * 0.42,
          height: size * 0.42,
          // Quote and escape the URL for CSS. JSON.stringify is not a CSS
          // escaper, so a URL containing a quote or backslash would produce an
          // invalid declaration; encodeURI keeps the value a safe single token.
          backgroundImage: artwork ? `url("${encodeURI(artwork).replace(/"/g, "%22")}")` : undefined,
          backgroundSize: "cover",
          backgroundPosition: "center",
          animation: "vinyl-spin 6s linear infinite",
          animationPlayState: spinning ? "running" : "paused",
        }}
      />

      {/* Spindle hole. */}
      <div className="absolute h-3 w-3 rounded-full bg-bg" />
    </div>
  );
}
