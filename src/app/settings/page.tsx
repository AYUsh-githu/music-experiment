"use client";

/**
 * Settings page (Phase 4 §4.3, restyled to the reference layout).
 *
 * Everything on this page is bound to the real store
 * (`src/lib/client/settings.ts`) — there is no decorative control here. The
 * layout follows the reference: a headline row, a chip row that walks the page,
 * then one panel per group with a live preview beside the appearance choices.
 *
 * WHAT THE MOCK OFFERS AND THIS PAGE DOES NOT, and why:
 *  - "Accent Colour" swatches. `AppSettings` has no accent field, and the accent
 *    is not a free variable: `globals.css` defines `--accent`, `--accent-2` and
 *    `--on-accent` as a PAIR per theme, chosen so text on accent clears WCAG AA.
 *    Six user-chosen colours would need six contrast-checked pairs and would
 *    repaint the whole app, which is a design change, not a restyle. Ask and I
 *    will build it as such.
 *  - "Auto / follow system" theme. `theme.ts` documents the opposite decision in
 *    so many words: "There is deliberately no 'system' option" — the OS
 *    preference is honoured as the INITIAL default only, after which an explicit
 *    choice wins, so the page never re-themes itself under the reader. Two
 *    cards, two buttons.
 *  - "Small / Medium / Large" artwork. The store's type is
 *    `"small" | "large"`, and `Artwork` rewrites thumbnail URLs off it. A third
 *    size means a new value in a public contract plus a fetch tier that no
 *    source guarantees.
 *  - "320 kbps / FLAC" quality tiers. `quality` is passed to `/api/stream` and
 *    on to the sources as `best` or `low`; a source returns the format IT has.
 *    There is no bitrate to pick, so the two real options are named for what
 *    they do instead of for a number the app cannot honour.
 *  - "Scan for new music", "Clear cache", "Uninstall Sonic". No such API, no
 *    such cache, and a web page cannot uninstall itself. The destructive actions
 *    that DO exist are here, in the Library section.
 *
 * WHY live (not form-save): settings are trivial scalar values that should apply
 * instantly — there's no "Save" to defer. `useAppSettings()` (a
 * useSyncExternalStore hook) keeps the controls' checked/selected state in sync
 * with what's actually persisted, including from another tab.
 *
 * Motion: colour and opacity only, plus the thumb of the switch. No layout
 * animation, so a theme flip cannot reflow the page.
 */
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { DEFAULT_SETTINGS, useAppSettings } from "@/lib/client/settings";
import { THEME_COLOR, type Theme } from "@/lib/client/theme";
import {
  clearFavorites,
  clearHistory,
  clearPlaylists,
  clearLibrary,
} from "@/lib/client/db";
import { useDialog, type DialogApi } from "@/lib/client/useDialog";
import { toast } from "@/lib/client/toast";
import { useCanHover } from "@/hooks/useCanHover";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useActiveSection } from "@/hooks/useActiveSection";
import { APP_NAME, APP_VERSION } from "@/lib/appMeta";
import Chip, { ChipRow } from "@/components/ui/Chip";
import SettingsPreview from "@/components/settings/SettingsPreview";
import SourceStatusPanel from "@/components/settings/SourceStatusPanel";
import LibraryBackupPanel from "@/components/settings/LibraryBackupPanel";
import {
  BooleanToggle,
  OptionCard,
  OptionGroup,
  PanelCard,
  SettingsRow,
  SettingsSection,
  type IconComponent,
} from "@/components/settings/SettingsBlocks";
import { cn } from "@/components/track/cn";
// Phase 1.1 icon set — section/row glyphs (read-only consumption).
import {
  Check,
  Clock,
  Library,
  Moon,
  Queue,
  Repeat,
  Settings,
  Sparkle,
  Sun,
  TrendingUp,
  Waveform,
  X,
} from "@/components/ui/icons";

/* ------------------------------ page map ------------------------------ */

/**
 * The chip row is a TABLE OF CONTENTS, not a filter: every section stays in the
 * DOM and clicking a chip scrolls to it. A settings page that hides the option
 * you came for behind the wrong tab is the failure mode this avoids, and the
 * active chip comes from scroll position (`useActiveSection`) rather than from
 * the last click, so it is true after a keyboard scroll too.
 */
const SECTIONS: readonly { id: string; label: string; icon: IconComponent }[] =
  [
    { id: "appearance", label: "Appearance", icon: Sparkle },
    { id: "quality", label: "Music Quality", icon: Waveform },
    { id: "autoplay", label: "Autoplay", icon: Queue },
    { id: "sources", label: "Source status", icon: TrendingUp },
    { id: "data", label: "Backup", icon: Library },
    { id: "library", label: "Library", icon: Library },
    { id: "about", label: "About", icon: Settings },
  ];

/* ------------------------------ visuals ------------------------------ */

/**
 * A strip painted with the theme's REAL page ground (`THEME_COLOR`, the same
 * constant that goes into `<meta name="theme-color">`), so the two cards show
 * the two palettes rather than two words. Nothing here reads CSS custom
 * properties: the point is to show the OTHER theme while the current one is
 * applied, which tokens cannot do.
 */
function ThemeVisual({ theme }: { theme: Theme }) {
  const Icon = theme === "dark" ? Moon : Sun;
  // Ink for the sample lines inside the strip. Literal because it sits ON the
  // literal ground above it — a token would resolve to the active theme, not
  // the one being previewed.
  const ink =
    theme === "dark" ? "rgba(237,244,249,0.30)" : "rgba(12,26,38,0.24)";
  return (
    <span className="flex items-center gap-2.5">
      <span className="grid h-8 w-8 place-items-center rounded-full bg-surface-2 text-accent">
        <Icon className="h-4 w-4" />
      </span>
      <span
        className="flex h-8 w-12 flex-col justify-center gap-1 rounded-md border border-border px-1.5"
        style={{ backgroundColor: THEME_COLOR[theme] }}
      >
        <span
          className="block h-1 w-4/5 rounded-full"
          style={{ backgroundColor: ink }}
        />
        <span
          className="block h-1 w-3/5 rounded-full"
          style={{ backgroundColor: ink }}
        />
      </span>
    </span>
  );
}

/**
 * A sample list row at the tile size the setting actually produces (48px vs
 * 64px, the numbers `SettingsRouteHero` previewed before). Drawn at 0.75 scale
 * so both fit a card, but proportionally honest: Large is visibly two-thirds
 * bigger than Small, exactly as it is in a real list.
 */
function ArtworkVisual({ size }: { size: "small" | "large" }) {
  const box = size === "small" ? "h-9 w-9" : "h-12 w-12";
  return (
    <span className="flex items-center gap-2.5">
      <span
        className={cn(
          "shrink-0 rounded-md bg-accent/20 ring-1 ring-inset ring-accent/45",
          box,
        )}
      />
      <span className="space-y-1.5">
        <span className="block h-1.5 w-16 rounded-full bg-text/25" />
        <span className="block h-1.5 w-10 rounded-full bg-muted/30" />
      </span>
    </span>
  );
}

/** One line of the About panel: a term and the fact, as a definition list. */
function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-4">
      <dt className="w-32 shrink-0 text-xs font-semibold uppercase tracking-wide text-muted">
        {term}
      </dt>
      <dd className="min-w-0 flex-1 text-sm text-text">{children}</dd>
    </div>
  );
}

/* ------------------------------ primitives ------------------------------ */

/** Small "saved automatically" reassurance — presentation, no behavior. */
function AutoSaveNote() {
  return (
    <p className="z-in mt-4 flex items-center gap-2 rounded-xl border border-border bg-surface px-4 py-3 text-xs text-muted">
      <span
        className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent/15 text-accent"
        aria-hidden
      >
        <Check className="h-3.5 w-3.5" />
      </span>
      Changes apply and save instantly — there is nothing to submit.
    </p>
  );
}

/**
 * A single danger-zone action: an accessible confirm dialog gates the action
 * (never window.confirm, §4), wraps the db call in try/catch, and shows a
 * short disabled/pending state while running. Feedback is delivered via toasts
 * (defect 12).
 *
 * WHY the request guard as well as `disabled`: a pointer that fires two clicks
 * inside one frame reaches `handle` twice before React re-renders the disabled
 * attribute, which would open two confirm dialogs. The ref closes that window
 * synchronously.
 */
function DangerButton({
  label,
  hint,
  successText,
  confirmText,
  onRun,
  dialog,
  busy,
  onBusyChange,
}: {
  label: string;
  /** One line naming exactly what disappears. */
  hint: string;
  /** Message shown on a successful clear, e.g. "Library data cleared". */
  successText: string;
  confirmText: string;
  onRun: () => Promise<void>;
  dialog: DialogApi;
  /** Shared busy flag so the grid can announce "working" once, not four times. */
  busy: boolean;
  onBusyChange: (next: boolean) => void;
}) {
  const [requested, setRequested] = useState(false);
  const pending = requested || busy;

  const handle = async () => {
    if (pending) return;
    setRequested(true);
    try {
      const ok = await dialog.confirm({
        title: "Confirm",
        message: confirmText,
        confirmLabel: "Clear",
        danger: true,
      });
      if (!ok) return;
      onBusyChange(true);
      try {
        await onRun();
        toast.success(successText);
      } catch (err) {
        // The db layer never throws by contract, but guard anyway so a surprise
        // failure surfaces as a user-facing toast rather than an unhandled reject.
        console.warn("[settings] clear failed:", err);
        toast.error("Couldn't clear. Please try again.");
      } finally {
        onBusyChange(false);
      }
    } finally {
      setRequested(false);
    }
  };

  return (
    <button
      type="button"
      onClick={handle}
      disabled={pending}
      aria-busy={pending}
      className={cn(
        "group/danger flex min-h-11 items-center gap-3 rounded-xl border border-danger/30 bg-surface px-4 py-3 text-left",
        "transition-colors duration-[var(--dur-micro)] hover:border-danger/60 hover:bg-danger/[0.06]",
        "active:scale-[0.99] disabled:opacity-40 disabled:hover:border-danger/30 disabled:hover:bg-surface",
        "focus-visible:outline-none",
      )}
    >
      <span
        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-danger/15 text-danger"
        aria-hidden
      >
        <X className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-danger">
          {pending ? "Clearing…" : label}
        </span>
        <span className="mt-0.5 block text-xs text-muted">{hint}</span>
      </span>
    </button>
  );
}

/* -------------------------------- page -------------------------------- */

export default function SettingsPage() {
  const [settings, setSettings] = useAppSettings();
  const dialog = useDialog();
  // The explanatory row in the danger card uses a Clock-ish glyph; the grid
  // below shares one "something is running" flag with aria-busy.
  const [clearing, setClearing] = useState(false);

  const canHover = useCanHover();
  const reducedMotion = usePrefersReducedMotion();
  // Which section is on screen, so the chip row is a fact about the page rather
  // than a memory of the last click.
  const active = useActiveSection(SECTIONS.map((section) => section.id));

  // One id prefix per mount, so the label/control pairs stay unique even if the
  // route is mounted more than once in a test harness.
  const uid = useId();
  const qualityId = `${uid}-quality`;
  const artworkId = `${uid}-artwork`;
  const radioId = `${uid}-radio`;
  const themeId = `${uid}-theme`;

  const jumpTo = (id: string) => {
    // `block:"start"` plus each section's scroll-mt lands the heading clear of
    // the sticky top bar. Smooth unless the OS asks us not to.
    document.getElementById(id)?.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "start",
    });
  };

  return (
    <section className="mx-auto max-w-5xl">
      {/* ---------- header: the same identity band Search and Library use ---------- */}
      <header className="z-in flex items-center gap-4">
        {/* Brand tile. Decorative: the h1 names the page, so the glyph carries no
            label and no role. */}
        <span
          aria-hidden
          className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl border border-accent/35 bg-surface/80"
        >
          <Settings className="h-7 w-7 text-accent" />
        </span>
        <div className="min-w-0">
          <h1 className="sonic-type-display sonic-hero-title font-bold tracking-tight text-text">
            Settings
          </h1>
          <p className="sonic-type-lead mt-1 text-muted">
            Customize your {APP_NAME} experience.
          </p>
        </div>
      </header>

      {/* ---------- chip row: a table of contents, lit by scroll position ---------- */}
      <ChipRow group="settings-sections">
        <nav
          aria-label="Jump to a settings section"
          className="z-in sonic-edge-fade mt-5 flex items-center gap-2 snap-x snap-proximity overflow-x-auto pb-1"
        >
          {SECTIONS.map((section) => (
            <Chip
              key={section.id}
              label={section.label}
              icon={section.icon}
              active={active === section.id}
              onClick={() => jumpTo(section.id)}
            />
          ))}
        </nav>
      </ChipRow>

      <AutoSaveNote />

      {/* ============================ Appearance ============================ */}
      <SettingsSection
        id="appearance"
        title="Appearance"
        description="The two settings that change what the app looks like, and a live view of both."
      >
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_290px]">
          <PanelCard
            icon={Sparkle}
            title="Look and feel"
            subtitle="Theme repaints the whole app immediately; artwork size changes every list tile."
            footer="Both are stored in one preferences object on this device, and a second tab picks up the change as soon as it is written."
          >
            <h3 id={themeId} className="text-sm font-semibold text-text">
              Theme mode
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              Dark is built for low light; Light is a warm paper palette.
            </p>
            <OptionGroup
              labelledBy={themeId}
              className="mt-3 grid-cols-1 min-[420px]:grid-cols-2"
            >
              <OptionCard
                selected={settings.theme === "dark"}
                onSelect={() => setSettings({ theme: "dark" })}
                title="Dark"
                note="The classic vibe"
                visual={<ThemeVisual theme="dark" />}
              />
              <OptionCard
                selected={settings.theme === "light"}
                onSelect={() => setSettings({ theme: "light" })}
                title="Light"
                note="Bright & clean"
                visual={<ThemeVisual theme="light" />}
              />
            </OptionGroup>

            <h3 id={artworkId} className="mt-6 text-sm font-semibold text-text">
              Artwork size
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              Small loads lighter thumbnails and fits more rows on screen.
            </p>
            <OptionGroup
              labelledBy={artworkId}
              className="mt-3 grid-cols-1 min-[420px]:grid-cols-2"
            >
              <OptionCard
                selected={settings.artworkSize === "small"}
                onSelect={() => setSettings({ artworkSize: "small" })}
                title="Small"
                note="48px tiles"
                visual={<ArtworkVisual size="small" />}
              />
              <OptionCard
                selected={settings.artworkSize === "large"}
                onSelect={() => setSettings({ artworkSize: "large" })}
                title="Large"
                note="64px tiles"
                visual={<ArtworkVisual size="large" />}
              />
            </OptionGroup>
          </PanelCard>

          <SettingsPreview />
        </div>
      </SettingsSection>

      {/* ========================== Music Quality ========================== */}
      <SettingsSection
        id="quality"
        title="Music Quality"
        description="Note: YouTube IFrame chooses its own playback quality automatically; this setting only applies to fallback previews."
      >
        <PanelCard
          icon={Waveform}
          title="Fallback quality preference"
          subtitle="YouTube manages adaptive playback quality automatically."
          footer="The YouTube IFrame Player selects bitrate adaptively based on your connection and does not expose a manual quality selector. This preference is kept only for fallback requests."
        >
          <h3 id={qualityId} className="text-sm font-semibold text-text">
            Quality tier
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            Applies to the next track you play, not the one already buffering.
          </p>
          <OptionGroup
            labelledBy={qualityId}
            className="mt-3 grid-cols-1 min-[420px]:grid-cols-2"
          >
            <OptionCard
              selected={settings.quality === "best"}
              onSelect={() => setSettings({ quality: "best" })}
              title="Auto (recommended)"
              note="Highest format the source has"
              badge="Best sound"
            />
            <OptionCard
              selected={settings.quality === "low"}
              onSelect={() => setSettings({ quality: "low" })}
              title="Data saver"
              note="The leanest stream available"
              badge="Less data"
            />
          </OptionGroup>
        </PanelCard>
      </SettingsSection>

      {/* ============================ Autoplay ============================ */}
      <SettingsSection
        id="autoplay"
        title="Autoplay"
        description="Whether the music stops when the track does."
      >
        <PanelCard
          icon={Queue}
          title="Autoplay settings"
          subtitle="Keep the music going."
          footer="When a track ends with autoplay on, the player asks /api/related for the next one and queues it. Turn it off and playback stops after the last item in your queue."
          padded={false}
        >
          <SettingsRow
            canHover={canHover}
            icon={Repeat}
            tone="accent"
            label="Play similar tracks"
            description="Queue something related when the current track ends."
            htmlFor={radioId}
            control={
              <BooleanToggle
                id={radioId}
                checked={settings.radio}
                onChange={(radio) => setSettings({ radio })}
              />
            }
          />
        </PanelCard>
      </SettingsSection>

      {/* =========================== Source status ========================== */}
      <SourceStatusPanel />

      {/* ============================== Backup ============================= */}
      <LibraryBackupPanel dialog={dialog} />

      {/* ============================ Library ============================ */}
      <SettingsSection
        id="library"
        title="Library"
        description="Your library and your preferences both live on this device. Nothing here touches a server."
      >
        <PanelCard
          icon={Library}
          title="Library management"
          subtitle="Start over, or clear one kind of data."
          footer="Clearing runs on this device only — there is no account to sync with, so nothing is restored when you reload."
          padded={false}
        >
          <SettingsRow
            canHover={canHover}
            icon={Sparkle}
            label="Preferences"
            description="Restore quality, artwork size, theme and autoplay to their defaults."
            control={
              <button
                type="button"
                onClick={() => {
                  setSettings(DEFAULT_SETTINGS);
                  toast.success("Settings restored to defaults");
                }}
                className={cn(
                  "min-h-11 shrink-0 rounded-lg border border-border px-3.5 text-xs font-semibold text-text",
                  "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2 active:scale-[0.97]",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
                )}
              >
                Restore defaults
              </button>
            }
          />
        </PanelCard>

        {/* ---------- Danger zone ----------
            Kept visually separate from the harmless reset above: same red band
            the reference draws, and each action names exactly what disappears. */}
        <div className="mt-4 rounded-xl border border-danger/35 bg-danger/[0.04] p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <span
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-danger/15 text-danger"
              aria-hidden
            >
              <X className="h-[18px] w-[18px]" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-danger">
                Danger zone
              </span>
              <span className="mt-0.5 block text-xs text-muted">
                These actions permanently delete data from your library. They
                cannot be undone.
              </span>
            </span>
          </div>

          <div
            className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2"
            aria-busy={clearing}
            aria-label="Clear library data"
            role="group"
          >
            <DangerButton
              label="Clear favorites"
              hint="Deletes every song you have hearted."
              successText="Favorites cleared"
              confirmText="Clear all favorites? This cannot be undone."
              onRun={clearFavorites}
              dialog={dialog}
              busy={clearing}
              onBusyChange={setClearing}
            />
            <DangerButton
              label="Clear history"
              hint="Deletes the record of songs you have played."
              successText="Play history cleared"
              confirmText="Clear your entire play history? This cannot be undone."
              onRun={clearHistory}
              dialog={dialog}
              busy={clearing}
              onBusyChange={setClearing}
            />
            <DangerButton
              label="Clear playlists"
              hint="Deletes every playlist, but keeps its tracks in your library."
              successText="Playlists cleared"
              confirmText="Delete all playlists? This cannot be undone."
              onRun={clearPlaylists}
              dialog={dialog}
              busy={clearing}
              onBusyChange={setClearing}
            />
            <DangerButton
              label="Clear all library data"
              hint="Deletes favorites, history and playlists."
              successText="Library data cleared"
              confirmText="Delete ALL library data (favorites, history, and playlists)? This cannot be undone."
              onRun={clearLibrary}
              dialog={dialog}
              busy={clearing}
              onBusyChange={setClearing}
            />
          </div>

          <p className="mt-4 flex items-center gap-2 text-xs text-muted">
            <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
            Each action asks for confirmation first, then reports what happened.
          </p>
        </div>
      </SettingsSection>

      {/* ============================= About ============================= */}
      <SettingsSection
        id="about"
        title="About"
        description="What this app is, and what it does with your data."
      >
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_290px]">
          <PanelCard
            icon={Settings}
            title={`About ${APP_NAME}`}
            subtitle="A keyless, personal music streaming app. For personal testing/education only."
          >
            <dl className="space-y-4">
              <Fact term="Version">{APP_VERSION}</Fact>
              <Fact term="Your data">
                Favourites, playlists, history and preferences are stored on
                this device — IndexedDB for the library, localStorage for
                settings. There is no account to sign in to and nothing to sync.
              </Fact>
              <Fact term="Where audio comes from">
                Full-track playback runs in your browser through the official
                YouTube IFrame Player API. When a track cannot play there, Sonic
                falls back to a clearly labelled 30-second iTunes preview.
                Search uses youtubei.js (an unofficial interface) and public
                iTunes Search metadata.
              </Fact>
              <Fact term="Keyboard">
                <span className="text-muted">
                  <kbd className="font-mono text-text">Space</kbd> /{" "}
                  <kbd className="font-mono text-text">K</kbd> play·pause,{" "}
                  <kbd className="font-mono text-text">←</kbd>{" "}
                  <kbd className="font-mono text-text">→</kbd> seek 10s,{" "}
                  <kbd className="font-mono text-text">↑</kbd>{" "}
                  <kbd className="font-mono text-text">↓</kbd> volume,{" "}
                  <kbd className="font-mono text-text">M</kbd> mute,{" "}
                  <kbd className="font-mono text-text">S</kbd> shuffle,{" "}
                  <kbd className="font-mono text-text">R</kbd> repeat,{" "}
                  <kbd className="font-mono text-text">⌘/Ctrl K</kbd> search.
                </span>
              </Fact>
            </dl>
          </PanelCard>

          {/* The reference's sidebar promo card ("Go Premium") has no counterpart
              in this app — there is no tier, no checkout and no account — so this
              slot carries the one thing that IS true and useful instead. */}
          <div className="sonic-glass-card flex flex-col items-start gap-3 rounded-xl p-5">
            <span
              className="grid h-10 w-10 place-items-center rounded-xl bg-accent/15 text-accent"
              aria-hidden
            >
              <Sparkle className="h-5 w-5" />
            </span>
            <p className="text-sm font-semibold text-text">
              Everything here is free, and local.
            </p>
            <p className="text-xs text-muted">
              No subscription, no sign-up, no ads. Clearing your browser site
              data is the only way to erase this library — which is why the
              Danger Zone above asks twice.
            </p>
          </div>
        </div>
      </SettingsSection>

      {/* Accessible confirm host (defect 8). */}
      {dialog.host}
    </section>
  );
}
