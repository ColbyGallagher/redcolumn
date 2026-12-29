// The backup process, run in the test's own process: the real protocol, worker and runner, with the
// database dump stood in for. Messages are copied and delivered a turn later, as between processes.
import { BackupRunner } from '../src/host/backup-runner';
import type { Dump } from '../src/host/backup-dump';
import { defaultIo, type BackupIo } from '../src/host/backup-io';
import { serveBackups } from '../src/host/backup-worker';
import type { Child } from '../src/token-ipc';

export interface InProcessBackups {
  start: () => Child;
  /** How often a process has been started, and how many are alive. */
  started: number;
  alive: number;
}

/** `io`: what a test puts in place of the file system, such as how much is free. */
export function inProcessBackups(dump: Dump, now?: () => Date, io?: Partial<BackupIo>): InProcessBackups {
  const processes: InProcessBackups = {
    started: 0,
    alive: 0,
    start() {
      processes.started++;
      processes.alive++;
      let dead = false;
      let toWorker: (message: unknown) => void = () => {};
      let toMain: (message: unknown) => void = () => {};
      const exits: (() => void)[] = [];
      const deliver = (to: () => (message: unknown) => void, message: unknown) => {
        const copy = structuredClone(message);
        setImmediate(() => !dead && to()(copy));
      };
      serveBackups(
        { post: (message) => deliver(() => toMain, message), onMessage: (listener) => void (toWorker = listener) },
        ({ paths }) => {
          const runner = new BackupRunner({ paths, dump, now, io: io && { ...defaultIo, ...io } });
          void runner.clearStaging();
          return runner;
        },
      );
      return {
        post: (message) => deliver(() => toWorker, message),
        onMessage: (listener) => void (toMain = listener),
        onExit: (listener) => void exits.push(listener as () => void),
        kill: () => {
          if (dead) return;
          dead = true;
          processes.alive--;
          setImmediate(() => exits.forEach((listener) => listener()));
        },
      };
    },
  };
  return processes;
}
