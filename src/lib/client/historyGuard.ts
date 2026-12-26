/**
 * Pure session-scoped guard preventing duplicate Listening History entries
 * when a track pauses and resumes on either playback engine while ensuring a
 * genuinely new play session (different sessionId or trackId) records cleanly.
 */
export interface HistoryRecordState {
  lastTrackId: string | null;
  lastSessionId: number;
}

export function createHistoryRecordState(): HistoryRecordState {
  return { lastTrackId: null, lastSessionId: 0 };
}

export function shouldRecordPlayEvent(
  state: HistoryRecordState,
  trackId: string | null | undefined,
  sessionId: number,
): boolean {
  if (!trackId) return false;
  if (state.lastTrackId === trackId && state.lastSessionId === sessionId) {
    return false;
  }
  return true;
}

export function markPlayEventRecorded(
  state: HistoryRecordState,
  trackId: string,
  sessionId: number,
): HistoryRecordState {
  return { lastTrackId: trackId, lastSessionId: sessionId };
}
