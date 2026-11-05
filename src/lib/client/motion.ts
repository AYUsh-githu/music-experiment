/**
 * Sonic Motion Language — the SINGLE source of motion truth (WS0).
 *
 * Read-only for every workstream after WS0. If a feature needs a duration,
 * spring, or ease that is not here, STOP and report it to the orchestrator —
 * do NOT fork tokens into a component. Only the values below are allowed for
 * state-change motion (§4): 120/200/320/400 ms durations, the two eased curves,
 * and the three spring presets (stiffness 300–400, damping 28–34).
 *
 * Anything animated on a gesture (drag release, sheet dismiss, morph) uses a
 * SPRING; timed transitions use DUR + EASE.
 */

/** The only allowed state-change durations (seconds). */
export const DUR = { instant: 0.12, quick: 0.2, standard: 0.32, deliberate: 0.4 } as const;

/** The only allowed eased motion curves. `out` for entrances, `inOut` for
 *  reversible/opening-closing surfaces. */
export const EASE = { out: [0.22, 1, 0.36, 1], inOut: [0.4, 0, 0.2, 1] } as const;

/** The only allowed springs — gesture-driven motion only. */
export const SPRING = {
  snappy: { type: "spring", stiffness: 400, damping: 34 },
  soft: { type: "spring", stiffness: 300, damping: 30 },
  release: { type: "spring", stiffness: 380, damping: 28 },
} as const;

/** Entrance stagger: 25 ms between items, capped at 8 so the total stay in
 *  budget — last delay 7×0.025 = 0.175 s + duration 0.2 s = 0.375 s ≤ 0.4 s. */
export const STAGGER = { step: 0.025, maxItems: 8 } as const;

/**
 * Transition for reveal-once entrances (lists, sections).
 * @param i item index within the staggered batch
 */
export const revealTransition = (i = 0) => ({
  duration: DUR.quick,
  ease: EASE.out,
  delay: Math.min(i, STAGGER.maxItems - 1) * STAGGER.step,
});

/* ------------------------------------------------------------------------- *
 * PHASE 7 ADDITIONS — purely additive; no value above was changed.
 * These exist for hero/cinematic moments only. Do not use them for ordinary
 * state changes; those stay on the 120–400 ms scale above.
 * ------------------------------------------------------------------------- */

/**
 * Cinematic duration for first-paint hero beats (headline reveal, artwork
 * settle). 0.6–0.8 s is the spec's hero-only window; anything interactive must
 * stay ≤ 400 ms so it never feels laggy.
 */
export const DUR_CINEMATIC = 0.7;

/**
 * Overshooting spring for celebratory interactions (favorite burst, badge
 * unlock). Damping is under-critical on purpose so it visibly overshoots once,
 * then settles — loud enough to read as delight, short enough (<600 ms) to
 * never block the next action.
 */
export const SPRING_BOUNCY = { type: "spring", stiffness: 520, damping: 22, mass: 0.9 } as const;

/**
 * Heavier, slower spring for `layoutId` shared-element morphs (card artwork →
 * full player). Lower stiffness than `snappy` because the travel distance is
 * large; a fast spring over a long distance reads as a teleport.
 */
export const SPRING_MORPH = { type: "spring", stiffness: 260, damping: 30, mass: 1.1 } as const;

/** Bar count for the deterministic pseudo-waveform in the scrubber. */
export const SCRUB_WAVE_BARS = 48;

/**
 * Transition for a celebratory POP that uses a multi-stop keyframe list.
 *
 * WHY this exists instead of just using SPRING_BOUNCY: framer-motion throws
 * "Only two keyframes currently supported with spring and inertia animations"
 * for any spring applied to a 3-stop list such as scale [1, 1.3, 1] — it aborts
 * the whole animation on the commit, which surfaced as an uncaught error on the
 * favorite toggle. A tween over the same 320 ms reads as an overshoot when the
 * middle stop is the extreme, and it cannot throw on any engine.
 */
export const POP_TWEEN: { duration: number; ease: [number, number, number, number]; times: number[] } = {
  duration: DUR.standard,
  // Widened to a mutable tuple: framer-motion's Transition type wants
  // number[] / a 4-tuple Easing, while DUR and EASE above are readonly consts.
  ease: [...EASE.out],
  times: [0, 0.45, 1],
};
