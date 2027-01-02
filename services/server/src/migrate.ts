import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const MIGRATION_LOCK_KEY = '724918302411891';
const MIGRATION_FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export interface MigrationFile {
  version: string;
  name: string;
  filename: string;
  /** With LF line endings, whatever the checkout has. */
  sql: string;
  /** Of `sql`: what a new schema_migrations row records. */
  checksum: string;
  /** Recorded checksums that differ from this file in line endings at most. */
  acceptedChecksums: string[];
}

export interface MigrationCheckResult {
  applied: string[];
  pending: string[];
  mismatched: string[];
  /** Versions recorded in schema_migrations with no file here: the database is newer than this build. */
  unknown: string[];
}

function unknownVersions(applied: ReadonlyMap<string, string>, files: readonly MigrationFile[]): string[] {
  const known = new Set(files.map((file) => file.version));
  return [...applied.keys()].filter((version) => !known.has(version)).sort();
}

/** Why `runMigrations` stopped, for a caller that has to say which. Earlier migrations may have been applied. */
export class MigrationRefusal extends Error {
  readonly code: 'database_newer' | 'migration_mismatch';
  constructor(code: MigrationRefusal['code'], message: string) {
    super(message);
    this.name = 'MigrationRefusal';
    this.code = code;
  }
}

export interface MigrationRunResult {
  appliedNow: string[];
  alreadyApplied: string[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function listMigrationFiles(migrationsDir: string = DEFAULT_MIGRATIONS_DIR): MigrationFile[] {
  const entries = readdirSync(migrationsDir).sort();
  const files: MigrationFile[] = [];
  const seenVersions = new Set<string>();
  for (const filename of entries) {
    if (!filename.endsWith('.sql')) continue;
    const match = MIGRATION_FILE_RE.exec(filename);
    if (!match) {
      throw new Error(`Invalid migration filename "${filename}": expected NNNN_description.sql`);
    }
    const version = match[1]!;
    const name = match[2]!;
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version "${version}"`);
    }
    seenVersions.add(version);
    const asCheckedOut = readFileSync(join(migrationsDir, filename), 'utf8');
    // Git's core.autocrlf decides the line endings, so they are not part of the migration. LF is what
    // servers built from LF files have always recorded.
    const sql = asCheckedOut.replaceAll('\r\n', '\n');
    const checksum = sha256(sql);
    // Earlier servers recorded the bytes they read: LF, CRLF throughout, or a mix as in this very file.
    const acceptedChecksums = [checksum, sha256(sql.replaceAll('\n', '\r\n')), sha256(asCheckedOut)];
    files.push({ version, name, filename, sql, checksum, acceptedChecksums });
  }
  return files;
}

async function ensureMigrationsTable(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function withMigrationLock<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

/** Recorded checksums by version. One that differs from its file only in line endings reads as the file's. */
function appliedChecksums(
  rows: readonly { version: string; checksum: string }[],
  files: readonly MigrationFile[],
): Map<string, string> {
  const byVersion = new Map(files.map((file) => [file.version, file]));
  return new Map(
    rows.map(({ version, checksum }) => {
      const file = byVersion.get(version);
      return [version, file?.acceptedChecksums.includes(checksum) ? file.checksum : checksum];
    }),
  );
}

export async function checkMigrations(
  pool: pg.Pool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<MigrationCheckResult> {
  const files = listMigrationFiles(migrationsDir);
  return withMigrationLock(pool, async (client) => {
    const existsRes = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`,
    );
    let appliedMap = new Map<string, string>();
    if (existsRes.rows[0]?.exists) {
      const rows = await client.query<{ version: string; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations ORDER BY version ASC',
      );
      appliedMap = appliedChecksums(rows.rows, files);
    }

    const applied: string[] = [];
    const pending: string[] = [];
    const mismatched: string[] = [];
    for (const file of files) {
      const existingChecksum = appliedMap.get(file.version);
      if (existingChecksum === undefined) {
        pending.push(file.filename);
      } else if (existingChecksum !== file.checksum) {
        mismatched.push(file.filename);
      } else {
        applied.push(file.filename);
      }
    }
    return { applied, pending, mismatched, unknown: unknownVersions(appliedMap, files) };
  });
}

export async function runMigrations(
  pool: pg.Pool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
  /** Once aborted, the migration under way is finished and no other is started. */
  signal?: AbortSignal,
  /** Only these versions, to make the schema a backup had. */
  only?: ReadonlySet<string>,
): Promise<MigrationRunResult> {
  const files = listMigrationFiles(migrationsDir).filter((file) => !only || only.has(file.version));
  return withMigrationLock(pool, async (client) => {
    await ensureMigrationsTable(client);
    const existingRes = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version ASC',
    );
    const appliedMap = appliedChecksums(existingRes.rows, files);

    const unknown = unknownVersions(appliedMap, files);
    if (unknown.length > 0) {
      throw new MigrationRefusal(
        'database_newer',
        `Database has migrations this build does not know (${unknown.join(', ')}); it was migrated by a newer version`,
      );
    }

    const alreadyApplied: string[] = [];
    const appliedNow: string[] = [];

    for (const file of files) {
      const existingChecksum = appliedMap.get(file.version);
      if (existingChecksum !== undefined) {
        if (existingChecksum !== file.checksum) {
          throw new MigrationRefusal(
            'migration_mismatch',
            `Migration ${file.filename} checksum mismatch (applied migration was modified)`,
          );
        }
        alreadyApplied.push(file.filename);
        continue;
      }

      signal?.throwIfAborted();
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [file.version, file.name, file.checksum],
        );
        await client.query('COMMIT');
        appliedNow.push(file.filename);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { appliedNow, alreadyApplied };
  });
}
