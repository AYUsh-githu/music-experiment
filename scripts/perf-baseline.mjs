/**
 * perf-baseline.mjs — Server performance & duplication baseline for Sonic Phase 2.
 *
 * Usage:
 *   node scripts/perf-baseline.mjs [baseUrl]
 *
 * Against a running `npm run dev` (default http://localhost:3000), measures:
 *   a. /api/trending?limit=14 (cold + 3 repeats: median & max ms)
 *   b. /api/search?limit=20 for 3 distinct queries (cold + repeat: median & max ms)
 *   c. 6 concurrent /api/stream requests for 1 fresh videoId (ytdlpSpawns &
 *      streamInflightJoins deltas from /api/health, plus HTTP 200 count)
 */
const BASE = (process.argv[2] ?? "http://localhost:3000").replace(/\/+$/, "");

const SEARCH_QUERIES = [
  "dua lipa levitating",
  "the weeknd starboy",
  "daft punk get lucky",
];

function stats(values) {
  if (values.length === 0) return { median: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return { median, max: sorted[sorted.length - 1] };
}

async function timedJson(url) {
  const t0 = Date.now();
  const res = await fetch(url);
  const ms = Date.now() - t0;
  const body = await res.json().catch(() => null);
  return {
    status: res.status,
    ms,
    xCache: res.headers.get("x-cache") ?? "-",
    body,
  };
}

async function readHealthPerf() {
  const res = await timedJson(`${BASE}/api/health`);
  if (res.status !== 200 || !res.body?.ok) {
    throw new Error(`/api/health failed: ${res.status}`);
  }
  return res.body.perf ?? {};
}

async function main() {
  console.log(`=== Sonic Server Perf Baseline (${BASE}) ===`);

  // Warm-up health check
  await readHealthPerf();

  // (a) /api/trending?limit=14: cold + 3 repeats
  const trendingCold = await timedJson(`${BASE}/api/trending?limit=14`);
  const trendingRepeats = [];
  for (let i = 0; i < 3; i++) {
    trendingRepeats.push(await timedJson(`${BASE}/api/trending?limit=14`));
  }
  const trendingRepStats = stats(trendingRepeats.map((r) => r.ms));

  // (b) /api/search?limit=20 for 3 queries: cold + repeat
  const searchColdRuns = [];
  const searchRepeatRuns = [];
  let freshTrack = null;

  for (const q of SEARCH_QUERIES) {
    const url = `${BASE}/api/search?q=${encodeURIComponent(q)}&limit=20`;
    const cold = await timedJson(url);
    searchColdRuns.push(cold);
    if (!freshTrack && cold.body?.ok && Array.isArray(cold.body.results)) {
      freshTrack = cold.body.results[0] ?? null;
    }
    const rep = await timedJson(url);
    searchRepeatRuns.push(rep);
  }

  const searchColdStats = stats(searchColdRuns.map((r) => r.ms));
  const searchRepStats = stats(searchRepeatRuns.map((r) => r.ms));

  const coldMatchedCounts = searchColdRuns.map((r) => {
    const list = r.body?.results ?? [];
    const matched = list.filter((t) => t?.matched === true).length;
    return `${matched}/${list.length}`;
  });

  // (c) In-flight duplication: 6 concurrent /api/stream for 1 fresh videoId
  if (!freshTrack?.videoId) {
    throw new Error("Could not pick a fresh videoId from search results");
  }
  const beforePerf = await readHealthPerf();
  const streamUrl =
    `${BASE}/api/stream?videoId=${encodeURIComponent(freshTrack.videoId)}` +
    `&title=${encodeURIComponent(freshTrack.title ?? "")}` +
    `&artist=${encodeURIComponent(freshTrack.artist ?? "")}` +
    `&duration=${encodeURIComponent(String(freshTrack.duration ?? 0))}`;

  const dupT0 = Date.now();
  const concurrent = await Promise.all(
    Array.from({ length: 6 }, () => timedJson(streamUrl)),
  );
  const dupWallMs = Date.now() - dupT0;
  const afterPerf = await readHealthPerf();

  const okResponses = concurrent.filter((r) => r.status === 200 && r.body?.ok);
  const uniqueUrls = new Set(
    okResponses.map((r) => r.body?.track?.streamUrl).filter(Boolean),
  );
  const spawnsDelta = (afterPerf.ytdlpSpawns ?? 0) - (beforePerf.ytdlpSpawns ?? 0);
  const joinsDelta =
    (afterPerf.streamInflightJoins ?? 0) - (beforePerf.streamInflightJoins ?? 0);

  console.log("\nMetric                              | Median ms | Max ms | Detail");
  console.log("------------------------------------+-----------+--------+-----------------------------------------");
  console.log(
    `${"/api/trending?limit=14 (cold)".padEnd(35)} | ${String(trendingCold.ms).padStart(9)} | ${String(trendingCold.ms).padStart(6)} | status=${trendingCold.status} x-cache=${trendingCold.xCache} count=${trendingCold.body?.results?.length ?? 0}`,
  );
  console.log(
    `${"/api/trending?limit=14 (repeat x3)".padEnd(35)} | ${String(trendingRepStats.median).padStart(9)} | ${String(trendingRepStats.max).padStart(6)} | x-cache=${trendingRepeats.map((r) => r.xCache).join(",")}`,
  );
  console.log(
    `${"/api/search?limit=20 (cold x3)".padEnd(35)} | ${String(searchColdStats.median).padStart(9)} | ${String(searchColdStats.max).padStart(6)} | runs=${searchColdRuns.map((r) => r.ms).join(",")}ms matched=${coldMatchedCounts.join(",")}`,
  );
  console.log(
    `${"/api/search?limit=20 (repeat x3)".padEnd(35)} | ${String(searchRepStats.median).padStart(9)} | ${String(searchRepStats.max).padStart(6)} | runs=${searchRepeatRuns.map((r) => r.ms).join(",")}ms x-cache=${searchRepeatRuns.map((r) => r.xCache).join(",")}`,
  );
  console.log(
    `${"6x concurrent /api/stream".padEnd(35)} | ${String(dupWallMs).padStart(9)} | ${String(Math.max(...concurrent.map((r) => r.ms))).padStart(6)} | 200s=${okResponses.length}/6 sameUrl=${uniqueUrls.size === 1} ytdlpSpawns=+${spawnsDelta} joins=+${joinsDelta}`,
  );
  console.log("------------------------------------+-----------+--------+-----------------------------------------");
  console.log("Perf counters:", JSON.stringify(afterPerf));
}

main().catch((err) => {
  console.error("perf-baseline failed:", err);
  process.exitCode = 1;
});
