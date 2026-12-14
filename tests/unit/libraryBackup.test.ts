import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BACKUP_APP,
  BACKUP_FORMAT_VERSION,
  BACKUP_KIND,
  buildBackup,
  formatBackupFilename,
  parseBackup,
  planImport,
  type FavoriteTrackRecord,
  type LibrarySnapshot,
} from "@/lib/client/libraryBackup";
import { createFavoritesStore } from "@/lib/client/favoritesStore";
import type { FavoritesUpdatedDetail } from "@/lib/client/db";
import type { Track, TrackId } from "@/lib/types";

function makeTrack(
  n: number,
  extra?: Partial<FavoriteTrackRecord> & {
    streamUrl?: string;
    isPreview?: boolean;
    matched?: boolean;
  }
): FavoriteTrackRecord {
  return {
    id: `yt:vid-${n}` as TrackId,
    source: "youtube",
    videoId: `vid-${n}`,
    title: `Song ${n}`,
    artist: `Artist ${n}`,
    duration: 180 + n,
    artwork: `https://i.ytimg.com/vi/vid-${n}/hqdefault.jpg`,
    ...extra,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("libraryBackup build / parse / planImport", () => {
  it("builds v1 backup, strips transient flags, formats date filename, and round-trips", () => {
    const t1 = makeTrack(1, {
      favoritedAt: 1700000000123,
      streamUrl: "/api/proxy?secret=drop",
      isPreview: true,
      matched: true,
    });
    const t2 = makeTrack(2, {
      streamUrl: "/api/proxy?drop2",
      isPreview: false,
      matched: true,
    });
    const snapshot: LibrarySnapshot = {
      favorites: [t1],
      history: [{ at: 1700000005000, track: t2 }],
      playlists: [
        { id: "pl-1", name: "Roadtrip", createdAt: 1700000000000, tracks: [t1, t2] },
      ],
    };

    const nowMs = Date.UTC(2026, 11, 14, 9, 30, 0);
    assert.equal(formatBackupFilename(nowMs), "sonic-library-2026-12-14.json");

    const backup = buildBackup(snapshot, {
      nowMs,
      settings: { quality: "low", artworkSize: "small", radio: false, theme: "light" },
    });
    assert.equal(backup.app, BACKUP_APP);
    assert.equal(backup.kind, BACKUP_KIND);
    assert.equal(backup.formatVersion, BACKUP_FORMAT_VERSION);
    assert.equal(backup.exportedAt, "2026-12-14T09:30:00.000Z");
    assert.deepEqual(backup.counts, { favorites: 1, history: 1, playlists: 1 });

    // Transient flags must be absent in serialized output.
    const serialized = JSON.stringify(backup);
    assert.equal(serialized.includes("streamUrl"), false);
    assert.equal(serialized.includes("isPreview"), false);
    assert.equal(serialized.includes('"matched"'), false);

    const parsed = parseBackup(serialized);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.backup.data.favorites, [
        {
          id: t1.id,
          source: t1.source,
          videoId: t1.videoId,
          title: t1.title,
          artist: t1.artist,
          duration: t1.duration,
          artwork: t1.artwork,
          favoritedAt: 1700000000123,
        },
      ]);
      assert.equal(parsed.report.hasSettings, true);
      assert.equal(parsed.report.skippedCount, 0);
    }
  });

  it("handles merge idempotence, history recency/cap, playlist merge rules, and replace mode", () => {
    const t1 = makeTrack(1, { favoritedAt: 1000 });
    const t2 = makeTrack(2, { favoritedAt: 2000 });
    const t3 = makeTrack(3, { favoritedAt: 3000 });

    const current: LibrarySnapshot = {
      favorites: [t1],
      history: Array.from({ length: 100 }, (_, i) => ({
        at: 10_000 + i,
        track: makeTrack(100 + i),
      })),
      playlists: [
        { id: "pl-shared", name: "Existing Name", createdAt: 5000, tracks: [t1, t2] },
      ],
    };

    const backup = buildBackup({
      favorites: [makeTrack(1, { favoritedAt: 9999 }), t3],
      history: [
        { at: 20_000, track: makeTrack(100) }, // newer timestamp for existing id
        { at: 50_000, track: makeTrack(999) }, // brand new most-recent play
      ],
      playlists: [
        { id: "pl-shared", name: "Ignored Rename", createdAt: 3000, tracks: [t2, t3] },
        { id: "pl-other", name: "Existing Name", createdAt: 8000, tracks: [t3] },
      ],
    });

    const merged = planImport(current, backup, "merge");
    assert.equal(merged.changed, true);
    assert.equal(merged.nextSnapshot.favorites.length, 2);
    // Existing favorite preserved verbatim for idempotence.
    assert.equal(merged.nextSnapshot.favorites[0].favoritedAt, 1000);

    // History stays capped at 100 newest-first; newest entry is id 999 at 50_000.
    assert.equal(merged.nextSnapshot.history.length, 100);
    assert.equal(merged.nextSnapshot.history[0].track.videoId, "vid-999");
    assert.equal(
      merged.nextSnapshot.history.find((h) => h.track.videoId === "vid-100")?.at,
      20_000
    );

    // Playlist merge keeps existing name, earlier createdAt (3000), existing order first + new tracks.
    const sharedPl = merged.nextSnapshot.playlists.find((p) => p.id === "pl-shared");
    assert.equal(sharedPl?.name, "Existing Name");
    assert.equal(sharedPl?.createdAt, 3000);
    assert.deepEqual(
      sharedPl?.tracks.map((t) => t.id),
      ["yt:vid-1", "yt:vid-2", "yt:vid-3"]
    );
    // Different id with same name is still added.
    assert.equal(merged.nextSnapshot.playlists.filter((p) => p.name === "Existing Name").length, 2);

    // Re-importing the exact same backup on top of nextSnapshot changes nothing.
    const mergedAgain = planImport(merged.nextSnapshot, backup, "merge");
    assert.equal(mergedAgain.changed, false);
    assert.deepEqual(mergedAgain.nextSnapshot, merged.nextSnapshot);

    // Replace mode replaces everything cleanly.
    const replaced = planImport(current, backup, "replace");
    assert.equal(replaced.nextSnapshot.favorites.length, 2);
    assert.equal(replaced.nextSnapshot.history.length, 2);
    assert.equal(replaced.nextSnapshot.playlists[0].name, "Ignored Rename");
  });

  it("rejects hostile inputs, oversized files, newer versions, and strips dangerous fields", () => {
    // Missing/wrong app/kind, truncated JSON, newer version.
    assert.equal(parseBackup("{broken").ok, false);
    assert.equal(parseBackup('{"app":"other","kind":"library-backup","formatVersion":1}').ok, false);
    assert.equal(parseBackup('{"app":"sonic","kind":"wrong","formatVersion":1}').ok, false);
    const newer = parseBackup('{"app":"sonic","kind":"library-backup","formatVersion":99,"data":{}}');
    assert.equal(newer.ok, false);
    if (!newer.ok) {
      assert.match(newer.error, /newer format version/i);
    }

    // Over maxBytes fails BEFORE JSON.parse (even with invalid JSON!).
    const overLimit = parseBackup("x".repeat(200), { maxBytes: 100 });
    assert.equal(overLimit.ok, false);

    // Warn above warnBytes cleanly; test ~10 MB string inside a long valid field.
    const warnPayload = JSON.stringify({
      app: "sonic",
      kind: "library-backup",
      formatVersion: 1,
      counts: { favorites: 1, history: 0, playlists: 0 },
      data: {
        favorites: [makeTrack(1, { title: "A".repeat(400) })],
        history: [],
        playlists: [],
      },
    });
    const warned = parseBackup(warnPayload, { warnBytes: 100 });
    assert.equal(warned.ok, true);
    if (warned.ok) {
      assert.ok(warned.report.warnings.some((w) => /Large backup/i.test(w)));
      assert.equal(warned.backup.data.favorites[0].title.length, 300);
    }

    // Actual > 10 MB payload warning test.
    const bigValidText = JSON.stringify({
      app: "sonic",
      kind: "library-backup",
      formatVersion: 1,
      counts: { favorites: 0, history: 0, playlists: 0 },
      data: { favorites: [], history: [], playlists: [], padding: "p".repeat(10 * 1024 * 1024 + 64) },
    });
    const bigParsed = parseBackup(bigValidText);
    assert.equal(bigParsed.ok, true);
    if (bigParsed.ok) {
      assert.ok(bigParsed.report.warnings.length >= 1);
    }

    // BOM-prefixed JSON + prototype pollution + javascript:/data: artwork + wrong types + limits.
    const hostileText =
      "\uFEFF" +
      JSON.stringify({
        app: "sonic",
        kind: "library-backup",
        formatVersion: 1,
        __proto__: { polluted: true },
        counts: { favorites: 99, history: 0, playlists: 0 },
        data: {
          favorites: [
            makeTrack(1, { artwork: "javascript:alert(1)" }),
            makeTrack(2, { artwork: "data:text/html,<script>" }),
            makeTrack(3, { duration: -5 }),
            { ...makeTrack(4), constructor: { prototype: { hack: 1 } }, unknownField: "drop" },
            makeTrack(5),
            "not-an-object",
          ],
          history: [
            { at: -1, track: makeTrack(6) },
            { at: 100, track: makeTrack(7) },
          ],
          playlists: [
            { id: "p1", name: "Mix", createdAt: 10, tracks: [makeTrack(1), makeTrack(2, { artwork: "javascript:void(0)" })] },
            { id: "p2", name: "OverPlaylist", createdAt: 20, tracks: [] },
          ],
          settings: { quality: "ultra", theme: "dark" },
        },
      });

    const parsedHostile = parseBackup(hostileText, {
      maxFavorites: 1,
      maxPlaylists: 1,
      maxTracksPerPlaylist: 5,
    });
    assert.equal(parsedHostile.ok, true);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    if (parsedHostile.ok) {
      // Only yt:vid-4 survives (1-3 skipped for bad artwork/duration, 5 capped by maxFavorites=1).
      assert.equal(parsedHostile.backup.data.favorites.length, 1);
      assert.equal(parsedHostile.backup.data.favorites[0].id, "yt:vid-4");
      assert.equal(
        Object.prototype.hasOwnProperty.call(parsedHostile.backup.data.favorites[0], "unknownField"),
        false
      );
      // Only p1 survives (maxPlaylists=1) and only track 1 survives inside it.
      assert.equal(parsedHostile.backup.data.playlists.length, 1);
      assert.equal(parsedHostile.backup.data.playlists[0].tracks.length, 1);
      assert.equal(parsedHostile.report.hasSettings, false);
      assert.ok(parsedHostile.report.skippedCount >= 4);
      assert.ok(parsedHostile.report.warnings.some((w) => /counts/i.test(w)));
    }
  });

  it("handles 1,000-step seeded fuzz of backup & merge cleanly", () => {
    const rand = mulberry32(42);
    let snap: LibrarySnapshot = { favorites: [], history: [], playlists: [] };

    for (let step = 0; step < 1000; step += 1) {
      const favCount = Math.floor(rand() * 5);
      const histCount = Math.floor(rand() * 8);
      const plCount = Math.floor(rand() * 3);

      const raw = {
        app: rand() < 0.9 ? "sonic" : "evil",
        kind: "library-backup",
        formatVersion: rand() < 0.92 ? 1 : 2,
        counts: { favorites: favCount, history: histCount, playlists: plCount },
        data: {
          favorites: Array.from({ length: favCount }, () => {
            const n = Math.floor(rand() * 20) + 1;
            const bad = rand() < 0.25;
            return makeTrack(n, {
              artwork: bad ? "javascript:alert(1)" : `https://i.ytimg.com/vi/${n}/a.jpg`,
              duration: rand() < 0.15 ? -1 : 120,
              favoritedAt: Math.floor(rand() * 1_000_000),
            });
          }),
          history: Array.from({ length: histCount }, () => ({
            at: Math.floor(rand() * 1_000_000),
            track: makeTrack(Math.floor(rand() * 30) + 1) as Track,
          })),
          playlists: Array.from({ length: plCount }, () => {
            const pid = `pl-${Math.floor(rand() * 4)}`;
            return {
              id: pid,
              name: `Playlist ${pid}`,
              createdAt: Math.floor(rand() * 50_000),
              tracks: Array.from({ length: Math.floor(rand() * 4) }, () =>
                makeTrack(Math.floor(rand() * 15) + 1)
              ),
            };
          }),
        },
      };

      const res = parseBackup(JSON.stringify(raw));
      if (!res.ok) continue;

      const mode = rand() < 0.8 ? "merge" : "replace";
      const plan = planImport(snap, res.backup, mode);
      snap = plan.nextSnapshot;

      assert.ok(snap.history.length <= 100);
      for (const f of snap.favorites) {
        assert.equal("streamUrl" in f, false);
        assert.equal("isPreview" in f, false);
        assert.equal("matched" in f, false);
        assert.equal(f.artwork === "" || f.artwork.startsWith("https://"), true);
      }
      for (let i = 1; i < snap.history.length; i += 1) {
        assert.ok(snap.history[i - 1].at >= snap.history[i].at);
      }
    }
  });

  it("reloads favoritesStore when { reloaded: true } arrives during an in-flight read", async () => {
    const bus = new Set<(detail?: FavoritesUpdatedDetail) => void>();
    let loadCount = 0;
    let resolveFirst!: (ids: string[]) => void;

    const store = createFavoritesStore({
      load: () => {
        loadCount += 1;
        if (loadCount === 1) {
          return new Promise<string[]>((r) => {
            resolveFirst = r;
          });
        }
        return Promise.resolve(["yt:reloaded-1", "yt:reloaded-2"]);
      },
      subscribeBus: (cb) => {
        bus.add(cb);
        return () => {
          bus.delete(cb);
        };
      },
    });

    const unsub = store.subscribe(() => {});
    assert.equal(loadCount, 1);

    // Reload event lands while load #1 is still pending -> must schedule load #2 automatically.
    for (const cb of bus) cb({ reloaded: true });
    resolveFirst(["yt:stale"]);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(loadCount, 2);
    assert.equal(store.getSnapshot("yt:reloaded-1"), true);
    assert.equal(store.getSnapshot("yt:stale"), false);

    unsub();
    store.destroy();
  });
});
