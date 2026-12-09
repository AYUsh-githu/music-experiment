"use client";

/**
 * SearchDiscovery — the three panels above the results: Suggested searches,
 * Recently searched, Popular searches.
 *
 * Presentation and callbacks only. It owns NO state and issues NO requests: the
 * page still owns the debounce/abort/generation pipeline, and every row here
 * calls the same `onPick(term)` the search field uses. So a click on a panel row
 * behaves exactly like typing that term and pressing Enter.
 *
 * WHAT EACH PANEL IS ALLOWED TO CLAIM:
 *  - Suggested — editorial constants (the app has no "for you" feed); they are
 *    phrased so the keyless sources answer them well.
 *  - Recently searched — the page's own localStorage list, with the artwork and
 *    the result-kind label it captured when that search returned. Per-term
 *    remove plus "Clear all", both wired to the page.
 *  - Popular searches — the artist names a real /api/trending response mentions
 *    most often, numbered in that order. Nothing is invented: a name appears
 *    because several trending tracks carry it.
 */
import Artwork from "@/components/track/Artwork";
import { Clock, TrendingUp, X } from "@/components/ui/icons";
import { cn } from "@/components/track/cn";

/** One remembered query, plus what the page learned when it returned. */
export interface RecentSearch {
  term: string;
  /** Cover of the top result, when the search produced one. */
  art?: string;
  /** "Artist" | "Album" | "Song", derived from that response. */
  kind?: string;
}

/** One trending-derived suggestion. */
export interface PopularSearch {
  term: string;
  art?: string;
}

/** Editorial starting points. Every one is a phrase the sources answer well. */
export const SUGGESTED_SEARCHES: readonly string[] = [
  "lofi beats",
  "midnight drive",
  "deep focus",
  "ambient electronic",
  "indie chill",
];

/** One panel shell: title, optional trailing action, then the rows. */
function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      className={cn(
        "rounded-2xl border border-border bg-surface/60 p-3",
        "min-w-0",
      )}
    >
      <header className="flex h-9 items-center justify-between gap-2 px-1.5">
        <h2 className="truncate text-[15px] font-semibold tracking-tight text-text">
          {title}
        </h2>
        {action}
      </header>
      <div className="mt-1 flex flex-col gap-0.5">{children}</div>
    </section>
  );
}

/**
 * The tappable part of a row. A real <button> (not a div with onClick) so it is
 * reachable by Tab and operable by Enter, at the 44px minimum the app holds
 * everywhere; the press feedback is a scale, never a colour-only change.
 */
function RowButton({
  onClick,
  label,
  grow,
  children,
}: {
  onClick: () => void;
  label: string;
  /** Set when the row sits in a HORIZONTAL flex (term + trailing ✕), so the
      button takes the leftover width. Without it the row is simply full width:
      `flex-1` inside a panel's VERTICAL flex sets a zero height basis, which
      collapsed the 44px target down to the text height. */
  grow?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        "flex h-11 min-w-0 items-center gap-3 rounded-xl px-1.5 text-left",
        grow ? "flex-1" : "w-full",
        "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.99]",
      )}
    >
      {children}
    </button>
  );
}

/** Primary line + small secondary line, both truncating instead of wrapping. */
function Label({
  primary,
  secondary,
}: {
  primary: string;
  secondary?: string;
}) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium text-text">
        {primary}
      </span>
      {secondary && (
        <span className="block truncate text-xs text-muted">{secondary}</span>
      )}
    </span>
  );
}

/** A quiet, honest placeholder so a panel never renders as an empty box. */
function PanelNote({ children }: { children: React.ReactNode }) {
  return <p className="px-1.5 py-2 text-xs text-muted">{children}</p>;
}

export default function SearchDiscovery({
  recent,
  popular,
  onPick,
  onRemoveRecent,
  onClearRecent,
}: {
  recent: RecentSearch[];
  popular: PopularSearch[];
  onPick: (term: string) => void;
  onRemoveRecent: (term: string) => void;
  onClearRecent: () => void;
}) {
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {/* ---------- Suggested ---------- */}
      <Panel title="Suggested Searches">
        {SUGGESTED_SEARCHES.map((term) => (
          <RowButton
            key={term}
            label={`Search for ${term}`}
            onClick={() => onPick(term)}
          >
            <TrendingUp className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 truncate text-sm font-medium text-text">
              {term}
            </span>
          </RowButton>
        ))}
      </Panel>

      {/* ---------- Recently searched ---------- */}
      <Panel
        title="Recently Searched"
        action={
          recent.length > 0 ? (
            <button
              type="button"
              onClick={onClearRecent}
              className={cn(
                "h-11 shrink-0 rounded-lg px-3 text-xs font-medium text-muted",
                "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2 hover:text-text",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.97]",
              )}
            >
              Clear all
            </button>
          ) : undefined
        }
      >
        {recent.length === 0 ? (
          <PanelNote>
            Searches you make here will show up in this panel.
          </PanelNote>
        ) : (
          recent.map((item) => (
            <div key={item.term} className="flex items-center gap-1">
              <RowButton
                grow
                label={`Search for ${item.term}`}
                onClick={() => onPick(item.term)}
              >
                {item.art ? (
                  <Artwork
                    track={{
                      artwork: item.art,
                      title: item.term,
                      artist: item.term,
                    }}
                    size="w-9 h-9"
                  />
                ) : (
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-surface-2">
                    <Clock className="h-4 w-4 text-muted" aria-hidden />
                  </span>
                )}
                <Label primary={item.term} secondary={item.kind} />
              </RowButton>
              <button
                type="button"
                onClick={() => onRemoveRecent(item.term)}
                aria-label={`Remove ${item.term} from recent searches`}
                className={cn(
                  "grid h-11 w-11 shrink-0 place-items-center rounded-full text-muted",
                  "transition-colors duration-[var(--dur-micro)] hover:bg-surface-2 hover:text-text",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-[0.97]",
                )}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))
        )}
      </Panel>

      {/* ---------- Popular ---------- */}
      <Panel title="Popular Searches">
        {popular.length === 0 ? (
          <PanelNote>
            Nothing trending right now. Search for anything you like.
          </PanelNote>
        ) : (
          popular.map((item, index) => (
            <RowButton
              key={item.term}
              label={`Search for ${item.term}`}
              onClick={() => onPick(item.term)}
            >
              <span className="w-4 shrink-0 text-center text-xs tabular-nums text-muted">
                {index + 1}
              </span>
              {item.art ? (
                <Artwork
                  track={{
                    artwork: item.art,
                    title: item.term,
                    artist: item.term,
                  }}
                  size="w-9 h-9"
                />
              ) : (
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-surface-2">
                  <TrendingUp className="h-4 w-4 text-muted" aria-hidden />
                </span>
              )}
              <span className="min-w-0 truncate text-sm font-medium text-text">
                {item.term}
              </span>
            </RowButton>
          ))
        )}
      </Panel>
    </div>
  );
}
