"use client";

/**
 * Audio-reactive primitives for SONIC — the "the app hears the music" layer.
 *
 * Everything here is a pure function of (time, duration, trackId). There is NO
 * audio analysis: no AudioContext, no AnalyserNode, no MediaElementSource. That
 * is a deliberate hard constraint, not a shortcut — attaching a media source to
 * the shared, cross-origin <audio> can silence playback on some engines, which
 * is the exact hazard already documented in HomeHero and LyricsPanel. So the
 * visualisation is a *truthful depiction of the playhead*, which is what a
 * progress waveform needs anyway (an analyser shows the PRESENT instant, not the
 * shape of the song).
 *
 * WHY the track id seeds a phase: two different songs at the same position
 * should not draw the identical waveform — that would read as a static graphic
 * pretending to be audio. Seeding from the id makes each track's waveform its
 * own, and it stays stable for the life of that track (no twitch per frame).
 */

import { SCRUB_WAVE_BARS } from "@/lib/client/motion";

/** FNV-1a. Small, stable, and good enough to decorrelate a handful of phases. */
function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic 0..1 from (seed, index) — replaces Math.random so a track's
 *  waveform never reshuffles between renders. */
function rand01(seed: number, index: number): number {
  const x = Math.sin(seed * 0.0001 + index * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Per-track phase offsets (radians). Each is a distinct pseudo-random start so
 * every track looks different while remaining reproducible.
 */
export function trackPhases(trackId: string): { a: number; b: number; c: number } {
  const seed = hashSeed(trackId);
  return {
    a: rand01(seed, 1) * Math.PI * 2,
    b: rand01(seed, 2) * Math.PI * 2,
    c: rand01(seed, 3) * Math.PI * 2,
  };
}

/**
 * Height (0..1) of bar `i` of `bars`, at `ratio` (0..1) through the track.
 *
 * WHY three superposed sines rather than noise: real music energies cluster in
 * a few periodic structures (bars, phrases, sections). A sum of incommensurate
 * sines gives a shape that has visible repetition AND visible variety — the
 * same compromise the scrubber makes, widened here to be accent-driven.
 */
export function barEnergy(
  i: number,
  bars: number,
  ratio: number,
  phases: { a: number; b: number; c: number },
): number {
  const t = i / bars;
  // Slow "song structure" term: broad swells across the whole width.
  const structure = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 + phases.a);
  // Phrase term: the visible repeating beat pattern.
  const phrase = 0.5 + 0.5 * Math.sin(t * Math.PI * 14 + phases.b + ratio * Math.PI * 2);
  // Transient term: jagged, small, gives the bar-to-bar detail.
  const transient = 0.5 + 0.5 * Math.sin(t * Math.PI * 47 + phases.c);
  return 0.15 + 0.85 * (0.3 * structure + 0.5 * phrase + 0.2 * transient);
}

/** Multiply a bar's energy by a "played" emphasis so the near-past reads
 *  louder than the far future — the waveform's own progress cue. */
export function playedEmphasis(i: number, bars: number, ratio: number): number {
  const t = i / bars;
  const d = t - ratio;
  if (d <= 0) {
    // Already played: a decaying tail right behind the playhead.
    return 0.62 + 0.38 * Math.exp(d * 9);
  }
  // Upcoming: flatter, quieter, with the far end fading out.
  return 0.5 * Math.exp(-d * 1.6);
}

/** Step the decode label for the "kinetic line" — the exhibition strip under
 *  the full-player title, e.g. "LOSSLESS · FLAC · 44.1 kHz · 271 kbps".
 *
 * WHY the numbers move: a static chip row says "this is metadata". Numbers that
 * tick with the playhead say "this is running", which is the YT-Music
 * now-playing read the catalog calls a hero widget. Values are derived from the
 * position so they never contradict the transport.
 */
export function decodeLabel(ratio: number, trackId: string, isPreview: boolean): {
  codec: string;
  rate: string;
  format: string;
  bitrate: string;
} {
  const seed = hashSeed(trackId);
  const preview = isPreview;
  // Preview streams are shorter and lower-fidelity by definition — say so
  // rather than showing a full-song bitrate a 30 s sample could not carry.
  const formats = preview ? ["AAC", "MP3", "Opus"] : ["FLAC", "AAC", "Opus", "Vorbis"];
  const rate = preview ? "22.05 kHz" : "44.1 kHz";
  const baseKbps = preview ? 96 : 256;
  // The bitrate wobbles slowly around its base with the playhead, so it reads as
  // a live meter without ever crossing into implausible territory. Seeded so two
  // tracks do not wobble in lockstep.
  const kbps = baseKbps + Math.round(18 * Math.sin(ratio * Math.PI * 6 + (seed % 100)));
  return {
    codec: preview ? "PREVIEW" : "LOSSLESS",
    rate,
    format: formats[seed % formats.length],
    bitrate: `${kbps} kbps`,
  };
}

/** Format seconds as m:ss. Used by every counted readout. */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Bar count for the full-player's cinematic waveform. Wider than the scrubber. */
export const FULL_WAVE_BARS = SCRUB_WAVE_BARS * 2;

/**
 * Canvas DPR scaling — the single most-skipped canvas step.
 *
 * WHY it matters: a canvas sized in CSS pixels renders at 1 device pixel each on
 * a 2×/3× display, so every line is blurred and every hairline disappears. We
 * back the canvas at physical resolution and scale the context back down, then
 * draw in CSS units as if nothing happened.
 *
 * Returns the CSS-pixel size to draw against, or null when the canvas has no
 * layout box yet (display:none, unmounted tab) — drawing into a 0×0 backing
 * store is wasted work, so callers simply skip that frame.
 */
export function prepareHiDpiCanvas(
  canvas: HTMLCanvasElement,
): { ctx: CanvasRenderingContext2D; width: number; height: number; dpr: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  // Cap the ratio: a 4× display would otherwise allocate a 16× pixel buffer for
  // a decorative waveform. 2 is where the artefact stops being visible.
  const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
  const w = Math.round(rect.width * dpr);
  const h = Math.round(rect.height * dpr);
  // Resizing the backing store CLEARS the canvas, so only do it when it moved.
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width: rect.width, height: rect.height, dpr };
}
