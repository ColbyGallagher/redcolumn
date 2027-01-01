// Loads a backup's database for hosting on a person's own computer, where the database is the
// superuser's and the backup may come from anywhere.
//
// None of the dump's objects is made. The schema comes from this build's own migrations, up to those the
// backup had applied, and only the rows come from the dump. A load of rows still runs some SQL of the
// dump's (its COPY statements, search path and sequence settings), so it runs as a role made for this one
// load: not a superuser, no program or file access on the computer, and no right to make or change any
// object. A dump that lists anything our migrations do not make, or whose text for those is not as
// pg_dump writes it, is refused outright.
//
// `redcolumn-admin restore` does not come through here (admin.ts).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type pg from 'pg';
import { AdminError, buildPgToolEnv, MANIFEST_FILENAME, pgToolPath, validateBackupManifest } from './admin.ts';
import { readArchiveEntries, UnreadableArchive, writtenByPgDump } from './archiveText.ts';
import { runMigrations } from './migrate.ts';

const execFileAsync = promisify(execFile);
const OUTPUT_LIMIT = 10 * 1024 * 1024;

export interface UntrustedRestoreOptions {
  /** A pool of the superuser on the same database. */
  pool: pg.Pool;
  binDir?: string;
  requireAuth?: string;
  /** For the test that the role holds without it. */
  checkText?: (dumpFile: string) => Promise<void>;
}

const notTrusted = (why: string) => new AdminError('backup_not_trusted', why);

function toolEnv(databaseUrl: string, requireAuth: string | undefined): NodeJS.ProcessEnv {
  const env = buildPgToolEnv(databaseUrl);
  if (requireAuth !== undefined) env.PGREQUIREAUTH = requireAuth;
  return env;
}

/** What `pg_restore --list` says an archive holds: kind, schema and name, without numbers and owner. */
async function listArchive(file: string, binDir: string | undefined): Promise<string[]> {
  const { stdout } = await execFileAsync(pgToolPath('pg_restore', binDir), ['--list', file], { maxBuffer: OUTPUT_LIMIT, windowsHide: true });
  const entries: string[] = [];
  for (const line of stdout.split('\n')) {
    if (line.startsWith(';') || line.trim() === '') continue;
    const entry = /^\d+; \d+ \d+ (.*) [^ ]*$/.exec(line.trimEnd());
    if (!entry) throw notTrusted('an entry of the archive cannot be read');
    entries.push(entry[1]!);
  }
  return entries;
}

async function checkArchiveText(dumpFile: string): Promise<void> {
  const entries = await readArchiveEntries(dumpFile).catch((err) => {
    throw err instanceof UnreadableArchive ? notTrusted('the archive cannot be read') : err;
  });
  if (!writtenByPgDump(entries)) throw notTrusted('the archive holds a statement pg_dump does not write');
}

/** Everything a dump of this database may list: its own objects, and rows for its tables and sequences. */
async function allowedEntries(databaseUrl: string, options: UntrustedRestoreOptions, scratch: string): Promise<Set<string>> {
  try {
    await execFileAsync(pgToolPath('pg_dump', options.binDir), ['-Fc', '--schema-only', '--no-owner', '--no-acl', '-f', scratch], {
      env: toolEnv(databaseUrl, options.requireAuth),
      maxBuffer: OUTPUT_LIMIT,
      windowsHide: true,
    });
    const allowed = new Set(await listArchive(scratch, options.binDir));
    for (const entry of [...allowed]) {
      if (entry.startsWith('TABLE ')) allowed.add(`TABLE DATA ${entry.slice('TABLE '.length)}`);
      else if (/^SEQUENCE (?!OWNED BY )/.test(entry)) allowed.add(`SEQUENCE SET ${entry.slice('SEQUENCE '.length)}`);
    }
    return allowed;
  } finally {
    await rm(scratch, { force: true });
  }
}

/**
 * A role for loading rows and nothing else. It signs in as itself, so SQL it is given cannot go back
 * to being anyone else. `drop` removes it and whatever it came to own.
 */
export async function createRestoreRole(pool: pg.Pool, databaseUrl: string): Promise<{ databaseUrl: string; drop(): Promise<void> }> {
  // Hex only, so both can be written into the statement.
  const name = `rc_restore_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  // BYPASSRLS: the tables force row security, with no policy under which rows may be added.
  await pool.query(
    `CREATE ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS PASSWORD '${password}'`,
  );
  const drop = async () => {
    await pool.query(`DROP OWNED BY ${name}`);
    await pool.query(`DROP ROLE ${name}`);
  };
  try {
    await pool.query(`GRANT USAGE ON SCHEMA public TO ${name}`);
    await pool.query(`GRANT INSERT ON ALL TABLES IN SCHEMA public TO ${name}`);
    await pool.query(`GRANT USAGE, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${name}`);
  } catch (err) {
    await drop().catch(() => undefined);
    throw err;
  }
  const url = new URL(databaseUrl);
  url.username = name;
  url.password = password;
  return { databaseUrl: url.toString(), drop };
}

/**
 * Whether pg_restore failed because the role may not do what it was asked: PostgreSQL's own words, as it
 * writes them. A disk that refuses the server says "Permission denied", which is no sign of the dump.
 */
export const refusedByRole = (stderr: string): boolean => /ERROR: +(permission denied|must be (superuser|owner|a member))/.test(stderr);

/** Takes the foreign keys off for the load, which is not in their order. Putting them back checks every row. */
async function withoutForeignKeys(pool: pg.Pool, load: () => Promise<void>): Promise<void> {
  const { rows } = await pool.query<{ table: string; name: string; definition: string }>(
    `SELECT conrelid::regclass::text AS table, quote_ident(conname) AS name, pg_get_constraintdef(oid) AS definition
     FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
  );
  for (const key of rows) await pool.query(`ALTER TABLE ${key.table} DROP CONSTRAINT ${key.name}`);
  await load();
  for (const key of rows) await pool.query(`ALTER TABLE ${key.table} ADD CONSTRAINT ${key.name} ${key.definition}`);
}

/**
 * `dumpFile` lies in a backup directory that has been verified, beside its manifest. The database
 * must be empty: hosting restores into one it has just made.
 */
export async function restoreUntrusted(databaseUrl: string, dumpFile: string, options: UntrustedRestoreOptions): Promise<void> {
  const { pool, binDir } = options;
  const manifest = validateBackupManifest(JSON.parse(await readFile(join(dirname(dumpFile), MANIFEST_FILENAME), 'utf8')));
  const listed = await listArchive(dumpFile, binDir);
  await (options.checkText ?? checkArchiveText)(dumpFile);

  const { rows: present } = await pool.query(
    `SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace
     UNION ALL SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace LIMIT 1`,
  );
  if (present.length > 0) throw new Error('the database to restore into is not empty');

  await runMigrations(pool, undefined, undefined, new Set(manifest.appliedMigrations));
  const allowed = await allowedEntries(databaseUrl, options, `${dumpFile}.schema`);
  const extra = listed.find((entry) => !allowed.has(entry));
  if (extra !== undefined) throw notTrusted('the archive holds something the migrations do not make');

  // Migrations may have written rows of their own: the backup's take their place.
  const { rows: tables } = await pool.query<{ name: string }>(
    `SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public'`,
  );
  await pool.query(`TRUNCATE ${tables.map((t) => `public.${t.name}`).join(', ')} CASCADE`);

  const role = await createRestoreRole(pool, databaseUrl);
  try {
    await withoutForeignKeys(pool, async () => {
      const env = toolEnv(role.databaseUrl, options.requireAuth);
      await execFileAsync(
        pgToolPath('pg_restore', binDir),
        ['--data-only', '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error', '-d', env.PGDATABASE!, dumpFile],
        { env, maxBuffer: OUTPUT_LIMIT, windowsHide: true },
      ).catch((err: Error & { stderr?: string }) => {
        // Only SQL of the dump's own can ask for something the role may not do.
        throw refusedByRole(err.stderr ?? '') ? notTrusted('the role was refused') : err;
      });
    });
  } finally {
    await role.drop();
  }
}

/**
 * What a restore ends: whatever lets someone in without their password and second factor, so that a
 * session or link revoked after the backup was made does not come back with it. Accounts, memberships
 * and passwords do come back as they were at the backup: one removed or changed since is so again.
 * The value says which rows.
 */
export const ENDED_BY_RESTORE: Record<string, string> = {
  sessions: 'TRUE',
  desktop_auth_codes: 'TRUE',
  desktop_refresh_tokens: 'TRUE',
  totp_challenges: 'TRUE',
  // A link not yet used makes an account. One already used is only a record.
  invites: 'accepted_at IS NULL',
};

/** Looked at and kept: what a person signs in with, and what opens nothing by itself. */
export const KEPT_BY_RESTORE: readonly string[] = [
  'app_secret',
  'user_totp',
  'user_recovery_codes',
  'review_sessions',
  'review_session_documents',
  'review_session_reviewers',
];

export async function endSignIns(pool: pg.Pool): Promise<void> {
  for (const [table, rows] of Object.entries(ENDED_BY_RESTORE)) {
    // An older backup's schema may not have the table yet.
    const { rows: found } = await pool.query<{ there: boolean }>('SELECT to_regclass($1) IS NOT NULL AS there', [`public.${table}`]);
    if (found[0]!.there) await pool.query(`DELETE FROM ${table} WHERE ${rows}`);
  }
}
