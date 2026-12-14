/**
 * qa-manifest.mjs — Verifies /manifest.webmanifest, HTML link tags, PNG magic +
 * IHDR dimensions for every icon, apple-touch-icon, and absence of a service worker.
 *
 * Usage: node scripts/qa-manifest.mjs [baseUrl]
 */
import assert from "node:assert/strict";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertPngBytes(buf, expectedSize, label) {
  assert.ok(buf.length >= 24, `${label}: PNG too small (${buf.length})`);
  assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `${label}: bad PNG signature`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `${label}: missing IHDR`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.equal(`${width}x${height}`, expectedSize, `${label}: expected ${expectedSize}, got ${width}x${height}`);
}

async function main() {
  const htmlRes = await fetch(`${BASE}/`);
  assert.equal(htmlRes.status, 200, `GET / expected 200, got ${htmlRes.status}`);
  const html = await htmlRes.text();
  assert.ok(html.includes('rel="manifest"'), "root HTML missing <link rel=\"manifest\">");
  assert.ok(html.includes("apple-touch-icon"), "root HTML missing apple-touch-icon link");
  assert.equal(html.includes("serviceWorker.register"), false, "unexpected serviceWorker registration in HTML");

  const manRes = await fetch(`${BASE}/manifest.webmanifest`);
  assert.equal(manRes.status, 200, `GET /manifest.webmanifest expected 200, got ${manRes.status}`);
  const manifest = await manRes.json();
  assert.equal(manifest.short_name, "Sonic");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3, "manifest missing icons");

  for (const icon of manifest.icons) {
    const iconRes = await fetch(new URL(icon.src, BASE).toString());
    assert.equal(iconRes.status, 200, `${icon.src} expected 200, got ${iconRes.status}`);
    const ct = (iconRes.headers.get("content-type") ?? "").toLowerCase();
    assert.ok(ct.startsWith("image/png"), `${icon.src} expected image/png, got ${ct}`);
    const buf = Buffer.from(await iconRes.arrayBuffer());
    assertPngBytes(buf, icon.sizes, icon.src);
  }

  const appleRes = await fetch(`${BASE}/icons/apple-touch-icon.png`);
  assert.equal(appleRes.status, 200, `apple-touch-icon expected 200, got ${appleRes.status}`);
  assertPngBytes(Buffer.from(await appleRes.arrayBuffer()), "180x180", "apple-touch-icon.png");

  console.log(`PASS qa-manifest: manifest.webmanifest + ${manifest.icons.length} icons + 180x180 apple-touch-icon verified`);
}

main().catch((err) => {
  console.error("FAIL:", err?.message ?? err);
  process.exitCode = 1;
});
