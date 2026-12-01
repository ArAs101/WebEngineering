import type { CoalescingCache } from '../cache/coalescing-cache.js';
import type { Bear } from '../schemas/bear.js';
import type { BearRepository } from './bear-repository.js';

// Everything that changes the list goes into the key, normalised first.
export function bearListKey(query?: string): string {
  return `list:q=${(query ?? '').trim().toLowerCase()}`;
}

// Cache-aside in front of the bear list query; findById stays uncached.
export function createCachedBearRepository(
  inner: BearRepository,
  listCache: CoalescingCache<Bear[]>
): BearRepository {
  return {
    list: async (query) =>
      await listCache.get(
        bearListKey(query),
        async () => await inner.list(query)
      ),
    findById: async (id) => await inner.findById(id),
  };
}
