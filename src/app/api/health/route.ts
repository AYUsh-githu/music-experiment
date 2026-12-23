/**
 * GET /api/health — Stream-source diagnostics & telemetry endpoint.
 *
 * Shallow (default): zero network calls; reports yt-dlp binary presence,
 * cached `--version` (10 min TTL), configured JS runtime, Node version, and
 * in-memory resolution telemetry.
 *
 * Deep (`?deep=1`): additionally probes all four sources in parallel (~8s cap
 * per probe) and performs one real yt-dlp extraction check (only ok/kind/ms
 * exposed, never URLs or video IDs). Deep results are cached 60s and
 * concurrent callers are coalesced.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { TTLCache } from "@/lib/server/cache";
import {
  getConfiguredJsRuntime,
  isCookiesFileLoaded,
  isFfmpegAvailable,
  isYtDlpBinaryAvailable,
  resolveYtDlpBinary,
  runYtDlp,
  sanitizeLogText,
} from "@/lib/server/spawn";
import { sourceHealthDetailed, sources } from "@/lib/server/sources/resolver";
import { getCounters, getTelemetrySnapshot } from "@/lib/server/telemetry";
import type { ApiError, HealthResponse, HealthSourceEntry, StreamSourceId } from "@/lib/types";

const VERSION_TTL_MS = 10 * 60 * 1000;
const DEEP_TTL_MS = 60 * 1000;
const GLOBAL_STATE_KEY = "__sonic_health_route_state_v1__";

type DeepPayload = Extract<HealthResponse, { ok: true }>;

interface HealthRouteState {
  versionCache: TTLCache<string>;
  deepCache?: { expiresAt: number; payload: DeepPayload };
  inFlightDeep?: Promise<DeepPayload>;
}

function getState(): HealthRouteState {
  const g = globalThis as Record<string, unknown>;
  const existing = g[GLOBAL_STATE_KEY] as HealthRouteState | undefined;
  if (existing && existing.versionCache) return existing;
  const fresh: HealthRouteState = {
    versionCache: new TTLCache<string>(VERSION_TTL_MS, 4),
  };
  g[GLOBAL_STATE_KEY] = fresh;
  return fresh;
}

/** Formats the resolved binary safely as a relative name — never an absolute path or env value. */
function safeBinaryLabel(bin: string): string {
  if (!path.isAbsolute(bin)) {
    return bin.replace(/\\/g, "/");
  }
  const rel = path.relative(process.cwd(), bin).replace(/\\/g, "/");
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel;
  }
  return path.basename(bin);
}

/** Strips any `:path` suffixes from YTDLP_JS_RUNTIMES so absolute paths never leak. */
function safeJsRuntimeLabel(): string {
  const configured = getConfiguredJsRuntime();
  return (
    configured
      .split(",")
      .map((part) => part.split(":")[0]?.trim() ?? "")
      .filter(Boolean)
      .join(",") || "node"
  );
}

async function getYtDlpVersion(bin: string): Promise<{ present: boolean; version: string | null }> {
  if (!isYtDlpBinaryAvailable(bin)) {
    return { present: false, version: null };
  }

  const state = getState();
  const cached = state.versionCache.get("version");
  if (cached !== undefined) {
    return { present: true, version: cached };
  }

  const res = await runYtDlp({ args: ["--version"], timeoutMs: 5_000 });
  if (res.code === 0 && !res.timedOut && res.stdout.trim()) {
    const version = sanitizeLogText(res.stdout.trim(), 64);
    state.versionCache.set("version", version);
    return { present: true, version };
  }

  const isPathLike = bin.includes("/") || bin.includes("\\") || path.isAbsolute(bin);
  let existsOnDisk = false;
  if (isPathLike) {
    try {
      existsOnDisk = fs.existsSync(bin);
    } catch {
      existsOnDisk = false;
    }
  }

  return {
    present: isPathLike ? existsOnDisk : res.spawnError !== "ENOENT",
    version: null,
  };
}

async function buildShallowPayload(): Promise<DeepPayload> {
  const bin = resolveYtDlpBinary();
  const [{ present, version }, telemetry] = await Promise.all([
    getYtDlpVersion(bin),
    Promise.resolve(getTelemetrySnapshot()),
  ]);

  const sourcesMap = {} as Record<StreamSourceId, HealthSourceEntry>;
  const ids: readonly StreamSourceId[] = ["ytdlp", "youtube", "saavn", "itunes"];
  for (const id of ids) {
    sourcesMap[id] = { ...telemetry.sources[id] };
  }

  return {
    ok: true,
    checkedAt: Date.now(),
    deep: false,
    ytdlp: {
      present,
      binary: safeBinaryLabel(bin),
      version,
      jsRuntime: safeJsRuntimeLabel(),
      nodeVersion: process.version,
    },
    ffmpeg: {
      present: isFfmpegAvailable(),
    },
    cookiesLoaded: isCookiesFileLoaded(),
    sources: sourcesMap,
    recent: {
      lastServed: telemetry.lastServed,
      resolutions: telemetry.recent,
    },
    perf: getCounters(),
  };
}

async function runDeepHealth(): Promise<DeepPayload> {
  const state = getState();
  const now = Date.now();
  if (state.deepCache && state.deepCache.expiresAt > now) {
    return state.deepCache.payload;
  }
  if (state.inFlightDeep) {
    return state.inFlightDeep;
  }

  const task = (async (): Promise<DeepPayload> => {
    const [base, probes, extractCheck] = await Promise.all([
      buildShallowPayload(),
      sourceHealthDetailed(),
      sources.ytdlp.probeExtract(),
    ]);
    const telemetry = getTelemetrySnapshot();

    const mergedSources = {} as Record<StreamSourceId, HealthSourceEntry>;
    const ids: readonly StreamSourceId[] = ["ytdlp", "youtube", "saavn", "itunes"];
    for (const id of ids) {
      mergedSources[id] = {
        ...telemetry.sources[id],
        probe: probes[id],
      };
    }

    const payload: DeepPayload = {
      ok: true,
      checkedAt: Date.now(),
      deep: true,
      ytdlp: {
        ...base.ytdlp,
        extractCheck,
      },
      ffmpeg: base.ffmpeg,
      cookiesLoaded: base.cookiesLoaded,
      sources: mergedSources,
      recent: {
        lastServed: telemetry.lastServed,
        resolutions: telemetry.recent,
      },
      perf: getCounters(),
    };

    state.deepCache = {
      expiresAt: Date.now() + DEEP_TTL_MS,
      payload,
    };
    return payload;
  })();

  state.inFlightDeep = task;
  try {
    return await task;
  } finally {
    if (state.inFlightDeep === task) {
      state.inFlightDeep = undefined;
    }
  }
}

export async function GET(request: NextRequest): Promise<NextResponse<HealthResponse>> {
  // Reading searchParams pins this Route Handler to request time under Cache Components.
  const deep = request.nextUrl.searchParams.get("deep") === "1";

  try {
    const payload = deep ? await runDeepHealth() : await buildShallowPayload();
    return NextResponse.json(payload);
  } catch (err) {
    console.warn("[api/health] unexpected failure:", sanitizeLogText(String(err), 160));
    const apiErr: ApiError = {
      ok: false,
      code: "HEALTH_FAILED",
      message: "Health check failed",
    };
    return NextResponse.json(apiErr, { status: 500 });
  }
}
