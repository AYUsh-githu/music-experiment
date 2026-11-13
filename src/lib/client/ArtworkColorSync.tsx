"use client";

/**
 * ArtworkColorSync — single producer of the artwork theme color.
 *
 * Mounted ONCE (in AppProviders, inside PlayerProvider so it can read the
 * player context). Subscribes to the now-playing track, runs the §2.1
 * extraction on the artwork, and publishes the color into ArtworkTheme
 * context. Every consumer (FullPlayer tint, page ambience, hero card) reads
 * through useArtworkThemeColor() — no per-consumer canvases, no duplicate
 * extraction.
 *
 * WHY a producer component rather than a hook the consumers run: extraction
 * must happen exactly once per track change regardless of which surfaces are
 * open. A consumer-side hook would re-run when FullPlayer mounts/unmounts and
 * race the crossfade.
 */

import { useEffect } from "react";
import { useCallback } from "react";
import { usePlayer } from "@/lib/client/PlayerContext";
import { useSetArtworkColor } from "./ArtworkTheme";
import { useArtworkColor } from "./useArtworkColor";
import { setPlayState, setNowPlaying, setPlaybackMode } from "./playState";

export default function ArtworkColorSync(): null {
  const { currentTrack } = usePlayer();
  const setArtworkColor = useSetArtworkColor();

  // Stable callback: the hook keeps the latest via ref, so this callback
  // identity only changes when the setter does (never, in practice).
  const onColor = useCallback(
    (color: string | null) => {
      setArtworkColor(color);
    },
    [setArtworkColor],
  );

  // Reset on unmount so a later provider remount starts clean.
  useEffect(() => {
    return () => setArtworkColor(null);
  }, [setArtworkColor]);

  useArtworkColor(
    currentTrack?.artwork,
    onColor,
    { disabled: !currentTrack },
  );

  return null;
}

/**
 * PlayStateSync — mirrors the provider's `playing` flag into the tiny external
 * store the Shell (which sits ABOVE the provider) subscribes to. Renders
 * nothing; playback logic is untouched — this only republishes a boolean.
 */
export function PlayStateSync(): null {
  const { playing, currentTrack, repeat, shuffle } = usePlayer();

  useEffect(() => {
    setPlayState(playing);
  }, [playing]);

  // Publish the now-playing summary too (Phase 8): the Shell's album-art rail
  // sits above PlayerProvider and cannot call usePlayer(), but it needs to know
  // WHICH track is loaded to show its lyrics. Same one-way mirror as the play
  // flag above — no playback logic is touched, only a published description.
  useEffect(() => {
    setNowPlaying(
      currentTrack
        ? {
            id: currentTrack.id,
            title: currentTrack.title,
            artist: currentTrack.artist,
            artwork: currentTrack.artwork,
          }
        : null,
    );
  }, [currentTrack]);

  // Publish the repeat/shuffle mode (Phase 8.5) on its own channel: the rail's
  // caption re-reads it, but flipping shuffle must not repaint the cover. This
  // is a read-only mirror of two reducer-owned fields — nothing is written back.
  useEffect(() => {
    setPlaybackMode({ repeat, shuffle });
  }, [repeat, shuffle]);

  // Reset on unmount so a remounted tree does not inherit a stale "playing".
  useEffect(() => {
    return () => {
      setPlayState(false);
      setNowPlaying(null);
    };
  }, []);

  return null;
}
