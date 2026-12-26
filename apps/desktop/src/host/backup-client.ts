/**
 * The main process's side: the runner's calls, made in the backup process. It is started when first
 * needed and again after it ends. No Electron imports: `start` launches the process.
 */
import type { Child } from '../token-ipc';
import type { BackupInfo, VerifyResult } from './backup-read';
import { isResult, parseReply, type Call, type Hello, type Op } from './backup-protocol';
import { RunnerError, type ReasonCode } from './backup-reason';
import type { ShownFile } from './backup-state';
import type {
  BackupStatus, Controls, Extracted, ExtractRequest, NewStoreRequest, Progress, RestorableStore, RestoreSource, RunRequest, SetUpRequest, SetUpResult,
} from './backup-runner';

/** How long a cancelled call may take to end before the process is ended: a hung share cannot be stopped otherwise. */
export const CANCEL_GRACE_MS = 30_000;

/**
 * How long a call may go without anything read or written before the process is ended: a network folder
 * can hang for ever. The dump is left out, as it has a limit of its own (backup-dump.ts).
 */
export const STALL_MS = 15 * 60_000;

/**
 * How much longer a call gets once `STALL_MS` has passed: after a computer has slept, the limit can pass
 * before what the process had to say has arrived.
 */
export const LAST_CHANCE_MS = 60_000;

/** How long closing waits for what is running to stop and save why. */
export const CLOSE_MS = 5_000;

interface Waiting {
  op: Op;
  resolve: (value: never) => void;
  reject: (err: Error) => void;
  onProgress?: Controls['onProgress'];
  /** Something arrived: with the step it says, if it says one. */
  moved: (step?: Progress['step']) => void;
  stop: () => void;
}

interface Made {
  name: string;
  status: BackupStatus;
}

/** A backup that is running or waiting, and everyone who asked for it. */
interface Job {
  result: Promise<Made>;
  controller: AbortController;
  callers: number;
  listeners: Set<(progress: Progress) => void>;
}

export class BackupClient {
  private readonly start: () => Child;
  private readonly hello: Hello;
  private readonly graceMs: number;
  private readonly stallMs: number;
  private child: Child | null = null;
  private next = 1;
  private readonly waiting = new Map<number, Waiting>();
  private readonly jobs = new Map<RunRequest['kind'], Job>();
  /** The runner does one thing at a time, so calls are sent one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  /** Counts the closes: what was queued before one is dropped. */
  private closes = 0;
  private closing: Promise<void> | null = null;
  /** Called when nothing is waiting any more. */
  private idle: (() => void) | undefined;

  constructor(start: () => Child, hello: Omit<Hello, 'type'>, graceMs = CANCEL_GRACE_MS, stallMs = STALL_MS) {
    this.start = start;
    this.hello = { type: 'hello', ...hello };
    this.graceMs = graceMs;
    this.stallMs = stallMs;
  }

  private settle(id: number): Waiting | undefined {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    waiting?.stop();
    return waiting;
  }

  private ended(child: Child, code: ReasonCode = 'process_crashed') {
    if (this.child !== child) return;
    this.child = null;
    for (const id of [...this.waiting.keys()]) this.settle(id)!.reject(new RunnerError(code));
    this.idle?.();
  }

  private launch(): Child {
    if (this.child) return this.child;
    const child = this.start();
    this.child = child;
    child.onMessage((message) => {
      if (this.child !== child) return;
      const reply = parseReply(message);
      const { id, progress } = (reply ?? message ?? {}) as { id?: number; progress?: unknown };
      const waiting = this.waiting.get(id!);
      if (!waiting) return;
      // A step that is not understood is only not shown.
      if (!reply && progress !== undefined) return;
      if (reply && 'alive' in reply) return waiting.moved();
      if (reply && 'progress' in reply) {
        waiting.moved(reply.progress.step);
        return waiting.onProgress?.(reply.progress);
      }
      this.settle(id!);
      if (reply && 'reason' in reply) waiting.reject(new RunnerError(reply.reason.code, reply.reason.at, reply.reason.needed, reply.reason.entries));
      else if (reply && 'value' in reply && isResult(waiting.op, reply.value)) waiting.resolve(reply.value as never);
      else waiting.reject(new RunnerError('invalid_request'));
      if (this.waiting.size === 0) this.idle?.();
    });
    child.onExit(() => this.ended(child));
    child.post(this.hello);
    return child;
  }

  /** Sends a call when those before it have ended. */
  private call<T>(call: Call, controls: Controls = {}): Promise<T> {
    const { signal } = controls;
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(new RunnerError('cancelled'));
      const closes = this.closes;
      // Cancelled while it waits: nothing has been sent to cancel.
      const drop = () => reject(new RunnerError('cancelled'));
      signal?.addEventListener('abort', drop, { once: true });
      const end = <V>(settle: (value: V) => void) => (value: V) => {
        this.queued--;
        settle(value);
      };
      const run = () => {
        signal?.removeEventListener('abort', drop);
        if (signal?.aborted || closes !== this.closes) return end(reject)(new RunnerError('cancelled'));
        return this.send<T>(call, controls).then(end(resolve), end(reject));
      };
      this.queue = this.queued++ === 0 ? Promise.resolve(run()) : this.queue.then(run);
    });
  }

  private send<T>(call: Call, { signal, onProgress }: Controls = {}): Promise<T> {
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
      let stall: ReturnType<typeof setTimeout> | undefined;
      let stalled = false;
      let dumping = false;
      // Told to stop, so that it can save why, then ended: a hung folder may not let it stop.
      const giveUp = () => {
        stalled = true;
        child.post({ op: 'cancel', id, because: 'folder_unreachable' });
        stall = setTimeout(() => {
          this.settle(id)?.reject(new RunnerError('folder_unreachable'));
          child.kill();
          this.ended(child);
        }, this.graceMs);
      };
      const moved = (step?: Progress['step']) => {
        if (stalled) return;
        if (step) dumping = step === 'dumping';
        clearTimeout(stall);
        if (dumping) return;
        stall = setTimeout(() => (stall = setTimeout(giveUp, Math.min(this.stallMs, LAST_CHANCE_MS))), this.stallMs);
      };
      // However a call that was given up on fails, it is for that.
      const fail = (err: Error) => reject(stalled ? new RunnerError('folder_unreachable') : err);
      const stop = () => {
        clearTimeout(grace);
        clearTimeout(stall);
        signal?.removeEventListener('abort', cancel);
      };
      this.waiting.set(id, { op: call.op, resolve, reject: fail, onProgress, moved, stop });
      signal?.addEventListener('abort', cancel, { once: true });
      moved();
      child.post({ id, ...call });
    });
  }

  /** Without the key it is what is saved, which does not wait for what is running. */
  status(backupKey?: Buffer, expectedFolder?: string): Promise<BackupStatus> {
    const call: Call = { op: 'status', backupKey, expectedFolder };
    return backupKey ? this.call(call) : this.send(call);
  }

  setUp(request: SetUpRequest): Promise<SetUpResult> {
    return this.call({ op: 'setUp', ...request });
  }

  /** Whether a backup was asked for and has not ended: what `savedStatus` needs to know. */
  get backingUp(): boolean {
    return this.jobs.size > 0;
  }

  /**
   * Never two at once. A second request of the same kind joins the one that is running, with its own
   * progress and cancel: the backup is cancelled when every caller has. Another kind, such as the one
   * before an update, runs after it, except a scheduled one, which is `busy`: it would start when the
   * other ends, as an update's changes to the database begin.
   */
  backUp(request: RunRequest, { signal, onProgress }: Controls = {}): Promise<Made> {
    if (signal?.aborted) return Promise.reject(new RunnerError('cancelled'));
    let job = this.jobs.get(request.kind);
    if (!job || job.controller.signal.aborted) {
      if (request.kind === 'scheduled' && [...this.jobs.keys()].some((kind) => kind !== 'scheduled')) {
        return Promise.reject(new RunnerError('busy'));
      }
      job = this.startJob(request);
    }
    return this.join(job, { signal, onProgress });
  }

  private startJob(request: RunRequest): Job {
    const controller = new AbortController();
    const listeners: Job['listeners'] = new Set();
    const result = this.call<Made>(
      { op: 'backUp', ...request },
      { signal: controller.signal, onProgress: (progress) => listeners.forEach((listener) => listener(progress)) },
    );
    const job: Job = { result, controller, callers: 0, listeners };
    this.jobs.set(request.kind, job);
    const done = () => void (this.jobs.get(request.kind) === job && this.jobs.delete(request.kind));
    result.then(done, done);
    return job;
  }

  private join(job: Job, { signal, onProgress }: Controls): Promise<Made> {
    job.callers++;
    if (onProgress) job.listeners.add(onProgress);
    if (!signal) return job.result;
    return new Promise((resolve, reject) => {
      const leave = () => {
        // The last one gets what the backup does when it is cancelled.
        if (--job.callers === 0) return job.controller.abort();
        if (onProgress) job.listeners.delete(onProgress);
        reject(new RunnerError('cancelled'));
      };
      signal.addEventListener('abort', leave, { once: true });
      job.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
    });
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

  accept(files: ShownFile[]): Promise<BackupStatus> {
    return this.call({ op: 'accept', files });
  }

  remove(backupKey: Buffer, name: string): Promise<BackupStatus> {
    return this.call({ op: 'remove', backupKey, name });
  }

  restorable(source: RestoreSource, controls?: Controls): Promise<{ stores: RestorableStore[] }> {
    return this.call({ op: 'restorable', ...source }, controls);
  }

  extract(request: ExtractRequest, controls?: Controls): Promise<Extracted> {
    return this.call({ op: 'extract', ...request }, controls);
  }

  discardStore(request: RestoreSource & { store: string }): Promise<{ removed: boolean }> {
    return this.call({ op: 'discardStore', ...request });
  }

  newStore(request: NewStoreRequest, controls?: Controls): Promise<{ folder: string }> {
    return this.call({ op: 'newStore', ...request }, controls);
  }

  /** Ends the process if nothing is waiting for it: after a large backup it holds much memory. */
  release() {
    if (this.waiting.size === 0 && this.queued === 0) this.close();
  }

  /**
   * Ends the process, as when hosting stops or the app quits. What was waiting is not started. What is
   * running is cancelled and given a short time to save why, so await this before quitting.
   */
  close(): Promise<void> {
    this.closes++;
    const child = this.child;
    if (!child) return Promise.resolve();
    if (this.closing) return this.closing;
    const end = () => {
      this.ended(child, 'cancelled');
      child.kill();
    };
    if (this.waiting.size === 0) {
      end();
      return Promise.resolve();
    }
    this.closing = new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.idle = undefined;
        this.closing = null;
        end();
        resolve();
      };
      const timer = setTimeout(finish, Math.min(this.graceMs, CLOSE_MS));
      this.idle = finish;
      for (const id of this.waiting.keys()) child.post({ op: 'cancel', id });
    });
    return this.closing;
  }
}
