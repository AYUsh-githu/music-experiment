/**
 * qa-match.ts — deterministic table-driven tests for fallback candidate
 * matching (`src/lib/server/match.ts`) plus optional `--live` iTunes check.
 *
 * Run offline unit suite:  npx tsx scripts/qa-match.ts
 * Run with live iTunes:    npx tsx scripts/qa-match.ts --live
 */
import {
  durationToleranceSec,
  normalizeMatchArtist,
  normalizeMatchTitle,
  pickBestScoredCandidate,
  scoreCandidate,
  tokenSimilarity,
  type MatchCandidateInput,
  type MatchTrackInput,
} from "../src/lib/server/match";
import { iTunesSource } from "../src/lib/server/sources/iTunesSource";
import type { ServiceError } from "../src/lib/server/sources/types";
import type { Track } from "../src/lib/types";

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function group(title: string): void {
  console.log(`\n  ${title}`);
}

interface TableCase {
  name: string;
  track: MatchTrackInput;
  candidate: MatchCandidateInput;
  expectAccepted: boolean;
  expectReasonPrefix?: string;
}

const CASES: readonly TableCase[] = [
  {
    name: "exact match",
    track: { title: "Shape of You", artist: "Ed Sheeran", duration: 234 },
    candidate: { title: "Shape of You", artist: "Ed Sheeran", duration: 234 },
    expectAccepted: true,
  },
  {
    name: "Official Video and ft. noise stripped",
    track: {
      title: "Blinding Lights (Official Music Video)",
      artist: "The Weeknd ft. Rosalía",
      duration: 200,
    },
    candidate: {
      title: "Blinding Lights",
      artist: "The Weeknd",
      duration: 202,
    },
    expectAccepted: true,
  },
  {
    name: "remix versus original rejected",
    track: { title: "Shape of You", artist: "Ed Sheeran", duration: 234 },
    candidate: { title: "Shape of You (Major Lazer Remix)", artist: "Ed Sheeran", duration: 232 },
    expectAccepted: false,
    expectReasonPrefix: "version:",
  },
  {
    name: "simple (Remix) suffix rejected against original",
    track: { title: "Levitating", artist: "Dua Lipa", duration: 203 },
    candidate: { title: "Levitating (Remix)", artist: "Dua Lipa", duration: 203 },
    expectAccepted: false,
    expectReasonPrefix: "version:",
  },
  {
    name: "same title with a different artist rejected",
    track: { title: "Hello", artist: "Adele", duration: 295 },
    candidate: { title: "Hello", artist: "Lionel Richie", duration: 251 },
    expectAccepted: false,
    expectReasonPrefix: "artist",
  },
  {
    name: "same title with different artist rejected even with unknown duration",
    track: { title: "Photograph", artist: "Ed Sheeran", duration: 0 },
    candidate: { title: "Photograph", artist: "Nickelback", duration: 259 },
    expectAccepted: false,
    expectReasonPrefix: "artist",
  },
  {
    name: "live version beyond duration tolerance rejected",
    track: { title: "Hotel California", artist: "Eagles", duration: 391 },
    candidate: { title: "Hotel California (Live)", artist: "Eagles", duration: 455 },
    expectAccepted: false,
    expectReasonPrefix: "duration",
  },
  {
    name: "extended version beyond duration tolerance rejected",
    track: { title: "Blue Monday", artist: "New Order", duration: 250 },
    candidate: { title: "Blue Monday (Extended)", artist: "New Order", duration: 449 },
    expectAccepted: false,
    expectReasonPrefix: "duration",
  },
  {
    name: "unknown track duration accepted on strong title and artist match",
    track: { title: "Bohemian Rhapsody", artist: "Queen", duration: 0 },
    candidate: { title: "Bohemian Rhapsody", artist: "Queen", duration: 354 },
    expectAccepted: true,
  },
  {
    name: "unknown candidate duration accepted on strong title and artist match",
    track: { title: "Bohemian Rhapsody", artist: "Queen", duration: 354 },
    candidate: { title: "Bohemian Rhapsody", artist: "Queen", duration: 0 },
    expectAccepted: true,
  },
  {
    name: "accents and punctuation normalized",
    track: { title: "Café del Mar — Pt. 1!", artist: "Beyoncé", duration: 210 },
    candidate: { title: "Cafe del Mar Pt 1", artist: "Beyonce", duration: 213 },
    expectAccepted: true,
  },
  {
    name: "empty track title rejected",
    track: { title: "", artist: "Ed Sheeran", duration: 200 },
    candidate: { title: "Shape of You", artist: "Ed Sheeran", duration: 200 },
    expectAccepted: false,
    expectReasonPrefix: "empty_title",
  },
  {
    name: "empty candidate title rejected",
    track: { title: "Shape of You", artist: "Ed Sheeran", duration: 200 },
    candidate: { title: "   ", artist: "Ed Sheeran", duration: 200 },
    expectAccepted: false,
    expectReasonPrefix: "empty_title",
  },
  {
    name: "both empty strings rejected",
    track: { title: "", artist: "", duration: 0 },
    candidate: { title: "", artist: "", duration: 0 },
    expectAccepted: false,
    expectReasonPrefix: "empty_title",
  },
  {
    name: "non-Latin Cyrillic title matches",
    track: { title: "Белая ночь (Official Audio)", artist: "Виктор Салтыков", duration: 245 },
    candidate: { title: "Белая ночь", artist: "Виктор Салтыков", duration: 246 },
    expectAccepted: true,
  },
  {
    name: "non-Latin Japanese CJK title matches",
    track: { title: "千本桜 (Official Video)", artist: "黒うさP", duration: 243 },
    candidate: { title: "千本桜", artist: "黒うさP", duration: 244 },
    expectAccepted: true,
  },
  {
    name: "non-Latin Hindi Devanagari title matches",
    track: { title: "तुम ही हो", artist: "अरिजीत सिंह", duration: 262 },
    candidate: { title: "तुम ही हो", artist: "अरिजीत सिंह", duration: 261 },
    expectAccepted: true,
  },
  {
    name: "non-Latin mismatched title rejected",
    track: { title: "千本桜", artist: "黒うさP", duration: 243 },
    candidate: { title: "紅蓮華", artist: "LiSA", duration: 237 },
    expectAccepted: false,
    expectReasonPrefix: "title",
  },
];

async function runLive(): Promise<void> {
  group("--live iTunesSource.resolvePreviewFor");
  const itunes = new iTunesSource();

  const goodTrack: Track = {
    id: "yt:JGwWNGJdvx8",
    source: "youtube",
    videoId: "JGwWNGJdvx8",
    title: "Shape of You (Official Music Video)",
    artist: "Ed Sheeran",
    duration: 234,
    artwork: "",
  };

  try {
    const res = await itunes.resolvePreviewFor(goodTrack);
    check(
      "live: correct pair returns proxied preview URL",
      res.url.startsWith("/api/proxy?") && res.format === "audio/x-m4a",
      `got url=${res.url.slice(0, 40)}`,
    );
  } catch (err) {
    const se = err as Partial<ServiceError>;
    if (se?.code === "NETWORK_FAILURE") {
      console.log("    (offline or network unreachable — skipping live checks cleanly)");
      return;
    }
    check("live: correct pair should resolve", false, String(se?.message ?? err));
  }

  const mismatchedTrack: Track = {
    id: "yt:mismatch01",
    source: "youtube",
    videoId: "mismatch01",
    title: "Bohemian Rhapsody",
    artist: "Taylor Swift",
    duration: 90,
    artwork: "",
  };

  let rejected = false;
  try {
    await itunes.resolvePreviewFor(mismatchedTrack);
  } catch (err) {
    const se = err as Partial<ServiceError>;
    if (se?.code === "NETWORK_FAILURE") {
      console.log("    (offline during mismatched check — skipping cleanly)");
      return;
    }
    rejected = se?.code === "NO_PREVIEW";
  }
  check("live: mismatched pair is rejected with NO_PREVIEW", rejected);
}

async function main(): Promise<void> {
  console.log("Sonic QA — fallback candidate matching\n======================================");

  group("normalization & similarity primitives");
  check("empty similarity is 0", tokenSimilarity("", "") === 0);
  check(
    "diacritics normalized",
    normalizeMatchTitle("Beyoncé — Déjà Vu") === "beyonce deja vu",
  );
  check(
    "artist channel suffix stripped",
    normalizeMatchArtist("Ed Sheeran - Topic") === "ed sheeran",
  );
  check("duration tolerance floor is 8s", durationToleranceSec(60) === 8);
  check("duration tolerance 6% above 134s", Math.abs(durationToleranceSec(300) - 18) < 0.01);

  group("table-driven scoreCandidate cases");
  for (const c of CASES) {
    const decision = scoreCandidate(c.track, c.candidate);
    const ok = decision.accepted === c.expectAccepted;
    check(
      c.name,
      ok,
      `accepted=${decision.accepted} score=${decision.score} reasons=${JSON.stringify(decision.reasons)}`,
    );
    if (!c.expectAccepted && c.expectReasonPrefix) {
      check(
        `${c.name} (reason)`,
        decision.reasons.some((r) => r.startsWith(c.expectReasonPrefix!)),
        `reasons=${JSON.stringify(decision.reasons)}`,
      );
    }
  }

  group("candidate selection with duration disambiguation");
  const picked = pickBestScoredCandidate(
    "itunes",
    { title: "Blinding Lights", artist: "The Weeknd", duration: 200 },
    [
      { id: "remix", title: "Blinding Lights (Chromatics Remix)", artist: "The Weeknd", duration: 202 },
      { id: "live", title: "Blinding Lights (Live)", artist: "The Weeknd", duration: 260 },
      { id: "orig", title: "Blinding Lights", artist: "The Weeknd", duration: 201 },
    ],
    (item) => item,
  );
  check("picks original matching duration over remix/live", picked?.item.id === "orig");

  if (process.argv.includes("--live")) {
    await runLive();
  }

  const total = passed + failures.length;
  console.log(`\n${passed}/${total} passed`);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}):`);
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log("all green");
  }
}

main().catch((err) => {
  console.error("\nqa-match crashed:", err);
  process.exitCode = 1;
});
