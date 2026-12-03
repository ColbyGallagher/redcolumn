import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.ts';

export * from './schema.ts';

export interface DbHandle {
  db: Kysely<Database>;
  pool: pg.Pool;
  close: () => Promise<void>;
}

export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // Idle pooled clients emit 'error' when Postgres terminates a backend (e.g. server restart
  // or DROP DATABASE ... WITH (FORCE) in tests); pg.Pool discards and replaces them.
  pool.on('error', () => {});
  // During pool.end(), pg-pool removes its idle error listener before the TCP socket finishes
  // closing. Guard the removed client so a late 57P01 on a half-closed socket cannot become an
  // uncaughtException.
  pool.on('remove', (client) => {
    if (client.listenerCount('error') === 0) {
      client.on('error', () => {});
    }
  });
  return pool;
}

export function createDb(databaseUrl: string): DbHandle {
  const pool = createPool(databaseUrl);
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });
  return {
    db,
    pool,
    close: async () => {
      await db.destroy();
      // Kysely only ends the pool if it ever used it; callers that query the pool directly
      // (such as the migration CLI) would otherwise leave connections open.
      if (!pool.ending && !pool.ended) await pool.end();
    },
  };
}

export async function checkDbConnection(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
