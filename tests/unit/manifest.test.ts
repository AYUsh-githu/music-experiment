import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import manifest from "@/app/manifest";
import { THEME_COLOR } from "@/lib/client/theme";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `PNG too small: ${filePath}`);
  assert.equal(buf.subarray(0, 8).equals(PNG_MAGIC), true, `Bad PNG magic: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `Missing IHDR: ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe("Web App Manifest & PNG icons", () => {
  it("exposes valid standalone manifest aligned with THEME_COLOR.dark", () => {
    const m = manifest();
    assert.equal(m.short_name, "Sonic");
    assert.equal(m.start_url, "/");
    assert.equal(m.display, "standalone");
    assert.equal(m.background_color, THEME_COLOR.dark);
    assert.equal(m.theme_color, THEME_COLOR.dark);

    const icons = m.icons ?? [];
    assert.equal(icons.length, 3);
    assert.ok(icons.some((i) => i.sizes === "192x192" && i.purpose === "any"));
    assert.ok(icons.some((i) => i.sizes === "512x512" && i.purpose === "any"));
    assert.ok(icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable"));
  });

  it("matches every declared PNG + apple-touch-icon dimensions in public/icons", () => {
    const publicDir = path.join(process.cwd(), "public");
    const m = manifest();
    for (const icon of m.icons ?? []) {
      const diskPath = path.join(publicDir, icon.src.replace(/^\//, ""));
      const dims = readPngDimensions(diskPath);
      assert.equal(`${dims.width}x${dims.height}`, icon.sizes);
    }

    const appleDims = readPngDimensions(path.join(publicDir, "icons", "apple-touch-icon.png"));
    assert.deepEqual(appleDims, { width: 180, height: 180 });
  });
});
