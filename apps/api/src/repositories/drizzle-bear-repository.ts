import { asc, eq, ilike, sql } from 'drizzle-orm';
import type {
  CoalescingCache,
  LoadContext,
} from '../cache/coalescing-cache.js';
import type { Database } from '../db/database.js';
import { bears } from '../db/schema.js';
import { parseWikipediaBears, type Bear } from '../schemas/bear.js';
import type { BearRepository } from './bear-repository.js';

const WIKIPEDIA_URL =
  'https://en.wikipedia.org/w/api.php?action=parse&page=List_of_ursids&prop=wikitext&format=json&formatversion=2';
const CATALOGUE_KEY = 'wikipedia:list_of_ursids';
const RETRY_AFTER_FAILURE_MS = 30_000;

const bearFields = {
  id: bears.id,
  name: bears.name,
  binomial: bears.binomial,
  imageUrl: bears.imageUrl,
  range: bears.range,
};

interface DrizzleBearRepositoryOptions {
  /** Cache-aside in front of the Wikipedia fetch; holds the catalogue order. */
  catalogue: CoalescingCache<string[]>;
  /** Called after a refresh has written the bears to PostgreSQL. */
  onBearsChanged?: () => void;
}

async function fetchWikipediaBears(): Promise<Bear[]> {
  const response = await fetch(WIKIPEDIA_URL, {
    headers: {
      'User-Agent': 'BearApp/1.0 (https://github.com/ArAs101/WebEngineering)',
    },
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok)
    throw new Error(`Wikipedia returned HTTP ${response.status}.`);
  return parseWikipediaBears(await response.json());
}

export function createDrizzleBearRepository(
  db: Database,
  { catalogue, onBearsChanged }: DrizzleBearRepositoryOptions
): BearRepository {
  let lastOrder: string[] | undefined;

  // Loader of the catalogue cache: runs once per TTL, concurrent misses share it.
  async function refresh(context: LoadContext): Promise<string[]> {
    let species: Bear[];
    try {
      species = await fetchWikipediaBears();
    } catch (error) {
      if (lastOrder === undefined) {
        const stored = await db
          .select({ id: bears.id })
          .from(bears)
          .orderBy(asc(bears.name));
        if (stored.length === 0) throw error;
        lastOrder = stored.map((bear) => bear.id);
      }
      // Wikipedia is unavailable: keep the last order, try again in 30 s.
      context.ttlMs = RETRY_AFTER_FAILURE_MS;
      return lastOrder;
    }

    await db
      .insert(bears)
      .values(species)
      .onConflictDoUpdate({
        target: bears.id,
        set: {
          name: sql`excluded.name`,
          binomial: sql`excluded.binomial`,
          range: sql`excluded.range`,
          imageUrl: sql`excluded.image_url`,
          fetchedAt: sql`excluded.fetched_at`,
        },
      });

    // Lists can only be cached once an order exists: the first refresh has nothing to invalidate,
    // every later one does.
    const hadOrder = lastOrder !== undefined;
    lastOrder = species.map((bear) => bear.id);
    if (hadOrder) onBearsChanged?.();
    return lastOrder;
  }

  async function catalogueOrder(): Promise<string[]> {
    return await catalogue.get(CATALOGUE_KEY, refresh);
  }

  return {
    async list(query) {
      const order = await catalogueOrder();
      const pattern = query?.replace(/[\\%_]/g, '\\$&');
      const rows = await db
        .select(bearFields)
        .from(bears)
        .where(
          pattern !== undefined && pattern !== ''
            ? ilike(bears.name, '%' + pattern + '%')
            : undefined
        );

      const byId = new Map(rows.map((bear) => [bear.id, bear]));
      return order
        .map((id) => byId.get(id))
        .filter((bear): bear is Bear => bear !== undefined);
    },

    async findById(id) {
      await catalogueOrder();
      const [bear] = await db
        .select(bearFields)
        .from(bears)
        .where(eq(bears.id, id));
      return bear ?? null;
    },
  };
}
