import { msg } from '@nb/i18n';

/**
 * Long-running work as jobs, without React: each reports progress (with a time left worked out from
 * it), can be cancelled if its work checks the signal, and jobs given the same `lane` wait for each
 * other, so several heavy jobs queue instead of running at once.
 *
 * Cancelling a job that is waiting removes it: its work never starts and its promise rejects with an
 * AbortError. Cancelling a running job aborts its signal; it shows as "Cancelling…" until its work
 * stops. Work that throws an AbortError rejects the same way, and what it had already done is its
 * own to roll back or keep (each caller says which). Work that finishes anyway resolves as usual.
 */
export interface Job {
  id: number;
  label: string;
  kind: string | null;
  /** Jobs in the same lane run one at a time, in the order they were started. */
  lane: string | null;
  state: 'queued' | 'running' | 'cancelling';
  /** Work done and total, e.g. pages. */
  done: number;
  total: number;
  status: string;
  /** When it started running (null while queued). */
  startedAt: number | null;
  /** Milliseconds left at the rate so far, or null until there is a rate. */
  eta: number | null;
  /** Null for work that cannot stop part-way. */
  cancel: (() => void) | null;
  /** Shown in the jobs bar (short edits are not). */
  shown: boolean;
}

export interface JobContext {
  signal: AbortSignal;
  progress: (done: number, total: number, status?: string) => void;
}

export interface JobOptions {
  kind?: string;
  /** Default true. */
  cancellable?: boolean;
  /** Default true. */
  shown?: boolean;
  /** Run after the earlier jobs in this lane finish. Never give a job the lane of a job it runs inside. */
  lane?: string;
  /** Cancels the job when it aborts, as its Cancel button would (a dialog's own Cancel, say). */
  signal?: AbortSignal;
}

export const abortError = () => new DOMException('Cancelled', 'AbortError');
export const isAbort = (err: unknown) => err instanceof DOMException && err.name === 'AbortError';

/** Milliseconds left for `done` of `total` after `elapsed` ms, or null before anything is done. */
export function estimateLeft(done: number, total: number, elapsed: number): number | null {
  if (!(done > 0) || !(total > done) || !(elapsed > 0)) return null;
  return (elapsed / done) * (total - done);
}

/** `about 3 min left`. */
export function formatEta(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return msg('about {count} s left', { count: s });
  const m = Math.round(s / 60);
  if (m < 60) return msg('about {count} min left', { count: m });
  return msg('about {count} h {count2} min left', { count: Math.floor(m / 60), count2: m % 60 });
}

export class JobQueue {
  private jobs: Job[] = [];
  private nextId = 1;
  private listeners = new Set<() => void>();
  /** Per lane, the promise the next job in it waits for. */
  private tails = new Map<string, Promise<unknown>>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  /** The jobs now, running and queued, in the order they were started (a new array after each change). */
  list = (): readonly Job[] => this.jobs;

  private emit() {
    this.jobs = [...this.jobs];
    this.listeners.forEach((l) => l());
  }

  private update(id: number, patch: Partial<Job>) {
    const i = this.jobs.findIndex((j) => j.id === id);
    if (i < 0) return;
    this.jobs[i] = { ...this.jobs[i]!, ...patch };
    this.emit();
  }

  /** Removes the listener on a job's outside signal once the job is over. */
  private unlisten = new Map<number, () => void>();

  private remove(id: number) {
    this.unlisten.get(id)?.();
    this.unlisten.delete(id);
    if (!this.jobs.some((j) => j.id === id)) return;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.emit();
  }

  private add(label: string, { kind, cancellable = true, shown = true, lane, signal }: JobOptions, queued: boolean, abort: AbortController): Job {
    const id = this.nextId++;
    const job: Job = {
      id,
      label,
      kind: kind ?? null,
      lane: lane ?? null,
      state: queued ? 'queued' : 'running',
      done: 0,
      total: 0,
      status: queued ? msg('Waiting…') : msg('Starting…'),
      startedAt: queued ? null : this.now(),
      eta: null,
      // Work that cannot stop part-way can still be cancelled while it waits: its work has not begun.
      cancel: cancellable || queued
        ? () => {
            const cur = this.jobs.find((j) => j.id === id);
            if (!cur || abort.signal.aborted) return;
            if (!cancellable && cur.state !== 'queued') return;
            abort.abort();
            if (cur.state === 'queued') this.remove(id);
            else this.update(id, { state: 'cancelling', status: msg('Cancelling…'), eta: null });
          }
        : null,
      shown,
    };
    this.jobs.push(job);
    this.emit();
    if (signal?.aborted) job.cancel?.();
    else if (signal) {
      const onAbort = () => job.cancel?.();
      signal.addEventListener('abort', onAbort, { once: true });
      this.unlisten.set(id, () => signal.removeEventListener('abort', onAbort));
    }
    return job;
  }

  private context(id: number, signal: AbortSignal): JobContext {
    return {
      signal,
      progress: (done, total, status) => {
        const job = this.jobs.find((j) => j.id === id);
        if (!job || job.state === 'cancelling') return;
        const eta = job.startedAt === null ? null : estimateLeft(done, total, this.now() - job.startedAt);
        this.update(id, { done, total, eta, ...(status !== undefined ? { status } : {}) });
      },
    };
  }

  /** Starts a job now (no lane) that runs until `end` is called (in a `finally`), for work not in one function. */
  start(label: string, options: JobOptions = {}): JobContext & { end: () => void } {
    const abort = new AbortController();
    const job = this.add(label, { ...options, lane: undefined }, false, abort);
    return { ...this.context(job.id, abort.signal), end: () => this.remove(job.id) };
  }

  /** Runs `work` as a job (after the earlier jobs in its lane); resolves with its result, or rejects (an AbortError if cancelled). */
  run<T>(label: string, work: (ctx: JobContext) => Promise<T>, options: JobOptions = {}): Promise<T> {
    const abort = new AbortController();
    const lane = options.lane;
    const before = lane ? this.tails.get(lane) : undefined;
    const job = this.add(label, options, !!before, abort);
    const result = (async () => {
      try {
        if (abort.signal.aborted) throw abortError();
        if (before) {
          // Wait for the job ahead, or stop waiting as soon as this one is cancelled.
          await new Promise<void>((resolve) => {
            const go = () => resolve();
            abort.signal.addEventListener('abort', go, { once: true });
            void before.then(go, go);
          });
          if (abort.signal.aborted) throw abortError();
          this.update(job.id, { state: 'running', status: msg('Starting…'), startedAt: this.now(), ...(options.cancellable === false ? { cancel: null } : {}) });
        }
        return await work(this.context(job.id, abort.signal));
      } finally {
        this.remove(job.id);
      }
    })();
    if (lane) {
      // The next job waits for this one and every one ahead of it to settle, however they end (a job
      // cancelled while waiting settles at once); the lane is forgotten once idle.
      const tail = Promise.allSettled([before, result]);
      this.tails.set(lane, tail);
      void tail.then(() => {
        if (this.tails.get(lane) === tail) this.tails.delete(lane);
      });
    }
    return result;
  }

  /** Cancels every job that can be cancelled. */
  cancelAll() {
    for (const j of this.jobs) j.cancel?.();
  }
}
