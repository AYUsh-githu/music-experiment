/**
 * qa-search-quality.mjs — Live verification for Task 4 song quality filter &
 * channel normalization across /api/search, /api/related, and /api/trending.
 *
 * Usage: node scripts/qa-search-quality.mjs [baseUrl]
 */
import assert from "node:assert/strict";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");

const TASK0_BEFORE = {
  "The Weeknd": { gt900: 1, eq0: 1, count: 20 },
  "Blinding Lights": { gt900: 2, eq0: 0, count: 17 },
  "Ed Sheeran": { gt900: 0, eq0: 0, count: 20 },
  trending: { gt900: 1, eq0: 0, count: 14 },
};

function checkArtistClean(artist, label) {
  assert.equal(/\s-\sTopic$/i.test(artist), false, `${label}: artist still ends with - Topic (${artist})`);
  assert.equal(/vevo$/i.test(artist), false, `${label}: artist still ends with VEVO (${artist})`);
}

async function fetchJson(path) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}${path}`);
  const ms = Date.now() - t0;
  const json = await res.json();
  return { status: res.status, ms, json };
}

async function main() {
  console.log(`Sonic QA — search quality filter (base=${BASE})`);
  console.log("====================================================\n");

  const tableRows = [];
  const strictQueries = [
    "The Weeknd",
    "Blinding Lights",
    "Ed Sheeran",
    "Queen Bohemian Rhapsody",
  ];

  for (const q of strictQueries) {
    const { status, ms, json } = await fetchJson(`/api/search?q=${encodeURIComponent(q)}&limit=20`);
    assert.equal(status, 200, `search "${q}" expected 200, got ${status}`);
    const results = json?.results ?? [];
    assert.ok(results.length >= 5, `search "${q}" expected >= 5 rows, got ${results.length}`);

    let gt900 = 0;
    let eq0 = 0;
    for (const t of results) {
      if (t.duration > 900) gt900 += 1;
      if (t.duration === 0) eq0 += 1;
      assert.ok(
        t.duration >= 30 && t.duration <= 900,
        `search "${q}" track "${t.title}" duration=${t.duration}s outside [30, 900]`,
      );
      checkArtistClean(t.artist, `search "${q}"`);
    }

    const before = TASK0_BEFORE[q];
    tableRows.push({
      surface: `search: ${q}`,
      beforeGt900: before ? before.gt900 : "-",
      afterGt900: gt900,
      beforeEq0: before ? before.eq0 : "-",
      afterEq0: eq0,
      count: results.length,
      ms,
    });
  }

  // Relaxed long-form intent queries: must return >= 1 row and allow > 900s.
  for (const rq of ["lofi mix", "the weeknd full album"]) {
    const { status, ms, json } = await fetchJson(`/api/search?q=${encodeURIComponent(rq)}&limit=20`);
    assert.equal(status, 200, `relaxed search "${rq}" expected 200`);
    const results = json?.results ?? [];
    assert.ok(results.length >= 1, `relaxed search "${rq}" expected >= 1 row`);
    for (const t of results) {
      assert.ok(t.duration >= 30, `relaxed search "${rq}" track "${t.title}" had short/live dur=${t.duration}`);
      checkArtistClean(t.artist, `relaxed "${rq}"`);
    }
    tableRows.push({
      surface: `relaxed: ${rq}`,
      beforeGt900: "-",
      afterGt900: results.filter((t) => t.duration > 900).length,
      beforeEq0: "-",
      afterEq0: 0,
      count: results.length,
      ms,
    });
  }

  // Related
  const rel = await fetchJson(
    `/api/related?videoId=dQw4w9WgXcQ&title=${encodeURIComponent("Never Gonna Give You Up")}&artist=${encodeURIComponent("Rick Astley")}`,
  );
  assert.equal(rel.status, 200, `/api/related expected 200, got ${rel.status}`);
  const relRows = rel.json?.results ?? [];
  assert.ok(relRows.length >= 5, `/api/related expected >= 5 rows, got ${relRows.length}`);
  for (const t of relRows) {
    assert.ok(
      t.duration >= 30 && t.duration <= 900,
      `related track "${t.title}" duration=${t.duration}s outside [30, 900]`,
    );
    checkArtistClean(t.artist, "related");
  }
  tableRows.push({
    surface: "related: dQw4w9WgXcQ",
    beforeGt900: "-",
    afterGt900: 0,
    beforeEq0: "-",
    afterEq0: 0,
    count: relRows.length,
    ms: rel.ms,
  });

  // Trending
  const tr = await fetchJson("/api/trending?limit=14");
  assert.equal(tr.status, 200, `/api/trending expected 200, got ${tr.status}`);
  const trRows = tr.json?.results ?? [];
  assert.ok(trRows.length >= 5, `/api/trending expected >= 5 rows, got ${trRows.length}`);
  for (const t of trRows) {
    assert.ok(
      t.duration >= 30 && t.duration <= 900,
      `trending track "${t.title}" duration=${t.duration}s outside [30, 900]`,
    );
    checkArtistClean(t.artist, "trending");
  }
  tableRows.push({
    surface: "trending (limit=14)",
    beforeGt900: TASK0_BEFORE.trending.gt900,
    afterGt900: 0,
    beforeEq0: TASK0_BEFORE.trending.eq0,
    afterEq0: 0,
    count: trRows.length,
    ms: tr.ms,
  });

  console.table(tableRows);
  console.log("PASS qa-search-quality");
}

main().catch((err) => {
  console.error("FAIL:", err?.message ?? err);
  process.exitCode = 1;
});
