"use client";

/**
 * SplitText — word-by-word (or letter-by-letter) staggered reveal for headlines.
 *
 * WHY CSS and not per-character `motion.span`: a 40-character display headline
 * would mount 40 motion components and 40 animation controllers. This renders
 * plain spans that each run the SAME keyframe with a per-index negative-free
 * `animation-delay`, so the browser drives one compositor animation per span
 * with no JS on the hot path and no re-render after first paint.
 *
 * WHY the text is split in render but the hidden state is opt-in: the spans are
 * laid out exactly like the plain string (inline-block + a real space between
 * words), so copying text, search-in-page and screen readers still see the
 * original sentence. The animation only starts after mount, so the headline is
 * never blank if JS or the animation engine fails.
 *
 * Accessibility: the whole visual block is `aria-hidden` and the complete
 * sentence is exposed once in an `sr-only` span. Splitting a sentence into
 * spans makes some screen readers read word-by-word with pauses; hiding it and
 * giving the real sentence separately keeps the reading experience intact.
 *
 * Reduced motion: renders a single plain span with the full text — no split,
 * no animation.
 */

import { useEffect, useState } from "react";
import { cn } from "@/components/track/cn";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";

interface SplitTextProps {
  /** Plain-text headline. Inline markup is not supported (split by word). */
  text: string;
  /** Split granularity. Letters are only recommended for short, 1–3 word titles. */
  by?: "word" | "letter";
  /** Delay between consecutive tokens, in ms. */
  stagger?: number;
  /** Delay before the first token, in ms. */
  delay?: number;
  as?: "h1" | "h2" | "h3" | "p" | "span";
  className?: string;
}

export default function SplitText({
  text,
  by = "word",
  stagger = 28,
  delay = 0,
  as: Tag = "h1",
  className,
}: SplitTextProps) {
  const reduced = usePrefersReducedMotion();
  // Start hidden only after mount: server HTML must be visible so a JS failure
  // never leaves an invisible headline (same failure-mode reasoning as Reveal).
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    // Two frames: one to commit the hidden style, one to start the transition.
    // A rAF pair is enough because the animation is CSS-driven from the class.
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setArmed(true)));
    return () => cancelAnimationFrame(id);
  }, []);

  if (reduced) {
    return <Tag className={className}>{text}</Tag>;
  }

  // Words are split on single spaces; letters on code points so emoji and
  // accented characters are not torn apart (Array.from, not .split("")).
  const tokens = by === "word" ? text.split(" ") : Array.from(text.replace(/ /g, " "));
  let visibleIndex = 0;

  return (
    <Tag className={cn("sonic-split", className)} data-armed={armed ? "true" : "false"}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {tokens.map((token, i) => {
          // Skip the trailing space token so it cannot shift layout.
          if (token === "") return null;
          const order = visibleIndex++;
          return (
            <span key={`${token}-${i}`} className="inline-block overflow-hidden align-bottom">
              <span
                className="sonic-split-token inline-block"
                style={{ animationDelay: `${delay + order * stagger}ms` }}
              >
                {token}
                {by === "word" && i < tokens.length - 1 ? " " : null}
              </span>
            </span>
          );
        })}
      </span>
    </Tag>
  );
}
