import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.ts';

export * from './schema.ts';

export interface DbHandle {
  db: Kysely<Database>;
  pool: pg.Pool;
  close: () => Promise<void>;
}

/** A pool's event for a client whose connection failed: once for each, whatever it was doing. */
const CONNECTION_LOST = 'connection-lost';

/** Calls `report` for each of the pool's connections that fails. Returns how to stop. */
export function onConnectionLost(pool: pg.Pool, report: (err: Error) => void): () => void {
  const events = pool as NodeJS.EventEmitter;
  events.on(CONNECTION_LOST, report);
  return () => void events.off(CONNECTION_LOST, report);
}

// 57P0x: the server is shutting down or starting. 08xxx: the connection failed. The rest are the
// system's own words for a host or network that cannot be reached.
const LOST_CODES = /^(57P0[123]|08\w{3}|ECONN\w+|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/;

/**
 * Whether an error from a database call means that the connection was lost, or could not be made.
 * The same codes come from files and sockets, so ask only about what the database threw.
 */
export function isLostConnection(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  return (typeof code === 'string' && LOST_CODES.test(code)) || /Connection terminated|not queryable/.test(err.message);
}

export function createPool(databaseUrl: string, Client: typeof pg.Client = pg.Client): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, Client });
  // Idle pooled clients emit 'error' when Postgres terminates a backend (e.g. server restart
  // or DROP DATABASE ... WITH (FORCE) in tests); pg.Pool discards and replaces them.
  pool.on('error', () => {});
  // pg.Pool takes its listener off a client while it is checked out, and a connection that fails
  // then (Postgres restarting) would be an uncaughtException and end the process. The query under
  // way, or the next one, fails instead, and the pool drops the client when it is released.
  pool.on('connect', (client) => {
    client.once('error', (err) => void (pool as NodeJS.EventEmitter).emit(CONNECTION_LOST, err));
    client.on('error', () => {});
  });
  return pool;
}

export function createDb(databaseUrl: string, Client?: typeof pg.Client): DbHandle {
  const pool = createPool(databaseUrl, Client);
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
