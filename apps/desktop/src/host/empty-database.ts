// Proof that a host holds no project and no file yet, so that its database may be changed although
// there is no backup of it. It is asked table by table and by name of the few that a set up and signed
// in, but unused, host has rows in: a table this code does not know counts as data.
import fs from 'node:fs/promises';
import { openSession } from './pgClient';

/** The migrations' own records, the first account and what signing in leaves. Nothing of a project. */
const MAY_HAVE_ROWS = new Set([
  'schema_migrations',
  'app_secret',
  'users',
  'sessions',
  'desktop_auth_codes',
  'desktop_refresh_tokens',
  'totp_challenges',
  'user_totp',
  'user_recovery_codes',
]);

export type Query = (sql: string) => Promise<(string | null)[][]>;

const TABLES = "SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')";
const NAME = /^[a-z_][a-z0-9_]*$/;

async function noRows(query: Query): Promise<boolean> {
  for (const [schema, table] of await query(TABLES)) {
    if (!schema || !table || !NAME.test(schema) || !NAME.test(table)) return false;
    const known = schema === 'public' && MAY_HAVE_ROWS.has(table);
    if (known && table !== 'users') continue;
    const rows = await query(`SELECT 1 FROM "${schema}"."${table}" LIMIT 2`);
    // A second account is someone who has joined.
    if (rows.length > (known ? 1 : 0)) return false;
  }
  return true;
}

async function noFiles(dir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
    // The server's note of PDFs it has tried to read is about the server, not the data.
    return entries.every((entry) => entry.isDirectory() || entry.name.startsWith('.pdf-attempts.json'));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export async function holdsNothing(query: Query, blobDir: string): Promise<boolean> {
  return (await noFiles(blobDir)) && (await noRows(query));
}

/** Over its own connection. Anything that cannot be asked means no. */
export async function isEmptyHost(databaseUrl: string, blobDir: string): Promise<boolean> {
  try {
    const url = new URL(databaseUrl);
    const session = await openSession(Number(url.port), decodeURIComponent(url.password), decodeURIComponent(url.pathname.slice(1)));
    try {
      return await holdsNothing((sql) => session.query(sql), blobDir);
    } finally {
      session.close();
    }
  } catch {
    return false;
  }
}
