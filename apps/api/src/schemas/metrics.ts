import { z } from 'zod';

const counter = z.number().int().nonnegative();

export const CacheStatsSchema = z.object({
  hits: counter,
  misses: counter,
  loads: counter.describe('Loader calls: real database or upstream work'),
  coalesced: counter.describe('Misses that joined a load in flight'),
  errors: counter,
  size: counter,
  generation: z.number().int().positive(),
});

export const MetricsSchema = z.object({
  caches: z.record(z.string(), CacheStatsSchema),
});
