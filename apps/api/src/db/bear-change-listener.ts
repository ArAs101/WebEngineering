import { Client } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

export const BEARS_CHANGED_CHANNEL = 'bears_changed';

// The seed runs in its own process and cannot reach the API's in-processcache, so it sends NOTIFY bears_changed.
// This listener turns that notification into a cache invalidation. Returns a function that stops it.
export async function listenForBearChanges(
  connectionString: string,
  onChange: () => void,
  log: FastifyBaseLogger
): Promise<() => Promise<void>> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 2_000,
  });
  client.on('error', (error) => {
    log.warn({ err: error }, 'Bear change listener lost its connection');
  });
  client.on('notification', (message) => {
    if (message.channel === BEARS_CHANGED_CHANNEL) onChange();
  });

  await client.connect();
  await client.query(`LISTEN ${BEARS_CHANGED_CHANNEL}`);

  return async () => {
    await client.end().catch(() => undefined);
  };
}
