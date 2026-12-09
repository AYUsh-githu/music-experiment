"use client";

/**
 * LibraryTiles — the four headline tiles: Liked Songs, My Playlists, Listening
 * History, Saved Albums.
 *
 * Every figure here is the length of a list this page already loaded from
 * IndexedDB — the same three reads (getFavorites / getPlaylists /
 * getHistoryWithTimestamps) the sections below use. Nothing is fetched here and
 * nothing is estimated. A tile whose collection is empty is genuinely disabled
 * with the reason in its tooltip, rather than a button that opens a blank screen.
 *
 * The cover behind each tile is a REAL artwork URL from that collection (the
 * newest saved track, the first track of the newest playlist, the most recent
 * play, the first grouped album). With no collection there is no artwork to
 * borrow, so the tile falls back to the brand gradient — the same rule the
 * Artwork component follows for a missing cover, and it keeps light theme sane.
 *
 * MOTION: the cover scales 1.04 on hover, only when the pointer can hover (F3).
 * Transform and opacity only — no animated shadow, no animated dimension.
 */
import { cn } from "@/components/track/cn";
import { Clock, Heart, Queue, Sparkle } from "@/components/ui/icons";

export type LibraryTileScope = "liked" | "playlists" | "history" | "albums";

export interface LibraryTileStats {
  liked: number;
  playlists: number;
  history: number;
  albums: number;
  /** One real cover per collection, when that collection has one. */
  art: Partial<Record<LibraryTileScope, string>>;
}

const ICONS: Record<LibraryTileScope, React.ReactNode> = {
  liked: <Heart className="h-4 w-4" aria-hidden />,
  playlists: <Queue className="h-4 w-4" aria-hidden />,
  history: <Clock className="h-4 w-4" aria-hidden />,
  albums: <Sparkle className="h-4 w-4" aria-hidden />,
};

/** "1 song" / "12 songs" — one rule for every caption on the band. */
function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

export default function LibraryTiles({
  stats,
  canHover,
  onPick,
}: {
  stats: LibraryTileStats;
  canHover: boolean;
  onPick: (scope: LibraryTileScope) => void;
}) {
  const tiles: {
    key: LibraryTileScope;
    title: string;
    count: number;
    caption: string;
    empty: string;
  }[] = [
    {
      key: "liked",
      title: "Liked Songs",
      count: stats.liked,
      caption: plural(stats.liked, "song", "songs"),
      empty: "Heart a song to start this list",
    },
    {
      key: "playlists",
      title: "My Playlists",
      count: stats.playlists,
      caption: plural(stats.playlists, "playlist", "playlists"),
      empty: "Create one to organise your songs",
    },
    {
      key: "history",
      title: "Listening History",
      count: stats.history,
      caption: stats.history > 0 ? "Recently played" : "Nothing played yet",
      empty: "Play something and it lands here",
    },
    {
      key: "albums",
      title: "Saved Albums",
      count: stats.albums,
      caption:
        stats.albums > 0
          ? plural(stats.albums, "album", "albums")
          : "No albums yet",
      // An album counts here only because a saved or played track carries its
      // `album` string — the backend has no album collection to read.
      empty: "Appears once a saved or played song carries an album",
    },
  ];

  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {tiles.map((tile) => {
        const art = stats.art[tile.key];
        const disabled = tile.count === 0;
        return (
          <button
            key={tile.key}
            type="button"
            onClick={() => onPick(tile.key)}
            disabled={disabled}
            title={disabled ? tile.empty : `Show ${tile.title}`}
            aria-label={`${tile.title} — ${tile.caption}`}
            className={cn(
              "group relative isolate h-28 min-w-0 overflow-hidden rounded-2xl border border-border px-4 pb-3 text-left",
              "transition-transform duration-[var(--dur-standard)] ease-out active:scale-[0.98]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/70",
              canHover && !disabled && "hover:-translate-y-0.5",
              disabled && "cursor-not-allowed",
            )}
          >
            {art ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element -- decorative cover behind a wash; plain img matches the mosaic's policy. */}
                <img
                  src={art}
                  alt=""
                  aria-hidden
                  loading="lazy"
                  className={cn(
                    "absolute inset-0 -z-10 h-full w-full scale-100 object-cover",
                    "transition-transform duration-[var(--dur-standard)] ease-out",
                    canHover && !disabled && "group-hover:scale-[1.04]",
                  )}
                />
                {/* Static wash so the white copy keeps contrast whatever the
                    cover looks like. Never a filter, never animated. */}
                <span
                  aria-hidden
                  className="absolute inset-0 -z-10 bg-gradient-to-t from-black/80 via-black/45 to-black/10"
                />
              </>
            ) : (
              <span
                aria-hidden
                className={cn(
                  "absolute inset-0 -z-10 bg-gradient-to-br from-accent/85 to-accent-2/85",
                  disabled && "from-surface-2 to-surface-2",
                )}
              />
            )}

            <span
              aria-hidden
              className={cn(
                "mt-3 grid h-8 w-8 place-items-center rounded-lg",
                art
                  ? "bg-white/15 text-white"
                  : disabled
                    ? "bg-surface text-muted"
                    : "text-on-accent",
              )}
            >
              {ICONS[tile.key]}
            </span>

            <span className="mt-2 block">
              <span
                className={cn(
                  "block truncate text-sm font-semibold",
                  art
                    ? "text-white"
                    : disabled
                      ? "text-text"
                      : "text-on-accent",
                )}
              >
                {tile.title}
              </span>
              <span
                className={cn(
                  "block truncate text-xs",
                  art
                    ? "text-white/80"
                    : disabled
                      ? "text-muted"
                      : "text-on-accent/80",
                )}
              >
                {tile.caption}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
