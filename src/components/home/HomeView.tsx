"use client";

/**
 * Home page view — composes the trending shelf, recently-played shelf, and the
 * "jump back in" hero, all server-safe but hydrating client hooks.
 *
 * WHY a client view: it reads play history via IndexedDB (getHistoryWithTimestamps)
 * and fires client playback through playerBridge, both of which require the
 * browser. The page itself stays a "use client" boundary; SSR never touches
 * IndexedDB because db.ts only opens it inside a guarded call (see
 * src/lib/client/db.ts).
 *
 * Playback wiring (per plan task 5): tapping a TRENDING card seeds the whole
 * trending list as a queue via requestPlayQueue so NEXT flows through the shelf.
 * History rows and the Jump-back-in card play a single track via requestPlay —
 * the player resolves the ephemeral stream server-side from the track's videoId.
 */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { Track } from "@/lib/types";
import { getHistoryWithTimestamps } from "@/lib/client/db";
import { requestPlay, requestPlayQueue } from "@/lib/client/playerBridge";
import {
  usePlayer,
  usePlayerActions,
  LIBRARY_UPDATED_EVENT,
} from "@/lib/client/PlayerContext";
import { usePlayerProgress } from "@/lib/client/progressStore";
import { useIsCurrentTrack, useIsTrackPlaying } from "@/lib/client/playState";
import { fetchTrendingShared, getCachedTrending, isTrendingCacheStale } from "@/hooks/useTrending";
import { usePageVisible } from "@/hooks/usePageVisible";
import Artwork from "@/components/track/Artwork";
import TrackContextMenu from "@/components/track/TrackContextMenu";
import ProgressBar from "@/components/player/ProgressBar";
import { ArrowRight, Clock, Pause, Play, Search, Sparkle, Waveform } from "@/components/ui/icons";

/** Lifecycle of the /api/trending fetch; mirrors the search page's Status union. */
type TrendingState =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "ready" };

/**
 * Collapse duplicate track ids in a history list, keeping the MOST RECENT
 * occurrence (F9), and preserving each kept row's play time so cards can show a
 * relative age.
 *
 * WHY at the consumer: recordPlay only skips a write when the LAST history row
 * matches, so A → B → A leaves two rows for A. getHistory returns newest-first,
 * so the first occurrence of each id is the freshest — first pass wins. db.ts is
 * frozen to this workstream (§5), so the dedupe happens where the shelf renders.
 */
interface HistoryEntry {
  track: Track;
  /** Epoch ms of the play, or null when the row carried no usable timestamp. */
  at: number | null;
}

/**
 * Same dedupe, but preserving each kept row's timestamp so the shelf can label
 * how long ago it was played (F9 residual). Newest-first input, so the first
 * occurrence of an id wins — one pass, kept rows and their times never drift.
 */
function dedupeHistoryWithTimestamps(rows: Array<{ track: Track; at: number }>): HistoryEntry[] {
  const seen = new Set<string>();
  const out: HistoryEntry[] = [];
  for (const row of rows) {
    if (seen.has(row.track.id)) continue;
    seen.add(row.track.id);
    // A malformed/absent tick degrades to null, which suppresses the label.
    const at = typeof row.at === "number" && Number.isFinite(row.at) ? row.at : null;
    out.push({ track: row.track, at });
  }
  return out;
}

/**
 * Short relative label for a play timestamp ("just now", "2 h ago", "3 d ago").
 *
 * WHY Intl.RelativeTimeFormat: it produces correctly localized, compact strings
 * ("2 hr. ago" in en-US numeric:"auto" style) instead of hand-rolled pluralising.
 * Returns null when the timestamp is missing/invalid or in the future beyond a
 * small clock-skew allowance — callers then render the row exactly as before, so
 * a bad tick can only ever cost the label, never the row.
 */
function formatRelativeTime(at: number | null): string | null {
  if (at === null || !Number.isFinite(at)) return null;
  const diffMs = Date.now() - at;
  if (!Number.isFinite(diffMs)) return null;
  const seconds = Math.round(diffMs / 1000);
  // Anything under a minute (including small negative skew) reads as "now".
  if (seconds < 60) return "just now";
  try {
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return rtf.format(-minutes, "minute");
    const hours = Math.round(minutes / 60);
    if (hours < 24) return rtf.format(-hours, "hour");
    const days = Math.round(hours / 24);
    if (days < 7) return rtf.format(-days, "day");
    const weeks = Math.round(days / 7);
    if (days < 30) return rtf.format(-weeks, "week");
    const months = Math.round(days / 30);
    if (days < 365) return rtf.format(-months, "month");
    return rtf.format(-Math.round(days / 365), "year");
  } catch {
    // A runtime without RelativeTimeFormat degrades to no label.
    return null;
  }
}

function HomeTrackTile({
  track,
  index,
  onPlay,
}: {
  track: Track;
  index: number;
  onPlay: (track: Track, index: number) => void;
}) {
  const { togglePlay } = usePlayerActions();
  const isCurrent = useIsCurrentTrack(track.id);
  const isPlayingCurrent = useIsTrackPlaying(track.id);
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  const play = () => {
    if (isCurrent) togglePlay();
    else onPlay(track, index);
  };

  return (
    <article
      ref={surfaceRef}
      aria-current={isCurrent ? "true" : undefined}
      className="group relative min-w-0 overflow-hidden rounded-2xl border border-border bg-surface transition-transform duration-200 hover:-translate-y-1 active:scale-[0.98]"
    >
      <TrackContextMenu
        track={track}
        label={`More options for ${track.title}`}
        pressSurfaceRef={surfaceRef}
        triggerClassName="absolute right-2 top-2 z-10 bg-black/50 text-white opacity-0 backdrop-blur group-hover:opacity-100 group-focus-within:opacity-100"
      />
      <button
        type="button"
        onClick={play}
        aria-label={isPlayingCurrent ? `Pause ${track.title}` : `Play ${track.title} by ${track.artist}`}
        className="relative block aspect-[1.12/1] w-full overflow-hidden text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <Artwork track={track} size="h-full w-full rounded-none" />
        <span className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/10 to-transparent" />
        <span className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 p-2.5 text-white sm:p-3">
          <span className="min-w-0">
            <span className="block truncate text-xs font-semibold sm:text-sm">{track.title}</span>
            <span className="mt-0.5 block truncate text-[10px] text-white/75 sm:text-[11px]">{track.artist}</span>
          </span>
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/80 text-slate-950 shadow-lg transition-transform group-hover:scale-105">
            {isPlayingCurrent ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </span>
        </span>
      </button>
    </article>
  );
}

function RecentTrack({
  track,
  meta,
  onPlay,
}: {
  track: Track;
  meta?: string | null;
  onPlay: (track: Track) => void;
}) {
  const { togglePlay } = usePlayerActions();
  const isCurrent = useIsCurrentTrack(track.id);
  const isPlayingCurrent = useIsTrackPlaying(track.id);
  return (
    <button
      type="button"
      onClick={() => (isCurrent ? togglePlay() : onPlay(track))}
      aria-label={isPlayingCurrent ? `Pause ${track.title}` : `Play ${track.title} by ${track.artist}`}
      className="group flex min-w-0 flex-col items-start gap-2 rounded-xl p-1 text-left transition-colors hover:bg-surface/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span className="relative aspect-square w-full overflow-hidden rounded-full bg-surface-2 ring-1 ring-border transition-transform group-hover:scale-[1.04]">
        <Artwork track={track} size="h-full w-full rounded-full" />
        {isCurrent && <span className="absolute inset-0 rounded-full ring-2 ring-inset ring-accent" />}
      </span>
      <span className="w-full truncate text-xs font-semibold text-text">{track.title}</span>
      <span className="-mt-2 w-full truncate text-[11px] text-muted">{track.artist}</span>
      {meta && <span className="-mt-2 w-full truncate text-[10px] text-muted/75">{meta}</span>}
    </button>
  );
}

function ContinuePlaybackBar({
  duration,
  onSeek,
}: {
  duration: number;
  onSeek: (seconds: number) => void;
}) {
  const progress = usePlayerProgress();
  const progressPercent = duration > 0 ? Math.min(100, (progress / duration) * 100) : 0;
  return (
    <>
      <p className="mt-3 text-[11px] text-muted">{Math.round(progressPercent)}% played</p>
      <ProgressBar progress={progress} duration={duration} onSeek={onSeek} variant="compact" />
    </>
  );
}

const HOME_MOODS = [
  { title: "Focus", subtitle: "Deep work mode", query: "focus instrumental study music", emoji: "⌖", wash: "from-sky-500/40 to-blue-950/80" },
  { title: "Chill", subtitle: "Relax & unwind", query: "chill acoustic songs", emoji: "✿", wash: "from-violet-500/40 to-indigo-950/80" },
  { title: "Energy", subtitle: "Get moving", query: "upbeat workout hits", emoji: "⚡", wash: "from-orange-500/50 to-rose-950/80" },
  { title: "Late night", subtitle: "Dream bigger", query: "late night r&b vibes", emoji: "☾", wash: "from-blue-500/40 to-slate-950/80" },
];

export default function HomeView() {
  const [trendingState, setTrendingState] = useState<TrendingState>(() =>
    getCachedTrending() ? { phase: "ready" } : { phase: "loading" },
  );
  const [trending, setTrending] = useState<Track[]>(() => getCachedTrending() ?? []);
  // Recently played, most-recent-first (top item is the "jump back in" target),
  // each row paired with its recorded play time so it can be labeled with a
  // relative age (F9 residual). `at` is null whenever the stored tick is absent
  // or unusable, and that row simply renders without a label.
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  // Bumping this re-fetches trending (retry path for a failed row).
  const [retryKey, setRetryKey] = useState(0);

  // The currently-playing track drives a "recently played" refresh (defect 9).
  const { currentTrack, playing, duration, togglePlay, seek } = usePlayer();

  /* Fetch the trending shelf via shared client cache (and again on retry). */
  useEffect(() => {
    const cached = getCachedTrending();
    const force = retryKey > 0 || isTrendingCacheStale();
    if (cached && !force) {
      return;
    }

    let cancelled = false;
    if (!cached) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTrendingState({ phase: "loading" });
    }

    void fetchTrendingShared(retryKey > 0).then((res) => {
      if (cancelled) return;
      if (res.results.length > 0) {
        setTrending(res.results);
        setTrendingState({ phase: "ready" });
      } else {
        setTrending([]);
        setTrendingState(res.ok ? { phase: "ready" } : { phase: "error" });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [retryKey]);

  /* Read play history to populate "recently played" + "jump back in".
     Re-fetches when the current track changes (a fresh play has bumped the
     history) AND on a library-updated event broadcast after a recordPlay
     (defect 9). Also still runs on mount (currentTrack is null then). */
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const rows = await getHistoryWithTimestamps();
        // Dedupe by id, newest first (F9), keeping each row's timestamp so the
        // card can show a relative age — see dedupeHistoryWithTimestamps above.
        if (!cancelled) setHistory(dedupeHistoryWithTimestamps(rows));
      } catch {
        // Both history reads are non-throwing by contract; keep the UI safe anyway.
        if (!cancelled) setHistory([]);
      }
    };
    void load();
    // The player broadcasts this after a play is written to history; refresh
    // even if `currentTrack` didn't change identity (e.g. a replay of the same
    // track, which recordPlay still timestamps).
    window.addEventListener(LIBRARY_UPDATED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(LIBRARY_UPDATED_EVENT, load);
    };
  }, [currentTrack]);

  /* Revalidate the shelf when the user comes BACK to the page (F9): a play made
     in another tab, or while this tab was backgrounded, must not leave a stale
     shelf. Two triggers per the spec — the document becoming visible again, and
     the window regaining focus — plus the existing library-updated event. */
  const pageVisible = usePageVisible();
  const lastVisibleRef = useRef(pageVisible);
  useEffect(() => {
    const wasVisible = lastVisibleRef.current;
    lastVisibleRef.current = pageVisible;
    // Only on the hidden → visible transition (not on every render).
    if (!pageVisible || wasVisible) return;
    let cancelled = false;
    getHistoryWithTimestamps()
      .then((rows) => {
        if (!cancelled) setHistory(dedupeHistoryWithTimestamps(rows));
      })
      .catch(() => {
        if (!cancelled) setHistory([]);
      });
    return () => {
      cancelled = true;
    };
  }, [pageVisible]);

  useEffect(() => {
    let cancelled = false;
    const revalidate = async () => {
      try {
        const rows = await getHistoryWithTimestamps();
        if (!cancelled) setHistory(dedupeHistoryWithTimestamps(rows));
      } catch {
        if (!cancelled) setHistory([]);
      }
    };
    const onFocus = () => void revalidate();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Trending taps seed the whole shelf as a queue starting at the clicked card,
  // so NEXT walks the rest of the row (matches the search page's queue seeding).
  const handleTrendingPlay = (track: Track, index: number) => {
    requestPlayQueue(trending, index);
    void track; // index is the queue pointer; track is implied by it
  };

  // History / jump-back-in play a single track via the plain bridge path.
  const handleSinglePlay = (track: Track) => requestPlay(track);

  const recentTracks = history.slice(0, 5);
  const featuredTrack = history[0]?.track ?? trending[0] ?? null;
  const continueTrack = currentTrack ?? history[0]?.track ?? trending[0] ?? null;
  const continueIsCurrent = !!continueTrack && currentTrack?.id === continueTrack.id;
  const continueDuration = continueIsCurrent ? duration || continueTrack?.duration || 0 : continueTrack?.duration ?? 0;
  const mainPlay = () => {
    if (!featuredTrack) return;
    if (currentTrack?.id === featuredTrack.id) togglePlay();
    else if (trending.some((track) => track.id === featuredTrack.id)) {
      requestPlayQueue(trending, trending.findIndex((track) => track.id === featuredTrack.id));
    } else handleSinglePlay(featuredTrack);
  };
  const surprise = () => {
    if (!trending.length) return;
    const index = Math.floor(Math.random() * trending.length);
    requestPlayQueue(trending, index);
  };

  return (
    <div className="mx-auto w-full max-w-[1680px] pb-4">
      <div className="grid min-w-0 grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(250px,300px)]">
        <div className="min-w-0 space-y-6">
          <section className="sonic-home-feature relative isolate grid min-h-[300px] overflow-hidden rounded-[26px] border border-border sm:min-h-[330px] lg:grid-cols-[minmax(0,1fr)_minmax(220px,0.8fr)]">
            {featuredTrack?.artwork && (
              // eslint-disable-next-line @next/next/no-img-element -- existing track artwork is used as a decorative home backdrop
              <img src={featuredTrack.artwork} alt="" aria-hidden className="absolute inset-0 -z-20 h-full w-full object-cover opacity-45" />
            )}
            <div aria-hidden className="absolute inset-0 -z-10 bg-[linear-gradient(100deg,rgba(3,12,18,.96)_0%,rgba(3,18,25,.78)_48%,rgba(3,12,18,.28)_100%)]" />
            <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(80%_100%_at_0%_0%,rgba(13,214,206,.27),transparent_72%)]" />
            <div className="relative z-10 flex min-w-0 flex-col items-start justify-center p-6 sm:p-8 lg:p-10">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-accent-2">Sonic · your soundtrack</p>
              <h1 className="sonic-type-display mt-3 max-w-3xl font-bold leading-[1.04] tracking-tight text-white">
                Welcome back<span className="text-accent-2">.</span>
              </h1>
              <p className="mt-3 max-w-lg text-base text-white/75 sm:text-lg">Let the music take you higher <span aria-hidden>♫</span></p>
              {featuredTrack && <p className="mt-4 max-w-lg truncate text-sm font-medium text-white/80">{featuredTrack.title} <span className="text-white/60">· {featuredTrack.artist}</span></p>}
              <div className="mt-6 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={mainPlay}
                  disabled={!featuredTrack}
                  className="inline-flex h-12 items-center gap-2 rounded-full bg-accent px-6 text-sm font-bold text-on-accent shadow-lg shadow-accent/25 transition-transform hover:-translate-y-0.5 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {currentTrack?.id === featuredTrack?.id && playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
                  {currentTrack?.id === featuredTrack?.id && playing ? "Pause" : "Play now"}
                </button>
                <Link href="/search" className="inline-flex h-12 items-center gap-2 rounded-full border border-white/20 bg-black/20 px-5 text-sm font-semibold text-white transition-colors hover:bg-white/10">
                  <Search className="h-4 w-4" /> Explore music <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
              <div className="mt-6 flex items-center gap-2" aria-label={`${trending.length} trending tracks`}>
                {[0, 1, 2].map((dot) => <span key={dot} className={`h-2 rounded-full transition-all ${dot === 0 ? "w-7 bg-accent-2" : "w-2 bg-white/45"}`} />)}
                <span className="ml-2 text-xs text-white/60">{trendingState.phase === "loading" ? "Finding your next favorite…" : `${trending.length} tracks ready to discover`}</span>
              </div>
            </div>
            <div className="relative hidden min-h-[280px] items-center justify-center p-7 lg:flex">
              {featuredTrack ? (
                <div className="relative aspect-square w-full max-w-[270px] overflow-hidden rounded-[26px] border border-white/20 shadow-2xl shadow-black/40">
                  <Artwork track={featuredTrack} size="h-full w-full rounded-none" eager />
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-4 pt-14 text-white">
                    <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-accent-2">On repeat</p>
                    <p className="mt-1 truncate font-semibold">{featuredTrack.title}</p>
                    <p className="truncate text-xs text-white/65">{featuredTrack.artist}</p>
                  </div>
                </div>
              ) : (
                <div aria-hidden className="grid aspect-square w-full max-w-[250px] place-items-center rounded-full border border-accent/25 bg-accent/5 text-accent/80"><Waveform className="h-20 w-20" /></div>
              )}
            </div>
          </section>

          <section aria-labelledby="home-trending-heading">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 id="home-trending-heading" className="sonic-type-title flex items-center gap-2 font-bold text-text"><span className="text-accent-2" aria-hidden>↗</span> Trending right now</h2>
              <Link href="/search" className="inline-flex h-11 shrink-0 items-center gap-1 text-xs font-bold uppercase tracking-wide text-accent-2 hover:text-accent">See all <ArrowRight className="h-4 w-4" /></Link>
            </div>
            {trendingState.phase === "loading" ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 2xl:grid-cols-5" aria-label="Loading trending tracks" aria-busy="true">
                {Array.from({ length: 5 }, (_, index) => <div key={index} className="aspect-[1.12/1] animate-pulse rounded-2xl border border-border bg-surface" />)}
              </div>
            ) : trending.length ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 2xl:grid-cols-5">
                {trending.slice(0, 5).map((track, index) => <HomeTrackTile key={track.id} track={track} index={index} onPlay={handleTrendingPlay} />)}
              </div>
            ) : (
              <div className="rounded-2xl border border-border bg-surface p-5 text-sm text-muted">
                {trendingState.phase === "error" ? (
                  <>
                    Trending is unavailable right now. <button type="button" onClick={() => setRetryKey((key) => key + 1)} className="font-semibold text-accent-2 underline">Try again</button> or <Link href="/search" className="font-semibold text-accent-2 underline">search for music</Link>.
                  </>
                ) : (
                  <>No trending tracks are available yet. <Link href="/search" className="font-semibold text-accent-2 underline">Search for music</Link>.</>
                )}
              </div>
            )}
          </section>

          <div className="grid min-w-0 gap-6 2xl:grid-cols-[minmax(0,1fr)_minmax(300px,0.9fr)]">
            <section aria-labelledby="home-recent-heading" className="min-w-0">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 id="home-recent-heading" className="sonic-type-title flex items-center gap-2 font-bold text-text"><Clock className="h-5 w-5 text-accent-2" /> Recently played</h2>
                <Link href="/library" className="inline-flex h-11 items-center gap-1 text-xs font-bold uppercase tracking-wide text-accent-2 hover:text-accent">See all <ArrowRight className="h-4 w-4" /></Link>
              </div>
              {recentTracks.length ? (
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                  {recentTracks.map(({ track, at }) => <RecentTrack key={track.id} track={track} meta={formatRelativeTime(at)} onPlay={handleSinglePlay} />)}
                </div>
              ) : (
                <div className="rounded-2xl border border-dashed border-border bg-surface/50 p-5 text-sm text-muted">Your listening history will appear here after you play a track.</div>
              )}
            </section>

            <section aria-labelledby="home-continue-heading" className="min-w-0">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 id="home-continue-heading" className="sonic-type-title flex items-center gap-2 font-bold text-text"><span className="grid h-6 w-6 place-items-center rounded-full bg-accent text-on-accent"><Play className="h-3.5 w-3.5" /></span> Continue listening</h2>
                <Link href="/library" className="inline-flex h-11 items-center text-xs font-bold uppercase tracking-wide text-accent-2 hover:text-accent">See all <ArrowRight className="h-4 w-4" /></Link>
              </div>
              {continueTrack ? (
                <div className="flex min-w-0 items-center gap-3 rounded-2xl border border-border bg-surface/80 p-3 sm:gap-4 sm:p-4">
                  <div className="h-20 w-20 shrink-0 overflow-hidden rounded-xl ring-1 ring-border"><Artwork track={continueTrack} size="h-full w-full rounded-xl" eager /></div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-semibold text-text">{continueTrack.title}</p>
                    <p className="truncate text-xs text-muted">{continueTrack.artist}</p>
                    {continueIsCurrent ? (
                      <ContinuePlaybackBar duration={continueDuration} onSeek={seek} />
                    ) : (
                      <p className="mt-3 text-[11px] text-muted">Ready when you are</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => (continueIsCurrent ? togglePlay() : handleSinglePlay(continueTrack))}
                    aria-label={continueIsCurrent && playing ? `Pause ${continueTrack.title}` : `Play ${continueTrack.title}`}
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-accent text-on-accent shadow-lg shadow-accent/25 transition-transform hover:scale-105 active:scale-95"
                  >
                    {continueIsCurrent && playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
                  </button>
                </div>
              ) : (
                <div className="rounded-2xl border border-dashed border-border bg-surface/50 p-5 text-sm text-muted">Play a song to pick up where you left off.</div>
              )}
            </section>
          </div>
        </div>

        <aside className="space-y-5">
          <section aria-labelledby="home-surprise-heading" className="relative isolate min-h-[240px] overflow-hidden rounded-[24px] border border-border bg-surface p-5">
            {trending[1]?.artwork && (
              // eslint-disable-next-line @next/next/no-img-element -- decorative image uses the already-fetched track artwork
              <img src={trending[1].artwork} alt="" aria-hidden className="absolute inset-0 -z-20 h-full w-full object-cover opacity-40" />
            )}
            <div aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-br from-slate-950/85 via-slate-950/55 to-cyan-950/70" />
            <div aria-hidden className="absolute -right-8 -top-7 -z-10 h-44 w-44 rounded-full bg-accent/20 blur-3xl" />
            <h2 id="home-surprise-heading" className="flex items-center gap-2 text-lg font-bold text-white"><Sparkle className="h-5 w-5 text-accent-2" /> Surprise me</h2>
            <p className="mt-1 max-w-[190px] text-sm text-white/70">Discover something new, picked from today&apos;s music.</p>
            <div className="my-4 flex justify-end">
              {trending[1] && <div className="h-28 w-28 rotate-3 overflow-hidden rounded-2xl border border-white/20 shadow-xl"><Artwork track={trending[1]} size="h-full w-full rounded-2xl" /></div>}
            </div>
            <button type="button" onClick={surprise} disabled={!trending.length} className="inline-flex h-11 items-center gap-2 rounded-full border border-accent/70 bg-black/25 px-4 text-sm font-semibold text-white transition-colors hover:bg-accent hover:text-on-accent disabled:opacity-50"><Sparkle className="h-4 w-4 text-accent-2" /> Play surprise mix</button>
          </section>

          <section aria-labelledby="home-moods-heading">
            <h2 id="home-moods-heading" className="mb-3 flex items-center gap-2 text-lg font-bold text-text"><Waveform className="h-5 w-5 text-accent-2" /> Mood vibes</h2>
            <div className="grid grid-cols-2 gap-2.5">
              {HOME_MOODS.map((mood) => (
                <Link key={mood.title} href={`/search?q=${encodeURIComponent(mood.query)}`} className={`group relative flex h-full min-h-[92px] w-full flex-col justify-end overflow-hidden rounded-2xl border border-white/10 bg-gradient-to-br ${mood.wash} p-3 transition-transform hover:-translate-y-0.5 active:scale-[0.98]`}>
                  <span aria-hidden className="absolute right-2 top-1 text-3xl opacity-80 transition-transform group-hover:scale-110">{mood.emoji}</span>
                  <span className="font-bold text-white">{mood.title}</span>
                  <span className="text-[11px] text-white/75">{mood.subtitle}</span>
                </Link>
              ))}
            </div>
          </section>

          <section className="relative isolate min-h-[190px] overflow-hidden rounded-[24px] border border-border bg-gradient-to-br from-indigo-950 via-slate-900 to-cyan-950 p-5">
            {trending[2]?.artwork && (
              // eslint-disable-next-line @next/next/no-img-element -- decorative image uses the already-fetched track artwork
              <img src={trending[2].artwork} alt="" aria-hidden className="absolute inset-0 -z-20 h-full w-full object-cover opacity-30" />
            )}
            <div aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-r from-indigo-950/90 via-slate-950/55 to-transparent" />
            <p className="text-lg font-bold text-white">Explore. Listen. Repeat.</p>
            <p className="mt-2 max-w-[190px] text-sm text-white/70">Your next favorite track is closer than you think.</p>
            <Link href="/search" className="mt-5 inline-flex h-11 items-center gap-2 rounded-full border border-accent/70 px-4 text-sm font-semibold text-accent-2 transition-colors hover:bg-accent hover:text-on-accent">Explore now <ArrowRight className="h-4 w-4" /></Link>
          </section>
        </aside>
      </div>
      <footer className="mt-8 border-t border-border pt-4 text-[11px] leading-relaxed text-muted">For personal testing/education only. Playback uses the official YouTube IFrame Player with iTunes 30-second preview fallbacks; search uses youtubei.js (unofficial interface). Not affiliated with YouTube or Apple.</footer>
    </div>
  );
}
