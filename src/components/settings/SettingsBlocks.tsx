"use client";

/**
 * Settings presentation primitives.
 *
 * MOVED OUT OF `src/app/settings/page.tsx` rather than copied: the page used to
 * own SettingsRow / SettingsCard / BooleanToggle privately, and the redesigned
 * layout needs the same rows inside a different shell (a panel with a header,
 * next to a live preview). Two implementations of one row would mean two places
 * to fix the next tap-target or focus-ring change.
 *
 * What is NEW here (not a move):
 *  - `OptionCard` — the mock's selectable cards (theme mode, artwork size,
 *    quality tier). A card, not a row, because these choices are few, mutually
 *    exclusive, and each one changes something VISIBLE. Same a11y contract as
 *    `Segmented`: role=radio + aria-checked inside a role=radiogroup, because
 *    "1 of 2" is what assistive tech needs to hear.
 *  - `PanelCard` — the titled container the mock draws for each group.
 *
 * Every control here is still a pure view of `AppSettings`: nothing in this file
 * stores anything, adds a key, or invents a setting.
 */

import { useRef } from "react";
import type {
  ComponentType,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  SVGProps,
} from "react";
import { cn } from "@/components/track/cn";
import { Check } from "@/components/ui/icons";

/** Icon components all come from ui/icons (SVGProps consumers). */
export type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

export type RowTone = "accent" | "muted" | "danger";

/**
 * Leading icon in a 36px rounded tile. Fragments (Sparkle) carry their own
 * <svg>, so a fragment and an icon component share one rendering path here.
 */
export function RowIcon({ Icon, tone }: { Icon: IconComponent; tone: RowTone }) {
  return (
    <span
      className={cn(
        "grid h-9 w-9 shrink-0 place-items-center rounded-lg",
        {
          "bg-accent/15 text-accent": tone === "accent",
          "bg-surface-2 text-muted": tone === "muted",
          "bg-danger/15 text-danger": tone === "danger",
        },
      )}
      aria-hidden
    >
      <Icon className="h-[18px] w-[18px]" />
    </span>
  );
}

/** Two-line label block: the setting name plus its one-line explanation. */
export function RowLabel({
  label,
  description,
  htmlFor,
}: {
  label: string;
  description?: string;
  /** Associates the text with the control it labels, for assistive tech. */
  htmlFor?: string;
}) {
  return (
    <span className="min-w-0 flex-1">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-text">
        {label}
      </label>
      {description && <span className="mt-0.5 block text-xs text-muted">{description}</span>}
    </span>
  );
}

/**
 * One settings row: icon + two-line label + control on the right.
 *
 * The hover wash and the accent rail are capability-gated with `canHover`
 * (rule 2) — passed IN rather than read here so the row stays a pure render and
 * one `useCanHover()` subscription serves a whole card. On touch the row is
 * static and every control stays directly tappable; nothing is hover-only.
 */
export function SettingsRow({
  icon,
  tone = "muted",
  label,
  description,
  htmlFor,
  control,
  canHover,
}: {
  icon: IconComponent;
  tone?: RowTone;
  label: string;
  description?: string;
  htmlFor?: string;
  control: ReactNode;
  canHover: boolean;
}) {
  return (
    <div
      className={cn(
        "group/row relative flex items-center gap-4 px-4 py-3.5 sm:px-5",
        canHover && "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2",
      )}
    >
      {/* Accent rail: a static 2px bar whose OPACITY animates on row hover. */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-2 left-0 w-0.5 rounded-full bg-accent",
          "transition-opacity duration-[var(--dur-micro)]",
          { "opacity-0 group-hover/row:opacity-100": canHover, "opacity-0": !canHover },
        )}
      />
      <RowIcon Icon={icon} tone={tone} />
      <RowLabel label={label} description={description} htmlFor={htmlFor} />
      {control}
    </div>
  );
}

/** Section shell: heading + optional blurb + whatever the section holds. */
export function SettingsSection({
  id,
  title,
  description,
  danger = false,
  children,
}: {
  /** Anchor target for the chip row above. */
  id: string;
  title: string;
  description?: string;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-label={title}
      // scroll-mt keeps the heading clear of the sticky top bar when a chip
      // scrolls here; the container is Shell's #main, not the window.
      className="z-in mt-8 scroll-mt-24"
    >
      <h2
        className={cn("text-sm font-semibold uppercase tracking-wider", {
          "text-danger": danger,
          "text-muted": !danger,
        })}
      >
        {title}
      </h2>
      {description && <p className="mt-1 text-xs text-muted">{description}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** The card every section's rows sit in (matches Library's panel treatment). */
export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <div className="sonic-glass-card divide-y divide-border overflow-hidden rounded-xl">{children}</div>
  );
}

/**
 * A titled panel with a header band and a body — the shape the reference draws
 * for each group (icon tile, name, one-line promise, then the controls).
 */
export function PanelCard({
  icon: Icon,
  tone = "accent",
  title,
  subtitle,
  header,
  footer,
  padded = true,
  children,
  className,
}: {
  icon: IconComponent;
  tone?: RowTone;
  title: string;
  subtitle?: string;
  /** Optional extra node on the trailing edge of the header band. */
  header?: ReactNode;
  /** One-line explanation of what the panel's controls actually do. */
  footer?: ReactNode;
  /** False when the body holds `SettingsRow`s, which bring their own padding and
   *  dividers. True (default) for grouped controls like a card grid. */
  padded?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "sonic-glass-card flex flex-col overflow-hidden rounded-xl",
        className,
      )}
    >
      <div className="flex items-start gap-3 border-b border-border px-4 py-3.5 sm:px-5">
        <RowIcon Icon={Icon} tone={tone} />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-text">{title}</span>
          {subtitle && <span className="mt-0.5 block text-xs text-muted">{subtitle}</span>}
        </span>
        {header}
      </div>
      <div
        className={cn(
          "flex-1",
          padded ? "px-4 py-4 sm:px-5" : "divide-y divide-border",
        )}
      >
        {children}
      </div>
      {footer && (
        <p className="border-t border-border px-4 py-3 text-xs text-muted sm:px-5">{footer}</p>
      )}
    </div>
  );
}

/**
 * A selectable option card (theme mode, artwork size, quality tier).
 *
 * The whole card is the button — the reference makes the entire tile tappable,
 * and a card whose label is not part of the hit area fails rule 3 on touch.
 * `aria-hidden` on the check badge: `aria-checked` already says it.
 */
export function OptionCard({
  selected,
  onSelect,
  title,
  note,
  badge,
  visual,
  className,
}: {
  selected: boolean;
  onSelect: () => void;
  title: string;
  note: string;
  /** Short pill, e.g. "Recommended". Decorative, never the accessible name. */
  badge?: string;
  /** The picture that sells the choice (a palette strip, a sample tile…). */
  visual?: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      // ROVING TAB INDEX: a radio group is ONE stop in the tab order, and Tab must
      // land on the current choice. Without this, Tab walks through every option
      // and a keyboard user has to arrow past settings they did not pick.
      // `OptionGroup` owns the arrow keys that move the selection from here.
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "relative flex min-h-11 flex-col items-center justify-center gap-1.5 rounded-xl border px-3 py-4 text-center",
        "transition-colors duration-[var(--dur-micro)] active:scale-[0.99]",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
        selected
          ? "border-accent bg-accent/[0.08]"
          : "border-border bg-surface hover:border-accent/50 hover:bg-surface-2",
        className,
      )}
    >
      {visual && (
        <span aria-hidden className="mb-1 flex min-h-10 items-center justify-center">
          {visual}
        </span>
      )}
      <span className="text-sm font-semibold text-text">{title}</span>
      <span className="text-xs text-muted">{note}</span>
      {badge && (
        <span
          aria-hidden
          className={cn(
            "mt-1 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
            selected ? "bg-accent text-on-accent" : "bg-surface-2 text-muted",
          )}
        >
          {badge}
        </span>
      )}
      {selected && (
        <span
          aria-hidden
          className="absolute right-2 top-2 grid h-5 w-5 place-items-center rounded-full bg-accent text-on-accent"
        >
          <Check className="h-3 w-3" />
        </span>
      )}
    </button>
  );
}

/**
 * A group of OptionCards with radio semantics.
 *
 * `aria-labelledby` points at the visible group title the caller renders, so a
 * screen reader announces "Theme Mode, radio group, 2 of 2" rather than three
 * unlabelled buttons.
 *
 * KEYBOARD: `role=radiogroup` is a contract, not just a label — assistive tech
 * tells the user they are in a radio group and that they can arrow between the
 * options. So this implements the standard pattern: both axis pairs move the
 * selection (because the group renders as a row on desktop and a column on
 * narrow screens), Home/End jump to the ends, focus follows the selection, and
 * the group is one tab stop via the roving `tabIndex` on `OptionCard`. Space and
 * Enter still activate the focused card natively, as for any button.
 */
export function OptionGroup({
  labelledBy,
  children,
  className,
}: {
  labelledBy: string;
  children: ReactNode;
  className?: string;
}) {
  const groupRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const jump = event.key === "Home" || event.key === "End";
    if (step === undefined && !jump) return;
    const cards = Array.from(
      groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [],
    );
    if (cards.length < 2) return;
    const at = cards.indexOf(document.activeElement as HTMLButtonElement);
    // Only act when a card of THIS group holds focus, so the group never swallows
    // arrows meant for a list or a slider elsewhere on the page.
    if (at === -1) return;
    const move = (target: HTMLButtonElement) => {
      target.focus();
      // A real radio changes value as the arrow moves through the group: the
      // setting follows the focus rather than waiting for a separate activation.
      target.click();
    };
    if (jump) {
      event.preventDefault();
      move(event.key === "Home" ? cards[0] : cards[cards.length - 1]);
      return;
    }
    if (step === undefined) return;
    event.preventDefault();
    // Wrapped, so ArrowRight from the last choice returns to the first — the same
    // rule a native radio group uses.
    move(cards[(at + step + cards.length) % cards.length]);
  };

  return (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
      className={cn("grid gap-3", className)}
    >
      {children}
    </div>
  );
}

/**
 * Boolean toggle (checkbox) for the radio / auto-play setting.
 *
 * WHY a visually-hidden native checkbox instead of `accent-[var(--accent)]`:
 * a styled switch needs a 44px target (rule 3) and a track/thumb that reads on
 * the dark surface, neither of which a UA checkbox offers. The real input keeps
 * its label — keyboard and screen-reader behavior are unchanged — while the
 * visible track animates ONLY the thumb's transform.
 *
 * WHY THE ROOT IS A `<label>` AND NOT A `<span>`: this used to be a span, which
 * made the switch look tappable but not BE tappable. The 44px hit expander is an
 * aria-hidden sibling overlaying the track, so `elementFromPoint` at the switch's
 * own centre returned that span — with no label ancestor, a click there did
 * nothing. Only the text 500px to the left worked. Nesting the control in its own
 * label forwards every one of those regions to the checkbox, which is what the
 * eye already assumed would happen; the input stays `peer`-adjacent to the track
 * so the focus ring still works.
 */
export function BooleanToggle({
  id,
  checked,
  onChange,
}: {
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="relative inline-flex h-11 min-w-11 shrink-0 cursor-pointer items-center"
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        // `peer` must be the track's PRECEDING sibling for peer-focus-visible to
        // resolve; the input is visually hidden but still in flow-adjacent DOM
        // order, which is exactly what the peer variant needs.
        className="peer sr-only"
      />
      {/* Track: color transition only, no size change. The focus ring comes from
          the input via peer-focus-visible (the input itself is sr-only, so its
          own outline would be invisible). */}
      <span
        aria-hidden
        className={cn(
          "flex h-6 w-11 items-center rounded-full border transition-colors duration-[var(--dur-standard)]",
          "peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-2",
          {
            "border-accent bg-accent": checked,
            "border-border bg-surface-2": !checked,
          },
        )}
      >
        {/* Thumb: transform-only slide (x-axis), 18px inside a 24px track. */}
        <span
          className={cn(
            "mx-0.5 h-[18px] w-[18px] rounded-full bg-white shadow",
            "transition-transform duration-[var(--dur-standard)] ease-out",
            { "translate-x-[20px]": checked, "translate-x-0": !checked },
          )}
        />
      </span>
      {/* 44px hit area around the 24px track — inside the label, so a click here
          reaches the checkbox instead of dying on a decorative span. */}
      <span aria-hidden className="absolute -inset-y-2.5 -left-2 -right-2" />
    </label>
  );
}
