// Backups on a slow or hung folder, and what is said when one is stopped from outside.
import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { RECOVERY_KEY, tempFolder } from '../../test/backup-helpers';
import { BACKUP_KEY, fakeDump, layout, request } from '../../test/backup-runner-helpers';
import type { Child } from '../token-ipc';
import { BackupClient } from './backup-client';
import { backupKeys } from './backup-format';
import { writeSealed } from './backup-io';
import { RunnerError } from './backup-reason';
import { BackupRunner, savedStatus, type RunnerDeps } from './backup-runner';
import { stateStore } from './backup-state';
import { serveBackups } from './backup-worker';

const MIB = 1024 * 1024;
const code = (expected: string) => (err: unknown) => (assert.equal((err as RunnerError).reason?.code, expected, String(err)), true);

test('a large file is flushed as it is written, not only at its end', async () => {
  let unflushed = 0;
  let most = 0;
  let flushes = 0;
  const handle = {
    async write(_: Buffer, __: number, length: number) {
      most = Math.max(most, (unflushed += length));
      return { bytesWritten: length };
    },
    async sync() {
      flushes++;
      unflushed = 0;
    },
  } as unknown as FileHandle;
  await writeSealed(handle, backupKeys(BACKUP_KEY, Buffer.alloc(16, 1)), 'object', 'a'.repeat(64), 70 * MIB, async () => {});
  assert.ok(flushes >= 2, `${flushes} flushes`);
  assert.ok(most <= 65 * MIB, `${most} bytes without a flush`);
});

/** A client and a runner over a channel in memory. The runner gets as far as writing and then hangs. */
async function hung(t: TestContext, deps: Partial<RunnerDeps>, graceMs: number, stallMs?: number) {
  const { paths, drive } = await layout(tempFolder(t));
  const make = (extra: Partial<RunnerDeps> = {}) => new BackupRunner({ paths, dump: fakeDump(() => 'a dump'), ...extra });
  await make().setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
  let reached = () => {};
  const writing = new Promise<void>((resolve) => (reached = resolve));
  let killed = false;
  let toWorker: (message: unknown) => void = () => {};
  let toMain: (message: unknown) => void = () => {};
  const child: Child = {
    post: (message) => void setImmediate(() => !killed && toWorker(structuredClone(message))),
    onMessage: (listener) => void (toMain = listener),
    onExit: () => {},
    kill: () => void (killed = true),
  };
  serveBackups(
    { post: (message) => void (!killed && toMain(structuredClone(message))), onMessage: (listener) => void (toWorker = listener) },
    () => make({ write: () => (reached(), new Promise(() => {})), ...deps }),
  );
  const client = new BackupClient(() => child, { paths, admin: { node: process.execPath, args: [] } }, graceMs, stallMs);
  const saved = () => savedStatus(stateStore(paths.stateFile));
  t.after(() => void client.close());
  return { client, writing, saved, killed: () => killed };
}

test('a backup ended for making no progress says so, and not that it crashed', async (t) => {
  const { client, saved } = await hung(t, {}, 500, 1000);
  await assert.rejects(client.backUp(request()), code('folder_unreachable'));
  const status = await saved();
  assert.deepEqual([status.lastError, status.failures], [{ code: 'folder_unreachable', at: 'backup' }, 1]);
});

test('closing cancels what runs and lets it save why, before the process is ended', async (t) => {
  const { client, writing, saved, killed } = await hung(t, {}, 500);
  const running = assert.rejects(client.backUp(request()), code('cancelled'));
  await writing;
  assert.ok(client.backingUp);
  await client.close();
  assert.ok(killed());
  await running;
  assert.deepEqual((await saved()).lastError, { code: 'cancelled', at: 'backup' });
  assert.equal(client.backingUp, false);
});

test('a computer that slept past the limit is given a moment to show that the call is moving', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: { id?: number; op?: string }[] = [];
  let reply: (message: unknown) => void = () => {};
  const child: Child = { post: (m) => void sent.push(m as never), onMessage: (listener) => void (reply = listener), onExit: () => {}, kill: () => {} };
  const client = new BackupClient(() => child, { paths: {} as never, admin: { node: '', args: [] } }, 50, 1000);
  const listing = client.list(BACKUP_KEY);
  await new Promise((resolve) => setImmediate(resolve));
  const { id } = sent.at(-1)!;
  // Waking: the limit has passed before what is waiting to arrive has.
  t.mock.timers.tick(1000);
  assert.equal(sent.at(-1)!.op, 'list');
  reply({ id, alive: true });
  t.mock.timers.tick(999);
  reply({ id, value: [] });
  assert.deepEqual(await listing, []);
});
