/**
 * GET /api/health — Public preview fallback status & cache telemetry.
 *
 * Shallow (default): zero network calls; returns in-memory telemetry only.
 * Deep (`?deep=1`): probes the public iTunes Search API (~8s cap, cached 60s).
 * Exposes no Node/binary/filesystem runtime details.
 */
import { NextRequest, NextResponse } from "next/server";
import { sanitizeLogText } from "@/lib/server/log";
import { sourceHealthDetailed } from "@/lib/server/sources/resolver";
import { getCounters, getTelemetrySnapshot } from "@/lib/server/telemetry";
import type { ApiError, HealthResponse, HealthSourceEntry, StreamSourceId } from "@/lib/types";

const DEEP_TTL_MS = 60 * 1000;
const GLOBAL_STATE_KEY = "__sonic_health_route_state_v1__";

type DeepPayload = Extract<HealthResponse, { ok: true }>;

interface HealthRouteState {
  deepCache?: { expiresAt: number; payload: DeepPayload };
  inFlightDeep?: Promise<DeepPayload>;
}

function getState(): HealthRouteState {
  const g = globalThis as Record<string, unknown>;
  const existing = g[GLOBAL_STATE_KEY] as HealthRouteState | undefined;
  if (existing && typeof existing === "object") return existing;
  const fresh: HealthRouteState = {};
  g[GLOBAL_STATE_KEY] = fresh;
  return fresh;
}

function buildShallowPayload(): DeepPayload {
  const telemetry = getTelemetrySnapshot();
  const sourcesMap = {} as Record<StreamSourceId, HealthSourceEntry>;
  sourcesMap.itunes = { ...telemetry.sources.itunes };

  return {
    ok: true,
    checkedAt: Date.now(),
    deep: false,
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
    const probes = await sourceHealthDetailed();
    const telemetry = getTelemetrySnapshot();

    const payload: DeepPayload = {
      ok: true,
      checkedAt: Date.now(),
      deep: true,
      sources: {
        itunes: {
          ...telemetry.sources.itunes,
          probe: probes.itunes,
        },
      },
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
  const deep = request.nextUrl.searchParams.get("deep") === "1";

  try {
    const payload = deep ? await runDeepHealth() : buildShallowPayload();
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
