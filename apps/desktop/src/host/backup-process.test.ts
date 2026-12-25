// The messages between the main process (backup-client.ts) and the backup process (backup-worker.ts),
// over a channel in memory: what crosses it is copied, as between processes.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RECOVERY_KEY, tempFolder } from '../../test/backup-helpers';
import { BACKUP_KEY, fakeDump, layout, request } from '../../test/backup-runner-helpers';
import type { Child } from '../token-ipc';
import { BackupClient } from './backup-client';
import { parseCall, parseReply } from './backup-protocol';
import { RunnerError } from './backup-reason';
import { BackupRunner, type Progress } from './backup-runner';
import { serveBackups, type Runner } from './backup-worker';

interface Wired extends Child {
  crash(): void;
  posted: unknown[];
  killed: boolean;
}

function wire(open: Parameters<typeof serveBackups>[1]): Wired {
  let toWorker: (message: unknown) => void = () => {};
  let toMain: (message: unknown) => void = () => {};
  let exit = () => {};
  const child: Wired = {
    posted: [],
    killed: false,
    post(message) {
      this.posted.push(message);
      const copy = structuredClone(message);
      setImmediate(() => !this.killed && toWorker(copy));
    },
    onMessage: (listener) => void (toMain = listener),
    onExit: (listener) => void (exit = listener),
    kill() {
      this.killed = true;
    },
    crash() {
      this.killed = true;
      exit();
    },
  };
  serveBackups(
    { post: (message) => void (!child.killed && toMain(structuredClone(message))), onMessage: (listener) => void (toWorker = listener) },
    open,
  );
  return child;
}

/** The channel's kill stops nothing, so only a test with a stub may give up on a call quickly. */
async function setUp(t: TestContext, stub?: Partial<Runner>, graceMs?: number) {
  const root = tempFolder(t);
  const { paths, drive } = await layout(root);
  const started: Wired[] = [];
  const client = new BackupClient(
    () => {
      const child = wire(() => (stub as Runner | undefined) ?? new BackupRunner({ paths, dump: fakeDump(() => 'a dump') }));
      started.push(child);
      return child;
    },
    { paths, admin: { node: process.execPath, args: [join(root, 'host-admin.mjs')] } },
    graceMs,
  );
  return { client, drive, started };
}

test('every call goes to the process and back', async (t) => {
  const { client, drive, started } = await setUp(t);
  assert.equal((await client.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY })).failures, 0);
  const steps: Progress[] = [];
  const { name } = await client.backUp(request(), { onProgress: (p) => steps.push(p) });
  assert.equal(steps[0]?.step, 'preparing');
  assert.equal((await client.list(BACKUP_KEY))[0]?.name, name);
  assert.deepEqual((await client.verify(BACKUP_KEY)).backups, [{ name, problem: null }]);
  assert.equal((await client.status(BACKUP_KEY)).folderProblem, null);
  assert.deepEqual((await client.decide(BACKUP_KEY, [])).unknown, []);
  await client.remove(BACKUP_KEY, name);
  assert.deepEqual(await client.list(BACKUP_KEY), []);
  await assert.rejects(client.list(Buffer.alloc(32)), (err) => (err as RunnerError).reason.code === 'wrong_key');
  assert.equal(started.length, 1);
  client.release();
  assert.ok(started[0]!.killed);
  await client.status();
  assert.equal(started.length, 2);
});

test('a second backup of a kind joins the first, and another kind waits for it', async (t) => {
  const { client, drive, started } = await setUp(t);
  await client.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
  const first = client.backUp(request());
  assert.equal(client.backUp(request()), first);
  const update = client.backUp(request({ kind: 'before-update' }));
  const results = await Promise.all([first, update]);
  assert.notEqual(results[0].name, results[1].name);
  assert.equal(started[0]!.posted.filter((m) => (m as { op?: string }).op === 'backUp').length, 2);
});

test('a process that ends fails what waits, and the next call starts another', async (t) => {
  const hang = () => new Promise<never>(() => {});
  const { client, started } = await setUp(t, { list: hang, status: hang });
  const waiting = [client.list(BACKUP_KEY), client.status()];
  client.release();
  assert.ok(!started[0]!.killed, 'calls are waiting');
  setImmediate(() => started[0]!.crash());
  for (const call of waiting) await assert.rejects(call, { message: 'process_crashed' });
  const again = client.list(BACKUP_KEY);
  assert.equal(started.length, 2);
  client.close();
  await assert.rejects(again, { message: 'process_crashed' });
});

test('a cancelled call that does not end ends the process', async (t) => {
  const { client, started } = await setUp(t, { verify: () => new Promise<never>(() => {}) }, 50);
  const controller = new AbortController();
  const running = client.verify(BACKUP_KEY, { signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(running, { message: 'cancelled' });
  assert.ok(started[0]!.killed);
  await assert.rejects(client.verify(BACKUP_KEY, { signal: controller.signal }), { message: 'cancelled' });
});

test('cancel reaches the runner', async (t) => {
  const { client, drive } = await setUp(t);
  await client.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
  const controller = new AbortController();
  const running = client.backUp(request(), { signal: controller.signal, onProgress: (p) => p.step === 'dumping' && controller.abort() });
  await assert.rejects(running, { message: 'cancelled' });
});

test('messages that are not right are ignored', () => {
  const good = { id: 1, op: 'backUp', ...request() };
  assert.ok(parseCall(good));
  for (const bad of [
    null,
    { ...good, id: 'one' },
    { ...good, op: 'toString' },
    { ...good, backupKey: 'text' },
    { ...good, backupKey: Buffer.alloc(16) },
    { ...good, pgBinDir: 'relative' },
    { ...good, kind: 'hourly' },
    { ...good, settings: { tlsPrivateKey: 'only one' } },
    { ...good, retention: { keepDaily: -1, keepWeekly: 0 } },
    { id: 1, op: 'setUp', parent: 'relative', backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY },
  ]) {
    assert.equal(parseCall(bad), null, JSON.stringify(bad));
  }
  assert.ok(parseReply({ id: 1, value: undefined }));
  assert.equal(parseReply({ id: 1 }), null);
  assert.equal(parseReply({ id: 1, reason: { code: 1, at: 'backup' } }), null);
  assert.equal(parseReply({ id: 1, progress: { step: 'unknown' } }), null);
});
