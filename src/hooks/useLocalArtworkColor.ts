"use client";

import { useEffect, useState } from "react";

/** Downscale target — 24x24 is enough for a representative hue and costs nothing. */
const SAMPLE = 24;
/** Blend toward the brand accent so wildly different covers still cohere. */
const BLEND = 0.25;
/** Blend destination if `--accent` cannot be read. These are the DARK theme's
 *  accent values — the tint is used as a glow over a dark cover, so the dark
 *  accent is the safe default. */
const ACCENT_FALLBACK: [number, number, number] = [45, 212, 191];
/**
 * Read the live `--accent` as an RGB triple (Phase 9).
 *
 * WHY at runtime and not as a constant: the accent is THEMED now. A hardcoded
 * violet here would blend every artwork tint toward a colour the app no longer
 * uses — the single most visible way this theme change could have half-landed,
 * because artwork tints appear on covers, the player and the ambient backdrop.
 *
 * One `getComputedStyle` per extraction, which happens once per artwork URL
 * (results are cached), so it is dwarfed by the canvas decode beside it.
 *
 * Both parsers exist because `getComputedStyle` returns the AUTHORED value for a
 * custom property: globals.css defines `--accent` as a plain hex today, but if
 * that ever becomes `color-mix()` or `oklch()`, browsers resolve it to
 * `rgb(...)`/`color(...)` — the rgb branch keeps that working.
 */
function readAccentRgb(): [number, number, number] {
  try {
    if (typeof window === "undefined") return ACCENT_FALLBACK;
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    if (!raw) return ACCENT_FALLBACK;
    const hex = /^#([0-9a-f]{6})$/i.exec(raw);
    if (hex) {
      const n = parseInt(hex[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const rgb = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(raw);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  } catch {
    // Stylesheet unavailable: fall through to the constant.
  }
  return ACCENT_FALLBACK;
}

/** Bounded load: a hung decode must resolve (to null) rather than hang the hook. */
const LOAD_TIMEOUT_MS = 8000;

/**
 * One-shot dominant-colour extraction for a single artwork URL, for tracks
 * that are NOT the now-playing track.
 *
 * WHY this exists separately from `useArtworkColor`: that hook publishes into
 * the global ArtworkTheme context because the player surfaces must tint
 * together. A hero slide is an arbitrary track that is not playing, so it needs
 * a local, cached result instead. JumpBackIn carries an inline copy of this
 * technique (url + color paired so a stale result can never bleed through); this
 * hook generalises it for the Home hero so the pairing logic has one owner.
 *
 * Resolves `rgb(r g b)` on success and null for every failure mode (no CORS,
 * taint, decode error, timeout). Callers fall back to `--accent`.
 */
export function useLocalArtworkColor(url: string | null | undefined): string | null {
  // Result is stored WITH the URL it belongs to. Storing the colour alone let a
  // stale colour outlive a URL change; pairing them makes "is this current?" a
  // plain equality check during render, with no reset-in-effect.
  const [result, setResult] = useState<{ url: string; color: string | null } | null>(null);

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    void extract(url).then((color) => {
      // Async continuation only — publishing an external-system result.
      if (!cancelled) setResult({ url, color });
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  return url && result && result.url === url ? result.color : null;
}

/** Downscale + most-saturated-pixel scan. Never throws. */
async function extract(url: string): Promise<string | null> {
  const img = await loadCorsImage(url).catch(() => null);
  if (!img || img.naturalWidth === 0) return null;

  try {
    const canvas = document.createElement("canvas");
    canvas.width = SAMPLE;
    canvas.height = SAMPLE;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE);
    const { data } = ctx.getImageData(0, 0, SAMPLE, SAMPLE);

    let best: [number, number, number] | null = null;
    let bestScore = -1;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue; // skip transparent padding
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      // Saturation x value: never let a near-black or near-white pixel win.
      const score = max === 0 ? 0 : ((max - min) / max) * (max / 255);
      if (score > bestScore) {
        bestScore = score;
        best = [r, g, b];
      }
    }
    if (!best) return null;
    const [br, bg, bb] = best;
    const accent = readAccentRgb();
    const mix = (c: number, a: number) => Math.round(c + (a - c) * BLEND);
    return `rgb(${mix(br, accent[0])} ${mix(bg, accent[1])} ${mix(bb, accent[2])})`;
  } catch {
    // Canvas taint / decode edge case -> no tint rather than a broken hero.
    return null;
  }
}

/**
 * Hidden dedicated crossOrigin <img> (never the shared visible Artwork).
 * Every settle path is terminal exactly once: timeout, onload and onerror all
 * funnel through `finish`, so a late event after a timeout cannot resolve twice.
 */
function loadCorsImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // MUST precede src, otherwise the canvas taints silently.
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      fn();
    };
    const timer = window.setTimeout(
      () => finish(() => reject(new Error("artwork load timed out"))),
      LOAD_TIMEOUT_MS,
    );
    img.onload = () => finish(() => resolve(img));
    img.onerror = () => finish(() => reject(new Error("artwork not CORS-loadable")));
    img.src = url;
  });
}
