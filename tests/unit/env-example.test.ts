import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { LRCLIB_DEFAULT_BASE, normalizeLrclibBase } from "@/lib/server/lrclibConfig";

function walkFiles(dirPath: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx|mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe(".env.example completeness", () => {
  it("documents every env var referenced across src/ and scripts/ (excluding system NODE_ENV)", () => {
    const root = process.cwd();
    const envExamplePath = path.join(root, ".env.example");
    assert.ok(fs.existsSync(envExamplePath), ".env.example must exist");
    const envText = fs.readFileSync(envExamplePath, "utf8");

    const documented = new Set<string>();
    for (const line of envText.split(/\r?\n/)) {
      const m = /^#?\s*([A-Z][A-Z0-9_]{2,})\s*=/.exec(line.trim());
      if (m) documented.add(m[1]);
    }

    const SYSTEM_ENV_VARS = new Set(["NODE_ENV", "PATH", "PATHEXT"]);
    const used = new Set<string>(["SONIC_ALLOWED_HOSTS", "SONIC_PROXY_TEST_ORIGINS"]);
    for (const dir of [path.join(root, "src"), path.join(root, "scripts")]) {
      for (const file of walkFiles(dir)) {
        const text = fs.readFileSync(file, "utf8");
        for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
          if (!SYSTEM_ENV_VARS.has(match[1])) {
            used.add(match[1]);
          }
        }
      }
    }

    const missing = [...used].filter((name) => !documented.has(name)).sort();
    assert.deepEqual(missing, [], `Missing env vars in .env.example: ${missing.join(", ")}`);
  });

  it("documents a working LRCLIB_API_BASE sample value", () => {
    const envExamplePath = path.join(process.cwd(), ".env.example");
    const envText = fs.readFileSync(envExamplePath, "utf8");
    const sampleLine = envText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^#?\s*LRCLIB_API_BASE\s*=/.test(l));
    assert.ok(sampleLine, ".env.example must contain an LRCLIB_API_BASE sample line");
    const value = sampleLine.replace(/^#?\s*LRCLIB_API_BASE\s*=\s*/, "").trim();
    assert.equal(normalizeLrclibBase(value), LRCLIB_DEFAULT_BASE);
  });
});
