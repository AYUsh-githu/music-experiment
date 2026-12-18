# Sonic — Project Architecture & Engineering Context

> **Document Purpose:** Self-contained architectural handoff for Sonic (`sonic` v0.1.0), a personal, keyless music-streaming web application built with **Next.js 16.4.6 (App Router + Turbopack + Cache Components)**, **React 19.3.0**, and **TypeScript 5 (`strict: true`)**. Generated from a read-only audit of the actual codebase on branch `phase5-search-lyrics-logs`.

---

## 1. Project Overview & Tech Stack

### What Sonic Does
Sonic is a single-user, keyless music streaming web app requiring zero API keys or user accounts. It searches YouTube for music metadata, enforces song-quality filtering, enriches artwork via iTunes, resolves playable audio streams server-side across a prioritized multi-source failover chain (`youtubei.js` → `yt-dlp` → optional JioSaavn → iTunes 30-second preview fallback), and streams audio back through a hardened same-origin HTTP Range proxy (`/api/proxy`) so the browser `<audio>` element never triggers CORS failures or receives raw CDN URLs.

User library data (favorites, play history, custom playlists) is stored client-side in IndexedDB (`sonic-library` v1) with atomic JSON backup export/import, while playback state, volume, and preferences persist in `localStorage`.

### Core Features
- **Keyless Search & Discovery:** YouTube InnerTube search with duration/compilation filtering, non-song demotion, channel-suffix stripping, continuation backfill, stale-while-revalidate (SWR) server query caching, and time-boxed iTunes 600×600 cover art enrichment.
- **Multi-Source Failover Audio Streaming:** Configurable stream strategy (`youtube-first` default, `ytdlp-first`, or `hedged` race), HLS VISIONOS AAC audio playlist proxying (`audio/aac`) + chunked `.googlevideo.com` Range chaining, silent single-retry & position-preserving playback recovery, and 3-track max auto-skip.
- **Persistent Global Player:** Shared `<audio data-sonic-audio>` across App Router navigations, deterministic seeded Fisher-Yates per-pass shuffle with `shuffleHistory`, repeat (`off` | `all` | `one`), radio autoplay seeding via `/api/related`, 70% track prefetching (10-minute TTL + quality-aware), MediaSession OS integration, and global keyboard shortcuts (`useGlobalKeyboardShortcuts` + `shortcutGuard`).
- **Synced & Plain Lyrics:** LRCLIB lookup with YouTube title/channel parsing, duration-delta matching, ±3 s sync-highlight tolerance guard, throttled step logging, and >25-minute compilation short-circuiting.
- **Library & Backup:** Favorites, last-100 chronological play history, custom playlists, multi-tab favorite synchronization (`BroadcastChannel`), and prototype-safe JSON backup export/merge/replace import.
- **Hardened Local Runtime & PWA:** Default `127.0.0.1` binding, centralized `/api/*` request guard (`src/proxy.ts` checking `Host`, `Origin`, `Sec-Fetch-Site`, and token-bucket rate limits), strict `/api/proxy` SSRF allowlist & manual redirect hop verification, `/api/health` diagnostics, and PWA installability (`/manifest.webmanifest`, no offline service worker).

### Tech Stack & Dependencies (`package.json`)
- **Runtime:** Node.js `>= 20.9.0` (Windows PowerShell/cmd primary target; cross-platform POSIX support)
- **Framework:** `next` `16.4.6` (App Router, Turbopack, `cacheComponents: true`, `partialPrefetching: true`, `experimental.agentUpgrade: "security"`, Next 16 `src/proxy.ts` interception)
- **UI & Animation:** `react` `19.3.0`, `react-dom` `19.3.0`, `framer-motion` `14.7.1`, `tailwindcss` `^4` (`@tailwindcss/turbopack` `^4`)
- **Storage & Media Libraries:** `idb` `^8.0.4` (IndexedDB wrapper), `youtubei.js` `18.3.0` (pinned exact), local `bin/yt-dlp.exe` binary (git-ignored, bootstrapped/updated via `npm run ytdlp:update`)
- **Tooling / DevDependencies:** `typescript` `^5` (`strict: true`), `tsx` `^4.23.15`, `eslint` `^9`, `eslint-config-next` `16.4.6`, `@types/node` `^20`, `@types/react` `^19`, `@types/react-dom` `^19`
- **Testing:** Built-in `node:test` + `node:assert/strict` executed via `node --import tsx --test` (zero external test framework)

---

## 2. Directory Structure

*(Excludes `node_modules`, `.git`, `.next`, `build`, `out`, `coverage`, and local binary artifacts.)*

```text
.
├── .env.example                 # Optional environment variable template & defaults
├── .gitignore                   # Ignores .env*, .next, bin/yt-dlp*, /shots/, scripts/frontend/out/
├── AGENTS.md                    # Next 16 warning + repo invariants & architecture rules
├── eslint.config.mjs            # Flat ESLint config (next/core-web-vitals + typescript; ignores scripts/**)
├── next.config.ts               # CacheComponents, PartialPrefetching, Turbopack root/CSS loader, allowedDevOrigins
├── package.json                 # Project manifest (`sonic`), scripts, pinned dependencies
├── progress.md                  # Chronological phase milestone summary (Phases 1–5)
├── README.md                    # Setup, LAN access, scripts table, env vars, search/lyrics behavior
├── tsconfig.json                # Strict TS config (`@/*` -> `./src/*`, excludes `scripts/`)
├── docs/
│   ├── frontend-effects-review.md
│   └── archive/                 # Historical design/audit docs (frontend.md, plan.md, progress-2026-10.md, etc.)
├── public/
│   └── icons/                   # Generated PWA PNG icons (192, 512, maskable-512, apple-touch-icon 180)
├── shots/                       # Local visual-QA screenshots (baseline/ and after/, git-ignored)
├── scripts/                     # Node (.mjs) and tsx (.ts) QA, diagnostic, benchmark, and server helpers
│   ├── tsconfig.json            # Script TS settings (ES2020/ESNext/strict)
│   ├── run-tests.mjs            # Unified runner (`npm test` offline + `--live` integration checks)
│   ├── dev-lan.mjs              # Launches `dev` or `start` on 0.0.0.0 with SONIC_ALLOWED_HOSTS reminder
│   ├── dev-qa.mjs               # Starts 127.0.0.1 dev server with SONIC_PROXY_TEST_ORIGINS=127.0.0.1:4101,4102
│   ├── ytdlp.mjs                # `ytdlp:doctor` probe & checksum-verified atomic `ytdlp:update`
│   ├── generate-icons.mjs       # Generates PNG icons into public/icons/
│   ├── perf-baseline.mjs        # Measures cold/repeat trending, search, and 6x concurrent stream coalescing
│   ├── bench-sources.ts         # Benchmarks youtubei.js vs yt-dlp reliability/latency across 15 tracks
│   ├── probe-lrclib.mjs         # Live LRCLIB parameter/validation diagnostic probe
│   ├── verify-rebuild.mjs       # 5-track search + stream + 206 proxy + /api/related end-to-end verifier
│   ├── wave3-battery.mjs        # Soak test battery (`SOAK_MS`)
│   ├── qa-*.ts / qa-*.mjs       # Targeted offline logic/unit and live security/proxy/quality QA scripts
│   ├── smoke-*.ts               # Connectivity smoke scripts (yt, saavn, itunes, general)
│   └── frontend/                # Archived frontend discovery/workflow helper scripts
├── tests/
│   └── unit/                    # Deterministic `node:test` suites (`*.test.ts`, 12 files)
│       ├── apiGuard.test.ts     # Host/Origin/Sec-Fetch-Site validation, token bucket refill/exhaustion
│       ├── env-example.test.ts  # Ensures all `process.env.*` vars & LRCLIB sample are valid/documented
│       ├── libraryBackup.test.ts# Export schema, XSS/prototype rejection, limits, merge/replace plans
│       ├── lrclibConfig.test.ts # LRCLIB URL normalization, scheme/userinfo checks, `/api` suffixing
│       ├── lyricsParser.test.ts # LRC timestamp parsing, BOM, multi-tag sorting, quirks + todos
│       ├── lyricsUpstream.test.ts# LRCLIB HTTP status classification, 25m guard, log throttling
│       ├── manifest.test.ts     # PWA manifest & PNG icon integrity assertions
│       ├── playerReducer.test.ts# Pure action table + seeded fuzz test with deep-frozen state
│       ├── proxyPolicy.test.ts  # Allowlist, loopback opt-in, IPv6/port/userinfo SSRF checks
│       ├── searchFilter.test.ts # Long-form intent, compilation/duration gates, backfill, channel cleanup
│       ├── textCleaners.test.ts # `cleanTitle`, `cleanArtist`, `cleanTrackQuery`, match normalizers
│       └── ytjsLogLevel.test.ts # `YTJS_LOG_LEVEL` parser & fallback validation
└── src/
    ├── proxy.ts                 # Next 16 Request Interceptor on `/api/:path*` (origin guard, rate limits, headers)
    ├── lib/
    │   ├── types.ts             # Shared Track, ApiError, SearchResponse, StreamResponse, HealthResponse, QueueState
    │   ├── appMeta.ts           # Reads APP_NAME ("Sonic") & APP_VERSION from package.json
    │   ├── server/
    │   │   ├── apiGuard.ts      # Origin checks, globalThis token-bucket limiter, R3 query param validators
    │   │   ├── proxyPolicy.ts   # Single authoritative SSRF/loopback allowlist predicate for /api/proxy
    │   │   ├── cache.ts         # Generic LRU+TTL cache + globalThis `healthCache` (60s) & `streamCache` (30m)
    │   │   ├── inflight.ts      # `shareInflight(ns, key, factory)` globalThis promise coalescer
    │   │   ├── queryCache.ts    # Bounded globalThis SWR query cache (`HIT` / `STALE` / `MISS` + cooldown)
    │   │   ├── telemetry.ts     # globalThis resolution ring buffer (25 entries), per-source stats, PerfCounters
    │   │   ├── http.ts          # Typed `fetchJson`, `buildProxyUrl` (with `ck` tag), `mimeOf`
    │   │   ├── spawn.ts         # Shell-free `execFile` wrapper for yt-dlp, JS runtime flags, `sanitizeLogText`
    │   │   ├── throttle.ts      # globalThis concurrency-2 FIFO semaphore + 1h cache + 429 retry for iTunes
    │   │   ├── innertube.ts     # WEB Innertube singleton, log-level config, VISIONOS HLS + mobile client matrix
    │   │   ├── text.ts          # `cleanTitle`, `cleanArtist`, `cleanTrackQuery`
    │   │   ├── match.ts         # Deterministic Dice-token similarity scorer & duration tolerance gate
    │   │   ├── searchFilter.ts  # Song duration/compilation filter, intent detector, channel suffix stripper
    │   │   ├── lrclibConfig.ts  # `LRCLIB_API_BASE` validator & `/api` normalizer
    │   │   ├── lyricsMatch.ts   # YouTube-to-LRCLIB cleaner, artist/title split, ±3s sync tolerance validator
    │   │   ├── lyricsUpstream.ts# `LYRICS_MAX_TRACK_SEC` guard, status classifier, throttled step logger
    │   │   └── sources/         # Source adapters (`resolver.ts`, `YouTubeSource.ts`, `YtDlpSource.ts`, `SaavnSource.ts`, `iTunesSource.ts`, `types.ts`)
    │   └── client/
    │       ├── PlayerContext.tsx       # Shared `<audio data-sonic-audio>`, stream effects, prefetch, recovery, MediaSession
    │       ├── playerReducer.ts        # Pure state machine, mulberry32 shuffle, queue index remappers
    │       ├── playbackRecovery.ts     # Pure retry / skip / stop failure policy
    │       ├── playerBridge.ts         # Decoupled `requestPlay` / `requestPlayQueue` bridge
    │       ├── playState.ts            # External `useSyncExternalStore` channels (playing, summary, mode, row selectors)
    │       ├── progressStore.ts        # High-frequency `timeupdate` external store (avoids provider re-renders)
    │       ├── favoritesStore.ts       # Race-safe shared favorite IDs Set synced via custom events & BroadcastChannel
    │       ├── db.ts                   # Lazy SSR-safe IndexedDB (`sonic-library` v1: favorites, history, playlists)
    │       ├── libraryBackup.ts        # Pure JSON backup builder, hardened parser, and merge/replace planner
    │       ├── settings.ts             # `localStorage`-backed `AppSettings` external store + cross-tab `storage` sync
    │       ├── theme.ts                # Theme types, `THEME_COLOR`, and zero-free-var `resolveTheme()`
    │       ├── LyricsProvider.tsx      # Single owner of `/api/lyrics` fetches & 100-entry LRU cache
    │       ├── lyricsParser.ts         # Pure LRC parser & `formatTimestamp` (shared with server)
    │       ├── audioVisuals.ts         # Optional Web Audio `captureStream()` FFT spectrum/bass analyzer
    │       ├── useTrackPosition.ts     # Allocation-light `readPosition()` rAF clock & page-visibility subscriber
    │       ├── shortcutGuard.ts        # Pure target guard (`data-sonic-keys`, `data-sonic-shortcuts="transport"`)
    │       ├── useGlobalKeyboardShortcuts.ts # Window keydown bindings for transport/volume/shuffle/repeat
    │       ├── toast.ts                # External store for timed/pausable/undoable toasts
    │       ├── searchGroups.ts         # Client-side Artist/Album grouping & query-intent detection
    │       ├── ArtworkTheme.tsx / ArtworkColorSync.tsx / useArtworkColor.ts # Dynamic album art color theming
    │       ├── AuroraBackdrop.tsx / PageAmbience.tsx / ScrollReactivity.tsx # Atmospheric backdrop & scroll CSS vars
    │       ├── karaoke.ts / waveform.ts / motion.ts / viewTransition.ts / useDialog.tsx / useFocusTrap.ts / useKineticTitle.ts / useShelfEdges.ts
    ├── hooks/                   # UI hooks (`useTrending`, `useActiveSection`, `useCanHover`, `useDeferredLoading`, `useHaptics`, `useLocalArtworkColor`, `useMagnetic`, `useMounted`, `useOnlineStatus`, `usePageVisible`, `usePrefersReducedMotion`, `useRipple`, `useScrollProgress`, `useSpotlight`, `useTilt`)
    ├── app/
    │   ├── globals.css          # Light ("Paper") & Dark ("Slate / Mint") CSS tokens, keyframes, glass/shadow tokens
    │   ├── layout.tsx           # Root Server Component: metadata, viewport, inline `<ThemeScript />`, `<Shell><AppProviders>`
    │   ├── manifest.ts          # `/manifest.webmanifest` route
    │   ├── template.tsx         # Web Animations API `.z-in` 3D route entrance transitions
    │   ├── loading.tsx / page.tsx                  # `/` Home route
    │   ├── search/{loading,page}.tsx               # `/search` route
    │   ├── library/{loading,page}.tsx              # `/library` route
    │   ├── settings/{loading,page}.tsx             # `/settings` route
    │   └── api/
    │       ├── health/route.ts  # Shallow telemetry + `?deep=1` source probe & yt-dlp test extraction
    │       ├── lyrics/route.ts  # LRCLIB proxy with matching, caching, 25m guard
    │       ├── proxy/route.ts   # SSRF-safe Range-aware media/HLS/chunked proxy
    │       ├── related/route.ts # Radio tracks via YouTube watch-next / search fallback
    │       ├── search/route.ts  # SWR-cached filtered YouTube search + time-boxed iTunes art
    │       ├── stream/route.ts  # Failover audio resolver returning proxied `streamUrl` + `servedBy`
    │       └── trending/route.ts# Hourly-rotating parallel 4-seed artist search row
    └── components/
        ├── home/                # `HomeView`, `HomeHero`, `FirstRunHero`, `JumpBackIn`, `DiscoveryWheel`, `TrackCard`, `TrackCardRow`
        ├── layout/              # `Shell`, `Topbar`, `NowPlayingRail`, `RailLyrics`, `RouteTitle`, `RouteWash`, `WordmarkEasterEgg`
        ├── library/             # `LibrarySongsTable`, `LibraryShelves`, `LibraryGroups`, `LibraryTiles`, `PlaylistCard`, `ActionRow`, `LibraryBadges`, `LibraryRouteHero`
        ├── lyrics/              # `LyricsPanel`
        ├── player/              # `AppProviders`, `MiniPlayer`, `FullPlayer`, `QueueDrawer`, `QueueFilmstrip`, `CommandPalette`, `ProgressBar`, `SeekWaveform`, `VolumeSlider`, `AudioReactiveBars`, `FrequencyBars`, `FlipCover`, `DecodeStrip`, `ReactiveArtworkFrame`, `SongStatusLine`, `SpecularGlare`, `SwipeableRow`, `VinylDisc`, `useScrollLock`
        ├── search/              # `SearchDiscovery`, `SearchSections`, `SearchRouteHero`
        ├── settings/            # `SettingsBlocks`, `SettingsPreview`, `SettingsRouteHero`, `SourceStatusPanel`, `LibraryBackupPanel`
        ├── theme/               # `ThemeScript`
        ├── track/               # `Artwork`, `FavoriteButton`, `TrackContextMenu`, `TrackList`, `TrackRow`, `cn`
        └── ui/                  # `Modal`, `Toaster`, `Chip`, `Segmented`, `EmptyState`, `Skeleton`, `EqualizerBars`, `Marquee`, `Highlight`, `Reveal`, `SplitText`, `AnimatedNumber`, `SpotlightCard`, `TiltCard`, `AmbientBackdrop`, `BackToTop`, `icons`
```

---

## 3. Architecture & Data Flow

### End-to-End Request Lifecycle (User Action → Audio Playback)

```text
  [Browser UI: Home / Search / Library / CommandPalette]
        │
        ├─ requestPlay(track) / requestPlayQueue(tracks, idx)  ──► src/lib/client/playerBridge.ts
        │
        ▼
  [PlayerProvider (src/lib/client/PlayerContext.tsx)]
        │  1. Dispatch pure action -> playerReducer.ts (playing: true, loadedTrack: t, duration)
        │  2. Stream effect checks prefetchCacheRef (< 10 min & matching settings.quality)
        │     If miss & state.playing === true:
        ▼
  GET /api/stream?videoId=&title=&artist=&quality=&duration=
        │
        ▼
  [Next 16 src/proxy.ts (/api/:path*)]
        │  • Host / Origin / Sec-Fetch-Site validation (evaluateApiRequest)
        │  • Token-bucket rate limit (consumeRateLimit: stream=20+1/s, browse=30+2/s, deepHealth=3+1/20s)
        │  • Security headers: X-Content-Type-Options: nosniff, CORP: same-origin
        │
        ▼
  [GET /api/stream -> resolveStream(track, { quality })]
        │  1. Check globalThis streamCache (key: stream:<trackId>:<quality>, TTL 30m)
        │  2. Coalesce concurrent misses via shareInflight("resolveStream", cacheKey)
        │  3. Run strategy (`youtube-first` default):
        │       YouTubeSource (VISIONOS HLS -> Mobile client matrix)
        │       -> YtDlpSource (bin/yt-dlp.exe with --js-runtimes node, Semaphore cap 2)
        │       -> SaavnSource (only if isAvailable() cached probe is true)
        │       -> iTunesSource (30s preview via limit=5 + match.ts scorer)
        │  4. Tag /api/proxy URL with `&ck=<cacheKey>`, record telemetry, return { ok: true, track, servedBy, resolveMs }
        │
        ▼
  [Browser <audio data-sonic-audio src="/api/proxy?...">]
        │  Browser sends Range: bytes=... (or open-ended) to same-origin proxy
        ▼
  [GET /api/proxy (src/app/api/proxy/route.ts)]
        │  1. Validate host + path/params characters + full URL via proxyPolicy.ts
        │  2. Manual redirects only (<= 3 hops, each Location re-validated)
        │  3. Header-only timeout (PROXY_HEADER_TIMEOUT_MS, default 20s) + client abort propagation
        │  4. Modes:
        │       - HLS playlist (manifest.googlevideo.com): fetches segments, strips ID3 prefixes, serves ADTS audio/aac
        │       - *.googlevideo.com direct URLs: chunks requests into <=512 KiB slices to avoid 403 cutoff
        │       - Other origins (iTunes / Saavn): pipes ReadableStream verbatim (206 Partial Content)
        │  5. On upstream 403/404/410: calls invalidateStreamByTag(ck) to evict stale streamCache entry
```

### Route Rendering & SSR Strategy
- **Shell / Layout Boundary:** `src/app/layout.tsx` is a Server Component rendering `<Shell>` (which sits **above** `AppProviders` and reads playback state strictly via `useSyncExternalStore` stores in `playState.ts` so static routes never fail SSR) wrapping `<AppProviders>{children}</AppProviders>`.
- **Pre-Paint Theme Injection:** `<ThemeScript />` executes a blocking inline `<script>` in `<head>` using `resolveTheme()` before hydration to prevent theme flashes.
- **Dynamic vs Static Routes:** `next.config.ts` enables `cacheComponents: true` and `partialPrefetching: true`. API routes that perform dynamic network work read `request.nextUrl.searchParams` (per Next 16 Cache Components rules) to stay request-time dynamic (`ƒ`). Page routes (`/`, `/search`, `/library`, `/settings`) mount Client Component views inside server wrappers; `/manifest.webmanifest` renders via `src/app/manifest.ts`.

---

## 4. Audio & Music Engine (Deep Dive)

### HTML5 `<audio>` & Optional Web Audio Analysis
- **Primary Output Element:** Single shared `<audio ref={audioRef} data-sonic-audio="" preload="auto" className="hidden" />` inside `PlayerProvider` (`PlayerContext.tsx`).
- **Critical Cross-Origin Rule:** Nothing in the playback pipeline may wrap `<audio>` in `AudioContext.createMediaElementSource()` (documented hazard: can silence cross-origin playback).
- **Playhead Polling without Re-renders:** `src/lib/client/useTrackPosition.ts` queries `audio[data-sonic-audio]` directly inside consumers' `requestAnimationFrame` loops (`readPosition()`) alongside a shared `visibilitychange` listener (`subscribeVisibility`) so 60 fps waveforms, vinyl discs, decode strips, and kinetic headlines never trigger React state updates.
- **Optional Spectrum Analyzer (`src/lib/client/audioVisuals.ts`):** Triggered manually from a user gesture inside `FullPlayer` (`Waveform` toggle). Uses `audio.captureStream()` / `mozCaptureStream()` (only when `audio.currentSrc` is same-origin `/api/proxy`) routed to an `AnalyserNode` (`fftSize = 512`, 24 spectrum bars + bass envelope) connected to a zero-gain `GainNode` so it can never hijack or mute the element's output.

### Playback State Machine (`src/lib/client/playerReducer.ts` & `PlayerContext.tsx`)
- **Pure Reducer:** `reducer(state, action)` is 100% pure and deterministic. All randomness enters as an integer 32-bit `seed` generated by `makeSeed()` inside `PlayerContext.tsx` callbacks and passed into `mulberry32(seed)`.
- **Play / Pause & Deferred Restore:**
  - `PLAY_TRACK`: replaces `queue` with `[track]`, sets `currentIndex: 0`, `playing: true`, clears shuffle lists.
  - `PLAY_QUEUE`: sets `queue` + `index`, builds `shuffleOrder` if `shuffle` is active, sets `playing: true`.
  - `SET_QUEUE` (session restore from `localStorage`): restores `queue`, `currentIndex`, `repeat`, `shuffle`, and `duration: restored.duration || 0`, with **`playing: false`**. `PlayerContext`'s stream effect calls `unbindAudio()` when `!state.playing`, so page reloads make **zero `/api/stream` requests** until the user hits play (`togglePlay()` detects `!audio.hasAttribute("src") || boundTrackRef.current !== s.loadedTrack` and dispatches `RETRY_STREAM`).
  - `TOGGLE_PLAY`: toggles `playing`; pause/resume on an already-bound `loadedTrack` never re-fetches `/api/stream`.
- **Seek & Volume:**
  - `seek(seconds)` clamps `[0, duration]`, updates `audio.currentTime` and `progressStore`, and triggers `maybePrefetchNext(clamped)`.
  - `SET_VOLUME` clamps `0..1` and automatically unmutes when `volume > 0`. `TOGGLE_MUTE` flips `muted` while preserving `volume`. Both persist under `localStorage` key `sonic.volume` (reading legacy `sonic.player.volume.v1` as fallback).
- **Queue Management, Shuffle & Repeat:**
  - `REPEAT_CYCLE = ["off", "all", "one"]`.
  - `ADD_TO_QUEUE` appends track (duplicates allowed; queue entries are identified strictly by numeric index, never `track.id`). Under shuffle, inserts the new index at a seeded random position in `shuffleOrder`.
  - `PLAY_NEXT` inserts at `currentIndex + 1` (or `0` if empty), puts that index at the front of `shuffleOrder`, and shifts stored indices via `remapAfterInsert()`.
  - `REMOVE_FROM_QUEUE` & `MOVE_IN_QUEUE` update `queue`, `currentIndex`, `shuffleOrder`, and `shuffleHistory` (capped at `SHUFFLE_HISTORY_MAX = 200`) using `remapAfterRemove()` and `remapAfterMove()`.
  - **Shuffle Pass & History (`C2`):** Toggling shuffle on calls `buildShuffleOrder(len, currentIndex, seed)` (Fisher-Yates excluding current index). `NEXT` shifts `shuffleOrder[0]` and pushes `currentIndex` onto `shuffleHistory`. `PREV` (when `getProgress() <= 3s`) pops `shuffleHistory` and prepends `currentIndex` back to the front of `shuffleOrder`. At pass end (`shuffleOrder.length === 0`): `repeat === "all"` starts a new pass excluding `currentIndex` when `queue.length > 1`; `repeat === "one"` replays current track (`audio.currentTime = 0`); `repeat === "off"` stops playback or calls `radioContinue()` when `settings.radio` is enabled.

### Error Recovery, Auto-Retry & Prefetching
- **Prefetch (`maybePrefetchNext`):** Fires on `timeupdate` and `seek` once `currentSec >= 0.7 * duration`. Resolves `computeForwardIndex(...)` (works with shuffle too thanks to deterministic `shuffleOrder`), fetches `/api/stream?...&quality=...&duration=...`, and stores `{ url, quality, cachedAt }` in `prefetchCacheRef` (max `8` entries, invalidated when `Date.now() - cachedAt >= 10 min` or `settings.quality` changes).
- **Silent Recovery (`src/lib/client/playbackRecovery.ts`):**
  - Triggers from failed `/api/stream` fetches or `<audio>` `error` events (ignoring `MEDIA_ERR_ABORTED = 1` and stale/unbound `src` checks via `boundSrcAttrRef` & `boundTrackRef`).
  - `decideOnFailure()` rules:
    1. If `navigator.onLine === false` → `"stop"` (`"Offline — playback stopped"`).
    2. If first failure (`attempt <= 1`) AND NOT a definitive `503 NO_SOURCE` from `/api/stream` → `"retry"` (`250 ms` timer, sets `bypassPrefetchTrackIdRef`, saves `resumePositionRef` if `pos > 2s`, dispatches `AUTO_RETRY`, and restores position in `onLoadedMetadata`).
    3. Else if queue has a next track (or `radio` enabled) AND `consecutiveSkips < 3` (`MAX_CONSECUTIVE_SKIPS = 3`) → `"skip"` (`toast.info`, advances after `200 ms` via `forwardOrRadio()`).
    4. Else → `"stop"` (`SET_ERROR`).
- **Radio Autoplay:** When a queue ends with `repeat === "off"` and `settings.radio === true`, `radioContinue()` fetches `/api/related`, dedupes against current queue + `ended.id` + `getHistory()`, verifies `currentIndex` hasn't moved (`anchorIndex`), and dispatches up to `15` (`RADIO_SEED_CAP`) tracks via `RADIO_SEEDS`.

### Stream Resolution, Track Metadata, Cover Art & Lyrics Caching
- **Stream Resolution (`resolver.ts`):**
  - `streamCache` (`TTLCache<string>`, 30 min default bounded by `expiresSec * 1000`, max 256 entries on `globalThis`), keyed by `stream:<trackId>:<quality>`.
  - `shareInflight("resolveStream", cacheKey)` coalesces concurrent callers (e.g., Strict Mode double-mounts or play overlapping prefetch).
  - **Strategies (`STREAM_STRATEGY`):**
    - `youtube-first` (default): `tryYoutube` → `tryYtDlp` → `saavn` (if healthy) → `itunes`.
    - `ytdlp-first`: `tryYtDlp` → `tryYoutube` → `saavn` → `itunes`.
    - `hedged`: starts `tryYoutube`; if unresolved after `HEDGE_DELAY_MS = 800`, launches `tryYtDlp` in parallel and accepts first winner (`AbortController` cancels losing yt-dlp spawn).
- **Candidate Matching (`src/lib/server/match.ts`):**
  - Used by `YtDlpSource.resolveStreamFor()` (via `ytsearch5:`), `SaavnSource.resolveStreamFor()`, `iTunesSource.resolvePreviewFor()` (`limit=5`), and `/api/lyrics`.
  - Composite score: `0.60 * titleScore + 0.25 * artistScore + 0.15 * durationScore` (Dice bigram/word token similarity), requiring `titleScore >= 0.60`, `artistScore >= 0.30` (when both known), symmetric version markers (`remix`, `karaoke`, `instrumental`, `cover`, `nightcore`, `sped up`, `slowed`, `8d`, `mashup`), and `|deltaDuration| <= max(8s, 6%)` when both durations are known.
- **Metadata, Artwork & Query Caching:**
  - `queryCache.ts` (`__sonic_query_cache_v1__`, max 256 entries): `/api/search` cached `10m` fresh / `20m` stale under `search:v1:<normalized>:<limit>`; `/api/trending` cached `60m` fresh / `6h` stale under `trending:v1:<rotationStart>` (parallel 4-artist window sliced to `limit` after cache read).
  - `searchTracks()` (`resolver.ts`): runs `YouTubeSource.search()`, then races iTunes artwork upgrades (`enrichFromItunes()` upgrading `100x100bb` → `600x600bb`) against `SEARCH_ENRICH_BUDGET_MS` (`700ms` search, `2500ms` trending); stragglers update `queryCache` asynchronously via `writeQueryCache()`.
- **Lyrics Fetching & Caching:**
  - Client (`LyricsProvider.tsx`): keyed by `${title}\x01${artist}\x01${album}\x01${dur}`, 100-entry LRU cache storing only definitive hits (`200 ok`) and definitive misses (`404 NO_LYRICS`); `502` / network failures are never cached.
  - Server (`/api/lyrics` + `lyricsUpstream.ts` + `lyricsMatch.ts`): tracks `> 1500s` (25 min) return `404 NO_LYRICS` immediately; misses cached `30m` in `TTLCache` (`__sonic_lyrics_miss_cache_v1__`, max 128); hits cached `24h` fresh / `7d` stale in `queryCache` under `lyrics-hit`.

---

## 5. External APIs, Backend & Environment Variables

### Integrated External Services

| Source / Service | Module(s) | Endpoints / Mechanisms | Data Mapping & Resilience |
| --- | --- | --- | --- |
| **YouTube (InnerTube)** | `src/lib/server/innertube.ts`, `src/lib/server/sources/YouTubeSource.ts` | `youtubei.js` `18.3.0`: WEB session for `yt.search(q)`, `getContinuation()`, watch-next (`getRelated`), & `getBasicInfo(id, { client })` | Primary streaming tries `VISIONOS` `hls_manifest_url` (master playlist `GROUP-ID="234"`/`"233"` → `audio/aac`), then mobile client matrix `IOS → ANDROID_VR → MWEB → TV → WEB`. Search pulls `limit + 20`, filters via `searchFilter.ts`, pulls 1 continuation (4s cap) if `< min(limit, 8)`, strips `- Topic`/`VEVO`/` Official`. |
| **yt-dlp CLI** | `src/lib/server/spawn.ts`, `src/lib/server/sources/YtDlpSource.ts` | Keyless `bin/yt-dlp.exe` (or `YTDLP_PATH` / `PATH`) via `execFile` (never shell) with `--js-runtimes node` | Global `globalThis` concurrency-2 FIFO `Semaphore` + 20m `urlCache` keyed by `videoId:quality`. Best: `bestaudio/best`; Low: `worstaudio[protocol=https]/...`. Parses `mime` / `itag` (`139/140/141` → `audio/mp4`, `249/250/251` → `audio/webm`). Classifies stderr failure kinds cleanly. |
| **iTunes Search API** | `src/lib/server/sources/iTunesSource.ts`, `src/lib/server/throttle.ts` | `https://itunes.apple.com/search?term=...&media=music&entity=song&limit=1\|5` | Concurrency-2 FIFO semaphore + 1h response cache + single bounded `Retry-After` (≤2s) retry on 429. `enrichFromItunes` upgrades artwork to `600x600bb`; `resolvePreviewFor` validates top 5 via `match.ts` returning 30s `audio/x-m4a` (`isPreview: true`). |
| **JioSaavn Unofficial API** | `src/lib/server/sources/SaavnSource.ts` | Base: `SAAVN_API_BASE` or `https://saavn.dev` (+ `/api`), calls `/search/songs` & `/songs/{id}` | Gated by 60s `healthCache` probe (`isAvailable()`) so offline hosts fail fast. Selects `320kbps → 160kbps → 12kbps` (`audio/mp3`), tolerates array or object `data`, caches validated query→id mapping for 1h. |
| **LRCLIB API** | `src/lib/server/lrclibConfig.ts`, `lyricsUpstream.ts`, `src/app/api/lyrics/route.ts` | Base normalized via `normalizeLrclibBase(LRCLIB_API_BASE)` (default `https://lrclib.net/api`), calls `/get` & `/search` | 8s timeout, `User-Agent: Sonic v1.0 (personal-project)`. Cleans YouTube titles (`Artist - Title`, noise tags, channels). Steps: `get+duration` (only if `1 <= dur <= 3600`) → `get` → `search` scored with `match.ts`. `400/404/410/422` → `miss`; `429` → 1s retry once; `401/403/408/5xx` → `error` (HTTP 502). Drops synced LRC if `|Δdur| > 3s`. |

### Internal API Route Inventory (`src/app/api/*`)

| Route | Rate Bucket | Purpose & Response Contract |
| --- | --- | --- |
| `GET /api/search?q=&limit=` | `browse` (30 cap, 2/s) | Clamped search (`limit` 1..50, default 12), returns `{ ok: true, results: Track[] }` with `X-Cache: HIT\|STALE\|MISS` or `502 SEARCH_FAILED`. |
| `GET /api/trending?limit=` | `browse` | Clamped `1..14` hourly-rotating 4-seed artist search, returns `{ ok: true, results: Track[] }`, `X-Cache`, `Cache-Control: private, max-age=60`. |
| `GET /api/related?videoId=&title=&artist=&limit=` | `browse` | Related watch-next tracks or strict-filtered search fallback (cap `1..40`, default `15`), un-enriched for fast radio refill. |
| `GET /api/stream?videoId=&title=&artist=&quality=&duration=` | `stream` (20 cap, 1/s) | Runs `resolveStream()`, returns `{ ok: true, track, servedBy, resolveMs }` or `503 ApiError` with `attempts: StreamAttempt[]`. |
| `GET /api/proxy?host=&path=&params=&mime=&ck=` | *(Exempt)* | Range-aware streaming proxy with `proxyPolicy.ts` SSRF gate, manual `<=3` redirect validation, HLS ADTS stitcher, googlevideo 512 KiB chunker, `Cache-Control: no-store`. |
| `GET /api/lyrics?title=&artist=&album=&duration=` | `browse` | Returns `{ ok: true, plain?, synced?, match? }` with `X-Cache`, `404 NO_LYRICS`, or `502 LYRICS_UNAVAILABLE`. |
| `GET /api/health[?deep=1]` | Exempt shallow; `healthDeep` (3 cap, 1/20s) deep | Shallow: yt-dlp binary/version/runtime, Node version, per-source telemetry, 25-item ring buffer, `perf` counters. Deep (60s coalesced cache): parallel 8s probes + live yt-dlp extract test (`jNQXAC9IVRw`). |

### CORS, SSRF & Proxy Security Architecture
- **`src/proxy.ts`:** Intercepts `/api/:path*`. Validates `Host` against `localhost` / `127.0.0.1` / `[::1]` (any port) + `SONIC_ALLOWED_HOSTS`; validates `Origin` and `Sec-Fetch-Site` (`same-origin` or `none` only, allowing absent browser headers for CLI/scripts); applies token buckets; sets `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: same-origin` (never emits `Access-Control-Allow-*`).
- **`src/lib/server/proxyPolicy.ts`:** Allows HTTPS `:443` without userinfo ONLY for `.googlevideo.com`, `audio-ssl.itunes.apple.com`, `.mzstatic.com`, `.saavncdn.com`, `.cdn.jio.com`, `.jiosaavn.com`, and `saavn.dev`. Loopback access is deny-by-default except exact host:port of loopback `SAAVN_API_BASE` or non-production `SONIC_PROXY_TEST_ORIGINS`. `forbid()` returns HTTP `400 FORBIDDEN_HOST`.

### Environment Variables (All Optional — Secret Values Never Stored/Logged)
- `STREAM_STRATEGY` (`youtube-first` default | `ytdlp-first` | `hedged`) — Server stream failover ordering.
- `YTDLP_PATH` (default `bin/yt-dlp.exe` / `yt-dlp`) — Custom yt-dlp executable path.
- `YTDLP_JS_RUNTIMES` (default `node`; `none` disables) — JS runtime flag passed to yt-dlp for YouTube EJS challenges.
- `YTM_COOKIE` *(optional credential)* & `YTM_VISITOR_DATA` *(optional session token)* — Optional InnerTube headers (unset by default; app runs keylessly).
- `YTJS_LOG_LEVEL` (default `error`; `none|error|warning|info|debug`) — `youtubei.js` logger verbosity.
- `SAAVN_API_BASE` (default `https://saavn.dev`) — Custom/local JioSaavn API origin.
- `LRCLIB_API_BASE` (default `https://lrclib.net/api`) — Custom LRCLIB base URL (`/api` auto-appended).
- `SEARCH_ENRICH_BUDGET_MS` (default `700`) — Time budget (ms) waiting for iTunes cover enrichment on cold search.
- `SEARCH_MIN_DURATION_SEC` (default `30`), `SEARCH_MAX_DURATION_SEC` (default `900`), `SEARCH_COMPILATION_SEC` (default `480`) — Song filtering duration thresholds.
- `SONIC_ALLOWED_HOSTS` (default empty) — Comma-separated `host[:port]` allowlist for `/api/*` & `allowedDevOrigins` when binding LAN (`0.0.0.0`).
- `PROXY_HEADER_TIMEOUT_MS` (default `20000`) — Upstream header timeout (ms) in `/api/proxy`.
- `SONIC_PROXY_TEST_ORIGINS` *(non-production only)* — Comma-separated loopback `host:port` test targets for `/api/proxy`.
- `SOAK_MS` (QA script) — Duration (ms) for `scripts/wave3-battery.mjs`.
- `NODE_ENV` — Managed by Node/Next (`test` / `development` / `production`).

*(Note: `.env` and `.env.local` do not exist in the workspace checkout.)*

---

## 6. State Management & Data Persistence

### Client React Contexts & External Stores (`useSyncExternalStore`)
- **`PlayerContext` & `PlayerActionsContext` (`src/lib/client/PlayerContext.tsx`):** Wraps `reducer` (`playerReducer.ts`). Split so pure controls (`usePlayerActions()`) avoid re-rendering when `state` changes. High-frequency tick data (`progress`) is excluded from React context.
- **`progressStore.ts`:** Holds `currentProgress` (seconds) updated ~4x/s on `<audio>` `timeupdate`, keeping `TrackRow`, `FavoriteButton`, `QueueDrawer`, and chrome idle during playback.
- **`playState.ts`:** Bridges player state upward to `<Shell>` and provides primitive selectors (`useIsPlaying`, `useNowPlaying`, `usePlaybackMode`, `useIsCurrentTrack(id)`, `useIsTrackPlaying(id)`) with stable `getServerSnapshot` functions.
- **`favoritesStore.ts`:** Single shared `ReadonlySet<string>` populated by one `db.getAllKeys("favorites")` call, kept in sync across components via `window` `CustomEvent` (`sonic:favorites-updated`) and across browser tabs via `BroadcastChannel("sonic:favorites")`, with in-flight patch queuing so concurrent reads never overwrite mutations.
- **`settings.ts` & `theme.ts`:** Synchronous `useSyncExternalStore` over `AppSettings` (`quality`, `artworkSize`, `radio`, `theme`) synced cross-tab via the `storage` event.
- **`toast.ts`:** Module-level toast store (`MAX_TOASTS = 4`, hover-pausable timers, undoable action callbacks).
- **`LyricsProvider.tsx`:** Context inside `PlayerProvider` managing `/api/lyrics` generation tokens and LRU cache.
- **`useTrending.ts`:** Module-level 5-minute client memory cache + un-aborted coalesced fetch shared between `/` and `/search`.

### Persistence Schemas

#### `localStorage` Keys
| Key | Format / Schema | Owner |
| --- | --- | --- |
| `sonic.player.v1` | `{ queue: Track[], currentIndex: number, repeat: RepeatMode, shuffle: boolean }` | `PlayerContext.tsx` |
| `sonic.volume` *(reads legacy `sonic.player.volume.v1`)* | `{ volume: number, muted: boolean }` | `PlayerContext.tsx` |
| `sonic:app-settings` | `{ quality: "best" \| "low", artworkSize: "small" \| "large", radio: boolean, theme: "dark" \| "light" }` | `settings.ts` / `ThemeScript.tsx` |
| `sonic.recent-searches` | JSON string array (up to 8 entries) | `src/app/search/page.tsx` |

#### IndexedDB (`sonic-library`, `DB_VERSION = 1`, `src/lib/client/db.ts`)
1. **`favorites`** (`keyPath: "id"`): `Omit<Track, "streamUrl"> & { favoritedAt?: number }` (never stores `streamUrl`, `isPreview`, or `matched`; sorted newest-first by `favoritedAt`, legacy rows id-descending).
2. **`history`** (`keyPath: "id"`, index `"by-at"` on `at`): `{ id: string, at: number, track: Omit<Track, "streamUrl"> }`, strictly monotonic `at`, dedupes consecutive plays of the same `track.id`, capped at `HISTORY_CAP = 100`.
3. **`playlists`** (`keyPath: "id"`): `{ id: string, name: string, createdAt: number, tracks: Omit<Track, "streamUrl">[] }`.

#### Library Export / Import (`src/lib/client/libraryBackup.ts`)
- Exports `sonic-library-YYYY-MM-DD.json` (`app: "sonic"`, `kind: "library-backup"`, `formatVersion: 1`, optional `settings`).
- Import (`merge` or `replace`) runs entirely atomically in one `readwrite` IndexedDB transaction (`applyLibraryImport`), strips BOM, enforces 25 MB hard cap before `JSON.parse`, allowlist-copies every property (immune to prototype pollution), blocks non-`http(s)` artwork URLs, and caps counts (`20,000` favorites, `500` playlists, `10,000` tracks/playlist, `100` history).

### Server Global Singletons (Anchored on `globalThis`)
To prevent Next.js route-bundle module duplication from splitting state across routes, server singletons live on `globalThis`:
- `__sonic_shared_caches_v1__` (`healthCache` 60 s / max 32; `streamCache` 30 m / max 256)
- `__sonic_inflight_v1__` (`shareInflight` pending promise map)
- `__sonic_query_cache_v1__` (`queryCache` SWR map, max 256)
- `__sonic_stream_telemetry_v1__` (source counters, 25-item resolution ring buffer, 18 `PerfCounters`)
- `__sonic_api_rate_buckets_v1__` (`stream`, `browse`, `healthDeep` token buckets)
- `__sonic_ytdlp_state_v1__` (concurrency-2 `Semaphore` + 20 m / max 512 `urlCache`)
- `__sonic_itunes_throttle_v1__` (concurrency-2 `Semaphore` + 1 h / max 256 response cache)
- `__sonic_hls_playlist_cache_v1__` (20 m / max 64 parsed HLS segments cache in `/api/proxy`)
- `__sonic_lyrics_miss_cache_v1__` (30 m / max 128 negative lyrics cache in `/api/lyrics`)
- `__sonic_health_route_state_v1__` (`yt-dlp --version` 10 m cache + 60 s deep probe cache/coalescer)
- `__sonic_lyrics_log_throttle_v1__` (60 s log dedupe window) & `__sonic_lrclib_base_warned_v1__`

*(Note: `innertube.ts` caches `cached` Innertube promise and `SaavnSource.ts` caches `idCache` at module scope.)*

---

## 7. UI, Routing & Design System

### Routes & Pages (`src/app/`)
- **`/` (`HomePage` → `HomeView`):** Jump-back-in hero, first-run onboarding hero (`FirstRunHero`), Discovery wheel (`DiscoveryWheel`), shared `/api/trending` shelf, and deduplicated recently-played history shelf with relative timestamps.
- **`/search` (`SearchPage`):** 350 ms debounced live search, `Cmd/Ctrl+K` focus capture, recent searches, `/api/trending` discovery panels, Songs/Artists/Albums/Playlists tabs (`searchGroups`), and preview-only filter when previews exist.
- **`/library` (`LibraryPage`):** 6 section views (`all`, `playlists`, `albums`, `artists`, `liked`, `history`) backed by the 3 IndexedDB stores with playlist CRUD (`useDialog`), sorting, and batch queue play.
- **`/settings` (`SettingsPage`):** Scroll-synced section chips (`appearance`, `quality`, `autoplay`, `sources`, `data`, `library`, `about`), live theme/artwork preview (`SettingsPreview`), live health diagnostics (`SourceStatusPanel` calling `/api/health` & `?deep=1`), JSON backup/import (`LibraryBackupPanel`), and destructive library wipes.
- **`/manifest.webmanifest` (`manifest.ts`):** PWA metadata (`display: "standalone"`, `#06111a` background/theme color, 192/512/maskable PNG icons).

### Major Player & Chrome Surfaces
- **`Shell` & `NowPlayingRail` (`src/components/layout/`):** Fixed desktop left sidebar (`w-56`, brand mark animated when playing, in-rail cover art + collapsible synced lyrics overlay `RailLyrics`) and mobile bottom tab bar; owns the sole `<main overflow-y-auto>` scroll container.
- **`MiniPlayer` & `QueueFilmstrip`:** Fixed bottom playback bar reporting its dynamic height into `--player-h` via `ResizeObserver` inside `AppProviders`.
- **`FullPlayer` (`z-40`, `role="dialog"`, `data-sonic-shortcuts="transport"`):** Full-screen Now Playing modal with swipe-to-close on mobile, reactive artwork frame, 3D cover flip (`FlipCover` / `VinylDisc` + `AudioReactiveBars` / `FrequencyBars`), wave scrubber (`SeekWaveform`), `LyricsPanel` (karaoke word progress + manual scroll pause with "Resume sync" pill), and volume/mode controls.
- **`QueueDrawer` (`z-40`, `role="dialog"`, `data-sonic-shortcuts="transport"`):** Slide-over desktop rail / swipeable mobile sheet with row reordering, swipe-to-remove (`SwipeableRow`), and per-row popover menu.
- **`CommandPalette` (`Modal`):** `Ctrl/Cmd+K` global search & quick-action dialog (yields cleanly on `/search` via capture-phase `defaultPrevented`).
- **`useGlobalKeyboardShortcuts` & `shortcutGuard.ts`:** Space/K (play/pause), Left/Right/J/L (±10 s seek), Up/Down (±5% volume), M (mute), S (shuffle), R (repeat). Automatically yields inside inputs/textareas/selects, `[role="menu"]`, controls with `data-sonic-keys`, focused buttons/links (for Space), and non-opted-in `[role="dialog"]`s (confirm modals, Command Palette).

### Design System & Animation
- **Styling (`src/app/globals.css` + Tailwind v4 `@theme inline`):** Tokenized two-theme system defined without hard-coded component colors:
  - **Light ("Paper"):** `#faf7f2` (`--bg`), `#ffffff` (`--surface`), `#f1ece2` (`--surface-2`), `#0f766e` (`--accent`), `#1a1c1a` (`--text`).
  - **Dark ("Slate / Mint", default):** `#06111a` (`--bg`), `#0b1923` (`--surface`), `#112430` (`--surface-2`), `#12dce6` (`--accent`), `#edf8fb` (`--text`).
  - **Artwork Overlays:** Always dark scrim (`--art-scrim`) + white ink (`--art-scrim-text`) in both themes; `.dark` Tailwind utility behaves strictly as an over-artwork selector.
- **Fonts (`layout.tsx`):** Google `Geist` (`--font-geist-sans`) & `Geist_Mono` (`--font-geist-mono`).
- **Motion:**
  - `framer-motion` wrapped globally in `<MotionConfig reducedMotion="user">` (`AppProviders.tsx`).
  - Route transitions (`src/app/template.tsx`): Web Animations API (`element.animate()` on `.z-in` elements) deliberately used instead of mutating inline `--i` styles to avoid React 19 streaming SSR hydration mismatches.
  - Interactive micro-effects (`SpotlightCard`, `TiltCard`, `SpecularGlare`, `AuroraBackdrop`) all disable cleanly under `prefers-reduced-motion: reduce`.

---

## 8. Scripts, Setup & Current Status

### Setup Requirements
```powershell
npm install
npm run ytdlp:update   # Downloads & SHA-256 verifies bin/yt-dlp.exe (git-ignored; absent in fresh checkout)
npm run dev            # Binds http://127.0.0.1:3000
```
*(Optional LAN hosting: `$env:SONIC_ALLOWED_HOSTS="192.168.x.x:3000"; npm run dev:lan`.)*

### Available `package.json` Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` / `start` | `next dev -H 127.0.0.1` / `next start -H 127.0.0.1` | Localhost-bound dev & production servers |
| `dev:lan` / `start:lan` | `node scripts/dev-lan.mjs dev\|start` | `0.0.0.0` LAN server (requires `SONIC_ALLOWED_HOSTS`) |
| `dev:qa` | `node scripts/dev-qa.mjs` | Local server with `SONIC_PROXY_TEST_ORIGINS=127.0.0.1:4101,4102` |
| `build` | `next build` | Production App Router build (`CacheComponents` + icons/manifest) |
| `lint` | `eslint` | Lints `src/**` & `tests/**` (react-hooks rules enforced; `scripts/**` ignored) |
| `test` | `node scripts/run-tests.mjs` | Offline suite: 12 `tests/unit/*.test.ts` + 10 `scripts/qa-*.ts` (~4.4 s) |
| `test:live` | `node scripts/run-tests.mjs --live [url]` | Offline suite + live `.mjs` checks (`qa-proxy`, `qa-quality`, `qa-manifest`, `qa-search-quality`, `qa-security`) |
| `check` | `next typegen && tsc --noEmit && npm run lint && npm test` | Full static & offline CI gate |
| `qa` | `tsx scripts/qa-*.ts` (10 scripts chained) | Runs legacy offline `tsx` QA scripts directly |
| `qa:quality` | `node scripts/qa-quality.mjs [url]` | Verifies `best` vs `low` bitrate/MIME routing against running server |
| `perf:baseline` | `node scripts/perf-baseline.mjs [url]` | Benchmarks cold/repeat trending, search, and 6x concurrent `/api/stream` |
| `bench:sources` | `tsx scripts/bench-sources.ts` | Compares `youtubei.js` vs `yt-dlp` extraction reliability |
| `ytdlp:doctor` / `ytdlp:update` | `node scripts/ytdlp.mjs doctor\|update` | Diagnoses YouTube/yt-dlp/Node runtime or atomically updates `bin/yt-dlp.exe` |

### Current Project Status & Known Quirks / Technical Debt

- **Working & Verified (Headless/API/Offline at `a31183d` on `phase5-search-lyrics-logs`):**
  - `npx tsc --noEmit`, `npm run lint`, `npm test` (12 unit files + 10 `qa-*.ts`), `npm run check`, `npm run build`, `npm run test:live http://127.0.0.1:3000` (16/16 suites), and `node scripts/verify-rebuild.mjs http://127.0.0.1:3000` (6/6 checks: 5 full-track streams via `/api/proxy` + `/api/related`) all pass.
  - Note: Phase 5 Search filter UI (`/search?q=The%20Weeknd` vs `/search?q=the%20weeknd%20full%20album`) was verified at the `/api/search` response level (`qa-search-quality.mjs`), while interactive Chrome DevTools visual inspection was not re-run on Windows because Chrome remote debugging (`DevToolsActivePort`) was unavailable.
- **Zero `TODO`/`FIXME` comments in `src/`**, with only two intentional `it.todo` items in `tests/unit/lyricsParser.test.ts` (LRC `[offset:...]` shifting and enhanced `<mm:ss.xx>` word-level tags — word-level/mid-line `[mm:ss.xx]` currently truncates preceding text per characterized behavior).
- **Environment Dependencies & Edge Quirks:**
  - `bin/yt-dlp.exe` is git-ignored (`false` on fresh checkout) and must be fetched with `npm run ytdlp:update` for secondary fallback / `ytdlp-first` mode (note: `youtubei.js` VISIONOS HLS + client matrix is currently primary under `STREAM_STRATEGY=youtube-first`).
  - Public `https://saavn.dev` is frequently unreachable (`ENOTFOUND`), so `SaavnSource` remains skipped by its 60 s `healthCache` probe unless `SAAVN_API_BASE` points to a working/local instance.
  - Two server caches (`innertube.ts`'s `cached` session promise and `SaavnSource.ts`'s `idCache`) remain module-scoped rather than `globalThis`-anchored, unlike `streamCache`, `queryCache`, `telemetry`, `inflight`, `apiGuard`, and `yt-dlp`/`iTunes` throttles.
  - External Windows sandbox constraint note: `tsconfig.json` / `next build` resolve Node types cleanly with normal filesystem & network access (`fonts.googleapis.com` for `next/font/google` `Geist`).
