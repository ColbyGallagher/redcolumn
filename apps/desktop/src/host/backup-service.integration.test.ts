// The backup before an update with the real programs. Windows only, and skipped unless
// REDCOLUMN_PG_BIN names PostgreSQL's `bin` folder:
//
//   REDCOLUMN_PG_BIN=<folder>/bin pnpm --filter @nb/desktop test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { PORTS } from '../../test/own-ports';
import { INPUT, realWorld, skipReal } from '../../test/real-host';
import { openWithRecoveryKey } from './backup-repo';
import { listBackups } from './backup-read';
import { parseRecoveryKey } from './recovery-key';

describe('updating a real host', { skip: skipReal, timeout: 900_000 }, () => {
  let world: Awaited<ReturnType<typeof realWorld>>;
  before(async () => {
    world = await realWorld(PORTS.update);
  });
  after(async () => {
    await world?.close();
  });

  /** As an app update brings one. */
  const migration = (name: string, sql: string) => fs.writeFile(path.join(world.bundle, 'migrations', name), `${sql}\n`);

  test('needs no backup while the host is empty, and makes one first once it is not', async () => {
    const studio = world.workspace('studio');
    const service = studio.open();
    await service.initialize();
    const made = await service.controller.setUp(INPUT);
    assert.equal(made.phase, 'stopped', `setup: ${made.failure?.code}`);

    await migration('9001_first_update.sql', 'CREATE TABLE first_update (id TEXT PRIMARY KEY);');
    const first = await service.controller.start();
    assert.equal(first.phase, 'running', `an unused host is proved empty: ${first.failure?.code}`);
    const applied = async () => (await studio.sql("SELECT version FROM schema_migrations WHERE version LIKE '9%' ORDER BY version")).map((r) => r[0]);
    assert.equal((await applied()).length, 1);
    // Signing in leaves rows, which are not anyone's work.
    await studio.signIn();
    await studio.addWork('Kestrel Road', 3);
    await service.controller.stop();

    await migration('9002_second_update.sql', 'CREATE TABLE second_update (id TEXT PRIMARY KEY);');
    const refused = await service.controller.start();
    assert.equal(refused.failure?.code, 'update_backup_failed');
    assert.equal((await service.status()).updateRefused, 'no_folder');

    const drive = path.join(world.root, 'usb');
    await fs.mkdir(drive);
    assert.deepEqual(await service.chooseFolder(drive), { ok: true });
    const key = (await service.recoveryKey())!;
    assert.deepEqual(await service.confirmRecoveryKey(key.split('-').at(-1)!), { ok: true });
    const retried = await service.controller.retry();
    assert.equal(retried.phase, 'running', `after choosing a folder: ${retried.failure?.code}`);
    assert.equal((await applied()).length, 2);

    const parsed = parseRecoveryKey(key);
    assert.ok(parsed.ok);
    const config = await studio.parts.readConfig();
    const backups = await listBackups(await openWithRecoveryKey(config!.backup.folder!, parsed.key));
    assert.deepEqual(backups.map((b) => [b.kind, b.status]), [['before-update', 'ok']]);
    assert.deepEqual(await fs.readdir(studio.paths.staging), []);
    await service.shutdown();
  });
});
