/**
 * The main process's side: the runner's calls, made in the backup process. It is started when first
 * needed and again after it ends. No Electron imports: `start` launches the process.
 */
import type { Child } from '../token-ipc';
import type { BackupInfo, VerifyResult } from './backup-read';
import { parseReply, type Call, type Hello } from './backup-protocol';
import { RunnerError } from './backup-reason';
import type { BackupStatus, Controls, RunRequest } from './backup-runner';

/** How long a cancelled call may take to end before the process is ended: a hung share cannot be stopped otherwise. */
export const CANCEL_GRACE_MS = 30_000;

interface Waiting {
  resolve: (value: never) => void;
  reject: (err: Error) => void;
  onProgress?: Controls['onProgress'];
  stop: () => void;
}

export class BackupClient {
  private readonly start: () => Child;
  private readonly hello: Hello;
  private readonly graceMs: number;
  private child: Child | null = null;
  private next = 1;
  private readonly waiting = new Map<number, Waiting>();
  private running: { kind: RunRequest['kind']; result: Promise<{ name: string; status: BackupStatus }> } | null = null;

  constructor(start: () => Child, hello: Omit<Hello, 'type'>, graceMs = CANCEL_GRACE_MS) {
    this.start = start;
    this.hello = { type: 'hello', ...hello };
    this.graceMs = graceMs;
  }

  private settle(id: number): Waiting | undefined {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    waiting?.stop();
    return waiting;
  }

  private ended(child: Child) {
    if (this.child !== child) return;
    this.child = null;
    for (const id of [...this.waiting.keys()]) this.settle(id)!.reject(new RunnerError('process_crashed'));
  }

  private launch(): Child {
    if (this.child) return this.child;
    const child = this.start();
    this.child = child;
    child.onMessage((message) => {
      const reply = parseReply(message);
      if (!reply || this.child !== child) return;
      if ('progress' in reply) return this.waiting.get(reply.id)?.onProgress?.(reply.progress);
      const waiting = this.settle(reply.id);
      if ('reason' in reply) waiting?.reject(new RunnerError(reply.reason.code, reply.reason.at));
      else waiting?.resolve(reply.value as never);
    });
    child.onExit(() => this.ended(child));
    child.post(this.hello);
    return child;
  }

  private call<T>(call: Call, { signal, onProgress }: Controls = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(new RunnerError('cancelled'));
      let child: Child;
      try {
        child = this.launch();
      } catch {
        return reject(new RunnerError('process_crashed'));
      }
      const id = this.next++;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        child.post({ op: 'cancel', id });
        grace = setTimeout(() => {
          this.settle(id)?.reject(new RunnerError('cancelled'));
          child.kill();
          this.ended(child);
        }, this.graceMs);
      };
      const stop = () => {
        clearTimeout(grace);
        signal?.removeEventListener('abort', cancel);
      };
      this.waiting.set(id, { resolve, reject, onProgress, stop });
      signal?.addEventListener('abort', cancel, { once: true });
      child.post({ id, ...call });
    });
  }

  status(backupKey?: Buffer): Promise<BackupStatus> {
    return this.call({ op: 'status', backupKey });
  }

  setUp(request: { parent: string; backupKey: Buffer; recoveryKey: Buffer }): Promise<BackupStatus> {
    return this.call({ op: 'setUp', ...request });
  }

  /**
   * Never two at once. A second request of the same kind gets the result of the one that is running;
   * another kind, such as the one before an update, runs after it.
   */
  backUp(request: RunRequest, controls?: Controls): Promise<{ name: string; status: BackupStatus }> {
    const current = this.running;
    if (current?.kind === request.kind) return current.result;
    const run = () => this.call<{ name: string; status: BackupStatus }>({ op: 'backUp', ...request }, controls);
    const result = current ? current.result.then(run, run) : run();
    const running = (this.running = { kind: request.kind, result });
    const done = () => void (this.running === running && (this.running = null));
    result.then(done, done);
    return result;
  }

  list(backupKey: Buffer): Promise<BackupInfo[]> {
    return this.call({ op: 'list', backupKey });
  }

  verify(backupKey: Buffer, controls?: Controls): Promise<VerifyResult> {
    return this.call({ op: 'verify', backupKey }, controls);
  }

  decide(backupKey: Buffer, names: string[]): Promise<BackupStatus> {
    return this.call({ op: 'decide', backupKey, names });
  }

  remove(backupKey: Buffer, name: string): Promise<BackupStatus> {
    return this.call({ op: 'remove', backupKey, name });
  }

  /** Ends the process if nothing is waiting for it: after a large backup it holds much memory. */
  release() {
    if (this.waiting.size === 0 && !this.running) this.close();
  }

  /** Ends the process, as when hosting stops or the app quits. */
  close() {
    const child = this.child;
    if (!child) return;
    this.ended(child);
    child.kill();
  }
}
