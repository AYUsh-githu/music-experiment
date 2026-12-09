"use client";

/**
 * SettingsPreview — a live view of the two appearance settings.
 *
 * WHY: the reference puts a mock app window next to the appearance controls, and
 * it is the one part of that mock worth taking literally. Theme and artwork size
 * are the only settings whose whole effect is VISUAL, so showing them beats
 * describing them — this replaces the old `SettingsRouteHero`, which previewed
 * artwork size in isolation, away from the control that changes it.
 *
 * PRESENTATION ONLY — the setting contract is untouched:
 *  - It READS through the existing `useAppSettings()` hook and writes nothing.
 *    The controls on the page remain the only writers, so this can never
 *    disagree with them.
 *  - No fetch, no IndexedDB read, no new storage key, no new dependency.
 *  - Every colour comes from a theme token, so switching theme repaints this
 *    panel exactly like it repaints the real app. That is the demonstration.
 *
 * The mock window is `aria-hidden`: it contains fake nav icons and a fake play
 * button, and an assistive tech user should not be offered controls that are
 * decoration. The sentence under it states the same facts in text.
 */

import { useAppSettings } from "@/lib/client/settings";
import { cn } from "@/components/track/cn";
import { Home, Library, Pause, Search, Settings } from "@/components/ui/icons";

/**
 * The two artwork geometries, mirroring the tile sizes the real lists use
 * (48px small / 64px large). Local constants on purpose: if a future list
 * density change reshapes the real rows, this illustration should not silently
 * change with them.
 */
const TILE = {
  small: "h-6 w-6",
  large: "h-8 w-8",
} as const;

export default function SettingsPreview() {
  const [settings] = useAppSettings();
  const tile = TILE[settings.artworkSize];

  return (
    <aside
      aria-label="Preview of your appearance settings"
      className="sonic-glass-card flex flex-col overflow-hidden rounded-xl"
    >
      <span className="block border-b border-border px-4 py-3 text-sm font-semibold text-text sm:px-5">
        Preview
      </span>

      {/* The mock window. Decorative by construction: divs and spans only, no
          buttons, no links, nothing focusable. */}
      <div aria-hidden className="flex-1 p-4 sm:p-5">
        <div className="overflow-hidden rounded-lg border border-border bg-background">
          <div className="flex">
            {/* Rail — the active item is the one this page is on. */}
            <div className="flex w-11 shrink-0 flex-col items-center gap-3 border-r border-border py-3">
              <Home className="h-4 w-4 text-muted" />
              <Search className="h-4 w-4 text-muted" />
              <Library className="h-4 w-4 text-muted" />
              <Settings className="h-4 w-4 text-accent" />
            </div>

            {/* Three sample rows, spaced by the artwork-size setting. */}
            <div
              className={cn(
                "min-w-0 flex-1",
                settings.artworkSize === "small" ? "space-y-2 p-2.5" : "space-y-3 p-3.5",
              )}
            >
              {[0, 1, 2].map((row) => (
                <div key={row} className="flex items-center gap-2.5">
                  <span
                    className={cn(
                      "shrink-0 rounded bg-surface-2 ring-1 ring-border",
                      tile,
                      row === 1 && "bg-accent/25 ring-accent/50",
                    )}
                  />
                  <span className="min-w-0 flex-1 space-y-1.5">
                    <span
                      className={cn(
                        "block h-2 rounded-full bg-text/25",
                        row === 1 ? "w-3/5 bg-text/40" : "w-1/2",
                      )}
                    />
                    <span className="block h-1.5 w-2/5 rounded-full bg-muted/30" />
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Mini player bar: shows the theme's accent treatment in situ. */}
          <div className="flex items-center gap-3 border-t border-border px-3 py-2.5">
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent text-on-accent">
              <Pause className="h-3 w-3" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block h-1.5 w-1/3 rounded-full bg-text/30" />
              <span className="mt-1.5 block h-1 rounded-full bg-surface-2">
                <span className="block h-full w-2/5 rounded-full bg-accent" />
              </span>
            </span>
          </div>
        </div>
      </div>

      {/* The same facts in text, for anyone who cannot see the panel — and for
          everyone else, the confirmation that the store took the change. */}
      <p className="border-t border-border px-4 py-3 text-xs text-muted sm:px-5">
        <span className="font-semibold capitalize text-text">{settings.theme}</span> theme,{" "}
        <span className="font-semibold capitalize text-text">{settings.artworkSize}</span> artwork.
        {settings.radio ? " Autoplay is on." : " Autoplay is off."}
      </p>
    </aside>
  );
}
