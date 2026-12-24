import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createPool } from './db.ts';
import { checkMigrations, listMigrationFiles, runMigrations } from './migrate.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

// A checkout with core.autocrlf=true holds CRLF migration files, any other holds LF ones. A database
// must move between servers built from either.

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const FIRST = '0001_rooms.sql';
const SECOND = '0002_doors.sql';
const LF: Record<string, string> = {
  [FIRST]: 'CREATE TABLE rooms (\n  id TEXT PRIMARY KEY\n);\n',
  [SECOND]: 'CREATE TABLE doors (\n  id TEXT PRIMARY KEY,\n  room TEXT REFERENCES rooms\n);\n',
};
const crlf = (text: string): string => text.replaceAll('\n', '\r\n');
/** Only the first line's ending changed. */
const endFirstLineWith = (ending: string, text: string): string => {
  const at = text.indexOf('\n');
  return text.slice(0, at) + ending + text.slice(at + 1);
};
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

type Ending = 'lf' | 'crlf' | 'mixed';
const AS: Record<Ending, (text: string) => string> = {
  lf: (text) => text,
  crlf,
  mixed: (text) => endFirstLineWith('\r\n', text),
};

const dirs: string[] = [];

/** A migrations folder holding the first `count` files, with the given line endings. */
async function checkout(ending: Ending, count = 2): Promise<string> {
  const dir = makeTempDir('rc-line-endings-');
  dirs.push(dir);
  for (const name of [FIRST, SECOND].slice(0, count)) await writeFile(join(dir, name), AS[ending](LF[name]!));
  return dir;
}

after(() => {
  for (const dir of dirs) removeTempDir(dir);
});

describe('migration checksums', () => {
  it('are the LF checksum whichever way the files were checked out', async () => {
    for (const ending of ['lf', 'crlf', 'mixed'] as const) {
      const files = listMigrationFiles(await checkout(ending));
      assert.deepEqual(files.map((f) => f.checksum), [sha256(LF[FIRST]!), sha256(LF[SECOND]!)], ending);
      assert.deepEqual(files.map((f) => f.sql), [LF[FIRST], LF[SECOND]], ending);
    }
  });
});

describe('migration line endings (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let admin: pg.Pool;
  const created: { name: string; pool: pg.Pool }[] = [];

  before(() => {
    admin = createPool(DATABASE_URL!);
  });

  after(async () => {
    for (const { name, pool } of created) {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    await admin?.end();
  });

  async function emptyDatabase(): Promise<pg.Pool> {
    const name = `rc_eol_${randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${name}`;
    const pool = createPool(url.toString());
    created.push({ name, pool });
    return pool;
  }

  /** A database as an earlier server left it: each row holds the checksum of the bytes it read. */
  async function databaseFrom(ending: Ending, count = 2): Promise<pg.Pool> {
    const pool = await emptyDatabase();
    const dir = await checkout(ending, count);
    await runMigrations(pool, dir);
    for (const file of listMigrationFiles(dir)) {
      const bytes = await readFile(join(dir, file.filename), 'utf8');
      await pool.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [sha256(bytes), file.version]);
    }
    return pool;
  }

  const stored = async (pool: pg.Pool): Promise<string[]> =>
    (await pool.query<{ checksum: string }>('SELECT checksum FROM schema_migrations ORDER BY version')).rows.map(
      (row) => row.checksum,
    );

  for (const [made, opened] of [
    ['crlf', 'lf'],
    ['lf', 'crlf'],
    ['crlf', 'crlf'],
    ['mixed', 'mixed'],
    ['lf', 'mixed'],
    ['crlf', 'mixed'],
  ] as const) {
    it(`opens a database made from ${made} files with ${opened} files, leaving its checksums alone`, async () => {
      const pool = await databaseFrom(made);
      const before = await stored(pool);
      const dir = await checkout(opened);
      assert.deepEqual(await checkMigrations(pool, dir), {
        applied: [FIRST, SECOND],
        pending: [],
        mismatched: [],
        unknown: [],
      });
      assert.deepEqual(await runMigrations(pool, dir), { appliedNow: [], alreadyApplied: [FIRST, SECOND] });
      assert.deepEqual(await stored(pool), before);
    });
  }

  for (const [made, opened] of [
    ['crlf', 'lf'],
    ['lf', 'crlf'],
  ] as const) {
    it(`applies a pending migration from ${opened} files to a database made from ${made} files`, async () => {
      const pool = await databaseFrom(made, 1);
      const [first] = await stored(pool);
      const dir = await checkout(opened);
      assert.deepEqual((await checkMigrations(pool, dir)).pending, [SECOND]);
      assert.deepEqual(await runMigrations(pool, dir), { appliedNow: [SECOND], alreadyApplied: [FIRST] });
      // The new row is the LF checksum, which servers built from LF files have always expected.
      assert.deepEqual(await stored(pool), [first, sha256(LF[SECOND]!)]);
    });
  }

  it('refuses a lone carriage return, a byte order mark and a missing last newline', async () => {
    const pool = await databaseFrom('lf');
    for (const change of [
      (text: string) => endFirstLineWith('\r', text),
      (text: string) => `\uFEFF${text}`,
      (text: string) => text.trimEnd(),
    ]) {
      const dir = await checkout('lf');
      await writeFile(join(dir, FIRST), change(LF[FIRST]!));
      assert.deepEqual((await checkMigrations(pool, dir)).mismatched, [FIRST], String(change));
    }
  });

  for (const made of ['lf', 'crlf'] as const) {
    for (const opened of ['lf', 'crlf'] as const) {
      it(`refuses a changed migration: database from ${made} files, ${opened} files`, async () => {
        const pool = await databaseFrom(made);
        const dir = await checkout(opened);
        await writeFile(join(dir, FIRST), AS[opened](LF[FIRST]!.replace('  id', '    id')));
        assert.deepEqual((await checkMigrations(pool, dir)).mismatched, [FIRST]);
        await assert.rejects(runMigrations(pool, dir), {
          message: `Migration ${FIRST} checksum mismatch (applied migration was modified)`,
        });
      });
    }
  }
});
