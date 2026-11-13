# Sonic — Frontend Effects Review Against the v4.0 Catalog

What follows is an audit of the ~590 catalog families against what Sonic actually
has, split three ways: **already shipped**, **worth adding**, **rejected with a
reason**. The additions are then implemented (see §"What was built").

---

## 1. Where Sonic already stands

Sonic's motion system is genuinely above the catalog's 🟢 CORE line already. It
has a token file (4 durations, 2 easings, 3 springs), a global
`MotionConfig reducedMotion="user"`, a CSS reduced-motion kill-switch, layout
transitions, a pointer-capability hook, haptics, skeletons with deferred loading,
artwork-tinted ambience, an aurora, glass, grain, a magnetic FAB, 3D tilt+glare,
spotlights, splits-text heroes, a wordless discovery dial, a queue drawer and a
lyrics panel.

| Catalog section | Sonic already covers |
|---|---|
| §1 Loading | 12 skeleton variants, shimmer, deferred-load gating, top-bar hairline, offline/reconnect alerter |
| §2 Micro-interactions | ripple, magnetic, icon morphs (play↔pause), press scale, heart pop, toasts |
| §3 Navigation | route fade (`template.tsx`), nav pill `layoutId`, queue/full-player morph |
| §4 Scroll | Topbar hairline (MotionValue, hysteresis), scroll-spy titles, `Reveal`, BackToTop |
| §5 Typography | `SplitText` hero, fluid `sonic-type-*` scale, marquee |
| §7 Media | Ken Burns, artwork crossfade, equalizer |
| §8 Cards | swipe rows, context menus, track lists w/ stagger |
| §12 Backgrounds | aurora, grain, page ambience, artwork tint |
| §13 Overlays | modal w/ focus trap, drawers, sheets, toasts |
| §14 DataViz | `AnimatedNumber`, equalizer bars |
| §19 Haptics | `useHaptics` (tick/select/tap) |

So the useful question is not "what's missing", it is **"what is missing *for a
music player*"**.

---

## 2. Additions selected (12)

Each one is justified by a Sonic surface that already exists and is short of it.

| # | Effect (catalog ref) | Sonic surface | Why it matters here |
|---|---|---|---|
| A1 | **Circular theme reveal** (§10, §3) — View Transitions `circle()` clip | Theme toggle (settings + topbar) | The catalog's own showpiece for the one global relight Sonic already has. One VT snapshot, no new dependency, instant fallback. |
| A2 | **Kinetic now-playing line** (§14 sonic-reactive, §5) | `FullPlayer` title/artist | Takes the existing pseudo-waveform profile from the real position and re-phases per track. The one place a music app can be *about* its own audio without an AnalyserNode (creating one on a cross-origin stream can silence playback — already documented in `HomeHero`). |
| A3 | **Animated seek thumb widget** (§14 hero widget) | `FullPlayer` | DSP-style: codec/rate chip, live waveform, counted time, Up next. Answers "is it working" without touching the transport. |
| A4 | **Reactive artwork frame** (§2, §14) | `FullPlayer` artwork | Two clipped layers revealed by ~1% scale. Same all-scales drift as A2, different visual channel. |
| A5 | **Live lyrics mark** (§5 kinetic typography) | `LyricsPanel` | Karaoke is the defining feature of a lyrics panel; the parser already emits per-line timings. |
| A6 | **In-rail YT-Music-style lyrics overlay** (§7 media, §4 pinned stacks) | `Shell` + `AppProviders` | Lets lyrics live in the album-art rail instead of replacing the queue, like YT Music. |
| A7 | **Liquid-fill headline** (§5) | `FullPlayer` title | Clipped gradient fill with a slow sheen — the showpiece treatment, on the one big title in the app. |
| A8 | **Undo toast w/ countdown** (§9) | Library playlist delete | `toast.ts` has no action slot and the delete is irreversible. This is the 🟢 core item Sonic is genuinely missing. |
| A9 | **Optical hi-dpi canvas** (§17) | A2/A3 canvases | Prevents the blurriest, most common canvas mistake at DPR 2/3. |
| A10 | **Big-title scroll collapse** (§4) | Route heroes | Poster scale at scroll 0, bar scale when collapsed — the catalog's core scroll-spy upgrade. |
| A11 | **Palette-morphing ambience** (§12) | `PageAmbience` | Blobs already drift; tying their hue to the same position clock makes the whole app feel audio-reactive. |
| A12 | **Home shelf → full list continuity** (§3 shared element) | Home → Search/History | The shelf's first card is the list's first row; a `layoutId` morph makes that literal. |

### Rejected, with reasons

- **§6 cursor trails / goo / mix-blend / custom cursor** — a music app's cursor
  should be a cursor. Also fights every existing affordance.
- **§12 flow fields, force-field particles, matrix rain, synthwave** — the app's
  identity is a dark, tinted, *quiet* surface. These are loud by construction.
- **§15 three.js / R3F / WebGL** — explicitly banned by the repo's dependency
  rule (framer-motion is the only approved animation dependency).
- **§4 Lenis smooth-scroll proxy** — banned, and Sonic's scroller is a nested
  `<main>`, so a window-level smooth scroller would not even attach.
- **§1 brand preloader / boot splash** — there is nothing to preload; adding a
  fake delay to hide a 605 ms compile is dishonest (catalog itself flags
  "dishonest fake progress").
- **§20 loot boxes / gacha** — wrong product, wrong ethics.
- **§9 confetti cannons** — the app already has badge pops; a confetti dependency
  is a new runtime dep for one moment.
- **§21 generative UI** — no LLM in this app by design (keyless, frozen backend).
- **§6 audio-parameter cursors** — needs WebAudio on the shared `<audio>`, which
  is the documented silence-audio hazard.
- **§2 hold-to-confirm, OTP, sliders**, etc. — there is no destructive flow long
  enough to need them.

---

## 3. What was built

All twelve, wired into their real surfaces. Details and the reasoning per file
are in `progress.md`.
