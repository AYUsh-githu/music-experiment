"use client";

/**
 * Global player: Context + reducer over a single shared <audio> element.
 *
 * WHY the audio lives here (not scattered per page): every route renders the
 * same provider in the root layout, so one <audio> element survives route
 * changes and playback continues uninterrupted while navigating.
 *
 * WHY a useReducer instead of several useState hooks: the player's state
 * transitions (queue, index, repeat, shuffle) have real interdependencies
 * (e.g. NEXT must wrap around the queue respecting repeat, and removing the
 * current track must re-point the index), and a reducer keeps all of that
 * logic in one pure, testable place.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { RepeatMode, SearchResponse, Track, TrackId } from "@/lib/types";
import { getApiUrl } from "@/lib/api";
import type { AppSettings } from "./settings";
import {
  bindPlayHandler,
  unbindPlayHandler,
  bindQueueHandler,
  unbindQueueHandler,
} from "./playerBridge";
import { recordPlay, getHistory } from "./db";
import { useAppSettings } from "./settings";
import { toast } from "./toast";
import { getProgress, setProgress } from "./progressStore";
import { setActivePlaybackEngine } from "./playState";
import { decideOnFailure, MAX_CONSECUTIVE_SKIPS } from "./playbackRecovery";
import {
  buildAltEmbedSearchQuery,
  decideNextWaterfallStep,
  extractYouTubeVideoId,
  pickAlternateEmbeddableTrack,
  planMutualExclusion,
  YOUTUBE_STARTUP_TIMEOUT_MS,
  type PlaybackEngine,
  type WaterfallTier,
} from "./playbackWaterfall";
import {
  ensureYouTubePlayerReady,
  setYouTubeCallbacks,
  ytGetCurrentTime,
  ytGetDuration,
  ytLoadVideo,
  ytPause,
  ytPlay,
  ytSeek,
  ytSetMuted,
  ytSetVolume,
  ytStop,
  YT_STATE,
} from "./youtubeIframe";
import {
  computeForwardIndex,
  initialState,
  reducer,
} from "./playerReducer";
import {
  createHistoryRecordState,
  markPlayEventRecorded,
  shouldRecordPlayEvent,
} from "./historyGuard";
import {
  buildPlayerSnapshot,
  clampRestorePosition,
  parsePlayerSnapshot,
  type PersistedPlayerSnapshot,
} from "./playerSnapshot";

/* -------------------------------------------------------------------------- */
/* State & persistence helpers                                                */
/* -------------------------------------------------------------------------- */

type PersistedSnapshot = PersistedPlayerSnapshot;

const STORAGE_KEY = "sonic.player.v1";
/** Persisted loudness preference key. The spec (§ WS1 / F10) mandates `sonic.volume`;
 *  the previous key `sonic.player.volume.v1` is still read as a migration
 *  fallback so an existing user keeps their saved volume, but only the new key
 *  is written. */
const VOLUME_STORAGE_KEY = "sonic.volume";
/** Legacy key retained purely for a one-time read fallback. */
const LEGACY_VOLUME_STORAGE_KEY = "sonic.player.volume.v1";
/** Fired on the window after a play is recorded to history, so surfaces that
 *  render "recently played" (HomeView) can refresh without polling (defect 9). */
export const LIBRARY_UPDATED_EVENT = "sonic:library-updated";

/** Load {volume,muted} from localStorage, clamping to valid ranges. Best-effort:
 *  any failure (blocked storage, corrupt JSON) falls back to the defaults.
 *  Reads the new `sonic.volume` key first, then falls back to the legacy
 *  `sonic.player.volume.v1` key so a pre-upgrade user keeps their volume. */
function loadVolumePref(): { volume: number; muted: boolean } {
  try {
    const raw =
      window.localStorage.getItem(VOLUME_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_VOLUME_STORAGE_KEY);
    if (!raw) return { volume: 1, muted: false };
    const parsed = JSON.parse(raw) as { volume?: unknown; muted?: unknown };
    const volume =
      typeof parsed.volume === "number"
        ? Math.min(1, Math.max(0, parsed.volume))
        : 1;
    const muted = parsed.muted === true;
    return { volume, muted };
  } catch {
    return { volume: 1, muted: false };
  }
}

/** Wrap IndexedDB/localStorage access so a blocked/quirked browser can't crash the player. */
function loadPersistedSnapshot(): PersistedSnapshot | null {
  try {
    return parsePlayerSnapshot(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Upper bound for the stream-prefetch cache so it cannot grow unbounded (plan §5.2). */
const PREFETCH_CACHE_MAX = 8;

/** Prefetched googlevideo URLs expire well before their advertised HMAC life;
 *  drop any cached prefetch entry older than 10 minutes so play re-resolves fresh. */
export const PREFETCH_TTL_MS = 10 * 60 * 1000;

interface PrefetchEntry {
  url: string;
  quality: AppSettings["quality"];
  cachedAt: number;
}

/** Max seeds radio appends per queue fill (plan §4.1). */
const RADIO_SEED_CAP = 15;

/** Generate an integer 32-bit seed outside the pure reducer. */
function makeSeed(): number {
  return Math.floor(Math.random() * 0x1_0000_0000);
}

/* -------------------------------------------------------------------------- */
/* Context & hook                                                             */
/* -------------------------------------------------------------------------- */

export interface PlayerActions {
  playTrack: (t: Track) => void;
  playQueue: (tracks: Track[], index: number) => void;
  addToQueue: (t: Track) => void;
  playNext: (t: Track) => void;
  removeFromQueue: (index: number) => void;
  moveInQueue: (from: number, to: number) => void;
  toggleRepeat: () => void;
  toggleShuffle: () => void;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  next: () => void;
  prev: () => void;
  nextTrack: () => Track | null;
  openPlayer: () => void;
  closePlayer: () => void;
  /** Set the output gain (0..1). Raising it above 0 also unmutes. */
  setVolume: (volume: number) => void;
  /** Mute/unmute the shared <audio> element. */
  toggleMute: () => void;
}

interface PlayerApi extends PlayerActions {
  // state
  queue: Track[];
  currentTrack: Track | null;
  currentIndex: number;
  repeat: RepeatMode;
  shuffle: boolean;
  ready: boolean;
  playing: boolean;
  duration: number;
  error: string | null;
  nowPlayingOpen: boolean;
  isPreview: boolean;
  volume: number;
  muted: boolean;
  activeEngine: PlaybackEngine;
}

const PlayerContext = createContext<PlayerApi | null>(null);
const PlayerActionsContext = createContext<PlayerActions | null>(null);

interface PlayerProviderProps {
  children: ReactNode;
}

/** Mounts the shared <audio>, wires bridge + persistence, and exposes the player API. */
export function PlayerProvider({ children }: PlayerProviderProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [state, dispatch] = useReducer(reducer, initialState);
  const [activeEngine, setActiveEngineState] = useState<PlaybackEngine>("html-audio");

  const activeEngineRef = useRef<PlaybackEngine>("html-audio");
  const setActiveEngine = useCallback((next: PlaybackEngine) => {
    activeEngineRef.current = next;
    setActivePlaybackEngine(next);
    setActiveEngineState(next);
  }, []);

  // Waterfall tracking refs (all updated in effects/handlers, never during render).
  // Monotonic session token incremented on every bind/unbind/resolution so a
  // late async /api/stream or YouTube IFrame callback can never reset active audio.
  const playSessionIdRef = useRef<number>(0);
  const waterfallTierRef = useRef<WaterfallTier>("tier1_iframe");
  const iframeTrackRef = useRef<Track | null>(null);
  const iframeTriedIdsRef = useRef<Set<string>>(new Set());
  const iframeAltRetryUsedRef = useRef<boolean>(false);
  const iframeStartTimerRef = useRef<number | null>(null);
  const iframeProgressTimerRef = useRef<number | null>(null);
  const iframeActiveSessionRef = useRef<number>(0);
  const htmlFallbackTrackIdRef = useRef<string | null>(null);
  const iframeLastDurationRef = useRef<number>(0);

  const clearIframeTimers = useCallback(() => {
    if (iframeStartTimerRef.current !== null) {
      window.clearTimeout(iframeStartTimerRef.current);
      iframeStartTimerRef.current = null;
    }
    if (iframeProgressTimerRef.current !== null) {
      window.clearInterval(iframeProgressTimerRef.current);
      iframeProgressTimerRef.current = null;
    }
  }, []);

  const stopYouTubeEngine = useCallback(() => {
    clearIframeTimers();
    iframeTrackRef.current = null;
    iframeActiveSessionRef.current = 0;
    ytStop();
  }, [clearIframeTimers]);

  // Live mirror of reducer state for use inside stable event listeners (which
  // otherwise capture a stale closure from their registration render).
  // WHY a ref: the <audio> 'ended'/'timeupdate' handlers are registered once,
  // but must read the current repeat/shuffle/duration at fire time.
  // WHY an effect (not a render-time write): React forbids mutating a ref during
  // render (react-hooks/refs). Updating it after every render keeps listeners
  // that fire later (post-effects) on the latest state.
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  });

  // Live mirror of app settings for use inside stable event listeners, same
  // reasoning as stateRef: the <audio> 'ended' handler is registered once but
  // must read the CURRENT radio/quality preference at fire time.
  const [settings] = useAppSettings();
  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  // Client-side cache of resolved stream URLs for tracks we expect to play next
  // (plan §5.2). Keyed by track id -> { url, quality, cachedAt }, bounded by
  // PREFETCH_TTL_MS and invalidated if the user changes audio quality.
  const prefetchCacheRef = useRef<Map<TrackId, PrefetchEntry>>(new Map());

  // Track ids for which a prefetch fetch is CURRENTLY in flight. Guards the
  // 70% prefetch effect (which re-runs ~4x/sec on timeupdate) so it can't
  // launch a duplicate /api/stream request for the same track while one is
  // already resolving — without this the async window floods the server with
  // 4-8 identical requests (fix: prefetch request flood).
  // WHY a ref: read/written synchronously inside the effect, never renders.
  const inFlightPrefetchRef = useRef<Set<TrackId>>(new Set());

  // Track ids already attempted by the prefetch effect this queue session,
  // regardless of outcome. A track that is permanently unavailable would
  // otherwise be re-fetched on every 70% tick forever; this makes each track
  // attempted at most once per queue (fix: retry-loop prevention).
  // WHY a ref: must not trigger re-renders when it changes.
  const prefetchDoneRef = useRef<Set<TrackId>>(new Set());

  // True while the stream-resolution effect is asynchronously fetching/setting
  // a stream for the currently-loaded track. The play/pause effect checks it so
  // a NEXT/PLAY (which flips `playing:true` with a STALE src still bound) never
  // calls audio.play() on the old track — the stream effect owns playback start
  // for a fresh track and plays only after the new src is bound (fix: the
  // previous behavior audibly played the previous track during the load gap).
  // WHY a ref (not state): it must be set/read synchronously across two effects
  // in the same commit without triggering a re-render.
  const streamLoadingRef = useRef(false);

  // True while a radio fetch (radioContinue's /api/related) is in flight.
  // WHY: the queue can reach its end via BOTH the 'ended' listener and a manual
  // NEXT in the same instant; both route through forwardOrRadio -> radioContinue.
  // Without a gate, two concurrent fetches each compute the SAME dedupe set against
  // the pre-dispatch queue and both dispatch RADIO_SEEDS, doubling every seed.
  // The ref re-entrancy guard lets only the first run through to dispatch.
  const radioInFlightRef = useRef(false);

  // Guards against double-recording a single playback start. BOTH the stream
  // effect's play() and the 'playing' DOM event fire around the same start;
  // recordPlay dedupes consecutive entries internally, but this ref makes sure
  // the same track id isn't handed to it twice for one start. It is reset
  // whenever the target track changes so a genuinely new track records again.
  // WHY a ref (not state): it must be read/written from a stable DOM listener
  // without triggering re-renders, and it never needs to drive the UI.
  const historyRecordRef = useRef(createHistoryRecordState());

  // Clear all prefetched URLs when the user switches playback quality so a
  // previously prefetched Best/Low URL can never be served under the new tier.
  useEffect(() => {
    prefetchCacheRef.current.clear();
    prefetchDoneRef.current.clear();
  }, [settings.quality]);

  // Recovery & bind tracking refs for silent retry, mid-track resume, and skip limits.
  const boundSrcAttrRef = useRef<string | null>(null);
  const activeBindTokenRef = useRef(0);
  const trackAttemptRef = useRef(0);
  const consecutiveSkipsRef = useRef(0);
  const resumePositionRef = useRef<{ trackId: string; seconds: number } | null>(null);
  const bypassPrefetchTrackIdRef = useRef<string | null>(null);
  const pendingRecoveryTimerRef = useRef<number | null>(null);

  const cancelPendingRecovery = useCallback(() => {
    if (pendingRecoveryTimerRef.current !== null) {
      window.clearTimeout(pendingRecoveryTimerRef.current);
      pendingRecoveryTimerRef.current = null;
    }
  }, []);

  /* ------------------------- toast dedupe refs (Phase 5 §5.2) ------------------------- */

  // Last error string announced via toast. Streaming failures all reuse the SAME
  // constant message, so we announce only when it actually (re)appears after
  // being cleared — otherwise one error would spam the stack on every re-render.
  const lastErrorToastRef = useRef<string | null>(null);

  // Last track id announced as "now playing", so an unchanged/replayed track
  // never re-fires the confirmation toast.
  const lastNowPlayingIdRef = useRef<string | null>(null);

  // Whether the provider has finished its first render. Blocks toasts on the
  // initial mount (where nothing is purposely "new") per Phase 5 §5.2.
  const initializedRef = useRef(false);
  useEffect(() => {
    initializedRef.current = true;
  }, []);

  // Reset per-track retry counter, history recording guard, and pending
  // recovery when the target track changes.
  useEffect(() => {
    cancelPendingRecovery();
    trackAttemptRef.current = 0;
    if (state.loadedTrack && historyRecordRef.current.lastTrackId !== state.loadedTrack.id) {
      historyRecordRef.current = createHistoryRecordState();
    }
    if (
      resumePositionRef.current &&
      (!state.loadedTrack || resumePositionRef.current.trackId !== state.loadedTrack.id)
    ) {
      resumePositionRef.current = null;
    }
  }, [state.loadedTrack, cancelPendingRecovery]);

  // Clear pending recovery timers if the provider unmounts.
  useEffect(() => cancelPendingRecovery, [cancelPendingRecovery]);

  // When a saved session is restored on reload, the track appears WITHOUT a user
  // gesture intending something new; per §5.2 we don't announce that track. Set
  // by the restore effect so the now-playing toast skips its first resume.
  const restoredPlayingIdRef = useRef<string | null>(null);
  /** Saved position (seconds) waiting to be applied once the restored track plays. */
  const pendingRestorePosRef = useRef<{ trackId: string; positionSec: number } | null>(null);

  /* ---------------------- radio autoplay (plan §4.1) ---------------------- */

  /**
   * When the queue would otherwise end (repeat off, past the last track) and the
   * user has radio enabled, fetch similar tracks for the just-ended track, dedupe
   * against the current queue + history + the ended track itself, append fresh
   * seeds, and start playing the first one. Returns true when it picked up playback.
   *
   * WHY reads from refs at call time: invoked from a once-registered listener and
   * after async scheduling, so it needs the CURRENT queue/settings — not a stale
   * render closure. PlayerApi-consistent quality is threaded to /api/stream via
   * the prefetch path; this /api/related call uses the current settings.radio gate.
   */
  const radioContinue = useCallback(async (ended: Track): Promise<boolean> => {
    if (!settingsRef.current.radio) return false;
    // Re-entrancy gate: if a radio fetch is already in flight (e.g. the 'ended'
    // listener and a simultaneous manual NEXT both reached here), let the first
    // one own the dispatch to avoid double-seeding the same block.
    if (radioInFlightRef.current) return true; // already being handled
    radioInFlightRef.current = true;

    // Record the queue position this radio fill is anchored to. If the user
    // navigates the queue while the fetch is in flight, we must NOT yank them
    // back to the seeded block — a late dispatch would hijack their position.
    const anchorIndex = stateRef.current.currentIndex;

    // Dedupe: ignore tracks already in the queue, the ended track itself, and
    // anything in play history so radio doesn't immediately repeat something heard.
    try {
      const seen = new Set<string>();
      for (const t of stateRef.current.queue) seen.add(t.id);
      seen.add(ended.id);
      const history = await getHistory().catch(() => [] as Track[]);
      for (const h of history) if (h?.id) seen.add(h.id);

      try {
        const url = getApiUrl(
          `/api/related?videoId=${encodeURIComponent(ended.videoId)}` +
          `&title=${encodeURIComponent(ended.title)}` +
          `&artist=${encodeURIComponent(ended.artist)}`,
        );
        const res = await fetch(url);
        const data: unknown = await res.json();
        if (!res.ok || (data as { ok?: boolean })?.ok !== true) return false;

        // Freshness guard: only dispatch (which repositions to the seeded block)
        // if the user is STILL at the anchor — i.e. hasn't manually advanced or
        // played something else while /api/related was resolving. Otherwise drop
        // the seeds entirely; the next queue end re-triggers radio cleanly.
        const s = stateRef.current;
        if (s.currentIndex !== anchorIndex) return false;

        const results = ((data as { results?: Track[] }).results) ?? [];
        const seeds = results
          .filter((t) => t && t.id && !seen.has(t.id))
          .slice(0, RADIO_SEED_CAP);
        // Guard infinite loop: with zero usable seeds, stop cleanly rather than
        // re-triggering radio for the same end.
        if (seeds.length === 0) return false;
        dispatch({ type: "RADIO_SEEDS", seeds, seed: makeSeed() });
        return true;
      } catch {
        // A network/server failure must never loop; fall back to a clean stop.
        return false;
      }
    } finally {
      radioInFlightRef.current = false;
    }
  }, []);

  /**
   * Core forward decision shared by manual NEXT and auto-advance-on-end. Advances
   * normally when a next index exists; at a true queue end (repeat off) it falls
   * back to radio when enabled, otherwise dispatches NEXT to stop — the existing
   * default-compatible behavior when radio is off.
   */
  const forwardOrRadio = useCallback((skipFailed = false) => {
    const s = stateRef.current;
    // When skipping a failed track, treat repeat="one" as "off" so auto-skip
    // never re-selects or freezes metadata on the unavailable track.
    const effectiveRepeat: RepeatMode = skipFailed && s.repeat === "one" ? "off" : s.repeat;
    const hasPassWrap = effectiveRepeat === "all" && s.queue.length > 0;
    const idx = computeForwardIndex(
      s.currentIndex,
      s.queue.length,
      effectiveRepeat,
      s.shuffle,
      s.shuffleOrder
    );
    if ((idx !== -1 && (!skipFailed || idx !== s.currentIndex)) || hasPassWrap) {
      if (skipFailed && s.repeat === "one") {
        if (idx !== -1 && idx !== s.currentIndex && s.queue[idx]) {
          dispatch({ type: "PLAY_QUEUE", tracks: s.queue, index: idx, seed: makeSeed() });
          return;
        }
      } else {
        dispatch({ type: "NEXT", seed: makeSeed() });
        return;
      }
    }
    const ended =
      s.currentIndex >= 0 && s.currentIndex < s.queue.length
        ? s.queue[s.currentIndex]
        : null;
    if (!settingsRef.current.radio || !ended) {
      setProgress(0);
      dispatch({ type: "SET_ERROR", message: "Track unavailable — playback stopped" });
      return;
    }
    void radioContinue(ended);
  }, [radioContinue]);

  /**
   * Handle a stream-resolve or <audio> playback failure for `failedTrack`:
   * silently retry once (preserving >2s playback position via resumePositionRef),
   * skip up to MAX_CONSECUTIVE_SKIPS tracks with one toast, or stop cleanly.
   */
  const handlePlaybackFailure = useCallback(
    (source: "audio" | "resolve", failedTrack: Track, status?: number) => {
      const s = stateRef.current;
      if (s.loadedTrack !== failedTrack || !s.playing) return;

      cancelPendingRecovery();
      prefetchCacheRef.current.delete(failedTrack.id);

      const audio = audioRef.current;
      const pos = audio
        ? Number.isFinite(audio.currentTime) && audio.currentTime > 0
          ? audio.currentTime
          : getProgress()
        : getProgress();

      const attempt = ++trackAttemptRef.current;
      const effectiveRepeat: RepeatMode = s.repeat === "one" ? "off" : s.repeat;
      const forwardIdx = computeForwardIndex(
        s.currentIndex,
        s.queue.length,
        effectiveRepeat,
        s.shuffle,
        s.shuffleOrder
      );
      const hasForward = forwardIdx !== -1 && forwardIdx !== s.currentIndex;
      const hasPassWrap = effectiveRepeat === "all" && s.queue.length > 1;
      const hasRadio = Boolean(
        settingsRef.current.radio && s.queue.length > 0 && s.currentIndex >= 0
      );
      const hasNext =
        (s.queue.length > 1 && (hasForward || hasPassWrap)) || hasRadio;
      const offline =
        typeof navigator !== "undefined" && navigator.onLine === false;

      const decision = decideOnFailure({
        source,
        status,
        attempt,
        consecutiveSkips: consecutiveSkipsRef.current,
        hasNext,
        offline,
      });

      if (decision === "retry") {
        bypassPrefetchTrackIdRef.current = failedTrack.id;
        // Preserve mid-track playback position (including seeks past 1s) so
        // in-place recovery resumes at the user's timestamp instead of 0:00.
        if (pos > 1) {
          resumePositionRef.current = { trackId: failedTrack.id, seconds: pos };
        }
        pendingRecoveryTimerRef.current = window.setTimeout(() => {
          pendingRecoveryTimerRef.current = null;
          const cur = stateRef.current;
          if (cur.loadedTrack !== failedTrack || !cur.playing) return;
          dispatch({ type: "AUTO_RETRY" });
        }, 250);
        return;
      }

      if (decision === "skip") {
        consecutiveSkipsRef.current += 1;
        resumePositionRef.current = null;
        toast.info(`Skipped “${failedTrack.title}” — track unavailable`);
        pendingRecoveryTimerRef.current = window.setTimeout(() => {
          pendingRecoveryTimerRef.current = null;
          const cur = stateRef.current;
          if (cur.loadedTrack !== failedTrack || !cur.playing) return;
          forwardOrRadio(true);
        }, 200);
        return;
      }

      resumePositionRef.current = null;
      const message = offline
        ? "Offline — playback stopped"
        : consecutiveSkipsRef.current >= MAX_CONSECUTIVE_SKIPS
          ? "Multiple tracks failed — playback stopped"
          : "Track unavailable — trying another source…";
      dispatch({ type: "SET_ERROR", message });
    },
    [cancelPendingRecovery, forwardOrRadio]
  );

  // Holds the latest auto-advance behavior for the once-registered 'ended'
  // listener (registered with deps []). Replays on repeat 'one'; otherwise the
  // shared forward/radio path. Updated each render so the listener is current.
  const endedForwardRef = useRef<() => void>(() => {});
  useEffect(() => {
    endedForwardRef.current = () => {
      const s = stateRef.current;
      // Repeat 'one' replays the SAME track on whichever engine is active.
      if (s.repeat === "one") {
        if (activeEngineRef.current === "youtube-iframe") {
          ytSeek(0);
          ytPlay();
        } else {
          const a = audioRef.current;
          if (a) {
            a.currentTime = 0;
            void a.play().catch(() => undefined);
          }
        }
        setProgress(0);
        return;
      }
      forwardOrRadio();
    };
  }, [forwardOrRadio]);

  /* ------------------------- <audio> wiring ------------------------- */

  // Handles Tier 1 -> Tier 2 (alternate embeddable upload) -> Tier 3 (/api/stream + <audio>).
  const handleIframeFailureRef = useRef<
    (track: Track, sessionId: number, reason: { kind: "iframe_error"; code?: number } | { kind: "iframe_timeout" } | { kind: "iframe_api_unavailable" }) => void
  >(() => {});

  const startIframeWatchdog = useCallback(
    (track: Track, sessionId: number) => {
      if (iframeStartTimerRef.current !== null) {
        window.clearTimeout(iframeStartTimerRef.current);
      }
      iframeStartTimerRef.current = window.setTimeout(() => {
        iframeStartTimerRef.current = null;
        if (playSessionIdRef.current !== sessionId) return;
        if (iframeTrackRef.current?.id !== track.id) return;
        if (!stateRef.current.playing) return;
        handleIframeFailureRef.current(track, sessionId, { kind: "iframe_timeout" });
      }, YOUTUBE_STARTUP_TIMEOUT_MS);
    },
    [],
  );

  const fallBackToHtmlAudio = useCallback(
    (track: Track) => {
      clearIframeTimers();
      iframeTrackRef.current = null;
      iframeActiveSessionRef.current = 0;
      const excl = planMutualExclusion("html-audio");
      if (excl.stopYouTubeIframe) ytStop();
      htmlFallbackTrackIdRef.current = track.id;
      waterfallTierRef.current = "tier3_html_audio";
      setActiveEngine("html-audio");
      trackAttemptRef.current = 0;
      dispatch({ type: "RETRY_STREAM" });
    },
    [clearIframeTimers, setActiveEngine],
  );

  useEffect(() => {
    handleIframeFailureRef.current = (track, sessionId, reason) => {
      const sessionMatches =
        playSessionIdRef.current === sessionId &&
        iframeTrackRef.current?.id === track.id &&
        stateRef.current.playing;

      const decision = decideNextWaterfallStep(
        {
          currentTier: waterfallTierRef.current,
          altRetryUsed: iframeAltRetryUsedRef.current,
          sessionMatches,
        },
        reason,
      );

      if (decision.action === "ignore") return;

      if (decision.action === "fallback_html_audio") {
        fallBackToHtmlAudio(track);
        return;
      }

      if (decision.action === "retry_alt_iframe") {
        clearIframeTimers();
        iframeAltRetryUsedRef.current = true;
        waterfallTierRef.current = "tier2_alt_iframe";
        void (async () => {
          try {
            const altQuery = buildAltEmbedSearchQuery(track);
            const res = await fetch(
              getApiUrl(`/api/search?q=${encodeURIComponent(altQuery)}&limit=8`),
            );
            const data = (await res.json().catch(() => null)) as SearchResponse | null;
            if (playSessionIdRef.current !== sessionId || !stateRef.current.playing) return;
            if (res.ok && data?.ok && Array.isArray(data.results)) {
              const alt = pickAlternateEmbeddableTrack(
                data.results,
                iframeTriedIdsRef.current,
                track,
              );
              if (alt) {
                iframeTriedIdsRef.current.add(alt.videoId);
                iframeActiveSessionRef.current = sessionId;
                const loaded = ytLoadVideo(alt.videoId);
                if (loaded) {
                  startIframeWatchdog(track, sessionId);
                  return;
                }
              }
            }
          } catch {
            // Fall through to Tier 3 HTML5 audio fallback.
          }
          if (playSessionIdRef.current !== sessionId || !stateRef.current.playing) return;
          fallBackToHtmlAudio(track);
        })();
      }
    };
  }, [clearIframeTimers, fallBackToHtmlAudio, startIframeWatchdog]);

  // Wire global YT.Player callbacks cleanly via refs so the single persistent
  // player never needs to be destroyed/recreated on React state updates.
  useEffect(() => {
    const startProgressPoll = () => {
      if (iframeProgressTimerRef.current !== null) return;
      iframeProgressTimerRef.current = window.setInterval(() => {
        if (activeEngineRef.current !== "youtube-iframe" || !stateRef.current.playing) return;
        const cur = ytGetCurrentTime();
        const dur = ytGetDuration();
        setProgress(cur);
        if (dur > 0 && Math.abs(dur - iframeLastDurationRef.current) > 0.5) {
          iframeLastDurationRef.current = dur;
          dispatch({ type: "SET_DURATION", duration: dur });
        }
        try {
          if (dur > 0) {
            navigator.mediaSession.setPositionState?.({
              duration: dur,
              playbackRate: 1,
              position: Math.min(cur, dur),
            });
          }
        } catch {
          // Best-effort MediaSession sync.
        }
      }, 300);
    };

    setYouTubeCallbacks({
      onStateChange: (ytState) => {
        if (activeEngineRef.current !== "youtube-iframe") return;
        const curTrack = iframeTrackRef.current;
        const sessionId = iframeActiveSessionRef.current;
        if (!curTrack || sessionId !== playSessionIdRef.current) return;

        if (ytState === YT_STATE.PLAYING) {
          if (iframeStartTimerRef.current !== null) {
            window.clearTimeout(iframeStartTimerRef.current);
            iframeStartTimerRef.current = null;
          }
          trackAttemptRef.current = 0;
          consecutiveSkipsRef.current = 0;
          dispatch({ type: "SET_PREVIEW", isPreview: false });
          dispatch({ type: "SET_READY" });
          const dur = ytGetDuration();
          if (dur > 0 && Math.abs(dur - iframeLastDurationRef.current) > 0.5) {
            iframeLastDurationRef.current = dur;
            dispatch({ type: "SET_DURATION", duration: dur });
          }
          const pendingYtPos = pendingRestorePosRef.current;
          if (pendingYtPos && curTrack.id === pendingYtPos.trackId) {
            pendingRestorePosRef.current = null;
            const cur = ytGetCurrentTime();
            const target = clampRestorePosition(pendingYtPos.positionSec, dur || curTrack.duration || 0);
            if (target > 0 && cur < target - 1.5) {
              ytSeek(target);
              setProgress(target);
            }
          }
          startProgressPoll();
          const s = stateRef.current;
          if (
            s.loadedTrack &&
            initializedRef.current &&
            s.loadedTrack.id !== lastNowPlayingIdRef.current &&
            s.loadedTrack.id !== restoredPlayingIdRef.current
          ) {
            lastNowPlayingIdRef.current = s.loadedTrack.id;
            toast.info(`Now playing: ${s.loadedTrack.title}`);
          }
          if (
            s.loadedTrack &&
            shouldRecordPlayEvent(historyRecordRef.current, s.loadedTrack.id, sessionId)
          ) {
            historyRecordRef.current = markPlayEventRecorded(
              historyRecordRef.current,
              s.loadedTrack.id,
              sessionId,
            );
            restoredPlayingIdRef.current = null;
            void recordPlay(s.loadedTrack).catch(() => undefined);
            try {
              window.dispatchEvent(new Event(LIBRARY_UPDATED_EVENT));
            } catch {
              // ignore
            }
          }
        } else if (ytState === YT_STATE.BUFFERING) {
          // Actively buffering — extend watchdog instead of timing out prematurely.
          if (iframeStartTimerRef.current !== null) {
            startIframeWatchdog(curTrack, sessionId);
          }
        } else if (ytState === YT_STATE.PAUSED) {
          if (iframeProgressTimerRef.current !== null) {
            window.clearInterval(iframeProgressTimerRef.current);
            iframeProgressTimerRef.current = null;
          }
        } else if (ytState === YT_STATE.ENDED) {
          clearIframeTimers();
          endedForwardRef.current();
        }
      },
      onError: (code) => {
        if (activeEngineRef.current !== "youtube-iframe") return;
        const curTrack = iframeTrackRef.current;
        const sessionId = iframeActiveSessionRef.current;
        if (!curTrack || sessionId !== playSessionIdRef.current) return;
        handleIframeFailureRef.current(curTrack, sessionId, { kind: "iframe_error", code });
      },
    });

    return () => {
      clearIframeTimers();
    };
  }, [clearIframeTimers, startIframeWatchdog]);

  // Tracks which loadedTrack object + streamAttempt are currently bound to
  // audioRef.current. Used to distinguish "pause/resume an already-bound track"
  // from "deferred track loaded while paused (must stay unbound until play)".
  const boundTrackRef = useRef<Track | null>(null);
  const boundAttemptRef = useRef<number>(-1);
  // Prevents the mount-time persist effect from overwriting localStorage before
  // restore has run (and under Strict Mode double-effects).
  const persistReadyRef = useRef(false);

  // 3-Tier Playback Waterfall effect:
  //   Tier 1: YouTube IFrame Player API (keyless, client IP)
  //   Tier 2: Alternate embeddable YouTube upload retry (handled on error/timeout)
  //   Tier 3: Existing /api/stream -> HTML5 <audio> pipeline (yt-dlp / InnerTube / Saavn / iTunes)
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const unbindAudio = () => {
      playSessionIdRef.current += 1;
      activeBindTokenRef.current += 1;
      boundSrcAttrRef.current = null;
      if (audio.hasAttribute("src")) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
      boundTrackRef.current = null;
      boundAttemptRef.current = -1;
      streamLoadingRef.current = false;
    };

    const t = state.loadedTrack;
    if (!t) {
      resumePositionRef.current = null;
      htmlFallbackTrackIdRef.current = null;
      stopYouTubeEngine();
      unbindAudio();
      return;
    }

    if (resumePositionRef.current && resumePositionRef.current.trackId !== t.id) {
      resumePositionRef.current = null;
    }
    if (htmlFallbackTrackIdRef.current && htmlFallbackTrackIdRef.current !== t.id) {
      htmlFallbackTrackIdRef.current = null;
    }

    // Loaded without play intent (e.g. queue restore or paused remove): keep
    // BOTH engines stopped/unbound so reload makes zero requests until first play.
    if (!state.playing) {
      const hasBoundAudio = boundTrackRef.current === t && audio.hasAttribute("src");
      const hasBoundIframe =
        activeEngineRef.current === "youtube-iframe" && iframeTrackRef.current?.id === t.id;
      if (!hasBoundAudio && !hasBoundIframe) {
        stopYouTubeEngine();
        unbindAudio();
      }
      return;
    }

    // Decide whether Tier 1 (YouTube IFrame) owns this track.
    const ytVideoId = extractYouTubeVideoId(t);
    const shouldTryYouTubeIframe =
      Boolean(ytVideoId) && htmlFallbackTrackIdRef.current !== t.id;

    if (shouldTryYouTubeIframe && ytVideoId) {
      // Already active on YouTube IFrame for this exact track & attempt -> leave running.
      if (
        activeEngineRef.current === "youtube-iframe" &&
        iframeTrackRef.current?.id === t.id &&
        boundAttemptRef.current === state.streamAttempt
      ) {
        return;
      }

      // Strict mutual exclusion: pause & clear HTML5 <audio> immediately.
      const excl = planMutualExclusion("youtube-iframe");
      if (excl.pauseHtmlAudio) {
        unbindAudio();
      }

      const sessionId = ++playSessionIdRef.current;
      iframeActiveSessionRef.current = sessionId;
      iframeTrackRef.current = t;
      boundAttemptRef.current = state.streamAttempt;
      iframeAltRetryUsedRef.current = false;
      iframeTriedIdsRef.current = new Set([ytVideoId]);
      iframeLastDurationRef.current = 0;
      waterfallTierRef.current = "tier1_iframe";
      setActiveEngine("youtube-iframe");
      clearIframeTimers();
      dispatch({ type: "SET_PREVIEW", isPreview: false });

      let cancelled = false;
      void (async () => {
        const ready = await ensureYouTubePlayerReady();
        if (cancelled || playSessionIdRef.current !== sessionId || !stateRef.current.playing) {
          return;
        }
        if (!ready) {
          handleIframeFailureRef.current(t, sessionId, { kind: "iframe_api_unavailable" });
          return;
        }
        ytSetVolume(stateRef.current.volume);
        ytSetMuted(stateRef.current.muted);
        const pendingPos = pendingRestorePosRef.current;
        const startSec =
          pendingPos && pendingPos.trackId === t.id
            ? Math.floor(pendingPos.positionSec)
            : 0;
        const loaded = ytLoadVideo(ytVideoId, startSec);
        if (!loaded) {
          handleIframeFailureRef.current(t, sessionId, { kind: "iframe_error" });
          return;
        }
        startIframeWatchdog(t, sessionId);
      })();

      return () => {
        cancelled = true;
      };
    }

    // Tier 3 (or non-YouTube track): stop YouTube IFrame cleanly before HTML5 <audio>.
    const excl = planMutualExclusion("html-audio");
    if (excl.stopYouTubeIframe) {
      stopYouTubeEngine();
    }
    waterfallTierRef.current = "tier3_html_audio";
    if (activeEngineRef.current !== "html-audio") {
      setActiveEngine("html-audio");
    }

    const alreadyBound =
      boundTrackRef.current === t &&
      boundAttemptRef.current === state.streamAttempt &&
      audio.hasAttribute("src");

    // Never reassign audio.src when this exact track ID is already actively
    // playing — stops duplicate effects/object references from resetting audio
    // back to 0:00 ~2s into playback.
    const isSameTrackActivelyPlaying =
      boundTrackRef.current?.id === t.id &&
      !audio.paused &&
      !audio.error &&
      audio.currentTime > 0.5 &&
      audio.hasAttribute("src");

    if (alreadyBound || isSameTrackActivelyPlaying) {
      boundTrackRef.current = t;
      boundAttemptRef.current = state.streamAttempt;
      streamLoadingRef.current = false;
      return;
    }

    // Prefetched stream for this exact track (plan §5.2): verify freshness
    // (PREFETCH_TTL_MS) and matching quality tier; bypass during AUTO_RETRY.
    const bypassPrefetch = bypassPrefetchTrackIdRef.current === t.id;
    if (bypassPrefetch) bypassPrefetchTrackIdRef.current = null;
    const cached = !bypassPrefetch ? prefetchCacheRef.current.get(t.id) : undefined;
    if (cached) {
      prefetchCacheRef.current.delete(t.id);
      const isFresh =
        cached.quality === settingsRef.current.quality &&
        Date.now() - cached.cachedAt < PREFETCH_TTL_MS;
      if (!isFresh) {
        prefetchDoneRef.current.delete(t.id);
      } else {
        playSessionIdRef.current += 1;
        audio.src = cached.url;
        boundTrackRef.current = t;
        boundAttemptRef.current = state.streamAttempt;
        boundSrcAttrRef.current = cached.url;
        activeBindTokenRef.current += 1;
        // A cached entry is a bare URL string — we have no source metadata for it,
        // so we cannot know whether it is an iTunes preview. Reset to false (the
        // badge just won't show for a prefetched preview, which is honest).
        dispatch({ type: "SET_PREVIEW", isPreview: false });
        // This track loaded from cache, so there is no in-flight fetch owning the
        // "loading" window. Clear the flag so the play/pause effect can start
        // playback — otherwise a superseded slow fetch (which skipped clearing it
        // because `cancelled` was true) would leave streamLoadingRef stuck true
        // forever and audio.play() would never run (fix: prefetch deadlock).
        streamLoadingRef.current = false;
        if (stateRef.current.playing) void audio.play().catch(() => undefined);
        return;
      }
    }

    // Mark a stream resolution in-flight so the play/pause effect doesn't start
    // the STALE currently-bound src during the load gap (see streamLoadingRef).
    const sessionId = ++playSessionIdRef.current;
    streamLoadingRef.current = true;
    let cancelled = false;
    const abortController = new AbortController();
    (async () => {
      // The SAME quality the prefetch path uses (settingsRef, read at fetch
      // time) so a loaded track and its prefetched successor never diverge —
      // otherwise a 'low' setting would only ever apply to the NEXT track.
      const durParam =
        typeof t.duration === "number" && Number.isFinite(t.duration) && t.duration > 0
          ? `&duration=${Math.round(t.duration)}`
          : "";
      const url = getApiUrl(
        `/api/stream?videoId=${encodeURIComponent(t.videoId)}` +
        `&title=${encodeURIComponent(t.title)}` +
        `&artist=${encodeURIComponent(t.artist)}` +
        `&quality=${encodeURIComponent(settingsRef.current.quality)}` +
        durParam,
      );
      try {
        const res = await fetch(url, { signal: abortController.signal });
        const data: unknown = await res.json();
        if (cancelled || playSessionIdRef.current !== sessionId) return;
        if (!res.ok || (data as { ok?: boolean })?.ok !== true) {
          boundTrackRef.current = null;
          boundAttemptRef.current = -1;
          boundSrcAttrRef.current = null;
          activeBindTokenRef.current += 1;
          handlePlaybackFailure("resolve", t, res.status);
          return;
        }
        const rawStreamUrl = (data as { track: Track }).track.streamUrl;
        if (!rawStreamUrl) {
          boundTrackRef.current = null;
          boundAttemptRef.current = -1;
          boundSrcAttrRef.current = null;
          activeBindTokenRef.current += 1;
          handlePlaybackFailure("resolve", t);
          return;
        }
        // Final session & active-playback guard immediately before mutating audio.src.
        if (
          playSessionIdRef.current !== sessionId ||
          (boundTrackRef.current?.id === t.id &&
            !audio.paused &&
            !audio.error &&
            audio.currentTime > 0.5 &&
            audio.hasAttribute("src"))
        ) {
          return;
        }
        const streamUrl = getApiUrl(rawStreamUrl);
        audio.src = streamUrl;
        boundTrackRef.current = t;
        boundAttemptRef.current = state.streamAttempt;
        boundSrcAttrRef.current = streamUrl;
        activeBindTokenRef.current += 1;
        // Record whether this resolved stream is a ~30s preview (iTunes fallback)
        // so the UI can show an honest badge + dim out beyond-30s lyrics and the
        // seek bar matches the real (short) duration. Derived here — from the
        // response metadata — because the loadedTrack itself can't carry it.
        dispatch({
          type: "SET_PREVIEW",
          isPreview: (data as { track: Track }).track.isPreview ?? false,
        });
        // Play ONLY when the user is in a playing intent: an unconditional
        // play() here would override a pause issued while this stream was still
        // buffering and leave `playing:false` desynced from real audio (final
        // audit finding). Real load failures surface via the audio 'error'
        // event; an autoplay-block rejection on reload restore is expected.
        if (stateRef.current.playing) void audio.play().catch(() => undefined);
      } catch (err) {
        if (
          cancelled ||
          playSessionIdRef.current !== sessionId ||
          (err as { name?: string })?.name === "AbortError"
        ) {
          return;
        }
        boundTrackRef.current = null;
        boundAttemptRef.current = -1;
        boundSrcAttrRef.current = null;
        activeBindTokenRef.current += 1;
        handlePlaybackFailure("resolve", t);
      } finally {
        if (!cancelled && playSessionIdRef.current === sessionId) {
          streamLoadingRef.current = false;
        }
      }
    })();

    return () => {
      cancelled = true;
      abortController.abort();
      // Always release the loading flag. The old effect's cleanup runs BEFORE
      // the new effect body, which re-sets it to true if the new run starts a
      // non-cached fetch — so resetting unconditionally here is safe and cannot
      // deadlock playback (fix: a superseded fetch's finally skipped it because
      // `cancelled` was true, freezing the play/pause effect).
      streamLoadingRef.current = false;
    };
  }, [
    state.loadedTrack,
    state.streamAttempt,
    state.playing,
    handlePlaybackFailure,
    clearIframeTimers,
    setActiveEngine,
    startIframeWatchdog,
    stopYouTubeEngine,
  ]);

  // 70% stream PREFETCH (plan §5.2): only runs for Tier 3 html-audio so Tier 1
  // YouTube IFrame playback never wastes /api/stream calls.
  const maybePrefetchNext = useCallback((currentSec: number) => {
    if (activeEngineRef.current !== "html-audio") return;
    const s = stateRef.current;
    const { duration, currentIndex, queue, repeat, shuffle, shuffleOrder } = s;
    if (duration <= 0 || currentSec < 0.7 * duration) return;
    // Shuffle now uses a deterministic per-pass shuffleOrder, so nextIdx is known
    // and can be prefetched safely too.
    const nextIdx = computeForwardIndex(
      currentIndex,
      queue.length,
      repeat,
      shuffle,
      shuffleOrder
    );
    if (nextIdx === -1) return;
    const nextTrack = queue[nextIdx];
    if (!nextTrack) return;

    const fetchQuality = settingsRef.current.quality;
    const now = Date.now();
    const existing = prefetchCacheRef.current.get(nextTrack.id);
    if (existing) {
      if (now - existing.cachedAt < PREFETCH_TTL_MS && existing.quality === fetchQuality) {
        return;
      }
      prefetchCacheRef.current.delete(nextTrack.id);
      prefetchDoneRef.current.delete(nextTrack.id);
    }
    if (prefetchDoneRef.current.has(nextTrack.id)) return;
    if (inFlightPrefetchRef.current.has(nextTrack.id)) return;

    inFlightPrefetchRef.current.add(nextTrack.id);
    (async () => {
      const durParam =
        typeof nextTrack.duration === "number" &&
        Number.isFinite(nextTrack.duration) &&
        nextTrack.duration > 0
          ? `&duration=${Math.round(nextTrack.duration)}`
          : "";
      const url = getApiUrl(
        `/api/stream?videoId=${encodeURIComponent(nextTrack.videoId)}` +
        `&title=${encodeURIComponent(nextTrack.title)}` +
        `&artist=${encodeURIComponent(nextTrack.artist)}` +
        `&quality=${encodeURIComponent(fetchQuality)}` +
        durParam,
      );
      try {
        const res = await fetch(url);
        const data: unknown = await res.json();
        if (!res.ok || (data as { ok?: boolean })?.ok !== true) return;
        const rawStreamUrl = (data as { track: Track }).track.streamUrl;
        if (!rawStreamUrl) return;
        const streamUrl = getApiUrl(rawStreamUrl);
        if (settingsRef.current.quality !== fetchQuality) return;
        const writeNow = Date.now();
        for (const [id, entry] of prefetchCacheRef.current) {
          if (
            writeNow - entry.cachedAt >= PREFETCH_TTL_MS ||
            entry.quality !== fetchQuality
          ) {
            prefetchCacheRef.current.delete(id);
            prefetchDoneRef.current.delete(id);
          }
        }
        if (prefetchCacheRef.current.size >= PREFETCH_CACHE_MAX) {
          const oldest = prefetchCacheRef.current.keys().next().value;
          if (oldest !== undefined) prefetchCacheRef.current.delete(oldest);
        }
        prefetchCacheRef.current.set(nextTrack.id, {
          url: streamUrl,
          quality: fetchQuality,
          cachedAt: writeNow,
        });
      } catch {
        // Prefetch is optional; fall through to the normal fetch on playback.
      } finally {
        inFlightPrefetchRef.current.delete(nextTrack.id);
        prefetchDoneRef.current.add(nextTrack.id);
      }
    })();
  }, []);

  // Reset progress external store whenever the bound track changes — EXCEPT on
  // the initial reload-restore mount where `pendingRestorePosRef` holds the
  // saved `positionSec` to display without autoplaying (SON-01).
  const prevLoadedTrackIdRef = useRef<string | null>(null);
  useEffect(() => {
    const nextId = state.loadedTrack?.id ?? null;
    if (prevLoadedTrackIdRef.current === nextId) return;
    const isInitialRestore =
      prevLoadedTrackIdRef.current === null &&
      nextId !== null &&
      pendingRestorePosRef.current?.trackId === nextId;
    prevLoadedTrackIdRef.current = nextId;
    if (isInitialRestore) return;
    setProgress(0);
  }, [state.loadedTrack]);

  // Reset prefetch-attempt bookkeeping when the queue/track changes so stale
  // ids can't leak across sessions. WHY refs and not state: these must never
  // trigger a re-render themselves.
  // - prefetchDoneRef: cleared wholesale so returning to an OLD track can
  //   legitimately attempt its prefetch again (its entry was tied to the prior
  //   queue context). Additions are the fetch's own `finally`'s business.
  // - inFlightPrefetchRef: prune only ids that are no longer in the CURRENT
  //   queue (stale) — an id still in the queue and genuinely in flight stays so
  //   its own `finally` can delete it; pruning it early would re-enable the
  //   duplicate-request flood the field owner set is meant to stop.
  useEffect(() => {
    if (prefetchDoneRef.current.size > 0) prefetchDoneRef.current.clear();
    const ids = new Set(state.queue.map((t) => t.id));
    for (const id of inFlightPrefetchRef.current) {
      if (!ids.has(id)) inFlightPrefetchRef.current.delete(id);
    }
    // Deps: re-run when the queue identity or the newly-loaded track changes.
    // state.progress ticks (which drive the 70% prefetch effect) do NOT re-run
    // this — so pruning never races an in-flight fetch during heavy ticking.
  }, [state.queue, state.loadedTrack]);

  /* ------------------------- toast wiring (Phase 5 §5.2) ------------------------- */

  // Announce stream/playback failures the moment a NEW error appears. All
  // stream failures reuse one constant message, so dedupe by the message string
  // and only fire when it (re)appears after being cleared — never on re-render.
  useEffect(() => {
    if (!state.error) {
      lastErrorToastRef.current = null; // cleared → a future error is "new" again
      return;
    }
    if (lastErrorToastRef.current === state.error) return; // same error, already shown
    lastErrorToastRef.current = state.error;
    toast.error(state.error);
  }, [state.error]);

  // NOTE: "Now playing" toast is fired inside the <audio> `onPlaying` listener
  // below (not here) so a track that fails /api/stream and auto-skips never
  // flashes both "Now playing" and "Skipped" simultaneously.

  // Play/pause the active engine when `playing` flips, enforcing strict mutual
  // exclusion so <audio> and YT.Player never play simultaneously.
  useEffect(() => {
    const audio = audioRef.current;
    if (activeEngineRef.current === "youtube-iframe") {
      if (audio && !audio.paused) audio.pause();
      if (state.playing) {
        ytPlay();
      } else {
        cancelPendingRecovery();
        ytPause();
      }
      return;
    }

    if (!audio) return;
    if (state.playing) {
      if (!streamLoadingRef.current && audio.paused) {
        void audio.play().catch(() => undefined);
      }
    } else {
      cancelPendingRecovery();
      if (!audio.paused) audio.pause();
    }
  }, [state.playing, cancelPendingRecovery]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const onTimeUpdate = () => {
      const cur = audio.currentTime;
      setProgress(cur);
      maybePrefetchNext(cur);
      // Keep the OS lock-screen / hardware-control position in sync while playing.
      try {
        const s = stateRef.current;
        if (s.playing) {
          navigator.mediaSession.setPositionState?.({
            duration: s.duration || audio.duration || 0,
            playbackRate: audio.playbackRate || 1,
            position: cur,
          });
        }
      } catch {
        // setPositionState can throw on unsupported platforms; position sync is best-effort.
      }
    };
    const applyPendingSeek = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        dispatch({ type: "SET_DURATION", duration: audio.duration });
      }
      const curTrack = stateRef.current.loadedTrack;
      if (!curTrack) return;

      const resumePending = resumePositionRef.current;
      const restorePending = pendingRestorePosRef.current;
      const pendingSeconds =
        resumePending && resumePending.trackId === curTrack.id
          ? resumePending.seconds
          : restorePending && restorePending.trackId === curTrack.id
            ? restorePending.positionSec
            : 0;
      if (pendingSeconds <= 0) return;

      const dur =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : stateRef.current.duration;
      const target = clampRestorePosition(pendingSeconds, dur);
      if (resumePending && resumePending.trackId === curTrack.id) {
        resumePositionRef.current = null;
      }
      if (restorePending && restorePending.trackId === curTrack.id) {
        pendingRestorePosRef.current = null;
      }
      if (target > 0) {
        audio.currentTime = target;
        setProgress(target);
      }
      if (stateRef.current.playing && audio.paused) {
        void audio.play().catch(() => undefined);
      }
    };
    const onLoadedMetadata = applyPendingSeek;
    const onCanPlay = applyPendingSeek;
    const onDurationChange = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        dispatch({ type: "SET_DURATION", duration: audio.duration });
      }
    };
    const onPlaying = () => {
      trackAttemptRef.current = 0;
      consecutiveSkipsRef.current = 0;
      dispatch({ type: "SET_READY" });
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        dispatch({ type: "SET_DURATION", duration: audio.duration });
      }
      setProgress(Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
      const s = stateRef.current;
      if (
        s.loadedTrack &&
        initializedRef.current &&
        s.loadedTrack.id !== lastNowPlayingIdRef.current &&
        s.loadedTrack.id !== restoredPlayingIdRef.current
      ) {
        lastNowPlayingIdRef.current = s.loadedTrack.id;
        toast.info(`Now playing: ${s.loadedTrack.title}`);
      }
      const sessionId = playSessionIdRef.current;
      if (
        s.loadedTrack &&
        shouldRecordPlayEvent(historyRecordRef.current, s.loadedTrack.id, sessionId)
      ) {
        historyRecordRef.current = markPlayEventRecorded(
          historyRecordRef.current,
          s.loadedTrack.id,
          sessionId,
        );
        restoredPlayingIdRef.current = null;
        void recordPlay(s.loadedTrack).catch(() => undefined);
        try {
          window.dispatchEvent(new Event(LIBRARY_UPDATED_EVENT));
        } catch {
          // Custom events are universally supported; this is belt-and-braces.
        }
      }
    };
    const onPause = () => {
      if (activeEngineRef.current !== "html-audio") return;
      if (streamLoadingRef.current || audio.ended || !audio.hasAttribute("src")) return;
      if (stateRef.current.playing && audio.paused && audio.readyState >= 2) {
        dispatch({ type: "TOGGLE_PLAY" });
      }
    };
    const onError = () => {
      const mediaErr = audio.error;
      // Ignore aborted loads (MEDIA_ERR_ABORTED = 1) and unbound/superseded binds.
      if (!mediaErr || mediaErr.code === 1) return;
      const srcAttr = audio.getAttribute("src");
      const curTrack = stateRef.current.loadedTrack;
      if (
        !srcAttr ||
        !boundSrcAttrRef.current ||
        srcAttr !== boundSrcAttrRef.current ||
        !curTrack ||
        boundTrackRef.current !== curTrack
      ) {
        return;
      }
      // Disarm this bind so duplicate error events cannot double-trigger recovery.
      boundTrackRef.current = null;
      boundAttemptRef.current = -1;
      boundSrcAttrRef.current = null;
      activeBindTokenRef.current += 1;
      handlePlaybackFailure("audio", curTrack);
    };
    const onEnded = () => {
      // Delegate to the live forward/radio logic held in endedForwardRef: repeat
      // 'one' replays, advance normally, or radio/stop at queue end. The ref is
      // updated each render so this once-registered listener stays current.
      endedForwardRef.current();
    };

    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    audio.addEventListener("canplay", onCanPlay);
    audio.addEventListener("durationchange", onDurationChange);
    audio.addEventListener("playing", onPlaying);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("error", onError);
    audio.addEventListener("ended", onEnded);
    return () => {
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      audio.removeEventListener("canplay", onCanPlay);
      audio.removeEventListener("durationchange", onDurationChange);
      audio.removeEventListener("playing", onPlaying);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("error", onError);
      audio.removeEventListener("ended", onEnded);
    };
  }, [maybePrefetchNext, handlePlaybackFailure]);

  /* ----------------------- bridge + persistence ---------------------- */

  const playTrack = useCallback(
    (track: Track) => {
      cancelPendingRecovery();
      consecutiveSkipsRef.current = 0;
      resumePositionRef.current = null;
      pendingRestorePosRef.current = null;
      dispatch({ type: "PLAY_TRACK", track });
    },
    [cancelPendingRecovery]
  );

  const playQueue = useCallback(
    (tracks: Track[], index: number) => {
      cancelPendingRecovery();
      consecutiveSkipsRef.current = 0;
      resumePositionRef.current = null;
      pendingRestorePosRef.current = null;
      dispatch({ type: "PLAY_QUEUE", tracks, index, seed: makeSeed() });
    },
    [cancelPendingRecovery]
  );

  // Route both single-track and queue playback into this player via the bridge.
  useEffect(() => {
    bindPlayHandler(playTrack);
    bindQueueHandler(playQueue);
    return () => {
      unbindPlayHandler();
      unbindQueueHandler();
    };
  }, [playTrack, playQueue]);

  // Restore persisted snapshot once on mount, re-verifying the index is valid
  // (a stored index can become stale if the queue changed between sessions).
  // Runs BEFORE persist so mount never overwrites saved localStorage with [].
  useEffect(() => {
    const snap = loadPersistedSnapshot();
    if (snap && snap.currentIndex >= 0 && snap.currentIndex < snap.queue.length) {
      // Remember the restored track so the "now playing" toast skips announcing
      // it on its first resume (reload-restore is not a fresh play intent).
      const restored = snap.queue[snap.currentIndex];
      if (restored) {
        restoredPlayingIdRef.current = restored.id;
        if (
          typeof snap.positionSec === "number" &&
          Number.isFinite(snap.positionSec) &&
          snap.positionSec > 0
        ) {
          pendingRestorePosRef.current = {
            trackId: restored.id,
            positionSec: snap.positionSec,
          };
          setProgress(snap.positionSec);
        }
      }
      const repeat =
        snap.repeat === "off" || snap.repeat === "all" || snap.repeat === "one"
          ? snap.repeat
          : undefined;
      const shuffle = typeof snap.shuffle === "boolean" ? snap.shuffle : undefined;
      dispatch({
        type: "SET_QUEUE",
        queue: snap.queue,
        currentIndex: snap.currentIndex,
        repeat,
        shuffle,
        seed: makeSeed(),
      });
      return;
    }
    persistReadyRef.current = true;
  }, []);

  const persistSnapshotNow = useCallback((positionOverride?: number) => {
    const s = stateRef.current;
    if (!persistReadyRef.current) return;
    try {
      const livePos = positionOverride ?? getProgress();
      const pending = pendingRestorePosRef.current;
      const fallbackRestorePos =
        livePos <= 0 &&
        !s.playing &&
        pending &&
        s.loadedTrack &&
        pending.trackId === s.loadedTrack.id
          ? pending.positionSec
          : undefined;
      const snapshot = buildPlayerSnapshot({
        queue: s.queue,
        currentIndex: s.currentIndex,
        repeat: s.repeat,
        shuffle: s.shuffle,
        positionSec: livePos > 0 ? livePos : fallbackRestorePos,
      });
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Quota/private-mode failures are non-fatal.
    }
  }, []);

  // Persist queue/index/repeat/shuffle once initial restore has settled.
  useEffect(() => {
    if (!persistReadyRef.current) {
      if (state.queue.length === 0) return;
      persistReadyRef.current = true;
    }
    persistSnapshotNow();
  }, [state.queue, state.currentIndex, state.repeat, state.shuffle, persistSnapshotNow]);

  // Save playback position every 5s while playing, on pagehide, and on tab hide.
  useEffect(() => {
    const onPageHide = () => {
      persistSnapshotNow();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        persistSnapshotNow();
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (!state.playing) {
      return () => {
        window.removeEventListener("pagehide", onPageHide);
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    }
    const id = window.setInterval(() => {
      persistSnapshotNow();
    }, 5_000);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [state.playing, persistSnapshotNow]);

  /* ---------------------------- actions ------------------------------ */

  const togglePlay = useCallback(() => {
    cancelPendingRecovery();
    const s = stateRef.current;
    const audio = audioRef.current;
    if (
      activeEngineRef.current === "youtube-iframe" &&
      s.loadedTrack &&
      iframeTrackRef.current?.id === s.loadedTrack.id &&
      !s.error
    ) {
      dispatch({ type: "TOGGLE_PLAY" });
      return;
    }
    // If nothing is bound yet (e.g. deferred queue restore, or paused queue
    // removal), or the previous attempt errored, dispatch RETRY_STREAM to
    // preserve the queue, mark playing:true, and start Tier 1 (or Tier 3).
    if (
      s.loadedTrack &&
      (s.error || !audio || !audio.hasAttribute("src") || boundTrackRef.current !== s.loadedTrack)
    ) {
      consecutiveSkipsRef.current = 0;
      trackAttemptRef.current = 0;
      dispatch({ type: "RETRY_STREAM" });
      return;
    }
    dispatch({ type: "TOGGLE_PLAY" });
  }, [cancelPendingRecovery]);

  const seek = useCallback(
    (seconds: number) => {
      cancelPendingRecovery();
      resumePositionRef.current = null;
      const audio = audioRef.current;
      const dur =
        stateRef.current.duration ||
        (activeEngineRef.current === "youtube-iframe"
          ? ytGetDuration()
          : audio && Number.isFinite(audio.duration)
            ? audio.duration
            : 0);
      const clamped =
        dur > 0 ? Math.min(Math.max(seconds, 0), dur) : Math.max(0, seconds);
      if (activeEngineRef.current === "youtube-iframe") {
        ytSeek(clamped);
      } else if (audio) {
        audio.currentTime = clamped;
      }
      setProgress(clamped);
      maybePrefetchNext(clamped);
    },
    [cancelPendingRecovery, maybePrefetchNext],
  );

  const next = useCallback(() => {
    cancelPendingRecovery();
    consecutiveSkipsRef.current = 0;
    resumePositionRef.current = null;
    const s = stateRef.current;
    if (s.repeat === "one" && s.currentIndex >= 0) {
      if (activeEngineRef.current === "youtube-iframe") {
        ytSeek(0);
        if (s.playing) ytPlay();
      } else {
        const audio = audioRef.current;
        if (audio) {
          audio.currentTime = 0;
          if (s.playing && !audio.paused) void audio.play().catch(() => undefined);
        }
      }
      setProgress(0);
      return;
    }
    forwardOrRadio();
  }, [cancelPendingRecovery, forwardOrRadio]);

  const prev = useCallback(() => {
    cancelPendingRecovery();
    consecutiveSkipsRef.current = 0;
    resumePositionRef.current = null;
    const s = stateRef.current;
    if (s.currentIndex >= 0 && getProgress() > 3) {
      if (activeEngineRef.current === "youtube-iframe") {
        ytSeek(0);
        if (s.playing) ytPlay();
      } else {
        const audio = audioRef.current;
        if (audio) {
          audio.currentTime = 0;
          if (s.playing && !audio.paused) void audio.play().catch(() => undefined);
        }
      }
      setProgress(0);
      return;
    }
    dispatch({ type: "PREV" });
  }, [cancelPendingRecovery]);

  const openPlayer = useCallback(() => dispatch({ type: "OPEN_PLAYER" }), []);
  const closePlayer = useCallback(() => dispatch({ type: "CLOSE_PLAYER" }), []);

  const addToQueue = useCallback((track: Track) => {
    dispatch({ type: "ADD_TO_QUEUE", track, seed: makeSeed() });
  }, []);

  const playNext = useCallback((track: Track) => {
    dispatch({ type: "PLAY_NEXT", track });
  }, []);

  const removeFromQueue = useCallback(
    (index: number) => {
      if (index === stateRef.current.currentIndex) {
        cancelPendingRecovery();
        resumePositionRef.current = null;
      }
      dispatch({ type: "REMOVE_FROM_QUEUE", index });
    },
    [cancelPendingRecovery]
  );

  const moveInQueue = useCallback((from: number, to: number) => {
    dispatch({ type: "MOVE_IN_QUEUE", from, to });
  }, []);

  const toggleRepeat = useCallback(() => dispatch({ type: "CYCLE_REPEAT" }), []);
  const toggleShuffle = useCallback(
    () => dispatch({ type: "TOGGLE_SHUFFLE", seed: makeSeed() }),
    []
  );

  const setVolume = useCallback((volume: number) => {
    dispatch({ type: "SET_VOLUME", volume });
  }, []);

  const toggleMute = useCallback(() => dispatch({ type: "TOGGLE_MUTE" }), []);

  /**
   * Pure-ish helper returning the track that the NEXT control would land on,
   * honoring repeat + shuffle — used by the queue drawer to preview the next
   * track without actually advancing.
   */
  const nextTrack = useCallback((): Track | null => {
    const s = stateRef.current;
    const idx = computeForwardIndex(
      s.currentIndex,
      s.queue.length,
      s.repeat,
      s.shuffle,
      s.shuffleOrder
    );
    if (idx === -1) return null;
    return s.queue[idx];
  }, []);

  /* ------------------------- MediaSession ---------------------------- */

  // The currently-bound track, derived for the MiniPlayer + metadata effect.
  const currentTrack =
    state.currentIndex >= 0 && state.currentIndex < state.queue.length
      ? state.queue[state.currentIndex]
      : null;

  // Push Now-Playing metadata to the OS lock screen / hardware controls.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!currentTrack) return;
    try {
      if ("mediaSession" in navigator && "MediaMetadata" in window) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album || currentTrack.artist,
          artwork: currentTrack.artwork
            ? [{ src: currentTrack.artwork, sizes: "512x512", type: "image/jpeg" }]
            : [],
        });
      }
    } catch {
      // MediaMetadata can be missing on older/embedded browsers; ignore.
    }
  }, [currentTrack]);

  // Wire MediaSession transport-control handlers to the player actions.
  // WHY re-registered on each action identity change: the handlers must call
  // the CURRENT callbacks; MediaSession intentionally has no way to read ours.
  useEffect(() => {
    try {
      const ms = navigator.mediaSession;
      if (!ms) return;
      ms.setActionHandler("play", () => togglePlay());
      ms.setActionHandler("pause", () => togglePlay());
      ms.setActionHandler("previoustrack", () => prev());
      ms.setActionHandler("nexttrack", () => next());
      ms.setActionHandler("seekto", (details) => {
        if (details.seekTime != null) seek(details.seekTime);
      });
    } catch {
      // setActionHandler throws on unsupported platforms; skip quietly.
    }
  }, [togglePlay, prev, next, seek]);

  /* ------------------------- volume / mute ------------------------- */

  // Rehydrate the persisted volume/mute ONCE on mount (after first paint).
  // Guarded for SSR where window.localStorage does not exist — loadVolumePref
  // already returns defaults there, and this effect only runs client-side.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const pref = loadVolumePref();
    dispatch({ type: "RESTORE_VOLUME", volume: pref.volume, muted: pref.muted });
    // Intentionally run once on mount; re-running would clobber live slider
    // changes with the stored value on every future re-render.
  }, []);

  // Push loudness preference to BOTH engines so switching tiers keeps volume seamless.
  useEffect(() => {
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.volume = state.volume;
        audio.muted = state.muted;
      } catch {
        // Refused/unsupported assignment (odd embeds) should never crash the app.
      }
    }
    ytSetVolume(state.volume);
    ytSetMuted(state.muted);
  }, [state.volume, state.muted]);

  // Persist volume/muted to localStorage. Wrapped so a blocked-storage browser
  // never crashes the app over a non-essential preference.
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(
        VOLUME_STORAGE_KEY,
        JSON.stringify({ volume: state.volume, muted: state.muted })
      );
    } catch {
      // Non-persistent (private mode / quota): live value still applies in-memory.
    }
  }, [state.volume, state.muted]);

  const actions = useMemo<PlayerActions>(() => {
    return {
      playTrack,
      playQueue,
      addToQueue,
      playNext,
      removeFromQueue,
      moveInQueue,
      toggleRepeat,
      toggleShuffle,
      togglePlay,
      seek,
      next,
      prev,
      nextTrack,
      openPlayer,
      closePlayer,
      setVolume,
      toggleMute,
    };
  }, [
    playTrack,
    playQueue,
    addToQueue,
    playNext,
    removeFromQueue,
    moveInQueue,
    toggleRepeat,
    toggleShuffle,
    togglePlay,
    seek,
    next,
    prev,
    nextTrack,
    openPlayer,
    closePlayer,
    setVolume,
    toggleMute,
  ]);

  const api = useMemo<PlayerApi>(() => {
    return {
      queue: state.queue,
      currentTrack,
      currentIndex: state.currentIndex,
      repeat: state.repeat,
      shuffle: state.shuffle,
      ready: state.ready,
      playing: state.playing,
      duration: state.duration,
      error: state.error,
      nowPlayingOpen: state.nowPlayingOpen,
      isPreview: state.isPreview,
      volume: state.volume,
      muted: state.muted,
      activeEngine,
      ...actions,
    };
  }, [state, currentTrack, actions, activeEngine]);

  return (
    <PlayerActionsContext.Provider value={actions}>
      <PlayerContext.Provider value={api}>
        {children}
        {/* One shared element; all playback flows through it.
            `data-sonic-audio` is a READ-ONLY discovery hook for the visual
            exporters (lib/client/useTrackPosition.ts), which need the playhead
            clock to drive waveforms. Nothing in the playback pipeline reads it:
            the effects and reducers keep using audioRef, and no attribute on this
            element was changed. Additive-only per the freeze on this file. */}
        <audio ref={audioRef} data-sonic-audio="" preload="auto" className="hidden" />
      </PlayerContext.Provider>
    </PlayerActionsContext.Provider>
  );
}

/** Access stable player control callbacks without subscribing to state re-renders. */
export function usePlayerActions(): PlayerActions {
  const ctx = useContext(PlayerActionsContext);
  if (!ctx) {
    throw new Error("usePlayerActions must be used within a PlayerProvider");
  }
  return ctx;
}

/** Access the global player state + controls. Throws if used outside the provider. */
export function usePlayer(): PlayerApi {
  const ctx = useContext(PlayerContext);
  if (!ctx) {
    throw new Error("usePlayer must be used within a PlayerProvider");
  }
  return ctx;
}
