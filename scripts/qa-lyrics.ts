/**
 * qa-lyrics.ts — offline unit tests (plus optional `--live` LRCLIB check)
 * for lyrics query cleaning, match scoring, sync tolerance, and tri-state errors.
 * Run: npx tsx scripts/qa-lyrics.ts [--live]
 */
import assert from "node:assert/strict";
import {
  SYNC_TOLERANCE_SEC,
  aggregateUpstreamResults,
  buildLyricsQuery,
  evaluateLyricsCandidate,
  pickBestLyricsCandidate,
  type LrcLibCandidate,
} from "../src/lib/server/lyricsMatch";

const FAKE_SYNCED = "[00:01.00] synthetic fixture line a\n[00:04.50] synthetic fixture line b";
const FAKE_PLAIN = "synthetic fixture line a\nsynthetic fixture line b";

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
}

async function runLiveChecks(): Promise<void> {
  const cases = [
    {
      title: "The Weeknd - Blinding Lights (Official Video) | 4K",
      artist: "TheWeekndVEVO",
      duration: 200,
    },
    {
      title: "Daft Punk - Instant Crush (Official Video) ft. Julian Casablancas",
      artist: "Daft Punk - Topic",
      duration: 337,
    },
    {
      title: "Adele - Hello (Official Music Video) [HD]",
      artist: "AdeleVEVO",
      duration: 295,
    },
    {
      title: "Billie Eilish - bad guy (Official Audio)",
      artist: "Billie Eilish - Topic",
      duration: 194,
    },
    {
      title: "Coldplay - Viva La Vida (Official Lyric Video)",
      artist: "Coldplay Official",
      duration: 242,
    },
    {
      title: "Queen - Bohemian Rhapsody (Visualizer) [HD]",
      artist: "Queen Official",
      duration: 354,
    },
  ];

  console.log("\nLive LRCLIB check (metadata counts only):");
  for (const c of cases) {
    const cleaned = buildLyricsQuery(c.title, c.artist, undefined, c.duration);
    try {
      const searchUrl = new URL("https://lrclib.net/api/search");
      searchUrl.searchParams.set("track_name", cleaned.title);
      searchUrl.searchParams.set("artist_name", cleaned.artist);
      const res = await fetch(searchUrl.toString(), {
        headers: { "Lrclib-Client": "Sonic QA", Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        console.log(`  skip (HTTP ${res.status}): "${cleaned.artist} - ${cleaned.title}"`);
        continue;
      }
      const list = (await res.json()) as LrcLibCandidate[];
      const picked = pickBestLyricsCandidate(cleaned, Array.isArray(list) ? list : []);
      if (picked) {
        const syncedLines = picked.synced ? picked.synced.split(/\r?\n/).length : 0;
        const plainLen = picked.plain ? picked.plain.length : 0;
        console.log(
          `  found: matchedTitle="${picked.title}" matchedArtist="${picked.artist}" plainLen=${plainLen} syncedLines=${syncedLines} score=${picked.match.score}`
        );
      } else {
        console.log(`  not_found: "${cleaned.artist} - ${cleaned.title}"`);
      }
    } catch {
      console.log(`  offline/skip: "${cleaned.artist} - ${cleaned.title}"`);
    }
  }
}

async function main(): Promise<void> {
  console.log("Sonic QA — lyrics matching, sync tolerance, and tri-state errors");
  console.log("================================================================\n");

  check("buildLyricsQuery cleans noisy YouTube title, VEVO, Topic, tags, pipes, and <=0 duration", () => {
    const q1 = buildLyricsQuery(
      "The Weeknd - Blinding Lights (Official Video) | 4K",
      "TheWeekndVEVO",
      undefined,
      200
    );
    assert.equal(q1.title, "Blinding Lights");
    assert.equal(q1.artist, "The Weeknd");
    assert.equal(q1.duration, 200);

    const q2 = buildLyricsQuery(
      "Daft Punk - Instant Crush (Lyric Video) ft. Julian Casablancas",
      "Daft Punk - Topic",
      "Random Access Memories",
      0
    );
    assert.equal(q2.title, "Instant Crush");
    assert.equal(q2.artist, "Daft Punk");
    assert.equal(q2.duration, undefined);

    const q3 = buildLyricsQuery(
      "Sunset Horizon (Audio) (Visualizer) [HD]",
      "AuroraOfficial",
      undefined,
      -5
    );
    assert.equal(q3.title, "Sunset Horizon");
    assert.equal(q3.artist, "Aurora");
    assert.equal(q3.duration, undefined);
  });

  check("rejects remix vs original and wrong artist candidates", () => {
    const q = buildLyricsQuery("Starlight", "Nova Band", undefined, 210);
    const candidates: LrcLibCandidate[] = [
      {
        trackName: "Starlight (Club Remix)",
        artistName: "Nova Band",
        duration: 210,
        plainLyrics: FAKE_PLAIN,
        syncedLyrics: FAKE_SYNCED,
      },
      {
        trackName: "Starlight",
        artistName: "Completely Different Artist",
        duration: 210,
        plainLyrics: FAKE_PLAIN,
        syncedLyrics: FAKE_SYNCED,
      },
    ];
    assert.equal(pickBestLyricsCandidate(q, candidates), null);
  });

  check("duration tolerance: 20s off rejected, 5s off accepted plain-only, 1s off accepted with synced", () => {
    assert.equal(SYNC_TOLERANCE_SEC, 3);
    const q = buildLyricsQuery("Northern Sky", "River Echo", undefined, 200);

    const tooFar: LrcLibCandidate = {
      trackName: "Northern Sky",
      artistName: "River Echo",
      duration: 220,
      plainLyrics: FAKE_PLAIN,
      syncedLyrics: FAKE_SYNCED,
    };
    assert.equal(evaluateLyricsCandidate(q, tooFar), null);

    const driftFiveSec: LrcLibCandidate = {
      trackName: "Northern Sky",
      artistName: "River Echo",
      duration: 205,
      plainLyrics: FAKE_PLAIN,
      syncedLyrics: FAKE_SYNCED,
    };
    const plainOnly = evaluateLyricsCandidate(q, driftFiveSec);
    assert.ok(plainOnly, "5s off should be accepted as plain-only");
    assert.equal(plainOnly.synced, null, "synced must be dropped past 3s");
    assert.ok(plainOnly.plain && plainOnly.plain.length > 0);
    assert.equal(plainOnly.match.syncDropped, true);
    assert.equal(plainOnly.match.durationDeltaSec, 5);

    const closeOneSec: LrcLibCandidate = {
      trackName: "Northern Sky",
      artistName: "River Echo",
      duration: 201,
      plainLyrics: FAKE_PLAIN,
      syncedLyrics: FAKE_SYNCED,
    };
    const syncedOk = evaluateLyricsCandidate(q, closeOneSec);
    assert.ok(syncedOk, "1s off should be accepted with synced");
    assert.ok(syncedOk.synced && syncedOk.synced.length > 0);
    assert.equal(syncedOk.match.syncDropped, undefined);
    assert.equal(syncedOk.match.durationDeltaSec, 1);
  });

  check("unknown duration accepted on strong title + artist match", () => {
    const q = buildLyricsQuery("Glass Harbor", "Claire Waves", undefined, 0);
    assert.equal(q.duration, undefined);
    const match = pickBestLyricsCandidate(q, [
      {
        trackName: "Glass Harbor",
        artistName: "Claire Waves",
        duration: 185,
        plainLyrics: FAKE_PLAIN,
        syncedLyrics: FAKE_SYNCED,
      },
    ]);
    assert.ok(match);
    assert.ok(match.synced);
    assert.equal(match.match.durationDeltaSec, undefined);
  });

  check("tri-state upstream aggregation honors hit > error > miss", () => {
    const allMiss = aggregateUpstreamResults<string>([
      { kind: "miss" },
      { kind: "miss" },
    ]);
    assert.equal(allMiss.kind, "miss");

    const oneErr = aggregateUpstreamResults<string>([
      { kind: "miss" },
      { kind: "error", detail: "http_502" },
      { kind: "miss" },
    ]);
    assert.equal(oneErr.kind, "error");

    const hitWins = aggregateUpstreamResults<string>([
      { kind: "error", detail: "timeout" },
      { kind: "miss" },
      { kind: "hit", value: "matched" },
    ]);
    assert.deepEqual(hitWins, { kind: "hit", value: "matched" });
  });

  console.log(`All ${passed} assertions passed.`);

  if (process.argv.includes("--live")) {
    await runLiveChecks();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
