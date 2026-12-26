"use client";

/**
 * Client-side YouTube IFrame Player API controller.
 *
 * Key properties:
 *  - Dynamically injects `https://www.youtube.com/iframe_api` ONCE per page
 *    (safe under React Strict Mode and pre-existing `onYouTubeIframeAPIReady`).
 *  - Owns a single persistent `YT.Player` mounted inside a visible host node
 *    (minimum 200×200px, never `display: none` or `visibility: hidden`).
 *  - Strictly typed with zero `any`.
 *  - Gracefully resolves `false` if the API script is blocked or times out so
 *    PlayerContext can immediately fall through to Tier 3 (`/api/stream`).
 */

export const YOUTUBE_IFRAME_HOST_ID = "sonic-yt-iframe-host";
const YOUTUBE_API_SCRIPT_SRC = "https://www.youtube.com/iframe_api";
const API_LOAD_TIMEOUT_MS = 8_000;

export const YT_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

export type YtPlayerStateCode = (typeof YT_STATE)[keyof typeof YT_STATE];

interface YtStateChangeEvent {
  data: number;
}

interface YtErrorEvent {
  data: number;
}

interface YtPlayerInstance {
  loadVideoById: (videoId: string, startSeconds?: number) => void;
  cueVideoById: (videoId: string, startSeconds?: number) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  setVolume: (volume: number) => void;
  mute: () => void;
  unMute: () => void;
  isMuted: () => boolean;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  destroy: () => void;
}

interface YtPlayerOptions {
  height?: string | number;
  width?: string | number;
  playerVars?: {
    autoplay?: 0 | 1;
    controls?: 0 | 1;
    disablekb?: 0 | 1;
    fs?: 0 | 1;
    modestbranding?: 0 | 1;
    rel?: 0 | 1;
    playsinline?: 0 | 1;
    origin?: string;
    enablejsapi?: 0 | 1;
  };
  events?: {
    onReady?: () => void;
    onStateChange?: (event: YtStateChangeEvent) => void;
    onError?: (event: YtErrorEvent) => void;
  };
}

interface YtNamespace {
  Player: new (element: HTMLElement | string, options: YtPlayerOptions) => YtPlayerInstance;
}

type YtWindow = Window & {
  YT?: YtNamespace;
  onYouTubeIframeAPIReady?: () => void;
};

export interface YouTubeControllerCallbacks {
  onStateChange?: (state: number) => void;
  onError?: (code: number) => void;
  onReady?: () => void;
}

let apiLoadPromise: Promise<boolean> | null = null;
let playerInstance: YtPlayerInstance | null = null;
let playerReadyPromise: Promise<boolean> | null = null;
let playerReady = false;
let currentHost: HTMLElement | null = null;
let activeCallbacks: YouTubeControllerCallbacks = {};

/** External readiness status used by SourceStatusPanel and tests. */
export type YouTubeApiStatus = "idle" | "loading" | "ready" | "unavailable";
let apiStatus: YouTubeApiStatus = "idle";
const statusListeners = new Set<() => void>();

function setApiStatus(next: YouTubeApiStatus): void {
  if (apiStatus === next) return;
  apiStatus = next;
  for (const listener of statusListeners) listener();
}

export function getYouTubeApiStatus(): YouTubeApiStatus {
  return apiStatus;
}

export function subscribeYouTubeApiStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

/** Updates event callbacks without recreating the persistent YT.Player instance. */
export function setYouTubeCallbacks(callbacks: YouTubeControllerCallbacks): void {
  activeCallbacks = callbacks;
}

/** Dynamically loads `https://www.youtube.com/iframe_api` once on the client. */
export function loadYouTubeIframeApi(): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(false);
  }
  const win = window as YtWindow;
  if (win.YT && typeof win.YT.Player === "function") {
    setApiStatus("ready");
    return Promise.resolve(true);
  }
  if (apiLoadPromise) return apiLoadPromise;

  setApiStatus("loading");
  apiLoadPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      setApiStatus(ok ? "ready" : "unavailable");
      if (!ok) apiLoadPromise = null;
      resolve(ok);
    };

    const timer = window.setTimeout(() => finish(false), API_LOAD_TIMEOUT_MS);

    const prevReady = win.onYouTubeIframeAPIReady;
    win.onYouTubeIframeAPIReady = () => {
      try {
        prevReady?.();
      } catch {
        // Ignore unrelated third-party callbacks.
      }
      finish(Boolean(win.YT && typeof win.YT.Player === "function"));
    };

    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${YOUTUBE_API_SCRIPT_SRC}"]`,
    );
    if (existing) {
      existing.addEventListener("error", () => finish(false), { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = YOUTUBE_API_SCRIPT_SRC;
    script.async = true;
    script.onerror = () => finish(false);
    document.head.appendChild(script);
  });

  return apiLoadPromise;
}

/**
 * Ensures the single persistent `YT.Player` is initialized inside the visible
 * `#sonic-yt-iframe-host` mount container and ready to accept commands.
 */
export function ensureYouTubePlayerReady(hostEl?: HTMLElement | null): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(false);
  }
  const targetHost = hostEl ?? document.getElementById(YOUTUBE_IFRAME_HOST_ID);
  if (!targetHost) return Promise.resolve(false);

  if (playerInstance && playerReady && currentHost === targetHost) {
    return Promise.resolve(true);
  }
  if (playerReadyPromise && currentHost === targetHost) {
    return playerReadyPromise;
  }

  currentHost = targetHost;
  playerReadyPromise = (async () => {
    const apiOk = await loadYouTubeIframeApi();
    if (!apiOk) {
      playerReadyPromise = null;
      return false;
    }
    const win = window as YtWindow;
    const YtPlayerCtor = win.YT?.Player;
    if (!YtPlayerCtor) {
      playerReadyPromise = null;
      return false;
    }

    // Create a fresh inner mount div so YT.Player replacing the element never
    // removes our React-owned outer container node.
    targetHost.innerHTML = "";
    const inner = document.createElement("div");
    inner.style.width = "100%";
    inner.style.height = "100%";
    targetHost.appendChild(inner);

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (!ok) {
          playerReady = false;
          playerReadyPromise = null;
        }
        resolve(ok);
      };
      const timer = window.setTimeout(() => done(false), API_LOAD_TIMEOUT_MS);

      try {
        playerInstance = new YtPlayerCtor(inner, {
          width: "100%",
          height: "100%",
          playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            fs: 0,
            modestbranding: 1,
            rel: 0,
            playsinline: 1,
            enablejsapi: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: () => {
              playerReady = true;
              activeCallbacks.onReady?.();
              done(true);
            },
            onStateChange: (event) => {
              activeCallbacks.onStateChange?.(event.data);
            },
            onError: (event) => {
              activeCallbacks.onError?.(event.data);
            },
          },
        });
      } catch {
        playerInstance = null;
        done(false);
      }
    });
  })();

  return playerReadyPromise;
}

export function isYouTubePlayerReady(): boolean {
  return Boolean(playerInstance && playerReady);
}

export function ytLoadVideo(videoId: string, startSeconds = 0): boolean {
  if (!playerInstance || !playerReady) return false;
  try {
    const start = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
    playerInstance.loadVideoById(videoId, start);
    return true;
  } catch {
    return false;
  }
}

export function ytPlay(): void {
  if (!playerInstance || !playerReady) return;
  try {
    playerInstance.playVideo();
  } catch {
    // Ignore transient iframe errors.
  }
}

export function ytPause(): void {
  if (!playerInstance || !playerReady) return;
  try {
    playerInstance.pauseVideo();
  } catch {
    // Ignore transient iframe errors.
  }
}

export function ytStop(): void {
  if (!playerInstance || !playerReady) return;
  try {
    playerInstance.stopVideo();
  } catch {
    // Ignore transient iframe errors.
  }
}

export function ytSeek(seconds: number): void {
  if (!playerInstance || !playerReady) return;
  try {
    playerInstance.seekTo(Math.max(0, seconds), true);
  } catch {
    // Ignore transient iframe errors.
  }
}

export function ytSetVolume(volumeZeroToOne: number): void {
  if (!playerInstance || !playerReady) return;
  try {
    const pct = Math.round(Math.min(1, Math.max(0, volumeZeroToOne)) * 100);
    playerInstance.setVolume(pct);
  } catch {
    // Ignore transient iframe errors.
  }
}

export function ytSetMuted(muted: boolean): void {
  if (!playerInstance || !playerReady) return;
  try {
    if (muted) playerInstance.mute();
    else playerInstance.unMute();
  } catch {
    // Ignore transient iframe errors.
  }
}

export function ytGetCurrentTime(): number {
  if (!playerInstance || !playerReady) return 0;
  try {
    const t = playerInstance.getCurrentTime();
    return Number.isFinite(t) && t > 0 ? t : 0;
  } catch {
    return 0;
  }
}

export function ytGetDuration(): number {
  if (!playerInstance || !playerReady) return 0;
  try {
    const d = playerInstance.getDuration();
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch {
    return 0;
  }
}

export function ytGetPlayerState(): number {
  if (!playerInstance || !playerReady) return YT_STATE.UNSTARTED;
  try {
    return playerInstance.getPlayerState();
  } catch {
    return YT_STATE.UNSTARTED;
  }
}
