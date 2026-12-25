/**
 * Safe, typed wrapper around the standalone yt-dlp binary.
 *
 * WHY this module exists: the ytdlp source (YtDlpSource.ts) needs to shell out
 * to `bin/yt-dlp.exe` to search YouTube and resolve audio stream URLs. Child
 * process handling is the classic injection / hang / memory-blowup footgun, so
 * every involvement with the binary is funneled through this one module:
 *
 *   1) INJECTION-SAFE: we use Node's `child_process.execFile` with an args
 *      ARRAY — no shell, no string interpolation, no `--` parsing by a shell.
 *      An uncontrolled string can only ever be one argv element, never a flag
 *      or a second command.
 *   2) BOUNDED: a timeout kills a hung extraction, and maxBuffer caps how much
 *      stdout/stderr we will ever hold in memory (yt-dlp can be chatty).
 *   3) NORMALIZED: callers never see a raw child-process throw (ENOENT, E2BIG,
 *      kill). We always resolve with a stable `SpawnResult` shape
 *      `{ stdout, stderr, code, timedOut }`; a failed spawn resolves with a
 *      negative/absent exit code rather than throwing.
 *
 * Cross-platform note: the binary lives at `bin/yt-dlp.exe` on Windows but as
 * `bin/yt-dlp` on POSIX, so we pick the right filename per platform.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Normalized outcome of one yt-dlp invocation. Callers must treat a `timedOut`
 *  or empty/absent `code` as a failure even when `stdout` is non-empty. */
export interface SpawnResult {
  stdout: string;
  stderr: string;
  /** Process exit code; null when the process could not be spawned (e.g. the
   *  binary is missing) or was killed / emitted no code. */
  code: number | null;
  /** True when the run was aborted by our own timeout (NOT a yt-dlp exit). */
  timedOut: boolean;
  /** Raw Node child_process error code on spawn failures (e.g. ENOENT, EACCES, EPERM). */
  spawnError?: string;
}

/**
 * Sanitizes untrusted process/error text before logging or returning:
 * replaces http(s) URLs with `<url>`, strips control characters, collapses
 * whitespace, and caps length.
 */
export function sanitizeLogText(raw: string, maxLen = 200): string {
  return raw
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Options controlling one invocation. All have safe defaults. */
export interface RunYtDlpOptions {
  /** Hard wall-clock cap for one run. Default 60_000ms (extraction). */
  timeoutMs?: number;
  /** Extra bytes of combined stdout+stderr we will buffer before an error.
   *  Defaults give `--dump-single-json` enough headroom for large payloads. */
  maxBufferBytes?: number;
  /** Arbitrary argv elements passed verbatim to yt-dlp (injection-safe). */
  args?: string[];
  /** Optional cancellation signal (e.g. losing a hedged stream race). */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const FLOOR_BUFFER = 8 * 1024 * 1024; // 8 MiB floor: dump-single-json is large.
const DEFAULT_JS_RUNTIME = "node";
export const YTDLP_COOKIES_PATH = "/tmp/cookies.txt";
const FFMPEG_BIN_CACHE_KEY = "__sonic_ffmpeg_bin_available_v1__";

/**
 * Checks whether the optional runtime cookie file (`/tmp/cookies.txt`, decoded
 * from `YT_COOKIES_B64` at container startup) exists. Never reads contents.
 */
export function isCookiesFileLoaded(): boolean {
  try {
    return (
      fs.existsSync(/* turbopackIgnore: true */ YTDLP_COOKIES_PATH) &&
      fs.statSync(/* turbopackIgnore: true */ YTDLP_COOKIES_PATH).isFile()
    );
  } catch {
    return false;
  }
}

/**
 * Checks once (cached on `globalThis`) whether `ffmpeg` is available on `PATH`.
 */
export function isFfmpegAvailable(): boolean {
  const g = globalThis as Record<string, unknown>;
  if (typeof g[FFMPEG_BIN_CACHE_KEY] === "boolean") {
    return g[FFMPEG_BIN_CACHE_KEY] as boolean;
  }
  const available = findExecutableOnPath("ffmpeg");
  g[FFMPEG_BIN_CACHE_KEY] = available;
  return available;
}

/**
 * Returns the configured yt-dlp JS runtime selector (`YTDLP_JS_RUNTIMES`),
 * defaulting to `node` (Node.js is always present for Next.js). Setting
 * `YTDLP_JS_RUNTIMES=none` disables JS runtimes explicitly.
 */
export function getConfiguredJsRuntime(): string {
  const raw = process.env.YTDLP_JS_RUNTIMES;
  if (raw === undefined) return DEFAULT_JS_RUNTIME;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_JS_RUNTIME;
}

/**
 * Centralizes base arguments applied to every yt-dlp invocation.
 *
 * WHY: yt-dlp 2026+ only enables `deno` by default; without `--js-runtimes node`
 * YouTube extraction logs a missing-runtime warning and falls back to degraded
 * clients. Centralizing here guarantees search, extraction and probes all get
 * the same runtime config.
 */
export function getBaseYtDlpArgs(): string[] {
  const configured = getConfiguredJsRuntime();
  const flags: string[] = [];
  if (configured.toLowerCase() === "none") {
    flags.push("--no-js-runtimes");
  } else {
    const runtimes = configured
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (runtimes.length === 0) {
      flags.push("--no-js-runtimes");
    } else {
      for (const rt of runtimes) {
        flags.push("--js-runtimes", rt);
      }
    }
  }
  if (isCookiesFileLoaded()) {
    flags.push("--cookies", YTDLP_COOKIES_PATH);
  } else {
    // When running keyless without cookies (e.g. cloud Docker IPs), prefer the
    // android client with web fallback to reduce bot-check failures.
    flags.push("--extractor-args", "youtube:player_client=android,web");
  }
  return flags;
}

/**
 * Resolves the yt-dlp executable path, in priority order:
 *   1) process.env.YTDLP_PATH if set (operator override for packaged deploys),
 *   2) `<cwd>/bin/yt-dlp[.exe]` — the repo-committed standalone binary,
 *   3) `yt-dlp` bare name, resolved later from the OS PATH.
 *
 * WHY cwd-anchored: Next dev/server and the standalone verify script both run
 * from the project root, so `bin/yt-dlp.exe` is reliably `<cwd>/bin/`. Falling
 * back to PATH keeps the code working in environments that pre-install yt-dlp.
 */
export function resolveYtDlpBinary(): string {
  if (process.env.YTDLP_PATH && process.env.YTDLP_PATH.trim().length > 0) {
    return process.env.YTDLP_PATH;
  }
  const exeName = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
  const repoBin = path.resolve(process.cwd(), "bin", exeName);
  // Guard existence in try/catch so a permission error on the stat never
  // crashes resolution — it should just fall through to the PATH check.
  try {
    if (fs.existsSync(repoBin)) return repoBin;
  } catch {
    // fall through to PATH
  }
  return "yt-dlp";
}

const YTDLP_BIN_CACHE_KEY = "__sonic_ytdlp_bin_available_v1__";

function findExecutableOnPath(command: string): boolean {
  const pathEnv = process.env.PATH ?? "";
  if (!pathEnv) return false;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];
  const hasExt = process.platform === "win32" && path.extname(command).length > 0;
  const candidates = hasExt ? [command] : exts.map((ext) => `${command}${ext}`);

  for (const dir of dirs) {
    for (const candidate of candidates) {
      try {
        const full = path.join(dir, candidate);
        if (
          fs.existsSync(/* turbopackIgnore: true */ full) &&
          fs.statSync(/* turbopackIgnore: true */ full).isFile()
        ) {
          return true;
        }
      } catch {
        // Ignore unreadable PATH directories.
      }
    }
  }
  return false;
}

/**
 * Checks once per resolved binary path (cached on `globalThis`) whether a
 * `yt-dlp` executable exists on disk or on `PATH`. Prevents serverless runtimes
 * like Vercel from spawning `execFile` and logging ENOENT on every request.
 */
export function isYtDlpBinaryAvailable(binOverride?: string): boolean {
  const bin = binOverride ?? resolveYtDlpBinary();
  const g = globalThis as Record<string, unknown>;
  let cache = g[YTDLP_BIN_CACHE_KEY] as Map<string, boolean> | undefined;
  if (!(cache instanceof Map)) {
    cache = new Map<string, boolean>();
    g[YTDLP_BIN_CACHE_KEY] = cache;
  }

  const cached = cache.get(bin);
  if (cached !== undefined) return cached;

  const isPathLike = bin.includes("/") || bin.includes("\\") || path.isAbsolute(bin);
  let exists = false;
  try {
    exists = isPathLike
      ? fs.existsSync(/* turbopackIgnore: true */ bin) &&
        fs.statSync(/* turbopackIgnore: true */ bin).isFile()
      : findExecutableOnPath(bin);
  } catch {
    exists = false;
  }
  cache.set(bin, exists);
  return exists;
}

/**
 * Normalizes the exit code out of an execFile error. execFile reports a
 * non-zero process exit as an Error whose `code` is the numeric exit code,
 * and a missing binary (ENOENT) as an Error with a string code. Everything
 * else (kill, signal) surfaces as null — a failed run, not a real exit.
 */
function normalizeExitCode(err: NodeJS.ErrnoException): number | null {
  const raw = (err as { code?: unknown }).code;
  // Numeric => a genuine process exit code (e.g. yt-dlp returned 1).
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  // string codes (ENOENT, E2BIG, killed) are NOT valid exit codes → null.
  return null;
}

/**
 * Runs one yt-dlp invocation and awaits its completion.
 *
 * Never throws for child-process failures: a missing binary, a kill, or any
 * spawn error is normalized into a resolved `SpawnResult` with `code: null`.
 */
export async function runYtDlp(opts: RunYtDlpOptions = {}): Promise<SpawnResult> {
  if (opts.signal?.aborted) {
    return {
      stdout: "",
      stderr: "yt-dlp aborted",
      code: null,
      timedOut: false,
      spawnError: "ABORT_ERR",
    };
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = Math.max(opts.maxBufferBytes ?? 0, FLOOR_BUFFER);
  const args = [...getBaseYtDlpArgs(), ...(opts.args ?? [])];

  return new Promise<SpawnResult>((resolve) => {
    let settled = false;
    let child: ReturnType<typeof execFile> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (res: SpawnResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const onAbort = () => {
      if (settled) return;
      try {
        child?.kill();
      } catch {
        // Ignore kill failures if process already exited.
      }
      finish({
        stdout: "",
        stderr: "yt-dlp aborted",
        code: null,
        timedOut: false,
        spawnError: "ABORT_ERR",
      });
    };

    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    // execFile: no shell. `args` is the argv array — each element stays one
    // token no matter how hostile its content is. No `--` needs quoting.
    child = execFile(
      // The binary is chosen at RUNTIME (YTDLP_PATH env → repo `bin/` → PATH),
      // so the bundler cannot know it. Without this hint Turbopack treats the
      // dynamic path as a filesystem dependency and traces the ENTIRE project
      // into the server output — a build warning, not a behaviour change.
      /* turbopackIgnore: true */ resolveYtDlpBinary(),
      args,
      {
        maxBuffer,
        windowsHide: true,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        // execFile calls back with null err ONLY on a clean exit 0; any other
        // exit (or spawn failure) arrives as an Error — normalize, don't throw.
        if (err) {
          const errno = err as NodeJS.ErrnoException;
          const spawnError = typeof errno.code === "string" ? errno.code : undefined;
          finish({
            stdout,
            stderr,
            code: normalizeExitCode(errno),
            timedOut: false,
            ...(spawnError ? { spawnError } : {}),
          });
          return;
        }
        finish({ stdout, stderr, code: 0, timedOut: false });
      },
    );

    // Wall-clock timeout: if the child hasn't exited in time, kill it and
    // report `timedOut` so callers can distinguish our kill from a real exit.
    timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // Ignore kill errors.
      }
      finish({ stdout: "", stderr: "yt-dlp timed out", code: null, timedOut: true });
    }, timeoutMs);
    // Clear the timer once the process settles so we never fire on a done run.
    child.on("close", cleanup);
  });
}
