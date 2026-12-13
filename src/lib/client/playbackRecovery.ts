/**
 * Pure failure-recovery policy for stream resolution & <audio> playback errors.
 *
 * Kept framework-free so scripts/qa-recovery.ts can exercise every branch
 * directly via tsx without DOM or React.
 */

export const MAX_CONSECUTIVE_SKIPS = 3;

export type FailureSource = "audio" | "resolve";

export interface FailureDecisionInput {
  source: FailureSource;
  /** HTTP status code when `source === "resolve"` (e.g. 503 when every server source failed). */
  status?: number;
  /** 1-based failure attempt count for the current track bind (1 = first failure). */
  attempt: number;
  consecutiveSkips: number;
  hasNext: boolean;
  offline: boolean;
}

export type FailureDecision = "retry" | "skip" | "stop";

/**
 * Decide whether a playback/resolve failure should silently retry once, skip
 * to the next track, or halt playback with an error state.
 */
export function decideOnFailure(input: FailureDecisionInput): FailureDecision {
  const { source, status, attempt, consecutiveSkips, hasNext, offline } = input;

  if (offline) return "stop";

  // 503 NO_SOURCE means every server-side fallback already exhausted cleanly;
  // repeating the same /api/stream request immediately adds latency for nothing.
  const isDefinitiveResolveFailure = source === "resolve" && status === 503;

  if (!isDefinitiveResolveFailure && attempt <= 1) {
    return "retry";
  }

  if (hasNext && consecutiveSkips < MAX_CONSECUTIVE_SKIPS) {
    return "skip";
  }

  return "stop";
}
