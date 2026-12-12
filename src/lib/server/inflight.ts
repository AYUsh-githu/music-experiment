/**
 * Global in-flight promise coalescing for server-side async work.
 *
 * WHY globalThis: Next.js dev/route bundling can evaluate modules per route,
 * so anchoring the pending map on `globalThis` ensures concurrent requests
 * across routes or Strict Mode double-fires share one leader execution.
 */

const INFLIGHT_KEY = "__sonic_inflight_v1__";

function getPendingMap(): Map<string, Promise<unknown>> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[INFLIGHT_KEY] as Map<string, Promise<unknown>> | undefined;
  if (existing instanceof Map) return existing;
  const fresh = new Map<string, Promise<unknown>>();
  g[INFLIGHT_KEY] = fresh;
  return fresh;
}

export interface ShareInflightOptions {
  /** Called synchronously whenever a caller joins an already-pending promise. */
  onJoin?: () => void;
}

/**
 * Coalesces concurrent calls sharing `(namespace, key)` onto one active promise.
 * Removes the entry in `finally` as soon as the promise settles (never caches
 * successes or rejections across waves).
 */
export function shareInflight<T>(
  namespace: string,
  key: string,
  factory: () => Promise<T>,
  opts?: ShareInflightOptions,
): Promise<T> {
  const pending = getPendingMap();
  const fullKey = `${namespace}:${key}`;
  const existing = pending.get(fullKey) as Promise<T> | undefined;
  if (existing) {
    opts?.onJoin?.();
    return existing;
  }

  let raw: Promise<T>;
  try {
    raw = Promise.resolve(factory());
  } catch (err) {
    raw = Promise.reject(err);
  }

  const tracked = raw.finally(() => {
    if (pending.get(fullKey) === tracked) {
      pending.delete(fullKey);
    }
  });

  pending.set(fullKey, tracked);
  return tracked;
}
