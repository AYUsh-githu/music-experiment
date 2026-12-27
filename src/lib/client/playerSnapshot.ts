/**
 * Pure persistence & restore-position helpers for the global player snapshot
 * (`localStorage['sonic.player.v1']`). Framework-free for direct unit testing.
 */
import type { RepeatMode, Track } from "@/lib/types";

export interface PersistedPlayerSnapshot {
  queue: Track[];
  currentIndex: number;
  repeat: RepeatMode;
  shuffle: boolean;
  positionSec?: number;
}

/**
 * Serializes player state into a JSON-safe snapshot, preserving positive
 * `positionSec` as a floored whole second.
 */
export function buildPlayerSnapshot(input: {
  queue: Track[];
  currentIndex: number;
  repeat: RepeatMode;
  shuffle: boolean;
  positionSec?: number;
}): PersistedPlayerSnapshot {
  const pos =
    typeof input.positionSec === "number" &&
    Number.isFinite(input.positionSec) &&
    input.positionSec > 0
      ? Math.floor(input.positionSec)
      : undefined;
  return {
    queue: input.queue,
    currentIndex: input.currentIndex,
    repeat: input.repeat,
    shuffle: input.shuffle,
    ...(pos !== undefined ? { positionSec: pos } : {}),
  };
}

/**
 * Parses and validates a raw persisted player snapshot JSON string.
 * Returns `null` on corrupt/empty input or out-of-range queue index.
 */
export function parsePlayerSnapshot(raw: string | null): PersistedPlayerSnapshot | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Partial<PersistedPlayerSnapshot>;
    if (!Array.isArray(obj.queue)) return null;
    const currentIndex =
      typeof obj.currentIndex === "number" && Number.isInteger(obj.currentIndex)
        ? obj.currentIndex
        : -1;
    const repeat: RepeatMode =
      obj.repeat === "off" || obj.repeat === "all" || obj.repeat === "one"
        ? obj.repeat
        : "off";
    const shuffle = obj.shuffle === true;
    const positionSec =
      typeof obj.positionSec === "number" &&
      Number.isFinite(obj.positionSec) &&
      obj.positionSec > 0
        ? Math.floor(obj.positionSec)
        : undefined;
    return {
      queue: obj.queue,
      currentIndex,
      repeat,
      shuffle,
      ...(positionSec !== undefined ? { positionSec } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Safely clamps a restored playback offset against the actual media duration
 * (important for iTunes 30-second previews where a full-track offset may exceed
 * the preview length). Leaves 1s of headroom at the end when duration is known.
 */
export function clampRestorePosition(positionSec: number, durationSec: number): number {
  if (!Number.isFinite(positionSec) || positionSec <= 0) return 0;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return Math.floor(positionSec);
  const maxSafe = Math.max(0, durationSec - 1);
  return Math.min(positionSec, maxSafe);
}
