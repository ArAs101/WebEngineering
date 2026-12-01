import { LRUCache } from 'lru-cache';

export interface CacheStats {
  hits: number;
  misses: number;
  // Loader calls, i.e. real database or upstream work.
  loads: number;
  // Misses that joined a load already in flight instead of starting one.
  coalesced: number;
  errors: number;
  size: number;
  generation: number;
}

export interface LoadContext {
  // Lifetime of the entry being loaded; a loader may shorten it.
  ttlMs: number;
}

export interface CoalescingCache<V extends NonNullable<unknown>> {
  get: (key: string, load: (context: LoadContext) => Promise<V>) => Promise<V>;
  // Makes every current entry unreachable, including loads in flight.
  invalidate: () => void;
  stats: () => CacheStats;
}

export interface CacheOptions {
  max: number;
  ttlMs: number;
}

// ±10 %: entries created in the same second do not all expire together.
function withJitter(ttlMs: number): number {
  return Math.max(1, Math.round(ttlMs * (0.9 + Math.random() * 0.2)));
}

// Cache-aside with request coalescing: the first miss for a key starts the load, every concurrent miss
// awaits the same promise. A failed load caches nothing and all waiters get the error.
export function createCoalescingCache<V extends NonNullable<unknown>>({
  max,
  ttlMs,
}: CacheOptions): CoalescingCache<V> {
  const entries = new LRUCache<string, V>({ max, ttl: ttlMs });
  const inflight = new Map<string, Promise<V>>();
  const counters = { hits: 0, misses: 0, loads: 0, coalesced: 0, errors: 0 };
  let generation = 1;

  return {
    async get(key, load) {
      // The generation is part of the key: invalidate() needs one increment.
      const versionedKey = `g${generation}:${key}`;
      const hit = entries.get(versionedKey);
      if (hit !== undefined) {
        counters.hits++;
        return hit;
      }
      counters.misses++;

      const running = inflight.get(versionedKey);
      if (running !== undefined) {
        counters.coalesced++;
        return await running;
      }

      counters.loads++;
      const context: LoadContext = { ttlMs };
      const loading = load(context)
        .then((value) => {
          entries.set(versionedKey, value, { ttl: withJitter(context.ttlMs) });
          return value;
        })
        .catch((error: unknown) => {
          counters.errors++;
          throw error;
        })
        .finally(() => inflight.delete(versionedKey));
      inflight.set(versionedKey, loading);
      return await loading;
    },

    invalidate() {
      generation++;
      entries.clear();
    },

    stats() {
      return { ...counters, size: entries.size, generation };
    },
  };
}
