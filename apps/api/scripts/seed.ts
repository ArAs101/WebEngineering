import { readFile } from 'node:fs/promises';
import { createDatabase } from '../src/db/database.js';
import { createPool } from '../src/db/pool.js';
import { bears } from '../src/db/schema.js';
import { readEnv } from '../src/env.js';
import { BearSchema } from '../src/schemas/bear.js';
import { BEARS_CHANGED_CHANNEL } from '../src/db/bear-change-listener.js';

const fixture = BearSchema.array()
  .min(1)
  .parse(
    JSON.parse(await readFile(new URL('./bears.json', import.meta.url), 'utf8'))
  );
const pool = createPool(readEnv().DATABASE_URL);

try {
  const db = createDatabase(pool);
    const inserted = await db
    .insert(bears)
    .values(fixture)
    .onConflictDoNothing({ target: bears.id })
    .returning({ id: bears.id });
  if (inserted.length > 0) {
    // The API caches the bear list in its own process: tell it to invalidate.
    await pool.query(`NOTIFY ${BEARS_CHANGED_CHANNEL}`);
  }
  console.log(`${inserted.length} missing bear fixtures inserted.`);
} finally {
  await pool.end();
}
