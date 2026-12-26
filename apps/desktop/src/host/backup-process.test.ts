// The messages between the main process (backup-client.ts) and the backup process (backup-worker.ts),
// over a channel in memory: what crosses it is copied, as between processes.
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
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

function wire(open: Parameters<typeof serveBackups>[1], beatMs?: number): Wired {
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
    beatMs,
  );
  return child;
}

/** The channel's kill stops nothing, so only a test with a stub may give up on a call quickly. */
async function setUp(t: TestContext, stub?: Partial<Runner>, graceMs?: number, stallMs?: number) {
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
    stallMs,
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

test('the files that make a source invalid are named to the main process', async (t) => {
  const entries = ['projects/alpha/plan', 'projects/alpha/PLAN'];
  const { client } = await setUp(t, { list: () => Promise.reject(Object.assign(new RunnerError('source_invalid'), { reason: { code: 'source_invalid', at: 'backup', entries } })) });
  await assert.rejects(client.list(BACKUP_KEY), (err) => {
    assert.deepEqual((err as RunnerError).reason.entries, entries);
    return true;
  });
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
  const { client, started } = await setUp(t, { list: hang, status: hang }, 50);
  const waiting = [client.list(BACKUP_KEY), client.status()];
  client.release();
  assert.ok(!started[0]!.killed, 'calls are waiting');
  setImmediate(() => started[0]!.crash());
  for (const call of waiting) await assert.rejects(call, { message: 'process_crashed' });
  const again = client.list(BACKUP_KEY);
  assert.equal(started.length, 2);
  await client.close();
  await assert.rejects(again, { message: 'cancelled' });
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

const code = (expected: string) => (err: unknown) => (assert.equal((err as RunnerError).reason?.code, expected, String(err)), true);
const chosen = (drive: string) => ({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
const ops = (child: Wired) => child.posted.flatMap((m) => (m as { op?: string }).op ?? []);

test('a call the process does not take is answered', async (t) => {
  const { client, drive, started } = await setUp(t);
  await client.setUp(chosen(drive));
  await assert.rejects(client.backUp(request({ settings: {} })), code('invalid_request'));
  // The next one is not held up behind it.
  await client.backUp(request());
  assert.equal(started.length, 1);
});

test('after a hello the process refuses, every call is answered', async (t) => {
  const root = tempFolder(t);
  const { paths } = await layout(root);
  const client = new BackupClient(
    () => wire(() => assert.fail('nothing to open')),
    { paths, admin: { node: 'relative', args: [] } },
  );
  await assert.rejects(client.list(BACKUP_KEY), code('invalid_request'));
  await assert.rejects(client.status(), code('invalid_request'));
});

test('a backup waits for a listing that is being made', async (t) => {
  const { client, drive } = await setUp(t);
  await client.setUp(chosen(drive));
  const listing = client.list(BACKUP_KEY);
  const made = client.backUp(request({ kind: 'manual' }));
  assert.deepEqual(await listing, []);
  await made;
});

test('closing drops what waits, and starts nothing', async (t) => {
  const { client, started } = await setUp(t, { verify: () => new Promise<never>(() => {}) }, 50);
  const running = assert.rejects(client.verify(BACKUP_KEY), code('cancelled'));
  const queued = assert.rejects(client.backUp(request({ kind: 'before-update' })), code('cancelled'));
  await client.close();
  await Promise.all([running, queued]);
  assert.equal(started.length, 1);
  assert.deepEqual(ops(started[0]!), ['verify', 'cancel']);
});

test('a scheduled backup does not wait behind another kind', async (t) => {
  const { client, drive, started } = await setUp(t);
  await client.setUp(chosen(drive));
  const update = client.backUp(request({ kind: 'before-update' }));
  await assert.rejects(client.backUp(request()), code('busy'));
  await update;
  assert.equal(ops(started[0]!).filter((op) => op === 'backUp').length, 1);
});

test('each caller of a joined backup has its own progress and cancel', async (t) => {
  const { client, drive, started } = await setUp(t);
  await client.setUp(chosen(drive));
  const stays: string[] = [];
  const leaves: string[] = [];
  const first = client.backUp(request(), { onProgress: (p) => stays.push(p.step) });
  const controller = new AbortController();
  const second = client.backUp(request(), {
    signal: controller.signal,
    onProgress: (p) => {
      leaves.push(p.step);
      controller.abort();
    },
  });
  await assert.rejects(second, code('cancelled'));
  await first;
  assert.ok(stays.includes('checking'), stays.join());
  assert.deepEqual(leaves, ['preparing']);
  assert.ok(!ops(started[0]!).includes('cancel'));
});

test('a joined backup is cancelled when every caller has', async (t) => {
  const { client, drive } = await setUp(t);
  await client.setUp(chosen(drive));
  const controllers = [new AbortController(), new AbortController()];
  const calls = controllers.map((c) => assert.rejects(client.backUp(request(), { signal: c.signal }), code('cancelled')));
  controllers.forEach((c) => c.abort());
  await Promise.all(calls);
});

test('a reply that is not what the call returns is refused', async (t) => {
  const { client } = await setUp(t, { list: async () => 'nonsense' as never, status: async () => ({ folder: 1 }) as never });
  await assert.rejects(client.list(BACKUP_KEY), code('invalid_request'));
  await assert.rejects(client.status(), code('invalid_request'));
  assert.equal(parseReply({ id: 1, reason: { code: 'no_such_reason', at: 'backup' } }), null);
});

test('a process that stops moving is ended', async (t) => {
  const { client, started } = await setUp(t, { list: () => new Promise<never>(() => {}) }, 50, 100);
  await assert.rejects(client.list(BACKUP_KEY), code('folder_unreachable'));
  assert.ok(started[0]!.killed);
});

test('a long call that reports activity is left alone', async (t) => {
  const root = tempFolder(t);
  const { paths } = await layout(root);
  const open: Parameters<typeof serveBackups>[1] = (_hello, onActivity) =>
    ({
      async list() {
        for (let i = 0; i < 20; i++) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          onActivity();
        }
        return [];
      },
    }) as unknown as Runner;
  const client = new BackupClient(() => wire(open, 0), { paths, admin: { node: process.execPath, args: [] } }, 50, 200);
  assert.deepEqual(await client.list(BACKUP_KEY), []);
});

test('the real runner reports activity, and clears staging as it starts', async (t) => {
  const root = tempFolder(t);
  const { paths, drive } = await layout(root);
  await mkdir(join(paths.staging, 'backup-old'), { recursive: true });
  await writeFile(join(paths.staging, 'backup-old', 'database.dump'), 'plain text');
  let beats = 0;
  const client = new BackupClient(
    () => {
      const child = wire(undefined, 0);
      const listen = child.onMessage.bind(child);
      child.onMessage = (listener) => listen((message) => (((message as { alive?: boolean }).alive && beats++), listener(message)));
      return child;
    },
    { paths, admin: { node: process.execPath, args: [join(root, 'host-admin.mjs')] } },
  );
  await client.setUp(chosen(drive));
  assert.ok(beats > 0);
  assert.deepEqual(await readdir(paths.staging), []);
  client.close();
});
