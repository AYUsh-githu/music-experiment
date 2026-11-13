"use client";

/**
 * useKineticTitle — the "living headline" (Phase 8.5).
 *
 * THE EFFECT: the track title behaves like text that is being sung. While audio
 * plays, a soft light travels along the glyphs exactly with the playhead, and
 * the word being reached at this moment lifts to full contrast while the words
 * already sung settle back. It is the karaoke line's read-out, applied to the
 * headline — with no second timer, no re-render, and no audio data.
 *
 * WHY THE PLAYHEAD AND NOT AN ANALYSER: attaching an AnalyserNode (or a
 * MediaElementSource) to the one shared, CORS-proxied <audio> silently kills
 * playback in this app — that hazard is documented on HomeHero and LyricsPanel
 * and is why `useTrackPosition` exists at all. The playhead clock is the single
 * honest signal every audio-reactive effect here derives from, so this uses it.
 *
 * WHY DOM WRITES AND NOT STATE: the values change every frame. Routing them
 * through React would re-render the whole now-playing subtree 60×/s. The loop
 * instead writes ONE custom property (`--sonic-sung`) onto the headline node and
 * flips ONE pair of data attributes on the word spans — and only when the word
 * index actually CHANGES, which is a few times a minute, not 60×/s.
 *
 * GATES — the loop does not exist unless every one is true:
 *   - audio is playing,
 *   - the user has not asked for reduced motion,
 *   - the tab is visible,
 *   - the headline is on screen (IntersectionObserver, read from a REF inside
 *     the tick so toggling it never rebuilds the loop).
 * When a gate closes the last painted frame stays. That is deliberate: this is
 * painted text, and "leave it where it is" is indistinguishable from a still,
 * un-lit title.
 *
 * NOTHING HERE CAN THROW: every audio read is guarded inside `readPosition()`,
 * and a missing node simply ends the effect.
 */

import { useEffect, useRef, type RefObject } from "react";
import { readPosition, subscribeVisibility, isPageVisible } from "@/lib/client/useTrackPosition";

/**
 * Titles longer than this are NOT split into words. WHY: a 40-word title would
 * produce 40 spans, 40 layout boxes and per-word bookkeeping for a surface
 * nobody reads word by word — and such titles are already scrolling in the
 * Marquee, where a per-word light is invisible anyway. Past the cap the headline
 * keeps the travelling sweep and drops the per-word lift.
 */
const MAX_SPLIT_WORDS = 16;

/* The hook returns a bare `RefObject`, NOT an object containing one.
   WHY: `const { ref } = useThing()` then `<span ref={ref}>` is exactly what the
   refs lint rule forbids — it cannot tell a ref that is only ever ATTACHED from
   one being read during render, so any destructuring makes the call site fail the
   build. Returning the ref itself lets callers write the idiomatic, lint-clean
   `<span ref={kineticRef}>`, and keeps the hook's contract to one value. */
type KineticTitleRef = RefObject<HTMLSpanElement | null>;

/**
 * Split a title into addressable word spans.
 *
 * Exported so the renderer and the hook can never disagree about how many words
 * there are. Whitespace is RE-ATTACHED to the word that follows it, so joining
 * the spans reproduces the original string exactly — no lost double spaces, and
 * the Marquee's width measurement stays honest.
 */
export function splitTitleWords(text: string): string[] {
  const parts = text.split(/(\s+)/);
  const words: string[] = [];
  let pending = "";
  for (const part of parts) {
    if (part.length === 0) continue;
    if (part.trim().length === 0) {
      pending += part;
      continue;
    }
    words.push(pending + part);
    pending = "";
  }
  // A trailing run of whitespace belongs to the end of the last word.
  if (pending && words.length > 0) words[words.length - 1] += pending;
  return words.length <= MAX_SPLIT_WORDS ? words : [];
}

/**
 * @param text    the track title
 * @param trackId changes per track; an effect dependency so a new song starts
 *                its light from the top instead of inheriting the previous
 *                track's position for one frame
 * @param playing whether audio is advancing (drives whether the loop exists)
 * @param reduced the user's motion preference (gates the loop off entirely)
 */
export function useKineticTitle(
  text: string,
  trackId: string,
  playing: boolean,
  reduced: boolean,
): KineticTitleRef {
  const ref = useRef<HTMLSpanElement | null>(null);
  // On-screen gate, written by the observer and read INSIDE the tick. A ref —
  // never a dependency — so scrolling past the heading never rebuilds the loop.
  const onscreenRef = useRef(true);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;

    // Resting pose: fully lit. A paused or reduced-motion headline must look
    // like plain text at full contrast, never like a sweep frozen mid-way.
    if (!playing || reduced) {
      node.style.setProperty("--sonic-sung", "1");
      for (const el of node.querySelectorAll<HTMLElement>("[data-sonic-word]")) {
        el.dataset.sung = "false";
        el.dataset.current = "false";
      }
      return;
    }

    // Word count comes from what is actually RENDERED, not from `words`: a long
    // title collapses to a single node above the split cap, and the light must
    // follow what is on screen.
    const wordNodes = Array.from(node.querySelectorAll<HTMLElement>("[data-sonic-word]"));
    const count = wordNodes.length;

    let frame = 0;
    let lastSung = "";
    let lastWord = -2;

    const tick = () => {
      // The visible-tab check is read here, not held as a dependency: a
      // background tab parks the work without tearing the loop down, so
      // returning to the tab resumes from the real playhead.
      if (onscreenRef.current && isPageVisible()) {
        const { ratio } = readPosition();
        const sung = ratio.toFixed(4);
        if (sung !== lastSung) {
          node.style.setProperty("--sonic-sung", sung);
          lastSung = sung;
        }
        if (count > 0) {
          // Clamp to the last word: at ratio 1 an unclamped index would fall off
          // the end and no word would carry the light at the end of a track.
          const index = Math.min(count - 1, Math.floor(ratio * count));
          if (index !== lastWord) {
            // Two writes per word change (a few per minute), never per frame.
            const previous = lastWord >= 0 ? wordNodes[lastWord] : undefined;
            if (previous) {
              previous.dataset.current = "false";
              previous.dataset.sung = "true";
            }
            const next = wordNodes[index];
            if (next) {
              next.dataset.current = "true";
              next.dataset.sung = "false";
            }
            lastWord = index;
          }
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [text, trackId, playing, reduced]);

  // On-screen gate: one observer per headline, disconnected with it. Without
  // IntersectionObserver (very old engine) the gate stays `true`, which costs a
  // little idle work and never paints a wrong frame.
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) onscreenRef.current = entry.isIntersecting;
      },
      { threshold: 0.1 },
    );
    io.observe(node);
    return () => io.disconnect();
  }, []);

  // Hold one subscription to the shared visibility store so its single document
  // listener is armed while a loop could be running. The callback is empty on
  // purpose: the tick polls `isPageVisible()` itself, so there is no state to
  // fan out to.
  useEffect(() => {
    if (!playing || reduced) return;
    return subscribeVisibility(() => {
      /* see above — the tick reads the value directly */
    });
  }, [playing, reduced]);

  return ref;
}
