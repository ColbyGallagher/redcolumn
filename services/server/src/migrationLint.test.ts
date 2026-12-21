import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DEFAULT_MIGRATIONS_DIR } from './migrate.ts';
import { lintMigrations, lintMigrationSql } from './migrationLint.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

describe('migration lint', () => {
  let tempRoot: string;

  before(async () => {
    tempRoot = makeTempDir('rc-mig-lint-');
  });

  after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('passes cleanly on all checked-in migrations in services/server/migrations/', () => {
    const result = lintMigrations(DEFAULT_MIGRATIONS_DIR);
    assert.equal(
      result.ok,
      true,
      `Expected repository migrations to pass lint, got:\n${result.issues.map((i) => `  ${i.file}:${i.line} [${i.rule}] ${i.message}`).join('\n')}`,
    );
    assert.ok(result.filesChecked >= 7);
    assert.deepEqual(result.issues, []);
  });

  it('accepts additive migrations, DROP NOT NULL, DROP POLICY, and destructive keywords inside comments/strings', () => {
    const sql = `
      -- Note: never DROP TABLE or TRUNCATE without expand-then-contract.
      /* Also ignore DROP COLUMN and ALTER COLUMN foo TYPE inside block comments */
      CREATE TABLE widgets (
        id TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT 'DROP TABLE widgets; TRUNCATE widgets;'
      );
      ALTER TABLE widgets
        ADD COLUMN label TEXT,
        ALTER COLUMN note DROP NOT NULL;
      DROP POLICY IF EXISTS widgets_read ON widgets;
      CREATE OR REPLACE FUNCTION touch_widget() RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 'DROP TABLE widgets';
      END;
      $$;
    `;
    const issues = lintMigrationSql('0008_widgets.sql', sql);
    assert.deepEqual(issues, []);
  });

  it('rejects unannotated DROP TABLE, DROP COLUMN, ALTER COLUMN ... TYPE, and TRUNCATE', () => {
    const dropTable = lintMigrationSql('0008_drop_tbl.sql', 'DROP TABLE old_items;');
    assert.equal(dropTable.length, 1);
    assert.equal(dropTable[0]!.rule, 'destructive-drop-table');

    const dropCol = lintMigrationSql('0008_drop_col.sql', 'ALTER TABLE projects DROP COLUMN legacy_code;');
    assert.equal(dropCol.length, 1);
    assert.equal(dropCol[0]!.rule, 'destructive-drop-column');

    const dropColShorthand = lintMigrationSql('0008_drop_col2.sql', 'ALTER TABLE projects DROP IF EXISTS legacy_code;');
    assert.equal(dropColShorthand.length, 1);
    assert.equal(dropColShorthand[0]!.rule, 'destructive-drop-column');

    const alterType = lintMigrationSql(
      '0008_alter_type.sql',
      'ALTER TABLE projects ALTER COLUMN name SET DATA TYPE VARCHAR(64);',
    );
    assert.equal(alterType.length, 1);
    assert.equal(alterType[0]!.rule, 'destructive-alter-column-type');

    const alterTypeShort = lintMigrationSql('0008_alter_type2.sql', 'ALTER TABLE projects ALTER name TYPE INTEGER;');
    assert.equal(alterTypeShort.length, 1);
    assert.equal(alterTypeShort[0]!.rule, 'destructive-alter-column-type');

    const truncate = lintMigrationSql('0008_truncate.sql', 'TRUNCATE TABLE sessions;');
    assert.equal(truncate.length, 1);
    assert.equal(truncate[0]!.rule, 'destructive-truncate');
  });

  it('allows explicitly annotated destructive changes with a reason, and rejects empty reasons', () => {
    const annotated = `
      -- migration-lint:allow-destructive contract phase after v1.2 backfill
      DROP TABLE legacy_staging;

      ALTER TABLE projects
        -- migration-lint:allow-destructive removed after dual-write window
        DROP COLUMN old_slug,
        ALTER COLUMN code TYPE TEXT; -- migration-lint:allow-destructive widening varchar to text

      -- migration-lint:allow-destructive ephemeral cache table
      TRUNCATE temp_cache;
    `;
    assert.deepEqual(lintMigrationSql('0008_contract.sql', annotated), []);

    const emptyReason = `
      -- migration-lint:allow-destructive
      DROP TABLE legacy_staging;
    `;
    const issues = lintMigrationSql('0008_bad_annotation.sql', emptyReason);
    assert.deepEqual(
      issues.map((i) => i.rule),
      ['empty-allow-reason', 'destructive-drop-table'],
    );
  });

  it('does not leak an inline allow-destructive comment to the next line or statement', () => {
    const sql = `
      ALTER TABLE projects
        DROP COLUMN old_a, -- migration-lint:allow-destructive contract phase
        DROP COLUMN old_b;
    `;
    const issues = lintMigrationSql('0008_inline_leak.sql', sql);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.rule, 'destructive-drop-column');
    assert.equal(issues[0]!.line, 4);
  });

  it('handles PostgreSQL escape strings (E\'...\'), double-quoted identifiers, and tables named "type"', () => {
    const safeSql = `
      INSERT INTO notes (body) VALUES (E'don\\'t DROP TABLE users;');
      ALTER TABLE type ADD COLUMN label TEXT;
    `;
    assert.deepEqual(lintMigrationSql('0008_safe_lex.sql', safeSql), []);

    const quotedIdentDrop = `ALTER TABLE "foo'bar" DROP COLUMN secret;`;
    const issues = lintMigrationSql('0008_quoted_ident.sql', quotedIdentDrop);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.rule, 'destructive-drop-column');

    const alterColNamedType = `ALTER TABLE type ALTER COLUMN type TYPE TEXT;`;
    const typeIssues = lintMigrationSql('0008_col_type.sql', alterColNamedType);
    assert.equal(typeIssues.length, 1);
    assert.equal(typeIssues[0]!.rule, 'destructive-alter-column-type');
  });

  it('catches invalid filenames, duplicate versions, and sequence gaps', async () => {
    const badDir = await mkdtemp(join(tempRoot, 'seq-'));
    await writeFile(join(badDir, '0001_init.sql'), 'CREATE TABLE a (id TEXT PRIMARY KEY);\n');
    await writeFile(join(badDir, '0001_dup.sql'), 'CREATE TABLE b (id TEXT PRIMARY KEY);\n');
    await writeFile(join(badDir, '0003_gap.sql'), 'CREATE TABLE c (id TEXT PRIMARY KEY);\n');
    await writeFile(join(badDir, 'bad-name.sql'), 'CREATE TABLE d (id TEXT PRIMARY KEY);\n');

    const result = lintMigrations(badDir);
    assert.equal(result.ok, false);
    const rules = result.issues.map((i) => i.rule);
    assert.ok(rules.includes('duplicate-version'), `Expected duplicate-version in ${rules.join(', ')}`);
    assert.ok(rules.includes('non-sequential-version'), `Expected non-sequential-version in ${rules.join(', ')}`);
    assert.ok(rules.includes('filename-format'), `Expected filename-format in ${rules.join(', ')}`);
  });
});
