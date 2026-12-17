/**
 * Unified offline + optional `--live` test runner for Sonic.
 *
 * Offline (`npm test`):
 *   - Runs all `tests/unit/*.test.ts` via `node --import tsx --test`
 *     (adding `--experimental-test-coverage` when `--coverage` is passed).
 *   - Runs every offline `scripts/qa-*.ts` file via `node --import tsx`.
 *
 * Live (`npm run test:live [baseUrl]` or `node scripts/run-tests.mjs --live [baseUrl]`):
 *   - Runs all offline suites first, then executes server-dependent `.mjs` suites
 *     (`qa-proxy.mjs`, `qa-security.mjs`, `qa-quality.mjs`, `qa-manifest.mjs`)
 *     that exist in `scripts/`.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = process.cwd();
const args = process.argv.slice(2);
const live = args.includes("--live");
const withCoverage = args.includes("--coverage");
const urlArg = args.find((a) => !a.startsWith("-"));
const baseUrl = (urlArg ?? "http://localhost:3000").replace(/\/+$/, "");

function listSortedFiles(dirRel, predicate) {
  const full = path.join(ROOT, dirRel);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full, { withFileTypes: true })
    .filter((d) => d.isFile() && predicate(d.name))
    .map((d) => path.join(dirRel, d.name).replace(/\\/g, "/"))
    .sort();
}

function runProcess(execArgs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(process.execPath, execArgs, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d.toString();
    });
    child.stderr.on("data", (d) => {
      output += d.toString();
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, ms: Date.now() - start, output });
    });
  });
}

async function main() {
  const startAll = Date.now();
  const unitFiles = listSortedFiles("tests/unit", (n) => n.endsWith(".test.ts"));
  const qaFiles = listSortedFiles(
    "scripts",
    (n) => n.startsWith("qa-") && n.endsWith(".ts")
  );

  let passed = 0;
  let failed = 0;

  if (unitFiles.length > 0) {
    const nodeArgs = ["--import", "tsx", "--test"];
    if (withCoverage) nodeArgs.push("--experimental-test-coverage");
    nodeArgs.push(...unitFiles);
    const res = await runProcess(nodeArgs);
    const ok = res.code === 0;
    console.log(
      `${ok ? "PASS" : "FAIL"} unit suite (${unitFiles.length} files, ${res.ms}ms)`
    );
    if (withCoverage || !ok) {
      console.log(res.output.trimEnd());
    }
    if (ok) passed += 1;
    else failed += 1;
  }

  for (const script of qaFiles) {
    const res = await runProcess(["--import", "tsx", script]);
    const ok = res.code === 0;
    console.log(`${ok ? "PASS" : "FAIL"} ${script} (${res.ms}ms)`);
    if (!ok) {
      console.log(res.output.trimEnd());
      failed += 1;
    } else {
      passed += 1;
    }
  }

  if (live) {
    const liveCandidates = [
      "scripts/qa-proxy.mjs",
      "scripts/qa-quality.mjs",
      "scripts/qa-manifest.mjs",
      "scripts/qa-search-quality.mjs",
      // Security burst test runs last because it deliberately drains the /api/stream token bucket.
      "scripts/qa-security.mjs",
    ];
    for (const script of liveCandidates) {
      if (!fs.existsSync(path.join(ROOT, script))) continue;
      const res = await runProcess([script, baseUrl]);
      const ok = res.code === 0;
      console.log(`${ok ? "PASS" : "FAIL"} ${script} (${res.ms}ms)`);
      if (!ok) {
        console.log(res.output.trimEnd());
        failed += 1;
      } else {
        passed += 1;
      }
    }
  }

  console.log(
    `\nSummary: ${passed} passed, ${failed} failed in ${Date.now() - startAll}ms`
  );
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
