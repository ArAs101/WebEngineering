import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryStore } from '@fastify/session';
import { buildApp } from '../src/app.js';
import { createCoalescingCache } from '../src/cache/coalescing-cache.js';
import type { BearRepository } from '../src/repositories/bear-repository.js';
import { createCachedBearRepository } from '../src/repositories/cached-bear-repository.js';
import { BearSchema, type Bear } from '../src/schemas/bear.js';
import { CacheStatsSchema } from '../src/schemas/metrics.js';
import { createReportComment } from '../src/services/report-comment.js';
import {
  createMemoryBearRepository,
  createMemoryCommentRepository,
  createMemoryUserRepository,
} from './memory-repositories.js';

const fixture = BearSchema.array().parse(
  JSON.parse(
    await readFile(new URL('../scripts/bears.json', import.meta.url), 'utf8')
  )
);

const concurrently = async <T>(count: number, run: () => Promise<T>) =>
  await Promise.all(Array.from({ length: count }, run));

test('50 concurrent cold misses cause exactly one upstream call', async () => {
  const cache = createCoalescingCache<string[]>({ max: 10, ttlMs: 60_000 });
  let upstreamCalls = 0;
  const upstream = async () => {
    upstreamCalls++;
    await delay(50);
    return ['ursus-arctos'];
  };

  const results = await concurrently(
    50,
    async () => await cache.get('catalogue', upstream)
  );
  assert.equal(upstreamCalls, 1);
  assert.ok(results.every((result) => result === results[0]));
  assert.deepEqual(cache.stats(), {
    hits: 0,
    misses: 50,
    loads: 1,
    coalesced: 49,
    errors: 0,
    size: 1,
    generation: 1,
  });

  await cache.get('catalogue', upstream);
  assert.equal(cache.stats().hits, 1);
  assert.equal(upstreamCalls, 1);
});

test('a failed load caches nothing and every waiter gets the error', async () => {
  const cache = createCoalescingCache<string[]>({ max: 10, ttlMs: 60_000 });
  let calls = 0;
  const failing = async (): Promise<string[]> => {
    calls++;
    await delay(20);
    throw new Error('Wikipedia unavailable');
  };

  const settled = await Promise.allSettled(
    Array.from({ length: 5 }, async () => await cache.get('key', failing))
  );
  assert.equal(calls, 1);
  assert.ok(settled.every((result) => result.status === 'rejected'));
  assert.equal(cache.stats().errors, 1);
  assert.equal(cache.stats().size, 0);

  assert.deepEqual(
    await cache.get('key', async () => await Promise.resolve(['ok'])),
    ['ok']
  );
  assert.equal(calls, 1);
});

test('invalidate makes old entries unreachable, also a load still in flight', async () => {
  const cache = createCoalescingCache<string[]>({ max: 10, ttlMs: 60_000 });
  await cache.get('list', async () => await Promise.resolve(['old']));

  const slowOld = cache.get('list:other', async () => {
    await delay(30);
    return ['old'];
  });
  cache.invalidate();

  assert.deepEqual(
    await cache.get('list', async () => await Promise.resolve(['new'])),
    ['new']
  );
  await slowOld;
  assert.deepEqual(
    await cache.get(
      'list:other',
      async () => await Promise.resolve(['new other'])
    ),
    ['new other']
  );
  assert.equal(cache.stats().generation, 2);
});

test('GET /api/bears: 50 parallel cold requests query once, /metrics counts hits and misses', async (t) => {
  const inner = createMemoryBearRepository(fixture);
  let listQueries = 0;
  const countingRepository: BearRepository = {
    list: async (query) => {
      listQueries++;
      await delay(50);
      return await inner.list(query);
    },
    findById: inner.findById,
  };
  const bearList = createCoalescingCache<Bear[]>({ max: 50, ttlMs: 60_000 });
  const comments = createMemoryCommentRepository();
  const app = await buildApp({
    session: {
      secret: randomBytes(32).toString('hex'),
      secure: false,
      store: new MemoryStore(),
    },
    bears: createCachedBearRepository(countingRepository, bearList),
    caches: { bearList },
    comments,
    users: createMemoryUserRepository(),
    reportComment: createReportComment((operation) => operation(comments)),
    checkDatabase: () => Promise.resolve(),
    logger: false,
  });
  t.after(() => app.close());

  const responses = await concurrently(
    50,
    async () => await app.inject('/api/bears')
  );
  assert.ok(responses.every((response) => response.statusCode === 200));
  assert.equal(listQueries, 1);

  // Same normalised key: served from the cache.
  assert.equal((await app.inject('/api/bears')).statusCode, 200);
  assert.equal((await app.inject('/api/bears?q=%20')).statusCode, 200);
  assert.equal(listQueries, 1);

  // A different query is a different key; invalidation forces a new load.
  await app.inject('/api/bears?q=Brown');
  assert.equal(listQueries, 2);
  bearList.invalidate();
  await app.inject('/api/bears');
  assert.equal(listQueries, 3);

  const metrics = await app.inject('/metrics');
  assert.equal(metrics.statusCode, 200);
  assert.equal(metrics.headers['cache-control'], 'no-store');
  const stats = CacheStatsSchema.parse(metrics.json().caches.bearList);
  assert.equal(stats.loads, 3);
  assert.equal(stats.coalesced, 49);
  assert.equal(stats.hits, 2);
  assert.equal(stats.misses, 52);
  assert.equal(stats.generation, 2);
});