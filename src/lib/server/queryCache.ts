/**
 * Generic bounded stale-while-revalidate query cache anchored on `globalThis`.
 *
 * Timing model (relative to when an entry was stored):
 *   - [0, ttlMs)          → FRESH hit: returned immediately, no load.
 *   - [ttlMs, staleMs)    → STALE hit: returned immediately + triggers at most
 *                           one background refresh (30s cooldown on failure).
 *   - [staleMs, ∞)        → EXPIRED (treated as miss): coalesced foreground load.
 *
 * Never caches errors or values where `isCacheable(val)` is false.
 */
import { shareInflight } from "@/lib/server/inflight";
import { bumpCounter } from "@/lib/server/telemetry";

const QUERY_CACHE_KEY = "__sonic_query_cache_v1__";
const DEFAULT_MAX_ENTRIES = 256;
const REFRESH_FAILURE_COOLDOWN_MS = 30_000;

export type QueryCacheStatus = "HIT" | "STALE" | "MISS";

export interface QueryCacheEntry<T> {
  value: T;
  freshUntil: number;
  staleUntil: number;
  cooldownUntil: number;
}

export interface QueryCacheStore {
  entries: Map<string, QueryCacheEntry<unknown>>;
  maxEntries: number;
}

export interface CachedQueryOptions<T> {
  namespace: string;
  key: string;
  ttlMs: number;
  staleMs: number;
  load: () => Promise<T>;
  isCacheable: (result: T) => boolean;
  maxEntries?: number;
  now?: () => number;
  /** Optional isolated store for deterministic unit tests. */
  store?: QueryCacheStore;
}

export interface CachedQueryResult<T> {
  value: T;
  status: QueryCacheStatus;
}

export function createQueryCacheStore(maxEntries = DEFAULT_MAX_ENTRIES): QueryCacheStore {
  return {
    entries: new Map<string, QueryCacheEntry<unknown>>(),
    maxEntries,
  };
}

function getGlobalStore(): QueryCacheStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[QUERY_CACHE_KEY] as QueryCacheStore | undefined;
  if (existing?.entries instanceof Map) return existing;
  const fresh = createQueryCacheStore(DEFAULT_MAX_ENTRIES);
  g[QUERY_CACHE_KEY] = fresh;
  return fresh;
}

function touchAndSet<T>(
  store: QueryCacheStore,
  fullKey: string,
  entry: QueryCacheEntry<T>,
): void {
  store.entries.delete(fullKey);
  store.entries.set(fullKey, entry);
  while (store.entries.size > store.maxEntries) {
    const oldest = store.entries.keys().next().value;
    if (oldest === undefined) break;
    store.entries.delete(oldest);
  }
}

/**
 * Updates an existing or missing cache entry directly (used when background
 * artwork enrichment completes after the partial response was already sent).
 */
export function writeQueryCache<T>(opts: {
  namespace: string;
  key: string;
  value: T;
  ttlMs: number;
  staleMs: number;
  now?: () => number;
  store?: QueryCacheStore;
}): void {
  const store = opts.store ?? getGlobalStore();
  const fullKey = `${opts.namespace}:${opts.key}`;
  const t = (opts.now ?? Date.now)();
  const staleWindow = Math.max(opts.ttlMs, opts.staleMs);
  touchAndSet(store, fullKey, {
    value: opts.value,
    freshUntil: t + opts.ttlMs,
    staleUntil: t + staleWindow,
    cooldownUntil: 0,
  });
}

/**
 * Reads from the query cache or executes `load()` with coalesced foreground /
 * stale-while-revalidate background refresh semantics.
 */
export async function cachedQuery<T>(
  opts: CachedQueryOptions<T>,
): Promise<CachedQueryResult<T>> {
  const store = opts.store ?? getGlobalStore();
  if (opts.maxEntries !== undefined && opts.maxEntries > 0) {
    store.maxEntries = opts.maxEntries;
  }
  const nowFn = opts.now ?? Date.now;
  const t = nowFn();
  const fullKey = `${opts.namespace}:${opts.key}`;
  const staleWindow = Math.max(opts.ttlMs, opts.staleMs);

  const existing = store.entries.get(fullKey) as QueryCacheEntry<T> | undefined;
  if (existing && t < existing.staleUntil) {
    // LRU touch
    store.entries.delete(fullKey);
    store.entries.set(fullKey, existing);

    if (t < existing.freshUntil) {
      bumpCounter("queryCacheHit");
      return { value: existing.value, status: "HIT" };
    }

    // Stale hit: return immediately and trigger at most one background refresh
    // unless inside the post-failure cooldown window.
    bumpCounter("queryCacheStale");
    if (t >= existing.cooldownUntil) {
      void shareInflight(`qc-refresh:${opts.namespace}`, opts.key, async () => {
        try {
          const refreshed = await opts.load();
          if (opts.isCacheable(refreshed)) {
            const doneAt = nowFn();
            touchAndSet(store, fullKey, {
              value: refreshed,
              freshUntil: doneAt + opts.ttlMs,
              staleUntil: doneAt + staleWindow,
              cooldownUntil: 0,
            });
          }
        } catch {
          const failAt = nowFn();
          const cur = store.entries.get(fullKey);
          if (cur) {
            cur.cooldownUntil = failAt + REFRESH_FAILURE_COOLDOWN_MS;
          }
        }
      }).catch(() => {
        // Never allow an unhandled rejection from background refresh.
      });
    }

    return { value: existing.value, status: "STALE" };
  }

  if (existing) {
    // Expired past staleMs — remove before foreground load.
    store.entries.delete(fullKey);
  }

  const value = await shareInflight(`qc-miss:${opts.namespace}`, opts.key, async () => {
    bumpCounter("queryCacheMiss");
    const loaded = await opts.load();
    if (opts.isCacheable(loaded)) {
      const doneAt = nowFn();
      touchAndSet(store, fullKey, {
        value: loaded,
        freshUntil: doneAt + opts.ttlMs,
        staleUntil: doneAt + staleWindow,
        cooldownUntil: 0,
      });
    }
    return loaded;
  });

  return { value, status: "MISS" };
}
