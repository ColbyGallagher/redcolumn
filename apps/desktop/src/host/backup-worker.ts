/**
 * The backup process's side of the messages (backup-process.ts). Separate from it so that it runs
 * without Electron.
 */
import type { Endpoint } from '../token-ipc';
import { adminDump, databaseSize } from './backup-dump';
import { defaultIo, watchedIo } from './backup-io';
import { isHello, parseCall, type Call, type FromWorker, type Hello } from './backup-protocol';
import { reasonOf, RunnerError } from './backup-reason';
import { BackupRunner, type Controls } from './backup-runner';

/** How often at most the process says that a call is still moving. */
export const BEAT_MS = 10_000;

export type Runner = Pick<BackupRunner, 'status' | 'setUp' | 'backUp' | 'list' | 'verify' | 'decide' | 'accept' | 'remove' | 'restorable' | 'extract' | 'newStore' | 'discardStore'>;

export function openRunner({ paths, admin }: Hello, onActivity: () => void): Runner {
  const io = watchedIo(defaultIo, onActivity);
  const runner = new BackupRunner({ paths, dump: adminDump(admin), databaseSize, io });
  void runner.clearStaging();
  return runner;
}

function run(runner: Runner, call: Call, controls: Controls): Promise<unknown> {
  // Only the bytes arrive, whatever was sent.
  const key = (bytes: Uint8Array) => Buffer.from(bytes);
  switch (call.op) {
    case 'status':
      return runner.status(call.backupKey && key(call.backupKey), call.expectedFolder);
    case 'setUp': {
      const { parent, replaceDamagedState, expectedFolder } = call;
      const [backupKey, recoveryKey] = [key(call.backupKey), key(call.recoveryKey)];
      return runner.setUp({ parent, backupKey, recoveryKey, replaceDamagedState, expectedFolder });
    }
    case 'backUp': {
      const { databaseUrl, pgBinDir, settings, kind, retention, expectedFolder } = call;
      return runner.backUp({ backupKey: key(call.backupKey), databaseUrl, pgBinDir, settings, kind, retention, expectedFolder }, controls);
    }
    case 'list':
      return runner.list(key(call.backupKey));
    case 'verify':
      return runner.verify(key(call.backupKey), controls);
    case 'decide':
      return runner.decide(key(call.backupKey), call.names);
    case 'accept':
      return runner.accept(call.files);
    case 'remove':
      return runner.remove(key(call.backupKey), call.name);
    case 'restorable':
      return runner.restorable({ folder: call.folder, recoveryKey: key(call.recoveryKey) });
    case 'extract': {
      const { folder, store, name, outDir } = call;
      return runner.extract({ folder, store, name, outDir, recoveryKey: key(call.recoveryKey) }, controls);
    }
    case 'discardStore':
      return runner.discardStore({ folder: call.folder, store: call.store, recoveryKey: key(call.recoveryKey) });
    case 'newStore': {
      const { folder, store, stateFile } = call;
      return runner.newStore({ folder, store, stateFile, leftOut: call.leftOut, recoveryKey: key(call.recoveryKey), backupKey: key(call.backupKey) });
    }
  }
}

/** The id of a message that waits for an answer. */
function asking(message: unknown): number | null {
  const { id, op } = (typeof message === 'object' && message !== null ? message : {}) as { id?: unknown; op?: unknown };
  return Number.isSafeInteger(id) && op !== 'cancel' ? (id as number) : null;
}

export function serveBackups(port: Endpoint, open: (hello: Hello, onActivity: () => void) => Runner = openRunner, beatMs = BEAT_MS) {
  let runner: Runner | null = null;
  const cancels = new Map<number, AbortController>();
  const post = (message: FromWorker) => port.post(message);
  let beat = 0;
  const onActivity = () => {
    if (Date.now() - beat < beatMs) return;
    beat = Date.now();
    for (const id of cancels.keys()) post({ id, alive: true });
  };
  /** Never left unanswered: the one asking would wait for ever, and every later call behind it. */
  const refuse = (message: unknown) => {
    const id = asking(message);
    if (id !== null) post({ id, reason: { code: 'invalid_request', at: 'backup' } });
  };
  port.onMessage((message) => {
    if (!runner) {
      if (isHello(message)) runner = open(message, onActivity);
      else refuse(message);
      return;
    }
    const call = parseCall(message);
    if (!call) return refuse(message);
    if (call.op === 'cancel') return cancels.get(call.id)?.abort(call.because && new RunnerError(call.because));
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
