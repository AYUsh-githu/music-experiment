/**
 * bench-sources.ts — Sequential benchmark comparing YtDlpSource vs YouTubeSource
 * across >=15 distinct runtime-searched videoIds, verifying real audio delivery
 * through the running server's /api/proxy (`Range: bytes=0-65535`).
 *
 * Usage:
 *   npx tsx scripts/bench-sources.ts [baseUrl]
 *   npx tsx scripts/bench-sources.ts [baseUrl] --ttfb   (cold end-to-end /api/stream + /api/proxy TTFB)
 */
import { execFileSync } from "node:child_process";
import { resolveYtDlpBinary } from "../src/lib/server/spawn";
import { YtDlpSource } from "../src/lib/server/sources/YtDlpSource";
import { YouTubeSource } from "../src/lib/server/sources/YouTubeSource";
import type { SearchResponse, Track } from "../src/lib/types";

const args = process.argv.slice(2);
const BASE = (args.find((a) => !a.startsWith("--")) ?? "http://localhost:3000").replace(/\/+$/, "");
const TTFB_MODE = args.includes("--ttfb");

const QUERIES = [
  "dua lipa levitating",
  "the weeknd starboy",
  "coldplay viva la vida",
  "bruno mars locked out of heaven",
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(times: number[]) {
  if (times.length === 0) return { median: 0, p90: 0, max: 0 };
  const sorted = [...times].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return {
    median,
    p90: percentile(sorted, 90),
    max: sorted[sorted.length - 1],
  };
}

async function verifyProxyAudio(proxyPath: string): Promise<{ ok: boolean; status: number; bytes: number; contentType: string }> {
  if (!proxyPath || !proxyPath.startsWith("/api/proxy")) {
    return { ok: false, status: 0, bytes: 0, contentType: "" };
  }
  const res = await fetch(`${BASE}${proxyPath}`, {
    headers: { Range: "bytes=0-65535" },
  });
  const ct = res.headers.get("content-type") ?? "";
  const buf = await res.arrayBuffer();
  const ok = (res.status === 200 || res.status === 206) && /^audio\//i.test(ct) && buf.byteLength > 0;
  return { ok, status: res.status, bytes: buf.byteLength, contentType: ct };
}

async function collectTracks(minCount = 15): Promise<Track[]> {
  const seen = new Set<string>();
  const collected: Track[] = [];
  for (const q of QUERIES) {
    const res = await fetch(`${BASE}/api/search?q=${encodeURIComponent(q)}&limit=8`);
    const body = (await res.json().catch(() => null)) as SearchResponse | null;
    if (!body?.ok) continue;
    for (const t of body.results) {
      if (!t.videoId || seen.has(t.videoId)) continue;
      seen.add(t.videoId);
      collected.push(t);
      if (collected.length >= minCount) return collected;
    }
  }
  return collected;
}

async function runTtfb(tracks: Track[]): Promise<void> {
  console.log(`\n=== Cold /api/stream + /api/proxy TTFB (${tracks.length} tracks, ${BASE}) ===`);
  const times: number[] = [];
  const bySource: Record<string, number> = {};
  let okCount = 0;

  for (const t of tracks) {
    const t0 = Date.now();
    try {
      const qs =
        `videoId=${encodeURIComponent(t.videoId)}` +
        `&title=${encodeURIComponent(t.title)}` +
        `&artist=${encodeURIComponent(t.artist)}` +
        `&duration=${encodeURIComponent(String(t.duration || 0))}`;
      const sRes = await fetch(`${BASE}/api/stream?${qs}`);
      const sJson = (await sRes.json().catch(() => null)) as {
        ok?: boolean;
        servedBy?: string;
        track?: { streamUrl?: string; isPreview?: boolean };
      } | null;
      if (!sRes.ok || !sJson?.ok || !sJson.track?.streamUrl) {
        console.log(`  [FAIL] ${t.videoId} stream=${sRes.status}`);
        continue;
      }
      const p = await verifyProxyAudio(sJson.track.streamUrl);
      const ms = Date.now() - t0;
      const src = sJson.servedBy ?? "unknown";
      bySource[src] = (bySource[src] ?? 0) + 1;
      if (p.ok) {
        okCount += 1;
        times.push(ms);
        console.log(`  [OK]   ${t.videoId} servedBy=${src} preview=${Boolean(sJson.track.isPreview)} ttfb=${ms}ms bytes=${p.bytes}`);
      } else {
        console.log(`  [FAIL] ${t.videoId} servedBy=${src} proxy=${p.status} ttfb=${ms}ms`);
      }
    } catch (err) {
      console.log(`  [ERR]  ${t.videoId} ${String(err)}`);
    }
  }

  const s = summarize(times);
  console.log(`\nTTFB Summary: ok=${okCount}/${tracks.length} (${((okCount / tracks.length) * 100).toFixed(1)}%) median=${s.median}ms p90=${s.p90}ms max=${s.max}ms bySource=${JSON.stringify(bySource)}`);
}

async function runEngineBench(tracks: Track[]): Promise<void> {
  // Cold yt-dlp --version startup cost
  const bin = resolveYtDlpBinary();
  const verT0 = Date.now();
  const version = execFileSync(bin, ["--version"], { encoding: "utf8", windowsHide: true }).trim();
  const verMs = Date.now() - verT0;
  console.log(`\nCold yt-dlp --version: ${version} (${verMs}ms)`);

  const ytdlp = new YtDlpSource();
  const youtube = new YouTubeSource();

  const ydTimes: number[] = [];
  const ytTimes: number[] = [];
  const ydOkIds = new Set<string>();
  const ytOkIds = new Set<string>();

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    const id = t.videoId;

    // 1) YtDlpSource
    let ydOk = false;
    let ydMs = 0;
    let ydProxy = 0;
    {
      const t0 = Date.now();
      try {
        const res = await ytdlp.getStream(id);
        ydMs = Date.now() - t0;
        if (res.url) {
          const p = await verifyProxyAudio(res.url);
          ydProxy = p.status;
          ydOk = p.ok;
        }
      } catch {
        ydMs = Date.now() - t0;
      }
      if (ydOk) {
        ydTimes.push(ydMs);
        ydOkIds.add(id);
      }
    }

    // 2) YouTubeSource
    let ytOk = false;
    let ytMs = 0;
    let ytProxy = 0;
    {
      const t0 = Date.now();
      try {
        const res = await youtube.getStream(id, { quality: "best" });
        ytMs = Date.now() - t0;
        if (res.url) {
          const p = await verifyProxyAudio(res.url);
          ytProxy = p.status;
          ytOk = p.ok;
        }
      } catch {
        ytMs = Date.now() - t0;
      }
      if (ytOk) {
        ytTimes.push(ytMs);
        ytOkIds.add(id);
      }
    }

    console.log(
      `[${String(i + 1).padStart(2, "0")}/${tracks.length}] ${id}  ytdlp=${ydOk ? "OK" : "FAIL"}(${ydMs}ms,http=${ydProxy})  youtube=${ytOk ? "OK" : "FAIL"}(${ytMs}ms,http=${ytProxy})`,
    );
  }

  let ytdlpOnly = 0;
  let youtubeOnly = 0;
  for (const t of tracks) {
    const a = ydOkIds.has(t.videoId);
    const b = ytOkIds.has(t.videoId);
    if (a && !b) ytdlpOnly += 1;
    if (b && !a) youtubeOnly += 1;
  }

  const ydStats = summarize(ydTimes);
  const ytStats = summarize(ytTimes);

  console.log("\nEngine   | Success       | Median ms | P90 ms | Max ms | Rescue (only this engine)");
  console.log("---------+---------------+-----------+--------+--------+--------------------------");
  console.log(
    `${"ytdlp".padEnd(8)} | ${`${ydOkIds.size}/${tracks.length} (${((ydOkIds.size / tracks.length) * 100).toFixed(1)}%)`.padEnd(13)} | ${String(ydStats.median).padStart(9)} | ${String(ydStats.p90).padStart(6)} | ${String(ydStats.max).padStart(6)} | ${ytdlpOnly}`,
  );
  console.log(
    `${"youtube".padEnd(8)} | ${`${ytOkIds.size}/${tracks.length} (${((ytOkIds.size / tracks.length) * 100).toFixed(1)}%)`.padEnd(13)} | ${String(ytStats.median).padStart(9)} | ${String(ytStats.p90).padStart(6)} | ${String(ytStats.max).padStart(6)} | ${youtubeOnly}`,
  );
}

async function main() {
  const tracks = await collectTracks(15);
  if (tracks.length < 15) {
    throw new Error(`Only collected ${tracks.length} distinct tracks (need >= 15)`);
  }
  console.log(`Collected ${tracks.length} distinct videoIds from ${BASE}/api/search`);
  if (TTFB_MODE) {
    await runTtfb(tracks);
  } else {
    await runEngineBench(tracks);
  }
}

main().catch((err) => {
  console.error("bench-sources failed:", err);
  process.exitCode = 1;
});
