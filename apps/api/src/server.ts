import { buildApp } from './app.js';
import { createDatabase } from './db/database.js';
import { createPool } from './db/pool.js';
import { readServerEnv } from './env.js';
import { createDrizzleBearRepository } from './repositories/drizzle-bear-repository.js';
import { createDrizzleCommentRepository } from './repositories/drizzle-comment-repository.js';
import { createDrizzleCommentReportRepository } from './repositories/drizzle-comment-report-repository.js';
import { createReportComment } from './services/report-comment.js';
import { createDrizzleUserRepository } from './repositories/drizzle-user-repository.js';
import { createPostgresSessionStore } from './repositories/postgres-session-store.js';
import { createCoalescingCache } from './cache/coalescing-cache.js';
import { listenForBearChanges } from './db/bear-change-listener.js';
import { createCachedBearRepository } from './repositories/cached-bear-repository.js';
import type { Bear } from './schemas/bear.js';

const env = readServerEnv();
const pool = createPool(env.DATABASE_URL);
const db = createDatabase(pool);

// Cache-aside in front of the Wikipedia fetch and the bear list query
const wikipediaCatalogue = createCoalescingCache<string[]>({
  max: 10,
  ttlMs: 10 * 60_000,
});
const bearList = createCoalescingCache<Bear[]>({ max: 500, ttlMs: 60_000 });
const bearRepository = createCachedBearRepository(
  createDrizzleBearRepository(db, {
    catalogue: wikipediaCatalogue,
    onBearsChanged: () => {
      bearList.invalidate();
    },
  }),
  bearList
);
let stopBearListener: (() => Promise<void>) | undefined;

const app = await buildApp({
  bears: bearRepository,
  caches: { bearList, wikipediaCatalogue },
  comments: createDrizzleCommentRepository(db),
  users: createDrizzleUserRepository(db),
  session: {
    secret: env.SESSION_SECRET,
    secure: env.NODE_ENV === 'production',
    store: createPostgresSessionStore(db),
  },
  trustedProxyIp: env.TRUSTED_PROXY_IP,
  reportComment: createReportComment(
    async (operation) =>
      await db.transaction(
        async (tx) => await operation(createDrizzleCommentReportRepository(tx))
      )
  ),
  appVersion: env.APP_VERSION,
  corsOrigins: env.CORS_ORIGINS,
  limits: {
    BODY_LIMIT_BYTES: env.BODY_LIMIT_BYTES,
    AUTH_RATE_LIMIT_MAX: env.AUTH_RATE_LIMIT_MAX,
    AUTH_RATE_LIMIT_WINDOW_MS: env.AUTH_RATE_LIMIT_WINDOW_MS,
  },
  checkDatabase: async () => {
    await pool.query('SELECT 1');
  },
  closeDatabase: async () => {
    await stopBearListener?.();
    await pool.end();
  },
});
pool.on('error', (error) => {
  app.log.warn({ err: error }, 'Idle PostgreSQL connection failed');
});

try {
  stopBearListener = await listenForBearChanges(
    env.DATABASE_URL,
    () => {
      bearList.invalidate();
      app.log.info('Bear list cache invalidated by NOTIFY bears_changed');
    },
    app.log
  );
} catch (error) {
  app.log.warn(
    { err: error },
    'Not listening for bear changes; the 60 s TTL still bounds staleness'
  );
}

await app.listen({ port: env.PORT, host: '0.0.0.0' });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().catch((error: unknown) => {
      app.log.error({ err: error }, 'Could not shut down API');
      process.exitCode = 1;
    });
  });
}
