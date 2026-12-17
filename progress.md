# Sonic — Project Progress

Concise development log built from repository history. Older 2026-10 notes live in [docs/archive/progress-2026-10.md](docs/archive/progress-2026-10.md).

## Milestones

- **2026-10-26 – 2026-11-18 — App Foundation & Frontend Upgrades (`4b8e223` .. `2d8cfe4`)**
  - Initialized Next.js App Router codebase, upgraded Next.js to `16.4.6`, added Home bento layout, Search hero, Library tabs, Settings panels, dark/light theme system, Command Palette, FullPlayer visualizer/vinyl/karaoke views, and wave scrubber.
- **2026-12-09 — UI/UX Polish (`c812467`)**
  - Modularized Library, Search, and Settings components and refined audio-reactive visuals.
- **2026-12-10 — Phase 1: Playback Reliability (`948cc57` .. `c4639d5`)**
  - Configured Node JS runtime flags for `yt-dlp`, removed `--no-warnings` on extraction, and added `scripts/ytdlp.mjs` (`ytdlp:doctor`, `ytdlp:update`).
  - Added failure classification, resolution attempt trails, `servedBy` response metadata, and `globalThis`-backed telemetry (`telemetry.ts`).
  - Added `/api/health` (shallow telemetry + `?deep=1` live source probes) and the Settings Source status panel.
  - Threaded track `duration` into `/api/stream` and introduced pure match scoring (`match.ts`) across fallback sources.
  - Replaced `AbortSignal.timeout` in `/api/proxy` with separate header timeout (`PROXY_HEADER_TIMEOUT_MS`), unbounded body streaming, and client abort propagation.
- **2026-12-12 — Phase 2: Performance (`27a9d76` .. `8e19e03`)**
  - Added `perf` counters in `/api/health` and `scripts/perf-baseline.mjs`.
  - Coalesced concurrent stream/yt-dlp resolutions (`inflight.ts`) and fixed semaphore hand-off.
  - Deferred stream resolution on queue restore until the user presses play (`PlayerContext.tsx`).
  - Added SWR query caching (`queryCache.ts`), parallel trending seed searches, time-boxed iTunes enrichment, and shared `useTrending` state.
  - Benchmarked sources (`youtube-first` default with `hedged` strategy support) and added `progressStore.ts` + `favoritesStore.ts`.
  - Enabled VISIONOS HLS playlist + ADTS proxy streaming (`audio/aac`) to eliminate 403 failures.
- **2026-12-13 — Phase 3: Correctness (`8f856bb` .. `73589cd`)**
  - Extracted pure `playerReducer.ts` with seeded PRNG per-pass shuffle order and `shuffleHistory`.
  - Fixed modal shortcut isolation (`shortcutGuard.ts`), race-free cross-tab favorites sync, 10-minute prefetch expiry, and auto-retry/skip recovery (`playbackRecovery.ts`).
  - Added LRCLIB query cleanup, duration matching (`lyricsMatch.ts`), 3s sync guard, and non-sticky error handling.
  - Threaded `best`/`low` quality selection into `YtDlpSource` and derived MIME cleanly (`scripts/qa-quality.mjs`).
- **2026-12-14 — Phase 4: Ownership (`1713d13` .. current)**
  - Added unified `node:test` + `tsx` harness (`scripts/run-tests.mjs`), unit tests (`tests/unit/`), and mutation checks.
  - Restricted `/api/proxy` loopback access and manual redirect hops (`proxyPolicy.ts`), added `/api/*` Host/Origin/`Sec-Fetch-Site` checks, rate limits, and input bounds (`apiGuard.ts`, `src/proxy.ts`), and bound servers to `127.0.0.1` by default.
  - Added validated JSON library export and atomic merge/replace import (`libraryBackup.ts`, Settings Backup panel) plus `favoritedAt` ordering.
  - Added `/manifest.webmanifest`, deterministic PNG icons (`192`, `512`, maskable `512`, Apple `180`), and `qa-manifest.mjs`.
  - Untracked `bin/yt-dlp.exe`, added `.env.example`, archived legacy root docs, removed unused scaffold files, and documented project conventions.
- **2026-12-15 – 2026-12-17 — Hydration Fix & Phase 5: Search Quality, Lyrics & Logs (`495ddac` .. `08d4c44`)**
  - Replaced inline `--i` style mutation in `template.tsx` with Web Animations API to eliminate `/search` SSR hydration mismatches.
  - Added `scripts/probe-lrclib.mjs`, normalized `LRCLIB_API_BASE` with automatic `/api` suffixing (`lrclibConfig.ts`), and fixed the `.env.example` sample.
  - Classified LRCLIB `400`/`404`/`410`/`422` as misses while keeping `401`/`403`/`5xx` visible as 502s, added throttled step logging, and added a 25-minute duration guard (`lyricsUpstream.ts`).
  - Configured `youtubei.js` default log level to `error` via `YTJS_LOG_LEVEL` (`innertube.ts`), eliminating `[YOUTUBEJS]` parser noise dumps.
  - Added duration/compilation filtering, non-song demotion, safety backfill, continuation fetch, and channel-artist normalization (`searchFilter.ts`, `qa-search-quality.mjs`).
