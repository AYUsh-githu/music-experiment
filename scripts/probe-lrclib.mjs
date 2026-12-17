/**
 * Diagnostic script (NOT part of the automated test suite): probes the live
 * LRCLIB HTTP contract to verify required/optional parameters and 4xx status
 * semantics across `/api/get` and `/api/search`.
 *
 * Never prints lyric text. Sends at most 12 requests spaced >= 300ms apart.
 *
 * Usage: node scripts/probe-lrclib.mjs
 */

const BASE = "https://lrclib.net/api";
const HEADERS = {
  "User-Agent": "Sonic/0.1.0 (https://github.com/local/sonic; contract-probe)",
  "Lrclib-Client": "Sonic/0.1.0",
  Accept: "application/json",
};

const COMP_TITLE_CLEAN = "12 Songs Full Album";
const COMP_ARTIST_CLEAN = "The Weeknd";

const PROBES = [
  {
    name: "1. known get (all params)",
    endpoint: "/get",
    params: {
      track_name: "Blinding Lights",
      artist_name: "The Weeknd",
      album_name: "After Hours",
      duration: "200",
    },
  },
  {
    name: "2. known get (no album)",
    endpoint: "/get",
    params: {
      track_name: "Blinding Lights",
      artist_name: "The Weeknd",
      duration: "200",
    },
  },
  {
    name: "3. known get (no duration)",
    endpoint: "/get",
    params: {
      track_name: "Blinding Lights",
      artist_name: "The Weeknd",
      album_name: "After Hours",
    },
  },
  {
    name: "4. known get (track+artist only)",
    endpoint: "/get",
    params: {
      track_name: "Blinding Lights",
      artist_name: "The Weeknd",
    },
  },
  {
    name: "5a. compilation get (raw app + dur)",
    endpoint: "/get",
    params: {
      track_name: "The Weeknd - 12 Songs Full Album",
      artist_name: "Alolofi Mohammed",
      duration: "3830",
    },
  },
  {
    name: "5b. compilation get (clean + dur)",
    endpoint: "/get",
    params: {
      track_name: COMP_TITLE_CLEAN,
      artist_name: COMP_ARTIST_CLEAN,
      duration: "3830",
    },
  },
  {
    name: "5c. compilation get (no dur)",
    endpoint: "/get",
    params: {
      track_name: "The Weeknd - 12 Songs Full Album",
      artist_name: "Alolofi Mohammed",
    },
  },
  {
    name: "6a. compilation search (track+artist)",
    endpoint: "/search",
    params: {
      track_name: "The Weeknd - 12 Songs Full Album",
      artist_name: "Alolofi Mohammed",
    },
  },
  {
    name: "6b. compilation search (q only)",
    endpoint: "/search",
    params: {
      q: "The Weeknd - 12 Songs Full Album Alolofi Mohammed",
    },
  },
  {
    name: "7a. nonsense get (with dur)",
    endpoint: "/get",
    params: {
      track_name: "ZzzNonsenseTrack98765",
      artist_name: "NoSuchArtistXYZ",
      duration: "200",
    },
  },
  {
    name: "7b. nonsense get (no dur)",
    endpoint: "/get",
    params: {
      track_name: "ZzzNonsenseTrack98765",
      artist_name: "NoSuchArtistXYZ",
    },
  },
];

async function main() {
  if (PROBES.length > 12) {
    throw new Error(`Too many probes (${PROBES.length} > 12)`);
  }

  const rows = [];
  for (let i = 0; i < PROBES.length; i += 1) {
    if (i > 0) await new Promise((r) => setTimeout(r, 320));
    const p = PROBES[i];
    const url = new URL(`${BASE}${p.endpoint}`);
    for (const [k, v] of Object.entries(p.params)) {
      url.searchParams.set(k, v);
    }

    const res = await fetch(url.toString(), {
      headers: HEADERS,
      signal: AbortSignal.timeout(10_000),
    });

    let errName = "";
    let errMessage = "";
    let summary = "";

    const rawText = await res.text().catch(() => "");
    try {
      const json = JSON.parse(rawText);
      if (Array.isArray(json)) {
        summary = `array(${json.length})`;
      } else if (json && typeof json === "object") {
        if (typeof json.error === "string") errName = json.error;
        else if (typeof json.name === "string") errName = json.name;
        if (typeof json.message === "string") errMessage = json.message.slice(0, 120);
        if (res.ok && (json.id || json.trackName)) {
          summary = `hit(id=${json.id ?? "?"})`;
        }
      }
    } catch {
      if (!res.ok) errMessage = rawText.slice(0, 120);
    }

    rows.push({
      case: p.name,
      endpoint: p.endpoint,
      paramNames: Object.keys(p.params).join(","),
      status: res.status,
      errorName: errName || "-",
      errorMessage: errMessage || summary || "-",
    });
  }

  console.log("\n=== LRCLIB Live Contract Probe ===");
  console.table(rows);
}

main().catch((err) => {
  console.error("probe-lrclib failed:", err);
  process.exitCode = 1;
});
