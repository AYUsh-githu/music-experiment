/**
 * qa-querycache.ts — deterministic fake-clock tests for `queryCache.ts`.
 *
 * Run: npx tsx scripts/qa-querycache.ts
 */
import {
  cachedQuery,
  createQueryCacheStore,
  writeQueryCache,
} from "../src/lib/server/queryCache";
import { getCounters } from "../src/lib/server/telemetry";

let passed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function group(title: string): void {
  console.log(`\n  ${title}`);
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  console.log("Sonic QA — query cache (SWR + LRU)\n==================================");

  group("fresh hit, miss, and concurrent miss coalescing");
  {
    const store = createQueryCacheStore(4);
    let now = 1_000_000;
    let loads = 0;
    const baseCounters = getCounters();

    const load = async () => {
      loads += 1;
      await delay(20);
      return ["track-a"];
    };

    const misses = await Promise.all(
      Array.from({ length: 5 }, () =>
        cachedQuery({
          namespace: "qa-search",
          key: "q1",
          ttlMs: 1000,
          staleMs: 5000,
          load,
          isCacheable: (v) => v.length > 0,
          now: () => now,
          store,
        }),
      ),
    );
    check("5 concurrent misses ran 1 load", loads === 1, `loads=${loads}`);
    check(
      "all 5 returned MISS with same value",
      misses.every((m) => m.status === "MISS" && m.value[0] === "track-a"),
    );
    const c1 = getCounters();
    check(
      "queryCacheMiss incremented by 1 (not 5)",
      c1.queryCacheMiss - baseCounters.queryCacheMiss === 1,
      `delta=${c1.queryCacheMiss - baseCounters.queryCacheMiss}`,
    );

    now += 500; // inside ttlMs
    const hit = await cachedQuery({
      namespace: "qa-search",
      key: "q1",
      ttlMs: 1000,
      staleMs: 5000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    const c2 = getCounters();
    check("fresh hit returns HIT without loading", hit.status === "HIT" && loads === 1);
    check("queryCacheHit incremented", c2.queryCacheHit - c1.queryCacheHit === 1);
  }

  group("stale-while-revalidate triggers exactly 1 background refresh");
  {
    const store = createQueryCacheStore(4);
    let now = 2_000_000;
    let version = 1;
    let loads = 0;

    const load = async () => {
      loads += 1;
      await delay(25);
      return [`v-${version}`];
    };

    await cachedQuery({
      namespace: "qa-swr",
      key: "k",
      ttlMs: 1000,
      staleMs: 10_000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });

    now += 2000; // past ttlMs (1000), inside staleMs (10_000)
    version = 2;

    const staleCalls = await Promise.all(
      Array.from({ length: 4 }, () =>
        cachedQuery({
          namespace: "qa-swr",
          key: "k",
          ttlMs: 1000,
          staleMs: 10_000,
          load,
          isCacheable: (v) => v.length > 0,
          now: () => now,
          store,
        }),
      ),
    );
    check(
      "stale callers immediately get old v-1 with STALE status",
      staleCalls.every((r) => r.status === "STALE" && r.value[0] === "v-1"),
    );

    await delay(50);
    check("background refresh ran exactly once", loads === 2, `loads=${loads}`);

    const afterRefresh = await cachedQuery({
      namespace: "qa-swr",
      key: "k",
      ttlMs: 1000,
      staleMs: 10_000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    check(
      "subsequent call gets fresh HIT with v-2",
      afterRefresh.status === "HIT" && afterRefresh.value[0] === "v-2",
      `got ${JSON.stringify(afterRefresh)}`,
    );
  }

  group("errors and empty results are not cached");
  {
    const store = createQueryCacheStore(4);
    const now = 3_000_000;
    let calls = 0;

    await cachedQuery({
      namespace: "qa-empty",
      key: "empty",
      ttlMs: 1000,
      staleMs: 5000,
      load: async () => {
        calls += 1;
        return [] as string[];
      },
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });

    await cachedQuery({
      namespace: "qa-empty",
      key: "empty",
      ttlMs: 1000,
      staleMs: 5000,
      load: async () => {
        calls += 1;
        return ["non-empty"];
      },
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    check("empty result was not cached (2nd call loaded again)", calls === 2);

    let errThrew = false;
    try {
      await cachedQuery({
        namespace: "qa-empty",
        key: "err",
        ttlMs: 1000,
        staleMs: 5000,
        load: async () => {
          throw new Error("upstream down");
        },
        isCacheable: (v: string[]) => v.length > 0,
        now: () => now,
        store,
      });
    } catch {
      errThrew = true;
    }
    check("error propagates and is not cached", errThrew && !store.entries.has("qa-empty:err"));
  }

  group("30s cooldown after failed background refresh");
  {
    const store = createQueryCacheStore(4);
    let now = 4_000_000;
    let attempts = 0;
    let shouldFail = true;

    writeQueryCache({
      namespace: "qa-cd",
      key: "k",
      value: ["seed"],
      ttlMs: 1000,
      staleMs: 120_000,
      now: () => now,
      store,
    });

    now += 2000; // stale
    const load = async () => {
      attempts += 1;
      if (shouldFail) throw new Error("refresh failed");
      return ["recovered"];
    };

    await cachedQuery({
      namespace: "qa-cd",
      key: "k",
      ttlMs: 1000,
      staleMs: 120_000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    await delay(20);
    check("first stale hit attempted refresh once", attempts === 1);

    now += 10_000; // still inside 30s cooldown
    await cachedQuery({
      namespace: "qa-cd",
      key: "k",
      ttlMs: 1000,
      staleMs: 120_000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    await delay(20);
    check("inside 30s cooldown no second refresh fires", attempts === 1, `attempts=${attempts}`);

    now += 25_000; // total +35s -> past 30s cooldown
    shouldFail = false;
    await cachedQuery({
      namespace: "qa-cd",
      key: "k",
      ttlMs: 1000,
      staleMs: 120_000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    await delay(20);
    check("after 30s cooldown refresh runs again", attempts === 2, `attempts=${attempts}`);

    const final = await cachedQuery({
      namespace: "qa-cd",
      key: "k",
      ttlMs: 1000,
      staleMs: 120_000,
      load,
      isCacheable: (v) => v.length > 0,
      now: () => now,
      store,
    });
    check("recovered value cached as HIT", final.status === "HIT" && final.value[0] === "recovered");
  }

  group("LRU bound evicts least-recently-used entry");
  {
    const store = createQueryCacheStore(2);
    const now = 5_000_000;
    writeQueryCache({ namespace: "lru", key: "a", value: ["A"], ttlMs: 5000, staleMs: 10_000, now: () => now, store });
    writeQueryCache({ namespace: "lru", key: "b", value: ["B"], ttlMs: 5000, staleMs: 10_000, now: () => now, store });
    // Touch 'a' so 'b' becomes LRU
    await cachedQuery({
      namespace: "lru",
      key: "a",
      ttlMs: 5000,
      staleMs: 10_000,
      load: async () => ["A2"],
      isCacheable: () => true,
      now: () => now,
      store,
    });
    writeQueryCache({ namespace: "lru", key: "c", value: ["C"], ttlMs: 5000, staleMs: 10_000, now: () => now, store });
    check("size stays bounded at 2", store.entries.size === 2, `size=${store.entries.size}`);
    check("touched 'a' retained, untouched 'b' evicted", store.entries.has("lru:a") && !store.entries.has("lru:b") && store.entries.has("lru:c"));
  }

  const total = passed + failures.length;
  console.log(`\n${passed}/${total} passed`);
  if (failures.length) {
    console.log(`\nFAILED (${failures.length}):`);
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log("all green");
  }
}

main().catch((err) => {
  console.error("\nqa-querycache crashed:", err);
  process.exitCode = 1;
});
