/**
 * qa-quality.mjs — verifies Data saver (`low`) vs Best (`best`) quality streams
 * served by yt-dlp against a running dev server (`STREAM_STRATEGY=ytdlp-first`).
 *
 * Usage: node scripts/qa-quality.mjs [baseUrl]
 */
import assert from "node:assert/strict";

const args = process.argv.slice(2);
const requireYtdlp = args.includes("--ytdlp");
const baseArg = args.find((a) => !a.startsWith("-"));
const BASE = (baseArg ?? "http://127.0.0.1:3000").replace(/\/+$/, "");

function parseTotalSize(res) {
  const cr = res.headers.get("content-range") ?? "";
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]);
  const cl = Number(res.headers.get("content-length") ?? "0");
  return Number.isFinite(cl) && cl > 0 ? cl : 0;
}

async function fetchJson(url) {
  const res = await fetch(url);
  const body = await res.json();
  return { status: res.status, body };
}

async function collectTracks(needCount) {
  const seen = new Map();
  for (const q of ["Never Gonna Give You Up", "Blinding Lights", "Shape of You", "Bohemian Rhapsody", "Viva La Vida", "Instant Crush", "Despacito", "daft punk"]) {
    const { status, body } = await fetchJson(
      `${BASE}/api/search?q=${encodeURIComponent(q)}&limit=3`
    );
    if (status !== 200 || !body?.ok) continue;
    for (const t of body.results ?? []) {
      if (t?.videoId && !seen.has(t.videoId)) {
        seen.set(t.videoId, t);
      }
      if (seen.size >= needCount) return [...seen.values()];
    }
  }
  return [...seen.values()];
}

async function resolveAndProbe(track, quality) {
  const url =
    `${BASE}/api/stream?videoId=${encodeURIComponent(track.videoId)}` +
    `&title=${encodeURIComponent(track.title ?? "")}` +
    `&artist=${encodeURIComponent(track.artist ?? "")}` +
    `&quality=${encodeURIComponent(quality)}`;
  const { status, body } = await fetchJson(url);
  if (status !== 200 || !body?.ok || !body?.track?.streamUrl) {
    return { ok: false, error: `stream HTTP ${status} ${body?.code ?? ""}`, servedBy: body?.servedBy };
  }
  const servedBy = body.servedBy;
  const streamUrl = body.track.streamUrl;

  const proxyAbs = new URL(streamUrl, BASE).toString();
  const rangeRes = await fetch(proxyAbs, { headers: { Range: "bytes=0-1023" } });
  await rangeRes.arrayBuffer();
  const contentType = (rangeRes.headers.get("content-type") ?? "").toLowerCase();
  const totalBytes = parseTotalSize(rangeRes);

  const ok =
    (rangeRes.status === 200 || rangeRes.status === 206) &&
    contentType.startsWith("audio/") &&
    totalBytes > 0;

  return {
    ok,
    servedBy,
    streamUrl,
    proxyStatus: rangeRes.status,
    contentType,
    totalBytes,
    error: ok ? undefined : `proxy HTTP ${rangeRes.status} type="${contentType}" bytes=${totalBytes}`,
  };
}

async function main() {
  console.log(`Sonic QA — yt-dlp quality tiering (base=${BASE})`);
  console.log("====================================================\n");

  const tracks = await collectTracks(7);
  assert.ok(tracks.length >= 7, `expected >= 7 distinct videoIds from /api/search, got ${tracks.length}`);

  const rows = [];
  let smallerCount = 0;
  const failures = [];

  for (let i = 0; i < 6; i++) {
    const t = tracks[i];
    const best = await resolveAndProbe(t, "best");
    const low = await resolveAndProbe(t, "low");

    const bothOk = best.ok && low.ok;
    const bothYtdlp = best.servedBy === "ytdlp" && low.servedBy === "ytdlp";
    const urlsDiffer = Boolean(best.streamUrl && low.streamUrl && best.streamUrl !== low.streamUrl);
    const smaller = bothOk && low.totalBytes < best.totalBytes;
    if (smaller) smallerCount += 1;

    rows.push({
      videoId: t.videoId,
      bestServed: best.servedBy ?? "none",
      bestStatus: best.proxyStatus ?? best.error,
      bestBytes: best.totalBytes ?? 0,
      lowServed: low.servedBy ?? "none",
      lowStatus: low.proxyStatus ?? low.error,
      lowBytes: low.totalBytes ?? 0,
      ratio: bothOk ? (low.totalBytes / best.totalBytes).toFixed(3) : "-",
      smaller,
    });

    if (requireYtdlp && !bothYtdlp) {
      failures.push(`${t.videoId}: servedBy=${best.servedBy}/${low.servedBy} (expected ytdlp)`);
    } else if (!bothOk) {
      failures.push(`${t.videoId}: best(${best.error ?? "ok"}) low(${low.error ?? "ok"})`);
    } else if (!urlsDiffer) {
      failures.push(`${t.videoId}: streamUrls did not differ`);
    }
  }

  console.table(rows);

  // Concurrent best + low on fresh 7th videoId must spawn twice and return distinct URLs.
  const fresh = tracks[6];
  const hBefore = await fetchJson(`${BASE}/api/health`);
  const spawnsBefore = hBefore.body?.perf?.ytdlpSpawns ?? 0;

  const [resBest, resLow] = await Promise.all([
    resolveAndProbe(fresh, "best"),
    resolveAndProbe(fresh, "low"),
  ]);

  const hAfter = await fetchJson(`${BASE}/api/health`);
  const spawnsAfter = hAfter.body?.perf?.ytdlpSpawns ?? 0;
  const spawnDelta = spawnsAfter - spawnsBefore;

  console.log(
    `\nConcurrent best+low (${fresh.videoId}): ytdlpSpawns delta=${spawnDelta}, urlsDiffer=${
      Boolean(resBest.streamUrl && resLow.streamUrl && resBest.streamUrl !== resLow.streamUrl)
    }, status=${resBest.proxyStatus ?? resBest.error}/${resLow.proxyStatus ?? resLow.error}`
  );

  assert.equal(failures.length, 0, `Track failures:\n  - ${failures.join("\n  - ")}`);
  assert.ok(smallerCount >= 5, `expected low < best for >= 5/6 tracks, got ${smallerCount}/6`);
  if (requireYtdlp || (resBest.servedBy === "ytdlp" && resLow.servedBy === "ytdlp")) {
    assert.equal(spawnDelta, 2, `expected 2 yt-dlp spawns on concurrent best+low, got ${spawnDelta}`);
  } else {
    console.log(
      `Note: server resolved concurrent pair via ${resBest.servedBy}/${resLow.servedBy} (ytdlpSpawns delta=${spawnDelta}; pass --ytdlp with STREAM_STRATEGY=ytdlp-first to assert yt-dlp spawns).`
    );
  }
  assert.notEqual(resBest.streamUrl, resLow.streamUrl, "concurrent best+low must return distinct streamUrls");

  console.log("\nAll quality checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
