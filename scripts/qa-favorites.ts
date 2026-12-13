/**
 * qa-favorites.ts — offline unit tests for createFavoritesStore race & bus handling.
 * Run: npx tsx scripts/qa-favorites.ts
 */
import assert from "node:assert/strict";
import { createFavoritesStore } from "../src/lib/client/favoritesStore";
import type { FavoritesUpdatedDetail } from "../src/lib/client/db";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
}

async function main(): Promise<void> {
  console.log("Sonic QA — favoritesStore races and synchronization");
  console.log("====================================================\n");

  await check("server snapshot is always false", () => {
    const store = createFavoritesStore({ load: async () => ["t1"] });
    assert.equal(store.getServerSnapshot(), false);
    store.destroy();
  });

  await check("toggle event during an in-flight load is not overwritten by stale read", async () => {
    const gate = deferred<readonly string[]>();
    let emitBus: ((detail?: FavoritesUpdatedDetail) => void) | null = null;
    const store = createFavoritesStore({
      load: () => gate.promise,
      subscribeBus: (cb) => {
        emitBus = cb;
        return () => {
          emitBus = null;
        };
      },
    });

    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications += 1;
    });
    assert.ok(emitBus, "bus should be subscribed");

    // User toggles "b" on while initial load (which will return ["a"]) is still in flight.
    emitBus({ trackId: "b", favorited: true });
    assert.equal(store.getSnapshot("b"), true);

    // Stale read resolves with ["a"] (before "b" existed).
    gate.resolve(["a"]);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(store.getSnapshot("a"), true, "loaded 'a' must be present");
    assert.equal(store.getSnapshot("b"), true, "in-flight 'b' toggle must survive stale read");
    assert.ok(notifications >= 2);

    unsub();
    store.destroy();
  });

  await check("clear during an in-flight load is not resurrected by stale read", async () => {
    const gate = deferred<readonly string[]>();
    let emitBus: ((detail?: FavoritesUpdatedDetail) => void) | null = null;
    const store = createFavoritesStore({
      load: () => gate.promise,
      subscribeBus: (cb) => {
        emitBus = cb;
        return () => {
          emitBus = null;
        };
      },
    });

    const unsub = store.subscribe(() => {});
    // Pre-populate store or clear during load:
    emitBus?.({ trackId: "a", favorited: true });
    assert.equal(store.getSnapshot("a"), true);

    emitBus?.({ cleared: true });
    assert.equal(store.getSnapshot("a"), false);

    // Stale read resolves with pre-clear rows ["a", "b"].
    gate.resolve(["a", "b"]);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(store.getSnapshot("a"), false, "clear must win over stale pre-clear read");
    assert.equal(store.getSnapshot("b"), false, "clear must win over stale pre-clear read");

    unsub();
    store.destroy();
  });

  await check("post-clear toggle during an in-flight load replays in chronological order", async () => {
    const gate = deferred<readonly string[]>();
    let emitBus: ((detail?: FavoritesUpdatedDetail) => void) | null = null;
    const store = createFavoritesStore({
      load: () => gate.promise,
      subscribeBus: (cb) => {
        emitBus = cb;
        return () => {
          emitBus = null;
        };
      },
    });

    const unsub = store.subscribe(() => {});
    emitBus?.({ cleared: true });
    emitBus?.({ trackId: "fresh", favorited: true });
    gate.resolve(["old1", "old2"]);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(store.getSnapshot("old1"), false);
    assert.equal(store.getSnapshot("old2"), false);
    assert.equal(store.getSnapshot("fresh"), true);

    unsub();
    store.destroy();
  });

  await check("duplicate and redundant events are idempotent without spurious emissions", async () => {
    let emitBus: ((detail?: FavoritesUpdatedDetail) => void) | null = null;
    const store = createFavoritesStore({
      load: async () => ["t1"],
      subscribeBus: (cb) => {
        emitBus = cb;
        return () => {
          emitBus = null;
        };
      },
    });

    let emits = 0;
    const unsub = store.subscribe(() => {
      emits += 1;
    });
    await new Promise((r) => setTimeout(r, 0));
    const afterLoadEmits = emits;
    const refAfterLoad = store.getIdsSnapshot();

    // Redundant add and redundant remove must neither mutate Set identity nor emit.
    emitBus?.({ trackId: "t1", favorited: true });
    emitBus?.({ trackId: "never-saved", favorited: false });
    assert.equal(emits, afterLoadEmits);
    assert.equal(store.getIdsSnapshot(), refAfterLoad);

    // Real add emits once, duplicate second add emits nothing.
    emitBus?.({ trackId: "t2", favorited: true });
    assert.equal(emits, afterLoadEmits + 1);
    emitBus?.({ trackId: "t2", favorited: true });
    assert.equal(emits, afterLoadEmits + 1);

    unsub();
    store.destroy();
  });

  await check("cross-tab message syncs state and unsubscribing cleans up bus & listeners", async () => {
    let emitBus: ((detail?: FavoritesUpdatedDetail) => void) | null = null;
    let busUnsubCount = 0;
    const store = createFavoritesStore({
      load: async () => [],
      subscribeBus: (cb) => {
        emitBus = cb;
        return () => {
          busUnsubCount += 1;
          emitBus = null;
        };
      },
    });

    let callsA = 0;
    let callsB = 0;
    const unsubA = store.subscribe(() => {
      callsA += 1;
    });
    const unsubB = store.subscribe(() => {
      callsB += 1;
    });
    await new Promise((r) => setTimeout(r, 0));

    // Simulate cross-tab BroadcastChannel message.
    emitBus?.({ trackId: "tab2", favorited: true });
    assert.equal(store.getSnapshot("tab2"), true);
    assert.equal(callsA, 1);
    assert.equal(callsB, 1);

    unsubA();
    emitBus?.({ trackId: "tab2", favorited: false });
    assert.equal(callsA, 1, "unsubscribed listener must not fire");
    assert.equal(callsB, 2);

    // Removing the last subscriber releases the underlying bus subscription.
    unsubB();
    assert.equal(busUnsubCount, 1);
    assert.equal(emitBus, null);

    store.destroy();
  });

  console.log(`All ${passed} assertions passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
