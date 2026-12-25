/**
 * The backup process's side of the messages (backup-process.ts). Separate from it so that it runs
 * without Electron.
 */
import type { Endpoint } from '../token-ipc';
import { adminDump } from './backup-dump';
import { isHello, parseCall, type Call, type FromWorker, type Hello } from './backup-protocol';
import { reasonOf } from './backup-reason';
import { BackupRunner, type Controls } from './backup-runner';

export type Runner = Pick<BackupRunner, 'status' | 'setUp' | 'backUp' | 'list' | 'verify' | 'decide' | 'remove'>;

export const openRunner = ({ paths, admin }: Hello): Runner => new BackupRunner({ paths, dump: adminDump(admin) });

function run(runner: Runner, call: Call, controls: Controls): Promise<unknown> {
  // Only the bytes arrive, whatever was sent.
  const key = (bytes: Uint8Array) => Buffer.from(bytes);
  switch (call.op) {
    case 'status':
      return runner.status(call.backupKey && key(call.backupKey));
    case 'setUp':
      return runner.setUp({ parent: call.parent, backupKey: key(call.backupKey), recoveryKey: key(call.recoveryKey) });
    case 'backUp': {
      const { databaseUrl, pgBinDir, settings, kind, retention } = call;
      return runner.backUp({ backupKey: key(call.backupKey), databaseUrl, pgBinDir, settings, kind, retention }, controls);
    }
    case 'list':
      return runner.list(key(call.backupKey));
    case 'verify':
      return runner.verify(key(call.backupKey), controls);
    case 'decide':
      return runner.decide(key(call.backupKey), call.names);
    case 'remove':
      return runner.remove(key(call.backupKey), call.name);
  }
}

export function serveBackups(port: Endpoint, open: (hello: Hello) => Runner = openRunner) {
  let runner: Runner | null = null;
  const cancels = new Map<number, AbortController>();
  const post = (message: FromWorker) => port.post(message);
  port.onMessage((message) => {
    if (!runner) {
      if (isHello(message)) runner = open(message);
      return;
    }
    const call = parseCall(message);
    if (!call) return;
    if (call.op === 'cancel') return cancels.get(call.id)?.abort();
    const { id } = call;
    const controller = new AbortController();
    cancels.set(id, controller);
    void run(runner, call, { signal: controller.signal, onProgress: (progress) => post({ id, progress }) })
      .then(
        (value) => post({ id, value }),
        // Only the code and place: an error's own message can name files.
        (err) => post({ id, reason: reasonOf(err) }),
      )
      .finally(() => cancels.delete(id));
  });
}
