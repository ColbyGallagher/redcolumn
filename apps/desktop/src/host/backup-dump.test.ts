import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempFolder } from '../../test/backup-helpers';
import { adminDump } from './backup-dump';
import { RunnerError } from './backup-reason';

const fake = fileURLToPath(new URL('../../test/fake-host-admin.mjs', import.meta.url));
const program = (...args: string[]) => ({ node: process.execPath, args: [fake, ...args] });
const spell = async (path: string) => path;
const request = (folder: string) => ({
  databaseUrl: 'postgres://redcolumn:fictional@127.0.0.1:1/redcolumn',
  blobDir: join(folder, 'blobs'),
  outDir: join(folder, 'out'),
  pgBinDir: folder,
});

test('the task gets the request on stdin and an environment of its own', async (t) => {
  const folder = tempFolder(t);
  const record = join(folder, 'record.json');
  const env = { ...process.env, NODE_OPTIONS: '--no-such-option', PGPASSWORD: 'leak' };
  await adminDump(program('record', record), { env, spell })(request(folder));
  const seen = JSON.parse(await readFile(record, 'utf8'));
  assert.deepEqual(seen.request, { task: 'backupInPlace', ...request(folder) });
  assert.equal(await realpath(seen.cwd), await realpath(folder));
  assert.ok(seen.path.startsWith(`${folder}${delimiter}`), seen.path);
  assert.equal(seen.pathVariables.length, 1);
  assert.deepEqual(seen.node, []);
});

test('each failure of the task is a reason', async (t) => {
  const folder = tempFolder(t);
  const cases: [string, string][] = [
    ['database_unavailable', 'database_unavailable'],
    ['database_auth_failed', 'database_unavailable'],
    ['disk_full', 'disk_full'],
    ['files_missing', 'files_missing'],
    ['pg_tools_unavailable', 'tools_unavailable'],
    ['backup_failed', 'dump_failed'],
    ['silent', 'dump_failed'],
    ['toString', 'dump_failed'],
  ];
  for (const [mode, code] of cases) {
    await assert.rejects(adminDump(program(mode), { spell })(request(folder)), (err) => {
      assert.deepEqual((err as RunnerError).reason, { code, at: 'data' }, mode);
      return true;
    });
  }
  await assert.rejects(adminDump({ node: join(folder, 'no-node'), args: [] }, { spell })(request(folder)), { message: 'tools_unavailable' });
});

test('cancelling ends the task', async (t) => {
  const folder = tempFolder(t);
  const controller = new AbortController();
  const running = adminDump(program('hang'), { spell })(request(folder), controller.signal);
  setTimeout(() => controller.abort(), 500);
  const started = Date.now();
  await assert.rejects(running, { message: 'cancelled' });
  assert.ok(Date.now() - started < 20_000);
});
