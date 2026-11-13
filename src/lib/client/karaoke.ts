/**
 * karaoke.ts — word-level progress for the active lyric line.
 *
 * WHY this is an estimate: the LRC lyrics the app receives carry ONE timestamp
 * per line, not per word. There is no true word timing to read. The honest
 * approximation is to spread the line's time span evenly across its words, so
 * the highlight advances word by word while the line plays. The UI labels this
 * as karaoke-style, not as exact word sync.
 *
 * Pure functions only: no DOM, no React, no audio. Given the same inputs they
 * always return the same output, which makes them trivial to verify.
 */

/** Words of a line, split on whitespace. Empty input yields no words. */
export function splitWords(text: string): string[] {
  return text.split(/\s+/).filter((w) => w.length > 0);
}

/**
 * How far through a line the playhead is, as a fraction in [0, 1].
 *
 * @param lineStartMs  timestamp of the active line
 * @param lineEndMs    timestamp of the NEXT line, or the track end for the last one
 * @param timeMs       current playhead in ms
 */
export function lineProgress(lineStartMs: number, lineEndMs: number, timeMs: number): number {
  const span = lineEndMs - lineStartMs;
  // A zero or negative span (duplicate timestamps, or a missing end) has no
  // meaningful progress. Show the whole line as sung rather than dividing by 0.
  if (span <= 0) return timeMs >= lineStartMs ? 1 : 0;
  const raw = (timeMs - lineStartMs) / span;
  return Math.min(1, Math.max(0, raw));
}

/**
 * How many whole words are sung at a given progress.
 * Uses floor so a word lights only once the playhead has fully reached it, and
 * clamps so an out-of-range progress can never index past the last word.
 */
export function wordsSung(wordCount: number, progress: number): number {
  if (wordCount <= 0) return 0;
  const count = Math.floor(progress * wordCount);
  return Math.min(wordCount, Math.max(0, count));
}
