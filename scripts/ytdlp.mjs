/**
 * yt-dlp diagnostics and checksum-verified atomic updater.
 *
 * Subcommands:
 *   node scripts/ytdlp.mjs doctor   — checks Node, binary version, git status,
 *                                     JS runtime status, and runs a live probe
 *                                     against jNQXAC9IVRw with classified cause.
 *   node scripts/ytdlp.mjs update   — downloads latest official yt-dlp release,
 *                                     verifies SHA-256 against SHA2-256SUMS,
 *                                     atomically swaps bin/yt-dlp[.exe], and
 *                                     re-verifies with doctor.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const TEST_VIDEO_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const RELEASES_BASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
const PROBE_TIMEOUT_MS = 45_000;

function exeName() {
  return process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
}

function repoBinaryPath() {
  return path.resolve(process.cwd(), "bin", exeName());
}

function resolveBinary() {
  const override = process.env.YTDLP_PATH?.trim();
  if (override) return override;
  const repoBin = repoBinaryPath();
  if (fs.existsSync(repoBin)) return repoBin;
  return "yt-dlp";
}

function getRuntimeFlags() {
  const raw = process.env.YTDLP_JS_RUNTIMES;
  const configured = raw && raw.trim().length > 0 ? raw.trim() : "node";
  if (configured.toLowerCase() === "none") {
    return { configured: "none", flags: ["--no-js-runtimes"] };
  }
  const runtimes = configured
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (runtimes.length === 0) {
    return { configured: "none", flags: ["--no-js-runtimes"] };
  }
  const flags = [];
  for (const rt of runtimes) {
    flags.push("--js-runtimes", rt);
  }
  return { configured, flags };
}

function execCapture(bin, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let timedOut = false;
    const child = execFile(
      bin,
      args,
      { maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (timedOut) return;
        const code =
          err && typeof err.code === "number"
            ? err.code
            : err
              ? null
              : 0;
        const spawnError =
          err && typeof err.code === "string" ? err.code : undefined;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          code,
          spawnError,
          timedOut: false,
          ms: Date.now() - start,
        });
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      resolve({
        stdout: "",
        stderr: "timed out",
        code: null,
        spawnError: undefined,
        timedOut: true,
        ms: Date.now() - start,
      });
    }, timeoutMs);
    child.on("close", () => clearTimeout(timer));
  });
}

function classifyOutput({ code, spawnError, timedOut, stdout, stderr }) {
  if (timedOut) return { cause: "timeout", detail: "yt-dlp timed out" };
  if (spawnError === "ENOENT") {
    return { cause: "binary_missing", detail: "yt-dlp binary not found (ENOENT)" };
  }
  if (spawnError === "EACCES" || spawnError === "EPERM") {
    return { cause: "binary_blocked", detail: `yt-dlp blocked (${spawnError})` };
  }
  if (spawnError) {
    return { cause: "unknown", detail: `spawn error: ${spawnError}` };
  }

  const urls = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^https:\/\//i.test(l));

  const combined = `${stderr}\n${stdout}`;
  const jsRuntimeWarning = /No supported JavaScript runtime could be found/i.test(combined);
  const jscSolved = /\[jsc:[^\]]+\]\s+Solving JS challenges/i.test(combined);
  const detectedRtMatch = combined.match(/\[debug\]\s+JS runtimes:\s*(.+)/i);
  const detectedRt = detectedRtMatch ? detectedRtMatch[1].trim() : "unknown";

  if (code === 0 && urls.length > 0) {
    return {
      cause: jsRuntimeWarning ? "js_runtime" : "ok",
      detail: jsRuntimeWarning
        ? "URL extracted via fallback, but JS runtime missing"
        : `1 https URL returned`,
      urlCount: urls.length,
      jsRuntimeWarning,
      jscSolved,
      detectedRt,
    };
  }

  let cause = "unknown";
  if (/Sign in to confirm you.?re not a bot|confirm you are not a bot|cookies/i.test(stderr)) {
    cause = "bot_check";
  } else if (/No supported JavaScript runtime|JS challenge/i.test(stderr)) {
    cause = "js_runtime";
  } else if (/Requested format is not available/i.test(stderr)) {
    cause = "format_unavailable";
  } else if (/Video unavailable|Private video|This video has been removed|age-restricted/i.test(stderr)) {
    cause = "video_unavailable";
  } else if (/Unable to download|NameResolutionError|getaddrinfo|timed out|Connection|Network|SSL/i.test(stderr)) {
    cause = "network";
  }

  const firstErrLine =
    stderr
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^ERROR:/i.test(l) || /^WARNING:/i.test(l)) ||
    stderr.split(/\r?\n/).find((l) => l.trim().length > 0) ||
    `exit code ${code}`;

  return {
    cause,
    detail: firstErrLine.replace(/https?:\/\/\S+/g, "<url>").slice(0, 160),
    urlCount: urls.length,
    jsRuntimeWarning,
    jscSolved,
    detectedRt,
  };
}

async function runDoctor() {
  const bin = resolveBinary();
  const displayBin = path.isAbsolute(bin)
    ? path.relative(process.cwd(), bin).replace(/\\/g, "/") || path.basename(bin)
    : bin;

  const verRes = await execCapture(bin, ["--version"], 10_000);
  const version = verRes.code === 0 ? verRes.stdout.trim() : `unavailable (${verRes.spawnError ?? verRes.code})`;

  const gitRes = await execCapture("git", ["status", "--short"], 10_000);
  const gitShort = gitRes.code === 0 ? gitRes.stdout.trim() || "(clean)" : "(unavailable)";

  const { configured, flags } = getRuntimeFlags();
  const probeArgs = [...flags, "-v", "-f", "bestaudio", "-g", TEST_VIDEO_URL];
  const probe = await execCapture(bin, probeArgs, PROBE_TIMEOUT_MS);
  const classified = classifyOutput(probe);

  const rows = [
    ["Node", process.version, "PASS"],
    ["Binary", `${displayBin} (${version})`, verRes.code === 0 ? "PASS" : "FAIL"],
    [
      "JS Runtime",
      `${configured} -> detected: ${classified.detectedRt ?? "n/a"}${classified.jscSolved ? " (jsc solved)" : ""}`,
      classified.jsRuntimeWarning ? "WARN" : configured === "none" ? "WARN" : "PASS",
    ],
    ["Extract (jNQXAC9IVRw)", `${classified.cause}: ${classified.detail} (${probe.ms}ms)`, classified.cause === "ok" ? "PASS" : "FAIL"],
    ["Git status", gitShort.replace(/\r?\n/g, "; "), "INFO"],
  ];

  console.log("\nyt-dlp doctor");
  console.log("------------------------------------------------------------------------");
  for (const [label, value, status] of rows) {
    console.log(`${status.padEnd(5)} | ${label.padEnd(22)} | ${value}`);
  }
  console.log("------------------------------------------------------------------------\n");

  const ok = verRes.code === 0 && (classified.urlCount ?? 0) > 0 && classified.cause === "ok";
  process.exitCode = ok ? 0 : 1;
}

function sha256File(filePath) {
  const data = fs.readFileSync(filePath);
  return createHash("sha256").update(data).digest("hex").toLowerCase();
}

async function runUpdate() {
  const name = exeName();
  const target = repoBinaryPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });

  console.log(`Fetching checksums from ${RELEASES_BASE}/SHA2-256SUMS ...`);
  const sumsRes = await fetch(`${RELEASES_BASE}/SHA2-256SUMS`, { redirect: "follow" });
  if (!sumsRes.ok) {
    throw new Error(`Failed to fetch SHA2-256SUMS: HTTP ${sumsRes.status}`);
  }
  const sumsText = await sumsRes.text();
  const line = sumsText
    .split(/\r?\n/)
    .find((l) => l.trim().endsWith(` ${name}`) || l.trim().endsWith(` *${name}`));
  if (!line) {
    throw new Error(`No SHA-256 entry found for ${name} in SHA2-256SUMS`);
  }
  const expectedHash = line.trim().split(/\s+/)[0].toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
    throw new Error(`Malformed SHA-256 hash in SHA2-256SUMS: ${expectedHash}`);
  }

  if (fs.existsSync(target)) {
    const currentHash = sha256File(target);
    if (currentHash === expectedHash) {
      console.log(`bin/${name} is already up to date (sha256=${expectedHash.slice(0, 12)}...).`);
      await runDoctor();
      return;
    }
  }

  const downloadUrl = `${RELEASES_BASE}/${name}`;
  console.log(`Downloading ${downloadUrl} ...`);
  const binRes = await fetch(downloadUrl, { redirect: "follow" });
  if (!binRes.ok) {
    throw new Error(`Failed to download ${name}: HTTP ${binRes.status}`);
  }
  const buf = Buffer.from(await binRes.arrayBuffer());
  const tmp = path.join(path.dirname(target), `.${name}.tmp.${process.pid}`);

  try {
    fs.writeFileSync(tmp, buf);
    const actualHash = sha256File(tmp);
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch! expected=${expectedHash} actual=${actualHash}`);
    }
    fs.renameSync(tmp, target);
    if (process.platform !== "win32") {
      fs.chmodSync(target, 0o755);
    }
    console.log(`Updated bin/${name} (sha256 verified: ${actualHash.slice(0, 12)}...).`);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  await runDoctor();
}

const cmd = process.argv[2] ?? "doctor";
if (cmd === "doctor") {
  runDoctor().catch((err) => {
    console.error("ytdlp doctor failed:", err);
    process.exitCode = 1;
  });
} else if (cmd === "update") {
  runUpdate().catch((err) => {
    console.error("ytdlp update failed:", err);
    process.exitCode = 1;
  });
} else {
  console.error(`Unknown subcommand "${cmd}". Use "doctor" or "update".`);
  process.exitCode = 1;
}
