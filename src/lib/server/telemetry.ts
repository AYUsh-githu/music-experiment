/**
 * In-memory stream resolution telemetry store.
 *
 * WHY globalThis: Next.js dev/route bundling can evaluate module top-level code
 * once per route bundle. Anchoring the store on `globalThis` ensures `/api/stream`
 * writes and `/api/health` reads see the exact same counters and ring buffer.
 *
 * PRIVACY/SECURITY: never store track titles, artist names, video IDs, or URLs
 * here — only source ids, outcomes, failure kinds, durations, and timestamps.
 */
import type { PerfCounters, StreamAttempt, StreamSourceId } from "@/lib/types";
import { sanitizeLogText } from "@/lib/server/spawn";

const TELEMETRY_KEY = "__sonic_stream_telemetry_v1__";
const RING_CAPACITY = 25;
const STREAM_SOURCES: readonly StreamSourceId[] = ["ytdlp", "youtube", "saavn", "itunes"];

export type PerfCounterName = keyof PerfCounters;

export interface SourceTelemetry {
  okCount: number;
  failCount: number;
  skippedCount: number;
  lastFailureKind?: string;
  lastFailureDetail?: string;
  lastFailureAt?: number;
  lastOkAt?: number;
}

export interface ResolutionRecord {
  source: StreamSourceId | "none";
  outcome: "ok" | "fail";
  cached: boolean;
  kind?: string;
  ms: number;
  at: number;
}

export interface LastServedRecord {
  source: StreamSourceId;
  at: number;
  cached: boolean;
  ms: number;
}

interface TelemetryStore {
  sources: Record<StreamSourceId, SourceTelemetry>;
  recent: ResolutionRecord[];
  lastServed: LastServedRecord | null;
  counters: PerfCounters;
}

function emptySourceStats(): SourceTelemetry {
  return { okCount: 0, failCount: 0, skippedCount: 0 };
}

function emptyCounters(): PerfCounters {
  return {
    ytdlpSpawns: 0,
    streamInflightJoins: 0,
    queryCacheHit: 0,
    queryCacheMiss: 0,
    queryCacheStale: 0,
    hedgeStarted: 0,
    hedgeWon: 0,
    lyricsCacheHit: 0,
    lyricsCacheMiss: 0,
    lyricsSkippedLong: 0,
    lyricsMiss4xx: 0,
    searchDroppedLong: 0,
    searchDroppedShort: 0,
    searchDroppedLive: 0,
    searchDemoted: 0,
    searchBackfilled: 0,
    searchContinuationFetched: 0,
  };
}

function createStore(): TelemetryStore {
  return {
    sources: {
      ytdlp: emptySourceStats(),
      youtube: emptySourceStats(),
      saavn: emptySourceStats(),
      itunes: emptySourceStats(),
    },
    recent: [],
    lastServed: null,
    counters: emptyCounters(),
  };
}

function getStore(): TelemetryStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[TELEMETRY_KEY] as TelemetryStore | undefined;
  if (existing && existing.sources && Array.isArray(existing.recent)) {
    if (!existing.counters) existing.counters = emptyCounters();
    return existing;
  }
  const fresh = createStore();
  g[TELEMETRY_KEY] = fresh;
  return fresh;
}

/** Increments one numeric performance/cache counter on the shared global store. */
export function bumpCounter(name: PerfCounterName, by = 1): void {
  const store = getStore();
  store.counters[name] = (store.counters[name] ?? 0) + by;
}

/** Returns a shallow clone of all performance/cache counters. */
export function getCounters(): PerfCounters {
  const store = getStore();
  return { ...emptyCounters(), ...store.counters };
}

/** Records one `/api/stream` resolution (live or cached) into telemetry. */
export function recordResolution(event: {
  served: StreamSourceId | "none";
  cached: boolean;
  ms: number;
  attempts: StreamAttempt[];
}): void {
  const store = getStore();
  const now = Date.now();

  if (!event.cached) {
    for (const attempt of event.attempts) {
      const stats = store.sources[attempt.source];
      if (!stats) continue;
      if (attempt.outcome === "ok") {
        stats.okCount += 1;
        stats.lastOkAt = now;
      } else if (attempt.outcome === "fail") {
        stats.failCount += 1;
        stats.lastFailureKind = attempt.kind ?? "unknown";
        stats.lastFailureDetail = attempt.detail
          ? sanitizeLogText(attempt.detail, 200)
          : undefined;
        stats.lastFailureAt = now;
      } else if (attempt.outcome === "skipped") {
        stats.skippedCount += 1;
      }
    }
  }

  if (event.served !== "none") {
    store.lastServed = {
      source: event.served,
      at: now,
      cached: event.cached,
      ms: event.ms,
    };
  }

  const failedAttempt =
    event.served === "none"
      ? [...event.attempts].reverse().find((a) => a.outcome === "fail")
      : undefined;

  const record: ResolutionRecord = {
    source: event.served,
    outcome: event.served === "none" ? "fail" : "ok",
    cached: event.cached,
    ...(failedAttempt?.kind ? { kind: failedAttempt.kind } : {}),
    ms: event.ms,
    at: now,
  };

  store.recent.push(record);
  if (store.recent.length > RING_CAPACITY) {
    store.recent.splice(0, store.recent.length - RING_CAPACITY);
  }
}

/** Returns a safe snapshot clone of current stream telemetry. */
export function getTelemetrySnapshot(): {
  sources: Record<StreamSourceId, SourceTelemetry>;
  recent: ResolutionRecord[];
  lastServed: LastServedRecord | null;
} {
  const store = getStore();
  const sources = {} as Record<StreamSourceId, SourceTelemetry>;
  for (const id of STREAM_SOURCES) {
    sources[id] = { ...store.sources[id] };
  }
  return {
    sources,
    recent: store.recent.map((r) => ({ ...r })),
    lastServed: store.lastServed ? { ...store.lastServed } : null,
  };
}
